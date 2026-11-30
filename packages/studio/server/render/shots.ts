// Shots: single frames of scenes, rendered through the bundle's `shots` composition. Every shot a
// page is given shares that page, and the shots of one scene share one mounted scene, so asking for
// six frames of a scene costs one mount and six captures instead of six mounts. A scene's mount is
// where the time goes (a story stage draws every card it shows before its first frame).
//
// A shot is cached by the content hash of its scene: the same frame of unchanged source is never
// rendered twice, whoever asks (an agent's stills, a seam, a contact sheet, the critic, the audit).
//
// Quality. 'final' is the picture the video shows (the same pixels as composition scene-<id>).
// 'draft' is what a scene is checked by: the same positions, colours, shadows and timing, with
// softer cards where the scene's stack can draw them faster. Draft pages are light, so several
// render at once (as many as pages may draw at once); a final page of a stack that needs the
// browser to itself still takes the shared browser's lane.
import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {renderFrames, selectComposition} from '@remotion/renderer';
import {SCENE_ID_RE, type SceneId} from '../../shared/types';
import {CONFIG} from '../config';
import {log, traceId} from '../log';
import {loadProject, loadVoiceTimeline, projectDir, readTimings, resolveClips} from '../projects/store';
import {explainRenderError, renderOptsFor, withStackExclusive} from '../stacks';
import {getBrowser, isBrowserFailure, resetBrowserIf, withRenderPage} from './browser';
import {withBundle} from './bundle';
import {readFormat} from './queue';
import {hash8, readSceneHeader, sceneFile, sceneHash, sharedDigest, type Format} from './sources';

export type ShotQuality = 'draft' | 'final';
export type ShotRequest = {sceneId: SceneId; frame: number};
export type ShotResult = {sceneId: SceneId; frame: number; path: string} | {sceneId: SceneId; frame: number; error: string};

const SHOTS_COMPOSITION_ID = 'shots';
/** Shots of older versions of a scene are deleted once they are this old. */
const STALE_SHOT_GRACE_MS = 10 * 60 * 1000;
/** Work folders a dead process left behind are removed once they are this old. */
const STALE_WORK_MS = 60 * 60 * 1000;
const DRAFT_JPEG_QUALITY = 92;

const stillsDir = (dir: string) => path.join(dir, '.studio/stills');

/** Where a shot is kept. A final shot has the name a still of the scene always had. */
export const shotFile = (dir: string, sceneId: SceneId, frame: number, h8: string, quality: ShotQuality): string =>
  path.join(stillsDir(dir), quality === 'draft' ? `${sceneId}-f${frame}-${h8}-d.jpg` : `${sceneId}-f${frame}-${h8}.png`);

const SHOT_NAME_RE = (sceneId: SceneId) => new RegExp(`^${sceneId.replace(/-/g, '\\-')}-f\\d+-([0-9a-f]{8})(?:-d\\.jpg|\\.png)$`);

/** Deletes shots of `sceneId` made from other versions of its source (after a grace period: an
 * agent may still be reading the ones it was just given). */
export const pruneShots = (dir: string, sceneId: SceneId, currentH8: string): void => {
  const re = SHOT_NAME_RE(sceneId);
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
      if (Date.now() - fs.statSync(p).mtimeMs > STALE_SHOT_GRACE_MS) fs.rmSync(p, {force: true});
    } catch (e) {
      log('debug', 'render.shots', 'could not prune a stale shot', {file: p, error: (e as Error).message});
    }
  }
};

const removeStaleWork = (dir: string) => {
  let names: string[];
  try {
    names = fs.readdirSync(stillsDir(dir));
  } catch {
    return;
  }
  for (const n of names) {
    if (!n.startsWith('.shots-')) continue;
    const p = path.join(stillsDir(dir), n);
    try {
      if (Date.now() - fs.statSync(p).mtimeMs > STALE_WORK_MS) {
        fs.rmSync(p, {recursive: true, force: true});
        log('debug', 'render.shots', 'removed an abandoned work folder', {dir: p});
      }
    } catch (e) {
      log('debug', 'render.shots', 'could not remove an abandoned work folder', {dir: p, error: (e as Error).message});
    }
  }
};

