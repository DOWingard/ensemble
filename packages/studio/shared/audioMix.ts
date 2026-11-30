// The mix of a project (format 2): what is heard, and how the picture fades.
//
// Channels. `channels[0]` is always `a1`, the voiceover: it plays the project's voiceover file and
// holds no clips. Every further channel is a background channel (`a2`, `a3`, …, all named
// "Background") holding clips of the project's stored samples at explicit times; background
// channels can be added and deleted. Each channel has a mute, a fader, a fade in and out over the
// whole video and an effect chain; the master has an effect chain. Ducking lowers the sum of the
// background channels while the voiceover speaks (shared/ducker.ts).
//
// Signal path, the same for the viewer and the export (shared/mixPlan.ts describes it in frames):
//   clips → channel chain → channel fader ─┐ (background channels summed)
//                                          ├→ ducker, keyed by the voiceover → ┐
//   voiceover → chain → fader ─────────────────────────────────────────────────┴→ master chain → limiter
//
// Fade factor at timeline time t (seconds) over a span [0, end):
//   f(t) = min(1, t / fadeIn) · min(1, (end − t) / fadeOut)     (a zero fade is a factor 1)
// Channel gain = gain · f(t), 0 when muted; picture = f(t) (0 = black). For every channel `end` is
// the end of the video: a fade-out reaches silence exactly there, and nothing is heard past it.
//
// Times are seconds on the sample grid of 48 kHz: t = n / 48000 for an integer n. A clip plays the
// part [in, out) of its sample from `start` on the timeline; clips of one channel may overlap, and
// then both sound.
import type {Item} from '@ensemble/fx';
import type {DuckParams} from './ducker';
import {CLIP_ID_RE, SAMPLE_ID_RE, type ClipId, type SampleId} from './projectAudio';

export type {ClipId, SampleId} from './projectAudio';

export const MIX_FORMAT = 2 as const;
/** Sample rate of the mix and of every stored sample. */
export const MIX_RATE = 48000;
export const VOICE_CHANNEL = 'a1';
export const CHANNEL_ID_RE = /^a[1-9][0-9]{0,2}$/;
/** `a1` is the voiceover; `a2`, `a3`, … are background channels. An id never changes and is never
 * given to a second channel, so what refers to a channel cannot end up on another one. */
export type ChannelId = string;

/** Longest fade a channel slider allows, seconds. */
export const FADE_MAX = 5;

export const MIX_LIMITS = {
  backgrounds: 16,
  clipsPerChannel: 2000,
  /** Devices of one effect chain, groups counted by their members. */
  devicesPerChain: 16,
  /** Shortest clip, seconds (a sample shorter than this plays whole). */
  clipSeconds: 0.01,
  /** Largest clip gain, linear (+12 dB). */
  clipGain: 4,
} as const;

/** An effect chain as the effects package stores it: devices and one-level groups of devices. */
export type FxChain = {devices: Item[]};

/** A clip follows a narration beat: when the voiceover is re-timed, its start becomes the start
 * of the beat plus `offset`. `beat` counts from 0; `offset` is in seconds and may be negative. */
export type Anchor = {beat: number; offset: number};

export type MixClip = {
  id: ClipId;
  sample: SampleId;
  /** Timeline seconds of the first audible frame, >= 0. */
  start: number;
  /** Seconds into the sample where the clip begins, >= 0. */
  in: number;
  /** Seconds into the sample where it ends, in < out <= the sample's length. */
  out: number;
  /** Linear, 0 … MIX_LIMITS.clipGain. */
  gain: number;
  /** Seconds, 0 … (out − in). */
  fadeIn: number;
  /** Seconds, 0 … (out − in − fadeIn). */
  fadeOut: number;
  anchor?: Anchor;
};

