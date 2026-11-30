// The ducker: when its detector opens and closes, how fast the duck amount moves, what the amount
// means, the spectral mode's delay, and the two properties the mix relies on: it is linear in the
// program (so one ducker on the sum of the channels is exact) and it does not care how the signal
// is cut into blocks.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DUCK_DSP_VERSION, Ducker, SPECTRAL_N, duckActive, duckGainCurve, duckLatency, type DuckParams} from '../shared/ducker';
import {constant, maxDiff, noise, render, tone, type Signal} from './helpers/audio';

const FS = 48000;
const P: DuckParams = {amount: 0.75, threshold: -40, attack: 0.02, hold: 0.25, release: 0.5, curve: 'linear', spectral: false};

/** `program` ducked by `key` (mono), cut into blocks of `block` frames. */
const duck = (p: DuckParams, key: Signal | null, program: Signal, frames: number, block = 4096) => {
  const sc = key ? render(key, frames, 1)[0] : null;
  const [inL, inR] = render(program, frames);
  const outL = new Float32Array(frames);
  const outR = new Float32Array(frames);
  const d = new Ducker(FS, p);
  for (let at = 0; at < frames; at += block) {
    const n = Math.min(block, frames - at);
    d.process(sc ? sc.subarray(at, at + n) : null, null, inL.subarray(at, at + n), inR.subarray(at, at + n), outL.subarray(at, at + n), outR.subarray(at, at + n), n);
  }
  return {inL, inR, outL, outR};
};
/** The gain the ducker applies over time, read off a program of constant 1. */
const gainOf = (p: DuckParams, key: Signal, frames: number) => duck(p, key, constant(1), frames).outL;
/** A key of amplitude `amp` over frames [from, to). */
const gate =
  (from: number, to: number, amp = 1): Signal =>
  (i) =>
    i >= from && i < to ? amp : 0;
