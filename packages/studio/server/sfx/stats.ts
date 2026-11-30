// What is measured of a rendered sound, and the checks a sound must pass before it is kept.
//
// Input is always interleaved 32-bit float at 48 kHz, one or two channels. Loudness is BS.1770
// through the fx meter; a mono sound is measured as it plays (on both sides of the mix at unity),
// so it reads what a stereo copy of it would. Non-finite samples count as silence in every
// measure; the `finite` check refuses them.
//
// A gain of g dB moves the peaks, the loudness values, the tail and the voice band by exactly g
// and leaves every other measure unchanged, so the stats of a scaled sound are derived
// (shiftStats), never measured twice.
import {createHash} from 'node:crypto';
import {LoudnessMeter} from '@ensemble/fx';
import {SFX_SAMPLE_RATE, type SfxCheck, type SfxClass, type SfxLevel, type SfxStats} from '../../shared/sound';

const RATE = SFX_SAMPLE_RATE;
/** The floor every dB value is clamped to; stands for silence (−∞ in theory). */
export const DB_FLOOR = -200;

const db = (amplitude: number) => (amplitude > 0 ? Math.max(DB_FLOOR, 20 * Math.log10(amplitude)) : DB_FLOOR);
const powerDb = (ratio: number) => (ratio > 0 ? Math.max(DB_FLOOR, 10 * Math.log10(ratio)) : DB_FLOOR);
const round = (v: number, step = 0.01) => Math.round(v / step) * step;
const finite = (v: number) => (Number.isFinite(v) ? v : 0);

// ---------------------------------------------------------------- true peak

/** 4× oversampling: a 48-tap Kaiser-windowed sinc (β = 8) cut at the input's Nyquist, as four
 * 12-tap phases, each normalised to unit gain at DC. */
const TP_FACTOR = 4;
const TP_TAPS = 48;
const TP_PHASE_TAPS = TP_TAPS / TP_FACTOR;
const besselI0 = (x: number) => {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 64; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
    if (term < 1e-12 * sum) break;
  }
  return sum;
};
const TP_PHASES: Float64Array[] = (() => {
  const beta = 8;
  const centre = (TP_TAPS - 1) / 2;
  const h = new Float64Array(TP_TAPS);
  for (let n = 0; n < TP_TAPS; n++) {
    const t = (n - centre) / TP_FACTOR;
    const sinc = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
    const r = (2 * n) / (TP_TAPS - 1) - 1;
    h[n] = sinc * (besselI0(beta * Math.sqrt(Math.max(0, 1 - r * r))) / besselI0(beta));
  }
  return Array.from({length: TP_FACTOR}, (_, p) => {
    const phase = new Float64Array(TP_PHASE_TAPS);
    let sum = 0;
    for (let k = 0; k < TP_PHASE_TAPS; k++) sum += phase[k] = h[p + TP_FACTOR * k];
    for (let k = 0; k < TP_PHASE_TAPS; k++) phase[k] /= sum;
    return phase;
  });
})();

/** True peak in dBTP of interleaved samples: the larger of the sample peak and the peak of the
 * 4× oversampled signal (zeros before the start and after the end). O(frames · 48) per channel. */
export const truePeakDb = (pcm: Float32Array, channels: 1 | 2): number => {
  const frames = Math.floor(pcm.length / channels);
  let peak = 0;
  const hist = new Float64Array(TP_PHASE_TAPS);
  for (let c = 0; c < channels; c++) {
    hist.fill(0);
    let pos = 0;
    for (let m = 0; m < frames + TP_PHASE_TAPS; m++) {
      const x = m < frames ? finite(pcm[m * channels + c]) : 0;
      const a = x < 0 ? -x : x;
      if (a > peak) peak = a;
      hist[pos] = x;
      for (let p = 0; p < TP_FACTOR; p++) {
        const taps = TP_PHASES[p];
        let acc = 0;
        // hist[pos] is the newest sample: x[m − k] sits at (pos − k) mod 12.
        for (let k = 0, j = pos; k < TP_PHASE_TAPS; k++, j = j === 0 ? TP_PHASE_TAPS - 1 : j - 1) acc += taps[k] * hist[j];
        const y = acc < 0 ? -acc : acc;
        if (y > peak) peak = y;
      }
      pos = pos === TP_PHASE_TAPS - 1 ? 0 : pos + 1;
    }
  }
  return db(peak);
};

// ---------------------------------------------------------------- spectrum

const FFT_N = 4096;
const FFT_HOP = 2048;
/** Long sounds are measured on at most this many evenly spaced frames: the spectral shares of a
 * bed settle long before its end, and the cost stays bounded. */
