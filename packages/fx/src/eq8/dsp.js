// EQ 8 signal processing: band design, the zero-latency filter engine, the
// analytic magnitude response drawn by the UI, and the spectrum analyser.
// Pure module: no DOM or worklet globals; the sample rate is always passed in.
//
// Filter design: "matched" second-order sections after M. Vicanek, "Matched
// Second Order Digital Filters" (2016). Poles are placed by impulse invariance
// (exact analog pole positions, no frequency warping), and the numerator is
// solved so the digital magnitude equals the analog prototype's magnitude at
// DC, at Nyquist and at the band's centre frequency. Unlike the bilinear
// transform this does not cramp bells and shelves near Nyquist (a +12 dB bell at
// 18 kHz keeps its analog shape instead of being pulled to 0 dB at 24 kHz).
// Bell and shelf cuts are built as the exact reciprocal of the matching boost
// (true of the RBJ prototypes), so a narrow cut is shaped by matched poles
// rather than by zeros that three magnitude points cannot place; shelves are
// designed from whichever sign keeps the poles at the lower corner frequency.
// High-pass sections keep Vicanek's double zero at DC (true 12 dB/oct) and
// match Nyquist; low-pass sections use the three-point match; a notch keeps its
// zeros exactly on the unit circle at the centre frequency.
//
// Topology: each biquad H(z) = (b0 + b1 z^-1 + b2 z^-2) / (1 + a1 z^-1 + a2 z^-2)
// is realised as A. Simper's (Cytomic) linear trapezoidal state-variable filter,
// "Solving the continuous SVF equations using trapezoidal integration and
// equivalent currents" (2013), with output mix m0*v0 + m1*v1 + m2*v2. Any stable
// pole pair maps to SVF (g, k) and any numerator to (m0, m1, m2), so the matched
// response is reproduced exactly while keeping the SVF's property that its
// states stay bounded and meaningful when coefficients change every few samples
// (direct-form biquads can blow up or zipper under the same modulation).
// Derivation of the mapping, with D(z) the SVF denominator:
//   1 + a1 + a2 = 4 g^2 / a0,  1 - a1 + a2 = 4 / a0,  1 - a2 = 2 g k / a0,
//   a0 = 1 + g k + g^2  =>  g = sqrt((1+a1+a2)/(1-a1+a2)), k = 2(1-a2)/((1-a1+a2) g)
//   m0 = H(-1), m0 + m2 = H(1), m1 = 2 (b0 - b2) / ((1-a1+a2) g) - m0 k.
// The engine is causal IIR only, so latency is 0 samples.

export const TYPES = ['lc48', 'lc12', 'lowshelf', 'bell', 'notch', 'highshelf', 'hc12', 'hc48'];
export const TYPE_NAMES = {
  lc48: 'Low cut 48 dB/oct',
  lc12: 'Low cut 12 dB/oct',
  lowshelf: 'Low shelf',
  bell: 'Bell',
  notch: 'Notch',
  highshelf: 'High shelf',
  hc12: 'High cut 12 dB/oct',
  hc48: 'High cut 48 dB/oct',
};
export const NBANDS = 8;
export const FREQ_MIN = 10;
export const FREQ_MAX = 22000;
export const GAIN_MAX = 15;
export const Q_MIN = 0.1;
export const Q_MAX = 18;
export const OUT_MIN = -24;
export const OUT_MAX = 24;
export const SCALE_MIN = -100;
export const SCALE_MAX = 200;
export const MAX_SECTIONS = 4;
const SQRT1_2 = Math.SQRT1_2;
// Q of the four sections of an 8th-order Butterworth: 1 / (2 cos((2k-1) pi / 16)).
const BUTTER8_Q = [1, 3, 5, 7].map((m) => 1 / (2 * Math.cos((m * Math.PI) / 16)));
// Impulse-invariant poles fold back above Nyquist; keep pole frequencies just below it.
const W_POLE_MAX = 0.97 * Math.PI;
// Third matching point; above this it nearly coincides with Nyquist and the solve degenerates.
const W_MATCH_MAX = 0.9 * Math.PI;

