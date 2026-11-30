// ITU-R BS.1770 loudness (K-weighting, 400 ms gating blocks with 75 % overlap,
// absolute gate -70 LUFS, relative gate -10 LU), momentary and short-term maxima,
// true peak and sample statistics, in plain JavaScript at any rate from 8 to 768 kHz.
//
// Results are JSON-safe by construction: silence reads `null`, never -Infinity.
//
// "Where signal is present": the gates drop every gating block of silence or of
// noise far below the programme, so the length of the silences inside a take never
// changes its reading. A caller measuring separate regions (the clips of a channel)
// pushes them back to back with `gap()` between them and never pads with zeros:
// zeros would make the blocks at each region's edges partly silent, and those blocks
// still pass the relative gate and pull short regions down by up to 2 dB.
//
// The LoudnessMeter class never logs (it also runs inside the meter worklet, where
// the host's logger does not exist); only the one-shot `measureLoudness` does.
import { logger } from './log.js';

const log = logger('fx.loudness');

export const ABSOLUTE_GATE = -70;
export const RELATIVE_GATE = -10;

const OFFSET = -0.691; // BS.1770 constant: a 997 Hz sine at 0 dBFS peak in both channels reads 0 LUFS
const MIN_RATE = 8000;
const MAX_RATE = 768000;
const ABS_Z = Math.pow(10, (ABSOLUTE_GATE - OFFSET) / 10); // block energy at the absolute gate
const REL_FACTOR = Math.pow(10, RELATIVE_GATE / 10);
const SHORT_TERM_SUBS = 30; // 3 s of 100 ms sub-blocks
const MOMENTARY_SUBS = 4; // 400 ms

function checkRate(sampleRate) {
  if (!(Number.isFinite(sampleRate) && sampleRate >= MIN_RATE && sampleRate <= MAX_RATE)) {
    throw new RangeError(`loudness: sample rate must be within ${MIN_RATE}..${MAX_RATE} Hz, got ${sampleRate}`);
  }
}

/**
 * K-weighting filters for any rate: the BS.1770 analog prototypes (high shelf, then
 * high-pass) through the bilinear transform with prewarping. At 48 kHz this
 * reproduces the coefficients tabulated in BS.1770.
 */