const MAX_WELCH_FRAMES = 256;
const BIN_HZ = RATE / FFT_N;
const HANN = Float64Array.from({length: FFT_N}, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_N));
const BITREV = (() => {
  const bits = Math.log2(FFT_N);
  return Uint32Array.from({length: FFT_N}, (_, i) => {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    return r;
  });
})();
const COS = Float64Array.from({length: FFT_N / 2}, (_, i) => Math.cos((-2 * Math.PI * i) / FFT_N));
const SIN = Float64Array.from({length: FFT_N / 2}, (_, i) => Math.sin((-2 * Math.PI * i) / FFT_N));

/** In-place radix-2 FFT of FFT_N points. */
const fft = (re: Float64Array, im: Float64Array) => {
  for (let i = 0; i < FFT_N; i++) {
    const j = BITREV[i];
    if (j > i) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= FFT_N; size <<= 1) {
    const half = size >> 1;
    const step = FFT_N / size;
    for (let start = 0; start < FFT_N; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = COS[k * step];
        const wi = SIN[k * step];
        const a = start + k;
        const b = a + half;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
};

/** Welch power spectrum (Hann 4096, hop 2048), one-sided, summed over frames and channels. */
const welch = (pcm: Float32Array, channels: 1 | 2, frames: number): Float64Array => {
  const power = new Float64Array(FFT_N / 2 + 1);
  const starts: number[] = [];
  if (frames <= FFT_N) starts.push(0);
  else {
    const count = Math.floor((frames - FFT_N) / FFT_HOP) + 1;
    const take = Math.min(count, MAX_WELCH_FRAMES);
    for (let i = 0; i < take; i++) starts.push(Math.round((i * (count - 1)) / Math.max(1, take - 1)) * FFT_HOP);
  }
  const re = new Float64Array(FFT_N);
  const im = new Float64Array(FFT_N);
  for (const s of starts) {
    for (let c = 0; c < channels; c++) {
      for (let i = 0; i < FFT_N; i++) {
        const f = s + i;
        re[i] = f < frames ? finite(pcm[f * channels + c]) * HANN[i] : 0;
        im[i] = 0;
      }
      fft(re, im);
      for (let k = 0; k <= FFT_N / 2; k++) power[k] += re[k] * re[k] + im[k] * im[k];
    }
  }
  return power;
};

const bandPower = (power: Float64Array, lo: number, hi: number) => {
  let sum = 0;
  for (let k = 0; k < power.length; k++) {
    const f = k * BIN_HZ;
    if (f >= lo && f <= hi) sum += power[k];
  }
  return sum;
};

// ---------------------------------------------------------------- measure

/** Number of NaN or infinite samples. */
export const nonFiniteCount = (pcm: Float32Array): number => {
  let n = 0;
  for (let i = 0; i < pcm.length; i++) if (pcm[i] - pcm[i] !== 0) n++;
  return n;
};

/** sha256 of the samples as little-endian 32-bit floats: the identity of an engine's output. */
export const pcmSha256 = (pcm: Float32Array): string => createHash('sha256').update(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)).digest('hex');

/** Momentary maximum of [a, b] channel views through the fx meter, `dualMono` for one channel. */
const loudnessOf = (left: Float32Array, right: Float32Array | null) => {
  const meter = new LoudnessMeter(RATE, right ? 2 : 1, {dualMono: !right});
  meter.push(left, right);
  return meter.finish();
};

/** Everything SfxStats lists, for interleaved float samples at 48 kHz. O(frames) apart from the
 * true peak (O(frames · 48)) and a bounded spectrum. */
export const measure = (pcm: Float32Array, channels: 1 | 2): SfxStats => {
  const frames = Math.floor(pcm.length / channels);
  const planar = Array.from({length: channels}, (_, c) => {
    const x = new Float32Array(frames);
    for (let i = 0; i < frames; i++) x[i] = finite(pcm[i * channels + c]);
    return x;
  });

  let peak = 0;
  let dc = 0;
  let clippedRuns = 0;
  let head = frames;
  let sumSquares = 0;
  const headLevel = 10 ** (-60 / 20);
  for (const x of planar) {
    let sum = 0;
    let run = 0;
    for (let i = 0; i < frames; i++) {
      const v = x[i];
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
      sum += v;
      sumSquares += v * v;
      if (a > headLevel && i < head) head = i;
      if (a >= 0.999) run++;
      else {
        if (run >= 2) clippedRuns++;
        run = 0;
      }
    }
    if (run >= 2) clippedRuns++;
    if (frames) dc = Math.max(dc, Math.abs(sum / frames));
  }
  let tail = 0;
  for (const x of planar) for (let i = Math.max(0, frames - 480); i < frames; i++) tail = Math.max(tail, Math.abs(x[i]));

  const loud = loudnessOf(planar[0], planar[1] ?? null);
  let correlation: number | null = null;
  let monoDropLu: number | null = null;
  if (channels === 2) {
    const [l, r] = planar;
    let lr = 0;
    let ll = 0;
    let rr = 0;
    const mid = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      lr += l[i] * r[i];
      ll += l[i] * l[i];
      rr += r[i] * r[i];
      mid[i] = (l[i] + r[i]) / 2;
    }
    correlation = ll > 0 && rr > 0 ? round(lr / Math.sqrt(ll * rr), 0.001) : null;
    const monoMax = loudnessOf(mid, mid).momentaryMax;
    monoDropLu = loud.momentaryMax === null ? 0 : round(loud.momentaryMax - (monoMax ?? DB_FLOOR));
  }

  const power = welch(pcm, channels, frames);
  const total = power.reduce((a, b) => a + b, 0);
  const meanSquare = frames ? sumSquares / (frames * channels) : 0;
  let weighted = 0;
  for (let k = 0; k < power.length; k++) weighted += k * BIN_HZ * power[k];
  const speechBand = bandPower(power, 500, 4000);

  return {
    durationSec: round(frames / RATE, 0.0001),
    channels,
    samplePeakDb: round(db(peak)),
    truePeakDb: round(truePeakDb(pcm, channels)),
    integratedLufs: loud.integrated === null ? null : round(loud.integrated),
    momentaryMaxLufs: round(loud.momentaryMax ?? DB_FLOOR),
    shortTermMaxLufs: frames < 3 * RATE || loud.shortTermMax === null ? null : round(loud.shortTermMax),
    dc: Number(dc.toPrecision(3)),
    clippedRuns,
    headMs: round((1000 * head) / RATE),
    tailDb: round(db(tail)),
    subDb: round(total > 0 ? powerDb(bandPower(power, 0, 30) / total) : DB_FLOOR),
    voiceBandDb: round(total > 0 ? powerDb((meanSquare * bandPower(power, 1000, 4000)) / total) : DB_FLOOR),
    airDb: round(speechBand > 0 ? powerDb(bandPower(power, 8000, RATE / 2) / speechBand) : DB_FLOOR),
    centroidHz: Math.round(total > 0 ? weighted / total : 0),
    correlation,
    monoDropLu,
  };
};

