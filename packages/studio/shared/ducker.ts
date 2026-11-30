// Ducking: the background bus (the sum of every background channel, after their effects and
// faders) gets quieter while the voiceover speaks. One streaming DSP used by the viewer (inside an
// AudioWorklet) and by the exports (server, over PCM frames), so what plays in the studio is what
// exports. One ducker on the bus is exact for any number of channels, because the ducker is linear
// in the program: duck(a + b) = duck(a) + duck(b).
//
// Detector (per sample, on the voiceover as recorded: before its effects and its fader, so a muted
// voiceover still ducks):
//   x[n]   = mean of the sidechain channels
//   env[n] = max(|x[n]|, env[n−1]·β),            β = e^(−1/(10 ms · fs))   (peak follower)
//   open   ⇔ env[n] ≥ θ,                          θ = 10^(threshold/20)
//   target = 1 while open and for `hold` seconds after, else 0
// Duck amount d ∈ [0, 1] moves toward `target`, rising over `attack`, falling over `release`:
//   linear:       a constant slope, the full 0 ↔ 1 swing takes exactly that time
//   exponential:  one-pole, d += (target − d)·(1 − e^(−ln 100/(T·fs))): 99 % of the swing in T
// Gain applied to the program: g = 1 − d·amount; amount ∈ [0, 1] is the share of the amplitude
// removed at full duck, so the depth is −20·log10(1 − amount) dB (amount 1 = −∞ dB, silence).
//
// Spectral mode ducks only the frequencies the voiceover occupies. An STFT (N = 1024, hop N/4, Hann
// analysis and synthesis) runs on both signals. Per third-octave band b the voiceover's power is
// smoothed (50 ms, updated only while the gate holds so the shape survives the release), and each
// band gets a weight w_b = clamp(1 + (L_b − L_max)/30 dB, 0, 1) relative to the loudest band. Per
// bin k (weights interpolated between band centres) the program spectrum is multiplied by
//   m_k = 1 − d·w_k·amount
// The mask is real and symmetric, so one complex FFT carries both program channels (L + iR).
// Latency: N samples on the program only (21.3 ms at 48 kHz). At the ducker's input the bus and the
// voiceover carry the same moment of the timeline; whoever mixes the ducked bus with other signals
// makes up for the N samples (shared/mixPlan.ts).

export type DuckCurve = 'linear' | 'exponential';

export type DuckParams = {
  /** Share of the amplitude removed at full duck: 0 = off (no processing), 1 = silence. */
  amount: number;
  /** dBFS level of the voiceover above which it ducks the rest. */
  threshold: number;
  /** Seconds. */
  attack: number;
  hold: number;
  release: number;
  curve: DuckCurve;
  spectral: boolean;
};

/** Bump when the DSP changes what it writes, so cached mixes are made again. */
export const DUCK_DSP_VERSION = 1;

export const SPECTRAL_N = 1024;
export const SPECTRAL_HOP = SPECTRAL_N / 4;
/** Peak follower decay of the detector (s). */
export const DETECT_DECAY = 0.01;
/** Smoothing time of the voiceover's band powers in spectral mode (s). */
const BAND_SMOOTH = 0.05;
/** Bands this far below the voiceover's loudest band are not ducked (dB). */
const BAND_RANGE_DB = 30;
const LN100 = Math.log(100);
/** Third-octave band edges (Hz) from 100 Hz; the first band holds everything below. */
const BAND_EDGES = [100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000];

/** Ducking is active (anything to process). */
export const duckActive = (p: Pick<DuckParams, 'amount'> | null | undefined): boolean => !!p && p.amount > 1e-6;

/** Program delay (samples) the ducker adds at these settings. */
export const duckLatency = (p: Pick<DuckParams, 'spectral'>): number => (p.spectral ? SPECTRAL_N : 0);

/** Slope or one-pole coefficient of the duck amount for a time constant of `sec` at `rate` steps/s. */
const coef = (curve: DuckCurve, sec: number, rate: number) => {
  if (sec <= 0) return 1;
  return curve === 'linear' ? 1 / (sec * rate) : 1 - Math.exp(-LN100 / (sec * rate));
};