export const hasGain = (type) => type === 'lowshelf' || type === 'bell' || type === 'highshelf';

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const num = (v, def) => (typeof v === 'number' && Number.isFinite(v) ? v : def);

const DEFAULT_BANDS = [
  { on: false, type: 'lc48', freq: 80, gain: 0, q: SQRT1_2 },
  { on: true, type: 'lowshelf', freq: 150, gain: 0, q: SQRT1_2 },
  { on: true, type: 'bell', freq: 400, gain: 0, q: SQRT1_2 },
  { on: true, type: 'bell', freq: 2500, gain: 0, q: SQRT1_2 },
  { on: true, type: 'highshelf', freq: 10000, gain: 0, q: SQRT1_2 },
  { on: false, type: 'bell', freq: 5000, gain: 0, q: 2 },
  { on: false, type: 'notch', freq: 7500, gain: 0, q: 4 },
  { on: false, type: 'hc12', freq: 18000, gain: 0, q: SQRT1_2 },
];

export function defaultParams() {
  return { bands: DEFAULT_BANDS.map((b) => ({ ...b })), output: 0, scale: 100, analyzer: true };
}

/** Coerce any (possibly partial or corrupt) params object into a complete, in-range one. */
export function sanitizeParams(p) {
  const d = defaultParams();
  const src = p && typeof p === 'object' ? p : {};
  const bands = Array.isArray(src.bands) ? src.bands : [];
  return {
    bands: d.bands.map((db, i) => {
      const b = bands[i] && typeof bands[i] === 'object' ? bands[i] : {};
      return {
        on: typeof b.on === 'boolean' ? b.on : db.on,
        type: TYPES.includes(b.type) ? b.type : db.type,
        freq: clamp(num(b.freq, db.freq), FREQ_MIN, FREQ_MAX),
        gain: clamp(num(b.gain, db.gain), -GAIN_MAX, GAIN_MAX),
        q: clamp(num(b.q, db.q), Q_MIN, Q_MAX),
      };
    }),
    output: clamp(num(src.output, d.output), OUT_MIN, OUT_MAX),
    scale: clamp(num(src.scale, d.scale), SCALE_MIN, SCALE_MAX),
    analyzer: typeof src.analyzer === 'boolean' ? src.analyzer : d.analyzer,
  };
}

// ---------------------------------------------------------------------------
// Design

/** |H(jW)|^2 of the analog section (n0 + n1 s + n2 s^2) / (d0 + d1 s + d2 s^2). */
function analogMag2(n0, n1, n2, d0, d1, d2, W) {
  const W2 = W * W;
  const nr = n0 - n2 * W2;
  const ni = n1 * W;
  const dr = d0 - d2 * W2;
  const di = d1 * W;
  return (nr * nr + ni * ni) / (dr * dr + di * di);
}

// Scratch for pole computation (module-level so design never allocates).
const P = { a1: 0, a2: 0, p0: 0, p1: 0, oneMinusA2: 0 };

/**
 * Impulse-invariant poles of s^2 + (w/Q) s + w^2 at w rad/sample. Fills P with
 * a1, a2 and p0 = 1+a1+a2, p1 = 1-a1+a2, 1-a2 computed without cancellation
 * (which matters for 10 Hz high-Q bands).
 */
function poles(w, Q) {
  w = Math.min(w, W_POLE_MAX);
  const q = 1 / (2 * Q);
  if (q < 1) {
    const r = Math.exp(-q * w);
    const th = w * Math.sqrt(1 - q * q);
    const s = Math.sin(th / 2);
    const s2 = 4 * r * s * s;
    const omr = -Math.expm1(-q * w);
    P.a1 = -2 * r * Math.cos(th);
    P.a2 = r * r;
    P.p0 = omr * omr + s2;
    P.p1 = (1 + r) * (1 + r) - s2;
  } else {
    const sq = Math.sqrt(q * q - 1);
    const slow = w / (q + sq); // = (q - sq) w without cancellation
    const fast = (q + sq) * w;
    const e1 = Math.exp(-slow);
    const e2 = Math.exp(-fast);
    P.a1 = -(e1 + e2);
    P.a2 = e1 * e2;
    P.p0 = Math.expm1(-slow) * Math.expm1(-fast);
    P.p1 = (1 + e1) * (1 + e2);
  }
  P.oneMinusA2 = -Math.expm1(-2 * q * w);
}

