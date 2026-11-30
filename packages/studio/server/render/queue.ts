// Scene clip rendering: content-hash cache, a per-project queue, live SceneRuntime status
// (hourglass in the UI) and reactions to source changes and agent turns.
//
// Flow per project: changes mark scenes dirty → (held while an agent turn edits the project, else
// debounced) → type/contract check of the dirty scenes → failures get status 'error' → the rest
// are 'queued' and rendered in order (placed scenes first), as many at once as there are render
// lanes → 'idle' with a fresh clip and a thumbnail. Clips live at renders/<id>-<hash8>.mp4; a scene keeps only its newest clip: a re-render
// deletes the clip it replaces with its thumbnail and preview proxy.
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {renderMedia, selectComposition} from '@remotion/renderer';
import {VERSE_ID, VERSE_PAGE_FRAME, type Project, type SceneId, type SceneRuntime} from '../../shared/types';
import {checkCuePhrases} from '../build/cues';
import {checkProjectDetailed, formatDiagnostics, type Diagnostic} from '../check';
import {CONFIG} from '../config';
import {bus} from '../events';
import {broadcast} from '../hub';
import {log, traceId} from '../log';
import {makeThumb} from '../media';
import {explainRenderError, renderOptsFor, stackWatchDirs} from '../stacks';
import {STYLE_SNAPSHOT} from '../style';
import {fileUrl, loadProject, loadVoiceTimeline, projectDir, readTimings, resolveClips} from '../projects/store';
import {pageFiles} from '../verse/pages';
import {withBundle} from './bundle';
import {pruneOrphanProxies, warmClip, warmProject} from './preview';
import {exclusiveRender, getBrowser, isBrowserFailure, renderLane, resetBrowser} from './browser';
import {hash8, listSceneIds, readSceneHeader, sceneFile, sceneHash, sharedDigest, tmpSibling, type Format} from './sources';

const DEBOUNCE_MS = 1500;
const PROGRESS_INTERVAL_MS = 250;
const THUMB_AT = 0.6;
const STALE_TMP_MS = 60 * 60 * 1000;

type Settled = {ok: true; file: string} | {ok: false; error: string};
type PState = {
  id: string;
  dir: string;
  runtime: Record<SceneId, SceneRuntime>;
  /** Active agent turns; rendering waits while > 0. */
  hold: number;
  dirty: Set<SceneId>;
  forced: Set<SceneId>;
  /** Scenes of the batch being processed that have not settled yet. */
  inFlight: Set<SceneId>;
  timer: NodeJS.Timeout | null;
  running: Promise<void> | null;
  /** The clips being rendered ahead of the end of a build's turn (see `renderAhead`). */
  ahead: Promise<void> | null;
  /** Set to end a render-ahead after the clips it is rendering. */
  aheadStop: boolean;
  /** 'settled' (sceneId, Settled) after each scene is checked/rendered/failed. */
  events: EventEmitter;
};

const states = new Map<string, PState>();

// ---------- helpers ----------
const RENDER_RE = (id: SceneId) => new RegExp(`^${id.replace(/[-]/g, '\\-')}-([0-9a-f]{8})\\.mp4$`);
const rendersDir = (dir: string) => path.join(dir, 'renders');
const thumbsDir = (dir: string) => path.join(dir, '.studio/thumbs');
const renderRel = (id: SceneId, h8: string) => `renders/${id}-${h8}.mp4`;
const thumbRel = (id: SceneId, h8: string) => `.studio/thumbs/${id}-${h8}.jpg`;

/** Project format read synchronously (project.json is written atomically by the store). */
const readFormat = (dir: string): Format => {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8')) as Partial<Project>;
    if (p.fps && p.width && p.height) return {fps: p.fps, width: p.width, height: p.height};
    log('warn', 'render.queue', 'project.json has no format; using 60 fps 1920×1080', {dir});
  } catch (e) {
    log('warn', 'render.queue', 'cannot read project format; using 60 fps 1920×1080', {dir}, e);
  }
  return {fps: 60, width: 1920, height: 1080};
};

/** Existing clips of a scene, newest first. */
const listRenders = (dir: string, id: SceneId): {name: string; h8: string; mtimeMs: number}[] => {
  let names: string[];
  try {
    names = fs.readdirSync(rendersDir(dir));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'render.queue', 'cannot list renders', {dir}, e);
    return [];
  }
  const re = RENDER_RE(id);
  const out: {name: string; h8: string; mtimeMs: number}[] = [];
  for (const name of names) {
    const m = re.exec(name);
    if (!m) continue;
    try {
      out.push({name, h8: m[1], mtimeMs: fs.statSync(path.join(rendersDir(dir), name)).mtimeMs});
    } catch {
      // deleted concurrently
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
};

const renderInfo = (st: PState, id: SceneId, h8: string, fresh: boolean) => ({
  file: renderRel(id, h8),
  url: fileUrl(st.id, renderRel(id, h8)),
  hash: h8,
  fresh,
});

const thumbUrlIfExists = (st: PState, id: SceneId, h8: string) =>
  fs.existsSync(path.join(st.dir, thumbRel(id, h8))) ? fileUrl(st.id, thumbRel(id, h8)) : undefined;

const removeStaleTmp = (dir: string) => {
  for (const sub of ['renders', '.studio/stills', '.studio/captures', '.studio/thumbs', 'exports']) {
    let names: string[];
    try {
      names = fs.readdirSync(path.join(dir, sub));
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.startsWith('.tmp-')) continue;
      const p = path.join(dir, sub, n);
      try {
        if (Date.now() - fs.statSync(p).mtimeMs > STALE_TMP_MS) {
          fs.rmSync(p, {force: true});
          log('debug', 'render.queue', 'removed stale temp file', {file: p});
        }
      } catch (e) {
        log('debug', 'render.queue', 'could not remove temp file', {file: p, error: (e as Error).message});
      }
    }
  }
};

