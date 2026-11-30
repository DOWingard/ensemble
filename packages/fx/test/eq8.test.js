import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TYPES,
  NBANDS,
  Eq8,
  SpectrumAnalyser,
  bandResponseDb,
  designBand,
  defaultParams,
  responseDb,
  sanitizeParams,
} from '../src/eq8/dsp.js';

const SR = 48000;
const db1 = (band, f, sr = SR) => bandResponseDb(band, sr, [f], new Float64Array(1))[0];
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: got ${a.toFixed(4)}, want ${b.toFixed(4)} ±${tol}`);

/** Analog RBJ prototype magnitude in dB (the reference the matched design approximates). */
function analogDb(type, f0, g, Q, f) {
  const W = f / f0;
  const A = 10 ** (g / 40);
  const sA = Math.sqrt(A);
  const proto = {
    bell: [[1, A / Q, 1], [1, 1 / (A * Q), 1]],
    lowshelf: [[A * A, (A * sA) / Q, A], [1, sA / Q, A]],
    highshelf: [[A, (A * sA) / Q, A * A], [A, sA / Q, 1]],
  }[type];
  const m = (c) => (c[0] - c[2] * W * W) ** 2 + (c[1] * W) ** 2;
  return 10 * Math.log10(m(proto[0]) / m(proto[1]));
}

/** Bilinear (RBJ cookbook) peaking EQ magnitude, for the cramping comparison. */
function bilinearBellDb(f0, g, Q, f, sr) {
  const A = 10 ** (g / 40);
  const w0 = (2 * Math.PI * f0) / sr;
  const al = Math.sin(w0) / (2 * Q);
  const b = [1 + al * A, -2 * Math.cos(w0), 1 - al * A];
  const a = [1 + al / A, -2 * Math.cos(w0), 1 - al / A];
  const w = (2 * Math.PI * f) / sr;
  const mag = (c) => Math.hypot(c[0] + c[1] * Math.cos(w) + c[2] * Math.cos(2 * w), c[1] * Math.sin(w) + c[2] * Math.sin(2 * w));
  return 20 * Math.log10(mag(b) / mag(a));
}

function oneBand(band, extra = {}) {
  const p = defaultParams();
  p.bands = p.bands.map((b) => ({ ...b, on: false }));
  p.bands[0] = { on: true, gain: 0, q: Math.SQRT1_2, ...band };
  return { ...p, ...extra };
}

/** Steady-state gain in dB of the time-domain engine for a sine at f. */
function measureDb(params, f, sr = SR) {
  const eq = new Eq8(sr, params);
  const n = 128;
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  const settle = Math.ceil(sr * 1.0);
  const meas = Math.max(Math.ceil(sr * 0.2), Math.ceil((sr / f) * 40));
  let ph = 0;
  const dph = (2 * Math.PI * f) / sr;
  let sumIn = 0;
  let sumOut = 0;
  for (let t = 0; t < settle + meas; t += n) {
    for (let i = 0; i < n; i++) {
      L[i] = R[i] = 0.25 * Math.sin(ph);
      ph += dph;
    }
    const x = Float32Array.from(L);
    eq.process(L, R, n);
    if (t >= settle) for (let i = 0; i < n; i++) {
      sumIn += x[i] * x[i];
      sumOut += L[i] * L[i];
    }
  }
  return 10 * Math.log10(sumOut / sumIn);
}

test('bell: exact gain at centre, symmetric boost/cut', () => {
  for (const f of [40, 1000, 8000]) {
    near(db1({ type: 'bell', freq: f, gain: 12, q: 1 }, f), 12, 0.01, `bell +12 @${f}`);
    near(db1({ type: 'bell', freq: f, gain: -9, q: 4 }, f), -9, 0.01, `bell -9 @${f}`);
  }
  for (const f of [300, 3000]) {
    const up = db1({ type: 'bell', freq: 1000, gain: 6, q: 2 }, f);
    const dn = db1({ type: 'bell', freq: 1000, gain: -6, q: 2 }, f);
    near(up, -dn, 1e-9, 'cut is the mirror of boost');
  }
});

test('shelves: plateau and midpoint', () => {
  near(db1({ type: 'lowshelf', freq: 200, gain: 10, q: 0.7071 }, 10), 10, 0.1, 'low shelf plateau');
  near(db1({ type: 'lowshelf', freq: 200, gain: 10, q: 0.7071 }, 200), 5, 0.05, 'low shelf midpoint');
  near(db1({ type: 'lowshelf', freq: 200, gain: 10, q: 0.7071 }, 15000), 0, 0.05, 'low shelf passband');
  near(db1({ type: 'lowshelf', freq: 300, gain: -12, q: 0.7071 }, 10), -12, 0.1, 'low shelf cut plateau');
  near(db1({ type: 'highshelf', freq: 4000, gain: 8, q: 0.7071 }, 20), 0, 0.01, 'high shelf passband');
  near(db1({ type: 'highshelf', freq: 4000, gain: 8, q: 0.7071 }, 4000), 4, 0.05, 'high shelf midpoint');
  near(db1({ type: 'highshelf', freq: 2000, gain: 8, q: 0.7071 }, 22000), 8, 0.3, 'high shelf plateau');
  near(db1({ type: 'highshelf', freq: 2000, gain: -8, q: 0.7071 }, 22000), -8, 0.3, 'high shelf cut plateau');
});

test('notch: deep null at centre, transparent away from it', () => {
  for (const f of [60, 1000, 12000]) {
    assert.ok(db1({ type: 'notch', freq: f, q: 4 }, f) < -100, `notch depth @${f}`);
    assert.ok(db1({ type: 'notch', freq: f, q: 4 }, f / 4) > -0.1, 'notch passband below');
  }
  near(db1({ type: 'notch', freq: 1000, q: 4 }, 0), 0, 1e-9, 'notch unity at DC');
});

test('cuts: Butterworth -3 dB at cutoff and 12/48 dB per octave slopes', () => {
  for (const type of ['lc12', 'lc48']) near(db1({ type, freq: 100, q: Math.SQRT1_2 }, 100), -3.01, 0.02, `${type} -3 dB`);
  for (const type of ['hc12', 'hc48']) near(db1({ type, freq: 1000, q: Math.SQRT1_2 }, 1000), -3.01, 0.02, `${type} -3 dB`);
  const lc48 = { type: 'lc48', freq: 400, q: Math.SQRT1_2 };
  near(db1(lc48, 50) - db1(lc48, 25), 48, 0.5, 'lc48 slope');
  const hc48 = { type: 'hc48', freq: 500, q: Math.SQRT1_2 };
  near(db1(hc48, 2000) - db1(hc48, 4000), 48, 1, 'hc48 slope');
  const lc12 = { type: 'lc12', freq: 400, q: Math.SQRT1_2 };
  near(db1(lc12, 50) - db1(lc12, 25), 12, 0.1, 'lc12 slope');
  near(db1({ type: 'lc48', freq: 100, q: Math.SQRT1_2 }, 1000), 0, 0.01, 'lc48 passband');
  // Q above Butterworth adds a resonant peak near cutoff for both slopes.
  assert.ok(db1({ type: 'lc12', freq: 100, q: 6 }, 100) > 14, 'lc12 resonance');
  assert.ok(db1({ type: 'hc48', freq: 1000, q: 6 }, 1000) > 14, 'hc48 resonance');
});

test('high-frequency bell is not cramped toward Nyquist', () => {
  const f0 = 18000;
  const b = { type: 'bell', freq: f0, gain: 12, q: 1 };
  near(db1(b, f0), 12, 0.01, 'peak at 18 kHz');
  // Above the centre the matched design follows the analog bell; bilinear collapses to 0 dB at Nyquist.
  for (const f of [20000, 22000, 23900]) near(db1(b, f), analogDb('bell', f0, 12, 1, f), 1, `analog shape @${f}`);
  assert.ok(bilinearBellDb(f0, 12, 1, 23900, SR) < 1, 'bilinear reference is cramped');
  assert.ok(db1(b, 23900) > 7.5, 'matched keeps the upper skirt');
  // Whole-band agreement for a 16 kHz bell and an air shelf.
  for (let f = 100; f < 23900; f *= 1.05) {
    near(db1({ type: 'bell', freq: 16000, gain: 6, q: 0.7071 }, f), analogDb('bell', 16000, 6, 0.7071, f), 0.75, `16k bell @${f.toFixed(0)}`);
    near(db1({ type: 'highshelf', freq: 12000, gain: 6, q: 0.7071 }, f), analogDb('highshelf', 12000, 6, 0.7071, f), 0.75, `12k shelf @${f.toFixed(0)}`);
  }
});

test('analytic response matches the time-domain filter', () => {
  const cases = [
    [{ type: 'bell', freq: 1000, gain: 9, q: 2 }, [300, 800, 1000, 1300, 5000]],
    [{ type: 'bell', freq: 17000, gain: -10, q: 1.5 }, [8000, 15000, 17000, 20000]],
    [{ type: 'lowshelf', freq: 150, gain: -8, q: 1 }, [40, 150, 600]],
    [{ type: 'highshelf', freq: 9000, gain: 7, q: 2 }, [3000, 7000, 9000, 15000]],
    [{ type: 'lc48', freq: 120, q: 2 }, [100, 120, 200, 1000]],
    [{ type: 'hc12', freq: 6000, q: 3 }, [1000, 6000, 9000]],
    [{ type: 'notch', freq: 2000, q: 2 }, [1000, 1800, 3000]],
  ];
  for (const [band, freqs] of cases) {
    for (const f of freqs) {
      const want = db1(band, f);
      const got = measureDb(oneBand(band), f);
      near(got, want, 0.05, `${band.type} ${band.freq} Hz measured @${f}`);
    }
  }
  // Scale and output gain are part of the processed response.
  const p = oneBand({ type: 'bell', freq: 1000, gain: 10, q: 1 }, { scale: 50, output: -3 });
  near(measureDb(p, 1000), 5 - 3, 0.05, 'scale 50 % + output -3 dB');
});

test('summed response adds enabled bands and skips disabled ones', () => {
  const p = defaultParams();
  p.bands[2] = { on: true, type: 'bell', freq: 1000, gain: 6, q: 1 };
  p.bands[3] = { on: true, type: 'bell', freq: 1000, gain: 3, q: 1 };
  p.bands[5] = { on: false, type: 'bell', freq: 1000, gain: 15, q: 1 };
  const out = responseDb(p, SR, [1000], new Float64Array(1));
  near(out[0], 9, 0.01, 'sum of two bells');
});

test('all designs have stable poles and finite coefficients', () => {
  const c = new Float64Array(40);
  for (const sr of [44100, 48000, 96000])
    for (const type of TYPES)
      for (let f = 10; f <= 22000; f *= 1.17)
        for (const q of [0.1, 0.3, 0.7071, 2, 6, 18])
          for (const g of [-30, -15, -3, 0, 3, 15, 30]) {
            const n = designBand(type, f, g, q, sr, c, 0);
            for (let s = 0; s < n; s++) {
              const o = s * 10;
              for (let j = 0; j < 10; j++) assert.ok(Number.isFinite(c[o + j]), `${type} f=${f} q=${q} g=${g} coef ${j}`);
              const a1 = c[o + 3];
              const a2 = c[o + 4];
              assert.ok(a2 < 1 && Math.abs(a1) < 1 + a2, `${type} f=${f} q=${q} g=${g} unstable: a1=${a1} a2=${a2}`);
              assert.ok(c[o + 5] > 0 && c[o + 6] > 0, `${type} SVF g,k > 0`);
            }
          }
});

test('stable under rapid parameter sweeps and type changes', () => {
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  const p = defaultParams();
  p.bands.forEach((b) => (b.on = true));
  const eq = new Eq8(SR, p);
  const n = 128;
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  let peak = 0;
  for (let blk = 0; blk < (SR * 3) / n; blk++) {
    for (let i = 0; i < n; i++) {
      L[i] = rnd() * 2 - 1;
      R[i] = rnd() * 2 - 1;
    }
    if (blk % 2 === 0) {
      for (const b of p.bands) {
        b.freq = 10 * Math.pow(2200, rnd());
        b.q = 0.1 * Math.pow(180, rnd());
        b.gain = rnd() * 30 - 15;
        if (rnd() < 0.1) b.type = TYPES[Math.floor(rnd() * TYPES.length)];
        if (rnd() < 0.05) b.on = !b.on;
      }
      p.scale = rnd() < 0.5 ? 100 : 200;
      eq.setParams(p);
    }
    assert.ok(eq.process(L, R, n), `NaN reset at block ${blk}`);
    for (let i = 0; i < n; i++) {
      assert.ok(Number.isFinite(L[i]) && Number.isFinite(R[i]), `non-finite output at block ${blk}`);
      peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
    }
  }
  assert.equal(eq.nanResets, 0);
  assert.ok(peak < 1e4, `bounded output (peak ${peak})`);
});

test('disabled bands are bit-transparent; flat bells are transparent', () => {
  const p = defaultParams();
  p.bands.forEach((b) => (b.on = false));
  const eq = new Eq8(SR, p);
  const L = new Float32Array(128).map((_, i) => Math.sin(i * 0.3));
  const R = new Float32Array(128).map((_, i) => Math.cos(i * 0.1));
  const L0 = Float32Array.from(L);
  const R0 = Float32Array.from(R);
  eq.process(L, R, 128);
  assert.deepEqual(L, L0);
  assert.deepEqual(R, R0);

  const flat = defaultParams();
  flat.bands = flat.bands.map((b, i) => ({ on: true, type: i % 3 === 0 ? 'bell' : i % 3 === 1 ? 'lowshelf' : 'highshelf', freq: 100 * (i + 1) ** 2, gain: 0, q: 0.5 + i }));
  const eq2 = new Eq8(SR, flat);
  let err = 0;
  for (let blk = 0; blk < 50; blk++) {
    const x = new Float32Array(128).map(() => Math.random() * 2 - 1);
    const a = Float32Array.from(x);
    const b = Float32Array.from(x);
    eq2.process(a, b, 128);
    for (let i = 0; i < 128; i++) err = Math.max(err, Math.abs(a[i] - x[i]));
  }
  assert.ok(err < 1e-5, `flat EQ deviation ${err}`);
});

test('band toggle crossfades without a step', () => {
  const p = oneBand({ type: 'bell', freq: 1000, gain: 15, q: 1 });
  p.bands[0].on = false;
  const eq = new Eq8(SR, p);
  const n = 128;
  let prev = 0;
  let maxStep = 0;
  let ph = 0;
  for (let blk = 0; blk < 200; blk++) {
    if (blk === 100) {
      p.bands[0].on = true;
      eq.setParams(p);
    }
    const L = new Float32Array(n);
    for (let i = 0; i < n; i++) L[i] = 0.1 * Math.sin((ph += (2 * Math.PI * 1000) / SR));
    const R = Float32Array.from(L);
    eq.process(L, R, n);
    for (let i = 0; i < n; i++) {
      if (blk > 10) maxStep = Math.max(maxStep, Math.abs(L[i] - prev));
      prev = L[i];
    }
  }
  // Max slope of a 1 kHz sine at the boosted level (0.1 * 5.6) is ~0.074 per sample.
  assert.ok(maxStep < 0.08, `step ${maxStep}`);
});

test('parameter glide reaches the new target', () => {
  const p = oneBand({ type: 'bell', freq: 500, gain: 0, q: 1 });
  const eq = new Eq8(SR, p);
  p.bands[0] = { ...p.bands[0], freq: 2000, gain: 12 };
  eq.setParams(p);
  const L = new Float32Array(128);
  const R = new Float32Array(128);
  for (let i = 0; i < (SR * 0.5) / 128; i++) eq.process(L, R, 128);
  near(Math.exp(eq.cur[0]), 2000, 1e-9, 'freq settled');
  near(eq.cur[1], 12, 1e-12, 'gain settled');
});

test('NaN input resets state, outputs silence, then recovers', () => {
  const eq = new Eq8(SR, oneBand({ type: 'bell', freq: 1000, gain: 6, q: 1 }));
  const L = new Float32Array(128).fill(0.5);
  const R = new Float32Array(128).fill(0.5);
  L[7] = NaN;
  assert.equal(eq.process(L, R, 128), false);
  assert.ok(L.every((v) => v === 0) && R.every((v) => v === 0));
  assert.equal(eq.nanResets, 1);
  const L2 = new Float32Array(128).fill(0.5);
  const R2 = new Float32Array(128).fill(0.5);
  assert.equal(eq.process(L2, R2, 128), true);
  assert.ok(L2.every(Number.isFinite) && L2.some((v) => v !== 0));
});

test('NaN input with every band off is still muted', () => {
  const p = defaultParams();
  p.bands.forEach((b) => (b.on = false));
  const eq = new Eq8(SR, p);
  const L = new Float32Array(128).fill(0.5);
  const R = new Float32Array(128).fill(0.5);
  R[3] = Infinity;
  assert.equal(eq.process(L, R, 128), false);
  assert.ok(L.every((v) => v === 0) && R.every((v) => v === 0));
});

test('state decays to exact zero in silence (no denormals)', () => {
  const eq = new Eq8(SR, oneBand({ type: 'lc12', freq: 10, q: 18 }));
  const L = new Float32Array(128).fill(1);
  const R = new Float32Array(128).fill(1);
  eq.process(L, R, 128);
  const z = new Float32Array(128);
  for (let i = 0; i < (SR * 30) / 128; i++) eq.process(z.fill(0), new Float32Array(128), 128);
  assert.ok(eq.state.every((v) => v === 0 || Math.abs(v) > 1e-25));
});

test('sanitizeParams fills missing and clamps out-of-range values', () => {
  const p = sanitizeParams({ bands: [{ freq: 1e9, gain: -99, q: 0, type: 'bogus', on: 'yes' }], output: NaN, scale: 999 });
  assert.equal(p.bands.length, NBANDS);
  assert.equal(p.bands[0].freq, 22000);
  assert.equal(p.bands[0].gain, -15);
  assert.equal(p.bands[0].q, 0.1);
  assert.equal(p.bands[0].type, defaultParams().bands[0].type);
  assert.equal(p.output, 0);
  assert.equal(p.scale, 200);
  assert.deepEqual(sanitizeParams(defaultParams()), defaultParams());
});

test('spectrum analyser: full-scale sine reads ~0 dB in its band, pink-ish floor elsewhere', () => {
  const an = new SpectrumAnalyser(SR);
  const n = 128;
  const L = new Float32Array(n);
  let ph = 0;
  let frames = 0;
  for (let t = 0; t < SR; t += n) {
    for (let i = 0; i < n; i++) L[i] = Math.sin((ph += (2 * Math.PI * 1000) / SR));
    if (an.push(L, L, n)) frames++;
  }
  assert.ok(frames >= 40, `frame rate ${frames}/s`);
  const centre = (i) => an.fMin * Math.pow(2, (i + 0.5) / an.bandsPerOct);
  let best = -1;
  for (let i = 0; i < an.nBands; i++) if (best < 0 || an.spectrum[i] > an.spectrum[best]) best = i;
  near(centre(best), 1000, 40, 'peak band at 1 kHz');
  near(an.spectrum[best], 0, 1.5, 'sine level');
  const far = an.spectrum[Math.round(Math.log2(100 / an.fMin) * an.bandsPerOct)];
  assert.ok(far < -80, `leakage at 100 Hz ${far}`);
});