/**
 * Write one section into c at offset o: [b0, b1, b2, a1, a2, g, k, m0, m1, m2]
 * (biquad for analysis, SVF for processing). The sums p0 = 1+a1+a2,
 * p1 = 1-a1+a2, oma2 = 1-a2 and bmb = b0-b2 are passed in so the SVF mapping
 * never recomputes them from rounded coefficients.
 */
function writeSection(c, o, b0, b1, b2, a1, a2, p0, p1, oma2, bmb) {
  const g = Math.sqrt(p0 / p1);
  const k = (2 * oma2) / (p1 * g);
  const m0 = (b0 - b1 + b2) / p1;
  c[o] = b0;
  c[o + 1] = b1;
  c[o + 2] = b2;
  c[o + 3] = a1;
  c[o + 4] = a2;
  c[o + 5] = g;
  c[o + 6] = k;
  c[o + 7] = m0;
  c[o + 8] = (2 * bmb) / (p1 * g) - m0 * k;
  c[o + 9] = (b0 + b1 + b2) / p0 - m0;
}

const writeOverPoles = (c, o, b0, b1, b2, bmb) => writeSection(c, o, b0, b1, b2, P.a1, P.a2, P.p0, P.p1, P.oneMinusA2, bmb);

/**
 * Section over the poles in P whose magnitude equals sqrt(T0) at DC, sqrt(Tpi)
 * at Nyquist and sqrt(Tm) at wm (T are squared analog magnitudes). Uses
 * |B(e^jw)|^2 = B0 cos^2(w/2) + B1 sin^2(w/2) + B2 sin^2(w) with
 * B0 = (b0+b1+b2)^2, B1 = (b0-b1+b2)^2, B2 = -4 b0 b2, then factors the
 * minimum-phase numerator. invert = true stores 1/H instead, which is how cuts
 * are made: an RBJ bell or shelf cut is exactly the reciprocal of the boost, so
 * the narrow feature of a cut comes from matched poles rather than from zeros
 * that three magnitude points cannot pin down.
 */
function matchedSection(c, o, T0, Tpi, Tm, wm, invert) {
  const { a2, p0, p1 } = P;
  const sm = Math.sin(wm / 2);
  const f1 = sm * sm;
  const f0 = 1 - f1;
  const f2 = 4 * f0 * f1;
  const Am = p0 * p0 * f0 + p1 * p1 * f1 - 4 * a2 * f2;
  const sB0 = Math.sqrt(T0) * p0;
  const sB1 = Math.sqrt(Tpi) * p1;
  const B2 = (Tm * Am - sB0 * sB0 * f0 - sB1 * sB1 * f1) / f2;
  const W = (sB0 + sB1) / 2;
  // W^2 + B2 < 0: no real numerator meets all three targets; take the closest
  // realisable one, keeping zeros strictly inside the circle so 1/H stays stable.
  const D = Math.sqrt(Math.max(W * W + B2, 1e-12 * W * W));
  const b0 = (W + D) / 2;
  const b1 = (sB0 - sB1) / 2;
  const b2 = W - b0;
  if (!invert) writeOverPoles(c, o, b0, b1, b2, D);
  else writeSection(c, o, 1 / b0, P.a1 / b0, a2 / b0, b1 / b0, b2 / b0, sB0 / b0, sB1 / b0, D / b0, P.oneMinusA2 / b0);
}

function lowpassSection(c, o, w0, Q, wm) {
  poles(w0, Q);
  const d1 = 1 / Q;
  matchedSection(c, o, 1, analogMag2(1, 0, 0, 1, d1, 1, Math.PI / w0), analogMag2(1, 0, 0, 1, d1, 1, wm / w0), wm, false);
}

// Vicanek's high-pass: double zero at DC (true 12 dB/oct), gain matched at Nyquist.
function highpassSection(c, o, w0, Q) {
  poles(w0, Q);
  const b = (Math.sqrt(analogMag2(0, 0, 1, 1, 1 / Q, 1, Math.PI / w0)) * P.p1) / 4;
  writeOverPoles(c, o, b, -2 * b, b, 0);
}

