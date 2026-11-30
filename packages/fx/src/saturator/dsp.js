// Saturator DSP: static waveshaping curves with first-order antiderivative
// antialiasing (ADAA), pre/de-emphasis tone tilt, operating-point bias, dry/wet
// mix, DC blocker and an optional output soft clip. Pure JS, no DOM or worklet
// globals, so it runs unchanged in the AudioWorklet and in Node tests.
//
// ADAA (Parker, Zavalishin & Le Bihan, "Reducing the Aliasing of Nonlinear
// Waveshaping Using Continuous-Time Convolution", DAFx-16; Bilbao, Esqueda,
// Parker & Välimäki, "Antiderivative Antialiasing for Memoryless Nonlinearities",
// IEEE SPL 2017): the input is treated as linearly interpolated between samples
// and the nonlinearity's output is averaged over each sample interval, i.e.
//   y[n] = (F(x[n]) - F(x[n-1])) / (x[n] - x[n-1]),   F' = f,
// which band-limits the continuous-time products with a rectangular kernel
// before sampling. When x[n] ~ x[n-1] the quotient is ill-conditioned and the
// O(dx^2)-accurate midpoint value f((x[n] + x[n-1]) / 2) is used instead.
//
// For a linear f the quotient reduces to (x[n] + x[n-1]) / 2: a half-sample delay
// with a cos(pi f / fs) high-frequency droop. The dry path gets the identical
// 2-tap average so the mix cannot comb, and a fixed first-order IIR after the mix
// partly restores the top octave. Its Nyquist gain is capped, because a full
// inverse would re-amplify the aliasing the kernel just removed.

export const CURVES = [
  { id: 'analog', name: 'Analog Clip' },
  { id: 'softsine', name: 'Soft Sine' },
  { id: 'medium', name: 'Medium Curve' },
  { id: 'hard', name: 'Hard Curve' },
  { id: 'fold', name: 'Sinoid Fold' },
  { id: 'digital', name: 'Digital Clip' },
];

export const PARAM_RANGES = {
  drive: { min: -6, max: 36 }, // dB
  bias: { min: 0, max: 100 }, // % of BIAS_MAX operating-point offset
  colour: { min: -100, max: 100 }, // % of +-COLOUR_DB tilt into the shaper
  output: { min: -36, max: 0 }, // dB, wet path
  mix: { min: 0, max: 100 }, // % wet
};

export function defaultParams() {
  return { curve: 'medium', drive: 5, bias: 20, colour: 15, output: -3, mix: 100, dc: true, softClip: false };
}

const HALF_PI = Math.PI / 2;
const LN2 = Math.LN2;
const KNEE_ANALOG = 0.15; // quadratic knee half-width: linear to 0.85, flat from 1.15
const KNEE_HARD = 0.45; // linear to 0.55, flat from 1.45
const KNEE_OUT = 0.25; // output soft clip: transparent below 0.75
const BIAS_MAX = 0.5;
const COLOUR_DB = 6; // tilt gain at each extreme, so +-12 dB high/low ratio
const COLOUR_PIVOT_HZ = 1000;
const DC_HZ = 5;
const SMOOTH_MS = 20;
const FADE_MS = 20; // curve-type crossfade
const EPS = 1e-6; // ADAA ill-conditioning threshold on |x[n] - x[n-1]| (double precision)
// Droop compensation (1 + RHO) / (1 + RHO z^-1): unity at DC, (1+RHO)/(1-RHO) at Nyquist.
export const COMP_RHO = 0.5;
// Group delay at DC: +0.5 from the 2-tap kernel, -RHO/(1+RHO) from the compensator.
export const LATENCY_SAMPLES = 0.5 - COMP_RHO / (1 + COMP_RHO);

export const curveIndex = (id) => {
  const i = CURVES.findIndex((c) => c.id === id);
  return i < 0 ? 2 : i;
};

function knee(x, k) {
  const u = x < 0 ? -x : x;
  const a = 1 - k;
  if (u <= a) return x;
  if (u >= 1 + k) return x < 0 ? -1 : 1;
  const d = u - a;
  const v = u - (d * d) / (4 * k);
  return x < 0 ? -v : v;
}

