// What a scene clip depends on of the voice timings. A scene sees the timings only through
// useScene(): its beat's length, text and words on the frame grid, counted from the beat's own
// first frame. That is the beat's projection, and a clip's key carries its hash instead of the
// whole timings file, so a scene keeps its clip when another beat is reworded, when only seconds
// change, or when its beat moves without changing.
//
// A scene can also ask where it sits in the video (`start`, `at()`). Such a scene does change
// when it moves, so its key also carries the beat's first frame. Which scenes those are is read
// from their source; every form that is not recognised counts as one that asks, because a clip
// rendered once too often is harmless and a stale clip is not.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {SceneHeader} from '../../shared/sceneHeader';
import type {SceneId, VoiceTimings} from '../../shared/types';
import {beatSlots, projectionOf} from '../build/timing';
import {log} from '../log';
import {stackHashRoots} from '../stacks';
import {styleFileOf} from '../style';
import {closure} from './deps';
import {readSceneHeader, sceneFile, sceneSourcesDigest} from './sources';

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

// ---------- the beat's projection, cached per timings file ----------

type BeatKey = {hash: string; from: number};
type Loaded = {mtimeMs: number; size: number; timings: VoiceTimings | null; keys: Map<string, BeatKey | null>};
const timingsCache = new Map<string, Loaded>();

const readable = (t: unknown): t is VoiceTimings => {
  const o = t as VoiceTimings;
  return (
    !!o &&
    typeof o === 'object' &&
    !!o.audio &&
    typeof o.audio.duration === 'number' &&
    Array.isArray(o.beats) &&
    Array.isArray(o.words) &&
    o.beats.every((b) => typeof b?.start === 'number' && typeof b?.end === 'number' && typeof b?.text === 'string') &&
    o.words.every((w) => typeof w?.start === 'number' && typeof w?.end === 'number' && Number.isInteger(w?.beat))
  );
};

/** The timings of a project, read once per (mtime, size). null: there is no timings file. */
const loadTimings = (dir: string): Loaded | null => {
  const file = path.resolve(dir, 'voice/timings.json');
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'render.projection', 'cannot stat the voice timings; clips are keyed as if there were none', {file}, e);
    return null;
  }
  const hit = timingsCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
  let timings: VoiceTimings | null = null;
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (readable(raw)) timings = raw;
    else log('warn', 'render.projection', 'the voice timings do not have the expected shape; clips are keyed as if there were none', {file});
  } catch (e) {
    // Can happen while the aligner is writing the file; the next look reads it again.
    log('warn', 'render.projection', 'the voice timings are unreadable; clips are keyed as if there were none', {file}, e);
  }
  const loaded: Loaded = {mtimeMs: st.mtimeMs, size: st.size, timings, keys: new Map()};
  timingsCache.set(file, loaded);
  return loaded;
};

const beatKey = (loaded: Loaded, beat: number, fps: number): BeatKey | null => {
  const id = `${fps}|${beat}`;
  const hit = loaded.keys.get(id);
  if (hit !== undefined) return hit;
  const t = loaded.timings as VoiceTimings;
  const p = projectionOf(t, fps, beat);
  const key = p ? {hash: sha(JSON.stringify([1, p.frames, p.text, p.words.map((w) => [w.text, w.word, w.frame, w.endFrame])])), from: beatSlots(t, fps)[beat].from} : null;
  loaded.keys.set(id, key);
  return key;
};

// ---------- which scenes ask where they are ----------

/**
 * relative: the scene's pixels follow from its beat's projection alone.
 * exposure: also from the exposure phase of its first frame (a scene that holds each drawing for
 *   several frames changes drawings on fixed frames of the video, so that neighbours stay in step).
 * absolute: also from where it starts in the video.
 */
export type SceneTier = 'relative' | 'exposure' | 'absolute';

/** Stacks whose scenes hand the whole of useScene() to a host component that reads only the
 * scene-relative fields and the exposure phase. */
const EXPOSURE_STACKS: ReadonlySet<string> = new Set(['story']);

/** The fields of useScene() that do not depend on where the scene sits in the video. */
const RELATIVE_FIELDS: ReadonlySet<string> = new Set(['cue', 'frames', 'words', 'text', 'fps', 'beat', 'id']);

