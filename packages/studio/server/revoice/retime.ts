// Where the cuts go after the voiceover was replaced, so that a beat whose audio only moved keeps
// the frames it had. Three steps: measure, per beat, whether its words moved as a block and by how
// much; give neighbouring beats that moved together one common shift in whole frames; place every
// cut so that as many unchanged beats as possible keep both their own cuts at the old distance.
// A kept beat's projection (length, word frames) is then identical to the old one, and its clip
// with it. Pure: no files, no logging; what happened is in the returned numbers.
import type {BeatVerdict} from '../../shared/revoice';
import type {VoiceTimings} from '../../shared/types';
import {beatSlots, sceneWords, tiledCuts, type GridPlan} from '../build/timing';
import type {RevoiceDiff} from './diff';
import {DIFF, type DiffConfig} from './tokens';

export const median = (values: number[]): number => {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/** The value that nine in ten are at or below (nearest rank). */
const p90 = (values: number[]): number => {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(0.9 * s.length) - 1)];
};

/** `delta`: the shift of the beat in seconds (median over its words), null without a measurement.
 * `rigid`: the beat moved as a block. */
export type ShiftMeasure = {pairs: number; delta: number | null; rigid: boolean};

/**
 * Did a beat move as a block? `deltas`: new start minus old start of every word of the beat that is
 * in both recordings; `words`: how many words the beat has. The beat is rigid when enough of its
 * words were measured and they agree on one shift: half of them within RIGID_MEDIAN_S of it (or
 * one frame, if that is more) and nine in ten within RIGID_P90_S (or two frames). The bounds are
 * in seconds because the transcription's step is: at 60 fps one frame is shorter than one step, so
 * "less than one frame" could not be measured at all.
 */
export const measureShift = (deltas: number[], words: number, fps: number, cfg: DiffConfig = DIFF): ShiftMeasure => {
  if (!deltas.length) return {pairs: 0, delta: null, rigid: false};
  const delta = median(deltas);
  const off = deltas.map((d) => Math.abs(d - delta));
  const rigid =
    deltas.length >= Math.min(cfg.RIGID_MIN_PAIRS, words) &&
    deltas.length >= cfg.RIGID_MIN_SHARE * words &&
    median(off) < Math.max(1 / fps, cfg.RIGID_MEDIAN_S) &&
    p90(off) < Math.max(2 / fps, cfg.RIGID_P90_S);
  return {pairs: deltas.length, delta, rigid};
};

/** New start minus old start of every word of each old beat that both recordings have (a word of
 * the narration heard in the old recording and matched in the new one). */
export const beatDeltas = (diff: Pick<RevoiceDiff, 'ops' | 'reference' | 'tokens' | 'beats'>): number[][] => {
  const out: number[][] = diff.beats.map(() => []);
  for (const op of diff.ops) {
    if (!op.match) continue;
    const pos = diff.reference[op.i];
    if (pos.kind !== 'pair' || pos.t0 === null) continue;
    out[pos.beat]?.push(diff.tokens[op.j].start - pos.t0);
  }
  return out;
};

/**
 * `plan`: the grid to stamp into the new timings. `verdicts`, `shifts`: per beat of the new timings;
 * a shift is in frames and null for a beat that did not move as a block. `identity`: nothing moved
 * at all, so the stored timings can stay as they are.
 */
export type RetimePlan = {plan: GridPlan; verdicts: BeatVerdict[]; shifts: (number | null)[]; identity: boolean};

/**
 * Plans the grid of the new timings `raw` (seconds only, fresh from the aligner) against the old
 * timings.
 *
 * `oldBeat[j]` is the old beat that new beat j continues; by default beat j continues beat j. A
 * replacement that removed whole beats passes the old index of every beat that is left.
 *
 * A beat is a candidate to be kept when its words did not change, it moved as a block, and the
 * aligner found the same words in it. Candidates that moved together share one shift in frames
 * (a shift within SHIFT_NOISE_S is none). Each cut is then, in this order of preference: the old
 * cut moved with the beat after it (that beat keeps its lead-in), the old cut moved with the beat
 * before it (that beat keeps its tail), or the cut the seconds give. A moved cut is only taken
 * when it still lies in the silence between the two beats, give or take the noise of a boundary.
 * Every cut is after the one before it, whatever the timings say, so the plan can always be
 * stamped; a beat counts as kept only when both of its cuts ended up where it needs them.
 */