// ---------- state ----------
/** Builds a project's runtime from the clips already on disk, then queues missing/stale scenes. */
const initState = (projectId: string): PState => {
  const dir = projectDir(projectId);
  const st: PState = {id: projectId, dir, runtime: {}, hold: 0, dirty: new Set(), forced: new Set(), inFlight: new Set(), timer: null, running: null, ahead: null, aheadStop: false, events: new EventEmitter()};
  st.events.setMaxListeners(0);
  states.set(projectId, st);
  const t0 = performance.now();
  try {
    removeStaleTmp(dir);
    const fmt = readFormat(dir);
    const digest = sharedDigest(dir);
    const thumbless: {id: SceneId; h8: string}[] = [];
    const sceneIds = listSceneIds(dir);
    pruneDeletedScenes(st, sceneIds);
    for (const id of sceneIds) {
      const h8 = hash8(sceneHash(dir, id, fmt, digest));
      const renders = listRenders(dir, id);
      const current = renders.find((r) => r.h8 === h8);
      const shown = current ?? renders[0];
      // A scene keeps one clip; more than one is what a crash between a render and its prune leaves.
      if (shown && renders.length > 1) {
        for (const r of renders) if (r.h8 !== shown.h8) deleteRender(st, id, r.h8);
        log('info', 'render.queue', 'removed older clips of a scene at startup', {projectId, sceneId: id, kept: shown.h8, removed: renders.length - 1});
      }
      const rt: SceneRuntime = {status: 'idle'};
      if (shown) {
        rt.render = renderInfo(st, id, shown.h8, Boolean(current));
        rt.thumbUrl = thumbUrlIfExists(st, id, shown.h8);
        if (!rt.thumbUrl) thumbless.push({id, h8: shown.h8});
      }
      st.runtime[id] = rt;
      if (!current) st.dirty.add(id);
    }
    log('info', 'render.queue', 'scene runtime initialised from disk', {
      projectId,
      scenes: Object.keys(st.runtime).length,
      fresh: Object.values(st.runtime).filter((r) => r.render?.fresh).length,
      toRender: [...st.dirty],
      ms: Math.round(performance.now() - t0),
    });
    for (const t of thumbless) void ensureThumb(st, t.id, t.h8);
    warmProject(
      projectId,
      Object.entries(st.runtime).flatMap(([sceneId, rt]) => (rt.render?.fresh ? [{sceneId, file: rt.render.file}] : [])),
    );
    if (st.dirty.size) schedule(st, 0);
  } catch (e) {
    log('error', 'render.queue', 'could not initialise scene runtime from disk', {projectId}, e);
  }
  return st;
};

const state = (projectId: string): PState => states.get(projectId) ?? initState(projectId);

const settle = (st: PState, id: SceneId, result: Settled) => {
  st.inFlight.delete(id);
  if (result.ok && result.file) warmClip(st.id, result.file);
  st.events.emit('settled', id, result);
};

/** Marks scenes for (re)processing on request; scenes already in the running batch are not re-queued
 * unless forced, because the running batch settles them with the current source. */
const request = (st: PState, ids: SceneId[], force: boolean) => {
  for (const id of ids) {
    if (!force && st.inFlight.has(id)) continue;
    st.dirty.add(id);
    if (force) st.forced.add(id);
  }
};

/** Marks the clips of `ids` stale as soon as their source no longer matches the render. Re-rendering
 * waits for the debounce and the type check; the preview plays a fresh render instead of the live
 * code, so it has to stop trusting the old one right away. */
const markStale = (st: PState, ids: SceneId[], reason: string) => {
  const candidates = ids.filter((id) => st.runtime[id]?.render?.fresh);
  if (!candidates.length) return;
  let fmt: Format;
  let digest: string;
  try {
    fmt = readFormat(st.dir);
    digest = sharedDigest(st.dir);
  } catch (e) {
    log('warn', 'render.queue', 'cannot hash sources; changed clips stay marked fresh until the render pass', {projectId: st.id, reason, scenes: candidates}, e);
    return;
  }
  const stale: SceneId[] = [];
  for (const id of candidates) {
    const render = st.runtime[id]?.render;
    if (!render) continue;
    try {
      if (hash8(sceneHash(st.dir, id, fmt, digest)) === render.hash) continue;
      setSceneStatus(st.id, id, {render: {...render, fresh: false}});
      stale.push(id);
    } catch (e) {
      log('warn', 'render.queue', 'cannot hash a changed scene; its clip stays marked fresh until the render pass', {projectId: st.id, sceneId: id, reason}, e);
    }
  }
  if (stale.length) log('debug', 'render.queue', 'clips marked stale', {projectId: st.id, reason, scenes: stale});
};

const waitSettled = (st: PState, ids: SceneId[]): Promise<Map<SceneId, Settled>> =>
  new Promise((resolve) => {
    const pending = new Set(ids);
    const results = new Map<SceneId, Settled>();
    if (!pending.size) return resolve(results);
    const on = (id: SceneId, r: Settled) => {
      if (!pending.has(id)) return;
      pending.delete(id);
      results.set(id, r);
      if (!pending.size) {
        st.events.off('settled', on);
        resolve(results);
      }
    };
    st.events.on('settled', on);
  });

const schedule = (st: PState, delay = DEBOUNCE_MS) => {
  if (st.timer) clearTimeout(st.timer);
  st.timer = null;
  if (st.hold > 0) {
    log('debug', 'render.queue', 'render held while an agent turn is active', {projectId: st.id, hold: st.hold, dirty: [...st.dirty]});
    return;
  }
  st.timer = setTimeout(() => {
    st.timer = null;
    kick(st);
  }, delay);
};

