// What changed between the voiceover a project was built on and a new recording of it, beat by
// beat, from the two transcripts alone. The question is never "is the audio different" (a louder
// copy is different in every sample) but "were other words said": the new transcript is aligned
// word by word to what the old one and the narration agree was said, every difference is weighed
// by how likely the transcription makes it up by itself, and a beat counts as changed only when
// the weight of real differences reaches a threshold. Pure: no files, no logging; what happened
// is in the returned `stats`.
import type {RevoiceEdit} from '../../shared/revoice';
import type {VoiceTimings} from '../../shared/types';
import type {WhisperJson} from '../build/text';
import {beatSlots} from '../build/timing';
import {narrationFor} from './narration';
import {beatDeltas, measureShift, median} from './retime';
import {DIFF, FILLERS, FUNCTION, heardTokens, homophones, inflections, numberReadings, scriptTokens, soundAlike, type DiffConfig, type ScriptTok, type Tok} from './tokens';

// ---------------------------------------------------------------- types

/**
 * One word of what was said before, as far as the narration and the old transcript tell. The two
 * are witnesses of the same speech: where they disagree, either may be right, so a new word equal
 * to any of `accept` is the same word. `optional`: only one of the two has the word (the narration
 * dropped a false start, or the transcription missed a word), so its absence from the new
 * recording costs nothing. `t0`, `t1`, `p`: the old transcript's times and probability. `text`: the
 * word as the narration writes it ('' on the later tokens of one written word, null when the
 * narration does not have it). `sw`: which written word of the narration it belongs to.
 */
export type RefPos = {
  accept: string[];
  optional: boolean;
  beat: number;
  t0: number | null;
  t1: number | null;
  p: number;
  text: string | null;
  sw: number | null;
  kind: 'pair' | 'script' | 'heard';
};

/** One step of the alignment: reference position `i` with new token `j` (-1 on the side that has
 * none). `match`: the same word. `neutral`: a step that costs nothing (an optional word that is
 * absent, a hesitation sound that was added). */
export type Op = {i: number; j: number; match: boolean; neutral: boolean};

export type DiffBeat = {
  beat: number;
  /** Words of the beat that both the narration and the old recording have. */
  nRef: number;
  /** Summed weight of the differences that count in full, and of the light ones. */
  hard: number;
  light: number;
  changed: boolean;
  /** Words with a time in both recordings, the beat's shift in seconds, and whether it moved as a block. */
  pairs: number;
  rigid: boolean;
  delta: number | null;
  /** The new tokens that belong to the beat: [first, one past the last). */
  range: [number, number];
  edits: RevoiceEdit[];
};

/** `removed`: beats with no word left in the new recording. `structure`: the first thing about the
 * new recording that scenes tied one to one to beats cannot simply absorb: a beat that is gone, or
 * a passage that was added. */
export type RevoiceDiff = {
  beats: DiffBeat[];
  ops: Op[];
  reference: RefPos[];
  tokens: Tok[];
  /** Per new token: not narration (a hesitation sound, the repeat of a stutter, a word the
   * transcription made up at an edge of the recording or put over audio that did not change). */
  drop: boolean[];
  /** Per reference position: the word stands as the narration has it although the new transcript
   * writes something else there, because the audio around it is the same recording. */
  stay: boolean[];
  /** New narration of each changed beat; null for a beat that keeps the narration it has. */
  narration: (string | null)[];
  removed: number[];
  structure: null | {kind: 'empty' | 'inserted'; beat: number; passage?: string};
  stats: Record<string, number>;
};

// ---------------------------------------------------------------- alignment engine

/** `max`: the largest cost of one step. */
type Costs = {diag: (i: number, j: number) => number; up: (i: number) => number; left: (j: number) => number; max: number};

/**
 * Step costs that make the cheapest alignment also the one that pairs the most equal words: a
 * word replaced by another costs 3, a word dropped or added 2. One replacement (3) still beats
 * dropping one and adding one (4), but two replacements in a row (6) lose to "added, same,
 * dropped" (4): with equal costs the two tie, and the tie reads "so we raised" against "we really
 * raised" as two replaced words instead of one added and one dropped around the same "we".
 */
