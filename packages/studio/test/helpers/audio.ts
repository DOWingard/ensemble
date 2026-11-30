// What the audio tests share: WAV files written at run time (no audio file is kept in the
// repository), synthetic signals with known values, a project folder with a voiceover and
// timings, and stand-in effects whose result can be written down by hand.
import fs from 'node:fs';
import path from 'node:path';
import {flattenChain, type Device, type Item} from '@ensemble/fx';
import {MIX_RATE} from '../../shared/audioMix';
import type {PlanFx} from '../../shared/mixPlan';
import type {SampleEncoding} from '../../shared/projectAudio';
import type {Project, VoiceTimings} from '../../shared/types';

// ---------------------------------------------------------------- signals

/** Value of channel `ch` at frame `i`. */
export type Signal = (i: number, ch: number) => number;

export const silence: Signal = () => 0;
export const constant =
  (v: number): Signal =>
  () =>
    v;
export const tone =
  (hz: number, amp = 0.5, rate = MIX_RATE): Signal =>
  (i) =>
    amp * Math.sin((2 * Math.PI * hz * i) / rate);
/** One frame of `amp` at frame `at`, silence elsewhere. */
export const click =
  (at: number, amp = 1): Signal =>
  (i) =>
    i === at ? amp : 0;
/** A rising ramp: frame i has the value (i + 1) · step, so every frame is told apart. */
export const ramp =
  (step: number): Signal =>
  (i, ch) =>
    (i + 1) * step * (ch === 0 ? 1 : -1);
/** White noise in ±amp that is the same on every run (a 32-bit generator seeded per channel). */
export const noise = (seed: number, amp = 0.5): Signal => {
  const cache = new Map<number, Float32Array>();
  return (i, ch) => {
    let block = cache.get(ch);
    if (!block || block.length <= i) {
      const n = Math.max(1024, 2 * (i + 1));
      block = new Float32Array(n);
      let s = (seed * 2654435761 + ch * 40503 + 1) >>> 0;
      for (let k = 0; k < n; k++) {
        s ^= s << 13;
        s >>>= 0;
        s ^= s >>> 17;
        s ^= s << 5;
        s >>>= 0;
        block[k] = amp * (s / 0x80000000 - 1);
      }
      cache.set(ch, block);
    }
    return block[i];
  };
};

/** `frames` frames of a signal as one array per channel. */
export const render = (signal: Signal, frames: number, channels = 2): Float32Array[] => Array.from({length: channels}, (_, ch) => Float32Array.from({length: frames}, (_v, i) => signal(i, ch)));

// ---------------------------------------------------------------- WAV files

export type WavSpec = {
  frames: number;
  channels?: number;
  encoding?: SampleEncoding | 'u8';
  rate?: number;
  /** Write the format as WAVE_FORMAT_EXTENSIBLE, as encoders do for 24 bit and for float. */
  extensible?: boolean;
  /** Put a LIST chunk (metadata) before the data, as encoders do. */
  list?: boolean;
};

const BYTES = {u8: 1, s16: 2, s24: 3, f32: 4} as const;

/** A RIFF/WAVE file with the given frames. Integer encodings round to the nearest step. */
export const wavBytes = (spec: WavSpec, signal: Signal): Buffer => {
  const channels = spec.channels ?? 1;
  const encoding = spec.encoding ?? 's16';
  const rate = spec.rate ?? MIX_RATE;
  const width = BYTES[encoding];
  const data = Buffer.alloc(spec.frames * channels * width);
  for (let i = 0; i < spec.frames; i++) {
    for (let ch = 0; ch < channels; ch++) {
      const v = signal(i, ch);
      const at = (i * channels + ch) * width;
      if (encoding === 'f32') data.writeFloatLE(v, at);
      else if (encoding === 's16') data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32768))), at);
      else if (encoding === 's24') data.writeIntLE(Math.max(-8388608, Math.min(8388607, Math.round(v * 8388608))), at, 3);
      else data.writeUInt8(Math.max(0, Math.min(255, Math.round(v * 128 + 128))), at);
    }
  }
  const tag = encoding === 'f32' ? 3 : 1;
  const fmt = Buffer.alloc(spec.extensible ? 40 : 16);
  fmt.writeUInt16LE(spec.extensible ? 0xfffe : tag, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(rate, 4);
  fmt.writeUInt32LE(rate * channels * width, 8);
  fmt.writeUInt16LE(channels * width, 12);
  fmt.writeUInt16LE(width * 8, 14);
  if (spec.extensible) {
    fmt.writeUInt16LE(22, 16);
    fmt.writeUInt16LE(width * 8, 18);
    fmt.writeUInt32LE(channels === 1 ? 4 : 3, 20);
    // The sub-format: the format tag followed by the fixed part of the KSDATAFORMAT GUIDs.
    Buffer.from([tag, 0, 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71]).copy(fmt, 24);
  }
  const chunk = (id: string, body: Buffer) => {
    const head = Buffer.alloc(8);
    head.write(id, 0, 'ascii');
    head.writeUInt32LE(body.length, 4);
    return Buffer.concat([head, body, Buffer.alloc(body.length % 2)]);
  };
  const parts = [chunk('fmt ', fmt)];
  if (spec.list) parts.push(chunk('LIST', Buffer.from('INFOISFT\u0005\u0000\u0000\u0000test\u0000\u0000', 'latin1')));
  parts.push(chunk('data', data));
  const body = Buffer.concat([Buffer.from('WAVE', 'ascii'), ...parts]);
  const head = Buffer.alloc(8);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
};

