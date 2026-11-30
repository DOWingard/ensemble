// The output safety stage: below the ceiling it only delays, above it nothing gets through, it
// lets go again, both sides move together, it counts what it did, and how the signal is cut into
// blocks changes nothing.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DEVICES} from '@ensemble/fx';
import {LIMITER_CEILING, LIMITER_LOOKAHEAD, LIMITER_PARAMS, LIMITER_VERSION, SafetyLimiter, limiterDevice, limiterLookahead} from '../shared/limiter';
import {constant, maxDiff, noise, render, tone, type Signal} from './helpers/audio';

const L = LIMITER_LOOKAHEAD;

/** A signal through a fresh limiter in blocks of `block` frames. */
const limit = (signal: Signal, frames: number, block = 4096) => {
  const [inL, inR] = render(signal, frames);
  const outL = new Float32Array(frames);
  const outR = new Float32Array(frames);
  const lim = new SafetyLimiter();
  let bad = 0;
  for (let at = 0; at < frames; at += block) {
    const n = Math.min(block, frames - at);
    bad += lim.process(inL.subarray(at, at + n), inR.subarray(at, at + n), outL.subarray(at, at + n), outR.subarray(at, at + n), n);
  }
  return {inL, inR, outL, outR, lim, bad};
};

test('the stage is the effects limiter with fixed settings: −1 dBFS, 1 ms ahead', () => {
  assert.equal(LIMITER_VERSION, 1);
  assert.deepEqual({...LIMITER_PARAMS}, {gain: 0, ceiling: -1, release: 80, lookahead: 1});
  assert.ok(Object.isFrozen(LIMITER_PARAMS));
  // The settings are ones the limiter accepts as they are.
  assert.deepEqual(DEVICES.limiter.sanitizeParams(LIMITER_PARAMS), {...LIMITER_PARAMS});
  assert.equal(L, 48);
  assert.equal(L, DEVICES.limiter.latency(LIMITER_PARAMS, 48000));
  assert.equal(limiterLookahead(44100), 44);
  assert.ok(Math.abs(LIMITER_CEILING - 10 ** (-1 / 20)) < 1e-15);
  assert.deepEqual(limiterDevice(), {uid: 'safety-limiter', type: 'limiter', on: true, collapsed: false, params: {gain: 0, ceiling: -1, release: 80, lookahead: 1}});
  assert.equal(new SafetyLimiter().lookahead, 48);
});

test('below the ceiling the output is the input 48 frames later, bit for bit', () => {
  const frames = 20000;
  const {inL, inR, outL, outR, lim, bad} = limit(noise(1, 0.85), frames);
  for (let i = 0; i < L; i++) assert.equal(outL[i], 0);
  for (let i = L; i < frames; i++) {
    if (outL[i] !== inL[i - L] || outR[i] !== inR[i - L]) assert.fail(`frame ${i} differs`);
  }
  assert.equal(lim.limitedFrames, 0);
  assert.equal(lim.limitedDb, 0);
  assert.equal(bad, 0);
});

test('above the ceiling no output sample exceeds it, and the reduction is reported', () => {
  const frames = 48000;
  const {outL, outR, lim} = limit((i, ch) => 2 * Math.sin((2 * Math.PI * (ch ? 310 : 220) * i) / 48000), frames);
  let peak = 0;
  for (let i = 0; i < frames; i++) peak = Math.max(peak, Math.abs(outL[i]), Math.abs(outR[i]));
  assert.ok(peak <= LIMITER_CEILING + 1e-7, `peak ${peak}`);
  assert.ok(peak > LIMITER_CEILING - 0.01, 'the limiter takes no more than it must');
  // A sine of amplitude 2 needs 20·log10(2 / ceiling) = 7.02 dB.
  assert.ok(Math.abs(lim.limitedDb - 20 * Math.log10(2 / LIMITER_CEILING)) < 0.05, `limitedDb ${lim.limitedDb}`);
  assert.ok(lim.limitedFrames > frames * 0.9 && lim.limitedFrames <= frames);
});

