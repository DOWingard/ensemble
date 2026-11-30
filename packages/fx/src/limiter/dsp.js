// Look-ahead peak limiter DSP: stereo-linked, instant attack, exponential release,
// a hard sample-peak ceiling. Pure JS, no DOM or worklet globals, so it runs in the
// AudioWorklet, in the offline runner and in Node tests alike.
//
// Per sample, with input gain g and ceiling C (both glide over 20 ms):
//   l, r = input * g;  p = max(|l|, |r|)
//   req  = p > C ? C / p : 1                    gain this sample needs
//   env  = min(req, env + (1 - env) * aRel)     instant attack, release toward 1
//   m    = min(env over the last W = L + 1 samples)
//   gn   = min(1, mean(m over the last W samples))
//   y    = delay_L(l, r) * gn, clamped to +-C
// Every m in the mean was taken over a window that contains the sample now leaving
// the delay line, so each m is at most that sample's `req`: the mean is too, and the
// output stays within the ceiling. The mean turns the min's steps into ramps of
// W samples, so the gain moves smoothly through the look-ahead time.
// Below the ceiling every term is exactly 1 and, at 0 dB gain, the output is the
// input delayed by L samples, bit for bit.

export const LOOKAHEADS_MS = [1, 5];
export const LIMITS = {
  gain: [0, 24],
  ceiling: [-24, 0],
  release: [1, 1000],
};

const DB = 20 / Math.LN10; // ln -> dB
const SMOOTH_TAU = 0.02; // gain and ceiling glide, s
const RESUM_EVERY = 4096; // re-add the running mean from scratch to stop rounding drift