// ---------- scene lengths ----------

/** Frames of each scene's beat (cut to cut) on the project's timeline; a scene whose length cannot
 * be told (no timings, an invalid header) is left out. */
export const sceneBeatFrames = async (projectId: string, sceneIds: readonly SceneId[]): Promise<Map<SceneId, number>> => {
  const out = new Map<SceneId, number>();
  const dir = projectDir(projectId);
  try {
    await loadVoiceTimeline();
    const [project, timings] = await Promise.all([loadProject(projectId), readTimings(projectId)]);
    const clips = resolveClips(project, timings).clips;
    for (const id of new Set(sceneIds)) {
      const beat = readSceneHeader(dir, id)?.beat;
      const frames = beat === undefined ? undefined : clips[beat]?.frames;
      if (frames && frames > 0) out.set(id, frames);
    }
  } catch (e) {
    log('warn', 'render.shots', 'scene lengths could not be resolved; frames are not checked against them', {projectId, scenes: [...new Set(sceneIds)]}, e);
  }
  return out;
};

// ---------- rendering ----------

type Job = {req: ShotRequest; file: string; settle: (r: {path: string} | {error: string}) => void};

/** One page: a `shots` composition of `jobs` (grouped by scene), every frame written to its file. */
const renderPage = async (o: {projectId: string; dir: string; fmt: Format; serveUrl: string; jobs: Job[]; quality: ShotQuality; timeoutMs: number; trace: string}): Promise<void> => {
  const {dir, fmt, serveUrl, jobs, quality, trace} = o;
  const t0 = performance.now();
  const shots = jobs.map((j) => j.req);
  const inputProps = {...fmt, handleSeconds: CONFIG.handleSeconds, shots, ...(quality === 'draft' ? {quality: 'draft'} : {})};
  const work = path.join(stillsDir(dir), `.shots-${process.pid}-${randomBytes(4).toString('hex')}`);
  const browser = await getBrowser();
  try {
    const composition = await selectComposition({serveUrl, id: SHOTS_COMPOSITION_ID, inputProps, puppeteerInstance: browser, chromiumOptions: {gl: CONFIG.gl}, timeoutInMilliseconds: o.timeoutMs, logLevel: 'error'});
    await renderFrames({
      serveUrl,
      composition,
      inputProps,
      frameRange: [0, shots.length - 1],
      outputDir: work,
      imageFormat: quality === 'draft' ? 'jpeg' : 'png',
      ...(quality === 'draft' ? {jpegQuality: DRAFT_JPEG_QUALITY} : {}),
      // One tab: its frames are the shots in order, so a scene is mounted once.
      concurrency: 1,
      puppeteerInstance: browser,
      chromiumOptions: {gl: CONFIG.gl},
      timeoutInMilliseconds: o.timeoutMs,
      logLevel: 'error',
      onStart: () => undefined,
      onFrameUpdate: () => undefined,
      onBrowserLog: ({type, text}) => {
        if (type === 'error') log('warn', 'render.shots', 'browser console error during shots', {trace, scenes: [...new Set(shots.map((s) => s.sceneId))], text: text.slice(0, 1000)});
      },
    });
    // The renderer names its frames element-<index>, zero-padded to the longest index.
    const byIndex = new Map<number, string>();
    for (const n of fs.readdirSync(work)) {
      const m = /^element-(\d+)\.(?:png|jpe?g)$/.exec(n);
      if (m) byIndex.set(Number(m[1]), path.join(work, n));
    }
    for (const [i, job] of jobs.entries()) {
      const src = byIndex.get(i);
      if (!src) {
        log('error', 'render.shots', 'the renderer wrote no frame for a shot', {trace, sceneId: job.req.sceneId, frame: job.req.frame, index: i, written: byIndex.size});
        job.settle({error: `no picture was rendered for frame ${job.req.frame} of ${job.req.sceneId}`});
        continue;
      }
      fs.renameSync(src, job.file);
      job.settle({path: job.file});
    }
    log('debug', 'render.shots', 'page rendered', {trace, projectId: o.projectId, quality, scenes: [...new Set(shots.map((s) => s.sceneId))], shots: shots.length, ms: Math.round(performance.now() - t0)});
  } catch (e) {
    // Whoever catches this decides between a retry and failing the shots; the browser the page
    // ran in travels with the error so only that one is ever closed.
    throw Object.assign(e as Error, {shotsBrowser: browser});
  } finally {
    fs.rmSync(work, {recursive: true, force: true});
  }
};