const REPLACE = 3;
const SKIP = 2;
type Keys = {r: (i: number) => string | null; n: (j: number) => string | null};
type Step = {i: number; j: number; cost: number};
type AlignStats = {cells: number; anchored: number; unaligned: number};

/** Longest chain of pairs that goes forward on both sides; `pairs` is sorted by its first member. */
const longestChain = (pairs: [number, number][]): [number, number][] => {
  const tails: number[] = [];
  const prev = new Array<number>(pairs.length).fill(-1);
  for (let k = 0; k < pairs.length; k++) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]][1] < pairs[k][1]) lo = mid + 1;
      else hi = mid;
    }
    prev[k] = lo > 0 ? tails[lo - 1] : -1;
    tails[lo] = k;
  }
  const out: [number, number][] = [];
  for (let k = tails.length ? tails[tails.length - 1] : -1; k >= 0; k = prev[k]) out.push(pairs[k]);
  return out.reverse();
};

/**
 * Cheapest way to walk two sequences together, where a step pairs one item of each (`diag`), skips
 * one of the first (`up`) or takes one of the second alone (`left`). Ties prefer pairing, then
 * skipping. Equal items at both ends are paired without a table when neither could be had for
 * free otherwise. A table larger than MAX_CELLS is avoided by first pinning runs of ANCHOR_N items
 * that occur exactly once on each side (`keys`; null marks an item that cannot pin) and solving
 * between the pins; where nothing pins, the stretch is given up as unrelated (everything skipped,
 * everything taken alone), which is what unrelated text deserves.
 */
