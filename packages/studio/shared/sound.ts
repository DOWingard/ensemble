// Generated sound effects: the engines an agent can write a sound in, what is measured of a
// rendered sound, how a kept sound remembers the way it was made, the progress of the stage that
// fills a build with sounds, and the two kinds of reference a sound request can point at.

import {CLIP_ID_RE, SAMPLE_ID_RE, type ClipId, type SampleId} from './projectAudio';
import {SCENE_ID_RE, type SceneId} from './types';

export const SFX_ENGINES = ['python', 'tone', 'csound', 'pd'] as const;
export type SfxEngineId = (typeof SFX_ENGINES)[number];
export const SFX_CLASSES = ['bed', 'hard', 'foley', 'design', 'trans', 'ui', 'toon'] as const;
export type SfxClass = (typeof SFX_CLASSES)[number];
export const SFX_SAMPLE_RATE = 48000;
/** Server name in the agent's MCP configuration; tool names are `mcp__ensemble__<tool>`. */
export const MCP_SERVER_NAME = 'ensemble';
export const SFX_TOOLS = ['sfx_engines', 'sfx_context', 'sfx_render', 'sfx_keep', 'sfx_place', 'sfx_change', 'sfx_remove', 'sfx_list'] as const;
export type SfxToolName = (typeof SFX_TOOLS)[number];

/** Where a sound should sit relative to the voice: `measure` of the sound = the voice's level + relVoiceLu. */
export type SfxLevel = {measure: 'integrated' | 'momentary'; relVoiceLu: number};

export type SfxStats = {
  durationSec: number;
  channels: 1 | 2;
  /** 20·log10(max|x|); silence is −200. */
  samplePeakDb: number;
  /** 4× oversampled. */
  truePeakDb: number;
  /** null when shorter than 0.4 s or no block passes the gate. */
  integratedLufs: number | null;
  /** 400 ms window; a shorter signal is padded with silence to 400 ms. */
  momentaryMaxLufs: number;
  /** 3 s window; null when shorter than 3 s. */
  shortTermMaxLufs: number | null;
  /** Largest |mean(x)| over the channels. */
  dc: number;
  /** Runs of two or more consecutive samples with |x| ≥ 0.999. */
  clippedRuns: number;
  /** Time of the first sample above −60 dBFS. */
  headMs: number;
  /** Peak of the last 10 ms, dBFS. */
  tailDb: number;
  /** Energy below 30 Hz relative to the total, dB. */
  subDb: number;
  /** RMS level of the 1–4 kHz band, dBFS. */
  voiceBandDb: number;
  /** Energy above 8 kHz relative to the 0.5–4 kHz band, dB. */
  airDb: number;
  centroidHz: number;
  /** Mean correlation of left and right; null for mono. */
  correlation: number | null;
  /** Loudest moment in stereo minus the same of the mono sum; null for mono. */
  monoDropLu: number | null;
};

export type SfxCheck = {id: string; pass: boolean; blocking: boolean; value?: number | string; limit?: string; hint?: string};

/** How a stored generated sound was made; enough to make it again or to remix it. */
export type SfxRecipe = {
  v: 1;
  engine: SfxEngineId;
  /** The engine and the libraries it ran with, e.g. "python 3.14.2 numpy 2.5.5". */
  engineVersion: string;
  code: string;
  seed: number;
  durationSec: number;
  channels: 1 | 2;
  class: SfxClass;
  /** What it was asked for, in the agent's words (at most 500 characters). */
  request: string;
  /** Offset of the transient that is synchronised to the picture, inside the sound. */
  transientMs: number | null;
  /** The target the stored sample was scaled to. */
  level: SfxLevel | null;
  /** Gain applied to the engine's output before storing. */
  bakeDb: number;
  /** Of the engine's interleaved 32-bit float output, before the gain. */
  renderSha256: string;
  /** Of the stored sample. */
  stats: SfxStats;
  origin: {role: 'chat' | 'soundDesigner'; sceneId?: SceneId; trace: string};
  /** The sample this one is a remix of. */
  parent?: SampleId;
  createdAt: string;
};

export type SfxEngineInfo = {
  id: SfxEngineId;
  available: boolean;
  version?: string;
  sandbox?: 'bwrap' | 'limits-only' | 'page';
  /** Why it is not available, in words the agent and the settings page can show. */
  reason?: string;
  /** True when the application can install it. */
  installable?: boolean;
};