/** The stats of the same sound scaled by `gainDb`. Values at the silence floor stay there. */
export const shiftStats = (s: SfxStats, gainDb: number): SfxStats => {
  const move = (v: number) => (v <= DB_FLOOR ? DB_FLOOR : round(v + gainDb));
  return {
    ...s,
    samplePeakDb: move(s.samplePeakDb),
    truePeakDb: move(s.truePeakDb),
    integratedLufs: s.integratedLufs === null ? null : move(s.integratedLufs),
    momentaryMaxLufs: move(s.momentaryMaxLufs),
    shortTermMaxLufs: s.shortTermMaxLufs === null ? null : move(s.shortTermMaxLufs),
    tailDb: move(s.tailDb),
    voiceBandDb: move(s.voiceBandDb),
  };
};

// ---------------------------------------------------------------- checks

/** What the checks judge: the engine's output, the level it is to be stored at, and the
 * agent's declared intent (overSpeech, boom, bright, the sync transient, a parent to differ from). */
export type ChecksInput = {
  raw: SfxStats;
  pcm: Float32Array;
  channels: 1 | 2;
  cls: SfxClass;
  level: SfxLevel;
  /** The gain the stored sound gets; level-dependent checks judge the sound after it. */
  bakeDb: number;
  /** Advisory window of relVoiceLu for the class. */
  window: [number, number];
  /** When the level cannot be reached under −1 dBTP: the highest relVoiceLu that can. */
  maxRelVoiceLu?: number;
  nonFinite: number;
  overSpeech?: boolean;
  boom?: boolean;
  bright?: boolean;
  transientMs?: number | null;
  voiceSpeechBandDb: number | null;
  parent?: {seed: number; renderSha256: string};
  seed: number;
  renderSha256: string;
};

