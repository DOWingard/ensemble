import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LoudnessMeter, measureLoudness, kWeighting, truePeak, signalStats, matchGains, ABSOLUTE_GATE, RELATIVE_GATE } from '../src/loudness.js';
import { setLogger } from '../src/log.js';
import { tone, noise, concat } from './helpers/signals.js';

const F = 997;
const dbToLin = (d) => Math.pow(10, d / 20);
const near = (actual, expected, tol, what = '') => assert.ok(actual !== null && Math.abs(actual - expected) <= tol, `${what} ${actual} not within ${tol} of ${expected}`);

/** A continuous 997 Hz sine whose level (dBFS peak, or null for silence) changes per segment. */
function segments(sr, parts) {
  const n = parts.reduce((s, [sec]) => s + Math.round(sec * sr), 0);
  const out = new Float32Array(n);
  let i = 0;
  for (const [sec, db] of parts) {
    const len = Math.round(sec * sr);
    const amp = db === null ? 0 : dbToLin(db);
    for (let k = 0; k < len; k++, i++) out[i] = amp * Math.sin((2 * Math.PI * F * i) / sr);
  }
  return out;
}

const stereo = (x) => [x, x];

// Quiet the one-shot measurement's debug lines.
setLogger(() => {});

test('#1 K-weighting at 48 kHz reproduces the BS.1770 table', () => {
  const { shelf, highpass } = kWeighting(48000);
  const tol = 1e-9;
  near(shelf.b0, 1.53512485958697, tol);
  near(shelf.b1, -2.69169618940638, tol);
  near(shelf.b2, 1.19839281085285, tol);
  near(shelf.a1, -1.69065929318241, tol);
  near(shelf.a2, 0.73248077421585, tol);
  near(highpass.a1, -1.99004745483398, tol);
  near(highpass.a2, 0.99007225036621, tol);
  assert.deepEqual([highpass.b0, highpass.b1, highpass.b2], [1, -2, 1]);
});

test('#2 K-weighting at 44.1 kHz', () => {
  const { shelf, highpass } = kWeighting(44100);
  const tol = 1e-9;
  near(shelf.b0, 1.5308412300503478, tol);
  near(shelf.b1, -2.6509799951547297, tol);
  near(shelf.b2, 1.169079079921587, tol);
  near(shelf.a1, -1.6636551132560204, tol);
  near(shelf.a2, 0.7125954280732254, tol);
  near(highpass.a1, -1.989169673629796, tol);
  near(highpass.a2, 0.9891990357870393, tol);
});

test('gates are the BS.1770 values', () => {
  assert.equal(ABSOLUTE_GATE, -70);
  assert.equal(RELATIVE_GATE, -10);
});

test('#3 20 s at -23 dBFS reads -23 LUFS', () => {
  const r = measureLoudness(stereo(segments(48000, [[20, -23]])), 48000);
  near(r.integrated, -23, 0.1, 'integrated');
  near(r.momentaryMax, -23, 0.1, 'momentaryMax');
  near(r.shortTermMax, -23, 0.1, 'shortTermMax');
  assert.equal(r.blocks, 197);
  assert.equal(r.gatedBlocks, 197);
  assert.equal(r.basis, 'integrated');
  assert.equal(r.level, r.integrated);
  assert.equal(r.duration, 20);
  near(r.samplePeak, -23, 0.01, 'samplePeak');
  assert.equal(r.nonFinite, 0);
  assert.equal('truePeak' in r, false);
});

test('#4 the same reading at every rate', () => {
  for (const sr of [44100, 96000, 32000, 22050, 8000, 192000]) {
    const r = measureLoudness(stereo(segments(sr, [[20, -23]])), sr);
    near(r.integrated, -23, 0.1, `${sr} Hz`);
  }
});

test('#5 20 s at -33 dBFS', () => {
  near(measureLoudness(stereo(segments(48000, [[20, -33]])), 48000).integrated, -33, 0.1);
});