export const writeWav = (file: string, spec: WavSpec, signal: Signal): string => {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, wavBytes(spec, signal));
  return file;
};

// ---------------------------------------------------------------- a project with a voiceover

export type AudioProjectOptions = {
  /** Length of the voiceover in seconds (default 4). */
  seconds?: number;
  /** The voiceover's signal (default: a 220 Hz tone at 0.25). */
  voice?: Signal;
  /** Start of each narration beat in seconds (default [0, 1, 2.5]); [] leaves the voiceover untimed. */
  beats?: number[];
  fps?: number;
  extra?: Partial<Project>;
};

/** The timings of a voiceover whose beats start at `starts` (seconds) on the frame grid of `fps`:
 * the video is exactly as long as the voiceover. */
export const timingsFor = (starts: number[], seconds: number, fps: number): VoiceTimings => {
  const from = starts.map((s) => Math.round(s * fps));
  const total = Math.round(seconds * fps);
  return {
    audio: {file: 'assets/voiceover.wav', duration: seconds},
    grid: {fps, total},
    beats: starts.map((s, i) => ({index: i, start: s, end: starts[i + 1] ?? seconds, text: `beat ${i}`, from: from[i], frames: (from[i + 1] ?? total) - from[i]})),
    words: [],
  };
};

export const writeTimings = (dir: string, starts: number[], seconds: number, fps: number): void => {
  fs.mkdirSync(path.join(dir, 'voice'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'voice', 'timings.json'), JSON.stringify(timingsFor(starts, seconds, fps)));
};

/**
 * A saved-looking project folder with a mono 16-bit voiceover and its timings. No scene source is
 * written and no view is asked for, so nothing is ever rendered for it.
 */
export const writeAudioProject = (projectsDir: string, id: string, opts: AudioProjectOptions = {}): {dir: string; project: Project} => {
  const dir = path.join(projectsDir, id);
  const seconds = opts.seconds ?? 4;
  const fps = opts.fps ?? 60;
  const beats = opts.beats ?? [0, 1, 2.5];
  fs.mkdirSync(path.join(dir, 'scenes'), {recursive: true});
  writeWav(path.join(dir, 'assets', 'voiceover.wav'), {frames: Math.round(seconds * MIX_RATE), channels: 1, encoding: 's16'}, opts.voice ?? tone(220, 0.25));
  if (beats.length) writeTimings(dir, beats, seconds, fps);
  const now = new Date().toISOString();
  const project: Project = {
    version: 1,
    id,
    name: 'Working title',
    createdAt: now,
    updatedAt: now,
    fps,
    width: 1920,
    height: 1080,
    audio: {file: 'assets/voiceover.wav', original: 'assets/voiceover.wav', duration: seconds},
    brief: '',
    mode: 'quantitative',
    build: {state: 'done'},
    scenes: [],
    timeline: {slots: beats.map((_, beat) => ({beat, sceneId: null}))},
    agent: {sessionId: null, sessionStartedAt: null},
    exports: {},
    ...opts.extra,
  };
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(project, null, 2));
  return {dir, project};
};

// ---------------------------------------------------------------- stand-in effects