const failJobs = (dir: string, jobs: Job[], e: unknown) => {
  for (const sceneId of new Set(jobs.map((j) => j.req.sceneId))) {
    const error = `Render failed: ${explainRenderError(dir, sceneId, e).slice(0, 3000)}`;
    for (const j of jobs) if (j.req.sceneId === sceneId) j.settle({error});
  }
};

/** A page with one retry in a new browser when the browser died, and with its scenes rendered one
 * by one when the page failed for another reason, so a scene that throws costs only its own shots. */
const renderPageIsolated = async (o: Parameters<typeof renderPage>[0]): Promise<void> => {
  const scenes = [...new Set(o.jobs.map((j) => j.req.sceneId))];
  const attempt = async (jobs: Job[]): Promise<unknown | null> => {
    try {
      await renderPage({...o, jobs});
      return null;
    } catch (e) {
      if (!isBrowserFailure(e)) return e;
      log('warn', 'render.shots', 'shots lost the browser; retrying once with a new one', {trace: o.trace, projectId: o.projectId, scenes: [...new Set(jobs.map((j) => j.req.sceneId))], attempt: 2}, e);
      await resetBrowserIf((e as {shotsBrowser?: unknown}).shotsBrowser, 'browser failure during shots');
      try {
        await renderPage({...o, jobs});
        return null;
      } catch (e2) {
        return e2;
      }
    }
  };
  const failure = await attempt(o.jobs);
  if (failure === null) return;
  if (scenes.length === 1) {
    log('warn', 'render.shots', 'shots of a scene failed', {trace: o.trace, projectId: o.projectId, sceneId: scenes[0], shots: o.jobs.length}, failure);
    failJobs(o.dir, o.jobs, failure);
    return;
  }
  log('warn', 'render.shots', 'a page of several scenes failed; rendering its scenes one by one', {trace: o.trace, projectId: o.projectId, scenes}, failure);
  for (const sceneId of scenes) {
    const jobs = o.jobs.filter((j) => j.req.sceneId === sceneId);
    const e = await attempt(jobs);
    if (e !== null) {
      log('warn', 'render.shots', 'shots of a scene failed', {trace: o.trace, projectId: o.projectId, sceneId, shots: jobs.length}, e);
      failJobs(o.dir, jobs, e);
    }
  }
};

/** Splits scenes over `n` pages, the busiest scenes first, each to the page with the least work. */
export const planPages = <T extends {req: ShotRequest}>(jobs: T[], n: number): T[][] => {
  const byScene = new Map<SceneId, T[]>();
  for (const j of jobs) byScene.set(j.req.sceneId, [...(byScene.get(j.req.sceneId) ?? []), j]);
  const pages: {load: number; jobs: T[]}[] = Array.from({length: Math.max(1, Math.min(n, byScene.size))}, () => ({load: 0, jobs: []}));
  // A scene's mount weighs several captures; the weights only have to rank pages.
  const MOUNT = 10;
  for (const group of [...byScene.values()].sort((a, b) => b.length - a.length)) {
    const page = pages.reduce((best, p) => (p.load < best.load ? p : best));
    page.jobs.push(...group.sort((a, b) => a.req.frame - b.req.frame));
    page.load += MOUNT + group.length;
  }
  return pages.filter((p) => p.jobs.length).map((p) => p.jobs);
};

