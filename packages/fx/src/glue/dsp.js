// Glue compressor DSP: feedforward, stereo-linked, zero-latency bus compressor.
//
// Structure (Giannoulis, Massberg & Reiss, "Digital Dynamic Range Compressor
// Design - A Tutorial and Analysis", JAES 60(6), 2012):
//   sidechain HPF -> linked peak level max(|L|,|R|) -> dB -> static gain computer
//   (soft knee, eq. 4) -> gain-reduction smoothing in the log domain with the
//   "smooth branching" peak detector (eq. 17). The paper recommends a log-domain
//   detector placed after the gain computer: attack/release then act on the gain
//   reduction itself, so time constants are level independent and release has no
//   attack-dependent lag (unlike the decoupled variant).
//
// Auto release models the dual-time-constant program-dependent release of classic
// bus compressors: a fast branch (set attack, fast release) runs in parallel with a
// slow branch that charges slowly from the static gain reduction, i.e. only while
// the signal is actually over the threshold. Output GR = max(fast, slow): an
// isolated transient barely charges the slow branch and recovers on the fast time
// constant, while sustained compression holds the slow branch up and recovers
// slowly, riding the average level instead of pumping between syllables or hits.
//
// Time constants follow the paper's convention alpha = exp(-1 / (tau * fs)): a step
// in gain reduction reaches 1 - 1/e (63 %) of its final value after tau.
//
// Sidechain HPF: 4th-order Butterworth (two RBJ-cookbook biquads, Q = 0.5412 and
// 1.3066) on the detector path only, so plosives and low end do not drive GR.

export const RATIOS = [2, 4, 10];
export const ATTACKS_MS = [0.01, 0.1, 0.3, 1, 3, 10, 30];
export const RELEASES_S = [0.1, 0.2, 0.4, 0.6, 0.8, 1.2];
export const SC_HPF_HZ = [0, 60, 80, 100, 120, 150, 200];
export const AUTO_RELEASE = { fast: 0.1, slowAttack: 0.4, slowRelease: 1.2 };
export const RANGE_OFF = 40; // range >= this means unlimited gain reduction
export const CLIP_KNEE = 0.7079457843841379; // -3 dBFS: soft clip is linear below
export const CLIP_CEIL = 0.9440608762859234; // -0.5 dBFS: asymptotic output ceiling
export const LIMITS = {
  threshold: [-40, 0],
  makeup: [0, 20],
  mix: [0, 100],
  knee: [0, 24],
  range: [1, RANGE_OFF],
  scHpf: [20, 500],
};

const DB = 20 / Math.LN10; // ln -> dB
const LN10_20 = Math.LN10 / 20; // dB -> ln
const SMOOTH_TAU = 0.02; // parameter smoothing time constant, s
const BW4_Q = [0.541196100146197, 1.3065629648763766];