export type MixChannel = {
  id: ChannelId;
  mute: boolean;
  /** Linear amplitude, 0 (−∞ dB) … 1 (0 dB). */
  gain: number;
  /** Seconds, 0 … FADE_MAX, over the whole video. */
  fadeIn: number;
  fadeOut: number;
  fx: FxChain;
  /** Always empty on the voiceover channel. */
  clips: MixClip[];
};

/** Fade from/to black of the whole video, seconds (0 … FADE_MAX). */
export type VideoFade = {fadeIn: number; fadeOut: number};

export type AudioMix = {
  format: 2;
  v1: VideoFade;
  /** The voiceover first, then the background channels in lane order. */
  channels: MixChannel[];
  /** The number the next new background channel gets (its id is `a<n>`); larger than the number
   * of every channel there has been. */
  nextChannel: number;
  master: {fx: FxChain};
  /** Acts on the sum of the background channels. */
  duck: DuckParams;
};

/** What measuring a finished mix gives. `lufs`: integrated loudness, null when too little sounds
 * to measure; `peakDb`: largest sample in dBFS, null for silence; `limitedDb`: the most the output
 * limiter reduced; `limitedFrames`: frames it changed; `channels`: strips that sounded. */
export type MixStats = {seconds: number; lufs: number | null; peakDb: number | null; limitedDb: number; limitedFrames: number; channels: number; ms: number};

export const DEFAULT_VIDEO_FADE: VideoFade = {fadeIn: 0, fadeOut: 0};

/** Ducking off (amount 0); the rest are the settings it starts from when turned up. */
export const DEFAULT_DUCK: DuckParams = {amount: 0, threshold: -40, attack: 0.02, hold: 0.25, release: 0.5, curve: 'exponential', spectral: false};

/** Ranges of the ducking controls (seconds, dBFS). */
export const DUCK_LIMITS = {threshold: [-70, 0], attack: [0, 0.5], hold: [0, 2], release: [0, 5]} as const;

/** A channel as it starts: unmuted, full level, no fades, no effects, no clips. */
export const newChannel = (id: ChannelId): MixChannel => ({id, mute: false, gain: 1, fadeIn: 0, fadeOut: 0, fx: {devices: []}, clips: []});

/** The mix of a project that never changed it: the voiceover alone at full level, no effects. */
export const defaultMix = (): AudioMix => ({
  format: MIX_FORMAT,
  v1: {...DEFAULT_VIDEO_FADE},
  channels: [newChannel(VOICE_CHANNEL)],
  nextChannel: 2,
  master: {fx: {devices: []}},
  duck: {...DEFAULT_DUCK},
});

// ---------------------------------------------------------------- the sample grid

/** A time in seconds as a whole number of frames. Both renderers convert with this. */
export const toFrames = (seconds: number): number => Math.round(seconds * MIX_RATE);
/** A time in seconds put on the sample grid. */
export const snapTime = (seconds: number): number => Math.round(seconds * MIX_RATE) / MIX_RATE;

// ---------------------------------------------------------------- reading a mix

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const between = (v: unknown, lo: number, hi: number): v is number => num(v) && v >= lo && v <= hi;
/** Slack for sums of grid times, which carry float rounding. */
const EPS = 1e-9;

const chainProblem = (v: unknown, where: string): string | null => {
  if (!isObj(v) || !Array.isArray(v.devices)) return `${where}: fx must be {devices: []}`;
  for (const it of v.devices) {
    if (!isObj(it) || typeof it.uid !== 'string' || typeof it.type !== 'string') return `${where}: an effect has no uid or type`;
    if (it.type === 'group' && (!Array.isArray(it.devices) || it.devices.some((d) => !isObj(d) || typeof d.uid !== 'string' || typeof d.type !== 'string'))) return `${where}: a group of effects is malformed`;
  }
  return null;
};

