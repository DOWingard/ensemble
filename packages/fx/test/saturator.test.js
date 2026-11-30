import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CURVES, Saturator, shape, antiderivative, adaaStep, transfer, curveIndex, defaultParams, softClip, LATENCY_SAMPLES } from '../src/saturator/dsp.js';

const FS = 48000;
const flat = { curve: 'digital', drive: 0, bias: 0, colour: 0, output: 0, mix: 100, dc: false, softClip: false };

function run(params, input, inputR = input) {
  const s = new Saturator(FS, params);
  const n = input.length;
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  const ok = s.process(Float32Array.from(input), Float32Array.from(inputR), L, R, n);
  return { L, R, ok, s };
}

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < len / 2; k++) {
        const cr = Math.cos(ang * k);
        const ci = Math.sin(ang * k);
        const a = i + k;
        const b = a + len / 2;
        const vr = re[b] * cr - im[b] * ci;
        const vi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - vr;
        im[b] = im[a] - vi;
        re[a] += vr;
        im[a] += vi;
      }
    }
  }
}

// Coherent sine (integer cycles in N) so harmonics fall on exact bins and the
// aliased images of harmonics above Nyquist land on other bins.
const N = 1 << 15;
const K = 4095; // bin of the fundamental: 4095 * 48000 / 32768 = 5998.5 Hz

/** Non-harmonic (aliased) energy relative to harmonic energy, in dB, below limitHz. */
function aliasRatio(y, limitHz = FS / 2) {
  const re = Float64Array.from(y);
  const im = new Float64Array(N);
  fft(re, im);
  const lim = Math.floor((limitHz / FS) * N);
  let harm = 0;
  let alias = 0;
  for (let m = 1; m < N / 2; m++) {
    const pw = re[m] * re[m] + im[m] * im[m];
    if (m % K === 0) harm += pw;
    else if (m < lim) alias += pw;
  }
  return 10 * Math.log10(alias / harm);
}

const sine = (amp, bin, len, off = 0) => Float64Array.from({ length: len }, (_, n) => amp * Math.sin((2 * Math.PI * bin * (n + off)) / N));

test('curves: odd, bounded, unity slope at 0, match their definitions', () => {
  const xs = [];
  for (let x = -8; x <= 8; x += 0.01) xs.push(x);
  for (const { id } of CURVES) {
    const c = curveIndex(id);
    for (const x of xs) {
      const y = shape(c, x);
      assert.ok(Math.abs(y) <= 1 + 1e-12, `${id} bounded at ${x}`);
      assert.ok(Math.abs(y + shape(c, -x)) < 1e-12, `${id} odd at ${x}`);
    }
    const slope = (shape(c, 1e-6) - shape(c, -1e-6)) / 2e-6;
    assert.ok(Math.abs(slope - 1) < 1e-6, `${id} unity slope`);
  }
  const at = (id, x) => shape(curveIndex(id), x);
  for (const x of [0.3, 1, 2.5]) {
    assert.ok(Math.abs(at('medium', x) - Math.tanh(x)) < 1e-15);
    assert.ok(Math.abs(at('fold', x) - Math.sin(x)) < 1e-15);
  }
  assert.equal(at('fold', 3 * Math.PI / 2), -1); // folds back past the peak
  assert.equal(at('softsine', 3), 1);
  assert.ok(Math.abs(at('softsine', 1) - Math.sin(1)) < 1e-15);
  assert.equal(at('digital', 0.7), 0.7);
  assert.equal(at('digital', 1.3), 1);
  assert.equal(at('analog', 0.85), 0.85); // linear below the knee
  assert.ok(Math.abs(at('analog', 1) - (1 - 0.15 ** 2 / 0.6)) < 1e-15); // quadratic knee
  assert.equal(at('analog', 1.15), 1);
  assert.equal(at('hard', 0.55), 0.55);
  assert.equal(at('hard', 1.45), 1);
  // hardness ordering at x = 1: medium < soft sine < hard < analog < digital
  const h = ['medium', 'softsine', 'hard', 'analog', 'digital'].map((id) => at(id, 1));
  for (let i = 1; i < h.length; i++) assert.ok(h[i] > h[i - 1]);
});

test('antiderivatives: F(0) = 0, even, and dF/dx = f', () => {
  for (const { id } of CURVES) {
    const c = curveIndex(id);
    assert.equal(antiderivative(c, 0), 0);
    for (let x = -6; x <= 6; x += 0.037) {
      assert.ok(Math.abs(antiderivative(c, x) - antiderivative(c, -x)) < 1e-12, `${id} even`);
      const h = 1e-5;
      const d = (antiderivative(c, x + h) - antiderivative(c, x - h)) / (2 * h);
      assert.ok(Math.abs(d - shape(c, x)) < 1e-6, `${id} F' = f at ${x}: ${d} vs ${shape(c, x)}`);
    }
    // large inputs stay finite (36 dB drive on hot input)
    assert.ok(Number.isFinite(antiderivative(c, 1e4)));
  }
});

