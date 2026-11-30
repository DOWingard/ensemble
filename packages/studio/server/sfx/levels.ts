// Levels relative to the voice. A sound is asked for as "this class, this many LU below the
// voiceover" and scaled to it before it is stored, so its loudness follows the project's voice
// instead of an absolute number. The voice's level is measured once per voiceover file, streaming
// it block by block (an hour of voice never sits in memory).
//
// The targets are levels before ducking: under speech the mix's ducker takes `ducking.depthDb`
// off every background channel on top of them, which the tools report so the agent can allow
// for it.
import fs from 'node:fs/promises';
import path from 'node:path';
import {LoudnessMeter} from '@ensemble/fx';
import type {DuckParams} from '../../shared/ducker';
import {SFX_SAMPLE_RATE, type SfxClass, type SfxLevel, type SfxStats} from '../../shared/sound';
import {VOICEOVER_WAV} from '../build/audio';
import {log} from '../log';
import {sfxDeps} from './deps';
import {DB_FLOOR} from './stats';

export type ClassLevel = {measure: 'integrated' | 'momentary'; rel: number; window: [number, number]};

/** Per class: which loudness a target refers to, the default relVoiceLu, and the advisory window. */
export const CLASS_LEVELS: Record<SfxClass, ClassLevel> = {
  bed: {measure: 'integrated', rel: -23, window: [-40, -14]},
  hard: {measure: 'momentary', rel: -9, window: [-22, -6]},
  foley: {measure: 'momentary', rel: -17, window: [-24, -14]},
  design: {measure: 'momentary', rel: -12, window: [-22, -6]},
  trans: {measure: 'momentary', rel: -11, window: [-16, -3]},
  ui: {measure: 'momentary', rel: -19, window: [-26, -16]},
  toon: {measure: 'momentary', rel: -12, window: [-20, -8]},
};

/** The level sounds are scaled against when a project has no measurable voice. */
export const NO_VOICE_ANCHOR_LUFS = -18;
/** The ceiling every stored sound stays under. */
export const TRUE_PEAK_CEILING = -1;

const round = (v: number, step = 0.01) => Math.round(v / step) * step;

/** A level with the class's defaults filled in. */
export const levelFor = (cls: SfxClass, given?: {measure?: SfxLevel['measure']; relVoiceLu?: number} | null): SfxLevel => ({
  measure: given?.measure ?? CLASS_LEVELS[cls].measure,
  relVoiceLu: given?.relVoiceLu ?? CLASS_LEVELS[cls].rel,
});

/** The loudness of the unscaled sound a level refers to; a bed shorter than one gating block
 * falls back to its momentary maximum. */
export const measuredFor = (raw: SfxStats, level: SfxLevel): number => (level.measure === 'integrated' ? (raw.integratedLufs ?? raw.momentaryMaxLufs) : raw.momentaryMaxLufs);

export type BakeGain = {bakeDb: number; tooHot: boolean; maxRelVoiceLu: number};

/**
 * The gain that puts the sound at `level` against the anchor A (the voice's integrated loudness,
 * or NO_VOICE_ANCHOR_LUFS):  g = (A + relVoiceLu) − M.  `tooHot` when the true peak would pass
 * the −1 dBTP ceiling; `maxRelVoiceLu` is then the highest level that stays under it (rounded
 * down to 0.1 LU). A silent sound gets no gain.
 */
export const bakeGain = (raw: SfxStats, level: SfxLevel, anchorLufs: number): BakeGain => {
  const m = measuredFor(raw, level);
  if (m <= DB_FLOOR) return {bakeDb: 0, tooHot: false, maxRelVoiceLu: 0};
  const g = anchorLufs + level.relVoiceLu - m;
  const maxRelVoiceLu = Math.min(0, Math.floor(10 * (TRUE_PEAK_CEILING - raw.truePeakDb + m - anchorLufs)) / 10);
  return {bakeDb: round(g), tooHot: raw.truePeakDb + g > TRUE_PEAK_CEILING, maxRelVoiceLu};
};

