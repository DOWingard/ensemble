// Scene boundaries and scene-local word frames from voice timings: the frame grid. Same maths as
// the stack's gridOf / voiceTimeline and as useScene().words in runtime/scene.tsx, so the frames
// quoted to agents are exactly the frames their cue() calls resolve to.
//
// The grid is stored with the timings once the narration is aligned (gridFor): every beat's first
// frame and length, and every word's start and end counted from its beat's first frame. A stored
// grid is what lets a beat keep its frames when beats before it move. Timings without a grid, or
// with one made for another frame rate, give the grid that follows from their seconds: cuts at the
// midpoint of the silence between beats, a 0.6 s tail after the last word, whole frames from
// cumulative cut times.
import type {VoiceTimings} from '../../shared/types';

/** `from`: the beat's first frame; `start` is the same instant in seconds. */
export type BeatSlot = {beat: number; from: number; start: number; frames: number; text: string};
export type SceneWordFrame = {frame: number; endFrame: number; text: string; word: string};

/** Everything of the timings a scene of one beat can see through useScene() without knowing where
 * the beat sits in the video. Two beats with equal projections render the same pixels. */
export type BeatProjection = {frames: number; text: string; words: {text: string; word: string; frame: number; endFrame: number}[]};

/**
 * A grid to stamp instead of the one the seconds give. `cuts`: the first frame of every beat and,
 * last, the end of the video (one more entry than there are beats). `keep`: beats that take their
 * length and word frames from here (a beat whose audio only moved keeps the frames it had).
 */
export type GridPlan = {cuts: number[]; keep: {beat: number; frames: number; words: {frame: number; endFrame: number}[]}[]};

const whole = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

/** Cut frames that follow from the seconds: one per beat start, then the end of the video. */
export const defaultCuts = (t: VoiceTimings, fps: number, tail = 0.6): number[] => {
  const b = t.beats;
  if (!b.length) return [];
  const cuts = [0, ...b.slice(1).map((x, i) => (b[i].end + x.start) / 2), Math.max(t.audio.duration, b[b.length - 1].end) + tail];
  return cuts.map((c) => Math.round(c * fps));
};

/** The cuts that follow from the seconds, moved where needed so that every beat is at least one
 * frame long: a beat the seconds leave no frame for pushes the cuts after it. */
export const tiledCuts = (t: VoiceTimings, fps: number, tail = 0.6): number[] => {
  const cuts = defaultCuts(t, fps, tail);
  for (let i = 1; i < cuts.length; i++) if (cuts[i] <= cuts[i - 1]) cuts[i] = cuts[i - 1] + 1;
  return cuts;
};

/**
 * Why the frame grid stored in `t` cannot be used, or null when it can (the stack's gridProblem,
 * rule for rule). A usable grid tiles the video: the first beat starts at frame 0, every beat is at
 * least one frame long and starts where the one before it ends, the total is the end of the last
 * beat, and the words of a beat lie inside it in order.
 */
export const gridProblem = (t: VoiceTimings): string | null => {
  const g = t.grid;
  if (!g || typeof g !== 'object') return 'no grid';
  if (typeof g.fps !== 'number' || !Number.isFinite(g.fps) || g.fps <= 0) return 'grid.fps is not a positive number';
  if (!t.beats.length) return 'no beats';
  let at = 0;
  for (let b = 0; b < t.beats.length; b++) {
    const {from, frames} = t.beats[b];
    if (!whole(from) || !whole(frames)) return `beat ${b} has no whole from/frames`;
    if (from !== at) return `beat ${b} starts at frame ${from}, the beat before it ends at ${at}`;
    if (frames < 1) return `beat ${b} is ${frames} frames long`;
    at += frames;
  }
  if (g.total !== at) return `grid.total is ${g.total}, the last beat ends at ${at}`;
  const last = new Array<number>(t.beats.length).fill(0);
  for (let i = 0; i < t.words.length; i++) {
    const w = t.words[i];
    if (!whole(w.beat) || w.beat < 0 || w.beat >= t.beats.length) return `word ${i} is in beat ${w.beat}, which does not exist`;
    if (!whole(w.frame) || !whole(w.endFrame)) return `word ${i} has no whole frame/endFrame`;
    if (w.frame < 0 || w.endFrame < w.frame || w.endFrame > (t.beats[w.beat].frames as number)) return `word ${i} lies outside its beat`;
    if (w.frame < last[w.beat]) return `word ${i} starts before the word before it`;
    last[w.beat] = w.frame;
  }
  return null;
};