export function defaultParams() {
  return {
    threshold: -18,
    ratio: 4,
    attack: 3,
    release: 'auto',
    makeup: 3,
    mix: 100,
    knee: 6,
    range: RANGE_OFF,
    scHpf: 100,
    softClip: false,
  };
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const toDb = (x) => (x > 1e-10 ? Math.log(x) * DB : -Infinity);
const near = (a, b) => (a > b ? a - b : b - a) < 1e-9;
const nearest = (list, v, log = false) => {
  let best = list[0];
  let bd = Infinity;
  for (const x of list) {
    const d = log ? Math.abs(Math.log(x) - Math.log(v)) : Math.abs(x - v);
    if (d < bd) (bd = d), (best = x);
  }
  return best;
};

/**
 * Validate and snap a params object. Returns { params, fixed } where fixed lists
 * keys that were missing or out of range and had to be replaced.
 */
export function sanitizeParams(p) {
  const d = defaultParams();
  const src = p && typeof p === 'object' ? p : {};
  const out = {};
  const fixed = [];
  const num = (k, fn) => {
    const v = src[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      if (v !== undefined) fixed.push(k);
      out[k] = d[k];
      return;
    }
    const s = fn(v);
    if (s !== v) fixed.push(k);
    out[k] = s;
  };
  for (const k of ['threshold', 'makeup', 'mix', 'knee', 'range']) num(k, (v) => clamp(v, ...LIMITS[k]));
  num('ratio', (v) => nearest(RATIOS, v));
  num('attack', (v) => (v > 0 ? nearest(ATTACKS_MS, v, true) : ATTACKS_MS[0]));
  num('scHpf', (v) => (v <= 0 ? 0 : clamp(v, ...LIMITS.scHpf)));
  if (src.release === 'auto') out.release = 'auto';
  else if (typeof src.release === 'number' && Number.isFinite(src.release) && src.release > 0) {
    out.release = nearest(RELEASES_S, src.release, true);
    if (out.release !== src.release) fixed.push('release');
  } else {
    if (src.release !== undefined) fixed.push('release');
    out.release = d.release;
  }
  if (typeof src.softClip === 'boolean') out.softClip = src.softClip;
  else {
    if (src.softClip !== undefined) fixed.push('softClip');
    out.softClip = d.softClip;
  }
  return { params: out, fixed };
}

/**
 * Static gain reduction (dB, >= 0) for input level xG (dB): Giannoulis eq. 4
 * rewritten as GR = xG - yG. slope = 1/R - 1 (<= 0), W = knee width in dB.
 */
export function staticGR(xG, T, slope, W) {
  const d2 = 2 * (xG - T);
  if (d2 <= -W) return 0;
  if (d2 >= W) return -slope * (xG - T);
  const t = xG - T + W / 2;
  return (-slope * t * t) / (2 * W);
}

/** Gain computer output level (dB) for input level xG, threshold T, ratio R, knee W. */
export function gainComputer(xG, T, R, W) {
  return xG - staticGR(xG, T, 1 / R - 1, W);
}

/** Cap gain reduction at `range` dB with a 2 dB quadratic knee (C1 continuous). */
export function limitGR(g, range) {
  if (range >= RANGE_OFF || g <= range - 1) return g;
  if (g >= range + 1) return range;
  const t = g - range + 1;
  return g - (t * t) / 4;
}

/** Output soft clipper: identity below CLIP_KNEE, tanh approach to CLIP_CEIL above. */
export function softClip(x) {
  const a = x < 0 ? -x : x;
  if (a <= CLIP_KNEE) return x;
  const w = CLIP_CEIL - CLIP_KNEE;
  const y = CLIP_KNEE + w * Math.tanh((a - CLIP_KNEE) / w);
  return x < 0 ? -y : y;
}

export const tauToAlpha = (tau, fs) => Math.exp(-1 / (tau * fs));

/** RBJ-cookbook high-pass biquad coefficients, normalised by a0: [b0, b1, b2, a1, a2]. */
export function hpfCoeffs(f, Q, fs) {
  const w0 = (2 * Math.PI * Math.min(f, fs * 0.45)) / fs;
  const c = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Q);
  const a0 = 1 + alpha;
  return [(1 + c) / 2 / a0, -(1 + c) / a0, (1 + c) / 2 / a0, (-2 * c) / a0, (1 - alpha) / a0];
}

export class GlueComp {
  constructor(sampleRate, params) {
    if (!(sampleRate > 0)) throw new Error(`GlueComp: invalid sampleRate ${sampleRate}`);
    this.fs = sampleRate;
    this.aSmooth = 1 - tauToAlpha(SMOOTH_TAU, sampleRate);
    this.aAutoFast = tauToAlpha(AUTO_RELEASE.fast, sampleRate);
    this.aSlowAtk = tauToAlpha(AUTO_RELEASE.slowAttack, sampleRate);
    this.aSlowRel = tauToAlpha(AUTO_RELEASE.slowRelease, sampleRate);
    this.hp = new Float64Array(10); // 2 stages x [b0 b1 b2 a1 a2]
    this.z = new Float64Array(8); // 2 channels x 2 stages x [z1 z2]
    this.hpOn = false;
    this.hpFreq = 0;
    this.meter = { gr: 0, grMax: 0, inPeak: -Infinity, outPeak: -Infinity, scPeak: -Infinity };
    this.lastFixed = this.setParams(params ?? defaultParams());
    this.reset();
  }

