// Single frames: agent QA stills (current source) and comment captures (with a marker or the
// selection outline drawn on top).
import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {renderStill as remotionStill, selectComposition} from '@remotion/renderer';
import sharp from 'sharp';
import type {Ref, SceneId} from '../../shared/types';
import {SCENE_ID_RE} from '../../shared/types';
import {CONFIG} from '../config';
import {log, traceId} from '../log';
import {grabFrame} from '../media';
import {fileUrl, projectDir} from '../projects/store';
import {withBundle} from './bundle';
import {getBrowser, isBrowserFailure, resetBrowser} from './browser';
import {freshClip, readFormat} from './queue';
import {renderOptsFor, withStackExclusive} from '../stacks';
import {hash8, sceneFile, sceneHash, tmpSibling} from './sources';

/** The colour of the marks drawn over a still (a comment's point or region). */
const ORANGE = '#F09A4E';
/** Stills of older versions of a scene are deleted once they are this old. */
const STALE_STILL_GRACE_MS = 10 * 60 * 1000;

const stillsDir = (dir: string) => path.join(dir, '.studio/stills');
const capturesDir = (dir: string) => path.join(dir, '.studio/captures');

const inflight = new Map<string, Promise<string>>();

/** Deletes stills of `sceneId` made from other versions of its source (after a grace period). */
const pruneStills = (dir: string, sceneId: SceneId, currentH8: string) => {
  const re = new RegExp(`^${sceneId.replace(/-/g, '\\-')}-f\\d+-([0-9a-f]{8})\\.png$`);
  let names: string[];
  try {
    names = fs.readdirSync(stillsDir(dir));
  } catch {
    return;
  }
  for (const n of names) {
    const m = re.exec(n);
    if (!m || m[1] === currentH8) continue;
    const p = path.join(stillsDir(dir), n);
    try {
      if (Date.now() - fs.statSync(p).mtimeMs > STALE_STILL_GRACE_MS) fs.rmSync(p, {force: true});
    } catch (e) {
      log('debug', 'render.stills', 'could not prune a stale still', {file: p, error: (e as Error).message});
    }
  }
};

/** PNG of scene-local `frame` from the current source; returns the absolute path. */
export const renderStill = async (projectId: string, sceneId: SceneId, frame: number): Promise<string> => {
  if (!SCENE_ID_RE.test(sceneId)) throw new Error(`invalid scene id "${sceneId}"`);
  if (!Number.isInteger(frame) || frame < 0) throw new Error(`frame must be a non-negative integer, got ${frame}`);
  const dir = projectDir(projectId);
  if (!fs.existsSync(sceneFile(dir, sceneId))) throw new Error(`scenes/${sceneId}.tsx does not exist`);
  const fmt = readFormat(dir);
  const h8 = hash8(sceneHash(dir, sceneId, fmt));
  const out = path.join(stillsDir(dir), `${sceneId}-f${frame}-${h8}.png`);
  if (fs.existsSync(out)) {
    log('debug', 'render.stills', 'still cache hit', {projectId, sceneId, frame, hash: h8});
    return out;
  }
  const existing = inflight.get(out);
  if (existing) return existing;
  const job = (async () => {
    const trace = traceId('still');
    const t0 = performance.now();
    fs.mkdirSync(stillsDir(dir), {recursive: true});
    const inputProps = {...fmt, handleSeconds: CONFIG.handleSeconds};
    const ro = renderOptsFor(dir, [sceneId]);
    const attempt = () =>
      withStackExclusive(ro, () =>
        withBundle(projectId, [sceneId], async (serveUrl) => {
          const browser = await getBrowser();
          const composition = await selectComposition({serveUrl, id: `scene-${sceneId}`, inputProps, puppeteerInstance: browser, chromiumOptions: {gl: CONFIG.gl}, timeoutInMilliseconds: ro.timeoutInMilliseconds, logLevel: 'error'});
          if (frame >= composition.durationInFrames) {
            log('warn', 'render.stills', 'still frame outside the scene', {trace, projectId, sceneId, frame, frames: composition.durationInFrames});
            throw new Error(`frame ${frame} is outside scene ${sceneId} (frames 0–${composition.durationInFrames - 1}, including the ${CONFIG.handleSeconds} s tail handle)`);
          }
          const tmp = tmpSibling(out);
          try {
            await remotionStill({
              serveUrl,
              composition,
              inputProps,
              frame,
              output: tmp,
              imageFormat: 'png',
              overwrite: true,
              puppeteerInstance: browser, chromiumOptions: {gl: CONFIG.gl},
              timeoutInMilliseconds: ro.timeoutInMilliseconds,
              logLevel: 'error',
              onBrowserLog: ({type, text}) => {
                if (type === 'error') log('warn', 'render.stills', 'browser console error during still', {trace, sceneId, text: text.slice(0, 1000)});
              },
            });
            fs.renameSync(tmp, out);
          } finally {
            fs.rmSync(tmp, {force: true});
          }
        }),
      );
    try {
      try {
        await attempt();
      } catch (e) {
        if (!isBrowserFailure(e)) throw e;
        log('warn', 'render.stills', 'still lost the browser; retrying once with a new one', {trace, projectId, sceneId, frame, attempt: 2}, e);
        await resetBrowser('browser failure during still');
        await attempt();
      }
    } catch (e) {
      log('error', 'render.stills', 'still render failed', {trace, projectId, sceneId, frame, hash: h8, ms: Math.round(performance.now() - t0)}, e);
      throw e;
    }
    log('info', 'render.stills', 'still rendered', {trace, projectId, sceneId, frame, hash: h8, ms: Math.round(performance.now() - t0)});
    pruneStills(dir, sceneId, h8);
    return out;
  })();
  inflight.set(out, job);
  try {
    return await job;
  } finally {
    inflight.delete(out);
  }
};