// ------------------------------------------------------------------------------------------ FFT

/** In-place radix-2 complex FFT of a fixed size (a power of two). */
class FFT {
  private readonly cos: Float64Array;
  private readonly sin: Float64Array;
  private readonly rev: Uint32Array;
  constructor(readonly n: number) {
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / n);
      this.sin[i] = Math.sin((2 * Math.PI * i) / n);
    }
    this.rev = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
  }

  /** Forward (e^(−i…)) or inverse (unscaled, e^(+i…)) transform. */
  run(re: Float64Array, im: Float64Array, inverse: boolean) {
    const {n, rev, cos, sin} = this;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i];
        re[i] = re[j];
        re[j] = t;
        t = im[i];
        im[i] = im[j];
        im[j] = t;
      }
    }
    const sign = inverse ? 1 : -1;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let k = 0; k < half; k++) {
          const wr = cos[k * step];
          const wi = sign * sin[k * step];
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
  }
}

// ------------------------------------------------------------------------------------ the ducker

export class Ducker {
  private p: DuckParams;
  // detector + duck amount
  private beta = 0;
  private theta = 0;
  private holdN = 0;
  private up = 1;
  private down = 1;
  private env = 0;
  private holdLeft = 0;
  private target = 0;
  private d = 0;
  // spectral
  private spec: Spectral | null = null;

  constructor(readonly sampleRate: number, params: DuckParams) {
    this.p = params;
    this.setParams(params);
  }

  setParams(p: DuckParams) {
    const fs = this.sampleRate;
    this.p = p;
    this.beta = Math.exp(-1 / (DETECT_DECAY * fs));
    this.theta = 10 ** (p.threshold / 20);
    this.holdN = Math.max(0, Math.round(p.hold * fs));
    this.up = coef(p.curve, p.attack, fs);
    this.down = coef(p.curve, p.release, fs);
    if (p.spectral && !this.spec) this.spec = new Spectral(fs);
    if (!p.spectral) this.spec = null;
  }

  /** Program samples delayed by the current settings. */
  get latency() {
    return this.spec ? SPECTRAL_N : 0;
  }

  /** One detector step on sidechain sample `x`; returns d. */
  private step(x: number): number {
    const a = x < 0 ? -x : x;
    const decayed = this.env * this.beta;
    this.env = a > decayed ? a : decayed;
    if (this.env >= this.theta) {
      this.holdLeft = this.holdN;
      this.target = 1;
    } else if (this.holdLeft > 0) {
      this.holdLeft--;
      this.target = 1;
    } else this.target = 0;
    const {d, target} = this;
    if (this.p.curve === 'linear') {
      this.d = target > d ? Math.min(target, d + this.up) : Math.max(target, d - this.down);
    } else {
      this.d = d + (target - d) * (target > d ? this.up : this.down);
    }
    return this.d;
  }

  /**
   * Ducks `n` frames of the program (inL/inR) by the sidechain (scL/scR; null = silence, scR null =
   * mono) into outL/outR. In and out may be the same arrays.
   */
  process(scL: Float32Array | null, scR: Float32Array | null, inL: Float32Array, inR: Float32Array, outL: Float32Array, outR: Float32Array, n: number) {
    const amount = this.p.amount;
    const spec = this.spec;
    for (let i = 0; i < n; i++) {
      const x = scL ? (scR ? 0.5 * (scL[i] + scR[i]) : scL[i]) : 0;
      const d = this.step(x);
      if (spec) {
        const o = spec.push(x, inL[i], inR[i], d, amount, this.target === 1);
        outL[i] = o.l;
        outR[i] = o.r;
      } else {
        const g = 1 - d * amount;
        outL[i] = inL[i] * g;
        outR[i] = inR[i] * g;
      }
    }
  }
}