export function defaultParams() {
  return { gain: 0, ceiling: -1, release: 100, lookahead: 5 };
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const toDb = (x) => (x > 1e-10 ? Math.log(x) * DB : -Infinity);
const dbToLin = (d) => Math.exp(d / DB);
const nearest = (list, v) => {
  let best = list[0];
  let bd = Infinity;
  for (const x of list) {
    const d = Math.abs(x - v);
    if (d < bd) (bd = d), (best = x);
  }
  return best;
};

/**
 * Validate and snap a params object. Returns { params, fixed } where fixed lists
 * keys that were present but invalid or out of range and had to be replaced.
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
  for (const k of Object.keys(LIMITS)) num(k, (v) => clamp(v, ...LIMITS[k]));
  num('lookahead', (v) => nearest(LOOKAHEADS_MS, v));
  return { params: out, fixed };
}

/** Look-ahead delay in whole samples for a (possibly unsnapped or missing) look-ahead in ms. */
export function lookaheadSamples(ms, sampleRate) {
  const v = typeof ms === 'number' && Number.isFinite(ms) ? nearest(LOOKAHEADS_MS, ms) : defaultParams().lookahead;
  return Math.round((v / 1000) * sampleRate);
}

export class Limiter {
  constructor(sampleRate, params) {
    if (!(Number.isFinite(sampleRate) && sampleRate > 0)) throw new RangeError(`Limiter: invalid sampleRate ${sampleRate}`);
    this.fs = sampleRate;
    this.aSmooth = 1 - Math.exp(-1 / (SMOOTH_TAU * sampleRate));
    // Buffers sized for the longest look-ahead so changing it never allocates.
    const maxL = lookaheadSamples(LOOKAHEADS_MS[LOOKAHEADS_MS.length - 1], sampleRate);
    this.cap = maxL + 1;
    this.ringL = new Float64Array(this.cap); // double, so the delayed sample is exactly what the gain produced
    this.ringR = new Float64Array(this.cap);
    this.dqVal = new Float64Array(this.cap + 1); // monotonic deque of (index, env) for the sliding minimum
    this.dqIdx = new Float64Array(this.cap + 1);
    this.meanBuf = new Float64Array(this.cap); // the last W minima
    this.meter = { inPeak: -Infinity, outPeak: -Infinity, gr: 0 };
    this.la = -1;
    this.lastFixed = this.setParams(params ?? defaultParams());
    this.reset();
  }

  /** Set new targets; gain and ceiling glide, a look-ahead change resets the signal state. Returns the sanitised keys. */
  setParams(p) {
    const { params, fixed } = sanitizeParams(p);
    this.params = params;
    this.tGain = dbToLin(params.gain);
    this.tCeil = dbToLin(params.ceiling);
    this.aRel = 1 - Math.exp(-1 / ((params.release / 1000) * this.fs));
    const la = lookaheadSamples(params.lookahead, this.fs);
    if (la !== this.la) {
      const first = this.la < 0;
      this.la = la;
      this.W = la + 1;
      // The windows and the delay line depend on the look-ahead: start them clean.
      if (!first) this.resetSignal();
    }
    return fixed;
  }

  /** Clear the delay line, envelope and windows (gain = 1); glides are left as they are. */
  resetSignal() {
    this.env = 1;
    this.w = 0;
    this.ringL.fill(0);
    this.ringR.fill(0);
    this.dqHead = 0;
    this.dqLen = 0;
    this.t = 0; // samples processed since the last reset; the deque's index clock
    this.meanBuf.fill(1);
    this.meanPos = 0;
    this.sum = this.W;
    this.sinceResum = 0;
    this.sinceDip = this.W; // samples since a minimum below 1 entered the mean window
    this.gn = 1;
  }

  /** Clear all signal state and snap gain and ceiling to their targets. */
  reset() {
    this.gain = this.tGain;
    this.ceil = this.tCeil;
    this.resetSignal();
    this.resetMeters();
  }

  resetMeters() {
    this.mInPk = 0;
    this.mOutPk = 0;
    this.mGnMin = Infinity;
  }

  /** Fill and return the reusable meter snapshot (dB) and start a new window. */
  takeMeters() {
    const m = this.meter;
    m.inPeak = toDb(this.mInPk);
    m.outPeak = toDb(this.mOutPk);
    const gn = this.mGnMin === Infinity ? this.gn : this.mGnMin;
    m.gr = gn >= 1 ? 0 : -toDb(gn);
    this.resetMeters();
    return m;
  }

  /**
   * Process n samples. Input and output arrays may alias (each input sample is read
   * before its output slot is written; outL must differ from outR). Returns the
   * number of non-finite events (input samples zeroed, or a state reset); 0 normally.
   */
  process(inL, inR, outL, outR, n) {
    const aS = this.aSmooth, aRel = this.aRel, tGain = this.tGain, tCeil = this.tCeil;
    const la = this.la, W = this.W, cap = this.cap;
    const ringL = this.ringL, ringR = this.ringR, dqVal = this.dqVal, dqIdx = this.dqIdx, meanBuf = this.meanBuf;
    const dqCap = dqVal.length;
    let gain = this.gain, ceil = this.ceil, env = this.env, w = this.w, t = this.t;
    let dqHead = this.dqHead, dqLen = this.dqLen, meanPos = this.meanPos, sum = this.sum;
    let sinceResum = this.sinceResum, sinceDip = this.sinceDip, gn = this.gn;
    let inPk = this.mInPk, outPk = this.mOutPk, gnMin = this.mGnMin;
    let bad = 0;

    for (let i = 0; i < n; i++) {
      let xl = inL[i];
      let xr = inR[i];
      // x - x is NaN exactly when x is NaN or +/-Infinity.
      if (xl - xl !== 0) (xl = 0), bad++;
      if (xr - xr !== 0) (xr = 0), bad++;
      const al = xl < 0 ? -xl : xl;
      const ar = xr < 0 ? -xr : xr;
      if (al > inPk) inPk = al;
      if (ar > inPk) inPk = ar;

      if (gain !== tGain) {
        gain += (tGain - gain) * aS;
        if ((gain > tGain ? gain - tGain : tGain - gain) < 1e-12) gain = tGain;
      }
      if (ceil !== tCeil) {
        ceil += (tCeil - ceil) * aS;
        if ((ceil > tCeil ? ceil - tCeil : tCeil - ceil) < 1e-12) ceil = tCeil;
      }
      const l = xl * gain;
      const r = xr * gain;
      const pl = l < 0 ? -l : l;
      const pr = r < 0 ? -r : r;
      const p = pl > pr ? pl : pr;
      const req = p > ceil ? ceil / p : 1;
      let rel = env + (1 - env) * aRel;
      // The release would otherwise stall one rounding step below 1 and never give back exact unity gain.
      if (rel > 1 - 1e-9) rel = 1;
      env = req < rel ? req : rel;

      // Sliding minimum over the last W envelopes (monotonic deque, O(1) amortised).
      while (dqLen > 0 && dqVal[(dqHead + dqLen - 1) % dqCap] >= env) dqLen--;
      const slot = (dqHead + dqLen) % dqCap;
      dqVal[slot] = env;
      dqIdx[slot] = t;
      dqLen++;
      while (dqIdx[dqHead] <= t - W) {
        dqHead = (dqHead + 1) % dqCap;
        dqLen--;
      }
      const m = dqVal[dqHead];

      // Running mean of the last W minima.
      sum += m - meanBuf[meanPos];
      meanBuf[meanPos] = m;
      if (++meanPos >= W) meanPos = 0;
      if (m < 1) sinceDip = 0;
      else sinceDip++;
      if (sinceDip >= W) {
        // Every minimum in the window is 1: the gain is exactly 1, whatever rounding the sum carries.
        sum = W;
        gn = 1;
      } else {
        if (++sinceResum >= RESUM_EVERY) {
          sinceResum = 0;
          sum = 0;
          for (let j = 0; j < W; j++) sum += meanBuf[j];
        }
        const mean = sum / W;
        gn = mean < 1 ? mean : 1;
      }
      if (gn < gnMin) gnMin = gn;

      ringL[w] = l;
      ringR[w] = r;
      let rd = w - la;
      if (rd < 0) rd += cap;
      let yl = ringL[rd] * gn;
      let yr = ringR[rd] * gn;
      if (++w === cap) w = 0;
      // Covers a gliding ceiling and summation rounding; otherwise never engages.
      if (yl > ceil) yl = ceil;
      else if (yl < -ceil) yl = -ceil;
      if (yr > ceil) yr = ceil;
      else if (yr < -ceil) yr = -ceil;
      outL[i] = yl;
      outR[i] = yr;
      const ol = yl < 0 ? -yl : yl;
      const or = yr < 0 ? -yr : yr;
      if (ol > outPk) outPk = ol;
      if (or > outPk) outPk = or;
      t++;
    }

    this.gain = gain;
    this.ceil = ceil;
    this.env = env;
    this.w = w;
    this.t = t;
    this.dqHead = dqHead;
    this.dqLen = dqLen;
    this.meanPos = meanPos;
    this.sum = sum;
    this.sinceResum = sinceResum;
    this.sinceDip = sinceDip;
    this.gn = gn;
    this.mInPk = inPk;
    this.mOutPk = outPk;
    this.mGnMin = gnMin;

    if (!Number.isFinite(env + sum + gn + gain + ceil)) {
      this.reset();
      for (let i = 0; i < n; i++) (outL[i] = 0), (outR[i] = 0);
      bad++;
    }
    return bad;
  }
}

/** Uniform descriptor: what the registry, the worklet processor and the offline runner use. */
export const device = Object.freeze({
  type: 'limiter',
  name: 'Limiter',
  defaultParams,
  sanitizeParams: (p) => sanitizeParams(p).params,
  latency: (p, sampleRate) => lookaheadSamples(p?.lookahead, sampleRate),
  soundParams: (p) => p,
  createDsp(sampleRate, params) {
    const core = new Limiter(sampleRate, params);
    return {
      type: 'limiter',
      core,
      process: (inL, inR, outL, outR, n) => core.process(inL, inR, outL, outR, n),
      reset: () => core.reset(),
      setParams: (p) => {
        core.setParams(p);
      },
    };
  },
});
