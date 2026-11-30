// Renders promo assets: a Short to MP4 (1080×1920, project fps, its sound cut from the project mix:
// every audio channel as the studio plays it, see server/audio/mix.ts), a thumbnail to
// a 1920×1080 PNG master plus the 1280×720 JPG YouTube takes (under 2 MB). Also single-frame stills
// for the agents' self-review and for comment captures.
//
// Files: .studio/promo/<id>-<key8>.{mp4,poster.jpg,png,jpg} where key8 is the promo bundle key
// (asset source closure + placed scenes + timings + root), combined for a Short with the project
// mix key, so a render is fresh exactly while nothing it was made from changed. The latest render
// is also copied to <video export folder>/<project id>/promo/.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {renderMedia, renderStill, selectComposition} from '@remotion/renderer';
import sharp from 'sharp';
import {ExportFolderError, copyAtomic, projectExportDir} from '../export/folder';
import {assetFile, type AssetKey, type AssetStatus, type SceneId} from '../../shared/types';
import {projectMixKey, withProjectMix} from '../audio/mix';
import {checkPromoFile, formatDiagnostics} from '../check';
import {CONFIG, tokenUrl} from '../config';
import {broadcast} from '../hub';
import {log, traceId} from '../log';
import {fileUrl, loadProject, loadVoiceTimeline, projectDir, readTimings, resolveClips} from '../projects/store';
import {bundleKey, withPromoBundle, type PromoBundleAsset} from '../render/bundle';
import {exclusiveRender, getBrowser, isBrowserFailure, resetBrowser} from '../render/browser';
import {readFormat} from '../render/queue';
import {listSceneIds, tmpSibling} from '../render/sources';
import {renderOptsFor, withStackExclusive} from '../stacks';
import {headerError, parseAssetHeader} from './assets';

const OUT_DIR = '.studio/promo';
const STILLS_DIR = '.studio/promo/stills';
/** Below the project's folder in the video export folder. */
const EXPORT_SUBDIR = 'promo';
/** YouTube's thumbnail upload limit. */
const THUMB_MAX_BYTES = 2 * 1024 * 1024;
const THUMB_UPLOAD = {width: 1280, height: 720};

export type AssetRuntime = {status: Exclude<AssetStatus, 'generating'>; error?: string; progress?: number};
const runtimes = new Map<string, Map<string, AssetRuntime>>();
const rt = (projectId: string) => {
  let m = runtimes.get(projectId);
  if (!m) runtimes.set(projectId, (m = new Map()));
  return m;
};
export const assetRuntime = (projectId: string, id: string): AssetRuntime => rt(projectId).get(id) ?? {status: 'idle'};

/** Called whenever an asset's runtime changes (the view module broadcasts). */
let onChange: (projectId: string) => void = () => {};
export const setPromoChangeListener = (fn: (projectId: string) => void) => {
  onChange = fn;
};
const setRuntime = (projectId: string, id: string, v: AssetRuntime) => {
  rt(projectId).set(id, v);
  onChange(projectId);
};

// ---------- inputs ----------

/** Placed scenes that exist on disk, and the input props every promo composition gets. */
const promoInputs = async (projectId: string) => {
  const dir = projectDir(projectId);
  await loadVoiceTimeline();
  const [project, timings] = await Promise.all([loadProject(projectId), readTimings(projectId)]);
  if (!timings) throw new Error('the voiceover has not been aligned yet (voice/timings.json is missing)');
  const {clips} = resolveClips(project, timings);
  const onDisk = new Set(listSceneIds(dir));
  const placed: SceneId[] = [...new Set(clips.map((c) => c.sceneId).filter((x): x is SceneId => !!x && onDisk.has(x)))].sort();
  const fmt = readFormat(dir);
  const inputProps = {
    fps: fmt.fps,
    sourceWidth: fmt.width,
    sourceHeight: fmt.height,
    clips: clips.map((c) => ({sceneId: c.sceneId && onDisk.has(c.sceneId) ? c.sceneId : null, beat: c.beat, from: c.from, frames: c.frames, ...(c.fadeIn === false ? {fadeIn: false} : {}), ...(c.fadeOut === false ? {fadeOut: false} : {})})),
    audio: project.audio ? path.basename(project.audio.file) : null,
    /** Set for a Short render: the project mix it plays instead of the bare voiceover. */
    audioUrl: null as string | null,
  };
  return {dir, placed, inputProps, fps: fmt.fps};
};