// Effects whose output is known exactly, in the shape a real chain has (a list of devices with
// `on` and `params`), so the mix can be checked against arithmetic done by hand:
//   t-delay   {frames}  the input `frames` later; reports that latency
//   t-gain    {gain}    the input times `gain`
//   t-onepole {a}       y[n] = y[n−1] + a·(x[n] − y[n−1]) per channel
//   t-late    {frames}  reports a latency of `frames` but passes the input through unchanged
export type FakeDevice = {uid: string; type: 't-delay' | 't-gain' | 't-onepole' | 't-late'; on: boolean; collapsed: boolean; params: Record<string, number>};

let fakeUid = 0;
export const fakeDevice = (type: FakeDevice['type'], params: Record<string, number>, on = true): Device => ({uid: `t${++fakeUid}`, type, on, collapsed: false, params}) as unknown as Device;

const asFake = (devices: readonly Item[]): FakeDevice[] => (devices as unknown as FakeDevice[]).filter((d) => d.on);

/** Latency in frames of a chain of stand-in effects. */
export const fakeLatency = (devices: readonly Item[]): number => asFake(devices).reduce((n, d) => n + (d.type === 't-delay' || d.type === 't-late' ? d.params.frames : 0), 0);

/** What a chain of stand-in effects sounds like, for cache keys: type and parameters in order. */
export const fakeSignature = (devices: readonly Item[]): string => JSON.stringify(asFake(devices).map((d) => [d.type, d.params]));

/** The stand-in effects as the mix plan asks about chains. */
export const fakeFx: PlanFx = {devices: (items) => flattenChain(items).filter((d) => d.on), latency: fakeLatency, signature: fakeSignature};

export type FakeChain = {latency: number; process(inL: Float32Array, inR: Float32Array | null, outL: Float32Array, outR: Float32Array, n: number): number; calls: number[]};

/** A streaming runner for a chain of stand-in effects, with the call signature of the real one.
 * `calls` lists the block sizes it was run with. */
export const fakeChain = (devices: readonly Item[]): FakeChain => {
  const stages = asFake(devices).map((d) => {
    if (d.type === 't-delay') {
      const k = d.params.frames;
      const ring = [new Float32Array(k), new Float32Array(k)];
      let pos = 0;
      return (l: Float32Array, r: Float32Array, n: number) => {
        if (k === 0) return;
        for (let i = 0; i < n; i++) {
          const a = ring[0][pos];
          const b = ring[1][pos];
          ring[0][pos] = l[i];
          ring[1][pos] = r[i];
          l[i] = a;
          r[i] = b;
          if (++pos === k) pos = 0;
        }
      };
    }
    if (d.type === 't-gain') {
      const g = d.params.gain;
      return (l: Float32Array, r: Float32Array, n: number) => {
        for (let i = 0; i < n; i++) {
          l[i] *= g;
          r[i] *= g;
        }
      };
    }
    if (d.type === 't-onepole') {
      const a = d.params.a;
      const y = [0, 0];
      return (l: Float32Array, r: Float32Array, n: number) => {
        for (let i = 0; i < n; i++) {
          y[0] = Math.fround(y[0] + a * (l[i] - y[0]));
          y[1] = Math.fround(y[1] + a * (r[i] - y[1]));
          l[i] = y[0];
          r[i] = y[1];
        }
      };
    }
    return () => undefined;
  });
  const calls: number[] = [];
  return {
    latency: fakeLatency(devices),
    calls,
    process(inL, inR, outL, outR, n) {
      calls.push(n);
      const r = inR ?? inL;
      // Right first: the right input may be the left input, which may be the left output.
      if (r !== outR) outR.set(r.subarray(0, n));
      if (inL !== outL) outL.set(inL.subarray(0, n));
      for (const stage of stages) stage(outL, outR, n);
      return 0;
    },
  };
};

/** The whole-signal result of a chain of stand-in effects (`l` and `r` are not changed). */
export const runFakeChain = (devices: readonly Item[], l: Float32Array, r: Float32Array): {l: Float32Array; r: Float32Array} => {
  const outL = Float32Array.from(l);
  const outR = Float32Array.from(r);
  fakeChain(devices).process(outL, outR, outL, outR, outL.length);
  return {l: outL, r: outR};
};

/** Largest absolute difference between two signals of the same length. */
export const maxDiff = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  if (a.length !== b.length) return Infinity;
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
};