export const planRetime = (old: VoiceTimings, raw: VoiceTimings, diff: RevoiceDiff, fps: number, opts: {oldBeat?: number[]; cfg?: DiffConfig} = {}): RetimePlan => {
  const cfg = opts.cfg ?? DIFF;
  const B = raw.beats.length;
  const oldBeat = opts.oldBeat ?? raw.beats.map((_, j) => j);
  if (diff.beats.length !== old.beats.length) throw new Error(`the comparison has ${diff.beats.length} beats, the old timings ${old.beats.length}`);
  if (oldBeat.length !== B) throw new Error(`${oldBeat.length} old beats were named for ${B} new beats`);
  for (let j = 0; j < B; j++) {
    const o = oldBeat[j];
    if (!Number.isInteger(o) || o < 0 || o >= old.beats.length || (j > 0 && o <= oldBeat[j - 1])) throw new Error(`new beat ${j} cannot continue old beat ${o}`);
  }
  // The cuts the seconds give; every beat at least one frame long.
  const M = tiledCuts(raw, fps);
  if (!B) return {plan: {cuts: M, keep: []}, verdicts: [], shifts: [], identity: false};

  const slots = beatSlots(old, fps);
  // Old cuts: F[b] is the first frame of old beat b, F[b + 1] the frame after its last.
  const F = [...slots.map((s) => s.from), slots[slots.length - 1].from + slots[slots.length - 1].frames];
  const deltas = beatDeltas(diff);
  const unchanged = oldBeat.map((o) => !diff.beats[o].changed);
  const measured = oldBeat.map((o) => measureShift(deltas[o], diff.beats[o].nRef, fps, cfg));

  // Beats that moved together get one shift, so the cut between two of them moves with both.
  const segments: {beats: number[]; pooled: number[]}[] = [];
  for (let j = 0; j < B; j++) {
    if (!unchanged[j] || !measured[j].rigid) continue;
    const seg = segments[segments.length - 1];
    if (seg && seg.beats[seg.beats.length - 1] === j - 1 && Math.abs((measured[j].delta as number) - median(seg.pooled)) <= cfg.SHIFT_NOISE_S) {
      seg.beats.push(j);
      seg.pooled.push(...deltas[oldBeat[j]]);
    } else segments.push({beats: [j], pooled: [...deltas[oldBeat[j]]]});
  }
  const shift: (number | null)[] = new Array<number | null>(B).fill(null);
  for (const seg of segments) {
    const d = median(seg.pooled);
    const n = Math.abs(d) <= cfg.SHIFT_NOISE_S ? 0 : Math.round(d * fps);
    for (const j of seg.beats) shift[j] = n;
  }

  // The aligner must have found the same words in the beat: kept word frames go by position.
  const sameWords = (j: number) => {
    const before = old.words.filter((w) => w.beat === oldBeat[j]);
    const after = raw.words.filter((w) => w.beat === j);
    return before.length === after.length && before.every((w, k) => w.word === after[k].word);
  };
  // Frames to carry over must lie inside the beat, in order (timings that never had a grid can
  // give a word a frame before its beat).
  const carries = (o: number) => {
    let last = 0;
    return sceneWords(old, fps, o).every((w) => {
      const ok = w.frame >= last && w.endFrame >= w.frame && w.endFrame <= F[o + 1] - F[o];
      last = w.frame;
      return ok;
    });
  };
  const candidate = oldBeat.map((o, j) => shift[j] !== null && sameWords(j) && carries(o));

  // A boundary of the same audio is measured a step or two off; a cut may sit that far inside a word.
  const slack = Math.round(cfg.SHIFT_NOISE_S * fps);
  const starts = raw.beats.map((b) => Math.round(b.start * fps));
  const ends = raw.beats.map((b) => Math.round(b.end * fps));
  const between = (cut: number, j: number) => cut >= ends[j - 1] - slack && cut <= starts[j] + slack;
  const cuts: number[] = [0];
  for (let j = 1; j < B; j++) {
    const lead = candidate[j] ? F[oldBeat[j]] + (shift[j] as number) : null;
    const tail = candidate[j - 1] ? F[oldBeat[j - 1] + 1] + (shift[j - 1] as number) : null;
    const cut = lead !== null && between(lead, j) ? lead : tail !== null && between(tail, j) ? tail : M[j];
    cuts.push(Math.max(cut, cuts[j - 1] + 1));
  }
  const end = candidate[B - 1] ? F[oldBeat[B - 1] + 1] + (shift[B - 1] as number) : null;
  // The video may not end before the audio does, nor run more than a second past where it would.
  cuts.push(Math.max(end !== null && end >= Math.round(raw.audio.duration * fps) && end <= M[B] + fps ? end : M[B], cuts[B - 1] + 1));

  const kept = oldBeat.map((o, j) => candidate[j] && cuts[j] === F[o] + (shift[j] as number) && cuts[j + 1] === F[o + 1] + (shift[j] as number));
  const verdicts: BeatVerdict[] = oldBeat.map((_, j) => (kept[j] ? 'kept' : unchanged[j] ? 'retimed' : 'changed'));
  const keep = oldBeat.flatMap((o, j) => (kept[j] ? [{beat: j, frames: F[o + 1] - F[o], words: sceneWords(old, fps, o).map(({frame, endFrame}) => ({frame, endFrame}))}] : []));
  const identity = B === old.beats.length && kept.every(Boolean) && shift.every((n) => n === 0) && cuts[B] === F[F.length - 1];
  return {plan: {cuts, keep}, verdicts, shifts: shift, identity};
};