/** The samples as they are stored: scaled by `gainDb` and kept inside ±1. */
export const scaled = (pcm: Float32Array, gainDb: number): Float32Array => {
  const k = 10 ** (gainDb / 20);
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i] * k;
    out[i] = Number.isFinite(v) ? (v > 1 ? 1 : v < -1 ? -1 : v) : 0;
  }
  return out;
};

/** What the ducker does to background channels while the voice speaks. */
export const duckingOf = (duck: DuckParams): {on: boolean; amount: number; thresholdDb: number; depthDb: number; spectral: boolean} => ({
  on: duck.amount > 0,
  amount: duck.amount,
  thresholdDb: duck.threshold,
  // amount 1 silences the bus; 120 dB stands for that in JSON.
  depthDb: duck.amount <= 0 ? 0 : duck.amount >= 1 ? 120 : round(-20 * Math.log10(1 - duck.amount), 0.1),
  spectral: duck.spectral,
});

// ---------------------------------------------------------------- the voice

/** Frames read per step when streaming a file. */
export const VOICE_BLOCK = SFX_SAMPLE_RATE;

/** Calls `onBlock` with consecutive blocks of a stored WAV file as planar channels, one read at a
 * time, never more than VOICE_BLOCK frames per read. */
export const streamWav = async (file: string, onBlock: (channels: Float32Array[], startFrame: number) => void): Promise<{frames: number; channels: 1 | 2; sampleRate: number}> => {
  const info = await sfxDeps.wav.info(file);
  for (let from = 0; from < info.frames; from += VOICE_BLOCK) {
    const data = await sfxDeps.wav.frames(file, from, Math.min(VOICE_BLOCK, info.frames - from));
    const n = Math.floor(data.length / info.channels);
    if (!n) break;
    const planar = Array.from({length: info.channels}, (_, c) => {
      const x = new Float32Array(n);
      for (let i = 0; i < n; i++) x[i] = data[i * info.channels + c];
      return x;
    });
    onBlock(planar, from);
  }
  return {frames: info.frames, channels: info.channels, sampleRate: info.sampleRate};
};

/** A second-order section (RBJ cookbook), run sample by sample. */
type Biquad = {b0: number; b1: number; b2: number; a1: number; a2: number};
const biquad = (kind: 'lowpass' | 'highpass', hz: number, q: number, rate = SFX_SAMPLE_RATE): Biquad => {
  const w = (2 * Math.PI * hz) / rate;
  const alpha = Math.sin(w) / (2 * q);
  const cos = Math.cos(w);
  const a0 = 1 + alpha;
  const b1 = kind === 'lowpass' ? 1 - cos : -(1 + cos);
  const b0 = kind === 'lowpass' ? (1 - cos) / 2 : (1 + cos) / 2;
  return {b0: b0 / a0, b1: b1 / a0, b2: b0 / a0, a1: (-2 * cos) / a0, a2: (1 - alpha) / a0};
};
/** 1–4 kHz: a 4th-order Butterworth high-pass at 1 kHz and low-pass at 4 kHz (two sections each),
 * flat inside the band. */
const BUTTERWORTH4_Q = [1 / (2 * Math.cos(Math.PI / 8)), 1 / (2 * Math.cos((3 * Math.PI) / 8))];
const SPEECH_BAND: Biquad[] = [...BUTTERWORTH4_Q.map((q) => biquad('highpass', 1000, q)), ...BUTTERWORTH4_Q.map((q) => biquad('lowpass', 4000, q))];

export type VoiceLevel = {loudnessLufs: number; speechBandDb: number | null};

const voiceCache = new Map<string, {key: string; value: Promise<VoiceLevel | null>}>();
const VOICE_CACHE_MAX = 16;

/** Measures one voiceover file: integrated loudness (a mono file as it plays, on both sides) and
 * the 1–4 kHz band level over the samples inside the given word spans. */