  /** Set new targets; continuous parameters glide per sample. Returns the sanitised keys. */
  setParams(p) {
    const { params, fixed } = sanitizeParams(p);
    const wasAuto = this.auto;
    this.params = params;
    this.tThr = params.threshold;
    this.tSlope = 1 / params.ratio - 1;
    this.tKnee = params.knee;
    this.tRange = params.range;
    this.tMakeup = Math.exp(params.makeup * LN10_20);
    this.tMix = params.mix / 100;
    this.tClip = params.softClip ? 1 : 0;
    this.aAtk = tauToAlpha(params.attack / 1000, this.fs);
    this.auto = params.release === 'auto';
    this.aRel = this.auto ? this.aAutoFast : tauToAlpha(params.release, this.fs);
    // Leaving auto: carry the held slow-branch GR into the single detector so the
    // gain does not jump.
    if (wasAuto && !this.auto && this.yS > this.yF) this.yF = this.yS;
    const f = params.scHpf;
    if (f > 0 && f !== this.hpFreq) {
      for (let s = 0; s < 2; s++) this.hp.set(hpfCoeffs(f, BW4_Q[s], this.fs), s * 5);
      if (!this.hpOn) this.z.fill(0);
    }
    this.hpOn = f > 0;
    this.hpFreq = f;
    return fixed;
  }

  /** Clear detector and filter state and snap smoothed parameters to their targets. */
  reset() {
    this.yF = 0;
    this.yS = 0;
    this.z.fill(0);
    this.thr = this.tThr;
    this.slope = this.tSlope;
    this.knee = this.tKnee;
    this.range = this.tRange;
    this.makeup = this.tMakeup;
    this.mix = this.tMix;
    this.clip = this.tClip;
    this.gr = 0;
    this.resetMeters();
  }

  resetMeters() {
    this.mInPk = 0;
    this.mOutPk = 0;
    this.mScPk = 0;
    this.mGrSum = 0;
    this.mGrMax = 0;
    this.mN = 0;
  }

  /** Fill and return the reusable meter snapshot (dB values) and start a new window. */
  takeMeters() {
    const m = this.meter;
    m.gr = this.mN ? this.mGrSum / this.mN : this.gr;
    m.grMax = this.mN ? this.mGrMax : this.gr;
    m.inPeak = toDb(this.mInPk);
    m.outPeak = toDb(this.mOutPk);
    m.scPeak = toDb(this.mScPk);
    this.resetMeters();
    return m;
  }

