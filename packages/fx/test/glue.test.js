import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GlueComp,
  defaultParams,
  sanitizeParams,
  staticGR,
  gainComputer,
  limitGR,
  softClip,
  CLIP_KNEE,
  CLIP_CEIL,
  RANGE_OFF,
} from '../src/glue/dsp.js';

const FS = 48000;
const db = (x) => 20 * Math.log10(Math.abs(x));
const near = (a, b, tol, msg = '') => assert.ok(Math.abs(a - b) <= tol, `${msg} ${a} vs ${b} (tol ${tol})`);

/** Params for a clean measurement: hard knee, no sidechain filter, given timing. */
const P = (o = {}) => ({ ...defaultParams(), knee: 0, scHpf: 0, makeup: 0, mix: 100, ...o });

/** Run a mono signal (same on L and R) through a compressor; returns output L. */
function run(comp, sig) {
  const out = new Float32Array(sig.length);
  const outR = new Float32Array(sig.length);
  for (let i = 0; i < sig.length; i += 128) {
    const n = Math.min(128, sig.length - i);
    comp.process(sig.subarray(i, i + n), sig.subarray(i, i + n), out.subarray(i, i + n), outR.subarray(i, i + n), n);
  }
  return out;
}

/** Record the gain reduction trace (dB) per sample for a DC-ish signal. */
function grTrace(comp, sig) {
  const gr = new Float64Array(sig.length);
  const o = new Float32Array(1);
  const o2 = new Float32Array(1);
  for (let i = 0; i < sig.length; i++) {
    comp.process(sig.subarray(i, i + 1), sig.subarray(i, i + 1), o, o2, 1);
    gr[i] = comp.gr;
  }
  return gr;
}

const constant = (v, n) => new Float32Array(n).fill(v);
const sine = (f, amp, n) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * f * i) / FS));

test('static curve: below threshold, above threshold and inside the soft knee', () => {
  // Below threshold: unity.
  assert.equal(gainComputer(-30, -20, 4, 0), -30);
  // Above threshold (hard knee): T + (x - T) / R.
  near(gainComputer(-8, -20, 4, 0), -20 + 12 / 4, 1e-12);
  near(gainComputer(0, -40, 10, 0), -40 + 40 / 10, 1e-12);
  // Soft knee W = 10: outside the knee identical to hard knee.
  near(gainComputer(-26, -20, 4, 10), -26, 1e-12);
  near(gainComputer(-14, -20, 4, 10), -20 + 6 / 4, 1e-12);
  // At threshold inside knee: x + (1/R - 1)(W/2)^2 / (2W) = -20 - 0.75 * 25 / 20.
  near(gainComputer(-20, -20, 4, 10), -20 - 0.9375, 1e-12);
  // Knee is continuous at both edges.
  near(staticGR(-25 + 1e-9, -20, -0.75, 10), 0, 1e-9);
  near(staticGR(-15 - 1e-9, -20, -0.75, 10), 0.75 * 5, 1e-8);
  // Monotonic output across the knee.
  let prev = -Infinity;
  for (let x = -40; x <= 0; x += 0.25) {
    const y = gainComputer(x, -20, 10, 12);
    assert.ok(y >= prev - 1e-12, `non-monotonic at ${x}`);
    prev = y;
  }
});

test('steady-state processing matches the static curve', () => {
  const c = new GlueComp(FS, P({ threshold: -20, ratio: 4, attack: 0.1, release: 0.1 }));
  const out = run(c, constant(0.5, FS / 2)); // -6.02 dBFS DC
  const expected = gainComputer(db(0.5), -20, 4, 0);
  near(db(out[out.length - 1]), expected, 0.01, 'output level');
  const c2 = new GlueComp(FS, P({ threshold: -20, ratio: 4, knee: 12, attack: 0.1, release: 0.1 }));
  const v = 10 ** (-18 / 20); // inside the knee
  const out2 = run(c2, constant(v, FS / 2));
  near(db(out2[out2.length - 1]), gainComputer(-18, -20, 4, 12), 0.01, 'knee level');
});