const align = (n: number, m: number, c: Costs, keys: Keys, cfg: DiffConfig, stats: AlignStats): Step[] => {
  const out: Step[] = [];

  const table = (i0: number, i1: number, j0: number, j1: number) => {
    const rows = i1 - i0;
    const cols = j1 - j0;
    const w = cols + 1;
    const D = c.max * (rows + cols) < 0xffff ? new Uint16Array((rows + 1) * w) : new Uint32Array((rows + 1) * w);
    stats.cells += D.length;
    for (let j = 1; j <= cols; j++) D[j] = D[j - 1] + c.left(j0 + j - 1);
    for (let i = 1; i <= rows; i++) {
      const up = c.up(i0 + i - 1);
      D[i * w] = D[(i - 1) * w] + up;
      for (let j = 1; j <= cols; j++) {
        const viaDiag = D[(i - 1) * w + j - 1] + c.diag(i0 + i - 1, j0 + j - 1);
        const viaUp = D[(i - 1) * w + j] + up;
        const viaLeft = D[i * w + j - 1] + c.left(j0 + j - 1);
        D[i * w + j] = Math.min(viaDiag, viaUp, viaLeft);
      }
    }
    const back: Step[] = [];
    for (let i = rows, j = cols; i > 0 || j > 0; ) {
      const here = D[i * w + j];
      if (i > 0 && j > 0 && here === D[(i - 1) * w + j - 1] + c.diag(i0 + i - 1, j0 + j - 1)) {
        back.push({i: i0 + i - 1, j: j0 + j - 1, cost: c.diag(i0 + i - 1, j0 + j - 1)});
        i--;
        j--;
      } else if (i > 0 && here === D[(i - 1) * w + j] + c.up(i0 + i - 1)) {
        back.push({i: i0 + i - 1, j: -1, cost: c.up(i0 + i - 1)});
        i--;
      } else {
        back.push({i: -1, j: j0 + j - 1, cost: c.left(j0 + j - 1)});
        j--;
      }
    }
    for (let k = back.length - 1; k >= 0; k--) out.push(back[k]);
  };

  const pinned = (i0: number, i1: number, j0: number, j1: number) => {
    const N = cfg.ANCHOR_N;
    stats.anchored++;
    // Start of every run of N items by its text; -2 marks a text that occurs more than once.
    const runs = (from: number, to: number, key: (k: number) => string | null) => {
      const at = new Map<string, number>();
      for (let k = from; k + N <= to; k++) {
        const parts: string[] = [];
        for (let q = 0; q < N; q++) {
          const v = key(k + q);
          if (v === null) break;
          parts.push(v);
        }
        if (parts.length < N) continue;
        const text = parts.join(' ');
        at.set(text, at.has(text) ? -2 : k);
      }
      return at;
    };
    const inR = runs(i0, i1, keys.r);
    const inN = runs(j0, j1, keys.n);
    const shared: [number, number][] = [];
    for (const [text, i] of inR) {
      const j = inN.get(text);
      if (i >= 0 && j !== undefined && j >= 0) shared.push([i, j]);
    }
    shared.sort((a, b) => a[0] - b[0]);
    const chain = longestChain(shared);
    if (!chain.length) {
      stats.unaligned += (i1 - i0) * (j1 - j0);
      for (let i = i0; i < i1; i++) out.push({i, j: -1, cost: c.up(i)});
      for (let j = j0; j < j1; j++) out.push({i: -1, j, cost: c.left(j)});
      return;
    }
    let ci = i0;
    let cj = j0;
    for (const [ai, aj] of chain) {
      if (ai < ci || aj < cj) {
        // Overlaps the pin before it: usable only as its continuation on the same diagonal.
        if (ai - aj !== ci - cj || ai + N <= ci) continue;
        for (let i = ci; i < ai + N; i++) out.push({i, j: i - (ai - aj), cost: 0});
      } else {
        solve(ci, ai, cj, aj);
        for (let q = 0; q < N; q++) out.push({i: ai + q, j: aj + q, cost: 0});
      }
      ci = ai + N;
      cj = aj + N;
    }
    solve(ci, i1, cj, j1);
  };

  const solve = (i0: number, i1: number, j0: number, j1: number) => {
    // Equal ends are paired outright, but only items that could not be skipped or taken alone for
    // free: pairing an optional word greedily can strand the word it stood for.
    const free = (i: number, j: number) => c.diag(i, j) === 0 && c.up(i) > 0 && c.left(j) > 0;
    while (i0 < i1 && j0 < j1 && free(i0, j0)) out.push({i: i0++, j: j0++, cost: 0});
    const tail: Step[] = [];
    while (i1 > i0 && j1 > j0 && free(i1 - 1, j1 - 1)) tail.push({i: --i1, j: --j1, cost: 0});
    if (i0 === i1) for (let j = j0; j < j1; j++) out.push({i: -1, j, cost: c.left(j)});
    else if (j0 === j1) for (let i = i0; i < i1; i++) out.push({i, j: -1, cost: c.up(i)});
    else if ((i1 - i0 + 1) * (j1 - j0 + 1) <= cfg.MAX_CELLS) table(i0, i1, j0, j1);
    else pinned(i0, i1, j0, j1);
    for (let k = tail.length - 1; k >= 0; k--) out.push(tail[k]);
  };

  solve(0, n, 0, m);
  return out;
};

// ---------------------------------------------------------------- the old side

/**
 * What was said before: the narration and the old transcript merged into one sequence (see
 * RefPos). `cuts`: the old cut frames, one per beat start and the end of the video; a word only
 * the old transcript has belongs to the beat whose frames contain its middle.
 */