const renderJobs = async (o: {projectId: string; dir: string; fmt: Format; jobs: Job[]; quality: ShotQuality; trace: string}): Promise<void> => {
  const {projectId, dir, jobs, quality} = o;
  const sceneIds = [...new Set(jobs.map((j) => j.req.sceneId))].sort();
  const run = (ids: SceneId[], these: Job[]) => {
    const ro = renderOptsFor(dir, ids);
    return withBundle(projectId, ids, async (serveUrl) => {
      const page = (pageJobs: Job[]) => renderPageIsolated({projectId, dir, fmt: o.fmt, serveUrl, jobs: pageJobs, quality, timeoutMs: ro.timeoutInMilliseconds, trace: o.trace});
      if (quality === 'draft') await Promise.all(planPages(these, CONFIG.renderPages).map((pageJobs) => withRenderPage(() => page(pageJobs))));
      else await withStackExclusive(ro, () => page(planPages(these, 1)[0]));
    });
  };
  try {
    await run(sceneIds, jobs);
    return;
  } catch (e) {
    // What reaches here failed before any page ran: the bundle could not be built.
    if (sceneIds.length === 1) {
      log('warn', 'render.shots', 'the scene could not be bundled for its shots', {trace: o.trace, projectId, sceneId: sceneIds[0]}, e);
      for (const j of jobs) j.settle({error: (e as Error)?.message ?? String(e)});
      return;
    }
    log('warn', 'render.shots', 'the scenes could not be bundled together; bundling them one by one', {trace: o.trace, projectId, scenes: sceneIds}, e);
  }
  // One scene that does not compile must not cost the others their shots.
  for (const id of sceneIds) {
    const these = jobs.filter((j) => j.req.sceneId === id);
    try {
      await run([id], these);
    } catch (e) {
      log('warn', 'render.shots', 'the scene could not be bundled for its shots', {trace: o.trace, projectId, sceneId: id}, e);
      for (const j of these) j.settle({error: (e as Error)?.message ?? String(e)});
    }
  }
};

/** Shots being rendered right now, by file: a second request for one waits for the first. */
const inflight = new Map<string, Promise<{path: string} | {error: string}>>();

/**
 * Renders the shots that are not cached and returns one result per request, in order. A shot that
 * cannot be rendered (unknown scene, a frame outside it, a scene that throws) has `error`; the
 * others are unaffected. Never throws for a shot's own failure.
 */