const kick = (st: PState) => {
  // A render-ahead finishes the clips it has started first; it kicks the queue when it ends.
  if (st.running || st.ahead || st.hold > 0 || !st.dirty.size) return;
  st.running = drain(st)
    .catch((e) => {
      // Never leave waiters (exports, render requests) hanging on scenes the crash abandoned.
      const abandoned = [...st.inFlight];
      log('error', 'render.queue', 'render worker crashed; failing the scenes it was processing', {projectId: st.id, abandoned}, e);
      const error = `Render failed: ${(e as Error)?.message ?? e}`;
      for (const id of abandoned) {
        setSceneStatus(st.id, id, {status: 'error', error, progress: undefined});
        settle(st, id, {ok: false, error});
      }
    })
    .finally(() => {
      st.running = null;
      // Work that arrived while the last batch ran.
      if (st.dirty.size && st.hold === 0) kick(st);
    });
};

const drain = async (st: PState) => {
  while (st.dirty.size && st.hold === 0) {
    const batch = [...st.dirty];
    st.dirty.clear();
    const forced = new Set(batch.filter((id) => st.forced.delete(id)));
    await processBatch(st, batch, forced);
  }
};

/** Placed scenes first (in slot order), then the library in id order. */
const renderOrder = async (st: PState, ids: SceneId[]): Promise<SceneId[]> => {
  try {
    const p = await loadProject(st.id);
    const slotOf = new Map<SceneId, number>();
    p.timeline.slots.forEach((s, i) => s.sceneId && !slotOf.has(s.sceneId) && slotOf.set(s.sceneId, i));
    return [...ids].sort((a, b) => (slotOf.get(a) ?? 1e9) - (slotOf.get(b) ?? 1e9) || a.localeCompare(b));
  } catch (e) {
    log('warn', 'render.queue', 'cannot read the timeline for render order; rendering in id order', {projectId: st.id}, e);
    return [...ids].sort();
  }
};

/**
 * Checks the scenes of `batch` and renders those without a current clip. A batch stops taking new
 * scenes when an agent turn starts. `ahead`: the batch runs during a turn instead, in the order
 * given, and stops when that turn ends (the queue then goes through everything the turn touched).
 */
const processBatch = async (st: PState, batch: SceneId[], forced: Set<SceneId>, ahead = false) => {
  const trace = traceId(ahead ? 'ahead' : 'batch');
  const onDisk = new Set(listSceneIds(st.dir));
  for (const id of batch.filter((x) => !onDisk.has(x))) {
    if (st.runtime[id]) {
      delete st.runtime[id];
      log('info', 'render.queue', 'scene file removed; dropped its runtime', {trace, projectId: st.id, sceneId: id});
    }
    settle(st, id, {ok: false, error: `scenes/${id}.tsx does not exist`});
  }
  const ids = batch.filter((x) => onDisk.has(x));
  if (!ids.length) return;
  for (const id of ids) st.inFlight.add(id);
  log('info', 'render.queue', 'processing changed scenes', {trace, projectId: st.id, scenes: ids, forced: [...forced]});

  let check: Awaited<ReturnType<typeof checkProjectDetailed>>;
  try {
    check = await checkProjectDetailed(st.id, ids);
  } catch (e) {
    const error = `The type check could not run: ${(e as Error)?.message ?? e}`;
    log('error', 'render.queue', 'check failed to run; marking scenes as errored', {trace, projectId: st.id, scenes: ids}, e);
    for (const id of ids) {
      setSceneStatus(st.id, id, {status: 'error', error, progress: undefined});
      settle(st, id, {ok: false, error});
    }
    return;
  }

  // A cue phrase that is not spoken in the scene's beat throws at render time; catch it up front.
  // Nothing is spoken over a page of the Channelverse, so there is no beat to hold a page to.
  const cueDiags = new Map<SceneId, Diagnostic[]>();
  try {
    const timings = st.id === VERSE_ID ? null : await readTimings(st.id);
    if (timings) for (const d of checkCuePhrases(st.dir, ids, timings)) if (d.sceneId) cueDiags.set(d.sceneId, [...(cueDiags.get(d.sceneId) ?? []), d]);
  } catch (e) {
    log('warn', 'render.queue', 'cue phrase check failed; renders will surface bad cues instead', {trace, projectId: st.id}, e);
  }

  const fmt = readFormat(st.dir);
  const digest = sharedDigest(st.dir);
  const toRender: SceneId[] = [];
  for (const id of ids) {
    const h8 = hash8(sceneHash(st.dir, id, fmt, digest));
    const prev = st.runtime[id]?.render;
    const render = prev ? {...prev, fresh: prev.hash === h8} : undefined;
    const blocking = [...(check.blocking[id] ?? []), ...(cueDiags.get(id) ?? [])];
    if (blocking.length) {
      const error = formatDiagnostics(blocking);
      setSceneStatus(st.id, id, {status: 'error', error, progress: undefined, render});
      settle(st, id, {ok: false, error});
      continue;
    }
    if (!forced.has(id) && fs.existsSync(path.join(st.dir, renderRel(id, h8)))) {
      // Unchanged (or changed back): the cached clip is current.
      const keepEditing = st.runtime[id]?.status === 'editing' && st.hold > 0;
      setSceneStatus(st.id, id, {
        status: keepEditing ? 'editing' : 'idle',
        error: undefined,
        progress: undefined,
        render: renderInfo(st, id, h8, true),
        thumbUrl: thumbUrlIfExists(st, id, h8) ?? st.runtime[id]?.thumbUrl,
      });
      void ensureThumb(st, id, h8);
      settle(st, id, {ok: true, file: path.join(st.dir, renderRel(id, h8))});
      continue;
    }
    toRender.push(id);
    setSceneStatus(st.id, id, {status: 'queued', error: undefined, progress: undefined, render});
  }

  const ordered = ahead ? toRender : await renderOrder(st, toRender);
  const goOn = () => (ahead ? st.hold > 0 && !st.aheadStop : st.hold === 0);
  // One worker per lane takes the next scene in order; the pages of the Channelverse are stills
  // and stay in the shared browser.
  const lanes = st.id === VERSE_ID ? 1 : Math.max(1, Math.min(CONFIG.renderLanes, ordered.length));
  let next = 0;
  const worker = async (lane: number) => {
    // An agent turn that starts (for a render-ahead: the turn that ends) stops the batch after the
    // scenes being rendered.
    while (goOn() && next < ordered.length) {
      const id = ordered[next++];
      await renderScene(st, id, forced.has(id), lane);
    }
  };
  if (lanes > 1) log('debug', 'render.queue', 'rendering clips in several lanes', {trace, projectId: st.id, lanes, scenes: ordered.length});
  const ended = await Promise.allSettled(Array.from({length: lanes}, (_, lane) => worker(lane)));
  if (next < ordered.length) {
    // An agent turn started: its edits will re-dirty what it touches; finish the rest afterwards.
    const rest = ordered.slice(next);
    for (const r of rest) {
      st.inFlight.delete(r);
      st.dirty.add(r);
      if (forced.has(r)) st.forced.add(r);
    }
    log('info', 'render.queue', ahead ? 'the turn ended during a render-ahead; the queue renders the rest' : 'agent turn started; deferring remaining renders', {trace, projectId: st.id, deferred: rest});
  }
  // A worker that threw has stopped; the others ran on to the end of the batch. Whoever started
  // the batch fails the scenes the crash left unsettled.
  const crashed = ended.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (crashed) throw crashed.reason;
};

