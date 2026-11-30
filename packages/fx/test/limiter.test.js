import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Limiter, sanitizeParams, lookaheadSamples, defaultParams, device } from '../src/limiter/dsp.js';
import { bursts, tone, noise, concat, peakAbs } from './helpers/signals.js';

const SR = 48000;
const dbToLin = (d) => Math.pow(10, d / 20);

/** Process mono-or-stereo input in one block; returns the outputs. */
function run(lim, inL, inR = inL) {
  const outL = new Float32Array(inL.length);
  const outR = new Float32Array(inL.length);
  lim.process(inL, inR, outL, outR, inL.length);
  return { outL, outR };
}

/** Process sample by sample and record the gain applied at each output sample. */
function gains(lim, x) {
  const g = new Float64Array(x.length);
  const o1 = new Float32Array(1);
  const o2 = new Float32Array(1);
  for (let i = 0; i < x.length; i++) {
    lim.process(x.subarray(i, i + 1), x.subarray(i, i + 1), o1, o2, 1);
    g[i] = lim.gn;
  }
  return g;
}

test('brickwall: bursts 10.5 dB over a -1 dBFS ceiling never exceed it, both channels get one gain', () => {
  const n = 2 * SR;
  const C = dbToLin(-1);
  const l = bursts(n, SR, { seed: 21, peak: dbToLin(9.5), minDb: -12 });
  const r = bursts(n, SR, { seed: 22, peak: dbToLin(9.5), minDb: -12 });
  assert.ok(peakAbs(l) > 2.9);
  const lim = new Limiter(SR, { ceiling: -1, gain: 0, release: 100, lookahead: 5 });
  const { outL, outR } = run(lim, l, r);
  assert.ok(peakAbs(outL) <= C * (1 + 1e-6), `L peak ${peakAbs(outL)} > ${C}`);
  assert.ok(peakAbs(outR) <= C * (1 + 1e-6), `R peak ${peakAbs(outR)} > ${C}`);
  // Stereo link: wherever both delayed inputs are clearly non-zero, the applied gains agree.
  const L = lookaheadSamples(5, SR);
  let compared = 0;
  for (let i = L; i < n; i++) {
    const a = l[i - L];
    const b = r[i - L];
    if (Math.abs(a) < 1e-2 || Math.abs(b) < 1e-2) continue;
    const ga = outL[i] / a;
    const gb = outR[i] / b;
    assert.ok(Math.abs(ga - gb) <= 1e-6 * Math.max(1, Math.abs(ga)) + 1e-6, `sample ${i}: ${ga} vs ${gb}`);
    compared++;
  }
  assert.ok(compared > SR / 4, `compared ${compared} samples`);
});

test('transparent below the ceiling: the input delayed by exactly the latency, bit for bit', () => {
  for (const lookahead of [1, 5]) {
    const L = lookaheadSamples(lookahead, SR);
    const x = noise(SR, { seed: 4, amp: dbToLin(-6) });
    const y = noise(SR, { seed: 5, amp: dbToLin(-6) });
    const lim = device.createDsp(SR, { gain: 0, ceiling: -1, release: 100, lookahead });
    const outL = new Float32Array(x.length);
    const outR = new Float32Array(x.length);
    lim.process(x, y, outL, outR, x.length);
    for (let i = 0; i < L; i++) assert.ok(outL[i] === 0 && outR[i] === 0, `first ${L} samples are silent`);
    for (let i = L; i < x.length; i++) {
      if (outL[i] !== x[i - L] || outR[i] !== y[i - L]) assert.fail(`sample ${i} differs at lookahead ${lookahead}`);
    }
  }
});

test('transparency comes back exactly after limiting', () => {
  const lim = new Limiter(SR, { gain: 0, ceiling: -6, release: 10, lookahead: 1 });
  run(lim, tone(SR / 2, SR, { freq: 220, amp: 1 }));
  const quiet = noise(SR, { seed: 9, amp: 0.1 });
  const { outL } = run(lim, quiet);
  const L = lookaheadSamples(1, SR);
  // After the release has run out (10 ms, many time constants), the gain is exactly 1 again.
  for (let i = SR / 2; i < quiet.length; i++) if (outL[i] !== quiet[i - L]) assert.fail(`sample ${i} is not the delayed input`);
});