const clipProblem = (c: unknown): string | null => {
  if (!isObj(c)) return 'a clip is not an object';
  if (typeof c.id !== 'string' || !CLIP_ID_RE.test(c.id)) return 'a clip has no valid id';
  const at = `clip ${c.id}`;
  if (typeof c.sample !== 'string' || !SAMPLE_ID_RE.test(c.sample)) return `${at}: sample is not a sample id`;
  if (!num(c.start) || c.start < 0) return `${at}: start must be a time >= 0`;
  if (!num(c.in) || c.in < 0 || !num(c.out) || !(c.out > c.in)) return `${at}: in and out must be times with 0 <= in < out`;
  if (!between(c.gain, 0, MIX_LIMITS.clipGain)) return `${at}: gain is out of range`;
  if (!num(c.fadeIn) || c.fadeIn < 0 || !num(c.fadeOut) || c.fadeOut < 0 || c.fadeIn + c.fadeOut > c.out - c.in + EPS) return `${at}: the fades do not fit the clip`;
  if (c.anchor !== undefined && (!isObj(c.anchor) || !Number.isInteger(c.anchor.beat) || (c.anchor.beat as number) < 0 || !num(c.anchor.offset))) return `${at}: anchor must be {beat, offset}`;
  return null;
};

const duckProblem = (d: unknown): string | null => {
  if (!isObj(d)) return 'duck is not an object';
  if (!between(d.amount, 0, 1) || !num(d.threshold) || !num(d.attack) || !num(d.hold) || !num(d.release)) return 'duck: amount, threshold, attack, hold and release must be numbers';
  if (d.curve !== 'linear' && d.curve !== 'exponential') return 'duck: curve must be "linear" or "exponential"';
  if (typeof d.spectral !== 'boolean') return 'duck: spectral must be a boolean';
  return null;
};

/** The number in a channel id: 1 for `a1`, 2 for `a2`. */
export const channelNumber = (id: ChannelId): number => Number(id.slice(1));

/** What stops `v` from being a mix of this format, or null when it is one. */
export const mixProblem = (v: unknown): string | null => {
  if (!isObj(v)) return 'the mix is not an object';
  if (v.format !== MIX_FORMAT) return `the mix is not of format ${MIX_FORMAT}`;
  if (!isObj(v.v1) || !between(v.v1.fadeIn, 0, FADE_MAX) || !between(v.v1.fadeOut, 0, FADE_MAX)) return 'v1 must be {fadeIn, fadeOut} within the fade range';
  if (!Array.isArray(v.channels) || !v.channels.length) return 'the mix has no channels';
  if (v.channels.length > MIX_LIMITS.backgrounds + 1) return 'the mix has too many channels';
  const ids = new Set<string>();
  const clipIds = new Set<string>();
  for (const [i, ch] of v.channels.entries()) {
    if (!isObj(ch) || typeof ch.id !== 'string' || !CHANNEL_ID_RE.test(ch.id)) return `channel ${i} has no valid id`;
    if ((i === 0) !== (ch.id === VOICE_CHANNEL)) return `the voiceover channel ${VOICE_CHANNEL} must be the first channel and only that`;
    if (ids.has(ch.id)) return `two channels are called ${ch.id}`;
    ids.add(ch.id);
    if (typeof ch.mute !== 'boolean' || !between(ch.gain, 0, 1) || !between(ch.fadeIn, 0, FADE_MAX) || !between(ch.fadeOut, 0, FADE_MAX)) return `channel ${ch.id}: mute, gain or fades are out of range`;
    const fx = chainProblem(ch.fx, `channel ${ch.id}`);
    if (fx) return fx;
    if (!Array.isArray(ch.clips) || ch.clips.length > MIX_LIMITS.clipsPerChannel) return `channel ${ch.id}: clips must be a list of at most ${MIX_LIMITS.clipsPerChannel}`;
    if (i === 0 && ch.clips.length) return 'the voiceover channel cannot hold clips';
    for (const c of ch.clips) {
      const bad = clipProblem(c);
      if (bad) return bad;
      const id = (c as MixClip).id;
      if (clipIds.has(id)) return `two clips are called ${id}`;
      clipIds.add(id);
    }
  }
  if (!Number.isInteger(v.nextChannel) || [...ids].some((id) => channelNumber(id) >= (v.nextChannel as number))) return 'nextChannel must be larger than the number of every channel';
  if (!isObj(v.master)) return 'the mix has no master';
  const fx = chainProblem(v.master.fx, 'master');
  if (fx) return fx;
  return duckProblem(v.duck);
};

