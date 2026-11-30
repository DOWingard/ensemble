// Mounting a story scene: building the stage a scene draws with, and the cache that keeps a page
// to as few stages as it needs. A stage is expensive (a WebGL context, card textures, a shadow
// map), so one is built once per scene and format and shared by everything that shows that scene;
// a stage nobody shows is kept until the cache is over its capacity, then the one unused longest
// is disposed.
//
// Nothing here touches the DOM or the GPU by itself: the canvas, the world and the font check come
// from an environment the public scene module installs, so the mount sequence, the cache and the
// keys can be exercised without a browser.

import {exposurePhase} from '../clock';
import {log, warnOnce} from '../engine/log';
import {look, lookId} from '../engine/look';
import {Actor, Stage, type CueOpts, type SceneWord, type SetDef, type StageClock} from '../engine/stage';
import type {World, WorldOpts} from '../engine/world';

/**
 * What a story scene knows about its place in the narration: the object the studio runtime hands
 * a scene. The host uses the fields counted from the scene's own first frame, and of `start` only
 * the exposure phase, so a scene whose beat did not change draws the same frames wherever earlier
 * scenes move it.
 */
export type SceneClock = {
  id: string;
  fps: number;
  /** Frames of the beat (cut to cut). */
  frames: number;
  /** Start on the project timeline, seconds. */
  start: number;
  words: SceneWord[];
  /** Scene-local frame at which a phrase of this beat is spoken; throws when it is not. */
  cue(phrase: string, opts?: CueOpts): number;
};

/** The direction of a scene: stands actors and props on the stage and keys everything that moves. Called once per mount. */
export type Direct = (s: Stage) => void;

export type Quality = 'final' | 'preview' | 'draft';

export type MountOpts = {
  set: SetDef;
  direct: Direct;
  scene: SceneClock;
  width: number;
  height: number;
  fps: number;
  /** Frames the stage draws: the length of the composition or sequence the scene sits in. */
  frames: number;
  quality: Quality;
};

export type Mounted = {key: string; canvas: HTMLCanvasElement; world: World; stage: Stage};

/** How long a mount waits for the style's fonts before it fails. */
export const FONT_TIMEOUT_MS = 10_000;
/** Stages kept while rendering (one scene at a time) and in the live player (the scene on show and the one before it). */
export const RENDER_CAPACITY = 1;
export const PLAYER_CAPACITY = 2;

// ---------------------------------------------------------------- the drawing environment

/** The browser-side parts of a mount. */
export interface MountEnv {
  /** Resolves when every typography role of the style can be drawn on a canvas; rejects after `timeoutMs`. */
  fontsReady(sceneId: string, timeoutMs: number): Promise<void>;
  createCanvas(): HTMLCanvasElement;
  createWorld(canvas: HTMLCanvasElement, o: WorldOpts): World;
}

let env: MountEnv | null = null;

/** Install the browser-side parts. The public scene module does this when it loads. */
export function setMountEnv(e: MountEnv): void {
  env = e;
}

export function mountEnv(): MountEnv {
  if (!env) {
    log('error', 'host', 'story host used without its drawing environment', {hint: 'import StoryScene and StorySheet from @story/scene'});
    throw new Error('The story host has no drawing environment. Import StoryScene and StorySheet from @story/scene.');
  }
  return env;
}

// ---------------------------------------------------------------- keys

const identities = new WeakMap<object, number>();
let identitySeq = 0;

/** A number that stands for one object for as long as it lives. A hot-reloaded set or direction is a new object and gets a new number. */
export function identityOf(o: object): number {
  let id = identities.get(o);
  if (id === undefined) {
    id = ++identitySeq;
    identities.set(o, id);
  }
  return id;
}

const EMPTY_FUNCTION = /^(?:function\s*[\w$]*\s*\(\s*\)|\(\s*\))\s*(?:=>)?\s*\{\s*\}$/;

/**
 * Identity of a direction. A direction that does nothing (`() => {}`, as a page showing a bare set
 * writes it inline) is the same direction whoever wrote it, so a component that creates it anew on
 * every render does not ask for a new stage on every frame.
 */
function directIdentity(direct: Direct): string {
  if (direct.length === 0 && EMPTY_FUNCTION.test(Function.prototype.toString.call(direct).trim())) return 'none';
  return String(identityOf(direct));
}

/** FNV-1a (32 bit) of a string, as eight hex digits. */
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Digest of the words a stage times speech by: their spelling and their frames. */
export function wordsDigest(words: SceneWord[]): string {
  return fnv1a(words.map((w) => `${w.word}:${w.frame}:${w.endFrame}`).join(';'));
}