/**
 * Design one band. Writes up to 4 sections of 10 coefficients into c at offset o
 * and returns the number of sections. freq in Hz, gainDb already scaled.
 */
export function designBand(type, freq, gainDb, Q, sr, c, o = 0) {
  const w0 = (2 * Math.PI * clamp(freq, 1, sr * 0.5)) / sr;
  const W = Math.PI / w0; // analog frequency (normalised to w0) that lands on Nyquist
  const wm = Math.min(w0, W_MATCH_MAX);
  const Wm = wm / w0;
  switch (type) {
    case 'lc12':
      highpassSection(c, o, w0, Q);
      return 1;
    case 'hc12':
      lowpassSection(c, o, w0, Q, wm);
      return 1;
    case 'lc48':
    case 'hc48': {
      // Butterworth at Q = 1/sqrt2; Q scales the resonant section for a peaked knee.
      const res = Q / SQRT1_2;
      for (let s = 0; s < 4; s++) {
        const qs = s === 3 ? BUTTER8_Q[3] * res : BUTTER8_Q[s];
        if (type === 'lc48') highpassSection(c, o + s * 10, w0, qs);
        else lowpassSection(c, o + s * 10, w0, qs, wm);
      }
      return 4;
    }
    case 'notch': {
      poles(w0, Q);
      const sh = Math.sin(w0 / 2);
      const b = P.p0 / (4 * sh * sh); // unity at DC, zeros exactly at w0
      writeOverPoles(c, o, b, -2 * b * Math.cos(w0), b, 0);
      return 1;
    }
    case 'bell': {
      // RBJ peaking prototype (s^2 + s A/Q + 1) / (s^2 + s/(A Q) + 1), peak gain A^2, designed as a boost.
      const A = Math.pow(10, Math.abs(gainDb) / 40);
      poles(w0, Q * A);
      const n1 = A / Q;
      const d1 = 1 / (A * Q);
      matchedSection(c, o, 1, analogMag2(1, n1, 1, 1, d1, 1, W), analogMag2(1, n1, 1, 1, d1, 1, Wm), wm, gainDb < 0);
      return 1;
    }
    case 'lowshelf':
    case 'highshelf': {
      // RBJ shelves. The prototype is always the one whose poles sit at the lower
      // corner w0/sqrt(A) (below Nyquist even for a 22 kHz shelf): low-shelf boost
      // or high-shelf cut; the other sign is its reciprocal.
      //   low shelf  A (s^2 + (sqrtA/Q) s + A) / (A s^2 + (sqrtA/Q) s + 1)
      //   high shelf A (A s^2 + (sqrtA/Q) s + 1) / (s^2 + (sqrtA/Q) s + A)
      const low = type === 'lowshelf';
      const A = Math.pow(10, (low ? Math.abs(gainDb) : -Math.abs(gainDb)) / 40);
      const sA = Math.sqrt(A);
      poles(low ? w0 / sA : w0 * sA, Q);
      const n0 = low ? A * A : A;
      const n2 = low ? A : A * A;
      const n1 = (A * sA) / Q;
      const d0 = low ? 1 : A;
      const d2 = low ? A : 1;
      const d1 = sA / Q;
      const T0 = low ? A * A * A * A : 1;
      const Tpi = analogMag2(n0, n1, n2, d0, d1, d2, W);
      const Tm = analogMag2(n0, n1, n2, d0, d1, d2, Wm);
      matchedSection(c, o, T0, Tpi, Tm, wm, low ? gainDb < 0 : gainDb > 0);
      return 1;
    }
    default:
      return 0;
  }
}

// ---------------------------------------------------------------------------
// Analytic response

/** |H(e^{jw})|^2 of a section stored at c[o] in the designBand layout. */
export function sectionMag2(c, o, w) {
  const c1 = Math.cos(w);
  const s1 = Math.sin(w);
  const c2 = Math.cos(2 * w);
  const s2 = Math.sin(2 * w);
  const nr = c[o] + c[o + 1] * c1 + c[o + 2] * c2;
  const ni = -(c[o + 1] * s1 + c[o + 2] * s2);
  const dr = 1 + c[o + 3] * c1 + c[o + 4] * c2;
  const di = -(c[o + 3] * s1 + c[o + 4] * s2);
  return (nr * nr + ni * ni) / (dr * dr + di * di);
}