/** True when the frames come from the grid stored in `t`: it was made for `fps` and is consistent.
 * An inconsistent grid is ignored, never trusted in part. */
export const hasStoredGrid = (t: VoiceTimings, fps: number): boolean => !!t.grid && t.grid.fps === fps && gridProblem(t) === null;

export const beatSlots = (t: VoiceTimings, fps: number, tail = 0.6): BeatSlot[] => {
  const b = t.beats;
  if (!b.length) return [];
  if (hasStoredGrid(t, fps)) return b.map((x, i) => ({beat: i, from: x.from as number, start: (x.from as number) / fps, frames: x.frames as number, text: x.text}));
  const frameAt = defaultCuts(t, fps, tail);
  return b.map((x, i) => ({beat: i, from: frameAt[i], start: frameAt[i] / fps, frames: frameAt[i + 1] - frameAt[i], text: x.text}));
};

/** Scene-local frames of a word whose beat starts at frame `from`, as they follow from its seconds. */
const derivedFrames = (w: {start: number; end: number}, from: number, fps: number) => {
  const start = from / fps;
  return {frame: Math.round((w.start - start) * fps), endFrame: Math.round((w.end - start) * fps)};
};

export const sceneWords = (t: VoiceTimings, fps: number, beat: number): SceneWordFrame[] => {
  if (hasStoredGrid(t, fps)) {
    if (!t.beats[beat]) return [];
    return t.words.filter((w) => w.beat === beat).map((w) => ({frame: w.frame as number, endFrame: w.endFrame as number, text: w.text, word: w.word}));
  }
  const slot = beatSlots(t, fps)[beat];
  if (!slot) return [];
  return t.words.filter((w) => w.beat === beat).map((w) => ({...derivedFrames(w, slot.from, fps), text: w.text, word: w.word}));
};

/** The projection of one beat, or null when the timings have no such beat. */
export const projectionOf = (t: VoiceTimings, fps: number, beat: number): BeatProjection | null => {
  if (!Number.isInteger(beat) || beat < 0) return null;
  const slot = beatSlots(t, fps)[beat];
  if (!slot) return null;
  return {frames: slot.frames, text: slot.text, words: sceneWords(t, fps, beat).map((w) => ({text: w.text, word: w.word, frame: w.frame, endFrame: w.endFrame}))};
};

/** Why `plan` cannot be stamped onto `raw`, or null when it can. */
export const planProblem = (raw: VoiceTimings, plan: GridPlan): string | null => {
  const B = raw.beats.length;
  if (!Array.isArray(plan.cuts) || plan.cuts.length !== B + 1) return `the plan has ${plan.cuts?.length ?? 0} cuts for ${B} beats`;
  if (plan.cuts[0] !== 0) return 'the first cut is not frame 0';
  for (let i = 0; i <= B; i++) {
    if (!whole(plan.cuts[i])) return `cut ${i} is not a whole frame`;
    if (i > 0 && plan.cuts[i] <= plan.cuts[i - 1]) return `cut ${i} (${plan.cuts[i]}) is not after cut ${i - 1} (${plan.cuts[i - 1]})`;
  }
  const count = new Array<number>(B).fill(0);
  for (const w of raw.words) if (w.beat >= 0 && w.beat < B) count[w.beat]++;
  const seen = new Set<number>();
  for (const k of plan.keep) {
    if (!whole(k.beat) || k.beat < 0 || k.beat >= B) return `kept beat ${k.beat} does not exist`;
    if (seen.has(k.beat)) return `beat ${k.beat} is kept twice`;
    seen.add(k.beat);
    if (k.frames !== plan.cuts[k.beat + 1] - plan.cuts[k.beat]) return `kept beat ${k.beat} is ${k.frames} frames long, its cuts are ${plan.cuts[k.beat + 1] - plan.cuts[k.beat]} apart`;
    if (k.words.length !== count[k.beat]) return `kept beat ${k.beat} has ${k.words.length} word frames for ${count[k.beat]} words`;
    let last = 0;
    for (const w of k.words) {
      if (!whole(w.frame) || !whole(w.endFrame) || w.frame < last || w.endFrame < w.frame || w.endFrame > k.frames) return `kept beat ${k.beat} has a word outside the beat or out of order`;
      last = w.frame;
    }
  }
  return null;
};