function kneeAD(x, k) {
  const u = x < 0 ? -x : x;
  const a = 1 - k;
  const c = 1 + k;
  if (u <= a) return 0.5 * u * u;
  if (u < c) {
    const d = u - a;
    return 0.5 * u * u - (d * d * d) / (12 * k);
  }
  return 0.5 * c * c - (2 * k * k) / 3 + (u - c);
}

/** Static curve f(x) for curve index c. All curves are odd, unity slope at 0, |f| <= 1. */
export function shape(c, x) {
  switch (c) {
    case 0:
      return knee(x, KNEE_ANALOG);
    case 1:
      return x >= HALF_PI ? 1 : x <= -HALF_PI ? -1 : Math.sin(x);
    case 2:
      return Math.tanh(x);
    case 3:
      return knee(x, KNEE_HARD);
    case 4:
      return Math.sin(x);
    default:
      return x > 1 ? 1 : x < -1 ? -1 : x;
  }
}

/** Closed-form antiderivative F(x) with F(0) = 0 (even functions). */
export function antiderivative(c, x) {
  const u = x < 0 ? -x : x;
  switch (c) {
    case 0:
      return kneeAD(x, KNEE_ANALOG);
    case 1: {
      if (u >= HALF_PI) return 1 + (u - HALF_PI);
      const s = Math.sin(0.5 * u); // 1 - cos u, without cancellation near 0
      return 2 * s * s;
    }
    case 2:
      return u + Math.log1p(Math.exp(-2 * u)) - LN2; // log cosh, overflow-free
    case 3:
      return kneeAD(x, KNEE_HARD);
    case 4: {
      const s = Math.sin(0.5 * x);
      return 2 * s * s;
    }
    default:
      return u <= 1 ? 0.5 * u * u : u - 0.5;
  }
}

/** One first-order ADAA output given current/previous input and their antiderivatives. */
export function adaaStep(c, x, x1, Fx, Fx1) {
  const d = x - x1;
  if (d > EPS || d < -EPS) return (Fx - Fx1) / d;
  return shape(c, 0.5 * (x + x1));
}

export const dbToGain = (db) => Math.pow(10, db / 20);
const biasOf = (p) => (BIAS_MAX * clamp(p, 0, 100)) / 100;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

/**
 * Static input -> wet output curve the UI draws: drive and bias applied, bias
 * offset removed, output gain and tone tilt excluded (tilt is unity at the pivot).
 */
export function transfer(params, x) {
  const c = curveIndex(params.curve);
  const g = dbToGain(clamp(num(params.drive, 0), PARAM_RANGES.drive.min, PARAM_RANGES.drive.max));
  const b = biasOf(num(params.bias, 0));
  return shape(c, g * x + b) - shape(c, b);
}

/** Output soft clip (naive: it only engages on overs and is meant as a safety stage). */
export function softClip(x) {
  return knee(x, KNEE_OUT);
}

class Channel {
  constructor() {
    this.reset();
  }
  reset() {
    this.x1 = 0; // previous shaper input
    this.F1 = 0; // F(x1) for the current curve
    this.F1b = 0; // F(x1) for the curve being faded out
    this.dry1 = 0;
    this.pre = 0; // emphasis filter states (TDF-II)
    this.de = 0;
    this.comp = 0; // compensator output history
    this.dcx = 0;
    this.dcy = 0;
  }
}

export class Saturator {
  constructor(sampleRate, params = defaultParams()) {
    this.fs = sampleRate;
    this.alpha = 1 - Math.exp(-1 / ((SMOOTH_MS / 1000) * sampleRate));
    this.fadeLen = Math.max(1, Math.round((FADE_MS / 1000) * sampleRate));
    this.K = Math.tan((Math.PI * COLOUR_PIVOT_HZ) / sampleRate);
    this.R = 1 - (2 * Math.PI * DC_HZ) / sampleRate;
    this.L = new Channel();
    this.Rch = new Channel();
    this.curve = 2;
    this.prevCurve = 2;
    this.fade = 0; // samples left in the curve crossfade
    this.t = {};
    this.setParams(params);
    this.snap();
  }