/** Beat length of `beat` in frames at the project fps (same timeline maths as the channel). */
const beatFrames = async (st: PState, beat: number): Promise<number | null> => {
  try {
    await loadVoiceTimeline();
    const [project, timings] = await Promise.all([loadProject(st.id), readTimings(st.id)]);
    return resolveClips(project, timings).clips[beat]?.frames ?? null;
  } catch (e) {
    log('warn', 'render.queue', 'cannot resolve beat length', {projectId: st.id, beat}, e);
    return null;
  }
};

const thumbsInFlight = new Set<string>();
/** Thumbnail of a clip at 60 % of its beat; resolves to the thumb URL (or undefined on failure). */
const ensureThumb = async (st: PState, id: SceneId, h8: string, beatLen?: number): Promise<string | undefined> => {
  const rel = thumbRel(id, h8);
  const abs = path.join(st.dir, rel);
  if (fs.existsSync(abs)) return fileUrl(st.id, rel);
  const key = `${st.dir}|${rel}`;
  if (thumbsInFlight.has(key)) return undefined;
  thumbsInFlight.add(key);
  try {
    const fmt = readFormat(st.dir);
    let frames = beatLen;
    if (frames === undefined) {
      const header = readSceneHeader(st.dir, id);
      frames = (header ? await beatFrames(st, header.beat) : null) ?? fmt.fps;
    }
    fs.mkdirSync(thumbsDir(st.dir), {recursive: true});
    await makeThumb(path.join(st.dir, renderRel(id, h8)), (THUMB_AT * frames) / fmt.fps, abs);
    const url = fileUrl(st.id, rel);
    // Only attach it if the runtime still shows this clip.
    if (st.runtime[id]?.render?.hash === h8 && st.runtime[id]?.thumbUrl !== url) setSceneStatus(st.id, id, {thumbUrl: url});
    return url;
  } catch (e) {
    log('warn', 'render.queue', 'thumbnail failed; the scene shows a placeholder', {projectId: st.id, sceneId: id, h8}, e);
    return undefined;
  } finally {
    thumbsInFlight.delete(key);
  }
};

/** Deletes a clip and its thumbnail (its preview proxy goes with the next orphan sweep). */
const deleteRender = (st: PState, id: SceneId, h8: string): boolean => {
  let ok = true;
  for (const p of [path.join(st.dir, renderRel(id, h8)), path.join(st.dir, thumbRel(id, h8))]) {
    try {
      fs.rmSync(p, {force: true});
    } catch (e) {
      ok = false;
      log('warn', 'render.queue', 'could not delete an old render', {projectId: st.id, sceneId: id, file: p}, e);
    }
  }
  return ok;
};

/** Keeps only the clip `keepH8` of a scene; deletes every other clip, thumbnail and proxy of it. */
const pruneRenders = (st: PState, id: SceneId, keepH8: string) => {
  const old = listRenders(st.dir, id).filter((r) => r.h8 !== keepH8);
  if (!old.length) return;
  const removed = old.filter((r) => deleteRender(st, id, r.h8)).map((r) => r.h8);
  log('info', 'render.queue', 'removed replaced clips', {projectId: st.id, sceneId: id, kept: keepH8, removed});
  void pruneOrphanProxies(st.id, st.dir).catch((e) => log('warn', 'render.queue', 'could not remove the proxies of replaced clips', {projectId: st.id, sceneId: id}, e));
};

/** Startup sweep: clips of scenes that no longer exist. */
const pruneDeletedScenes = (st: PState, sceneIds: SceneId[]) => {
  let names: string[];
  try {
    names = fs.readdirSync(rendersDir(st.dir));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'render.queue', 'cannot list renders for the startup sweep', {projectId: st.id}, e);
    return;
  }
  const known = new Set(sceneIds);
  const removed: string[] = [];
  for (const name of names) {
    const m = /^([a-z0-9][a-z0-9-]{0,39})-([0-9a-f]{8})\.mp4$/.exec(name);
    if (!m || known.has(m[1])) continue;
    if (deleteRender(st, m[1], m[2])) removed.push(name);
  }
  if (removed.length) log('info', 'render.queue', 'removed clips of deleted scenes', {projectId: st.id, removed});
};

class SourceChangedError extends Error {
  constructor(
    readonly from: string,
    readonly to: string,
  ) {
    super(`scene source changed during the render (${from} → ${to})`);
  }
}

