// Declarations for `@ensemble/fx`: the chain format a host stores, the device
// registry, the chain model and its edits, alignment, gain helpers, the offline
// runner, loudness measurement and the logger hook.

// ---- chain format ---------------------------------------------------------

export type DeviceType = 'eq8' | 'gate' | 'glue' | 'saturator' | 'limiter';

export type Eq8Band = {
  on: boolean;
  type: 'lc48' | 'lc12' | 'lowshelf' | 'bell' | 'notch' | 'highshelf' | 'hc12' | 'hc48';
  /** 10..22000 Hz */
  freq: number;
  /** ±15 dB */
  gain: number;
  /** 0.1..18 */
  q: number;
};
export type Eq8Params = {
  /** exactly 8 */
  bands: Eq8Band[];
  /** ±24 dB */
  output: number;
  /** -100..200 % */
  scale: number;
  /** display only */
  analyzer: boolean;
};
export type GateParams = {
  /** -80..0 dB */
  threshold: number;
  /** 0..24 dB */
  return: number;
  /** 0.02..150 ms */
  attack: number;
  /** 0..1000 ms */
  hold: number;
  /** 1..3000 ms */
  release: number;
  /** -80 (= -inf)..0 dB */
  floor: number;
  flip: boolean;
  lookahead: 0 | 1 | 5;
  scHpf: 0 | 80 | 150;
};
export type GlueParams = {
  /** -40..0 dB */
  threshold: number;
  ratio: 2 | 4 | 10;
  /** one of 0.01, 0.1, 0.3, 1, 3, 10, 30 ms */
  attack: number;
  /** 'auto' or one of 0.1, 0.2, 0.4, 0.6, 0.8, 1.2 s */
  release: 'auto' | number;
  /** 0..20 dB */
  makeup: number;
  /** 0..100 % */
  mix: number;
  /** 0..24 dB */
  knee: number;
  /** 1..40 dB, 40 = off */
  range: number;
  /** 0 or 20..500 Hz */
  scHpf: number;
  softClip: boolean;
};
export type SaturatorParams = {
  curve: 'analog' | 'softsine' | 'medium' | 'hard' | 'fold' | 'digital';
  /** -6..36 dB */
  drive: number;
  /** 0..100 */
  bias: number;
  /** ±100 */
  colour: number;
  /** -36..0 dB */
  output: number;
  /** 0..100 % */
  mix: number;
  dc: boolean;
  softClip: boolean;
};
export type LimiterParams = {
  /** input gain, 0..24 dB */
  gain: number;
  /** -24..0 dBFS */
  ceiling: number;
  /** 1..1000 ms */
  release: number;
  /** ms */
  lookahead: 1 | 5;
};
export type ParamsOf = { eq8: Eq8Params; gate: GateParams; glue: GlueParams; saturator: SaturatorParams; limiter: LimiterParams };

export type Device<T extends DeviceType = DeviceType> = { uid: string; type: T; on: boolean; collapsed: boolean; params: ParamsOf[T] };
/** One level only: a group never holds a group. */
export type Group = { type: 'group'; uid: string; name: string; on: boolean; collapsed: boolean; devices: Device[] };
export type Item = Device | Group;
/** A device as the audio path sees it: `on` already includes its group's power. */
export type FlatDevice = Device;

// ---- device registry [devices.js] -------------------------------------------

export type Dsp<P = object> = {
  readonly type: DeviceType;
  /** The Eq8 | Gate | GlueComp | Saturator | Limiter instance (meters, tests). */
  readonly core: object;
  /** `outL` may be `inL`, `outR` may be `inR`, `inR` may be `inL`; `outL !== outR`. Returns non-finite events, 0 normally. */
  process(inL: Float32Array, inR: Float32Array, outL: Float32Array, outR: Float32Array, n: number): number;
  /** Clears signal state. */
  reset(): void;
  /** Sanitised, then smoothed by the device as usual. */
  setParams(params: unknown): void;
};

