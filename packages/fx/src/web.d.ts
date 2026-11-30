// Declarations for `@ensemble/fx/web`: the live chain, device modules and frames,
// the channel strip and strip alignment.
import type { Alignable, DeviceType, FlatDevice, Item } from './index.js';

export const DEVICE_TYPES: { [T in DeviceType]: () => Promise<{ default: DeviceModule }> };
export function loadModule(type: string): Promise<DeviceModule | null>;
export type DeviceModule = {
  id: DeviceType;
  name: string;
  width: number;
  processorUrl: string;
  processorName: string;
  latency: number | ((params: object | undefined, sampleRate: number) => number);
  defaultParams(): object;
  mountUI(
    body: HTMLElement,
    o: { params: object; setParams(partial: object): void; sampleRate?: number },
  ): { onMeter(msg: object): void; update(params: object): void; destroy(): void };
};
export function loadProcessor(ctx: BaseAudioContext, url: string): Promise<void>;
export function createFxNode(ctx: BaseAudioContext, mod: DeviceModule, params: object): Promise<AudioWorkletNode>;
export function deviceFrame(
  mod: { name: string; width: number },
  o?: { on?: boolean; onToggle?(on: boolean): void; onRemove?(): void },
): { el: HTMLElement; body: HTMLElement; setOn(on: boolean): void; setError(message: string | null): void };

export class Chain {
  constructor(
    ctx: BaseAudioContext,
    opts?: { meters?: boolean; live?: boolean; onMeter?(uid: string, msg: object): void; onDeviceError?(uid: string, message: string | null): void },
  );
  readonly ctx: BaseAudioContext;
  readonly input: GainNode;
  readonly output: GainNode;
  sync(devices: FlatDevice[]): Promise<void>;
  setParams(uid: string, params: object): void;
  setOn(uid: string, on: boolean): void;
  setMeters(target: boolean | Iterable<string>): void;
  /** Samples, fractional. */
  latency(devices: FlatDevice[]): number;
  destroy(): void;
}

export type StripLevel = { peak: [number, number]; rms: [number, number]; clipped: number; momentary: number | null };
export type StripOptions = {
  gain?: number;
  muted?: boolean;
  items?: Item[];
  live?: boolean;
  label?: string;
  onDeviceMeter?(uid: string, msg: object): void;
  onDeviceError?(uid: string, message: string | null): void;
  onLatency?(samples: number): void;
};
export class Strip implements Alignable {
  constructor(ctx: BaseAudioContext, opts?: StripOptions);
  readonly ctx: BaseAudioContext;
  /** Connect sources here. */
  readonly input: GainNode;
  /** Tap: after chain and pad, before the fader. */
  readonly preFader: GainNode;
  /** After fader and mute; connect to a bus, another strip or the destination. */
  readonly output: GainNode;
  /** Linear gain, 0 = silence. */
  readonly fader: AudioParam;
  readonly chain: Chain;
  /** Last value given to the constructor or setGain. */
  readonly gain: number;
  readonly muted: boolean;
  readonly devices: FlatDevice[];
  /** Whole samples. */
  readonly latency: number;
  readonly pad: number;
  /** latency + pad */
  readonly delay: number;
  onLatency: ((samples: number) => void) | null;
  setGain(gain: number, opts?: { ramp?: number }): void;
  setMuted(muted: boolean): void;
  setDevices(items: Item[]): Promise<void>;
  setPad(samples: number): void;
  setDeviceMeters(target: boolean | Iterable<string>): void;
  setMeter(listener: ((level: StripLevel) => void) | null, opts?: { point?: 'post' | 'pre'; rate?: number; loudness?: boolean }): Promise<void>;
  /** Pending device work done; latency is final. */
  ready(): Promise<void>;
  destroy(): void;
}
export { StripGroup, alignStrips, type Alignable } from './index.js';