test('latency is the look-ahead rounded to whole samples', () => {
  assert.equal(device.latency({ lookahead: 5 }, 48000), 240);
  assert.equal(device.latency({ lookahead: 1 }, 48000), 48);
  assert.equal(device.latency({ lookahead: 5 }, 44100), 221);
  assert.equal(device.latency({ lookahead: 4 }, 48000), 240, 'unsnapped value matches what the DSP uses');
  const lim = new Limiter(SR, { lookahead: 1 });
  assert.equal(lim.la, 48);
});

test('smooth: the gain moves at most 0.005 per sample on a 220 Hz sine 12 dB over', () => {
  const C = dbToLin(-1);
  const x = tone(SR, SR, { freq: 220, amp: C * dbToLin(12) });
  const lim = new Limiter(SR, { gain: 0, ceiling: -1, release: 100, lookahead: 5 });
  const g = gains(lim, x);
  let step = 0;
  for (let i = 1; i < g.length; i++) step = Math.max(step, Math.abs(g[i] - g[i - 1]));
  assert.ok(step <= 0.005, `largest step ${step}`);
  assert.ok(step > 0.0005, 'the gain did move');
});

for (const [release, lookahead] of [
  [100, 5],
  [50, 5],
  [200, 1],
]) {
  test(`release ${release} ms / look-ahead ${lookahead} ms: 63 % recovered at release + look-ahead/2`, () => {
    const C = dbToLin(-1);
    const burst = new Float32Array(Math.round(0.3 * SR)).fill(4 * C); // 12 dB over
    const after = new Float32Array(Math.round(1.5 * SR)).fill(0.1 * C);
    const x = concat(burst, after);
    const lim = new Limiter(SR, { gain: 0, ceiling: -1, release, lookahead });
    const g = gains(lim, x);
    const L = lim.la;
    // Gain applied to input sample s is the gain at output sample s + L.
    const applied = (s) => g[s + L];
    // The burst is float32, so the reduction it needs is C over the stored sample, not exactly 1/4.
    const held = lim.ceil / burst[0];
    assert.ok(Math.abs(held - 0.25) < 1e-6);
    assert.ok(Math.abs(applied(burst.length - 1) - held) < 1e-12, 'held at the required reduction during the burst');
    const target = held + (1 - 1 / Math.E) * (1 - held);
    let s = burst.length;
    while (applied(s) < target) s++;
    const t = ((s - (burst.length - 1)) / SR) * 1000;
    const expect = release + lookahead / 2;
    assert.ok(Math.abs(t - expect) <= 0.05 * expect, `63 % after ${t.toFixed(2)} ms, expected ${expect} ms ± 5 %`);
  });
}

test('meters: gain reduction reads the required reduction and the window resets on read', () => {
  const C = dbToLin(-1);
  const lim = new Limiter(SR, { gain: 0, ceiling: -1, release: 20, lookahead: 5 });
  run(lim, tone(SR, SR, { freq: 1000, amp: C * dbToLin(6) }));
  const loud = lim.takeMeters();
  assert.ok(Math.abs(loud.gr - 6) <= 0.5, `gr ${loud.gr}`);
  assert.ok(Math.abs(loud.inPeak - (-1 + 6)) <= 0.05, `inPeak ${loud.inPeak}`);
  assert.ok(loud.outPeak <= -1 + 1e-5, `outPeak ${loud.outPeak}`);
  run(lim, tone(SR, SR, { freq: 1000, amp: 0.1 }));
  const recovering = lim.takeMeters();
  assert.ok(recovering.gr > 3, 'the window still holds the recovery');
  run(lim, tone(SR, SR, { freq: 1000, amp: 0.1 }));
  const settled = lim.takeMeters();
  assert.equal(settled.gr, 0);
  assert.ok(Math.abs(settled.inPeak - -20) < 0.05);
});