/** Exposure phase of a scene, frames: where in a drawing's hold its first frame falls on the project's exposure grid. */
export function scenePhase(scene: SceneClock, fps: number, rate: number): number {
  return exposurePhase(Math.round(scene.start * fps), fps, rate);
}

/**
 * The clock a stage runs on. Everything in it is counted from the scene's own first frame; the
 * scene's start enters only as the exposure phase.
 */
export function stageClock(scene: SceneClock, fps: number, frames: number, rate: number): StageClock {
  if (scene.fps !== fps) warnOnce(`fps:${scene.id}:${scene.fps}:${fps}`, 'host', 'scene timing and composition disagree on the frame rate; word frames follow the scene', {sceneId: scene.id, sceneFps: scene.fps, fps});
  return {
    id: scene.id,
    fps,
    frames,
    beatFrames: scene.frames,
    phase: scenePhase(scene, fps, rate),
    rate,
    words: scene.words,
    cue: (phrase, opts) => scene.cue(phrase, opts),
  };
}

/**
 * Everything a mounted stage depends on, as text: two mounts with the same key draw the same
 * frames, so they share one stage. Throws when the style has no usable story look.
 */
export function mountKey(o: MountOpts): string {
  const phase = scenePhase(o.scene, o.fps, look().exposure.rate);
  return [o.scene.id, o.width, o.height, o.fps, o.frames, o.scene.frames, phase, o.quality, wordsDigest(o.scene.words), lookId(), identityOf(o.set), directIdentity(o.direct)].join('|');
}

// ---------------------------------------------------------------- fonts (the part without a document)

/** A loaded or loading font face, as `document.fonts` lists it. */
export interface FaceLike {
  family: string;
  status: string;
  /** One weight or a range: `"600"`, `"200 800"`, `"normal"`, `"bold"`. */
  weight: string;
}

const GENERIC_FAMILIES = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui']);
const WEIGHT_WORDS: Record<string, number> = {normal: 400, bold: 700};