test('a single peak is caught ahead of time and the gain comes back with the release', () => {
  // 0.5 throughout, with one burst of 4.0 that the limiter must bring down to the ceiling.
  const burst = 2000;
  const frames = 96000;
  const {outL, lim} = limit((i) => (i >= burst && i < burst + 100 ? 4 : 0.5), frames);
  const gainAt = (inputFrame: number) => outL[inputFrame + L] / 0.5;
  // Before the look-ahead window reaches the burst the gain is 1.
  assert.equal(gainAt(burst - L - 10), 1);
  // On the burst itself the output sits at the ceiling.
  assert.ok(Math.abs(outL[burst + 50 + L] - LIMITER_CEILING) < 1e-6);
  // After the burst the gain returns exponentially with the release time (80 ms = 3840 frames):
  // one time constant later the gap to unity has shrunk to 1/e.
  const g0 = LIMITER_CEILING / 4;
  const after = (frames: number) => 1 - (1 - g0) * Math.exp(-frames / 3840);
  for (const t of [1920, 3840, 7680]) assert.ok(Math.abs(gainAt(burst + 100 + t) - after(t)) < 0.02, `gain ${gainAt(burst + 100 + t)} after ${t} frames, expected ${after(t)}`);
  // Long after it the limiter is out of the way again, exactly.
  assert.equal(outL[frames - 1], 0.5);
  assert.ok(Math.abs(lim.limitedDb - 20 * Math.log10(4 / LIMITER_CEILING)) < 0.01);
  // The frames it changed: the burst, and the release after it until the gain is 1 again.
  assert.ok(lim.limitedFrames > 100 && lim.limitedFrames < frames - burst);
});

test('left and right are reduced together', () => {
  const frames = 24000;
  const {outL, outR} = limit((_i, ch) => (ch === 0 ? 3 : 0.25), frames);
  for (let i = 2000; i < frames; i += 997) {
    assert.ok(Math.abs(outL[i] / 3 - outR[i] / 0.25) < 1e-6, `frame ${i}`);
    assert.ok(Math.abs(outL[i] - LIMITER_CEILING) < 1e-6);
  }
});

test('how the signal is cut into blocks changes nothing', () => {
  const hiss = noise(7, 1.6);
  const signal: Signal = (i, ch) => hiss(i, ch) * (i % 9000 < 4000 ? 1 : 0.2);
  const frames = 30000;
  const whole = limit(signal, frames, frames);
  for (const block of [1, 128, 1000, 4096, 8192]) {
    const cut = limit(signal, frames, block);
    assert.equal(maxDiff(cut.outL, whole.outL), 0, `block ${block}`);
    assert.equal(maxDiff(cut.outR, whole.outR), 0, `block ${block}`);
    assert.equal(cut.lim.limitedFrames, whole.lim.limitedFrames, `block ${block}`);
    assert.equal(cut.lim.limitedDb, whole.lim.limitedDb, `block ${block}`);
  }
  assert.ok(whole.lim.limitedFrames > 0);
});

test('in and out may be the same arrays', () => {
  const frames = 5000;
  const apart = limit(tone(440, 1.5), frames);
  const [l, r] = render(tone(440, 1.5), frames);
  new SafetyLimiter().process(l, r, l, r, frames);
  assert.equal(maxDiff(l, apart.outL), 0);
  assert.equal(maxDiff(r, apart.outR), 0);
});

test('a sample that is not a number is treated as silence and does not poison what follows', () => {
  const frames = 10000;
  const dirty: Signal = (i, ch) => (i === 3000 && ch === 0 ? NaN : i === 3001 && ch === 1 ? Infinity : constant(0.5)(i, ch));
  const {outL, outR, bad} = limit(dirty, frames);
  assert.equal(bad, 2);
  for (let i = 0; i < frames; i++) assert.ok(Number.isFinite(outL[i]) && Number.isFinite(outR[i]), `frame ${i}`);
  assert.equal(outL[3000 + L], 0);
  assert.equal(outR[3001 + L], 0);
  assert.equal(outL[3001 + L], 0.5);
  assert.equal(outL[frames - 1], 0.5);
  assert.equal(outR[frames - 1], 0.5);
});

test('reset returns the stage to silence and clears its counts', () => {
  const lim = new SafetyLimiter();
  const [l, r] = render(constant(3), 4000);
  const outL = new Float32Array(4000);
  const outR = new Float32Array(4000);
  lim.process(l, r, outL, outR, 4000);
  assert.ok(lim.limitedFrames > 0 && lim.limitedDb > 0);
  lim.reset();
  assert.deepEqual([lim.limitedFrames, lim.limitedDb], [0, 0]);
  const [ql, qr] = render(constant(0.25), 200);
  lim.process(ql, qr, outL, outR, 200);
  assert.equal(outL[L - 1], 0);
  assert.equal(outL[L], 0.25);
  assert.equal(lim.limitedFrames, 0);
});