test('attack time constant: GR reaches 63 % after tau', () => {
  for (const atk of [1, 10, 30]) {
    const c = new GlueComp(FS, P({ threshold: -40, ratio: 10, attack: atk, release: 1.2 }));
    const gr = grTrace(c, constant(0.5, FS / 4));
    const final = staticGR(db(0.5), -40, 1 / 10 - 1, 0);
    const i = Math.round((atk / 1000) * FS) - 1;
    near(gr[i] / final, 1 - 1 / Math.E, 0.01, `attack ${atk} ms`);
  }
});

test('release time constant: GR decays to 37 % after tau', () => {
  for (const rel of [0.1, 0.4, 1.2]) {
    const c = new GlueComp(FS, P({ threshold: -40, ratio: 10, attack: 0.01, release: rel }));
    grTrace(c, constant(0.5, FS / 10));
    const g0 = c.gr;
    const gr = grTrace(c, new Float32Array(Math.round(rel * FS * 1.5)));
    const i = Math.round(rel * FS) - 1;
    near(gr[i] / g0, 1 / Math.E, 0.01, `release ${rel} s`);
  }
});

test('auto release: transients recover fast, sustained compression recovers slowly', () => {
  const recovery = (burstSeconds) => {
    const c = new GlueComp(FS, P({ threshold: -40, ratio: 10, attack: 0.1, release: 'auto' }));
    grTrace(c, constant(0.5, Math.round(burstSeconds * FS)));
    const g0 = c.gr;
    const gr = grTrace(c, new Float32Array(FS * 6));
    const idx = gr.findIndex((g) => g < 0.1 * g0);
    return idx / FS;
  };
  const short = recovery(0.01);
  const long = recovery(2);
  assert.ok(short < 0.35, `short burst recovery ${short}s`);
  assert.ok(long > 1.0, `long burst recovery ${long}s`);
  assert.ok(long > 4 * short, `program dependence ${short}s vs ${long}s`);
});

test('makeup gain applies to the wet signal', () => {
  const c = new GlueComp(FS, P({ threshold: 0, makeup: 6 }));
  const out = run(c, constant(0.1, 1024));
  near(out[1000] / 0.1, 10 ** (6 / 20), 1e-4);
});

test('dry/wet: 0 % is bit-transparent, 50 % is the linear blend', () => {
  const sig = sine(440, 0.9, 4096);
  const dry = run(new GlueComp(FS, P({ threshold: -30, ratio: 10, makeup: 12, mix: 0 })), sig);
  for (let i = 0; i < sig.length; i++) assert.equal(dry[i], sig[i]);

  const c = new GlueComp(FS, P({ threshold: -20, ratio: 4, attack: 0.1, release: 0.1, mix: 50 }));
  const out = run(c, constant(0.5, FS / 2));
  const g = 10 ** (-staticGR(db(0.5), -20, -0.75, 0) / 20);
  near(out[out.length - 1], 0.5 * (0.5 + 0.5 * g), 1e-4);
});

test('sidechain HPF stops sub-bass from driving gain reduction', () => {
  const sub = sine(30, 0.5, FS);
  const measure = (scHpf) => {
    const c = new GlueComp(FS, P({ threshold: -20, ratio: 4, attack: 1, release: 0.2, scHpf }));
    run(c, sub);
    return c.gr;
  };
  const off = measure(0);
  const on = measure(100);
  assert.ok(off > 8, `GR without HPF ${off}`);
  assert.ok(on < 0.5, `GR with 100 Hz HPF ${on}`);
  // A 1 kHz tone passes the HPF unchanged.
  const c = new GlueComp(FS, P({ threshold: -20, ratio: 4, attack: 1, release: 0.2, scHpf: 100 }));
  run(c, sine(1000, 0.5, FS));
  assert.ok(c.gr > 8, `1 kHz GR with HPF ${c.gr}`);
});

test('silence in gives exact silence out; unconnected-style zero buffers are safe', () => {
  const c = new GlueComp(FS, defaultParams());
  const out = run(c, new Float32Array(FS));
  assert.ok(out.every((x) => x === 0));
  assert.equal(c.gr, 0);
});