export function kWeighting(sampleRate) {
  checkRate(sampleRate);
  let f0 = 1681.974450955533;
  const G = 3.999843853973347;
  let Q = 0.7071752369554196;
  let K = Math.tan((Math.PI * f0) / sampleRate);
  const Vh = Math.pow(10, G / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  let a0 = 1 + K / Q + K * K;
  const shelf = {
    b0: (Vh + (Vb * K) / Q + K * K) / a0,
    b1: (2 * (K * K - Vh)) / a0,
    b2: (Vh - (Vb * K) / Q + K * K) / a0,
    a1: (2 * (K * K - 1)) / a0,
    a2: (1 - K / Q + K * K) / a0,
  };
  f0 = 38.13547087602444;
  Q = 0.5003270373238773;
  K = Math.tan((Math.PI * f0) / sampleRate);
  a0 = 1 + K / Q + K * K;
  const highpass = { b0: 1, b1: -2, b2: 1, a1: (2 * (K * K - 1)) / a0, a2: (1 - K / Q + K * K) / a0 };
  return { shelf, highpass };
}

const lufs = (meanSquare) => OFFSET + 10 * Math.log10(meanSquare);
const dbfs = (peak) => (peak > 0 ? 20 * Math.log10(peak) : null);

// ---- true peak ------------------------------------------------------------

const TP_TAPS = 12;
const TP_HALF = 5; // the value at n + d uses x[n - 5] .. x[n + 6]

function besselI0(x) {
  let sum = 1;
  let term = 1;
  const q = (x * x) / 4;
  for (let k = 1; k < 60; k++) {
    term *= q / (k * k);
    sum += term;
    if (term < sum * 1e-17) break;
  }
  return sum;
}

const kernelCache = new Map(); // offset -> Float64Array(12)
function kernel(d) {
  let h = kernelCache.get(d);
  if (h) return h;
  h = new Float64Array(TP_TAPS);
  const beta = 8;
  const i0b = besselI0(beta);
  let sum = 0;
  for (let k = 0; k < TP_TAPS; k++) {
    const t = k - TP_HALF - d;
    const sinc = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
    const x = t / 6;
    const w = Math.abs(x) <= 1 ? besselI0(beta * Math.sqrt(1 - x * x)) / i0b : 0;
    h[k] = sinc * w;
    sum += h[k];
  }
  for (let k = 0; k < TP_TAPS; k++) h[k] /= sum;
  kernelCache.set(d, h);
  return h;
}

function tpOffsets(sampleRate) {
  if (sampleRate < 96000) return [0.25, 0.5, 0.75];
  if (sampleRate < 192000) return [0.5];
  return [];
}

/**
 * Streaming band-limited interpolation between samples for one channel: keeps the
 * last 12 samples and, per new sample, evaluates the in-between values centred six
 * samples back. Samples before the start and after `drain()` count as 0.
 */
class TruePeakChannel {
  constructor(sampleRate) {
    this.kernels = tpOffsets(sampleRate).map(kernel);
    this.hist = new Float64Array(TP_TAPS);
    this.pos = 0; // next write position in the circular history
    this.peak = 0;
  }
  push(x) {
    const hist = this.hist;
    hist[this.pos] = x;
    this.pos = (this.pos + 1) % TP_TAPS;
    // hist[pos] is now the oldest of the 12 samples, x[n - 5] for the interpolated position n + d.
    for (const h of this.kernels) {
      let v = 0;
      for (let k = 0, j = this.pos; k < TP_TAPS; k++, j = j + 1 === TP_TAPS ? 0 : j + 1) v += h[k] * hist[j];
      if (v < 0) v = -v;
      if (v > this.peak) this.peak = v;
    }
  }
  /** Evaluate the values after the last sample as if zeros followed, then start clean. */
  drain() {
    for (let i = 0; i < TP_TAPS - TP_HALF; i++) this.push(0);
    this.hist.fill(0);
    this.pos = 0;
  }
}

/** True peak in dBTP (estimate by 12-tap band-limited interpolation), or null for silence. */
export function truePeak(channels, sampleRate) {
  const chans = checkChannels(channels);
  checkRate(sampleRate);
  let peak = 0;
  for (const x of chans) {
    const tp = new TruePeakChannel(sampleRate);
    for (let i = 0; i < x.length; i++) {
      const v = Number.isFinite(x[i]) ? x[i] : 0;
      tp.push(v);
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
    }
    tp.drain();
    if (tp.peak > peak) peak = tp.peak;
  }
  return dbfs(peak);
}

// ---- loudness meter ---------------------------------------------------------

/** Growable list of doubles: one sub-block energy per 100 ms measured. */
class Energies {
  constructor() {
    this.data = new Float64Array(64);
    this.length = 0;
  }
  push(v) {
    if (this.length === this.data.length) {
      const next = new Float64Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data[this.length++] = v;
  }
}

export class LoudnessMeter {
  /**
   * @param {number} sampleRate 8000..768000
   * @param {1|2} channels
   * @param {{dualMono?: boolean, truePeak?: boolean, integrated?: boolean}} [opts]
   *   dualMono: one channel counts twice (reads what it reads played on both speakers);
   *   truePeak: also estimate the true peak; integrated: false keeps only the last 3 s
   *   (live meters), so `integrated` is null.
   */
  constructor(sampleRate, channels, { dualMono = false, truePeak: wantTruePeak = false, integrated = true } = {}) {
    checkRate(sampleRate);
    if (channels !== 1 && channels !== 2) throw new RangeError(`loudness: channels must be 1 or 2, got ${channels}`);
    this.sampleRate = sampleRate;
    this.channels = channels;
    this.weight = channels === 1 && dualMono ? 2 : 1;
    this.wantTruePeak = wantTruePeak;
    this.keepAll = integrated !== false;
    this.h = Math.round(sampleRate / 10);
    const { shelf, highpass } = kWeighting(sampleRate);
    this.f = shelf;
    this.g = highpass;
    this.reset();
  }

  reset() {
    this.z = new Float64Array(8); // per channel: shelf z1 z2, high-pass z1 z2
    this.acc = 0;
    this.inSub = 0; // frames in the current sub-block
    this.subs = 0; // complete sub-blocks
    this.energies = this.keepAll ? new Energies() : null;
    this.recent = new Float64Array(SHORT_TERM_SUBS); // ring of the last 30 sub-block energies
    this.momentaryMaxE = 0; // largest 4-sub-block sum seen at a boundary
    this.shortTermMaxE = 0;
    this.lastMomentaryE = 0;
    this.lastShortTermE = 0;
    this.frames = 0;
    this.peak = 0;
    this.nonFinite = 0;
    this.tp = this.wantTruePeak ? Array.from({ length: this.channels }, () => new TruePeakChannel(this.sampleRate)) : null;
    this.finished = null;
  }

  /** Loudness of the last 400 ms, refreshed every 100 ms; null before the first 100 ms or for silence. */
  get momentary() {
    return this.lastMomentaryE > 0 ? lufs(this.lastMomentaryE / (MOMENTARY_SUBS * this.h)) : null;
  }

  /** Loudness of the last 3 s; null as above. */
  get shortTerm() {
    return this.lastShortTermE > 0 ? lufs(this.lastShortTermE / (SHORT_TERM_SUBS * this.h)) : null;
  }

  /**
   * Add frames: `left` (and `right` for a two-channel meter), the first `frames`
   * samples of each (default: all). Chunking never changes the result.
   */
  push(left, right = null, frames) {
    if (this.finished) throw new TypeError('loudness: push() after finish(); call reset() first');
    const n = this.checkPush(left, right, frames);
    const { b0: fb0, b1: fb1, b2: fb2, a1: fa1, a2: fa2 } = this.f;
    const { b0: gb0, b1: gb1, b2: gb2, a1: ga1, a2: ga2 } = this.g;
    const z = this.z;
    const two = this.channels === 2;
    const weight = this.weight;
    const tp = this.tp;
    const h = this.h;
    let acc = this.acc;
    let inSub = this.inSub;
    let peak = this.peak;
    let bad = 0;
    for (let i = 0; i < n; i++) {
      let x = left[i];
      // x - x is NaN exactly when x is NaN or +/-Infinity.
      if (x - x !== 0) (x = 0), bad++;
      let a = x < 0 ? -x : x;
      if (a > peak) peak = a;
      if (tp) tp[0].push(x);
      // Transposed direct form II: shelf, then high-pass.
      let y = fb0 * x + z[0];
      z[0] = fb1 * x - fa1 * y + z[1];
      z[1] = fb2 * x - fa2 * y;
      let w = gb0 * y + z[2];
      z[2] = gb1 * y - ga1 * w + z[3];
      z[3] = gb2 * y - ga2 * w;
      let e = w * w * weight;
      if (two) {
        x = right[i];
        if (x - x !== 0) (x = 0), bad++;
        a = x < 0 ? -x : x;
        if (a > peak) peak = a;
        if (tp) tp[1].push(x);
        y = fb0 * x + z[4];
        z[4] = fb1 * x - fa1 * y + z[5];
        z[5] = fb2 * x - fa2 * y;
        w = gb0 * y + z[6];
        z[6] = gb1 * y - ga1 * w + z[7];
        z[7] = gb2 * y - ga2 * w;
        e += w * w;
      }
      acc += e;
      if (++inSub === h) {
        this.closeSub(acc);
        acc = 0;
        inSub = 0;
      }
    }
    this.acc = acc;
    this.inSub = inSub;
    this.peak = peak;
    this.frames += n;
    this.nonFinite += bad;
  }

  /**
   * The next push starts a new region, joined to the previous one without inserting
   * time: the filters start from rest, as after silence, and no zero is counted.
   */
  gap() {
    if (this.finished) throw new TypeError('loudness: gap() after finish(); call reset() first');
    this.z.fill(0);
    if (this.tp) for (const c of this.tp) c.drain();
  }

  checkPush(left, right, frames) {
    if (!ArrayBuffer.isView(left) || typeof left.length !== 'number') throw new TypeError('loudness: left must be a typed array of samples');
    if (this.channels === 2) {
      if (!ArrayBuffer.isView(right) || typeof right.length !== 'number') throw new TypeError('loudness: a two-channel meter needs the right channel');
    } else if (right !== null && right !== undefined) throw new TypeError('loudness: a one-channel meter takes one channel');
    const n = frames === undefined ? left.length : frames;
    if (!Number.isInteger(n) || n < 0) throw new RangeError(`loudness: frames must be a whole number >= 0, got ${frames}`);
    if (n > left.length || (this.channels === 2 && (n > right.length || (frames === undefined && right.length !== left.length)))) {
      throw new RangeError('loudness: channels of unequal length or fewer samples than frames');
    }
    return n;
  }

  closeSub(e) {
    // A decaying filter tail never reaches zero on its own: flush it below -500 dB so
    // silence after sound reads as silence (and costs no subnormal arithmetic). Done at
    // sub-block boundaries, which depend only on the frame count, so chunking still
    // never changes the result.
    const z = this.z;
    for (let k = 0; k < 8; k++) if (z[k] < 1e-25 && z[k] > -1e-25) z[k] = 0;
    const ring = this.recent;
    ring[this.subs % SHORT_TERM_SUBS] = e;
    this.subs++;
    if (this.energies) this.energies.push(e);
    this.boundary(ring, this.subs);
  }

  /** Momentary and short-term sums at a sub-block boundary (`count` sub-blocks closed). */
  boundary(ring, count) {
    let m = 0;
    let s = 0;
    for (let k = 1; k <= SHORT_TERM_SUBS && k <= count; k++) {
      const v = ring[(count - k) % SHORT_TERM_SUBS];
      if (k <= MOMENTARY_SUBS) m += v;
      s += v;
    }
    this.lastMomentaryE = m;
    this.lastShortTermE = s;
    if (m > this.momentaryMaxE) this.momentaryMaxE = m;
    if (s > this.shortTermMaxE) this.shortTermMaxE = s;
  }

  /** The result so far; does not close the partial sub-block and changes nothing. */
  result() {
    if (this.finished) return { ...this.finished };
    return this.build(this.momentaryMaxE, this.shortTermMaxE, this.tp ? this.tp.reduce((p, c) => Math.max(p, c.peak), 0) : 0);
  }

  /**
   * The final result: a partial last sub-block is closed as if padded with zeros
   * for the momentary and short-term maxima (it never forms a gating block).
   * Further push() throws until reset().
   */
  finish() {
    if (this.finished) return { ...this.finished };
    if (this.inSub > 0) {
      const ring = Float64Array.from(this.recent);
      ring[this.subs % SHORT_TERM_SUBS] = this.acc;
      const keep = [this.lastMomentaryE, this.lastShortTermE];
      this.boundary(ring, this.subs + 1);
      [this.lastMomentaryE, this.lastShortTermE] = keep;
    }
    let tpPeak = 0;
    if (this.tp) {
      for (const c of this.tp) {
        c.drain();
        if (c.peak > tpPeak) tpPeak = c.peak;
      }
    }
    this.finished = this.build(this.momentaryMaxE, this.shortTermMaxE, tpPeak);
    return { ...this.finished };
  }

  build(momentaryMaxE, shortTermMaxE, tpPeak) {
    const h = this.h;
    const blocks = Math.max(0, this.subs - (MOMENTARY_SUBS - 1));
    let integrated = null;
    let gatedBlocks = 0;
    if (this.energies && blocks > 0) {
      const e = this.energies.data;
      const scale = 1 / (MOMENTARY_SUBS * h);
      let sumA = 0;
      let nA = 0;
      for (let j = 0; j < blocks; j++) {
        const zj = (e[j] + e[j + 1] + e[j + 2] + e[j + 3]) * scale;
        if (zj > ABS_Z) (sumA += zj), nA++;
      }
      if (nA > 0) {
        const gamma = REL_FACTOR * (sumA / nA);
        let sumG = 0;
        for (let j = 0; j < blocks; j++) {
          const zj = (e[j] + e[j + 1] + e[j + 2] + e[j + 3]) * scale;
          if (zj > ABS_Z && zj > gamma) (sumG += zj), gatedBlocks++;
        }
        if (gatedBlocks > 0) integrated = lufs(sumG / gatedBlocks);
      }
    }
    const momentaryMax = momentaryMaxE > 0 ? lufs(momentaryMaxE / (MOMENTARY_SUBS * h)) : null;
    const shortTermMax = shortTermMaxE > 0 ? lufs(shortTermMaxE / (SHORT_TERM_SUBS * h)) : null;
    const basis = integrated !== null ? 'integrated' : momentaryMax !== null ? 'momentary-max' : 'none';
    const out = {
      integrated,
      momentaryMax,
      shortTermMax,
      blocks,
      gatedBlocks,
      basis,
      level: integrated ?? momentaryMax,
      duration: this.frames / this.sampleRate,
      samplePeak: dbfs(this.peak),
      nonFinite: this.nonFinite,
    };
    if (this.tp) out.truePeak = dbfs(Math.max(this.peak, tpPeak));
    return out;
  }
}

function checkChannels(channels) {
  if (!Array.isArray(channels) || channels.length < 1 || channels.length > 2) throw new RangeError('loudness: give one or two channels');
  for (const c of channels) if (!ArrayBuffer.isView(c)) throw new TypeError('loudness: each channel must be a typed array of samples');
  if (channels.length === 2 && channels[0].length !== channels[1].length) throw new RangeError('loudness: channels of unequal length');
  return channels;
}

/** One-shot measurement of one or two equal-length channels. */
export function measureLoudness(channels, sampleRate, opts = {}) {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const chans = checkChannels(channels);
  const meter = new LoudnessMeter(sampleRate, chans.length, opts);
  meter.push(chans[0], chans[1] ?? null);
  const r = meter.finish();
  if (r.nonFinite > 0) log.warn('non-finite samples ignored', { count: r.nonFinite });
  const ms = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
  log.debug('loudness measured', { duration: r.duration, integrated: r.integrated, basis: r.basis, ms });
  return r;
}

/** Sample peak (dBFS or null), largest |mean| of a channel, and samples at or above full scale. */
export function signalStats(channels) {
  const chans = checkChannels(channels);
  let peak = 0;
  let dcOffset = 0;
  let clipped = 0;
  for (const x of chans) {
    let sum = 0;
    for (let i = 0; i < x.length; i++) {
      const v = Number.isFinite(x[i]) ? x[i] : 0;
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
      if (a >= 1) clipped++;
      sum += v;
    }
    if (x.length) dcOffset = Math.max(dcOffset, Math.abs(sum / x.length));
  }
  return { samplePeak: dbfs(peak), dcOffset, clipped };
}

/**
 * Gains (dB, <= 0) that bring every measured level down to the quietest one; null
 * where there is no level, and all null when nothing was measured.
 */
export function matchGains(levels) {
  const ok = (v) => typeof v === 'number' && Number.isFinite(v);
  const present = levels.filter(ok);
  if (!present.length) return levels.map(() => null);
  const ref = Math.min(...present);
  return levels.map((v) => (ok(v) ? ref - v : null));
}