/** Streaming STFT state of spectral mode. */
class Spectral {
  private readonly fft = new FFT(SPECTRAL_N);
  private readonly win = new Float64Array(SPECTRAL_N);
  private readonly sc = new Float64Array(SPECTRAL_N);
  private readonly pl = new Float64Array(SPECTRAL_N);
  private readonly pr = new Float64Array(SPECTRAL_N);
  private pos = 0;
  private fill = 0;
  private readonly olaL = new Float64Array(SPECTRAL_N);
  private readonly olaR = new Float64Array(SPECTRAL_N);
  private readonly outL = new Float64Array(SPECTRAL_HOP);
  private readonly outR = new Float64Array(SPECTRAL_HOP);
  private readonly re = new Float64Array(SPECTRAL_N);
  private readonly im = new Float64Array(SPECTRAL_N);
  private readonly bandOf: Uint8Array;
  private readonly bandPow: Float64Array;
  private readonly bandSmooth: Float64Array;
  private readonly weight: Float64Array;
  private readonly binW: Float64Array;
  /** Per bin: the two band centres it lies between and the position between them. */
  private readonly interpA: Uint8Array;
  private readonly interpB: Uint8Array;
  private readonly interpT: Float64Array;
  private readonly smooth: number;
  private readonly out = {l: 0, r: 0};

  constructor(fs: number) {
    const N = SPECTRAL_N;
    for (let i = 0; i < N; i++) this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
    const half = N / 2;
    const binHz = fs / N;
    const nyq = fs / 2;
    const edges = BAND_EDGES.filter((e) => e < nyq);
    const nBands = edges.length + 1;
    this.bandOf = new Uint8Array(half + 1);
    for (let k = 0; k <= half; k++) {
      const f = k * binHz;
      let b = 0;
      while (b < edges.length && f >= edges[b]) b++;
      this.bandOf[k] = b;
    }
    this.bandPow = new Float64Array(nBands);
    this.bandSmooth = new Float64Array(nBands);
    this.weight = new Float64Array(nBands);
    this.binW = new Float64Array(half + 1);
    // Band centres in bins (geometric centre of the band's edges; the lowest band centres at 50 Hz).
    const centre = Array.from({length: nBands}, (_, b) => {
      const lo = b === 0 ? 25 : edges[b - 1];
      const hi = b < edges.length ? edges[b] : nyq;
      return Math.sqrt(lo * hi) / binHz;
    });
    this.interpA = new Uint8Array(half + 1);
    this.interpB = new Uint8Array(half + 1);
    this.interpT = new Float64Array(half + 1);
    for (let k = 0; k <= half; k++) {
      let b = 0;
      while (b < nBands - 1 && centre[b + 1] <= k) b++;
      const b2 = Math.min(nBands - 1, b + 1);
      const span = centre[b2] - centre[b];
      this.interpA[k] = b;
      this.interpB[k] = b2;
      this.interpT[k] = span > 0 ? Math.min(1, Math.max(0, (k - centre[b]) / span)) : 0;
    }
    this.smooth = 1 - Math.exp(-SPECTRAL_HOP / (BAND_SMOOTH * fs));
  }

  /** Takes one input frame, returns the program frame that leaves the processor now (N late). */
  push(sc: number, l: number, r: number, d: number, amount: number, gate: boolean): {l: number; r: number} {
    const i = this.pos;
    this.sc[i] = sc;
    this.pl[i] = l;
    this.pr[i] = r;
    this.pos = (i + 1) % SPECTRAL_N;
    const k = this.fill++;
    this.out.l = this.outL[k];
    this.out.r = this.outR[k];
    if (this.fill === SPECTRAL_HOP) {
      this.fill = 0;
      this.frame(d, amount, gate);
    }
    return this.out;
  }