test('#6 one channel at 0 dBFS reads -3.01', () => {
  near(measureLoudness([segments(48000, [[20, 0]])], 48000).integrated, -3.01, 0.05);
});

test('#7 one channel with dualMono reads as both speakers', () => {
  near(measureLoudness([segments(48000, [[20, -23]])], 48000, { dualMono: true }).integrated, -23, 0.05);
});

test('#8 the relative gate removes the quiet parts', () => {
  const r = measureLoudness(stereo(segments(48000, [[10, -36], [60, -23], [10, -36]])), 48000);
  near(r.integrated, -23, 0.1);
  assert.equal(r.blocks, 797);
  assert.equal(r.gatedBlocks, 603);
});

test('#9 the absolute gate removes what is below -70', () => {
  const r = measureLoudness(stereo(segments(48000, [[10, -72], [10, -36], [60, -23], [10, -36], [10, -72]])), 48000);
  near(r.integrated, -23, 0.1);
  assert.equal(r.blocks, 997);
  assert.equal(r.gatedBlocks, 603);
});

test('#10 energies are averaged, not levels', () => {
  near(measureLoudness(stereo(segments(48000, [[20, -26], [20.1, -20], [20, -26]])), 48000).integrated, -23, 0.1);
});

test('#11 a 5 s burst inside silence', () => {
  const r = measureLoudness(stereo(segments(48000, [[20, null], [5, -20], [35, null]])), 48000);
  near(r.integrated, -20.25, 0.05);
  assert.equal(r.gatedBlocks, 53);
  near(r.momentaryMax, -20, 0.05);
});

test('#12 a 0.5 s burst inside silence', () => {
  const r = measureLoudness(stereo(segments(48000, [[3, null], [0.5, -20], [3, null]])), 48000);
  near(r.integrated, -22.04, 0.05);
  assert.equal(r.gatedBlocks, 8);
});

test('#13 under 400 ms there is no integrated value, only the momentary maximum', () => {
  const r = measureLoudness(stereo(segments(48000, [[0.2, -20]])), 48000);
  assert.equal(r.integrated, null);
  assert.equal(r.blocks, 0);
  assert.equal(r.basis, 'momentary-max');
  near(r.momentaryMax, -23.01, 0.05);
  assert.equal(r.level, r.momentaryMax);
});

test('#14 the first gating block needs 400 ms', () => {
  const a = measureLoudness(stereo(segments(48000, [[0.39, -20]])), 48000);
  assert.equal(a.integrated, null);
  assert.equal(a.blocks, 0);
  const b = measureLoudness(stereo(segments(48000, [[0.4, -20]])), 48000);
  near(b.integrated, -20, 0.05);
  assert.equal(b.blocks, 1);
});

test('#15 silence and no samples read null everywhere and survive JSON', () => {
  for (const x of [new Float32Array(5 * 48000), new Float32Array(0)]) {
    const r = measureLoudness(stereo(x), 48000);
    for (const k of ['integrated', 'momentaryMax', 'shortTermMax', 'level', 'samplePeak']) assert.equal(r[k], null, k);
    assert.equal(r.basis, 'none');
    assert.deepEqual(JSON.parse(JSON.stringify(r)), r);
  }
});

test('#16 chunking never changes the result', () => {
  const x = segments(48000, [[10, -36], [60, -23], [10, -36]]);
  const one = measureLoudness(stereo(x), 48000);
  for (const chunk of [1, 127, 4800, 100000]) {
    const m = new LoudnessMeter(48000, 2);
    for (let s = 0; s < x.length; s += chunk) {
      const n = Math.min(chunk, x.length - s);
      m.push(x.subarray(s, s + n), x.subarray(s, s + n));
    }
    assert.deepEqual(m.finish(), one, `chunk ${chunk}`);
  }
  // `frames` limits what is read from longer buffers.
  const m = new LoudnessMeter(48000, 2);
  const buf = new Float32Array(10000);
  for (let s = 0; s < x.length; s += 4800) {
    const n = Math.min(4800, x.length - s);
    buf.set(x.subarray(s, s + n));
    m.push(buf, buf, n);
  }
  assert.deepEqual(m.finish(), one, 'frames');
});