  /**
   * Process n samples. Input and output arrays may alias. Returns the number of
   * non-finite events (non-finite input samples zeroed, or a state reset); 0 normally.
   */
  process(inL, inR, outL, outR, n) {
    const k = this.aSmooth;
    const tThr = this.tThr, tSlope = this.tSlope, tKnee = this.tKnee, tRange = this.tRange;
    const tMakeup = this.tMakeup, tMix = this.tMix, tClip = this.tClip;
    const aA = this.aAtk, aR = this.aRel, aSA = this.aSlowAtk, aSR = this.aSlowRel;
    const auto = this.auto, hpOn = this.hpOn, hp = this.hp, z = this.z;
    const b00 = hp[0], b01 = hp[1], b02 = hp[2], a01 = hp[3], a02 = hp[4];
    const b10 = hp[5], b11 = hp[6], b12 = hp[7], a11 = hp[8], a12 = hp[9];
    let thr = this.thr, slope = this.slope, knee = this.knee, range = this.range;
    let makeup = this.makeup, mix = this.mix, clip = this.clip;
    let yF = this.yF, yS = this.yS, gr = this.gr;
    let inPk = this.mInPk, outPk = this.mOutPk, scPk = this.mScPk, grSum = this.mGrSum, grMax = this.mGrMax;
    let bad = 0;

    for (let i = 0; i < n; i++) {
      let l = inL[i];
      let r = inR[i];
      // x - x is NaN exactly when x is NaN or +/-Infinity.
      if (l - l !== 0) (l = 0), bad++;
      if (r - r !== 0) (r = 0), bad++;

      thr += (tThr - thr) * k;
      slope += (tSlope - slope) * k;
      knee += (tKnee - knee) * k;
      range += (tRange - range) * k;
      makeup += (tMakeup - makeup) * k;
      mix += (tMix - mix) * k;
      clip += (tClip - clip) * k;

      let dl = l;
      let dr = r;
      if (hpOn) {
        // Transposed direct form II, two cascaded stages per channel.
        let y = b00 * dl + z[0];
        z[0] = b01 * dl - a01 * y + z[1];
        z[1] = b02 * dl - a02 * y;
        dl = b10 * y + z[2];
        z[2] = b11 * y - a11 * dl + z[3];
        z[3] = b12 * y - a12 * dl;
        y = b00 * dr + z[4];
        z[4] = b01 * dr - a01 * y + z[5];
        z[5] = b02 * dr - a02 * y;
        dr = b10 * y + z[6];
        z[6] = b11 * y - a11 * dr + z[7];
        z[7] = b12 * y - a12 * dr;
      }
      const al = dl < 0 ? -dl : dl;
      const ar = dr < 0 ? -dr : dr;
      const lvl = al > ar ? al : ar;
      if (lvl > scPk) scPk = lvl;

      let target = 0;
      if (lvl > 1e-10) {
        const xG = Math.log(lvl) * DB;
        // Inline staticGR(): skip the common below-knee case cheaply.
        const d2 = 2 * (xG - thr);
        if (d2 > -knee) {
          if (d2 >= knee) target = -slope * (xG - thr);
          else {
            const t = xG - thr + knee / 2;
            target = (-slope * t * t) / (2 * knee);
          }
          if (range < RANGE_OFF) target = limitGR(target, range);
        }
      }

      // Smooth branching peak detector on gain reduction.
      yF = target > yF ? aA * yF + (1 - aA) * target : aR * yF + (1 - aR) * target;
      if (auto) {
        yS = target > yS ? aSA * yS + (1 - aSA) * target : aSR * yS + (1 - aSR) * target;
        gr = yF > yS ? yF : yS;
      } else {
        yS = yF;
        gr = yF;
      }

      const g = Math.exp(-gr * LN10_20) * makeup;
      const gain = 1 - mix + mix * g;
      let ol = l * gain;
      let or = r * gain;
      if (clip > 1e-6) {
        ol += clip * (softClip(ol) - ol);
        or += clip * (softClip(or) - or);
      }
      outL[i] = ol;
      outR[i] = or;

      const il = l < 0 ? -l : l;
      const ir = r < 0 ? -r : r;
      if (il > inPk) inPk = il;
      if (ir > inPk) inPk = ir;
      const pl = ol < 0 ? -ol : ol;
      const pr = or < 0 ? -or : or;
      if (pl > outPk) outPk = pl;
      if (pr > outPk) outPk = pr;
      grSum += gr;
      if (gr > grMax) grMax = gr;
    }

    // Snap settled glides (a glide towards 0 would otherwise end in subnormals) and
    // flush detector/filter state decaying towards the subnormal range.
    if (near(thr, tThr)) thr = tThr;
    if (near(slope, tSlope)) slope = tSlope;
    if (near(knee, tKnee)) knee = tKnee;
    if (near(range, tRange)) range = tRange;
    if (near(makeup, tMakeup)) makeup = tMakeup;
    if (near(mix, tMix)) mix = tMix;
    if (near(clip, tClip)) clip = tClip;
    if (yF < 1e-12) yF = 0;
    if (yS < 1e-12) yS = 0;
    for (let j = 0; j < 8; j++) if (z[j] < 1e-25 && z[j] > -1e-25) z[j] = 0;

    this.thr = thr;
    this.slope = slope;
    this.knee = knee;
    this.range = range;
    this.makeup = makeup;
    this.mix = mix;
    this.clip = clip;
    this.yF = yF;
    this.yS = yS;
    this.gr = gr;
    this.mInPk = inPk;
    this.mOutPk = outPk;
    this.mScPk = scPk;
    this.mGrSum = grSum;
    this.mGrMax = grMax;
    this.mN += n;

    const zs = z[0] + z[1] + z[2] + z[3] + z[4] + z[5] + z[6] + z[7];
    if (!Number.isFinite(yF + yS + gr + zs + thr + makeup + mix)) {
      this.reset();
      for (let i = 0; i < n; i++) (outL[i] = 0), (outR[i] = 0);
      bad++;
    }
    return bad;
  }
}

/** Uniform descriptor: what the registry, the worklet processor and the offline runner use. */
export const device = Object.freeze({
  type: 'glue',
  name: 'Glue Comp',
  defaultParams,
  sanitizeParams: (p) => sanitizeParams(p).params,
  latency: () => 0,
  soundParams: (p) => p,
  createDsp(sampleRate, params) {
    if (!(Number.isFinite(sampleRate) && sampleRate > 0)) throw new RangeError(`Glue Comp: invalid sampleRate ${sampleRate}`);
    const core = new GlueComp(sampleRate, params);
    return {
      type: 'glue',
      core,
      process: (inL, inR, outL, outR, n) => core.process(inL, inR, outL, outR, n),
      reset: () => core.reset(),
      setParams: (p) => {
        core.setParams(p);
      },
    };
  },
});