// A named import: `import {a, b} from '…'`, with or without a default import before the braces.
const IMPORT_RE = /\bimport\s+(?:type\s+)?(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^{}]*)\}\s*from\s*(['"])[^'"\n]+\2/g;
// `const {…} = useScene()` not followed by a member access (which would destructure something else).
const DESTRUCTURE_RE = /\b(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*useScene\s*\(\s*\)(?!\s*!?\s*(?:\?\.|[.[]))/g;
// The host element of an exposure stack taking the scene whole: `<StoryScene … scene={useScene()} />`.
const HOST_RE = /<Story(?:Scene|Sheet)\b[^<>]*?\bscene=\{\s*useScene\s*\(\s*\)\s*\}/g;
const mask = (s: string) => s.replace(/\buseScene\b/g, '________');

/**
 * The tier of a scene from the text of its own code files (the scene file and what it imports from
 * the project). Every mention of `useScene` must be one of the forms known to be relative:
 *   - a plain import specifier (`import {useScene} from …`, not renamed);
 *   - `const {…} = useScene()` taking only relative fields (a field may be renamed; a rest element,
 *     a nested pattern or any other field is not relative);
 *   - for an exposure stack, the host element taking `scene={useScene()}`.
 * Anything else (keeping the object, `useScene().start`, a renamed import, a re-export, a mention
 * in a comment that is not a whole line) makes the scene absolute.
 */
export const tierOfSources = (sources: string[], exposureStack: boolean): SceneTier => {
  for (const source of sources) {
    // A line that starts with `//` is never code, wherever it stands; other comments are left in,
    // because telling them from strings needs a parser.
    let text = source.replace(/^[ \t]*\/\/.*$/gm, '');
    text = text.replace(IMPORT_RE, (whole: string, list: string) => {
      const mentions = list.split(',').map((s) => s.trim()).filter((s) => /\buseScene\b/.test(s));
      return mentions.length && mentions.every((s) => s === 'useScene') ? mask(whole) : whole;
    });
    text = text.replace(DESTRUCTURE_RE, (whole: string, list: string) => {
      const fields = list.split(',').map((s) => s.trim()).filter(Boolean);
      const relative = fields.every((f) => !f.startsWith('...') && RELATIVE_FIELDS.has(f.split(/[:=]/)[0].trim()));
      return relative ? mask(whole) : whole;
    });
    if (exposureStack) text = text.replace(HOST_RE, mask);
    if (/\buseScene\b/.test(text)) return 'absolute';
  }
  return exposureStack ? 'exposure' : 'relative';
};

const CODE_EXT = new Set(['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs']);

// Whether a stack file calls useScene() at all, per content hash. Stack code is handed its timing
// by the scene, so normally none does; one that did would be read like a project file.
const stackCalls = new Map<string, {hash: string; calls: boolean}>();
const callsUseScene = (abs: string, hash: string): boolean => {
  const hit = stackCalls.get(abs);
  if (hit && hit.hash === hash) return hit.calls;
  const calls = /\buseScene\s*\(/.test(fs.readFileSync(abs, 'utf8').replace(/^[ \t]*\/\/.*$/gm, ''));
  stackCalls.set(abs, {hash, calls});
  return calls;
};

/** The code files that decide a scene's tier: the scene file and what it imports from the project
 * folder, plus any stack file it reaches that calls useScene() itself. The runtime, where
 * useScene() is defined, is not among them. */
const tierSources = (dir: string, sceneId: SceneId): string[] => {
  const root = path.resolve(dir);
  const stackRoots = stackHashRoots();
  const out: string[] = [];
  for (const line of closure([sceneFile(root, sceneId)], styleFileOf(dir))) {
    const [label, hash] = line.split('\0');
    if (!CODE_EXT.has(path.extname(label))) continue;
    if (label.startsWith('project:')) out.push(path.join(root, label.slice('project:'.length)));
    else if (path.isAbsolute(label) && label.startsWith(root + path.sep)) out.push(label);
    else {
      const stack = stackRoots.find(([prefix]) => label.startsWith(`${prefix}:`));
      if (!stack) continue;
      const abs = path.join(stack[1], label.slice(stack[0].length + 1));
      if (callsUseScene(abs, hash)) out.push(abs);
    }
  }
  return out;
};

const tiers = new Map<string, {digest: string; tier: SceneTier}>();

/** What is already known to the caller, so it is not read twice: the scene's header and the digest
 * of its sources. */
export type KnownScene = {header?: SceneHeader | null; sources?: string};

/** The tier of a scene, remembered until one of its sources changes. A scene whose sources cannot
 * be read is absolute. */
export const sceneTier = (dir: string, sceneId: SceneId, known: KnownScene = {}): SceneTier => {
  const digest = known.sources ?? sceneSourcesDigest(dir, sceneId);
  const id = `${path.resolve(dir)}\0${sceneId}`;
  const hit = tiers.get(id);
  if (hit && hit.digest === digest) return hit.tier;
  const header = known.header !== undefined ? known.header : readSceneHeader(dir, sceneId);
  let tier: SceneTier;
  try {
    const files = tierSources(dir, sceneId);
    tier = tierOfSources(files.map((f) => fs.readFileSync(f, 'utf8')), !!header && EXPOSURE_STACKS.has(header.stack));
    log('debug', 'render.projection', 'scene tier read from its sources', {dir, sceneId, tier, files: files.length});
  } catch (e) {
    log('warn', 'render.projection', 'cannot read the sources of a scene to see whether it asks where it is in the video; assuming it does', {dir, sceneId}, e);
    tier = 'absolute';
  }
  tiers.set(id, {digest, tier});
  return tier;
};

/** True when the scene's pixels can depend on where it starts in the video. */
export const readsAbsoluteTime = (dir: string, sceneId: SceneId): boolean => sceneTier(dir, sceneId) === 'absolute';

// ---------- exposure phase ----------

/**
 * Where in an exposure a scene starts that begins on frame `from`: `from mod (fps / rate)` frames,
 * computed as `((from · rate) mod fps) / rate` so whole numbers give an exact result when a hold
 * is not a whole number of frames. The same rule as the clock of the stack that draws on holds.
 */
export const exposurePhase = (from: number, fps: number, rate: number): number => {
  const m = (from * rate) % fps;
  return (m < 0 ? m + fps : m) / rate;
};

const rates = new Map<string, {mtimeMs: number; size: number; rate: number | null}>();

/** Drawings per second of scenes that draw on holds, from the project's style; null when the style
 * does not say. */
const exposureRate = (dir: string): number | null => {
  const file = styleFileOf(dir);
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch (e) {
    log('warn', 'render.projection', 'cannot stat the style to read the exposure rate', {file}, e);
    return null;
  }
  const hit = rates.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.rate;
  let rate: number | null = null;
  try {
    const style = JSON.parse(fs.readFileSync(file, 'utf8')) as {story?: {exposure?: {rate?: unknown}}};
    const r = style.story?.exposure?.rate;
    if (typeof r === 'number' && Number.isFinite(r) && r > 0) rate = r;
    else log('warn', 'render.projection', 'the style gives no exposure rate; scenes that draw on holds are keyed by where they start in the video', {file});
  } catch (e) {
    log('warn', 'render.projection', 'the style is unreadable; scenes that draw on holds are keyed by where they start in the video', {file}, e);
  }
  rates.set(file, {mtimeMs: st.mtimeMs, size: st.size, rate});
  return rate;
};

/** What a scene's key carries of its place in the video. `rate`: drawings per second, null when unknown. */
export const placeSuffix = (tier: SceneTier, from: number, fps: number, rate: number | null): string => {
  if (tier === 'relative') return '';
  if (tier === 'exposure' && rate !== null) return `|phase:${exposurePhase(from, fps, rate)}`;
  return `|abs:${from}`;
};

// ---------- the key ----------

/**
 * The part of a clip's key that stands for the voice timings:
 *   'missing'  there are no readable timings;
 *   'none'     the scene has no valid header, or the timings have no such beat;
 *   otherwise  the hash of the beat's projection, plus the beat's first frame for a scene that
 *              asks where it is, or its exposure phase for a scene that draws on holds.
 */
export const timingKey = (dir: string, sceneId: SceneId, beat: number | undefined, fps: number, known: KnownScene = {}): string => {
  const loaded = loadTimings(dir);
  if (!loaded?.timings) return 'missing';
  if (beat === undefined) return 'none';
  const key = beatKey(loaded, beat, fps);
  if (!key) return 'none';
  const tier = sceneTier(dir, sceneId, known);
  if (tier === 'relative') return key.hash;
  return key.hash + placeSuffix(tier, key.from, fps, tier === 'exposure' ? exposureRate(dir) : null);
};