// A mix is checked once per object: the page asks for the mix of the same project object often.
const checked = new WeakMap<object, string | null>();
const problemOf = (v: unknown): string | null => {
  if (!isObj(v)) return mixProblem(v);
  let p = checked.get(v);
  if (p === undefined) {
    p = mixProblem(v);
    checked.set(v, p);
  }
  return p;
};

export const isAudioMix = (v: unknown): v is AudioMix => problemOf(v) === null;

/** Why a project's stored mix cannot be used, or null when it has none or a usable one. Such a
 * mix is left as it is: nothing writes over it. */
export const storedMixProblem = (p: {audioMix?: unknown}): string | null => (p.audioMix === undefined ? null : problemOf(p.audioMix));

/** The project's mix. A project whose mix was never changed has none and plays with the defaults,
 * and so does one whose stored mix is not of this format (see storedMixProblem). */
export const mixOf = (p: {audioMix?: unknown}): AudioMix => (isAudioMix(p.audioMix) ? p.audioMix : defaultMix());

// ---------------------------------------------------------------- channels and clips

export const isVoice = (id: ChannelId): boolean => id === VOICE_CHANNEL;
/** Every background channel has the same name; the tag tells them apart. */
export const channelName = (id: ChannelId): string => (isVoice(id) ? 'Voiceover' : 'Background');
/** The tag a channel is shown with: its position among the lanes ("A1", "A2", …), so the tags
 * stay consecutive after a channel was deleted. "" for a channel the mix does not have. */
export const channelTag = (mix: AudioMix, id: ChannelId): string => {
  const i = mix.channels.findIndex((c) => c.id === id);
  return i < 0 ? '' : `A${i + 1}`;
};
export const findChannel = (mix: AudioMix, id: ChannelId): MixChannel | null => mix.channels.find((c) => c.id === id) ?? null;
export const backgroundChannels = (mix: AudioMix): MixChannel[] => mix.channels.slice(1);
export const findClip = (mix: AudioMix, clipId: ClipId): {channel: MixChannel; clip: MixClip} | null => {
  for (const channel of mix.channels) {
    const clip = channel.clips.find((c) => c.id === clipId);
    if (clip) return {channel, clip};
  }
  return null;
};
/** Clips of the mix that play `sample`. */
export const clipsOfSample = (mix: AudioMix, sample: SampleId): {channel: MixChannel; clip: MixClip}[] =>
  mix.channels.flatMap((channel) => channel.clips.filter((clip) => clip.sample === sample).map((clip) => ({channel, clip})));

/** Id of the next new background channel. Ids are not given twice; only when the numbers run out
 * does the smallest free one come back into use. */
export const nextChannelId = (mix: AudioMix): {id: ChannelId; nextChannel: number} => {
  const used = new Set(mix.channels.map((c) => channelNumber(c.id)));
  let n = Math.max(2, mix.nextChannel, 1 + Math.max(...used));
  if (n > 999) for (n = 2; used.has(n); n++);
  return {id: `a${n}`, nextChannel: Math.max(mix.nextChannel, n + 1)};
};

// ---------------------------------------------------------------- clamps

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export const clampVideoFade = (v: VideoFade): VideoFade => ({
  fadeIn: clamp(v.fadeIn, 0, FADE_MAX),
  fadeOut: clamp(v.fadeOut, 0, FADE_MAX),
});

const within = (v: number, [lo, hi]: readonly [number, number]) => clamp(v, lo, hi);