/** Render key (16 hex): the bundle key, combined with the project mix key for a Short, whose sound
 * is windows of that mix (a fader change makes its render stale). */
const keyOf = (bundle: string, mix: string | null) => (mix ? createHash('sha256').update(`${bundle}:mix:${mix}`).digest('hex').slice(0, 16) : bundle);

/** Mix key a Short's render depends on now; null for thumbnails and projects without a voiceover. */
const mixKeyFor = async (projectId: string, a: AssetKey, hasAudio: boolean) => (a.kind === 'short' && hasAudio ? projectMixKey(projectId) : null);

const bundleAsset = (dir: string, a: AssetKey): PromoBundleAsset => {
  const file = assetFile(a);
  const src = fs.readFileSync(path.join(dir, file), 'utf8');
  const h = parseAssetHeader(a.kind, src);
  if (!h.ok) throw new Error(`${file}: ${h.error}`);
  return {kind: a.kind, id: a.id, file, seconds: h.header.seconds};
};

const compositionId = (a: AssetKey) => `${a.kind === 'short' ? 'short' : 'thumb'}-${a.id}`;

/** Render cache key (16 hex) of an asset as it is on disk now; null when its source is unusable. */
export const currentKey = async (projectId: string, a: AssetKey): Promise<string | null> => {
  try {
    const {dir, placed, inputProps} = await promoInputs(projectId);
    return keyOf(bundleKey(dir, placed, [bundleAsset(dir, a)]), await mixKeyFor(projectId, a, !!inputProps.audio));
  } catch (e) {
    log('debug', 'promo.render', 'no current render key (the asset source or project is unusable)', {projectId, asset: a.id, error: (e as Error)?.message});
    return null;
  }
};

// ---------- latest render on disk ----------

export type RenderFiles = {key8: string; main: string; poster?: string; master?: string; renderedAt: string; bytes: number};

/** The newest render of an asset (by mtime), whatever its key. Paths are project-relative. */
export const latestRender = (dir: string, a: AssetKey): RenderFiles | null => {
  const ext = a.kind === 'short' ? 'mp4' : 'jpg';
  const re = new RegExp(`^${a.id}-([0-9a-f]{8})\\.${ext}$`);
  let best: {name: string; key8: string; t: number; size: number} | null = null;
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(dir, OUT_DIR));
  } catch {
    return null;
  }
  for (const n of names) {
    const m = re.exec(n);
    if (!m) continue;
    const st = fs.statSync(path.join(dir, OUT_DIR, n));
    if (!best || st.mtimeMs > best.t) best = {name: n, key8: m[1], t: st.mtimeMs, size: st.size};
  }
  if (!best) return null;
  const base = `${OUT_DIR}/${a.id}-${best.key8}`;
  const poster = a.kind === 'short' ? `${base}.poster.jpg` : `${base}.jpg`;
  const master = a.kind === 'thumbnail' ? `${base}.png` : undefined;
  return {
    key8: best.key8,
    main: `${OUT_DIR}/${best.name}`,
    poster: fs.existsSync(path.join(dir, poster)) ? poster : undefined,
    master: master && fs.existsSync(path.join(dir, master)) ? master : undefined,
    renderedAt: new Date(best.t).toISOString(),
    bytes: best.size,
  };
};

const pruneRenders = (dir: string, id: string, keepKey8: string) => {
  for (const sub of [OUT_DIR, STILLS_DIR]) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(dir, sub));
    } catch {
      continue;
    }
    for (const n of names) {
      const m = new RegExp(`^${id}-(?:f\\d+-)?([0-9a-f]{8})\\.`).exec(n);
      if (!m || m[1] === keepKey8) continue;
      try {
        fs.rmSync(path.join(dir, sub, n), {force: true});
      } catch (e) {
        log('debug', 'promo.render', 'could not prune an old render', {dir, file: n, error: (e as Error).message});
      }
    }
  }
};

// ---------- rendering ----------

/** Retries once with a fresh headless browser when the browser itself died. */
const withBrowserRetry = async <T>(trace: string, what: string, fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    if (!isBrowserFailure(e)) throw e;
    log('warn', 'promo.render', `${what} lost the browser; retrying once with a new one`, {trace, attempt: 2}, e);
    await resetBrowser(`browser failure during ${what}`);
    return fn();
  }
};