export const measureVoice = async (file: string, spans: {start: number; end: number}[]): Promise<VoiceLevel | null> => {
  const t0 = performance.now();
  const sorted = [...spans].filter((s) => s.end > s.start).sort((a, b) => a.start - b.start);
  let meter: LoudnessMeter | null = null;
  let states: Float64Array[] = [];
  let bandSum = 0;
  let bandCount = 0;
  let span = 0;
  const info = await streamWav(file, (channels, startFrame) => {
    if (!meter) {
      meter = new LoudnessMeter(SFX_SAMPLE_RATE, channels.length as 1 | 2, {dualMono: channels.length === 1});
      states = channels.map(() => new Float64Array(SPEECH_BAND.length * 2));
    }
    meter.push(channels[0], channels[1] ?? null);
    const n = channels[0].length;
    for (let c = 0; c < channels.length; c++) {
      const x = channels[c];
      const z = states[c];
      let s = span;
      for (let i = 0; i < n; i++) {
        let y = Number.isFinite(x[i]) ? x[i] : 0;
        for (let k = 0; k < SPEECH_BAND.length; k++) {
          const f = SPEECH_BAND[k];
          const out = f.b0 * y + z[2 * k];
          z[2 * k] = f.b1 * y - f.a1 * out + z[2 * k + 1];
          z[2 * k + 1] = f.b2 * y - f.a2 * out;
          y = out;
        }
        const t = (startFrame + i) / SFX_SAMPLE_RATE;
        while (s < sorted.length && sorted[s].end <= t) s++;
        if (s < sorted.length && t >= sorted[s].start) {
          bandSum += y * y;
          bandCount++;
        }
      }
      if (c === channels.length - 1) span = s;
    }
  });
  const result = (meter as LoudnessMeter | null)?.finish();
  const ms = Math.round(performance.now() - t0);
  if (!result || result.integrated === null) {
    log('info', 'sfx', 'the voiceover has no measurable loudness; sounds are scaled against the fallback anchor', {file, frames: info.frames, ms});
    return null;
  }
  const value = {loudnessLufs: round(result.integrated), speechBandDb: bandCount ? round(Math.max(DB_FLOOR, 10 * Math.log10(bandSum / bandCount || 1e-30))) : null};
  log('info', 'sfx', 'voice level measured', {file, frames: info.frames, ...value, ms});
  return value;
};

/**
 * The project's voice level, measured once per voiceover file and set of word timings and kept in
 * memory. null when there is no voiceover, it cannot be read, or it has no gated loudness: sounds
 * are then scaled against NO_VOICE_ANCHOR_LUFS.
 */
export const voiceLevel = async (projectId: string): Promise<VoiceLevel | null> => {
  const file = path.join(sfxDeps.projectDir(projectId), VOICEOVER_WAV);
  let st: {size: number; mtimeMs: number};
  try {
    st = await fs.stat(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'sfx', 'cannot read the voiceover to measure it', {projectId, file}, e);
    return null;
  }
  let words: {start: number; end: number}[] = [];
  try {
    words = (await sfxDeps.readTimings(projectId))?.words ?? [];
  } catch (e) {
    log('warn', 'sfx', 'voice timings unreadable; the speech band is measured without them', {projectId}, e);
  }
  const key = `${file}:${st.size}:${st.mtimeMs}:${words.length}:${words[0]?.start ?? ''}:${words.at(-1)?.end ?? ''}`;
  const hit = voiceCache.get(projectId);
  if (hit && hit.key === key) return hit.value;
  const value = measureVoice(file, words).catch((e) => {
    log('warn', 'sfx', 'the voiceover could not be measured; sounds are scaled against the fallback anchor', {projectId, file}, e);
    voiceCache.delete(projectId);
    return null;
  });
  voiceCache.delete(projectId);
  voiceCache.set(projectId, {key, value});
  while (voiceCache.size > VOICE_CACHE_MAX) voiceCache.delete(voiceCache.keys().next().value as string);
  return value;
};

/** Drops what is remembered of a project's voice (a test, or a project that is going away). */
export const forgetVoiceLevel = (projectId?: string) => {
  if (projectId === undefined) voiceCache.clear();
  else voiceCache.delete(projectId);
};