test('ADAA tracks the static curve (half-sample delayed) for slow inputs', () => {
  for (const { id } of CURVES) {
    const c = curveIndex(id);
    const g = 4;
    let x1 = 0;
    let F1 = 0;
    let maxErr = 0;
    for (let n = 0; n < FS / 10; n++) {
      const x = g * 0.9 * Math.sin((2 * Math.PI * 30 * n) / FS);
      const F = antiderivative(c, x);
      const y = adaaStep(c, x, x1, F, F1);
      if (n > 0) maxErr = Math.max(maxErr, Math.abs(y - shape(c, 0.5 * (x + x1))));
      x1 = x;
      F1 = F;
    }
    assert.ok(maxErr < 1e-3, `${id} max error ${maxErr}`);
  }
});

test('aliasing: ADAA device output is measurably cleaner than naive waveshaping', () => {
  const amp = 0.8;
  const warm = N;
  const x = sine(amp, K, warm + N);
  for (const { id } of CURVES) {
    const c = curveIndex(id);
    for (const drive of [12, 24]) {
      const g = 10 ** (drive / 20);
      const naive = new Float64Array(N);
      for (let n = 0; n < N; n++) naive[n] = shape(c, g * x[warm + n]);
      const { L } = run({ ...flat, curve: id, drive }, x);
      const y = L.subarray(warm);
      const below10k = aliasRatio(naive, 10000) - aliasRatio(y, 10000);
      const full = aliasRatio(naive) - aliasRatio(y);
      assert.ok(below10k > 15, `${id} @${drive} dB: alias < 10 kHz only ${below10k.toFixed(1)} dB lower`);
      assert.ok(full > 2, `${id} @${drive} dB: full-band alias only ${full.toFixed(1)} dB lower`);
    }
  }
});

test('ill-conditioned branch: constant input and tiny steps are stable', () => {
  for (const { id } of CURVES) {
    const c = curveIndex(id);
    for (const v of [0, 0.3, 1.0, 1.2, 1.5, 5, -2.2]) {
      const F = antiderivative(c, v);
      assert.ok(Math.abs(adaaStep(c, v, v, F, F) - shape(c, v)) < 1e-15);
      // steps straddling the switch threshold must agree with the midpoint value
      for (const d of [1e-14, 1e-9, 5e-7, 2e-6, 1e-5]) {
        const y = adaaStep(c, v + d, v, antiderivative(c, v + d), F);
        assert.ok(Number.isFinite(y));
        assert.ok(Math.abs(y - shape(c, v + d / 2)) < 1e-7, `${id} v=${v} d=${d}: ${y} vs ${shape(c, v + d / 2)}`);
      }
    }
    // a slow ramp in 1e-12 steps through the knee and a DC input through the device
    let x1 = 0.9;
    let F1 = antiderivative(c, x1);
    for (let i = 1; i < 2000; i++) {
      const x = 0.9 + i * 1e-12;
      const F = antiderivative(c, x);
      const y = adaaStep(c, x, x1, F, F1);
      assert.ok(Math.abs(y - shape(c, x)) < 1e-9);
      x1 = x;
      F1 = F;
    }
    const { L, ok } = run({ ...flat, curve: id, drive: 30 }, new Float64Array(4800).fill(0.5));
    assert.ok(ok);
    assert.ok(L.every(Number.isFinite));
  }
});

test('DC filter removes the offset created by bias', () => {
  const n = FS * 2;
  const x = Float64Array.from({ length: n }, (_, i) => 0.7 * Math.sin((2 * Math.PI * 220 * i) / FS));
  const mean = (a) => a.subarray(FS).reduce((s, v) => s + v, 0) / FS;
  const off = run({ ...flat, curve: 'medium', drive: 12, bias: 100, dc: false }, x).L;
  const on = run({ ...flat, curve: 'medium', drive: 12, bias: 100, dc: true }, x).L;
  assert.ok(Math.abs(mean(off)) > 0.05, `bias should create DC, got ${mean(off)}`);
  assert.ok(Math.abs(mean(on)) < 1e-3, `DC left: ${mean(on)}`);
  // and bias on silence produces no offset at all
  const sil = run({ ...flat, curve: 'medium', drive: 12, bias: 100, dc: false }, new Float64Array(512)).L;
  assert.ok(sil.every((v) => v === 0));
});