export const renderShots = async (projectId: string, requests: readonly ShotRequest[], opts: {quality: ShotQuality}): Promise<ShotResult[]> => {
  const trace = traceId('shots');
  const t0 = performance.now();
  const dir = projectDir(projectId);
  const fmt = readFormat(dir);
  const results: (ShotResult | undefined)[] = requests.map(() => undefined);
  const fail = (i: number, error: string) => {
    results[i] = {sceneId: requests[i].sceneId, frame: requests[i].frame, error};
  };
  const known = [...new Set(requests.map((r) => r.sceneId))].filter((id) => SCENE_ID_RE.test(id) && fs.existsSync(sceneFile(dir, id)));
  const lengths = await sceneBeatFrames(projectId, known);
  const handle = Math.round(CONFIG.handleSeconds * fmt.fps);
  let digest: string;
  try {
    digest = sharedDigest(dir);
  } catch (e) {
    log('error', 'render.shots', 'the project sources could not be hashed; no shot was rendered', {trace, projectId}, e);
    throw e;
  }
  const h8s = new Map<SceneId, string>();
  const mine = new Map<string, Job & {promise: Promise<{path: string} | {error: string}>}>();
  const waits: {i: number; file: string; promise: Promise<{path: string} | {error: string}>}[] = [];
  let cached = 0;
  for (const [i, r] of requests.entries()) {
    if (!SCENE_ID_RE.test(r.sceneId)) {
      fail(i, `invalid scene id "${r.sceneId}"`);
      continue;
    }
    if (!Number.isInteger(r.frame) || r.frame < 0) {
      fail(i, `frame must be a non-negative integer, got ${r.frame}`);
      continue;
    }
    if (!known.includes(r.sceneId)) {
      fail(i, `scenes/${r.sceneId}.tsx does not exist`);
      continue;
    }
    const beat = lengths.get(r.sceneId);
    if (beat !== undefined && r.frame >= beat + handle) {
      log('warn', 'render.shots', 'shot frame outside the scene', {trace, projectId, sceneId: r.sceneId, frame: r.frame, frames: beat + handle});
      fail(i, `frame ${r.frame} is outside scene ${r.sceneId} (frames 0–${beat + handle - 1}, including the ${CONFIG.handleSeconds} s tail handle)`);
      continue;
    }
    let h8 = h8s.get(r.sceneId);
    if (!h8) h8s.set(r.sceneId, (h8 = hash8(sceneHash(dir, r.sceneId, fmt, digest))));
    const file = shotFile(dir, r.sceneId, r.frame, h8, opts.quality);
    if (fs.existsSync(file)) {
      results[i] = {sceneId: r.sceneId, frame: r.frame, path: file};
      cached++;
      continue;
    }
    const own = mine.get(file);
    const other = own?.promise ?? inflight.get(file);
    if (other) {
      waits.push({i, file, promise: other});
      continue;
    }
    let settle!: Job['settle'];
    const promise = new Promise<{path: string} | {error: string}>((resolve) => (settle = resolve));
    inflight.set(file, promise);
    mine.set(file, {req: {sceneId: r.sceneId, frame: r.frame}, file, settle, promise});
    waits.push({i, file, promise});
  }

  if (mine.size) {
    fs.mkdirSync(stillsDir(dir), {recursive: true});
    removeStaleWork(dir);
    const jobs = [...mine.values()];
    try {
      await renderJobs({projectId, dir, fmt, jobs, quality: opts.quality, trace});
    } catch (e) {
      // Nothing above is meant to throw; whatever did must not leave a waiter hanging.
      log('error', 'render.shots', 'rendering shots failed unexpectedly', {trace, projectId, shots: jobs.length}, e);
      for (const j of jobs) j.settle({error: (e as Error)?.message ?? String(e)});
    } finally {
      // A job no page settled (it cannot happen while every path above settles) fails here rather
      // than leaving its waiters pending for ever.
      for (const j of jobs) j.settle({error: `no picture was rendered for frame ${j.req.frame} of ${j.req.sceneId}`});
      for (const file of mine.keys()) inflight.delete(file);
    }
  }
  for (const w of waits) {
    const r = await w.promise;
    const req = requests[w.i];
    results[w.i] = 'path' in r ? {sceneId: req.sceneId, frame: req.frame, path: r.path} : {sceneId: req.sceneId, frame: req.frame, error: r.error};
  }
  for (const [sceneId, h8] of h8s) pruneShots(dir, sceneId, h8);
  const out = results.map((r, i) => r ?? {sceneId: requests[i].sceneId, frame: requests[i].frame, error: 'the shot was not rendered'});
  const failed = out.filter((r) => 'error' in r).length;
  log(failed ? 'warn' : 'info', 'render.shots', 'shots rendered', {
    trace,
    projectId,
    quality: opts.quality,
    scenes: h8s.size,
    shots: requests.length,
    cached,
    rendered: mine.size,
    shared: waits.length - mine.size,
    failed,
    ms: Math.round(performance.now() - t0),
  });
  return out;
};