/** Shrinks the upload JPG until it is under YouTube's 2 MB limit. */
const writeUploadJpg = async (png: string, out: string) => {
  for (const quality of [92, 86, 78, 70, 60]) {
    const buf = await sharp(png).resize(THUMB_UPLOAD.width, THUMB_UPLOAD.height, {fit: 'cover'}).jpeg({quality, mozjpeg: true}).toBuffer();
    if (buf.length <= THUMB_MAX_BYTES || quality === 60) {
      if (buf.length > THUMB_MAX_BYTES) log('warn', 'promo.render', 'thumbnail JPG is over 2 MB even at quality 60', {out, bytes: buf.length});
      fs.writeFileSync(out, buf);
      return {quality, bytes: buf.length};
    }
  }
  throw new Error('unreachable');
};

type PromoInputs = Awaited<ReturnType<typeof promoInputs>>;

/** Renders the asset's files under `key8` (unless they exist), copies them to the export folder and
 * prunes the asset's renders of other keys. */
const renderFiles = async (projectId: string, a: AssetKey, asset: PromoBundleAsset, {dir, placed, fps}: PromoInputs, inputProps: PromoInputs['inputProps'], key8: string, trace: string) => {
  const t0 = performance.now();
  const base = path.join(dir, OUT_DIR, `${a.id}-${key8}`);
  fs.mkdirSync(path.dirname(base), {recursive: true});
  const main = `${base}.${a.kind === 'short' ? 'mp4' : 'jpg'}`;
  if (fs.existsSync(main)) {
    log('info', 'promo.render', 'render cache hit', {trace, projectId, asset: a.id, key8});
    return;
  }
  log('info', 'promo.render', 'render started', {trace, projectId, asset: a.id, kind: a.kind, key8, scenes: placed.length, sound: a.kind !== 'short' ? 'none' : inputProps.audioUrl ? 'project mix' : inputProps.audio ? 'voiceover' : 'silent'});
  // The bundle carries the placed scenes, so their stacks set the options.
  const ro = renderOptsFor(dir, placed);
  const timeoutInMilliseconds = ro.timeoutInMilliseconds;
  await withBrowserRetry(trace, 'promo render', () =>
    exclusiveRender(() =>
      withPromoBundle(projectId, placed, [asset], async (serveUrl) => {
        const browser = await getBrowser();
        const composition = await selectComposition({serveUrl, id: compositionId(a), inputProps, puppeteerInstance: browser, chromiumOptions: {gl: CONFIG.gl}, timeoutInMilliseconds, logLevel: 'error'});
        const onBrowserLog = ({type, text}: {type: string; text: string}) => {
          if (type === 'error') log('warn', 'promo.render', 'browser console error during render', {trace, asset: a.id, text: text.slice(0, 1000)});
        };
        if (a.kind === 'short') {
          const tmp = tmpSibling(main);
          let lastBucket = -1;
          try {
            await renderMedia({
              serveUrl,
              composition,
              inputProps,
              codec: 'h264',
              audioCodec: 'aac',
              crf: 17,
              pixelFormat: 'yuv420p',
              imageFormat: 'jpeg',
              jpegQuality: 95,
              outputLocation: tmp,
              overwrite: true,
              puppeteerInstance: browser,
              chromiumOptions: {gl: CONFIG.gl},
              timeoutInMilliseconds,
              ...(ro.concurrency !== undefined ? {concurrency: ro.concurrency} : {}),
              logLevel: 'error',
              onBrowserLog,
              onProgress: ({progress}) => {
                const bucket = Math.floor(progress * 10);
                if (bucket === lastBucket) return;
                lastBucket = bucket;
                setRuntime(projectId, a.id, {status: 'rendering', progress});
                log('debug', 'promo.render', 'render progress', {trace, asset: a.id, pct: bucket * 10});
              },
            });
            // Poster: one second in (past any opening fade), or the middle of a very short asset.
            const posterFrame = Math.min(composition.durationInFrames - 1, Math.round(fps));
            const posterPng = `${base}.poster.png`;
            await renderStill({serveUrl, composition, inputProps, frame: posterFrame, output: posterPng, imageFormat: 'png', overwrite: true, puppeteerInstance: browser, chromiumOptions: {gl: CONFIG.gl}, timeoutInMilliseconds, logLevel: 'error'});
            await sharp(posterPng).resize(360).jpeg({quality: 82}).toFile(`${base}.poster.jpg`);
            fs.rmSync(posterPng, {force: true});
            fs.renameSync(tmp, main);
          } finally {
            fs.rmSync(tmp, {force: true});
          }
        } else {
          const png = `${base}.png`;
          const tmp = tmpSibling(png);
          try {
            await renderStill({serveUrl, composition, inputProps, frame: 0, output: tmp, imageFormat: 'png', overwrite: true, puppeteerInstance: browser, chromiumOptions: {gl: CONFIG.gl}, timeoutInMilliseconds, logLevel: 'error', onBrowserLog});
            fs.renameSync(tmp, png);
          } finally {
            fs.rmSync(tmp, {force: true});
          }
          const jpg = await writeUploadJpg(png, main);
          log('debug', 'promo.render', 'upload JPG written', {trace, asset: a.id, ...jpg});
        }
      }),
    ),
  );

  // The user-facing copies in the video export folder; failures here never fail the render, and
  // the asset stays downloadable from the Assets tab.
  try {
    const exp = path.join(await projectExportDir(projectId), EXPORT_SUBDIR);
    fs.mkdirSync(exp, {recursive: true});
    if (a.kind === 'short') copyAtomic(main, path.join(exp, `${a.id}.mp4`));
    else {
      copyAtomic(main, path.join(exp, `${a.id}.jpg`));
      copyAtomic(`${base}.png`, path.join(exp, `${a.id}-1920.png`));
    }
    log('info', 'promo.render', 'copied to the export folder', {trace, projectId, asset: a.id, folder: exp});
  } catch (e) {
    const reason = e instanceof ExportFolderError ? e.reason : (e as Error).message;
    log('warn', 'promo.render', 'export copy skipped: the video export folder cannot be used; the asset stays available in the Assets tab', {trace, projectId, asset: a.id, reason}, e);
    broadcast(projectId, {type: 'toast', level: 'warn', text: `${a.id} was rendered but not copied to the export folder (${reason}). Download it from the Assets tab.`});
  }
  pruneRenders(dir, a.id, key8);
  log('info', 'promo.render', 'render finished', {trace, projectId, asset: a.id, key8, ms: Math.round(performance.now() - t0)});
};