export const referenceOf = (script: ScriptTok[], heard: Tok[], cuts: number[], fps: number, cfg: DiffConfig = DIFF, stats: AlignStats = {cells: 0, anchored: 0, unaligned: 0}): RefPos[] => {
  const steps = align(
    script.length,
    heard.length,
    {diag: (i, j) => (script[i].norm === heard[j].norm ? 0 : REPLACE), up: () => SKIP, left: () => SKIP, max: REPLACE},
    {r: (i) => script[i].norm, n: (j) => heard[j].norm},
    cfg,
    stats,
  );
  const B = Math.max(1, cuts.length - 1);
  const byTime = (h: Tok) => {
    const mid = Math.round(((h.start + h.end) / 2) * fps);
    let b = 0;
    while (b < B - 1 && mid >= cuts[b + 1]) b++;
    return b;
  };
  const out: RefPos[] = steps.map((st) => {
    if (st.i >= 0 && st.j >= 0) {
      const s = script[st.i];
      const h = heard[st.j];
      return {accept: s.norm === h.norm ? [s.norm] : [s.norm, h.norm], optional: false, beat: s.beat, t0: h.start, t1: h.end, p: h.p, text: s.text, sw: s.sw, kind: 'pair'};
    }
    if (st.i >= 0) {
      const s = script[st.i];
      return {accept: [s.norm], optional: true, beat: s.beat, t0: null, t1: null, p: 1, text: s.text, sw: s.sw, kind: 'script'};
    }
    const h = heard[st.j];
    return {accept: [h.norm], optional: true, beat: byTime(h), t0: h.start, t1: h.end, p: h.p, text: null, sw: null, kind: 'heard'};
  });
  // Beats never go backwards along the sequence: a word only the old transcript has stays between
  // the beats of the narration words around it.
  let next = B - 1;
  const ceiling = new Array<number>(out.length);
  for (let k = out.length - 1; k >= 0; k--) {
    if (out[k].kind !== 'heard') next = out[k].beat;
    ceiling[k] = next;
  }
  let floor = 0;
  for (let k = 0; k < out.length; k++) {
    if (out[k].kind === 'heard') out[k].beat = Math.max(floor, Math.min(out[k].beat, ceiling[k]));
    floor = Math.max(floor, out[k].beat);
  }
  return out;
};

/**
 * Aligns the new transcript to the reference. Pairing a new word with a position that accepts it
 * is free, as are leaving out an optional position and adding a hesitation sound; every other
 * step costs (see REPLACE and SKIP).
 */
export const alignToReference = (reference: RefPos[], tokens: Tok[], cfg: DiffConfig = DIFF, stats: AlignStats = {cells: 0, anchored: 0, unaligned: 0}): Op[] => {
  const filler = tokens.map((t) => FILLERS.has(t.norm));
  const steps = align(
    reference.length,
    tokens.length,
    {diag: (i, j) => (reference[i].accept.includes(tokens[j].norm) ? 0 : REPLACE), up: (i) => (reference[i].optional ? 0 : SKIP), left: (j) => (filler[j] ? 0 : SKIP), max: REPLACE},
    {r: (i) => (reference[i].optional ? null : reference[i].accept[0]), n: (j) => (filler[j] ? null : tokens[j].norm)},
    cfg,
    stats,
  );
  return steps.map((st) => ({i: st.i, j: st.j, match: st.i >= 0 && st.j >= 0 && st.cost === 0, neutral: (st.i < 0 || st.j < 0) && st.cost === 0}));
};

// ---------------------------------------------------------------- which beat a new word belongs to

/**
 * The beat of every new token. A token paired with a reference position has that position's beat.
 * New words with no counterpart take the beat of the paired words around them; a run of them
 * between two beats is split at its longest pause (pauses within BOUNDARY_TIE_S of the longest
 * count as equal, and then the latest wins: an addition continues the thought before it). Beats
 * never go backwards, so each beat owns one stretch of tokens.
 */
const beatsOfTokens = (ops: Op[], reference: RefPos[], tokens: Tok[], cfg: DiffConfig): Int32Array => {
  const beat = new Int32Array(tokens.length).fill(-1);
  for (const op of ops) if (op.i >= 0 && op.j >= 0) beat[op.j] = reference[op.i].beat;
  for (let j = 0; j < tokens.length; ) {
    if (beat[j] >= 0) {
      j++;
      continue;
    }
    let end = j;
    while (end < tokens.length && beat[end] < 0) end++;
    const before = j > 0 ? beat[j - 1] : -1;
    const after = end < tokens.length ? beat[end] : -1;
    if (before < 0 || after < 0 || after <= before) {
      const b = before >= 0 ? before : after >= 0 ? after : 0;
      for (let k = j; k < end; k++) beat[k] = b;
    } else {
      // Pause before each token of the run, then the pause after its last one.
      const gaps: number[] = [];
      for (let k = j; k <= end; k++) gaps.push(tokens[k].start - tokens[k - 1].end);
      const longest = Math.max(...gaps);
      let split = 0;
      gaps.forEach((g, k) => {
        if (g >= longest - cfg.BOUNDARY_TIE_S) split = k;
      });
      for (let k = j; k < end; k++) beat[k] = k - j < split ? before : after;
    }
    j = end;
  }
  for (let j = 1; j < tokens.length; j++) if (beat[j] < beat[j - 1]) beat[j] = beat[j - 1];
  return beat;
};