/** The checks of a rendered sound; `ok` is every blocking one passing (see checksOk). */
export const runChecks = (i: ChecksInput): SfxCheck[] => {
  const {raw, pcm, channels} = i;
  const baked = shiftStats(raw, i.bakeDb);
  const scale = 10 ** (i.bakeDb / 20);
  const frames = Math.floor(pcm.length / channels);
  const firstAbs = frames ? Math.max(...Array.from({length: channels}, (_, c) => Math.abs(finite(pcm[c])))) * scale : 0;
  const lastAbs = frames ? Math.max(...Array.from({length: channels}, (_, c) => Math.abs(finite(pcm[(frames - 1) * channels + c])))) * scale : 0;
  const checks: SfxCheck[] = [];
  const add = (id: string, pass: boolean, blocking: boolean, value: number | string | undefined, limit: string, hint?: string) =>
    checks.push({id, pass, blocking, ...(value === undefined ? {} : {value}), limit, ...(pass || !hint ? {} : {hint})});

  add('finite', i.nonFinite === 0, true, i.nonFinite, '0 non-finite samples', 'the output has non-finite samples');
  add('audible', raw.samplePeakDb > -80, true, raw.samplePeakDb, '> -80 dBFS', 'the output is silent');
  add('clip', raw.clippedRuns === 0, true, raw.clippedRuns, '0 runs at full scale', 'keep the output inside ±0.99');
  add('dc', raw.dc < 1e-4, true, raw.dc, '< 0.0001', 'high-pass at 20 Hz');
  add('start-click', firstAbs < 0.001, true, Number(firstAbs.toPrecision(3)), '|first sample| < 0.001', 'start from zero: add a 0.5–2 ms ramp');
  if (i.cls !== 'bed') add('tail', baked.tailDb < -60 && lastAbs < 0.001, true, baked.tailDb, '< -60 dBFS and |last sample| < 0.001', 'fade out over 10–50 ms so the last 10 ms are silent');
  if (channels === 2) {
    const corrOk = raw.correlation === null || raw.correlation >= -0.1;
    const dropOk = raw.monoDropLu === null || raw.monoDropLu <= 3.5;
    add('stereo', corrOk && dropOk, true, `correlation ${raw.correlation ?? 'n/a'}, mono drop ${raw.monoDropLu ?? 'n/a'} LU`, 'correlation ≥ -0.1 and mono drop ≤ 3.5 LU', 'the sides cancel in mono');
  }
  const hotHint = i.maxRelVoiceLu === undefined ? 'lower the level or the crest' : `lower the level or the crest: the highest reachable relVoiceLu is ${i.maxRelVoiceLu}`;
  add('true-peak', baked.truePeakDb <= -1, true, baked.truePeakDb, '≤ -1 dBTP', hotHint);
  if (i.overSpeech) {
    const limit = i.voiceSpeechBandDb === null ? null : i.voiceSpeechBandDb - 15;
    add('voice-band', limit === null || baked.voiceBandDb <= limit, true, baked.voiceBandDb, limit === null ? 'no voice to compare with' : `≤ ${round(limit)} dBFS`, 'notch 2–3.5 kHz by 3–6 dB or lower the level');
  }
  const headroom = i.cls === 'bed' ? -6 : -3;
  add('peak-headroom', baked.samplePeakDb <= headroom, false, baked.samplePeakDb, `≤ ${headroom} dBFS`);
  if (typeof i.transientMs === 'number') {
    const at = Math.round((i.transientMs / 1000) * RATE);
    const from = Math.max(0, at - 240);
    const to = Math.min(frames, at + 240);
    let local = 0;
    for (let f = from; f < to; f++) for (let c = 0; c < channels; c++) local = Math.max(local, Math.abs(finite(pcm[f * channels + c])));
    const localDb = db(local);
    add('transient', localDb >= raw.samplePeakDb - 20, false, round(localDb), `≥ ${round(raw.samplePeakDb - 20)} dBFS near ${i.transientMs} ms`, 'transientMs does not point at the attack');
  }
  add('sub', i.boom === true || raw.subDb <= -20, false, raw.subDb, i.boom ? 'boom: not limited' : '≤ -20 dB', 'high-pass at 30–40 Hz');
  if (raw.durationSec > 0.3) add('harsh', i.bright === true || raw.airDb <= -12, false, raw.airDb, i.bright ? 'bright: not limited' : '≤ -12 dB', 'low-pass at 8–12 kHz');
  add('level-window', i.level.relVoiceLu >= i.window[0] && i.level.relVoiceLu <= i.window[1], false, i.level.relVoiceLu, `${i.window[0]}…${i.window[1]} LU`);
  if (i.parent) add('variation', i.parent.seed !== i.seed && i.parent.renderSha256 !== i.renderSha256, false, i.seed, 'seed and output differ from the parent', 'change the seed and jitter the parameters');
  return checks;
};

export const checksOk = (checks: SfxCheck[]): boolean => checks.every((c) => c.pass || !c.blocking);
export const failedBlocking = (checks: SfxCheck[]): string[] => checks.filter((c) => c.blocking && !c.pass).map((c) => c.id);