export const clampDuck = (d: DuckParams): DuckParams => ({
  amount: clamp(d.amount, 0, 1),
  threshold: within(d.threshold, DUCK_LIMITS.threshold),
  attack: within(d.attack, DUCK_LIMITS.attack),
  hold: within(d.hold, DUCK_LIMITS.hold),
  release: within(d.release, DUCK_LIMITS.release),
  curve: d.curve === 'linear' ? 'linear' : 'exponential',
  spectral: !!d.spectral,
});

/** A channel's fader and fades put in range. */
export const clampChannel = <T extends {gain: number; fadeIn: number; fadeOut: number}>(c: T): T => ({
  ...c,
  gain: clamp(c.gain, 0, 1),
  fadeIn: clamp(c.fadeIn, 0, FADE_MAX),
  fadeOut: clamp(c.fadeOut, 0, FADE_MAX),
});

// ---------------------------------------------------------------- gain over time

/** Fade factor f(t) over [0, end); 0 outside it. */
export const fadeFactor = (f: VideoFade, t: number, end: number): number => {
  if (t < 0 || t >= end) return 0;
  const fin = f.fadeIn > 0 ? Math.min(1, t / f.fadeIn) : 1;
  const fout = f.fadeOut > 0 ? Math.min(1, (end - t) / f.fadeOut) : 1;
  return fin * fout;
};

/** Gain at time `t` of a channel audible over [0, end). The renderers use the same law on the
 * frame grid (shared/mixPlan.ts); this one is for drawing. */
export const channelGain = (c: Pick<MixChannel, 'mute' | 'gain' | 'fadeIn' | 'fadeOut'>, t: number, end: number): number => (c.mute || c.gain <= 0 ? 0 : c.gain * fadeFactor(c, t, end));

/** Opacity of the black over the picture at time `t` of a video of length `end` (0 = none). */
export const videoFadeBlack = (v: VideoFade, t: number, end: number): number => (v.fadeIn <= 0 && v.fadeOut <= 0 ? 0 : 1 - fadeFactor(v, Math.min(Math.max(0, t), end - 1e-6), end));

// Volume fader taper: position p ∈ [0, 1] (bottom → top), amplitude = p², i.e. 40·log10(p) dB:
// half way is −12 dB, a quarter −24 dB, the bottom −∞.
export const volumeToFader = (v: number) => Math.sqrt(Math.min(1, Math.max(0, v)));
export const faderToVolume = (p: number) => Math.min(1, Math.max(0, p)) ** 2;

/** Amplitude → dB (−Infinity at 0). */
export const volumeDb = (v: number) => (v > 0 ? 20 * Math.log10(v) : -Infinity);

/** A gain as text: "−∞ dB", "−6.0 dB", "0.0 dB", "+3.5 dB". */
export const fmtDb = (v: number) => {
  const db = volumeDb(v);
  if (db === -Infinity) return '−∞ dB';
  if (db > -0.05 && db < 0.05) return '0.0 dB';
  return `${db > 0 ? '+' : ''}${db.toFixed(1).replace('-', '−')} dB`;
};

// Ducking depth fader: position p ∈ [0, 1] → amount = 1 − (1 − p)², the volume taper mirrored:
// half way removes 12 dB, the bottom is off, the top is −∞ dB.
export const duckToFader = (amount: number) => 1 - Math.sqrt(1 - Math.min(1, Math.max(0, amount)));
export const faderToDuck = (p: number) => 1 - (1 - Math.min(1, Math.max(0, p))) ** 2;

/** Ducking depth as text: "Off", "12.0 dB" … "∞ dB". */
export const fmtDuckDepth = (amount: number) => {
  if (amount <= 1e-6) return 'Off';
  if (amount >= 1 - 1e-9) return '∞ dB';
  return `${(-20 * Math.log10(1 - amount)).toFixed(1)} dB`;
};