test('#17 a snapshot mid-stream changes nothing', () => {
  const x = segments(48000, [[3, -30], [4, -18]]);
  const one = measureLoudness(stereo(x), 48000, { truePeak: true });
  const m = new LoudnessMeter(48000, 2, { truePeak: true });
  const cut = 140001; // inside the quiet part, not on a sub-block boundary
  m.push(x.subarray(0, cut), x.subarray(0, cut));
  const mid = m.result();
  near(mid.integrated, -30, 0.1, 'snapshot');
  assert.equal(mid.duration, cut / 48000);
  m.push(x.subarray(cut), x.subarray(cut));
  assert.deepEqual(m.finish(), one);
  assert.deepEqual(m.result(), one, 'result after finish is the final result');
});

test('#18 invalid input is refused', () => {
  assert.throws(() => new LoudnessMeter(4000, 2), RangeError);
  assert.throws(() => new LoudnessMeter(800000, 2), RangeError);
  assert.throws(() => new LoudnessMeter(NaN, 1), RangeError);
  assert.throws(() => new LoudnessMeter(48000, 3), RangeError);
  assert.throws(() => measureLoudness([new Float32Array(10), new Float32Array(10), new Float32Array(10)], 48000), RangeError);
  assert.throws(() => measureLoudness([new Float32Array(10), new Float32Array(11)], 48000), RangeError);
  assert.throws(() => measureLoudness([[0, 1]], 48000), TypeError);
  assert.throws(() => kWeighting(4000), RangeError);
  const m = new LoudnessMeter(48000, 2);
  assert.throws(() => m.push(new Float32Array(10), new Float32Array(9)), RangeError);
  assert.throws(() => m.push(new Float32Array(10)), TypeError, 'missing right channel');
  assert.throws(() => m.push(new Float32Array(10), new Float32Array(10), 11), RangeError);
  assert.throws(() => m.push(new Float32Array(10), new Float32Array(10), 1.5), RangeError);
  assert.throws(() => new LoudnessMeter(48000, 1).push(new Float32Array(4), new Float32Array(4)), TypeError);
  m.finish();
  assert.throws(() => m.push(new Float32Array(10), new Float32Array(10)), TypeError);
  assert.throws(() => m.gap(), TypeError);
  m.reset();
  assert.doesNotThrow(() => m.push(new Float32Array(10), new Float32Array(10)));
});

test('#19 a NaN sample is counted and taken as zero', () => {
  const x = segments(48000, [[20, -23]]);
  const ref = measureLoudness(stereo(x), 48000).integrated;
  const l = Float32Array.from(x);
  l[123456] = NaN;
  const r = measureLoudness([l, x], 48000);
  assert.equal(r.nonFinite, 1);
  near(r.integrated, ref, 0.01);
});

test('#20 true peak between samples: fs/4 at 45 degrees', () => {
  for (const sr of [48000, 44100]) {
    const x = tone(sr, sr, { freq: sr / 4, amp: 1, phase: Math.PI / 4, fade: 0.02 });
    const r = measureLoudness(stereo(x), sr, { truePeak: true });
    near(r.samplePeak, -3.01, 0.05, `${sr} sample peak`);
    near(r.truePeak, 0, 0.05, `${sr} true peak`);
    near(truePeak([x], sr), 0, 0.05, `${sr} one-shot`);
  }
});

test('#21 true peak of a 997 Hz tone at -6 dBFS', () => {
  near(truePeak(stereo(tone(48000, 48000, { freq: F, amp: dbToLin(-6), fade: 0.02 })), 48000), -6, 0.01);
});