/** How often a page waiting for the projects' renders looks again. */
const PAGE_YIELD_MS = 500;
/** True while a project (not the Channelverse) is checking or rendering a batch of scenes. */
const projectsRendering = (): boolean => [...states.values()].some((other) => other.id !== VERSE_ID && (other.running !== null || other.ahead !== null));

/**
 * The Channelverse has no cut: its pages are looked at, not played in a video. Where a project's
 * scene gets a clip, a page gets one still, which is what its card shows. A still waits for the
 * renders of open projects: after a style change every page is drawn again, and that must not
 * stand between a creator and the video being worked on. `force`: draw it again even though the
 * still of this very source exists.
 */
const renderPage = async (st: PState, id: SceneId, force: boolean): Promise<void> => {
  const waited = performance.now();
  while (projectsRendering() && st.hold === 0) await new Promise<void>((resolve) => setTimeout(resolve, PAGE_YIELD_MS).unref());
  const yielded = Math.round(performance.now() - waited);
  if (yielded >= PAGE_YIELD_MS) log('debug', 'render.queue', 'page still waited for project renders', {projectId: st.id, sceneId: id, ms: yielded});
  await exclusiveRender(async () => {
    const trace = traceId('page');
    const t0 = performance.now();
    setSceneStatus(st.id, id, {status: 'rendering', progress: undefined, error: undefined});
    try {
      if (force) {
        // The still is cached under the hash of its source; asked for again, it is drawn again.
        const cached = path.join(st.dir, '.studio/stills', `${id}-f${VERSE_PAGE_FRAME}-${hash8(sceneHash(st.dir, id, readFormat(st.dir)))}.png`);
        fs.rmSync(cached, {force: true});
      }
      // Imported here: the still renderer reads this module's clips for its captures.
      const {renderStill} = await import('./stills');
      const file = await renderStill(st.id, id, VERSE_PAGE_FRAME);
      // An agent may have started editing this page's entry during the render; keep showing that.
      const editing = st.runtime[id]?.status === 'editing';
      setSceneStatus(st.id, id, {status: editing ? 'editing' : 'idle', progress: undefined, error: undefined, thumbUrl: fileUrl(st.id, path.relative(st.dir, file).split(path.sep).join('/'))});
      log('info', 'render.queue', 'page still rendered', {trace, projectId: st.id, sceneId: id, forced: force, ms: Math.round(performance.now() - t0)});
      settle(st, id, {ok: true, file});
    } catch (e) {
      const error = `Render failed: ${explainRenderError(st.dir, id, e).slice(0, 3000)}`;
      log('error', 'render.queue', 'page still failed; its card keeps the still it had', {trace, projectId: st.id, sceneId: id, ms: Math.round(performance.now() - t0)}, e);
      setSceneStatus(st.id, id, {status: 'error', error, progress: undefined});
      settle(st, id, {ok: false, error});
    }
  });
};

const renderScene = (st: PState, id: SceneId, force: boolean, lane = 0): Promise<void> => (st.id === VERSE_ID ? renderPage(st, id, force) : renderClip(st, id, force, lane));

/** Renders the clip of a scene in `lane`: that lane's browser, after whatever the lane is doing. */
const renderClip = (st: PState, id: SceneId, force: boolean, lane = 0): Promise<void> =>
  renderLane(lane, async () => {
    const trace = traceId('clip');
    if (!fs.existsSync(sceneFile(st.dir, id))) {
      settle(st, id, {ok: false, error: `scenes/${id}.tsx does not exist`});
      return;
    }
    // The hash is taken right before bundling: if the file changes during the render, the watcher
    // marks it dirty again and the next pass renders the new version.
    const fmt = readFormat(st.dir);
    const h8 = hash8(sceneHash(st.dir, id, fmt));
    const rel = renderRel(id, h8);
    const abs = path.join(st.dir, rel);
    if (!force && fs.existsSync(abs)) {
      setSceneStatus(st.id, id, {status: 'idle', error: undefined, progress: undefined, render: renderInfo(st, id, h8, true), thumbUrl: await ensureThumb(st, id, h8)});
      pruneRenders(st, id, h8);
      settle(st, id, {ok: true, file: abs});
      return;
    }
    fs.mkdirSync(rendersDir(st.dir), {recursive: true});
    setSceneStatus(st.id, id, {status: 'rendering', progress: 0, error: undefined});
    const t0 = performance.now();
    const inputProps = {...fmt, handleSeconds: CONFIG.handleSeconds};
    // The scene's stack decides the timeout and how many tabs render it.
    const ro = renderOptsFor(st.dir, [id]);
    let frames = 0;
    const attempt = async () => {
      const tmp = tmpSibling(abs);
      try {
        await withBundle(st.id, [id], async (serveUrl) => {
          const browser = await getBrowser();
          const composition = await selectComposition({serveUrl, id: `scene-${id}`, inputProps, puppeteerInstance: browser, chromiumOptions: {gl: CONFIG.gl}, timeoutInMilliseconds: ro.timeoutInMilliseconds, logLevel: 'error'});
          frames = composition.durationInFrames;
          log('info', 'render.queue', 'rendering clip', {trace, projectId: st.id, sceneId: id, lane, hash: h8, frames, fps: composition.fps, timeoutMs: ro.timeoutInMilliseconds, ...(ro.concurrency !== undefined ? {concurrency: ro.concurrency} : {})});
          let last = 0;
          await renderMedia({
            serveUrl,
            composition,
            inputProps,
            timeoutInMilliseconds: ro.timeoutInMilliseconds,
            ...(ro.concurrency !== undefined ? {concurrency: ro.concurrency} : {}),
            codec: 'h264',
            crf: 16,
            pixelFormat: 'yuv420p',
            imageFormat: 'jpeg',
            jpegQuality: 95,
            muted: true,
            outputLocation: tmp,
            overwrite: true,
            puppeteerInstance: browser, chromiumOptions: {gl: CONFIG.gl},
            logLevel: 'error',
            onBrowserLog: ({type, text}) => {
              if (type === 'error') log('warn', 'render.queue', 'browser console error during render', {trace, sceneId: id, text: text.slice(0, 1000)});
            },
            onProgress: ({progress}) => {
              const now = Date.now();
              if (now - last < PROGRESS_INTERVAL_MS && progress < 1) return;
              last = now;
              setSceneStatus(st.id, id, {progress: Math.round(progress * 1000) / 1000});
            },
          });
        });
        // The clip is cached under the hash taken before bundling. If the source changed since,
        // the pixels may belong to either version, so the clip is dropped and rendered again.
        const now = hash8(sceneHash(st.dir, id, readFormat(st.dir)));
        if (now !== h8) throw new SourceChangedError(h8, now);
        fs.renameSync(tmp, abs);
      } finally {
        fs.rmSync(tmp, {force: true});
      }
    };
    try {
      try {
        await attempt();
      } catch (e) {
        if (!isBrowserFailure(e)) throw e;
        log('warn', 'render.queue', 'render lost the browser; retrying once with a new one', {trace, projectId: st.id, sceneId: id, lane, attempt: 2}, e);
        await resetBrowser('browser failure during clip render');
        await attempt();
      }
    } catch (e) {
      if (e instanceof SourceChangedError) {
        log('info', 'render.queue', 'scene changed during its render; discarding the clip and rendering again', {trace, projectId: st.id, sceneId: id, rendered: e.from, now: e.to});
        st.dirty.add(id);
        setSceneStatus(st.id, id, {status: 'queued', progress: undefined});
        return;
      }
      const error = `Render failed: ${explainRenderError(st.dir, id, e).slice(0, 3000)}`;
      log('error', 'render.queue', 'clip render failed', {trace, projectId: st.id, sceneId: id, hash: h8, timeoutMs: ro.timeoutInMilliseconds, ms: Math.round(performance.now() - t0)}, e);
      const prev = st.runtime[id]?.render;
      setSceneStatus(st.id, id, {status: 'error', error, progress: undefined, render: prev ? {...prev, fresh: false} : undefined});
      settle(st, id, {ok: false, error});
      return;
    }
    const beatLen = frames - Math.round(CONFIG.handleSeconds * fmt.fps);
    const thumbUrl = await ensureThumb(st, id, h8, beatLen > 0 ? beatLen : undefined);
    // An agent may have started editing this scene during the render; keep showing that.
    const editing = st.runtime[id]?.status === 'editing';
    setSceneStatus(st.id, id, {status: editing ? 'editing' : 'idle', progress: undefined, error: undefined, render: renderInfo(st, id, h8, true), thumbUrl});
    log('info', 'render.queue', 'clip rendered', {trace, projectId: st.id, sceneId: id, lane, hash: h8, frames, file: rel, ms: Math.round(performance.now() - t0)});
    pruneRenders(st, id, h8);
    settle(st, id, {ok: true, file: abs});
  });