  setParams(p) {
    const r = PARAM_RANGES;
    const c = curveIndex(p.curve);
    if (c !== this.curve) this.startFade(c);
    this.t.g = dbToGain(clamp(num(p.drive, 0), r.drive.min, r.drive.max));
    this.t.b = biasOf(num(p.bias, 0));
    this.t.a = dbToGain((COLOUR_DB * clamp(num(p.colour, 0), r.colour.min, r.colour.max)) / 100);
    this.t.out = dbToGain(clamp(num(p.output, 0), r.output.min, r.output.max));
    this.t.wet = clamp(num(p.mix, 100), 0, 100) / 100;
    this.t.dc = p.dc ? 1 : 0;
    this.t.sc = p.softClip ? 1 : 0;
  }

  /** Jump all smoothed values to their targets (construction and reset). */
  snap() {
    this.g = this.t.g;
    this.b = this.t.b;
    this.a = this.t.a;
    this.out = this.t.out;
    this.wet = this.t.wet;
    this.dc = this.t.dc;
    this.sc = this.t.sc;
    this.fade = 0;
    this.prevCurve = this.curve;
    this.coefs();
    this.primeChannels();
  }

  startFade(c) {
    this.prevCurve = this.curve;
    this.curve = c;
    this.fade = this.fadeLen;
    for (const ch of [this.L, this.Rch]) {
      ch.F1b = ch.F1;
      ch.F1 = antiderivative(c, ch.x1);
    }
  }

  reset() {
    this.L.reset();
    this.Rch.reset();
    this.snap();
  }

  // Start the shaper memory at the bias operating point so silence maps to silence.
  primeChannels() {
    const F = antiderivative(this.curve, this.b);
    for (const ch of [this.L, this.Rch]) {
      ch.x1 = this.b;
      ch.F1 = F;
      ch.F1b = F;
    }
  }

  // Tilt emphasis H(s') = (1 + a s') / (a (1 + s'/a)), s' = s / w_pivot: gain 1/a at DC,
  // a at HF, unity at the pivot. The de-emphasis is the same form with 1/a, the exact
  // inverse, so the shaper sees tilted input while the linear response stays flat.
  coefs() {
    const K = this.K;
    const a = this.a;
    let d0 = 1 + 1 / (a * K);
    this.pb0 = (1 + a / K) / a / d0;
    this.pb1 = (1 - a / K) / a / d0;
    this.pa1 = (1 - 1 / (a * K)) / d0;
    const ia = 1 / a;
    d0 = 1 + 1 / (ia * K);
    this.db0 = (1 + ia / K) / ia / d0;
    this.db1 = (1 - ia / K) / ia / d0;
    this.da1 = (1 - 1 / (ia * K)) / d0;
    this.aSet = a;
  }

  tick(ch, x, fb, fbPrev, mixFade) {
    const dry = 0.5 * (x + ch.dry1);
    ch.dry1 = x;

    const e = this.pb0 * x + ch.pre;
    ch.pre = this.pb1 * x - this.pa1 * e;

    const u = this.g * e + this.b;
    const c = this.curve;
    const Fu = antiderivative(c, u);
    let w = adaaStep(c, u, ch.x1, Fu, ch.F1) - fb;
    ch.F1 = Fu;
    if (mixFade < 1) {
      const cp = this.prevCurve;
      const Fp = antiderivative(cp, u);
      const wp = adaaStep(cp, u, ch.x1, Fp, ch.F1b) - fbPrev;
      ch.F1b = Fp;
      w = wp + (w - wp) * mixFade;
    }
    ch.x1 = u;

    const v = this.db0 * w + ch.de;
    ch.de = this.db1 * w - this.da1 * v;

    const m = dry + (v * this.out - dry) * this.wet;
    const y = (1 + COMP_RHO) * m - COMP_RHO * ch.comp;
    ch.comp = y;

    const hp = y - ch.dcx + this.R * ch.dcy;
    ch.dcx = y;
    ch.dcy = hp;
    const z = y + (hp - y) * this.dc;
    return this.sc > 0 ? z + (softClip(z) - z) * this.sc : z;
  }

