// Lip sync from word timings, with no audio analysis: each word is spelled out into mouth shapes
// by a small letter table, the shapes are spread over the word's time one per exposure, and the
// mouth rests in gaps. Deterministic and pure, so a mouth on a frame depends only on the words.

import {log} from './engine/log';
import type {Viseme} from './engine/types';

/** Mouth shapes move this far ahead of the sound, seconds: lips form before the sound is heard. */
export const LEAD = 0.04;
/** A pause between two words at least this long closes the mouth to rest, seconds. */
export const REST_GAP = 0.18;

export interface MouthCue {
  /** Local time the shape starts, seconds. */
  t: number;
  shape: Viseme;
}

export interface TimedWord {
  /** The word as the timings spell it (lower case letters and digits). */
  word: string;
  /** Start and end, local seconds. */
  a: number;
  b: number;
}

const VOWELS = 'aeiouy';
const isLetter = (c: string) => c >= 'a' && c <= 'z';
const isConsonant = (c: string) => isLetter(c) && !VOWELS.includes(c);

/** Letter groups and their shapes; `null` means the group makes no visible shape. Longest groups are tried first. */
const GROUPS: Record<string, Viseme | null>[] = [
  {igh: 'D', tch: 'B'},
  {
    gh: null,
    ch: 'B',
    sh: 'B',
    th: 'B',
    ck: 'B',
    ng: 'B',
    ph: 'G',
    qu: 'F',
    wh: 'F',
    oo: 'F',
    ou: 'F',
    ow: 'F',
    ew: 'F',
    ue: 'F',
    oa: 'E',
    oi: 'E',
    oy: 'E',
    aw: 'E',
    au: 'E',
    or: 'E',
    er: 'E',
    ir: 'E',
    ur: 'E',
    ar: 'D',
    ah: 'D',
    ee: 'B',
    ea: 'B',
    ie: 'B',
    ai: 'C',
    ay: 'C',
    ei: 'C',
    ey: 'C',
  },
];
const SINGLE: Record<string, Viseme | null> = {
  h: null,
  a: 'C',
  e: 'C',
  u: 'C',
  i: 'B',
  y: 'B',
  o: 'E',
  r: 'E',
  w: 'F',
  m: 'A',
  b: 'A',
  p: 'A',
  f: 'G',
  v: 'G',
  l: 'H',
};

/** Mouth shapes of one word, equal neighbours collapsed; never empty. */
export function g2v(input: string): Viseme[] {
  const word = input.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!/[a-z]/.test(word)) {
    const out: Viseme[] = [];
    for (let i = 0; i < Math.max(1, Math.ceil(word.length / 2)); i++) out.push('C', 'B');
    return out;
  }
  const raw: Viseme[] = [];
  let i = 0;
  scan: while (i < word.length) {
    const last = i === word.length - 1;
    // A silent final e: "make", "people", but not "the" or "be".
    if (last && word[i] === 'e' && word.length >= 3 && isConsonant(word[i - 1]) && [...word.slice(0, i - 1)].some((c) => VOWELS.includes(c))) {
      i++;
      continue;
    }
    for (const table of GROUPS) {
      const len = Object.keys(table)[0].length;
      const s = word.slice(i, i + len);
      if (s.length === len && s in table) {
        const v = table[s];
        if (v) raw.push(v);
        i += len;
        continue scan;
      }
    }
    const c = word[i];
    const v = c in SINGLE ? SINGLE[c] : 'B';
    if (v) raw.push(v);
    i++;
  }
  const out = raw.filter((v, k) => k === 0 || v !== raw[k - 1]);
  return out.length ? out : ['B'];
}

/** Openness rank used when a word has time for only one shape: the most open shape wins. */
const OPEN_RANK: Viseme[] = ['D', 'C', 'E', 'F', 'B', 'H', 'G', 'A'];

function reduce(shapes: Viseme[], m: number): Viseme[] {
  const n = shapes.length;
  if (m >= n) return shapes;
  if (m === 1) {
    let best = shapes[0];
    for (const s of shapes) if (OPEN_RANK.indexOf(s) < OPEN_RANK.indexOf(best)) best = s;
    return [best];
  }
  const out: Viseme[] = [];
  for (let k = 0; k < m; k++) out.push(shapes[Math.round((k * (n - 1)) / (m - 1))]);
  return out;
}

/**
 * Clamp to t ≥ 0, sort by time (stable, so on equal times the later cue wins), keep only the last
 * cue of each time and drop a cue that repeats its predecessor's shape.
 */
function normalise(cues: MouthCue[]): MouthCue[] {
  const sorted = cues.map((c, i) => ({t: Math.max(0, c.t), shape: c.shape, i})).sort((x, y) => x.t - y.t || x.i - y.i);
  const out: MouthCue[] = [];
  for (let k = 0; k < sorted.length; k++) {
    const c = sorted[k];
    if (k + 1 < sorted.length && sorted[k + 1].t === c.t) continue;
    if (out.length && out[out.length - 1].shape === c.shape) continue;
    out.push({t: c.t, shape: c.shape});
  }
  return out;
}

/**
 * Mouth cues for the words of one spoken span: each word's shapes spread over its time at one
 * shape per exposure (`rate` per second), shifted earlier by LEAD, with a rest after the last word
 * and after any pause of at least REST_GAP.
 */
export function cuesFor(words: TimedWord[], rate: number): MouthCue[] {
  const cues: MouthCue[] = [];
  words.forEach((w, i) => {
    const shapes = g2v(w.word);
    const n = shapes.length;
    const len = Math.max(0, w.b - w.a);
    if (len === 0) log('warn', 'lipsync', 'word has no duration', {word: w.word, a: w.a, b: w.b});
    const m = Math.max(1, Math.min(n, Math.round(len * rate)));
    reduce(shapes, m).forEach((shape, k) => cues.push({t: w.a + (k * len) / m - LEAD, shape}));
    const next = words[i + 1];
    if (!next || next.a - w.b >= REST_GAP) cues.push({t: Math.max(w.a, w.b), shape: 'X'});
  });
  return normalise(cues);
}

/**
 * Merge a later span's cues into an actor's cues: the later cues replace every earlier cue inside
 * their own time range [first cue, last cue].
 */
export function mergeCues(base: MouthCue[], add: MouthCue[]): MouthCue[] {
  if (!add.length) return base.slice();
  const lo = add[0].t;
  const hi = add[add.length - 1].t;
  return normalise([...base.filter((c) => c.t < lo || c.t > hi), ...add]);
}

/** Shape of the last cue at or before `t`; the rest shape before the first cue. Binary search. */
export function mouthAt(cues: MouthCue[], t: number): Viseme {
  let lo = 0;
  let hi = cues.length - 1;
  let k = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].t <= t) {
      k = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return k < 0 ? 'X' : cues[k].shape;
}