// ---------- source → scenes mapping ----------
/** The files each generated page of the Channelverse draws (its entry's own files and what they
 * import), by scene id. A scene that is not such a page is not in the map. */
const pageRoots = (dir: string): Map<SceneId, string[]> | null => {
  try {
    return pageFiles(dir);
  } catch (e) {
    log('warn', 'render.queue', 'the Channelverse registry could not be read to tell which pages a change reaches; every page is rendered again', {dir}, e);
    return null;
  }
};

/**
 * The pages of the Channelverse that a change under shared/ can alter. A page draws one entry, so
 * only the pages of the entries made of a changed file are rendered again, however many entries
 * there are. A changed file that is gone, or that belongs to no entry, could have been part of
 * any of them: every page.
 */
export const pagesReaching = (dir: string, changed: string[]): SceneId[] => {
  const ids = listSceneIds(dir);
  if (changed.some((rel) => !fs.existsSync(path.join(dir, rel)))) return ids;
  const pages = pageRoots(dir);
  if (!pages) return ids;
  const owned = new Set([...pages.values()].flat());
  if (changed.some((rel) => !owned.has(rel))) return ids;
  const want = new Set(changed);
  return ids.filter((id) => {
    const files = pages.get(id);
    return !files || files.some((f) => want.has(f));
  });
};

const scenesForFiles = (st: PState, files: string[]): SceneId[] => {
  const out = new Set<SceneId>();
  const shared: string[] = [];
  let all = false;
  for (const f of files) {
    const rel = f.split(path.sep).join('/');
    const m = /^scenes\/([^/]+)\.tsx$/.exec(rel);
    if (m) out.add(m[1]);
    else if (rel.startsWith('shared/')) shared.push(rel);
    else if (rel === 'voice/timings.json' || rel === STYLE_SNAPSHOT) all = true;
  }
  if (shared.length && st.id === VERSE_ID && !all) for (const id of pagesReaching(st.dir, shared)) out.add(id);
  else if (shared.length) all = true;
  if (all) for (const id of listSceneIds(st.dir)) out.add(id);
  return [...out].filter((id) => /^[a-z0-9][a-z0-9-]{0,39}$/.test(id));
};

// ---------- sources outside the projects ----------
// The stack, the scene runtime and the remotion root affect every clip of every project. (Each
// project's style is its own file, watched with the project's sources.) Changes there mark all scenes of the open projects dirty; unchanged hashes stay cached.
const watchGlobalSources = () => {
  let timer: NodeJS.Timeout | null = null;
  const changed = new Set<string>();
  const fire = () => {
    timer = null;
    const files = [...changed];
    changed.clear();
    log('info', 'render.queue', 'stack/runtime changed; re-checking every open project', {files: files.slice(0, 20), projects: [...states.keys()]});
    for (const st of states.values()) {
      const ids = listSceneIds(st.dir);
      for (const id of ids) st.dirty.add(id);
      markStale(st, ids, 'stack/runtime changed');
      schedule(st, 0); // already debounced above
    }
  };
  const targets: [string, boolean][] = [
    ...stackWatchDirs().map((d): [string, boolean] => [d, true]),
    [path.join(CONFIG.studioDir, 'runtime'), true],
    [path.join(CONFIG.studioDir, 'remotion'), true],
  ];
  for (const [target, recursive] of targets) {
    try {
      const w = fs.watch(target, {recursive, persistent: false}, (_event, name) => {
        const file = name ? path.join(target, String(name)) : target;
        changed.add(file);
        if (timer) clearTimeout(timer);
        timer = setTimeout(fire, DEBOUNCE_MS);
      });
      w.on('error', (e) => log('warn', 'render.queue', 'source watcher failed; changes there will not re-render clips until restart', {target}, e));
    } catch (e) {
      log('warn', 'render.queue', 'cannot watch shared sources; changes there will not re-render clips until restart', {target}, e);
    }
  }
};