test('#22 true peak error on tones up to fs/4 stays within [-0.2, +0.05] dB and never below the sample peak', () => {
  const sr = 48000;
  for (const ratio of [0.02, 0.05, 0.1, 0.13, 0.17, 0.2, 0.23, 0.25]) {
    for (let k = 0; k < 5; k++) {
      const amp = 0.5;
      const x = tone(sr / 10, sr, { freq: ratio * sr, amp, phase: (k * Math.PI) / 10 + 0.1, fade: 0.02 });
      const tp = truePeak([x], sr);
      const sp = signalStats([x]).samplePeak;
      const err = tp - 20 * Math.log10(amp);
      assert.ok(err >= -0.2 && err <= 0.05, `${ratio} fs phase ${k}: error ${err}`);
      assert.ok(tp >= sp - 1e-12, 'not below the sample peak');
    }
  }
});

test('#23 matchGains brings every level down to the quietest', () => {
  assert.deepEqual(matchGains([-20, -26, null, -23]), [-6, 0, null, -3]);
  assert.deepEqual(matchGains([null]), [null]);
  assert.deepEqual(matchGains([]), []);
  assert.deepEqual(matchGains([-18]), [0]);
});

test('#24 signal statistics: DC, clipping, sample peak', () => {
  const x = new Float32Array(48000).fill(0.25);
  x[1000] = 1;
  const s = signalStats([x]);
  near(s.dcOffset, 0.25, 1e-3);
  assert.equal(s.clipped, 1);
  assert.equal(s.samplePeak, 0);
  assert.deepEqual(signalStats([new Float32Array(10)]), { samplePeak: null, dcOffset: 0, clipped: 0 });
});

test('momentary and short-term follow the last 400 ms and 3 s', () => {
  const sr = 48000;
  const m = new LoudnessMeter(sr, 2, { integrated: false });
  assert.equal(m.momentary, null);
  const loud = segments(sr, [[5, -20]]);
  m.push(loud, loud);
  near(m.momentary, -20, 0.05, 'momentary');
  near(m.shortTerm, -20, 0.05, 'shortTerm');
  const quiet = new Float32Array(sr);
  m.push(quiet, quiet);
  assert.equal(m.momentary, null, 'a second of silence empties the 400 ms window');
  near(m.shortTerm, -20 + 10 * Math.log10(2 / 3), 0.05, 'two of the last three seconds were loud');
  const r = m.finish();
  assert.equal(r.integrated, null, 'no integrated value without the full history');
  near(r.momentaryMax, -20, 0.05);
});

// ---- measuring only where signal is present ---------------------------------

test('long silences inside a take never change its reading', () => {
  const sr = 48000;
  // Each stretch of sound starts at the same phase, so only the silences differ.
  const silence = (sec) => new Float32Array(Math.round(sec * sr));
  const take = (gap) => concat(segments(sr, [[3, -20]]), silence(gap), segments(sr, [[3, -26]]), silence(gap), segments(sr, [[2, -18]]));
  const a = measureLoudness(stereo(take(3)), sr);
  const b = measureLoudness(stereo(take(30)), sr);
  assert.equal(b.integrated, a.integrated, 'thirty seconds of silence read as three');
  assert.equal(b.gatedBlocks, a.gatedBlocks);
  assert.ok(b.blocks > a.blocks + 500, 'the silent blocks exist and are gated out');
  // Room noise far below the programme passes the absolute gate but never counts: the
  // relative gate removes all of its blocks. It lowers the relative threshold a little
  // (it joins the mean the threshold is taken from), so at most the blocks straddling
  // the noise's two edges can be added.
  const withNoise = Float32Array.from(take(30));
  const hiss = noise(withNoise.length, { seed: 3, amp: dbToLin(-60) });
  for (let i = 3 * sr; i < 33 * sr; i++) withNoise[i] = hiss[i];
  const alone = measureLoudness(stereo(hiss.subarray(0, 30 * sr)), sr);
  assert.ok(alone.integrated > -70 && alone.gatedBlocks > 290, 'the noise on its own is above the absolute gate');
  const c = measureLoudness(stereo(withNoise), sr);
  assert.ok(c.gatedBlocks >= a.gatedBlocks && c.gatedBlocks <= a.gatedBlocks + 6, `gated ${c.gatedBlocks} vs ${a.gatedBlocks}`);
});