const renderOne = async (projectId: string, a: AssetKey): Promise<void> => {
  const trace = traceId('promo');
  const inputs = await promoInputs(projectId);
  const {dir, placed, inputProps} = inputs;
  const file = assetFile(a);
  if (!fs.existsSync(path.join(dir, file))) throw new Error(`${file} does not exist`);
  const check = await checkPromoFile(dir, file, headerError(a.kind));
  if (!check.ok) throw new Error(`fix ${file} first:\n${formatDiagnostics(check.diagnostics)}`);
  const asset = bundleAsset(dir, a);
  const bundle = bundleKey(dir, placed, [asset]);
  if (a.kind !== 'short' || !inputProps.audio) return renderFiles(projectId, a, asset, inputs, inputProps, bundle.slice(0, 8), trace);
  // A cached render needs no mix file, so the cache is checked before the mix is made.
  const expected = keyOf(bundle, await projectMixKey(projectId)).slice(0, 8);
  if (fs.existsSync(path.join(dir, OUT_DIR, `${a.id}-${expected}.mp4`))) {
    log('info', 'promo.render', 'render cache hit', {trace, projectId, asset: a.id, key8: expected});
    return;
  }
  await withProjectMix(projectId, trace, async (mix) => {
    if (mix.missing.length) log('warn', 'promo.render', 'clips with missing samples are left out of the Short', {trace, projectId, asset: a.id, missing: mix.missing});
    // The bundle's public dir is assets/, so the mix is fetched from the studio's file route.
    await renderFiles(projectId, a, asset, inputs, {...inputProps, audioUrl: tokenUrl(fileUrl(projectId, mix.rel))}, keyOf(bundle, mix.key).slice(0, 8), trace);
  });
};

// One render at a time per project; a request for an asset already waiting is merged into it.
const chains = new Map<string, Promise<unknown>>();
const waiting = new Map<string, Set<string>>();