// ---------- public API ----------
let initialised = false;

/** Subscribes to bus events ('sources-changed', 'agent-turn-*'). Call once at boot. */
export const initRenderQueue = (): void => {
  if (initialised) {
    log('warn', 'render.queue', 'initRenderQueue called twice; ignoring');
    return;
  }
  initialised = true;
  bus.onEvent('sources-changed', ({projectId, files}) => {
    try {
      const st = state(projectId);
      const ids = scenesForFiles(st, files);
      if (!ids.length) return;
      for (const id of ids) st.dirty.add(id);
      log('debug', 'render.queue', 'sources changed', {projectId, files, scenes: ids, held: st.hold > 0});
      markStale(st, ids, 'sources changed');
      schedule(st);
    } catch (e) {
      log('error', 'render.queue', 'cannot handle sources-changed', {projectId, files}, e);
    }
  });
  bus.onEvent('agent-turn-start', ({projectId, label}) => {
    try {
      const st = state(projectId);
      st.hold++;
      if (st.timer) clearTimeout(st.timer);
      st.timer = null;
      log('info', 'render.queue', 'agent turn started; holding renders', {projectId, label, hold: st.hold});
    } catch (e) {
      log('error', 'render.queue', 'cannot handle agent-turn-start', {projectId, label}, e);
    }
  });
  bus.onEvent('agent-turn-end', ({projectId, label, touched, ok}) => {
    try {
      const st = state(projectId);
      if (st.hold === 0) log('warn', 'render.queue', 'agent-turn-end without a matching start', {projectId, label});
      st.hold = Math.max(0, st.hold - 1);
      for (const id of scenesForFiles(st, touched)) st.dirty.add(id);
      // Scenes shown as 'editing' must leave that state even if the turn ended up not changing them.
      if (st.hold === 0) for (const [id, rt] of Object.entries(st.runtime)) if (rt.status === 'editing') st.dirty.add(id);
      log('info', 'render.queue', 'agent turn ended', {projectId, label, ok, touched, hold: st.hold, dirty: [...st.dirty]});
      if (st.hold === 0) schedule(st);
    } catch (e) {
      log('error', 'render.queue', 'cannot handle agent-turn-end', {projectId, label}, e);
    }
  });
  bus.onEvent('scenes-synced', ({projectId, added, removed}) => {
    try {
      const st = state(projectId);
      for (const id of removed) {
        if (!fs.existsSync(sceneFile(st.dir, id)) && st.runtime[id]) delete st.runtime[id];
      }
      for (const id of added) {
        st.runtime[id] ??= {status: 'idle'};
        st.dirty.add(id);
      }
      if (added.length) schedule(st);
    } catch (e) {
      log('error', 'render.queue', 'cannot handle scenes-synced', {projectId, added, removed}, e);
    }
  });
  watchGlobalSources();
  log('info', 'render.queue', 'render queue listening', {debounceMs: DEBOUNCE_MS});
};

export const sceneRuntime = (projectId: string): Record<SceneId, SceneRuntime> => state(projectId).runtime;

/** Stops rendering for a project that is being removed: nothing further starts, and the promise
 * resolves when the render in progress (if any) has finished. */
export const forgetProject = async (projectId: string): Promise<void> => {
  const st = states.get(projectId);
  if (!st) return;
  const t0 = performance.now();
  // A raised hold makes the running batch stop after its current scene and keeps new work out.
  st.hold++;
  st.aheadStop = true;
  if (st.timer) clearTimeout(st.timer);
  st.timer = null;
  st.dirty.clear();
  st.forced.clear();
  await Promise.all([st.running, st.ahead]);
  states.delete(projectId);
  log('info', 'render.queue', 'project dropped from the render queue', {projectId, waitedMs: Math.round(performance.now() - t0)});
};

/** Merge a status change and broadcast a 'scene' event. Keys set to undefined are removed. */
export const setSceneStatus = (projectId: string, sceneId: SceneId, patch: Partial<SceneRuntime>): void => {
  const st = state(projectId);
  const next: SceneRuntime = {...(st.runtime[sceneId] ?? {status: 'idle'})};
  for (const [k, v] of Object.entries(patch) as [keyof SceneRuntime, unknown][]) {
    if (v === undefined) delete next[k];
    else (next as Record<string, unknown>)[k] = v;
  }
  st.runtime[sceneId] = next;
  if (patch.status && patch.status !== 'rendering') log('debug', 'render.queue', 'scene status', {projectId, sceneId, status: patch.status});
  broadcast(projectId, {type: 'scene', sceneId, runtime: next});
};

/**
 * Starts the clips of `sceneIds`, in that order, although a turn is holding the project's renders.
 * A build calls this once its scenes are written and checked: the stages that follow look at the
 * cut and change a few scenes at most, and the clips of a whole video take longer than they do.
 * A scene that is changed afterwards is rendered again when the turn ends, like every scene the
 * turn touched; a scene changed while its clip renders is dropped and rendered then too. Returns
 * at once; does nothing when no turn is holding the renders (the queue is rendering already).
 */