/**
 * Where a frame of a beat's old scene is in its new scene, for things placed on a word (a sound
 * that has to stay on it). Kept: the same frame. Retimed: straight lines through the start, every
 * word that is the same word at the same position (old frame to new frame), and the end. Changed:
 * the same frame, but never past the new end. `oldBeat`: the old beat this beat continues.
 */
export const localMap = (old: VoiceTimings, next: VoiceTimings, fps: number, beat: number, verdict: BeatVerdict, oldBeat: number = beat): ((frameOld: number) => number) => {
  if (verdict === 'kept') return (f) => f;
  const framesNew = beatSlots(next, fps)[beat]?.frames ?? 0;
  if (verdict === 'changed') return (f) => Math.max(0, Math.min(f, framesNew - 1));
  const framesOld = beatSlots(old, fps)[oldBeat]?.frames ?? 0;
  const before = sceneWords(old, fps, oldBeat);
  const after = sceneWords(next, fps, beat);
  const knots: [number, number][] = [[0, 0]];
  for (let k = 0; k < Math.min(before.length, after.length); k++) {
    if (before[k].word !== after[k].word) continue;
    const last = knots[knots.length - 1];
    // Only knots that move forward on both sides: two words on one frame give one knot.
    if (before[k].frame > last[0] && after[k].frame >= last[1] && before[k].frame < framesOld && after[k].frame <= framesNew) knots.push([before[k].frame, after[k].frame]);
  }
  if (framesOld > knots[knots.length - 1][0]) knots.push([framesOld, Math.max(framesNew, knots[knots.length - 1][1])]);
  return (f) => {
    if (f <= 0) return 0;
    for (let k = 1; k < knots.length; k++) {
      const [x0, y0] = knots[k - 1];
      const [x1, y1] = knots[k];
      if (f <= x1) return y0 + ((f - x0) / (x1 - x0)) * (y1 - y0);
    }
    return knots[knots.length - 1][1];
  };
};
