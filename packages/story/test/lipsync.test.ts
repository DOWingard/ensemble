// Lip sync from word timings: letters to mouth shapes, shapes to timed cues, merging and lookup.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {LEAD, REST_GAP, cuesFor, g2v, mergeCues, mouthAt, type MouthCue} from '../src/lipsync';
import type {Viseme} from '../src/engine/types';
import {quiet} from './helpers';

const VALID = new Set<Viseme>(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'X']);
const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('g2v spells the reference words', () => {
  assert.deepEqual(g2v('tomorrow'), ['B', 'E', 'A', 'E', 'F']);
  assert.deepEqual(g2v('people'), ['A', 'C', 'E', 'A', 'H']);
  assert.deepEqual(g2v('pay'), ['A', 'C']);
  assert.deepEqual(g2v('2025'), ['C', 'B', 'C', 'B']);
});

test('g2v on short, silent-letter and letterless words', () => {
  assert.deepEqual(g2v('the'), ['B', 'C']);
  assert.deepEqual(g2v('a'), ['C']);
  assert.deepEqual(g2v('rhythm'), ['E', 'B', 'A']);
  assert.deepEqual(g2v('through'), ['B', 'E', 'F']);
  assert.deepEqual(g2v('laugh'), ['H', 'E']);
  assert.deepEqual(g2v('make'), ['A', 'C', 'B']);
  assert.deepEqual(g2v('h'), ['B']);
  assert.deepEqual(g2v(''), ['C', 'B']);
  assert.deepEqual(g2v('7'), ['C', 'B']);
  // Case and punctuation are ignored.
  assert.deepEqual(g2v("Pay,"), g2v('pay'));
});

test('g2v collapses equal neighbours', () => {
  for (const w of ['mommy', 'bubble', 'committee', 'llama', 'sssh', 'aaa']) {
    const v = g2v(w);
    for (let i = 1; i < v.length; i++) assert.notEqual(v[i], v[i - 1], `${w}: ${v.join(' ')}`);
  }
  assert.deepEqual(g2v('mmm'), ['A']);
});

test('cuesFor fits between one shape and every shape of a word, shifted by LEAD', () => {
  // 'tomorrow' has 5 shapes. At rate 12, 0.25 s gives 3 exposures, 2 s gives all 5, 0.01 s gives 1.
  const fit = (len: number) => cuesFor([{word: 'tomorrow', a: 1, b: 1 + len}], 12).filter((c) => c.shape !== 'X');
  assert.equal(fit(0.25).length, 3);
  assert.equal(fit(2).length, 5);
  const one = fit(0.01);
  assert.equal(one.length, 1);
  // The most open shape wins when only one fits: D > C > E > F > B > H > G > A.
  assert.equal(one[0].shape, 'E');
  assert.equal(cuesFor([{word: 'start', a: 1, b: 1.01}], 12)[0].shape, 'D');
  const cues = cuesFor([{word: 'tomorrow', a: 1, b: 3}], 12);
  cues.filter((c) => c.shape !== 'X').forEach((c, k) => close(c.t, 1 + (k * 2) / 5 - LEAD));
});

test('a rest follows the last word and gaps of at least REST_GAP, not shorter ones', () => {
  const words = [
    {word: 'pay', a: 0.5, b: 0.8},
    {word: 'me', a: 0.85, b: 1.1},
    {word: 'now', a: 1.1 + REST_GAP + 0.01, b: 1.6},
  ];
  const cues = cuesFor(words, 12);
  const rests = cues.filter((c) => c.shape === 'X').map((c) => c.t);
  assert.deepEqual(rests, [1.1, 1.6]);
  assert.equal(cues.find((c) => Math.abs(c.t - 0.8) < 1e-9 && c.shape === 'X'), undefined);
});

test('a zero-length word gives one shape and a warning', () => {
  const cues = quiet(() => cuesFor([{word: 'tomorrow', a: 2, b: 2}], 12));
  assert.deepEqual(
    cues.map((c) => c.shape),
    ['E', 'X'],
  );
});

test('cues never start before zero', () => {
  const cues = cuesFor([{word: 'pay', a: 0, b: 0.3}], 12);
  assert.equal(cues[0].t, 0);
  for (const c of cues) assert.ok(c.t >= 0);
});

test('mergeCues replaces earlier cues inside the later span only', () => {
  const base = cuesFor([{word: 'tomorrow', a: 0, b: 3}], 12);
  const add = cuesFor([{word: 'pay', a: 1, b: 1.5}], 12);
  const merged = mergeCues(base, add);
  const lo = add[0].t;
  const hi = add[add.length - 1].t;
  for (const c of merged.filter((c) => c.t >= lo && c.t <= hi)) assert.ok(add.some((a) => a.t === c.t && a.shape === c.shape));
  for (const c of base.filter((c) => c.t < lo || c.t > hi)) {
    // Kept, unless it now repeats the shape before it.
    const i = merged.findIndex((m) => m.t === c.t);
    if (i < 0) assert.equal(mouthAt(merged, c.t), c.shape);
  }
  for (let i = 1; i < merged.length; i++) {
    assert.ok(merged[i].t > merged[i - 1].t);
    assert.notEqual(merged[i].shape, merged[i - 1].shape);
  }
});

test('mouthAt is the rest shape before the first cue and agrees with a linear scan', () => {
  const words = 'the seller promises to pay you back tomorrow and the other one does not believe it'.split(' ').map((word, i) => ({word, a: 0.3 + i * 0.31, b: 0.3 + i * 0.31 + 0.26}));
  const cues = cuesFor(words, 12);
  assert.equal(mouthAt(cues, -1), 'X');
  assert.equal(mouthAt([], 2), 'X');
  const scan = (t: number) => {
    let s: Viseme = 'X';
    for (const c of cues) if (c.t <= t) s = c.shape;
    return s;
  };
  for (let i = 0; i < 200; i++) {
    const t = i * 0.027 - 0.1;
    assert.equal(mouthAt(cues, t), scan(t), `t=${t}`);
  }
});

test('a long word list gives only valid shapes, deterministically', () => {
  const letters = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const words = Array.from({length: 500}, (_, i) => {
    let w = '';
    for (let k = 0; k < 1 + (i % 9); k++) w += letters[(i * 7 + k * 13) % letters.length];
    return {word: w, a: i * 0.3, b: i * 0.3 + 0.2 + (i % 3) * 0.03};
  });
  const a = cuesFor(words, 12);
  const b = cuesFor(words, 12);
  assert.deepEqual(a, b);
  for (const c of a) assert.ok(VALID.has(c.shape));
  for (const w of words) for (const v of g2v(w.word)) assert.ok(VALID.has(v));
  const sorted: MouthCue[] = [...a].sort((x, y) => x.t - y.t);
  assert.deepEqual(a, sorted);
});