export const renderAhead = (projectId: string, sceneIds: SceneId[]): void => {
  const st = state(projectId);
  if (st.id === VERSE_ID || !sceneIds.length) return;
  if (st.hold === 0 || st.ahead) {
    log('debug', 'render.queue', 'render-ahead not started', {projectId, reason: st.ahead ? 'one is running' : 'no turn holds the renders'});
    return;
  }
  const t0 = performance.now();
  const ids = [...new Set(sceneIds)];
  st.aheadStop = false;
  log('info', 'render.queue', 'rendering clips ahead of the end of the turn', {projectId, scenes: ids, lanes: CONFIG.renderLanes});
  st.ahead = processBatch(st, ids, new Set(), true)
    .catch((e) => {
      // Like a crashed batch: never leave waiters hanging on scenes the crash abandoned.
      const abandoned = [...st.inFlight];
      log('error', 'render.queue', 'render-ahead crashed; failing the scenes it was processing', {projectId, abandoned}, e);
      const error = `Render failed: ${(e as Error)?.message ?? e}`;
      for (const id of abandoned) {
        setSceneStatus(st.id, id, {status: 'error', error, progress: undefined});
        settle(st, id, {ok: false, error});
      }
    })
    .finally(() => {
      st.ahead = null;
      log('info', 'render.queue', 'render-ahead ended', {projectId, ms: Math.round(performance.now() - t0), dirty: st.dirty.size, held: st.hold > 0});
      // The turn may have ended meanwhile: the queue takes over what is left.
      if (st.dirty.size && st.hold === 0) kick(st);
    });
};

/** Check, then render scenes whose hash changed (or all listed when force). Resolves once every
 * listed scene has settled (rendered, unchanged or failed; failures show in its status). */
export const queueRender = async (projectId: string, sceneIds?: SceneId[], opts?: {force?: boolean}): Promise<void> => {
  const st = state(projectId);
  const onDisk = listSceneIds(st.dir);
  const ids = sceneIds ? [...new Set(sceneIds)] : onDisk;
  const unknown = ids.filter((id) => !onDisk.includes(id));
  if (unknown.length) {
    log('warn', 'render.queue', 'render requested for scenes that do not exist', {projectId, unknown});
    throw new Error(`scene file(s) not found: ${unknown.map((id) => `scenes/${id}.tsx`).join(', ')}`);
  }
  if (!ids.length) return;
  const done = waitSettled(st, ids);
  request(st, ids, Boolean(opts?.force));
  log('info', 'render.queue', 'render requested', {projectId, scenes: ids, force: Boolean(opts?.force), held: st.hold > 0});
  if (st.hold > 0) log('info', 'render.queue', 'waiting for the active agent turn to end before rendering', {projectId, hold: st.hold});
  schedule(st, 0);
  const results = await done;
  const failed = [...results].filter(([, r]) => !r.ok).map(([id]) => id);
  log(failed.length ? 'warn' : 'info', 'render.queue', 'requested renders settled', {projectId, scenes: ids, failed});
};

/** Resolves when every placed scene has a fresh clip (absolute paths by scene id); rejects listing
 * the scenes that failed. */
export const renderPlaced = async (projectId: string): Promise<Record<SceneId, string>> => {
  const st = state(projectId);
  const trace = traceId('placed');
  const t0 = performance.now();
  // A scene can change while it renders; re-check freshness a few times before giving up.
  for (let round = 1; round <= 4; round++) {
    const project = await loadProject(projectId);
    const placed = [...new Set(project.timeline.slots.map((s) => s.sceneId).filter((x): x is SceneId => Boolean(x)))];
    const fmt = readFormat(st.dir);
    const digest = sharedDigest(st.dir);
    const missing = placed.filter((id) => !fs.existsSync(sceneFile(st.dir, id)));
    if (missing.length) {
      log('error', 'render.queue', 'placed scenes have no scene file', {trace, projectId, missing});
      throw new Error(`placed scene file(s) missing: ${missing.map((id) => `scenes/${id}.tsx`).join(', ')}`);
    }
    const files: Record<SceneId, string> = {};
    const stale: SceneId[] = [];
    for (const id of placed) {
      const abs = path.join(st.dir, renderRel(id, hash8(sceneHash(st.dir, id, fmt, digest))));
      if (fs.existsSync(abs)) files[id] = abs;
      else stale.push(id);
    }
    if (!stale.length) {
      log('info', 'render.queue', 'all placed scenes have fresh clips', {trace, projectId, scenes: placed.length, rounds: round, ms: Math.round(performance.now() - t0)});
      return files;
    }
    log('info', 'render.queue', 'rendering placed scenes before export', {trace, projectId, stale, round, held: st.hold > 0});
    const done = waitSettled(st, stale);
    request(st, stale, false);
    schedule(st, 0);
    const results = await done;
    const failed = [...results].filter(([, r]) => !r.ok) as [SceneId, {ok: false; error: string}][];
    if (failed.length) {
      log('error', 'render.queue', 'placed scenes failed to render', {trace, projectId, failed: failed.map(([id]) => id)});
      throw new Error(`these scenes failed and must be fixed first:\n${failed.map(([id, r]) => `${id}: ${r.error.split('\n').slice(0, 3).join(' ')}`).join('\n')}`);
    }
  }
  log('error', 'render.queue', 'placed scenes kept changing while rendering', {trace, projectId});
  throw new Error('scenes kept changing while they rendered; try the export again when the agent is idle');
};

/** Absolute path of a scene's clip when it matches the current source, else null. */
export const freshClip = (projectId: string, sceneId: SceneId): string | null => {
  const st = state(projectId);
  if (!fs.existsSync(sceneFile(st.dir, sceneId))) return null;
  const abs = path.join(st.dir, renderRel(sceneId, hash8(sceneHash(st.dir, sceneId, readFormat(st.dir)))));
  return fs.existsSync(abs) ? abs : null;
};

export {readFormat};