test('silence in gives exact zeros out', () => {
  const lim = new Limiter(SR, { gain: 24, ceiling: -24, release: 1, lookahead: 1 });
  const { outL, outR } = run(lim, new Float32Array(SR));
  assert.ok(outL.every((v) => v === 0) && outR.every((v) => v === 0));
});

test('non-finite input is counted, zeroed, and the limiter carries on', () => {
  const lim = new Limiter(SR, defaultParams());
  const x = tone(4800, SR, { freq: 440, amp: 2 });
  x[10] = NaN;
  x[20] = Infinity;
  const outL = new Float32Array(x.length);
  const outR = new Float32Array(x.length);
  assert.equal(lim.process(x, x, outL, outR, x.length), 4);
  assert.ok(outL.every(Number.isFinite));
  assert.ok(peakAbs(outL) <= dbToLin(-1) * (1 + 1e-6));
  const y = tone(4800, SR, { freq: 440, amp: 2 });
  assert.equal(lim.process(y, y, outL, outR, y.length), 0);
});

test('sanitizeParams clamps, snaps the look-ahead and lists what it fixed', () => {
  assert.deepEqual(sanitizeParams({ gain: 30, ceiling: 3, release: 0, lookahead: 4 }), {
    params: { gain: 24, ceiling: 0, release: 1, lookahead: 5 },
    fixed: ['gain', 'ceiling', 'release', 'lookahead'],
  });
  assert.equal(sanitizeParams({ lookahead: 2 }).params.lookahead, 1);
  assert.deepEqual(sanitizeParams({ gain: 'x' }).fixed, ['gain']);
  assert.deepEqual(sanitizeParams({}).params, defaultParams());
  assert.deepEqual(sanitizeParams(defaultParams()).fixed, []);
  assert.deepEqual(new Limiter(SR, { lookahead: 'soon' }).lastFixed, ['lookahead']);
});

test('a ceiling change glides without output above the larger ceiling', () => {
  const lim = new Limiter(SR, { gain: 0, ceiling: -1, release: 50, lookahead: 5 });
  const hi = dbToLin(-1);
  const x = tone(SR, SR, { freq: 300, amp: dbToLin(6) });
  run(lim, x.subarray(0, SR / 4));
  lim.setParams({ gain: 0, ceiling: -12, release: 50, lookahead: 5 });
  const { outL } = run(lim, x.subarray(SR / 4));
  assert.ok(peakAbs(outL) <= hi * (1 + 1e-6), `peak ${peakAbs(outL)}`);
  // Once the glide has run out (20 ms time constant, 500 ms = 25 of them), the new ceiling holds.
  assert.ok(peakAbs(outL.subarray(SR / 2)) <= dbToLin(-12) * (1 + 1e-6));
  // It did glide: right after the change the output is still above the new ceiling.
  assert.ok(peakAbs(outL.subarray(0, 480)) > dbToLin(-12) * 1.05);
});

test('input gain drives the limiter into the ceiling', () => {
  const lim = new Limiter(SR, { gain: 18, ceiling: -3, release: 100, lookahead: 5 });
  const { outL } = run(lim, tone(SR, SR, { freq: 500, amp: 0.25 }));
  const C = dbToLin(-3);
  assert.ok(peakAbs(outL) <= C * (1 + 1e-6));
  assert.ok(peakAbs(outL.subarray(SR / 2)) > C * 0.95, 'sits at the ceiling');
});

test('a look-ahead change at run time restarts cleanly with the new latency', () => {
  const lim = new Limiter(SR, { lookahead: 5 });
  run(lim, noise(4800, { seed: 2, amp: 0.2 }));
  lim.setParams({ lookahead: 1 });
  assert.equal(lim.la, 48);
  const imp = new Float32Array(1000);
  imp[0] = 0.5;
  const { outL } = run(lim, imp);
  assert.equal(outL[48], 0.5);
  assert.equal(peakAbs(outL.subarray(0, 48)), 0, 'the delay line was cleared');
});