test('dry/wet: 50 % wet on a linear region does not comb', () => {
  const noise = Float64Array.from({ length: N }, () => (Math.random() * 2 - 1) * 0.4);
  const d0 = run({ ...flat, mix: 0 }, noise).L;
  const d50 = run({ ...flat, mix: 50 }, noise).L;
  const d100 = run({ ...flat, mix: 100 }, noise).L;
  let e50 = 0;
  let e100 = 0;
  for (let i = 0; i < N; i++) {
    e50 = Math.max(e50, Math.abs(d50[i] - d0[i]));
    e100 = Math.max(e100, Math.abs(d100[i] - d0[i]));
  }
  assert.ok(e50 < 1e-6 && e100 < 1e-6, `wet/dry mismatch ${e50} ${e100}`);
  // tone tilt is inverted after the shaper, so it is transparent in the linear region
  const quiet = noise.map((v) => v * 0.25); // keep the +6 dB tilted peaks below the clip point
  const q0 = run({ ...flat, mix: 0 }, quiet).L;
  for (const colour of [-100, 100]) {
    const t = run({ ...flat, colour, mix: 100 }, quiet).L;
    let e = 0;
    for (let i = 0; i < N; i++) e = Math.max(e, Math.abs(t[i] - q0[i]));
    assert.ok(e < 1e-5, `colour ${colour} not transparent: ${e}`);
  }
});

test('linear passband: droop-compensated response and reported latency', () => {
  const imp = new Float64Array(N);
  imp[0] = 1;
  const h = run({ ...flat, mix: 0 }, imp).L;
  const re = Float64Array.from(h);
  const im = new Float64Array(N);
  fft(re, im);
  const mag = (hz) => {
    const m = Math.round((hz / FS) * N);
    return 20 * Math.log10(Math.hypot(re[m], im[m]));
  };
  assert.ok(Math.abs(mag(100)) < 0.01);
  assert.ok(Math.abs(mag(5000)) < 0.1, `5 kHz ${mag(5000)}`);
  assert.ok(Math.abs(mag(10000)) < 0.5, `10 kHz ${mag(10000)}`);
  assert.ok(mag(15000) > -1.5, `15 kHz ${mag(15000)}`);
  // group delay near DC from the phase slope
  const m = Math.round((200 / FS) * N);
  const gd = -Math.atan2(im[m], re[m]) / ((2 * Math.PI * m) / N);
  assert.ok(Math.abs(gd - LATENCY_SAMPLES) < 0.01, `group delay ${gd} vs ${LATENCY_SAMPLES}`);
});

test('silence in, silence out; NaN input resets state and recovers', () => {
  for (const { id } of CURVES) {
    const { L, ok } = run({ ...defaultParams(), curve: id, bias: 70 }, new Float64Array(1024));
    assert.ok(ok);
    assert.ok(L.every((v) => v === 0), `${id} not silent`);
  }
  const s = new Saturator(FS, defaultParams());
  const bad = new Float32Array(128).fill(0.2);
  bad[40] = NaN;
  const L = new Float32Array(128);
  const R = new Float32Array(128);
  assert.equal(s.process(bad, bad, L, R, 128), false);
  assert.ok(L.every((v) => v === 0) && R.every((v) => v === 0));
  const inf = new Float32Array(128).fill(Infinity);
  assert.equal(s.process(inf, inf, L, R, 128), false);
  const good = Float32Array.from({ length: 128 }, (_, i) => 0.3 * Math.sin(i / 5));
  assert.equal(s.process(good, good, L, R, 128), true);
  assert.ok(L.every(Number.isFinite) && L.some((v) => v !== 0));
});

test('parameter and curve changes are smoothed (no steps in the output)', () => {
  const s = new Saturator(FS, { ...flat, curve: 'softsine', drive: 0 });
  const n = 128;
  const x = new Float32Array(n).fill(0.5); // DC so any jump is a step in the output
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  for (let b = 0; b < 20; b++) s.process(x, x, L, R, n);
  let prev = L[n - 1];
  let maxJump = 0;
  const changes = [{ drive: 30 }, { curve: 'digital' }, { curve: 'fold' }, { output: -20 }, { mix: 0 }, { colour: 100 }];
  let p = { ...flat, curve: 'softsine', drive: 0 };
  for (const c of changes) {
    p = { ...p, ...c };
    s.setParams(p);
    for (let b = 0; b < 40; b++) {
      s.process(x, x, L, R, n);
      for (let i = 0; i < n; i++) {
        maxJump = Math.max(maxJump, Math.abs(L[i] - prev));
        prev = L[i];
      }
    }
  }
  assert.ok(maxJump < 0.02, `largest sample-to-sample step ${maxJump}`);
});

test('transfer() matches the processed static response; soft clip bounds the output', () => {
  const p = { ...flat, curve: 'hard', drive: 9, bias: 40 };
  for (const v of [-0.8, -0.2, 0.1, 0.6]) {
    const { L } = run(p, new Float64Array(9600).fill(v));
    assert.ok(Math.abs(L[9599] - transfer(p, v)) < 1e-6, `${v}: ${L[9599]} vs ${transfer(p, v)}`);
  }
  for (let x = -4; x <= 4; x += 0.01) assert.ok(Math.abs(softClip(x)) <= 1);
  const loud = Float64Array.from({ length: 4800 }, (_, i) => 3 * Math.sin(i / 7));
  const { L } = run({ ...flat, mix: 0, softClip: true }, loud);
  assert.ok(L.every((v) => Math.abs(v) <= 1 + 1e-6));
});