const bareFamily = (family: string) => family.trim().replace(/^(['"])(.*)\1$/, '$2');

function weightRange(descriptor: string): [number, number] | null {
  const ns = descriptor
    .trim()
    .split(/\s+/)
    .map((t) => WEIGHT_WORDS[t] ?? Number(t));
  if (!ns.length || ns.some((n) => !Number.isFinite(n))) return null;
  return [Math.min(...ns), Math.max(...ns)];
}

/**
 * The wanted fonts that are not loaded yet, as `"<family> <weight>"`. A font counts only when a
 * face of its family that covers its weight is in the list with status `loaded`: a family nobody
 * has added yet is missing, not ready, because canvas text would silently fall back to another
 * font. Generic families need no face.
 */
export function missingFaces(faces: Iterable<FaceLike>, wanted: {family: string; weight: number}[]): string[] {
  const loaded = [...faces].filter((f) => f.status === 'loaded').map((f) => ({family: bareFamily(f.family), range: weightRange(f.weight)}));
  return wanted
    .filter((w) => !GENERIC_FAMILIES.has(w.family) && !loaded.some((f) => f.family === bareFamily(w.family) && (f.range === null || (w.weight >= f.range[0] && w.weight <= f.range[1]))))
    .map((w) => `${w.family} ${w.weight}`);
}

// ---------------------------------------------------------------- mounting

/**
 * Build the stage of a scene: wait for the fonts, create the canvas and the world, let the set
 * stand its cards, run the direction, and fix the texture densities. No card is drawn yet; cards
 * are drawn by the first frames that can see them. On any failure the world is disposed again.
 */
export async function mountStage(o: MountOpts, e: MountEnv = mountEnv()): Promise<Mounted> {
  const t0 = performance.now();
  const sceneId = o.scene.id;
  let world: World | null = null;
  try {
    const key = mountKey(o);
    log('debug', 'host', 'mounting stage', {sceneId, set: o.set.id, width: o.width, height: o.height, fps: o.fps, frames: o.frames, quality: o.quality, words: o.scene.words.length});
    await e.fontsReady(sceneId, FONT_TIMEOUT_MS);
    const canvas = e.createCanvas();
    world = e.createWorld(canvas, {width: o.width, height: o.height, sceneId, quality: o.quality});
    o.set.build(world);
    const stage = new Stage(world, o.set, stageClock(o.scene, o.fps, o.frames, look().exposure.rate));
    o.direct(stage);
    stage.prepare();
    const cards = (world as {cards?: unknown[]}).cards?.length ?? null;
    const actors = stage.nodes.filter((n) => n instanceof Actor).length;
    log('info', 'host', 'stage mounted', {sceneId, set: o.set.id, cards, actors, quality: o.quality, ms: Math.round(performance.now() - t0)});
    return {key, canvas, world, stage};
  } catch (err) {
    log('error', 'host', 'stage failed to mount', {sceneId, set: o.set?.id ?? null, ms: Math.round(performance.now() - t0)}, err);
    if (world) disposeWorld(world, sceneId);
    throw err;
  }
}

function disposeWorld(world: World, sceneId: string): void {
  try {
    world.dispose();
  } catch (e) {
    log('error', 'host', 'stage could not be disposed; its graphics memory may stay allocated', {sceneId}, e);
  }
}

function disposeMounted(m: Mounted, sceneId: string): void {
  disposeWorld(m.world, sceneId);
  try {
    m.canvas.remove?.();
  } catch (e) {
    log('warn', 'host', 'canvas of a disposed stage could not be removed from the page', {sceneId}, e);
  }
}

// ---------------------------------------------------------------- the cache

type Entry = {key: string; sceneId: string; promise: Promise<Mounted>; mounted: Mounted | null; refs: number; used: number; gone: boolean};

const cache = new Map<string, Entry>();
let useSeq = 0;
let capacity = PLAYER_CAPACITY;

function drop(entry: Entry, reason: string): void {
  cache.delete(entry.key);
  entry.gone = true;
  if (entry.mounted) {
    log('warn', 'host', 'stage evicted', {sceneId: entry.sceneId, reason});
    disposeMounted(entry.mounted, entry.sceneId);
  } else {
    // Still building: it is disposed as soon as it exists.
    log('warn', 'host', 'mount superseded', {sceneId: entry.sceneId, reason});
  }
}

/** Dispose stages nobody shows, least recently used first, until the cache is within its capacity. */
function evict(): void {
  while (cache.size > capacity) {
    let victim: Entry | null = null;
    for (const e of cache.values()) if (e.refs === 0 && (!victim || e.used < victim.used)) victim = e;
    if (!victim) {
      // Every stage is on show (two scenes meeting at a fade). They are released as they leave.
      log('debug', 'host', 'more stages on show than the cache keeps; none can be released yet', {stages: cache.size, capacity});
      return;
    }
    drop(victim, 'capacity');
  }
}

/**
 * Take the stage for `key`, building it with `make` when the cache has none. The stage stays alive
 * at least until `release` is called; afterwards it is kept for the next taker until the cache
 * holds more than `keep` stages. A mount that fails leaves the cache, so the next taker tries again.
 */
export function acquire(key: string, make: () => Promise<Mounted>, keep: number = capacity): {promise: Promise<Mounted>; release(): void} {
  capacity = Math.max(1, Math.floor(keep));
  let entry = cache.get(key);
  if (!entry) {
    // The promise is set two statements down; its handlers need the entry they belong to.
    const created = {key, sceneId: key.split('|')[0], mounted: null, refs: 0, used: 0, gone: false} as Entry;
    let building: Promise<Mounted>;
    try {
      building = make();
    } catch (e) {
      building = Promise.reject(e);
    }
    created.promise = building.then(
      (m) => {
        created.mounted = m;
        if (created.gone) disposeMounted(m, created.sceneId);
        return m;
      },
      (e) => {
        if (cache.get(key) === created) cache.delete(key);
        created.gone = true;
        throw e;
      },
    );
    // Takers attach their own handlers; this one keeps a failure nobody waits for from being reported as unhandled.
    created.promise.catch(() => undefined);
    cache.set(key, created);
    entry = created;
  }
  const held = entry;
  held.refs++;
  held.used = ++useSeq;
  evict();
  let released = false;
  return {
    promise: held.promise,
    release() {
      if (released) return;
      released = true;
      held.refs = Math.max(0, held.refs - 1);
      held.used = ++useSeq;
      evict();
    },
  };
}

/** What the cache holds, for diagnostics and tests. */
export function mountCacheState(): {key: string; refs: number; mounted: boolean}[] {
  return [...cache.values()].map((e) => ({key: e.key, refs: e.refs, mounted: e.mounted !== null}));
}

/** Dispose every stage, on show or not. For a page that is being torn down, and for tests. */
export function disposeAllStages(reason: string): void {
  for (const e of [...cache.values()]) drop(e, reason);
}