/** Queues renders of the given assets (deduplicated) and resolves when they are done. Never throws:
 * failures are recorded on the asset (status 'error') and logged. */
export const queuePromoRender = (projectId: string, assets: AssetKey[]): Promise<void> => {
  const w = waiting.get(projectId) ?? new Set<string>();
  waiting.set(projectId, w);
  const jobs = assets.filter((a) => !w.has(a.id));
  for (const a of jobs) {
    w.add(a.id);
    setRuntime(projectId, a.id, {status: 'queued'});
  }
  const prev = chains.get(projectId) ?? Promise.resolve();
  const run = prev.then(async () => {
    for (const a of jobs) {
      w.delete(a.id);
      setRuntime(projectId, a.id, {status: 'rendering', progress: 0});
      try {
        await renderOne(projectId, a);
        setRuntime(projectId, a.id, {status: 'idle'});
      } catch (e) {
        const msg = (e as Error)?.message ?? String(e);
        log('error', 'promo.render', 'promo render failed', {projectId, asset: a.id}, e);
        setRuntime(projectId, a.id, {status: 'error', error: msg.slice(0, 4000)});
      }
    }
  });
  chains.set(projectId, run.catch(() => undefined));
  return run.catch(() => undefined);
};

/** PNG of one frame of an asset as its source is now (agent self-review, comment captures).
 * Returns the absolute path. */
export const renderPromoStill = async (projectId: string, a: AssetKey, frame: number): Promise<string> => {
  if (!Number.isInteger(frame) || frame < 0) throw new Error(`frame must be a non-negative integer, got ${frame}`);
  const trace = traceId('promo-still');
  const t0 = performance.now();
  const {dir, placed, inputProps} = await promoInputs(projectId);
  if (!fs.existsSync(path.join(dir, assetFile(a)))) throw new Error(`${assetFile(a)} does not exist`);
  const asset = bundleAsset(dir, a);
  // Named by the render key, so pruning after a render keeps the stills of the same version.
  const key8 = keyOf(bundleKey(dir, placed, [asset]), await mixKeyFor(projectId, a, !!inputProps.audio)).slice(0, 8);
  const out = path.join(dir, STILLS_DIR, `${a.id}-f${frame}-${key8}.png`);
  if (fs.existsSync(out)) return out;
  fs.mkdirSync(path.dirname(out), {recursive: true});
  const ro = renderOptsFor(dir, placed);
  await withBrowserRetry(trace, 'promo still', () =>
    withStackExclusive(ro, () =>
      withPromoBundle(projectId, placed, [asset], async (serveUrl) => {
        const browser = await getBrowser();
        const composition = await selectComposition({serveUrl, id: compositionId(a), inputProps, puppeteerInstance: browser, chromiumOptions: {gl: CONFIG.gl}, timeoutInMilliseconds: ro.timeoutInMilliseconds, logLevel: 'error'});
        if (frame >= composition.durationInFrames) throw new Error(`frame ${frame} is outside ${a.id} (frames 0–${composition.durationInFrames - 1})`);
        const tmp = tmpSibling(out);
        try {
          await renderStill({
            serveUrl,
            composition,
            inputProps,
            frame,
            output: tmp,
            imageFormat: 'png',
            overwrite: true,
            puppeteerInstance: browser,
            chromiumOptions: {gl: CONFIG.gl},
            timeoutInMilliseconds: ro.timeoutInMilliseconds,
            logLevel: 'error',
            onBrowserLog: ({type, text}) => {
              if (type === 'error') log('warn', 'promo.render', 'browser console error during still', {trace, asset: a.id, text: text.slice(0, 1000)});
            },
          });
          fs.renameSync(tmp, out);
        } finally {
          fs.rmSync(tmp, {force: true});
        }
      }),
    ),
  ).catch((e) => {
    log('error', 'promo.render', 'promo still failed', {trace, projectId, asset: a.id, frame}, e);
    throw e;
  });
  log('info', 'promo.render', 'promo still rendered', {trace, projectId, asset: a.id, frame, ms: Math.round(performance.now() - t0)});
  return out;
};

/** Forgets runtime state of a deleted asset. */
export const forgetAsset = (projectId: string, id: string) => {
  rt(projectId).delete(id);
};