// ---------------------------------------------------------------- differences and their weight

type Part = {beat: number; olds: number[]; news: number[]; span: [number, number]};
type Verdict = {cls: RevoiceEdit['cls']; weight: number; light: boolean; unsure: boolean};

/** Differences between two matches, cut per beat. Optional positions and hesitation sounds are not
 * part of a difference (they are free), though they do not end one either. */
const partsOf = (ops: Op[], reference: RefPos[], tokens: Tok[], beatOf: Int32Array): Part[] => {
  const parts: Part[] = [];
  const flush = (olds: number[], news: number[], span: [number, number]) => {
    const beats = [...new Set([...olds.map((i) => reference[i].beat), ...news.map((j) => beatOf[j])])].sort((a, b) => a - b);
    for (const beat of beats) parts.push({beat, olds: olds.filter((i) => reference[i].beat === beat), news: news.filter((j) => beatOf[j] === beat), span});
  };
  let olds: number[] = [];
  let news: number[] = [];
  let first = -1;
  let last = -1;
  ops.forEach((op, k) => {
    if (op.match) {
      if (olds.length || news.length) flush(olds, news, [first, last]);
      olds = [];
      news = [];
      first = -1;
      return;
    }
    if (op.neutral) return;
    if (op.i >= 0 && !reference[op.i].optional) olds.push(op.i);
    if (op.j >= 0 && !FILLERS.has(tokens[op.j].norm)) news.push(op.j);
    if (first < 0) first = k;
    last = k;
  });
  if (olds.length || news.length) flush(olds, news, [first, last]);
  return parts;
};

/** Every way to read the old side of a difference: each position by any of the forms it accepts. */
const readings = (olds: number[], reference: RefPos[]): string[][] => olds.reduce<string[][]>((acc, i) => acc.flatMap((head) => reference[i].accept.map((form) => [...head, form])), [[]]);