  /**
   * Process n samples. inR may equal inL (mono source). Returns false when the
   * state went non-finite: the state is then reset and the block silenced.
   */
  process(inL, inR, outL, outR, n) {
    const t = this.t;
    const al = this.alpha;
    const L = this.L;
    const R = this.Rch;
    let acc = 0;
    let fb = shape(this.curve, this.b);
    let fbPrev = shape(this.prevCurve, this.b);
    for (let i = 0; i < n; i++) {
      const bOld = this.b;
      this.g += (t.g - this.g) * al;
      this.b += (t.b - this.b) * al;
      this.out += (t.out - this.out) * al;
      this.wet += (t.wet - this.wet) * al;
      this.dc += (t.dc - this.dc) * al;
      this.sc += (t.sc - this.sc) * al;
      if (this.a !== t.a) {
        this.a += (t.a - this.a) * al;
        if (Math.abs(this.a - t.a) < 1e-9) this.a = t.a;
        this.coefs();
      }
      let mixFade = 1;
      if (this.fade > 0) {
        mixFade = 1 - this.fade / this.fadeLen;
        this.fade--;
        if (this.b !== bOld) fbPrev = shape(this.prevCurve, this.b);
      }
      if (this.b !== bOld) fb = shape(this.curve, this.b);
      const yl = this.tick(L, inL[i], fb, fbPrev, mixFade);
      const yr = this.tick(R, inR[i], fb, fbPrev, mixFade);
      outL[i] = yl;
      outR[i] = yr;
      acc += yl + yr;
    }
    if (!Number.isFinite(acc) || !Number.isFinite(L.x1 + R.x1 + L.dcy + R.dcy + L.comp + R.comp)) {
      this.reset();
      outL.fill(0, 0, n);
      outR.fill(0, 0, n);
      return false;
    }
    flush(L);
    flush(R);
    // Exponential smoothers never land exactly; snap so idle blends cost nothing.
    if (Math.abs(this.g - t.g) < 1e-9) this.g = t.g;
    if (Math.abs(this.b - t.b) < 1e-9) this.b = t.b;
    if (Math.abs(this.out - t.out) < 1e-9) this.out = t.out;
    if (Math.abs(this.wet - t.wet) < 1e-9) this.wet = t.wet;
    if (Math.abs(this.dc - t.dc) < 1e-6) this.dc = t.dc;
    if (Math.abs(this.sc - t.sc) < 1e-6) this.sc = t.sc;
    return true;
  }
}

const TINY = 1e-20;
function flush(ch) {
  if (Math.abs(ch.pre) < TINY) ch.pre = 0;
  if (Math.abs(ch.de) < TINY) ch.de = 0;
  if (Math.abs(ch.comp) < TINY) ch.comp = 0;
  if (Math.abs(ch.dcy) < TINY) ch.dcy = 0;
  if (Math.abs(ch.dcx) < TINY) ch.dcx = 0;
  if (Math.abs(ch.x1) < TINY) {
    ch.x1 = 0;
    ch.F1 = 0;
    ch.F1b = 0;
  }
  if (Math.abs(ch.dry1) < TINY) ch.dry1 = 0;
}

/**
 * Coerce any (possibly partial or corrupt) params object into a complete, in-range
 * one: unknown curves and non-numbers fall back to the defaults, numbers are clamped.
 */
export function sanitizeParams(p) {
  const d = defaultParams();
  const src = p && typeof p === 'object' ? p : {};
  const out = { curve: CURVES.some((c) => c.id === src.curve) ? src.curve : d.curve };
  for (const k of ['drive', 'bias', 'colour', 'output', 'mix']) {
    const v = src[k];
    out[k] = typeof v === 'number' && Number.isFinite(v) ? clamp(v, PARAM_RANGES[k].min, PARAM_RANGES[k].max) : d[k];
  }
  out.dc = typeof src.dc === 'boolean' ? src.dc : d.dc;
  out.softClip = typeof src.softClip === 'boolean' ? src.softClip : d.softClip;
  return out;
}

/** Uniform descriptor: what the registry, the worklet processor and the offline runner use. */
export const device = Object.freeze({
  type: 'saturator',
  name: 'Saturator',
  defaultParams,
  sanitizeParams,
  latency: () => LATENCY_SAMPLES,
  soundParams: (p) => p,
  createDsp(sampleRate, params) {
    if (!(Number.isFinite(sampleRate) && sampleRate > 0)) throw new RangeError(`Saturator: invalid sampleRate ${sampleRate}`);
    const core = new Saturator(sampleRate, sanitizeParams(params));
    return {
      type: 'saturator',
      core,
      process: (inL, inR, outL, outR, n) => (core.process(inL, inR, outL, outR, n) ? 0 : 1),
      reset: () => core.reset(),
      setParams: (p) => core.setParams(sanitizeParams(p)),
    };
  },
});