/** `moved`: beats whose cut had to be pushed later so the beat is at least one frame long.
 * `clamped`: words whose frames were brought inside their beat or behind the word before them. */
export type GridStamp = {timings: VoiceTimings; moved: number; clamped: number; kept: number};

/**
 * `raw` with the frame grid written into it. Without a plan the grid is the one the seconds give.
 * With a plan its cuts are used, and each kept beat takes its word frames from the plan. The
 * result always passes gridProblem: a beat the seconds leave no frame for gets one (the cuts after
 * it move), and a word that would start before its beat, end after it or start before the word
 * before it is brought inside. Throws when the plan does not fit `raw` (see planProblem).
 */
export const stampGrid = (raw: VoiceTimings, fps: number, plan?: GridPlan): GridStamp => {
  const B = raw.beats.length;
  if (!B) throw new Error('voice timings contain no beats');
  const stray = raw.words.findIndex((w) => !whole(w.beat) || w.beat < 0 || w.beat >= B);
  if (stray >= 0) throw new Error(`word ${stray} of the voice timings is in beat ${raw.words[stray].beat}, which does not exist`);
  if (plan) {
    const why = planProblem(raw, plan);
    if (why) throw new Error(`the grid plan does not fit the timings: ${why}`);
  }
  const cuts = plan ? [...plan.cuts] : tiledCuts(raw, fps);
  const moved = plan ? 0 : defaultCuts(raw, fps).filter((c, i) => c !== cuts[i]).length;
  const keep = new Map((plan?.keep ?? []).map((k) => [k.beat, k]));
  const nth = new Array<number>(B).fill(0);
  const last = new Array<number>(B).fill(0);
  let clamped = 0;
  const words = raw.words.map((w) => {
    const k = keep.get(w.beat);
    if (k) return {...w, ...k.words[nth[w.beat]++]};
    const frames = cuts[w.beat + 1] - cuts[w.beat];
    const d = derivedFrames(w, cuts[w.beat], fps);
    const frame = Math.max(last[w.beat], Math.min(frames - 1, Math.max(0, d.frame)));
    const endFrame = Math.min(frames, Math.max(frame, d.endFrame));
    if (frame !== d.frame || endFrame !== d.endFrame) clamped++;
    last[w.beat] = frame;
    return {...w, frame, endFrame};
  });
  const beats = raw.beats.map((b, i) => ({...b, from: cuts[i], frames: cuts[i + 1] - cuts[i]}));
  const timings: VoiceTimings = {audio: raw.audio, ...(raw.source ? {source: raw.source} : {}), grid: {fps, total: cuts[B]}, beats, words};
  return {timings, moved, clamped, kept: keep.size};
};

/** `raw` with the frame grid written into it (see stampGrid). */
export const gridFor = (raw: VoiceTimings, fps: number, plan?: GridPlan): VoiceTimings => stampGrid(raw, fps, plan).timings;

/** Share of script words the alignment matched exactly (voice-timings.mjs matchRate). */
export const timingsMatchRate = (t: VoiceTimings): number => (t.words.length ? t.words.filter((w) => w.matched).length / t.words.length : 0);