export type DeviceDescriptor<P = object> = {
  type: DeviceType;
  /** 'EQ 8' | 'Gate' | 'Glue Comp' | 'Saturator' | 'Limiter' */
  name: string;
  defaultParams(): P;
  /** Complete, in range, snapped; identity on defaultParams(). */
  sanitizeParams(params: unknown): P;
  /** Samples, may be fractional, >= 0. */
  latency(params: Partial<P> | undefined, sampleRate: number): number;
  /** Params without display-only keys. */
  soundParams(params: P): object;
  /** Throws RangeError unless sampleRate is finite and > 0. */
  createDsp(sampleRate: number, params?: unknown): Dsp<P>;
};

export const DEVICES: Readonly<{ [T in DeviceType]: DeviceDescriptor<ParamsOf[T]> }>;
export function deviceTypes(): DeviceType[];
export function getDevice(type: string): DeviceDescriptor<any> | null;

// ---- chain model [model.js] -----------------------------------------------

export const FX_DSP_VERSION: number;
export function isGroup(it: unknown): it is Group;
export function newUid(): string;
export function flattenChain(items: Item[]): FlatDevice[];
export function activeDevices(items: Item[]): FlatDevice[];
export function normalizeChain(items: unknown): Item[];
export function sanitizeChain(items: unknown, opts?: { maxDevices?: number }): { items: Item[]; problems: string[] };
export function chainLatency(items: Item[], sampleRate: number): number;
export function chainSignature(items: Item[]): string;

// ---- arrangement [arrange.js] ---------------------------------------------

export function walk(items: Item[]): { item: Item | Device; group: Group | null; index: number }[];
export function resolveSelection(items: Item[], uids: Iterable<string>): Item[];
export function moveItems(items: Item[], uids: string[], target: { groupUid: string | null; index: number }): Item[] | null;
export function groupItems(items: Item[], uids: string[], makeGroup: (devices: Device[]) => Group): { items: Item[]; group: Group } | null;
export function ungroupItems(items: Item[], uids: string[]): Item[] | null;
export function removeItem(items: Item[], uid: string): Item[];
export function signature(items: Item[]): string;

// ---- rack edits [rack-state.js] -------------------------------------------

export function addDevice(items: Item[], type: string, uid?: string): { items: Item[]; device: Device } | null;
export function setDeviceParams(items: Item[], uid: string, partial: object): Item[];
export function setItemOn(items: Item[], uid: string, on: boolean): Item[];
export function setItemCollapsed(items: Item[], uid: string, collapsed: boolean): Item[];
export function renameGroup(items: Item[], uid: string, name: string): Item[];
export function removeItems(items: Item[], uids: Iterable<string>): Item[];
export function effectiveOn(items: Item[], uid: string): boolean;
export function nextGroupName(items: Item[]): string;
export function diffChains(prev: Item[], next: Item[]): { order: boolean; layout: boolean; on: string[]; params: string[]; view: string[] };

// ---- alignment [align.js] -------------------------------------------------

export type Alignable = { readonly latency: number; setPad(samples: number): void; onLatency?: ((samples: number) => void) | null };
export function alignStrips(strips: Alignable[]): number;
export class StripGroup {
  constructor(opts?: { onLatency?(samples: number): void });
  /** Sets strip.onLatency so a change re-aligns. */
  add(strip: Alignable): void;
  remove(strip: Alignable): void;
  align(): number;
  readonly latency: number;
  readonly strips: Alignable[];
}

// ---- gain [gain.js] -------------------------------------------------------

export const FADER_TAU: number;
export function dbToGain(db: number | null): number;
export function gainToDb(gain: number): number;
export function faderToGain(position: number): number;
export function gainToFader(gain: number): number;
export function formatGainDb(gain: number): string;

// ---- offline [offline.js] -------------------------------------------------