/** Progress of the stage that fills a build with sounds; kept in the project's build state. */
export type SoundProgress = {
  state: 'running' | 'done' | 'stopped' | 'failed';
  /** Scenes the stage works on. */
  total: number;
  /** Scenes settled: filled, left silent on purpose, or failed. */
  done: number;
  /** Clips placed so far. */
  placed: number;
  /** Scenes the designer left without sounds on purpose. */
  silent: number;
  failed: SceneId[];
  /** True while the build waits for this stage in its last step. */
  holdingBuild?: boolean;
  startedAt: string;
  finishedAt?: string;
  error?: string;
};

// ---------- references ----------
/** A sound: a stored sample of the project, or one placed clip of it. `name` is its label when
 * the reference was made. */
export type SoundRef = {
  kind: 'sound';
  sample: SampleId;
  clip?: {id: ClipId; channel: string; start: number};
  name: string;
  generated: boolean;
};
/** A moment on one audio channel, in seconds from the start of the video. `a1` is the voiceover. */
export type ChannelPointRef = {kind: 'channel-point'; channel: string; time: number; sceneId?: SceneId};

/**
 * The sound kinds' part of the reference union: the chat acts on a sound and on a moment of a
 * channel (the agent gets the sound tools and a description of what the reference points at).
 */
export type SoundRefs = SoundRef | ChannelPointRef;
const SOUND_REFS_ACCEPTED: boolean = true;

export const isSoundRef = (r: {kind: string}): r is SoundRef | ChannelPointRef => r.kind === 'sound' || r.kind === 'channel-point';

/** Short log tag of what a sound reference points at: "sound:k0a1b2c3d4e", "channel-point:a1@12.50". */
export const soundRefTag = (r: SoundRef | ChannelPointRef): string => (r.kind === 'sound' ? `sound:${r.clip?.id ?? r.sample}` : `channel-point:${r.channel}@${r.time.toFixed(2)}`);
/** The scene a sound reference points at: only a moment on a channel can name one. */
export const soundRefSceneId = (r: SoundRef | ChannelPointRef): SceneId | null => (r.kind === 'channel-point' ? (r.sceneId ?? null) : null);

const NAME_MAX = 120;
const CHANNEL_MAX = 200;
const TIME_MAX = 86_400;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const channelOk = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= CHANNEL_MAX && !v.includes('\0');
const timeOk = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= TIME_MAX;

/**
 * Reads an untrusted reference of one of the two kinds: the reference with only its known fields,
 * or null when it is malformed. A sample and a clip are named by their ids; a scene id that is not
 * one is left out; the label is trimmed and cut to its limit.
 */
export const parseSoundRef = (raw: unknown): SoundRef | ChannelPointRef | null => {
  if (!isRecord(raw)) return null;
  if (raw.kind === 'sound') {
    if (typeof raw.sample !== 'string' || !SAMPLE_ID_RE.test(raw.sample)) return null;
    if (typeof raw.name !== 'string' || typeof raw.generated !== 'boolean') return null;
    const ref: SoundRef = {kind: 'sound', sample: raw.sample, name: raw.name.trim().slice(0, NAME_MAX), generated: raw.generated};
    if (raw.clip !== undefined) {
      const c = raw.clip;
      if (!isRecord(c) || typeof c.id !== 'string' || !CLIP_ID_RE.test(c.id) || !channelOk(c.channel) || !timeOk(c.start)) return null;
      ref.clip = {id: c.id, channel: c.channel, start: c.start};
    }
    return ref;
  }
  if (raw.kind === 'channel-point') {
    if (!channelOk(raw.channel) || !timeOk(raw.time)) return null;
    const ref: ChannelPointRef = {kind: 'channel-point', channel: raw.channel, time: raw.time};
    if (typeof raw.sceneId === 'string' && SCENE_ID_RE.test(raw.sceneId)) ref.sceneId = raw.sceneId;
    return ref;
  }
  return null;
};

/** The reference when it is well formed and references of its kind are accepted; null otherwise. */
export const validSoundRef = (raw: unknown): SoundRefs | null => (SOUND_REFS_ACCEPTED ? (parseSoundRef(raw) as SoundRefs | null) : null);