const near = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} is not within ${eps} of ${b}`);

test('the DSP has a version, and says when it does anything and how late it is', () => {
  assert.equal(DUCK_DSP_VERSION, 1);
  assert.equal(duckActive(P), true);
  assert.equal(duckActive({amount: 0}), false);
  assert.equal(duckActive(null), false);
  assert.equal(duckLatency({spectral: false}), 0);
  assert.equal(duckLatency({spectral: true}), 1024);
  assert.equal(new Ducker(FS, {...P, spectral: true}).latency, SPECTRAL_N);
});

test('amount 0 passes the program through; amount 1 silences it while the key speaks', () => {
  const frames = 20000;
  const off = duck({...P, amount: 0}, constant(1), noise(3), frames);
  assert.equal(maxDiff(off.outL, off.inL), 0);
  assert.equal(maxDiff(off.outR, off.inR), 0);

  const full = duck({...P, amount: 1, attack: 0.01}, constant(1), noise(3), frames);
  // After the attack (480 frames) nothing is left.
  for (let i = 480; i < frames; i++) if (full.outL[i] !== 0 || full.outR[i] !== 0) assert.fail(`frame ${i} is not silent`);
  assert.notEqual(full.outL[100], 0);
});

test('the detector opens at the threshold and not below it', () => {
  const theta = 10 ** (-40 / 20);
  const below = gainOf(P, constant(theta * 0.99), 5000);
  assert.equal(Math.min(...below), 1);
  const at = gainOf(P, constant(theta * 1.01), 5000);
  near(at[4999], 0.25);
  // The detector takes the mean of the key's channels: two sides in opposite phase cancel.
  const d = new Ducker(FS, P);
  const out = new Float32Array(2000);
  const one = new Float32Array(2000).fill(1);
  d.process(one, Float32Array.from(one, (v) => -v), one, one, out, new Float32Array(2000), 2000);
  assert.equal(Math.min(...out), 1);
});

test('linear attack: the full swing takes exactly the attack time', () => {
  // 0.02 s = 960 frames; the key speaks from frame 1000.
  const g = gainOf(P, gate(1000, 40000), 6000);
  assert.equal(g[999], 1);
  near(g[1000], 1 - 0.75 / 960);
  near(g[1000 + 479], 1 - 0.75 * 0.5);
  near(g[1000 + 959], 0.25);
  near(g[1000 + 2000], 0.25);
  // No attack time: fully ducked on the first frame.
  near(gainOf({...P, attack: 0}, gate(1000, 40000), 2000)[1000], 0.25);
});

test('after the key stops the duck holds, then lets go over the release time', () => {
  // The key stops at frame K. The detector's peak follower (10 ms) falls below −40 dB after
  // floor(480·ln 100) = 2210 frames; the hold (0.25 s = 12000 frames) starts then, and the linear
  // release (0.5 s = 24000 frames) after it.
  const K = 4000;
  const closed = K + Math.floor(480 * Math.log(100));
  const g = gainOf(P, gate(0, K), 48000);
  near(g[K + 100], 0.25);
  near(g[closed + 12000 - 1], 0.25);
  near(g[closed + 12000 + 12000 - 1], 1 - 0.75 * 0.5);
  near(g[closed + 12000 + 24000 - 1], 1);
  assert.equal(g[47999], 1);
  // Without a hold the release starts when the detector closes.
  const noHold = gainOf({...P, hold: 0}, gate(0, K), 48000);
  near(noHold[closed - 1], 0.25);
  near(noHold[closed + 12000 - 1], 1 - 0.75 * 0.5);
});

test('exponential attack and release cover 99 % of the swing in their time', () => {
  const p: DuckParams = {...P, curve: 'exponential', hold: 0};
  const K = 20000;
  const closed = K + Math.floor(480 * Math.log(100));
  const g = gainOf(p, gate(1000, K), 80000);
  near(g[1000 + 960 - 1], 1 - 0.75 * 0.99);
  near(g[1000 + 480 - 1], 1 - 0.75 * 0.9);
  near(g[K - 1], 0.25, 1e-4);
  near(g[closed + 24000 - 1], 1 - 0.75 * 0.01, 1e-4);
  near(g[closed + 12000 - 1], 1 - 0.75 * 0.1, 1e-4);
});

test('a key on one side is the same as the same key on both', () => {
  const frames = 6000;
  const key = render(tone(180, 0.3), frames, 1)[0];
  const [l, r] = render(noise(5), frames);
  const run = (scR: Float32Array | null) => {
    const outL = new Float32Array(frames);
    const outR = new Float32Array(frames);
    new Ducker(FS, P).process(key, scR, l, r, outL, outR, frames);
    return {outL, outR};
  };
  assert.equal(maxDiff(run(null).outL, run(key).outL), 0);
  // No key at all: nothing is ducked.
  const none = duck(P, null, noise(5), frames);
  assert.equal(maxDiff(none.outL, none.inL), 0);
});

test('spectral mode is 1024 frames late and passes the program unchanged while the key is silent', () => {
  const frames = 12000;
  const {inL, inR, outL, outR} = duck({...P, spectral: true}, null, noise(11), frames);
  for (let i = 0; i < SPECTRAL_N; i++) assert.ok(Math.abs(outL[i]) < 1e-7, `frame ${i} sounds before the delay has passed`);
  assert.ok(maxDiff(outL.subarray(SPECTRAL_N), inL.subarray(0, frames - SPECTRAL_N)) < 1e-6);
  assert.ok(maxDiff(outR.subarray(SPECTRAL_N), inR.subarray(0, frames - SPECTRAL_N)) < 1e-6);
});

test('spectral mode takes out the voice’s frequencies and leaves the others', () => {
  // The key is a 300 Hz tone. A program at 300 Hz is ducked by the full amount, one at 6 kHz
  // (more than 30 dB below in the key's spectrum) is not.
  const p: DuckParams = {...P, spectral: true, amount: 0.75, attack: 0, hold: 2};
  const frames = 48000;
  const rms = (x: Float32Array, from: number) => Math.sqrt(x.subarray(from).reduce((s, v) => s + v * v, 0) / (x.length - from));
  const low = duck(p, tone(300, 0.5), tone(300, 0.5), frames);
  const high = duck(p, tone(300, 0.5), tone(6000, 0.5), frames);
  const lowRatio = rms(low.outL, 24000) / rms(low.inL, 24000);
  const highRatio = rms(high.outL, 24000) / rms(high.inL, 24000);
  assert.ok(Math.abs(lowRatio - 0.25) < 0.02, `300 Hz came through at ${lowRatio}`);
  assert.ok(highRatio > 0.97, `6 kHz came through at ${highRatio}`);
});

test('the ducker is linear in the program: ducking a sum is the sum of the ducked parts', () => {
  const frames = 30000;
  const voice = tone(200, 0.4);
  const key: Signal = (i) => (i % 12000 < 5000 ? voice(i, 0) : 0);
  const a = noise(21, 0.4);
  const b: Signal = (i, ch) => tone(ch ? 1300 : 700, 0.4)(i, ch);
  const sum: Signal = (i, ch) => Math.fround(a(i, ch)) + Math.fround(b(i, ch));
  for (const p of [P, {...P, curve: 'exponential' as const}, {...P, spectral: true}, {...P, spectral: true, curve: 'exponential' as const, amount: 1}]) {
    const da = duck(p, key, a, frames);
    const db = duck(p, key, b, frames);
    const dsum = duck(p, key, sum, frames);
    const partsL = Float32Array.from(da.outL, (v, i) => v + db.outL[i]);
    const partsR = Float32Array.from(da.outR, (v, i) => v + db.outR[i]);
    assert.ok(maxDiff(dsum.outL, partsL) < 1e-6, `left, ${JSON.stringify(p)}`);
    assert.ok(maxDiff(dsum.outR, partsR) < 1e-6, `right, ${JSON.stringify(p)}`);
    // And the ducking did something, so the equality is not that of two untouched signals.
    assert.ok(maxDiff(dsum.outL.subarray(p.spectral ? SPECTRAL_N : 0), dsum.inL.subarray(0, frames - (p.spectral ? SPECTRAL_N : 0))) > 0.05);
  }
});

test('how the signal is cut into blocks changes nothing', () => {
  const frames = 20000;
  const hiss = noise(2, 0.5);
  const key: Signal = (i) => (i % 7000 < 3000 ? hiss(i, 0) : 0);
  for (const p of [P, {...P, spectral: true, curve: 'exponential' as const}]) {
    const whole = duck(p, key, noise(9), frames, frames);
    for (const block of [1, 128, 1000, 4096, 8192]) {
      const cut = duck(p, key, noise(9), frames, block);
      assert.equal(maxDiff(cut.outL, whole.outL), 0, `block ${block}`);
      assert.equal(maxDiff(cut.outR, whole.outR), 0, `block ${block}`);
    }
  }
});

test('in and out may be the same arrays', () => {
  const frames = 9000;
  for (const p of [P, {...P, spectral: true}]) {
    const apart = duck(p, constant(1), noise(4), frames);
    const [l, r] = render(noise(4), frames);
    new Ducker(FS, p).process(new Float32Array(frames).fill(1), null, l, r, l, r, frames);
    assert.equal(maxDiff(l, apart.outL), 0);
    assert.equal(maxDiff(r, apart.outR), 0);
  }
});

test('the curve drawn on the timeline follows the per-sample detector at block resolution', () => {
  // The key switches on and off at block borders (blocks of 5 ms = 240 frames, 200 a second).
  const RATE = 200;
  const BLOCK = FS / RATE;
  const blocks = 600;
  const frames = blocks * BLOCK;
  const hiss = noise(8, 0.5);
  const key: Signal = (i) => {
    const b = Math.floor(i / BLOCK);
    return (b >= 20 && b < 120) || (b >= 400 && b < 410) ? hiss(i, 0) : 0;
  };
  const sc = render(key, frames, 1)[0];
  const peaks = Float32Array.from({length: blocks}, (_, k) => sc.subarray(k * BLOCK, (k + 1) * BLOCK).reduce((m, v) => Math.max(m, Math.abs(v)), 0));
  for (const p of [P, {...P, curve: 'exponential' as const}, {...P, attack: 0.2, release: 1, hold: 0}]) {
    const curve = duckGainCurve(peaks, RATE, p);
    const exact = gainOf(p, key, frames);
    let worst = 0;
    for (let k = 0; k < blocks; k++) worst = Math.max(worst, Math.abs(curve[k] - exact[(k + 1) * BLOCK - 1]));
    assert.ok(worst < 0.03, `the curve is ${worst} off, ${JSON.stringify(p)}`);
    assert.ok(Math.min(...curve) < 0.3, 'the curve ducks');
    assert.equal(curve[0], 1);
  }
  // Ducking off: a flat line.
  assert.deepEqual([...duckGainCurve(peaks.subarray(0, 4), RATE, {...P, amount: 0})], [1, 1, 1, 1]);
});