const diffTranscriptsImpl = (input: {narrations: string[]; oldWhisper: WhisperJson; newWhisper: WhisperJson; oldTimings: VoiceTimings; fps: number}, cfg: DiffConfig): RevoiceDiff => {
  const {narrations, oldTimings, fps} = input;
  const B = narrations.length;
  if (oldTimings.beats.length !== B) throw new Error(`the project has ${B} narrations and timings for ${oldTimings.beats.length} beats`);
  const script = scriptTokens(narrations);
  const heardOld = heardTokens(input.oldWhisper);
  const tokens = heardTokens(input.newWhisper);
  const slots = beatSlots(oldTimings, fps);
  const cuts = slots.length ? [...slots.map((s) => s.from), slots[slots.length - 1].from + slots[slots.length - 1].frames] : [0];
  const refStats: AlignStats = {cells: 0, anchored: 0, unaligned: 0};
  const newStats: AlignStats = {cells: 0, anchored: 0, unaligned: 0};
  const reference = referenceOf(script, heardOld, cuts, fps, cfg, refStats);
  const ops = alignToReference(reference, tokens, cfg, newStats);
  const beatOf = beatsOfTokens(ops, reference, tokens, cfg);

  // Matches that have a time on both sides, by their place in the alignment: the witnesses of
  // whether the audio around a difference is the same recording.
  const timed: number[] = [];
  let firstMatch = -1;
  let lastMatch = -1;
  ops.forEach((op, k) => {
    if (!op.match) return;
    if (firstMatch < 0) firstMatch = k;
    lastMatch = k;
    if (reference[op.i].t0 !== null) timed.push(k);
  });
  /** Index in `timed` of the first match after place `k` of the alignment. */
  const timedAfter = (k: number) => {
    let lo = 0;
    let hi = timed.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (timed[mid] <= k) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  /**
   * True when the words around a difference sit where they sat, so that the audio there is the
   * same recording and the difference is the transcription's. Needs FLANK_MIN agreeing words on
   * each side, or 2·FLANK_MIN on one side where the other has fewer (the recording, or the stretch
   * that was said again, ends there); all of them within FLANK_TOL_S of their common shift; and the
   * stretch between the nearest two as long as it was. Where one side has no word at all, the
   * differing words themselves must start (or end) where the old ones did.
   */
  const sameAudio = (part: Part): boolean => {
    const right = timedAfter(part.span[1]);
    const left = timedAfter(part.span[0] - 1) - 1;
    const L = timed.slice(Math.max(0, left - cfg.FLANK_K + 1), left + 1);
    const R = timed.slice(right, right + cfg.FLANK_K);
    const enough = (side: number[], other: number[]) => side.length >= cfg.FLANK_MIN || other.length >= 2 * cfg.FLANK_MIN;
    if (!enough(L, R) || !enough(R, L)) return false;
    const shiftOf = (k: number) => tokens[ops[k].j].start - (reference[ops[k].i].t0 as number);
    const shifts = [...L, ...R].map(shiftOf);
    const common = median(shifts);
    if (shifts.some((d) => Math.abs(d - common) > cfg.FLANK_TOL_S)) return false;
    const oldFirst = part.olds.length ? reference[part.olds[0]] : null;
    const oldLast = part.olds.length ? reference[part.olds[part.olds.length - 1]] : null;
    if (L.length && R.length) {
      const l = ops[L[L.length - 1]];
      const r = ops[R[0]];
      const now = tokens[r.j].start - tokens[l.j].end;
      const then = (reference[r.i].t0 as number) - (reference[l.i].t1 as number);
      return Math.abs(now - then) <= cfg.FLANK_TOL_S;
    }
    if (!part.news.length || !oldFirst || !oldLast) return false;
    if (!L.length) return oldFirst.t0 !== null && Math.abs(tokens[part.news[0]].start - common - oldFirst.t0) <= cfg.FLANK_TOL_S;
    return oldLast.t1 !== null && Math.abs(tokens[part.news[part.news.length - 1]].end - common - oldLast.t1) <= cfg.FLANK_TOL_S;
  };

  /** True when a small difference was clearly said: the transcription is sure of every word in it
   * on both sides and, where one word stands for one, they do not sound alike. */
  const clearlySaid = (part: Part): boolean => {
    if (part.olds.some((i) => reference[i].p < cfg.SURE_P) || part.news.some((j) => tokens[j].p < cfg.SURE_P)) return false;
    if (part.olds.length !== part.news.length) return true;
    return part.olds.some((i, k) => !reference[i].accept.some((form) => soundAlike(form, tokens[part.news[k]].norm, cfg.ALIKE)));
  };

  const classify = (part: Part): Verdict => {
    const O = part.olds;
    const Nw = part.news;
    const news = Nw.map((j) => tokens[j].norm);
    const size = Math.max(O.length, Nw.length);
    const free = (cls: RevoiceEdit['cls']): Verdict => ({cls, weight: 0, light: false, unsure: false});
    // Longer runs are not read in all their forms (their count doubles with every word).
    if (O.length && Nw.length && O.length <= cfg.NUMBER_MAX && Nw.length <= cfg.NUMBER_MAX) {
      const olds = readings(O, reference);
      // One word written as two, or two as one.
      if (O.length <= cfg.JOIN_MAX && Nw.length <= cfg.JOIN_MAX && olds.some((forms) => forms.join('') === news.join(''))) return free('join');
      // The same number written another way.
      const value = numberReadings(news);
      if (value.length && olds.some((forms) => numberReadings(forms).some((v) => value.includes(v)))) return free('numeral');
    }
    if (!O.length) {
      // A word said twice, or a phrase started twice.
      const contiguous = Nw.every((j, k) => k === 0 || j === Nw[k - 1] + 1);
      const same = (j: number, k: number) => k >= 0 && k < tokens.length && tokens[k].norm === tokens[j].norm;
      const phrase = contiguous && (Nw.every((j) => same(j, j + Nw.length)) || Nw.every((j) => same(j, j - Nw.length)));
      if (phrase || Nw.every((j) => same(j, j - 1) || same(j, j + 1))) return free('stutter');
      // Words the transcription hears in the noise before the first or after the last shared word.
      const outside = firstMatch < 0 || part.span[1] < firstMatch || part.span[0] > lastMatch;
      if (outside && Nw.reduce((s, j) => s + tokens[j].p, 0) / Nw.length < cfg.EDGE_P) return free('edge');
    }
    let verdict: Verdict;
    if (O.every((i) => FUNCTION.has(reference[i].accept[0])) && news.every((t) => FUNCTION.has(t))) verdict = {cls: 'function', weight: cfg.W_FUNCTION * size, light: true, unsure: false};
    else if (O.length === Nw.length && O.every((i, k) => reference[i].accept.some((form) => homophones(form, news[k]) || inflections(form, news[k]))))
      verdict = {cls: 'variant', weight: cfg.W_VARIANT * size, light: true, unsure: false};
    else verdict = {cls: 'hard', weight: size, light: false, unsure: O.some((i) => reference[i].p < cfg.EDGE_P) || Nw.some((j) => tokens[j].p < cfg.EDGE_P)};
    if (size <= cfg.VETO_MAX && sameAudio(part) && !clearlySaid(part)) return free('vetoed');
    return verdict;
  };

  const parts = partsOf(ops, reference, tokens, beatOf);
  const drop = tokens.map((t) => FILLERS.has(t.norm));
  const stay = reference.map(() => false);
  const beats: DiffBeat[] = narrations.map((_, beat) => ({beat, nRef: 0, hard: 0, light: 0, changed: false, pairs: 0, rigid: false, delta: null, range: [0, 0], edits: []}));
  for (const pos of reference) if (!pos.optional && beats[pos.beat]) beats[pos.beat].nRef++;
  const counts: Record<RevoiceEdit['cls'], number> = {hard: 0, function: 0, variant: 0, join: 0, numeral: 0, stutter: 0, edge: 0, vetoed: 0};
  let inserted: {beat: number; passage: string} | null = null;
  const rawWords = (js: number[], limit = Infinity) => {
    const words: string[] = [];
    let wi = -1;
    for (const j of js) {
      if (tokens[j].wi === wi) continue;
      wi = tokens[j].wi;
      words.push(tokens[j].raw);
      if (words.length >= limit) break;
    }
    return words.join(' ');
  };
  for (const part of parts) {
    const b = beats[part.beat];
    if (!b) continue;
    const v = classify(part);
    counts[v.cls]++;
    if (v.cls === 'stutter' || v.cls === 'edge' || v.cls === 'vetoed') for (const j of part.news) drop[j] = true;
    if (v.cls === 'vetoed') for (const i of part.olds) stay[i] = true;
    if (v.light) b.light += v.weight;
    else b.hard += v.weight;
    b.edits.push({
      cls: v.cls,
      old: part.olds.map((i) => reference[i].text || reference[i].accept[0]).join(' '),
      new: rawWords(part.news),
      weight: v.weight,
      unsure: v.unsure,
    });
    if (!inserted && v.cls === 'hard' && !part.olds.length && part.news.length >= cfg.INSERT_TOKENS) inserted = {beat: part.beat, passage: rawWords(part.news, cfg.PASSAGE_WORDS)};
  }

  const deltas = beatDeltas({ops, reference, tokens, beats});
  let lo = 0;
  for (const b of beats) {
    let hi = lo;
    while (hi < tokens.length && beatOf[hi] <= b.beat) hi++;
    b.range = [lo, hi];
    lo = hi;
    b.changed = b.hard >= cfg.HARD_MIN || b.light >= Math.max(cfg.LIGHT_MIN, cfg.LIGHT_REL * b.nRef);
    const shift = measureShift(deltas[b.beat], b.nRef, fps, cfg);
    b.pairs = shift.pairs;
    b.delta = shift.delta;
    b.rigid = shift.rigid;
  }

  // A beat with nothing left to say: every word in its stretch is a hesitation, a repeat or made
  // up, and none of its own words stands over unchanged audio.
  const says = new Set<number>();
  for (const b of beats) for (let j = b.range[0]; j < b.range[1]; j++) if (!drop[j]) says.add(b.beat);
  reference.forEach((pos, i) => {
    if (stay[i]) says.add(pos.beat);
  });
  const removed = beats.filter((b) => !says.has(b.beat)).map((b) => b.beat);
  for (const beat of removed) beats[beat].changed = true;
  if (!inserted) {
    // A beat that grew far beyond its old length holds a new passage even when no single run is long.
    const grown = beats.find((b) => b.changed && !removed.includes(b.beat) && b.range[1] - b.range[0] > cfg.GROWN_FACTOR * b.nRef + cfg.INSERT_TOKENS);
    if (grown) {
      const paired = new Set(ops.filter((op) => op.i >= 0 && op.j >= 0).map((op) => op.j));
      const added = Array.from({length: grown.range[1] - grown.range[0]}, (_, k) => grown.range[0] + k).filter((j) => !paired.has(j) && !drop[j]);
      inserted = {beat: grown.beat, passage: rawWords(added, cfg.PASSAGE_WORDS)};
    }
  }
  const structure: RevoiceDiff['structure'] = removed.length ? {kind: 'empty', beat: removed[0]} : inserted ? {kind: 'inserted', beat: inserted.beat, passage: inserted.passage} : null;

  const base = {beats, ops, reference, tokens, drop, stay};
  const narration = beats.map((b) => (!b.changed ? null : removed.includes(b.beat) ? '' : narrationFor(base, b.beat)));
  return {
    ...base,
    narration,
    removed,
    structure,
    stats: {
      scriptTokens: script.length,
      oldTokens: heardOld.length,
      newTokens: tokens.length,
      refPositions: reference.length,
      cells: refStats.cells + newStats.cells,
      anchored: refStats.anchored + newStats.anchored,
      unaligned: refStats.unaligned + newStats.unaligned,
      parts: parts.length,
      ...counts,
      changed: beats.filter((b) => b.changed).length,
      removed: removed.length,
    },
  };
};

/**
 * Compares a new recording with the one the project was built on.
 *
 * `narrations`: the narration of every beat as the project has it. `oldWhisper`, `oldTimings`: the
 * transcript and timings of the voiceover that is being replaced. `newWhisper`: the transcript of
 * the new one. `fps`: the project's frame rate (old cuts are frames; "one frame" is a time).
 */
export const diffTranscripts = (input: {narrations: string[]; oldWhisper: WhisperJson; newWhisper: WhisperJson; oldTimings: VoiceTimings; fps: number}, cfg: DiffConfig = DIFF): RevoiceDiff =>
  diffTranscriptsImpl(input, cfg);

/**
 * What to ask before scenes are rebuilt, or null when no beat changed. First match wins:
 * a beat with no words left ('structure'); a new passage ('inserted'); more than MANY_SHARE of the
 * beats changed ('many'); otherwise 'confirm'. `scene` is 1-based. Removed beats do not count
 * among the changed ones here: nothing can be rebuilt for a beat that is gone.
 */
export const questionOf = (diff: RevoiceDiff, cfg: DiffConfig = DIFF): null | {kind: 'confirm' | 'many' | 'inserted' | 'structure'; scene?: number; passage?: string; reason?: 'empty'} => {
  if (diff.structure?.kind === 'empty') return {kind: 'structure', reason: 'empty', scene: diff.structure.beat + 1};
  if (diff.structure?.kind === 'inserted') return {kind: 'inserted', scene: diff.structure.beat + 1, passage: diff.structure.passage};
  const changed = diff.beats.filter((b) => b.changed).length;
  if (!changed) return null;
  return changed > cfg.MANY_SHARE * diff.beats.length ? {kind: 'many'} : {kind: 'confirm'};
};