  private frame(d: number, amount: number, gate: boolean) {
    const N = SPECTRAL_N;
    const half = N / 2;
    const {re, im, win, fft} = this;
    const start = this.pos; // oldest sample of the ring
    // Voiceover band powers, smoothed while the gate holds.
    if (gate) {
      for (let n = 0; n < N; n++) {
        re[n] = this.sc[(start + n) % N] * win[n];
        im[n] = 0;
      }
      fft.run(re, im, false);
      this.bandPow.fill(0);
      for (let k = 0; k <= half; k++) this.bandPow[this.bandOf[k]] += re[k] * re[k] + im[k] * im[k];
      for (let b = 0; b < this.bandPow.length; b++) this.bandSmooth[b] += (this.bandPow[b] - this.bandSmooth[b]) * this.smooth;
      let lmax = -Infinity;
      for (let b = 0; b < this.bandSmooth.length; b++) {
        const lb = 10 * Math.log10(this.bandSmooth[b] + 1e-30);
        this.weight[b] = lb;
        if (lb > lmax) lmax = lb;
      }
      for (let b = 0; b < this.weight.length; b++) this.weight[b] = Math.min(1, Math.max(0, 1 + (this.weight[b] - lmax) / BAND_RANGE_DB));
      for (let k = 0; k <= half; k++) {
        const t = this.interpT[k];
        this.binW[k] = this.weight[this.interpA[k]] * (1 - t) + this.weight[this.interpB[k]] * t;
      }
    }
    // Program: L + iR through the mask.
    for (let n = 0; n < N; n++) {
      const j = (start + n) % N;
      re[n] = this.pl[j] * win[n];
      im[n] = this.pr[j] * win[n];
    }
    const da = d * amount;
    if (da > 1e-9) {
      fft.run(re, im, false);
      for (let k = 0; k <= half; k++) {
        const m = 1 - da * this.binW[k];
        re[k] *= m;
        im[k] *= m;
        if (k > 0 && k < half) {
          re[N - k] *= m;
          im[N - k] *= m;
        }
      }
      fft.run(re, im, true);
      // Unscaled inverse: divide by N.
      for (let n = 0; n < N; n++) {
        re[n] /= N;
        im[n] /= N;
      }
    }
    // Synthesis window and overlap-add; Σ Hann² over hops of N/4 is 1.5.
    const {olaL, olaR} = this;
    for (let n = 0; n < N; n++) {
      const w = win[n] / 1.5;
      olaL[n] += re[n] * w;
      olaR[n] += im[n] * w;
    }
    for (let n = 0; n < SPECTRAL_HOP; n++) {
      this.outL[n] = olaL[n];
      this.outR[n] = olaR[n];
    }
    olaL.copyWithin(0, SPECTRAL_HOP);
    olaR.copyWithin(0, SPECTRAL_HOP);
    olaL.fill(0, N - SPECTRAL_HOP);
    olaR.fill(0, N - SPECTRAL_HOP);
  }
}

// --------------------------------------------------------------- control-rate curve for display

/**
 * Gain the ducker applies over time, from the voiceover's block peaks (`peaks[k]` = max |x| over
 * block k, `rate` blocks per second): the detector and duck amount above at block resolution. The
 * timeline draws it and the fallback player uses it; the audio paths run the per-sample DSP.
 */
export const duckGainCurve = (peaks: Float32Array, rate: number, p: DuckParams): Float32Array => {
  const out = new Float32Array(peaks.length);
  if (!duckActive(p)) return out.fill(1);
  const beta = Math.exp(-1 / (DETECT_DECAY * rate));
  const theta = 10 ** (p.threshold / 20);
  const holdN = Math.round(p.hold * rate);
  const up = coef(p.curve, p.attack, rate);
  const down = coef(p.curve, p.release, rate);
  let env = 0;
  let hold = 0;
  let d = 0;
  for (let k = 0; k < peaks.length; k++) {
    env = Math.max(peaks[k], env * beta);
    let target = 0;
    if (env >= theta) {
      hold = holdN;
      target = 1;
    } else if (hold > 0) {
      hold--;
      target = 1;
    }
    if (p.curve === 'linear') d = target > d ? Math.min(target, d + up) : Math.max(target, d - down);
    else d += (target - d) * (target > d ? up : down);
    out[k] = 1 - d * p.amount;
  }
  return out;
};