// ---------- captures ----------
const esc = (n: number) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : 0);

/** What a capture marks: a point, or a free-form region (composition / asset px). */
export type Mark = {kind: 'point'; x: number; y: number} | {kind: 'region'; polygon: [number, number][]};

/** SVG drawn over a frame: a ring + crosshair at a point, or the selection outline with the outside dimmed. */
export const markerSvg = (ref: Mark, width: number, height: number, imgW: number, imgH: number): string => {
  const k = Math.min(width, height) / 1080;
  const open = `<svg xmlns="http://www.w3.org/2000/svg" width="${imgW}" height="${imgH}" viewBox="0 0 ${width} ${height}">`;
  if (ref.kind === 'point') {
    const x = esc(ref.x);
    const y = esc(ref.y);
    const r = esc(30 * k);
    const gap = esc(12 * k);
    const arm = esc(56 * k);
    const lines = [
      [x - arm, y, x - gap, y],
      [x + gap, y, x + arm, y],
      [x, y - arm, x, y - gap],
      [x, y + gap, x, y + arm],
    ]
      .map(([x1, y1, x2, y2]) => `M${esc(x1)} ${esc(y1)}L${esc(x2)} ${esc(y2)}`)
      .join('');
    // A dark under-stroke keeps the marker visible on light and orange content alike.
    return `${open}<g fill="none" stroke-linecap="round">
<circle cx="${x}" cy="${y}" r="${r}" stroke="#000" stroke-opacity="0.55" stroke-width="${esc(11 * k)}"/>
<path d="${lines}" stroke="#000" stroke-opacity="0.55" stroke-width="${esc(9 * k)}"/>
<circle cx="${x}" cy="${y}" r="${r}" stroke="${ORANGE}" stroke-width="${esc(6 * k)}"/>
<path d="${lines}" stroke="${ORANGE}" stroke-width="${esc(4 * k)}"/>
<circle cx="${x}" cy="${y}" r="${esc(3.5 * k)}" fill="${ORANGE}" stroke="none"/>
</g></svg>`;
  }
  const pts = ref.polygon.map(([px, py]) => `${esc(px)} ${esc(py)}`);
  const poly = `M${pts.join('L')}Z`;
  return `${open}
<path d="M0 0H${width}V${height}H0Z ${poly}" fill="#000" fill-opacity="0.45" fill-rule="evenodd"/>
<path d="${poly}" fill="none" stroke="#000" stroke-opacity="0.55" stroke-width="${esc(9 * k)}" stroke-linejoin="round"/>
<path d="${poly}" fill="none" stroke="${ORANGE}" stroke-width="${esc(5 * k)}" stroke-linejoin="round"/>
</svg>`;
};

export const stamp = (d = new Date()) => {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

/** Frame capture for a point/region ref with the marker drawn; null for scene refs. */
export const captureRef = async (projectId: string, ref: Ref): Promise<{path: string; url: string} | null> => {
  if (ref.kind !== 'point' && ref.kind !== 'region') return null;
  const trace = traceId('capture');
  const t0 = performance.now();
  const dir = projectDir(projectId);
  if (!SCENE_ID_RE.test(ref.sceneId)) throw new Error(`invalid scene id "${ref.sceneId}"`);
  if (ref.kind === 'region' && ref.polygon.length < 3) throw new Error('a region needs at least 3 polygon points');
  const frame = Math.max(0, Math.round(ref.frame));
  const fmt = readFormat(dir);

  // Prefer the fresh clip (exact pixels the user saw, no browser needed); else render the frame.
  let source: string | null = null;
  let from: 'clip' | 'still' = 'clip';
  const clip = freshClip(projectId, ref.sceneId);
  if (clip) {
    const tmp = path.join(capturesDir(dir), `.tmp-${process.pid}-${randomBytes(4).toString('hex')}-${ref.sceneId}-f${frame}.png`);
    try {
      fs.mkdirSync(capturesDir(dir), {recursive: true});
      await grabFrame(clip, frame, fmt.fps, tmp);
      source = tmp;
    } catch (e) {
      log('warn', 'render.stills', 'frame grab from the clip failed; rendering a still instead', {trace, projectId, sceneId: ref.sceneId, frame}, e);
      fs.rmSync(tmp, {force: true});
    }
  }
  if (!source) {
    from = 'still';
    source = await renderStill(projectId, ref.sceneId, frame);
  }

  try {
    const img = sharp(source);
    const meta = await img.metadata();
    const imgW = meta.width ?? fmt.width;
    const imgH = meta.height ?? fmt.height;
    const svg = markerSvg(ref, fmt.width, fmt.height, imgW, imgH);
    fs.mkdirSync(capturesDir(dir), {recursive: true});
    // Unique per call: refs of one message are captured in parallel and may share scene and frame.
    const name = `${stamp()}-${ref.sceneId}-f${frame}-${randomBytes(3).toString('hex')}.png`;
    const out = path.join(capturesDir(dir), name);
    await img.composite([{input: Buffer.from(svg), top: 0, left: 0}]).png().toFile(out);
    const rel = `.studio/captures/${name}`;
    log('info', 'render.stills', 'capture written', {trace, projectId, sceneId: ref.sceneId, kind: ref.kind, frame, from, file: rel, ms: Math.round(performance.now() - t0)});
    return {path: out, url: fileUrl(projectId, rel)};
  } catch (e) {
    log('error', 'render.stills', 'drawing the capture failed', {trace, projectId, sceneId: ref.sceneId, kind: ref.kind, frame, from}, e);
    throw e;
  } finally {
    if (from === 'clip' && source) fs.rmSync(source, {force: true});
  }
};