test('NaN/Inf input is zeroed, flagged, and does not poison state', () => {
  const c = new GlueComp(FS, defaultParams());
  const sig = sine(500, 0.5, 512);
  sig[100] = NaN;
  sig[200] = Infinity;
  const o = new Float32Array(512);
  const o2 = new Float32Array(512);
  const bad = c.process(sig, sig, o, o2, 512);
  assert.ok(bad >= 2, `bad count ${bad}`);
  assert.ok(o.every(Number.isFinite));
  assert.equal(o[100], 0);
  const after = run(c, sine(500, 0.5, 4096));
  assert.ok(after.every(Number.isFinite));
  assert.ok(Number.isFinite(c.gr) && Number.isFinite(c.yF));
});

test('corrupted state is reset and the block output is silenced', () => {
  const c = new GlueComp(FS, defaultParams());
  c.yF = NaN;
  const sig = sine(500, 0.5, 128);
  const o = new Float32Array(128);
  const bad = c.process(sig, sig, o, new Float32Array(128), 128);
  assert.ok(bad > 0);
  assert.ok(o.every((x) => x === 0));
  assert.equal(c.yF, 0);
});

test('parameter changes are smoothed (no zipper steps)', () => {
  const c = new GlueComp(FS, P({ threshold: 0, makeup: 0 }));
  const sig = constant(0.25, 9600);
  run(c, sig.subarray(0, 480));
  c.setParams(P({ threshold: 0, makeup: 20 }));
  const out = run(c, sig);
  let maxStep = 0;
  for (let i = 1; i < out.length; i++) maxStep = Math.max(maxStep, Math.abs(out[i] - out[i - 1]));
  const total = out[out.length - 1] - 0.25;
  assert.ok(maxStep < total * 0.01, `step ${maxStep} vs total ${total}`);
  near(out[out.length - 1], 2.5, 0.01);
});

test('range caps gain reduction with a smooth knee', () => {
  assert.equal(limitGR(3, RANGE_OFF), 3);
  assert.equal(limitGR(3, 6), 3);
  assert.equal(limitGR(20, 6), 6);
  near(limitGR(6, 6), 5.75, 1e-12);
  const c = new GlueComp(FS, P({ threshold: -40, ratio: 10, attack: 0.1, release: 0.1, range: 6 }));
  run(c, constant(0.5, FS / 4));
  near(c.gr, 6, 1e-3);
});

test('soft clip: transparent below the knee, bounded by the ceiling', () => {
  assert.equal(softClip(0.5), 0.5);
  assert.equal(softClip(-CLIP_KNEE), -CLIP_KNEE);
  assert.ok(softClip(10) <= CLIP_CEIL && softClip(10) > CLIP_CEIL - 1e-6);
  assert.ok(softClip(0.8) < 0.8 && softClip(0.8) > CLIP_KNEE);
  assert.ok(softClip(-10) >= -CLIP_CEIL);
  const c = new GlueComp(FS, P({ threshold: 0, makeup: 12, softClip: true }));
  const out = run(c, sine(200, 0.9, 4800));
  assert.ok(out.every((x) => Math.abs(x) <= CLIP_CEIL + 1e-6));
});

test('meters report window peaks and mean GR, then reset', () => {
  const c = new GlueComp(FS, P({ threshold: -20, ratio: 4, attack: 0.1, release: 0.1 }));
  run(c, constant(0.5, FS / 4));
  const m = c.takeMeters();
  near(m.inPeak, db(0.5), 1e-4);
  near(m.scPeak, db(0.5), 1e-4);
  assert.ok(m.grMax >= m.gr && m.gr > 9);
  assert.ok(m.outPeak < m.inPeak && m.outPeak >= gainComputer(db(0.5), -20, 4, 0) - 1e-3);
  const m2 = c.takeMeters();
  assert.equal(m2.inPeak, -Infinity);
});

test('sanitizeParams snaps stepped values and replaces garbage', () => {
  const { params, fixed } = sanitizeParams({ ...defaultParams(), ratio: 3.9, attack: 2.5, release: 0.5, threshold: -99, mix: NaN });
  assert.equal(params.ratio, 4);
  assert.equal(params.attack, 3);
  assert.ok([0.4, 0.6].includes(params.release));
  assert.equal(params.threshold, -40);
  assert.equal(params.mix, 100);
  assert.deepEqual(new Set(fixed), new Set(['ratio', 'attack', 'release', 'threshold', 'mix']));
  assert.deepEqual(sanitizeParams(defaultParams()).fixed, []);
  assert.deepEqual(sanitizeParams(null).params, defaultParams());
});