const tmpCoef = new Float64Array(MAX_SECTIONS * 10);

/** Response of one band in dB at each frequency of freqs (Hz). gainDb is the effective (scaled) gain. */
export function bandResponseDb(band, sr, freqs, out, gainDb = band.gain) {
  const n = designBand(band.type, band.freq, gainDb, band.q, sr, tmpCoef, 0);
  for (let i = 0; i < freqs.length; i++) {
    const w = (2 * Math.PI * Math.min(freqs[i], sr * 0.5)) / sr;
    let m2 = 1;
    for (let s = 0; s < n; s++) m2 *= sectionMag2(tmpCoef, s * 10, w);
    out[i] = 10 * Math.log10(Math.max(m2, 1e-30));
  }
  return out;
}

/** Summed response of all enabled bands in dB (output gain excluded). */
export function responseDb(params, sr, freqs, out) {
  const p = sanitizeParams(params);
  const tmp = new Float64Array(freqs.length);
  out.fill(0);
  for (const b of p.bands) {
    if (!b.on) continue;
    bandResponseDb(b, sr, freqs, tmp, (b.gain * p.scale) / 100);
    for (let i = 0; i < freqs.length; i++) out[i] += tmp[i];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Engine

const SUB = 16; // coefficient update interval in samples
const SMOOTH_S = 0.02; // parameter smoothing time constant
const FADE_S = 0.008; // band on/off and type-change crossfade
const DENORM = 1e-25;

/**
 * Stereo 8-band EQ. setParams() may be called at any time (not real-time safe:
 * it may allocate); process() never allocates. Parameters glide in log-frequency,
 * dB and log-Q, and coefficients are recomputed every 16 samples while gliding.
 * Toggling a band or changing its type crossfades it in/out so neither clicks.
 */
export class Eq8 {
  constructor(sr, params) {
    this.sr = sr;
    this.alpha = 1 - Math.exp(-SUB / (SMOOTH_S * sr));
    this.fadeStep = 1 / (FADE_S * sr);
    this.outAlpha = 1 - Math.exp(-1 / (SMOOTH_S * sr));
    const N = NBANDS;
    // Target and current design parameters: [logF, gainDb, logQ].
    this.tgt = new Float64Array(N * 3);
    this.cur = new Float64Array(N * 3);
    this.tgtType = new Array(N).fill('bell');
    this.curType = new Array(N).fill('bell');
    this.tgtOn = new Uint8Array(N);
    this.wet = new Float64Array(N); // crossfade position 0..1
    this.nsec = new Int32Array(N);
    this.dirty = new Uint8Array(N);
    this.coef = new Float64Array(N * MAX_SECTIONS * 10);
    // Per section: precomputed SVF terms [a1, a2, a3, m0, m1, m2].
    this.svf = new Float64Array(N * MAX_SECTIONS * 6);
    // Per section and channel: [ic1eq, ic2eq].
    this.state = new Float64Array(N * MAX_SECTIONS * 2 * 2);
    this.dry = [new Float64Array(SUB), new Float64Array(SUB)];
    this.chans = [null, null];
    this.outGain = 1;
    this.outTarget = 1;
    this.nanResets = 0;
    this.setParams(params, true);
  }

  setParams(params, snap = false) {
    const p = sanitizeParams(params);
    const scale = p.scale / 100;
    for (let b = 0; b < NBANDS; b++) {
      const band = p.bands[b];
      this.tgt[b * 3] = Math.log(band.freq);
      this.tgt[b * 3 + 1] = band.gain * scale;
      this.tgt[b * 3 + 2] = Math.log(band.q);
      this.tgtType[b] = band.type;
      this.tgtOn[b] = band.on ? 1 : 0;
      this.dirty[b] = 1;
      if (snap) this.snapBand(b, band.on ? 1 : 0);
    }
    this.outTarget = Math.pow(10, p.output / 20);
    if (snap) this.outGain = this.outTarget;
  }

  snapBand(b, wet) {
    this.curType[b] = this.tgtType[b];
    for (let j = 0; j < 3; j++) this.cur[b * 3 + j] = this.tgt[b * 3 + j];
    this.wet[b] = wet;
    this.state.fill(0, b * MAX_SECTIONS * 4, (b + 1) * MAX_SECTIONS * 4);
    this.design(b);
  }

  design(b) {
    const o = b * MAX_SECTIONS * 10;
    const c = this.coef;
    const n = designBand(this.curType[b], Math.exp(this.cur[b * 3]), this.cur[b * 3 + 1], Math.exp(this.cur[b * 3 + 2]), this.sr, c, o);
    this.nsec[b] = n;
    for (let s = 0; s < n; s++) {
      const co = o + s * 10;
      const so = (b * MAX_SECTIONS + s) * 6;
      const g = c[co + 5];
      const k = c[co + 6];
      const a1 = 1 / (1 + g * (g + k));
      this.svf[so] = a1;
      this.svf[so + 1] = g * a1;
      this.svf[so + 2] = g * g * a1;
      this.svf[so + 3] = c[co + 7];
      this.svf[so + 4] = c[co + 8];
      this.svf[so + 5] = c[co + 9];
    }
    this.dirty[b] = 0;
  }

  /** Advance band b's glide by one sub-block; redesign if anything moved. */
  glide(b) {
    const t = this.tgt;
    const c = this.cur;
    let moving = false;
    for (let j = b * 3; j < b * 3 + 3; j++) {
      const d = t[j] - c[j];
      if (d === 0) continue;
      // Thresholds: 0.0005 in ln-units is ~0.05 % in Hz / Q; 0.001 dB in gain.
      if ((j % 3 === 1 ? Math.abs(d) < 1e-3 : Math.abs(d) < 5e-4)) c[j] = t[j];
      else c[j] += d * this.alpha;
      moving = true;
    }
    if (moving || this.dirty[b]) this.design(b);
  }

  reset() {
    this.state.fill(0);
  }

  /** Filter L and R (Float32Array, length n) in place. Returns false if state was reset after NaN/Inf. */
  process(L, R, n) {
    const chans = this.chans;
    chans[0] = L;
    chans[1] = R;
    for (let s0 = 0; s0 < n; s0 += SUB) {
      const s1 = Math.min(n, s0 + SUB);
      for (let b = 0; b < NBANDS; b++) {
        if (this.wet[b] === 0) {
          const typeChange = this.curType[b] !== this.tgtType[b];
          if (!this.tgtOn[b] && !typeChange) continue; // disabled band: no work
          // Fully faded out: switch type / (re)enter from the target settings with zeroed state.
          this.snapBand(b, 0);
          if (!this.tgtOn[b]) continue;
        }
        this.glide(b);
        this.runBand(b, chans, s0, s1, this.tgtOn[b] && this.curType[b] === this.tgtType[b] ? 1 : 0);
      }
      // Output gain, smoothed per sample.
      let og = this.outGain;
      const ot = this.outTarget;
      if (og !== ot || ot !== 1) {
        const a = this.outAlpha;
        for (let i = s0; i < s1; i++) {
          og += (ot - og) * a;
          L[i] *= og;
          R[i] *= og;
        }
        if (Math.abs(og - ot) < 1e-6) og = ot;
        this.outGain = og;
      }
    }
    return this.guard(L, R, n);
  }

  runBand(b, chans, s0, s1, wantWet) {
    const ns = this.nsec[b];
    const svf = this.svf;
    const st = this.state;
    const w0 = this.wet[b];
    const fading = w0 !== wantWet || w0 !== 1;
    const step = wantWet > w0 ? this.fadeStep : -this.fadeStep;
    let wEnd = w0;
    for (let ch = 0; ch < 2; ch++) {
      const x = chans[ch];
      const dry = this.dry[ch];
      if (fading) for (let i = s0; i < s1; i++) dry[i - s0] = x[i];
      for (let s = 0; s < ns; s++) {
        const so = (b * MAX_SECTIONS + s) * 6;
        const a1 = svf[so], a2 = svf[so + 1], a3 = svf[so + 2];
        const m0 = svf[so + 3], m1 = svf[so + 4], m2 = svf[so + 5];
        const io = ((b * MAX_SECTIONS + s) * 2 + ch) * 2;
        let ic1 = st[io];
        let ic2 = st[io + 1];
        for (let i = s0; i < s1; i++) {
          const v0 = x[i];
          const v3 = v0 - ic2;
          const v1 = a1 * ic1 + a2 * v3;
          const v2 = ic2 + a2 * ic1 + a3 * v3;
          ic1 = 2 * v1 - ic1;
          ic2 = 2 * v2 - ic2;
          x[i] = m0 * v0 + m1 * v1 + m2 * v2;
        }
        st[io] = ic1;
        st[io + 1] = ic2;
      }
      if (fading) {
        let w = w0;
        for (let i = s0; i < s1; i++) {
          w += step;
          w = w < 0 ? 0 : w > 1 ? 1 : w;
          const d = dry[i - s0];
          x[i] = d + w * (x[i] - d);
        }
        wEnd = w;
      }
    }
    this.wet[b] = wEnd;
  }

  /** Flush denormal-range state; on NaN/Inf in state or output, zero both. */
  guard(L, R, n) {
    const st = this.state;
    let sum = 0;
    for (let i = 0; i < st.length; i++) {
      const v = st[i];
      sum += v;
      if (v < DENORM && v > -DENORM) st[i] = 0;
    }
    // Output too: a non-finite input passes straight through disabled bands.
    for (let i = 0; i < n; i++) sum += L[i] + R[i];
    if (Number.isFinite(sum) && Number.isFinite(this.outGain)) return true;
    st.fill(0);
    if (!Number.isFinite(this.outGain)) this.outGain = this.outTarget;
    L.fill(0, 0, n);
    R.fill(0, 0, n);
    this.nanResets++;
    return false;
  }
}

// ---------------------------------------------------------------------------
// Spectrum analyser

/**
 * Post-EQ spectrum: mono sum, Hann-windowed 8192-point FFT every 1024 samples
 * (87.5 % overlap), reduced to 1/24-octave bands holding the energy in each band
 * (so pink noise reads flat and a full-scale sine reads ~0 dB), smoothed with
 * fast rise / slow fall, in dB. All buffers are preallocated.
 */
export class SpectrumAnalyser {
  constructor(sr, { size = 8192, hop = 1024, fMin = FREQ_MIN, fMax = FREQ_MAX, bandsPerOct = 24, floorDb = -120 } = {}) {
    this.sr = sr;
    this.N = size;
    this.hop = hop;
    this.fMin = fMin;
    this.fMax = fMax;
    this.bandsPerOct = bandsPerOct;
    this.floorDb = floorDb;
    const N = size;
    this.ring = new Float64Array(N);
    this.pos = 0;
    this.since = 0;
    this.re = new Float64Array(N);
    this.im = new Float64Array(N);
    this.win = new Float64Array(N);
    let wsum2 = 0;
    for (let i = 0; i < N; i++) {
      this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
      wsum2 += this.win[i] * this.win[i];
    }
    this.norm = 4 / (N * wsum2);
    this.cosT = new Float64Array(N / 2);
    this.sinT = new Float64Array(N / 2);
    for (let i = 0; i < N / 2; i++) {
      this.cosT[i] = Math.cos((2 * Math.PI * i) / N);
      this.sinT[i] = -Math.sin((2 * Math.PI * i) / N);
    }
    this.rev = new Uint32Array(N);
    const bits = Math.log2(N);
    for (let i = 0; i < N; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    const nb = Math.ceil(Math.log2(fMax / fMin) * bandsPerOct);
    this.nBands = nb;
    this.k0 = new Int32Array(nb);
    this.k1 = new Int32Array(nb);
    this.kc = new Float64Array(nb);
    this.widthBins = new Float64Array(nb);
    const df = sr / N;
    for (let i = 0; i < nb; i++) {
      const lo = fMin * Math.pow(2, i / bandsPerOct);
      const hi = fMin * Math.pow(2, (i + 1) / bandsPerOct);
      this.k0[i] = Math.ceil(lo / df);
      this.k1[i] = Math.min(N / 2 - 1, Math.floor(hi / df - 1e-9));
      this.kc[i] = Math.sqrt(lo * hi) / df;
      this.widthBins[i] = (hi - lo) / df;
    }
    this.pow = new Float64Array(nb);
    this.spectrum = new Float32Array(nb).fill(floorDb);
  }

  reset() {
    this.ring.fill(0);
    this.pow.fill(0);
    this.spectrum.fill(this.floorDb);
    this.since = 0;
  }

  /** Feed n samples; returns true when a new spectrum frame is ready. */
  push(L, R, n) {
    let ready = false;
    const N = this.N;
    for (let i = 0; i < n; i++) {
      this.ring[this.pos] = 0.5 * (L[i] + R[i]);
      this.pos = (this.pos + 1) & (N - 1);
      if (++this.since >= this.hop) {
        this.since = 0;
        this.frame();
        ready = true;
      }
    }
    return ready;
  }

  frame() {
    const { N, re, im, win, ring, rev } = this;
    for (let i = 0; i < N; i++) {
      const j = rev[i];
      re[j] = ring[(this.pos + i) & (N - 1)] * win[i];
      im[j] = 0;
    }
    for (let size = 2; size <= N; size <<= 1) {
      const half = size >> 1;
      const tstep = N / size;
      for (let start = 0; start < N; start += size) {
        for (let k = 0; k < half; k++) {
          const wr = this.cosT[k * tstep];
          const wi = this.sinT[k * tstep];
          const a = start + k;
          const b = a + half;
          const xr = re[b] * wr - im[b] * wi;
          const xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr;
          im[b] = im[a] - xi;
          re[a] += xr;
          im[a] += xi;
        }
      }
    }
    // Bin powers (normalised so a sine's lobe sums to its amplitude squared) into re[].
    const norm = this.norm;
    for (let k = 0; k < N / 2; k++) re[k] = (re[k] * re[k] + im[k] * im[k]) * norm;
    const { k0, k1, kc, widthBins, pow, spectrum, floorDb } = this;
    for (let i = 0; i < this.nBands; i++) {
      let e = 0;
      if (k1[i] >= k0[i]) {
        for (let k = k0[i]; k <= k1[i]; k++) e += re[k];
      } else {
        // Band narrower than one bin: interpolate the bin power density at its centre.
        const x = kc[i];
        const ki = Math.min(N / 2 - 2, Math.floor(x));
        const t = x - ki;
        e = (re[ki] * (1 - t) + re[ki + 1] * t) * widthBins[i];
      }
      const pPrev = pow[i];
      const pNew = e > pPrev ? pPrev + 0.6 * (e - pPrev) : pPrev + 0.15 * (e - pPrev);
      pow[i] = pNew < 1e-30 ? 0 : pNew;
      const db = pNew > 0 ? 10 * Math.log10(pNew) : floorDb;
      spectrum[i] = db < floorDb ? floorDb : db;
    }
  }
}

// ---------------------------------------------------------------------------
// Uniform descriptor: what the registry, the worklet processor and the offline runner use.

export const device = Object.freeze({
  type: 'eq8',
  name: 'EQ 8',
  defaultParams,
  sanitizeParams,
  latency: () => 0,
  soundParams: (p) => {
    // The analyser is a display; it does not change the sound.
    const { analyzer, ...sound } = p;
    return sound;
  },
  createDsp(sampleRate, params) {
    if (!(Number.isFinite(sampleRate) && sampleRate > 0)) throw new RangeError(`EQ 8: invalid sampleRate ${sampleRate}`);
    const core = new Eq8(sampleRate, sanitizeParams(params));
    return {
      type: 'eq8',
      core,
      process(inL, inR, outL, outR, n) {
        // The engine filters in place. Copy R first: inR may be inL, which may be outL.
        if (outR !== inR) for (let i = 0; i < n; i++) outR[i] = inR[i];
        if (outL !== inL) for (let i = 0; i < n; i++) outL[i] = inL[i];
        return core.process(outL, outR, n) ? 0 : 1;
      },
      reset: () => core.reset(),
      setParams: (p) => core.setParams(sanitizeParams(p)),
    };
  },
});