test('regions joined with gap(): short clips read at their level, like one long take', () => {
  const sr = 48000;
  const clip = segments(sr, [[0.5, -20]]);
  const joined = new LoudnessMeter(sr, 2);
  for (let k = 0; k < 12; k++) {
    if (k) joined.gap();
    joined.push(clip, clip);
  }
  const clips = joined.finish();
  const take = measureLoudness(stereo(segments(sr, [[60, -20]])), sr);
  near(clips.integrated, -20, 0.05, 'twelve 0.5 s clips');
  near(take.integrated, -20, 0.05, 'one 60 s take');
  const [ga, gb] = matchGains([clips.integrated, take.integrated]);
  assert.ok(Math.abs(ga - gb) <= 0.05, `automix would set them ${ga} and ${gb} dB apart`);
  // What padding with silence would do instead: each clip's edge blocks pull it down by about 2 dB.
  const padded = new LoudnessMeter(sr, 2);
  const pad = new Float32Array(Math.round(0.4 * sr));
  for (let k = 0; k < 12; k++) {
    padded.push(clip, clip);
    padded.push(pad, pad);
  }
  near(padded.finish().integrated, -22.04, 0.1, 'zero-padded clips');
});

test('a gap inside continuous sound changes the reading by less than 0.01 LU', () => {
  const sr = 48000;
  const x = segments(sr, [[5, -20]]);
  const whole = measureLoudness(stereo(x), sr).integrated;
  const m = new LoudnessMeter(sr, 2);
  for (let s = 0; s < x.length; s += sr) {
    if (s) m.gap();
    m.push(x.subarray(s, s + sr), x.subarray(s, s + sr));
  }
  near(m.finish().integrated, whole, 0.01);
});

test('the true peak of joined regions is the largest of each region on its own', () => {
  const sr = 48000;
  const a = tone(4800, sr, { freq: sr / 4, amp: 0.9, phase: Math.PI / 4 });
  const b = tone(4800, sr, { freq: 3000, amp: 0.5, phase: 1 });
  const m = new LoudnessMeter(sr, 1, { truePeak: true });
  m.push(a);
  m.gap();
  m.push(b);
  assert.equal(m.finish().truePeak, Math.max(truePeak([a], sr), truePeak([b], sr)));
});

test('the one-shot measurement logs non-finite input once and its result at debug', () => {
  const calls = [];
  setLogger((level, context, message, data) => calls.push({ level, context, message, data }));
  try {
    const x = segments(48000, [[1, -20]]);
    x[5] = Infinity;
    x[6] = NaN;
    measureLoudness([x], 48000);
  } finally {
    setLogger(() => {});
  }
  assert.deepEqual(
    calls.map((c) => [c.level, c.context, c.message]),
    [
      ['warn', 'fx.loudness', 'non-finite samples ignored'],
      ['debug', 'fx.loudness', 'loudness measured'],
    ],
  );
  assert.equal(calls[0].data.count, 2);
  const m = new LoudnessMeter(48000, 1);
  m.push(new Float32Array([NaN]));
  assert.equal(calls.length, 2, 'the meter class never logs');
});

test('ten minutes in one meter: the energy history grows as needed', () => {
  const sr = 8000;
  const m = new LoudnessMeter(sr, 1);
  const block = segments(sr, [[60, -23]]);
  for (let k = 0; k < 10; k++) m.push(block);
  const r = m.finish();
  assert.equal(r.blocks, 6000 - 3);
  near(r.integrated, -26.01, 0.1);
});

test('a nearly silent signal above digital zero still yields a level but fails the absolute gate', () => {
  const r = measureLoudness(stereo(segments(48000, [[5, -80]])), 48000);
  assert.equal(r.integrated, null);
  assert.equal(r.basis, 'momentary-max');
  near(r.momentaryMax, -80, 0.1);
});