export function createChainRunner(items: Item[], sampleRate: number): ChainRunner;
export class ChainRunner {
  readonly sampleRate: number;
  readonly devices: { uid: string; type: DeviceType; params: object }[];
  readonly skipped: { uid: string; type: string; reason: string }[];
  readonly latencyExact: number;
  readonly latency: number;
  process(inL: Float32Array, inR: Float32Array | null, outL: Float32Array, outR: Float32Array, n: number): number;
  flush(outL: Float32Array, outR: Float32Array, n?: number): number;
  reset(): void;
}
export class OfflineStrip implements Alignable {
  constructor(items: Item[], sampleRate: number, opts?: { gain?: number; muted?: boolean; pad?: number });
  readonly runner: ChainRunner;
  readonly latency: number;
  readonly pad: number;
  readonly delay: number;
  gain: number;
  muted: boolean;
  setPad(samples: number): void;
  process(inL: Float32Array, inR: Float32Array | null, outL: Float32Array, outR: Float32Array, n: number, pre?: { l: Float32Array; r: Float32Array }): number;
  flush(outL: Float32Array, outR: Float32Array, n?: number, pre?: { l: Float32Array; r: Float32Array }): number;
  reset(): void;
}

// ---- loudness [loudness.js] -----------------------------------------------

/** JSON-safe by construction: silence is `null`, never -Infinity. */
export type LoudnessResult = {
  /** LUFS, BS.1770 gated; null when no block passes the gates (always when duration < 400 ms). */
  integrated: number | null;
  /** LUFS, loudest 400 ms window (100 ms grid, zero padded); null only for digital silence / no samples. */
  momentaryMax: number | null;
  /** LUFS, loudest 3 s window (same grid, zero padded); null as above. */
  shortTermMax: number | null;
  /** Complete 400 ms gating blocks. */
  blocks: number;
  /** Blocks above both gates. */
  gatedBlocks: number;
  basis: 'integrated' | 'momentary-max' | 'none';
  /** integrated ?? momentaryMax: the figure `basis` names. */
  level: number | null;
  /** Seconds measured. */
  duration: number;
  /** dBFS */
  samplePeak: number | null;
  /** dBTP, only with {truePeak: true}. */
  truePeak?: number | null;
  /** NaN/Inf samples treated as 0. */
  nonFinite: number;
};
export type Biquad = { b0: number; b1: number; b2: number; a1: number; a2: number };

export const ABSOLUTE_GATE: -70;
export const RELATIVE_GATE: -10;
export type LoudnessOptions = { dualMono?: boolean; truePeak?: boolean; integrated?: boolean };
export function kWeighting(sampleRate: number): { shelf: Biquad; highpass: Biquad };
export class LoudnessMeter {
  constructor(sampleRate: number, channels: 1 | 2, opts?: LoudnessOptions);
  push(left: Float32Array, right?: Float32Array | null, frames?: number): void;
  /**
   * Join the next push to the previous one without the time between them: the filters
   * restart and no zeros are counted. Use it between separate regions (clips) of one
   * measurement instead of pushing silence, which would read short regions too quiet.
   */
  gap(): void;
  /** Last 400 ms, refreshed every 100 ms. */
  readonly momentary: number | null;
  /** Last 3 s. */
  readonly shortTerm: number | null;
  /** Snapshot so far; does not close the partial sub-block. */
  result(): LoudnessResult;
  /** Final; further push() throws until reset(). */
  finish(): LoudnessResult;
  reset(): void;
}
/** 1 or 2 arrays of equal length. */
export function measureLoudness(channels: Float32Array[], sampleRate: number, opts?: LoudnessOptions): LoudnessResult;
export function truePeak(channels: Float32Array[], sampleRate: number): number | null;
export function signalStats(channels: Float32Array[]): { samplePeak: number | null; dcOffset: number; clipped: number };
export function matchGains(levels: (number | null)[]): (number | null)[];

// ---- logging [log.js] -----------------------------------------------------

export type FxLogLevel = 'debug' | 'info' | 'warn' | 'error';
export type FxLogSink = (level: FxLogLevel, context: string, message: string, data?: Record<string, unknown>, error?: unknown) => void;
export type FxLogger = {
  debug(message: string, data?: object): void;
  info(message: string, data?: object): void;
  warn(message: string, data?: object): void;
  error(message: string, data?: object): void;
};
/** `null` restores the default (one JSON line per entry on the console). */
export function setLogger(sink: FxLogSink | null): void;
export function logger(context: string): FxLogger;
