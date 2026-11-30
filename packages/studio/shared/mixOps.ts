// Changes to a mix, as operations. Every change to a project's mix is one of these, applied by one
// pure function: the server validates and applies a request with it, and the page applies the
// operations it has sent but not yet heard back about with the same function, so both agree on
// what an operation does and on what is refused.
//
// An operation never repairs a wrong target (a channel, clip or sample that does not exist is an
// error), but it does put numbers in range: times go on the sample grid, a clip is cut to its
// sample, gains and fades are clamped.
//
// Anchors. A clip can follow a narration beat, so it stays with its scene when the voiceover is
// re-timed: `anchor = {beat, offset}` with offset = start − start of the beat. A new clip of at
// most ANCHOR_AUTO_MAX seconds is anchored to the beat it starts in (when the voiceover has been
// timed); moving an anchored clip re-anchors it to the beat it lands in. `start` is what plays:
// nothing reads the anchor except a re-timing.
import type {DuckParams} from './ducker';
import {
  CHANNEL_ID_RE,
  MIX_LIMITS,
  MIX_RATE,
  VOICE_CHANNEL,
  clampChannel,
  clampDuck,
  clampVideoFade,
  findClip,
  newChannel,
  nextChannelId,
  snapTime,
  toFrames,
  type Anchor,
  type AudioMix,
  type ChannelId,
  type MixChannel,
  type MixClip,
  type VideoFade,
} from './audioMix';
import type {Item} from '@ensemble/fx';
import {CLIP_ID_RE, SAMPLE_ID_RE, type ClipId, type SampleId} from './projectAudio';

/** A new clip no longer than this (seconds) follows the beat it starts in. */
export const ANCHOR_AUTO_MAX = 30;
/** Most operations one request may carry. */
export const MIX_OPS_MAX = 200;
/** In `clip.place`: the channel the nearest earlier `channel.add` of the same request made. */
export const NEW_CHANNEL = '$new';

/** `anchor`: 'auto' (the default) follows the beat the clip starts in when it is short enough,
 * `{beat}` follows that beat, null follows none. `in` and `out` default to the whole sample. */
export type ClipInput = {id?: ClipId; sample: SampleId; start: number; in?: number; out?: number; gain?: number; fadeIn?: number; fadeOut?: number; anchor?: {beat: number} | null | 'auto'};
/** `channel` moves the clip to another background channel. */
export type ClipPatch = {channel?: ChannelId; sample?: SampleId; start?: number; in?: number; out?: number; gain?: number; fadeIn?: number; fadeOut?: number; anchor?: {beat: number} | null};
export type ChannelPatch = {gain?: number; mute?: boolean; fadeIn?: number; fadeOut?: number};

export type MixOp =
  | {op: 'channel.add'}
  | {op: 'channel.remove'; channel: ChannelId}
  | {op: 'channel.set'; channel: ChannelId; patch: ChannelPatch}
  | {op: 'fx.set'; target: ChannelId | 'master'; devices: Item[]}
  | {op: 'clip.place'; channel: ChannelId | typeof NEW_CHANNEL; clip: ClipInput}
  | {op: 'clip.set'; clip: ClipId; patch: ClipPatch}
  | {op: 'clip.remove'; clip: ClipId}
  | {op: 'duck.set'; patch: Partial<DuckParams>}
  | {op: 'video.set'; patch: Partial<VideoFade>};

/** What an operation made or touched: the channel added (or the one a clip is on now), the clip
 * placed or changed, and for a removed channel how many clips went with it. */
export type OpResult = {channel?: ChannelId; clip?: ClipId; removedClips?: number};

export type MixOpEnv = {
  /** The project's stored samples that clips may play, with their length in seconds. */
  samples: ReadonlyMap<SampleId, {duration: number}>;
  /** Start of every narration beat in seconds, ascending; null while the voiceover is not timed. */
  beatStarts: readonly number[] | null;
  newClipId(): ClipId;
  /** An effect chain made safe to store: unknown devices dropped, parameters completed and put
   * in range. */
  sanitizeChain(items: unknown): Item[];
  /** A fresh uid for an effect. */
  newUid(): string;
};

export type MixOpCode = 'bad-op' | 'no-beat' | 'no-channel' | 'no-clip' | 'no-sample' | 'voice-channel' | 'channel-limit' | 'clip-limit' | 'clip-exists' | 'fx-limit' | 'mix-invalid';

const STATUS: Record<MixOpCode, 400 | 404 | 409> = {
  'bad-op': 400,
  'no-beat': 400,
  'no-channel': 404,
  'no-clip': 404,
  'no-sample': 404,
  'voice-channel': 409,
  'channel-limit': 409,
  'clip-limit': 409,
  'clip-exists': 409,
  'fx-limit': 409,
  'mix-invalid': 409,
};

/** Why an operation was refused. `status` is the HTTP status the refusal maps to; `index` is the
 * operation's position in its request, set when a list was applied. */
export class MixOpError extends Error {
  readonly status: 400 | 404 | 409;
  index: number | null = null;
  constructor(
    readonly code: MixOpCode,
    message: string,
  ) {
    super(message);
    this.name = 'MixOpError';
    this.status = STATUS[code];
  }
}

const refuse = (code: MixOpCode, message: string): never => {
  throw new MixOpError(code, message);
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** A clip id as the page proposes one and the server makes one: `k` and 10 random hex digits. */
export const newClipId = (): ClipId => {
  const bytes = new Uint8Array(5);
  globalThis.crypto.getRandomValues(bytes);
  return `k${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
};

// ---------------------------------------------------------------- pieces

const channelOf = (mix: AudioMix, id: ChannelId): MixChannel => mix.channels.find((c) => c.id === id) ?? refuse('no-channel', `the mix has no channel ${String(id).slice(0, 20)}`);

/** The channel a clip may be on: an existing background channel. */
const laneOf = (mix: AudioMix, id: ChannelId): MixChannel => {
  const ch = channelOf(mix, id);
  if (ch.id === VOICE_CHANNEL) refuse('voice-channel', 'the voiceover channel cannot hold clips');
  return ch;
};

const withChannel = (mix: AudioMix, next: MixChannel): AudioMix => ({...mix, channels: mix.channels.map((c) => (c.id === next.id ? next : c))});

const durationOf = (env: MixOpEnv, sample: SampleId): number => {
  const s = env.samples.get(sample);
  if (!s) return refuse('no-sample', `the project has no sample ${String(sample).slice(0, 20)}`);
  if (!(toFrames(s.duration) >= 1)) return refuse('bad-op', 'the sample is empty');
  return s.duration;
};

type ClipNumbers = Pick<MixClip, 'start' | 'in' | 'out' | 'gain' | 'fadeIn' | 'fadeOut'>;

/** A clip's numbers on the sample grid and inside its sample: computed in whole frames, so the
 * fades fit the length exactly. */
const fitClip = (c: ClipNumbers, duration: number): ClipNumbers => {
  for (const [k, v] of Object.entries(c)) if (!num(v)) refuse('bad-op', `${k} must be a number`);
  const dur = toFrames(duration);
  const min = Math.min(toFrames(MIX_LIMITS.clipSeconds), dur);
  const cin = clamp(toFrames(c.in), 0, dur - min);
  const cout = clamp(toFrames(c.out), cin + min, dur);
  const len = cout - cin;
  const fadeIn = clamp(toFrames(c.fadeIn), 0, len);
  const fadeOut = clamp(toFrames(c.fadeOut), 0, len - fadeIn);
  return {
    start: Math.max(0, toFrames(c.start)) / MIX_RATE,
    in: cin / MIX_RATE,
    out: cout / MIX_RATE,
    gain: clamp(c.gain, 0, MIX_LIMITS.clipGain),
    fadeIn: fadeIn / MIX_RATE,
    fadeOut: fadeOut / MIX_RATE,
  };
};

/** The beat a time falls in: the last one that has started by then (the first, before that). */
export const beatAt = (beatStarts: readonly number[], t: number): number => {
  let lo = 0;
  let hi = beatStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (beatStarts[mid] <= t + 1e-9) lo = mid;
    else hi = mid - 1;
  }
  return lo;
};

const anchorTo = (env: MixOpEnv, beat: unknown, start: number): Anchor => {
  const starts = env.beatStarts;
  if (!starts || !starts.length) return refuse('no-beat', 'the voiceover has not been timed, so a clip cannot follow a beat');
  if (!Number.isInteger(beat) || (beat as number) < 0 || (beat as number) >= starts.length) return refuse('no-beat', `the voiceover has no beat ${String(beat).slice(0, 20)}`);
  return {beat: beat as number, offset: snapTime(start - starts[beat as number])};
};

/** An effect list as it is stored on `target`: made safe, within the device limit, and with no uid
 * that another chain of the mix already uses. */
const chainFor = (mix: AudioMix, target: ChannelId | 'master', devices: unknown, env: MixOpEnv): Item[] => {
  if (!Array.isArray(devices)) return refuse('bad-op', 'devices must be a list of effects');
  const count = devices.reduce<number>((n, it) => n + (isObj(it) && it.type === 'group' ? (Array.isArray(it.devices) ? it.devices.length : 0) : 1), 0);
  if (count > MIX_LIMITS.devicesPerChain) refuse('fx-limit', `an effect chain can hold at most ${MIX_LIMITS.devicesPerChain} effects`);
  const used = new Set<string>();
  const note = (items: Item[]) => {
    for (const it of items) {
      used.add(it.uid);
      if (it.type === 'group') for (const d of it.devices) used.add(d.uid);
    }
  };
  for (const ch of mix.channels) if (ch.id !== target) note(ch.fx.devices);
  if (target !== 'master') note(mix.master.fx.devices);
  const fresh = (uid: string): string => {
    let u = uid;
    while (used.has(u)) u = env.newUid();
    used.add(u);
    return u;
  };
  return env.sanitizeChain(devices).map((it) => (it.type === 'group' ? {...it, uid: fresh(it.uid), devices: it.devices.map((d) => ({...d, uid: fresh(d.uid)}))} : {...it, uid: fresh(it.uid)}));
};

// ---------------------------------------------------------------- one operation

/**
 * Applies one operation and returns the new mix; `mix` is left as it was. Throws a MixOpError
 * when the operation is refused. `added`: the channel NEW_CHANNEL stands for.
 */
export const applyMixOp = (mix: AudioMix, op: MixOp, env: MixOpEnv, added: ChannelId | null = null): {mix: AudioMix; result: OpResult} => {
  if (!isObj(op)) return refuse('bad-op', 'an operation is an object');
  switch (op.op) {
    case 'channel.add': {
      if (mix.channels.length - 1 >= MIX_LIMITS.backgrounds) refuse('channel-limit', `a project can have at most ${MIX_LIMITS.backgrounds} background channels`);
      const {id, nextChannel} = nextChannelId(mix);
      return {mix: {...mix, channels: [...mix.channels, newChannel(id)], nextChannel}, result: {channel: id}};
    }
    case 'channel.remove': {
      const ch = channelOf(mix, op.channel);
      if (ch.id === VOICE_CHANNEL) refuse('voice-channel', 'the voiceover channel cannot be deleted');
      return {mix: {...mix, channels: mix.channels.filter((c) => c.id !== ch.id)}, result: {channel: ch.id, removedClips: ch.clips.length}};
    }
    case 'channel.set': {
      const ch = channelOf(mix, op.channel);
      const p = op.patch;
      if (!isObj(p)) return refuse('bad-op', 'patch must be an object');
      for (const k of ['gain', 'fadeIn', 'fadeOut'] as const) if (p[k] !== undefined && !num(p[k])) refuse('bad-op', `${k} must be a number`);
      if (p.mute !== undefined && typeof p.mute !== 'boolean') refuse('bad-op', 'mute must be true or false');
      const next = clampChannel({...ch, gain: p.gain ?? ch.gain, fadeIn: p.fadeIn ?? ch.fadeIn, fadeOut: p.fadeOut ?? ch.fadeOut, mute: p.mute ?? ch.mute});
      return {mix: withChannel(mix, next), result: {channel: ch.id}};
    }
    case 'fx.set': {
      if (op.target === 'master') return {mix: {...mix, master: {fx: {devices: chainFor(mix, 'master', op.devices, env)}}}, result: {}};
      const ch = channelOf(mix, op.target);
      return {mix: withChannel(mix, {...ch, fx: {devices: chainFor(mix, ch.id, op.devices, env)}}), result: {channel: ch.id}};
    }
    case 'clip.place': {
      const target = op.channel === NEW_CHANNEL ? (added ?? refuse('bad-op', `${NEW_CHANNEL} needs a channel.add earlier in the same request`)) : op.channel;
      const ch = laneOf(mix, target);
      const c = op.clip;
      if (!isObj(c)) return refuse('bad-op', 'clip must be an object');
      const duration = durationOf(env, c.sample);
      if (ch.clips.length >= MIX_LIMITS.clipsPerChannel) refuse('clip-limit', `a channel can hold at most ${MIX_LIMITS.clipsPerChannel} clips`);
      if (c.id !== undefined && (typeof c.id !== 'string' || !CLIP_ID_RE.test(c.id))) refuse('bad-op', 'a clip id is "k" and 10 hex digits');
      if (c.id !== undefined && findClip(mix, c.id)) refuse('clip-exists', `the mix already has a clip ${c.id}`);
      let id = c.id ?? env.newClipId();
      while (c.id === undefined && findClip(mix, id)) id = env.newClipId();
      const fit = fitClip({start: c.start, in: c.in ?? 0, out: c.out ?? duration, gain: c.gain ?? 1, fadeIn: c.fadeIn ?? 0, fadeOut: c.fadeOut ?? 0}, duration);
      const want = c.anchor === undefined ? 'auto' : c.anchor;
      let anchor: Anchor | undefined;
      if (want === 'auto') {
        const starts = env.beatStarts;
        if (starts?.length && fit.out - fit.in <= ANCHOR_AUTO_MAX) anchor = anchorTo(env, beatAt(starts, fit.start), fit.start);
      } else if (want !== null) {
        if (!isObj(want)) return refuse('bad-op', 'anchor must be "auto", null or {beat}');
        anchor = anchorTo(env, want.beat, fit.start);
      }
      const clip: MixClip = {id, sample: c.sample, ...fit, ...(anchor ? {anchor} : {})};
      return {mix: withChannel(mix, {...ch, clips: [...ch.clips, clip]}), result: {channel: ch.id, clip: id}};
    }
    case 'clip.set': {
      const hit = findClip(mix, op.clip) ?? refuse('no-clip', `the mix has no clip ${String(op.clip).slice(0, 20)}`);
      const p = op.patch;
      if (!isObj(p)) return refuse('bad-op', 'patch must be an object');
      const old = hit.clip;
      const dest = p.channel === undefined || p.channel === hit.channel.id ? hit.channel : laneOf(mix, p.channel);
      if (dest !== hit.channel && dest.clips.length >= MIX_LIMITS.clipsPerChannel) refuse('clip-limit', `a channel can hold at most ${MIX_LIMITS.clipsPerChannel} clips`);
      const sample = p.sample ?? old.sample;
      const duration = durationOf(env, sample);
      const fit = fitClip({start: p.start ?? old.start, in: p.in ?? old.in, out: p.out ?? old.out, gain: p.gain ?? old.gain, fadeIn: p.fadeIn ?? old.fadeIn, fadeOut: p.fadeOut ?? old.fadeOut}, duration);
      let anchor = old.anchor;
      if (p.anchor === null) anchor = undefined;
      else if (p.anchor !== undefined) {
        if (!isObj(p.anchor)) return refuse('bad-op', 'anchor must be null or {beat}');
        anchor = anchorTo(env, p.anchor.beat, fit.start);
      } else if (anchor && fit.start !== old.start) {
        // A moved clip follows the beat it landed in. Without timings the beat cannot be looked
        // up, so the clip keeps its beat and the offset moves with it.
        const starts = env.beatStarts;
        anchor = starts?.length ? anchorTo(env, beatAt(starts, fit.start), fit.start) : {beat: anchor.beat, offset: snapTime(anchor.offset + fit.start - old.start)};
      }
      const {anchor: _dropped, ...rest} = old;
      const clip: MixClip = {...rest, sample, ...fit, ...(anchor ? {anchor} : {})};
      const channels = mix.channels.map((c) => {
        if (c.id === hit.channel.id && c.id === dest.id) return {...c, clips: c.clips.map((k) => (k.id === old.id ? clip : k))};
        if (c.id === hit.channel.id) return {...c, clips: c.clips.filter((k) => k.id !== old.id)};
        if (c.id === dest.id) return {...c, clips: [...c.clips, clip]};
        return c;
      });
      return {mix: {...mix, channels}, result: {channel: dest.id, clip: old.id}};
    }
    case 'clip.remove': {
      const hit = findClip(mix, op.clip) ?? refuse('no-clip', `the mix has no clip ${String(op.clip).slice(0, 20)}`);
      return {mix: withChannel(mix, {...hit.channel, clips: hit.channel.clips.filter((k) => k.id !== hit.clip.id)}), result: {channel: hit.channel.id, clip: hit.clip.id}};
    }
    case 'duck.set': {
      const p = op.patch;
      if (!isObj(p)) return refuse('bad-op', 'patch must be an object');
      for (const k of ['amount', 'threshold', 'attack', 'hold', 'release'] as const) if (p[k] !== undefined && !num(p[k])) refuse('bad-op', `${k} must be a number`);
      if (p.curve !== undefined && p.curve !== 'linear' && p.curve !== 'exponential') refuse('bad-op', 'curve must be "linear" or "exponential"');
      if (p.spectral !== undefined && typeof p.spectral !== 'boolean') refuse('bad-op', 'spectral must be true or false');
      const d = mix.duck;
      const duck = clampDuck({
        amount: p.amount ?? d.amount,
        threshold: p.threshold ?? d.threshold,
        attack: p.attack ?? d.attack,
        hold: p.hold ?? d.hold,
        release: p.release ?? d.release,
        curve: p.curve ?? d.curve,
        spectral: p.spectral ?? d.spectral,
      });
      return {mix: {...mix, duck}, result: {}};
    }
    case 'video.set': {
      const p = op.patch;
      if (!isObj(p)) return refuse('bad-op', 'patch must be an object');
      for (const k of ['fadeIn', 'fadeOut'] as const) if (p[k] !== undefined && !num(p[k])) refuse('bad-op', `${k} must be a number`);
      return {mix: {...mix, v1: clampVideoFade({fadeIn: p.fadeIn ?? mix.v1.fadeIn, fadeOut: p.fadeOut ?? mix.v1.fadeOut})}, result: {}};
    }
    default:
      return refuse('bad-op', `unknown operation "${String((op as {op?: unknown}).op).slice(0, 40)}"`);
  }
};

// ---------------------------------------------------------------- lists of operations

/**
 * Applies a request's operations in order, as a whole or not at all: the first refusal is thrown
 * (with its position in `index`) and nothing of the request counts.
 */
export const applyMixOps = (mix: AudioMix, ops: readonly MixOp[], env: MixOpEnv): {mix: AudioMix; results: OpResult[]} => {
  let cur = mix;
  let added: ChannelId | null = null;
  const results: OpResult[] = [];
  for (const [i, op] of ops.entries()) {
    try {
      const out = applyMixOp(cur, op, env, added);
      cur = out.mix;
      results.push(out.result);
      if (op.op === 'channel.add') added = out.result.channel ?? null;
    } catch (e) {
      if (e instanceof MixOpError) {
        e.index = i;
        if (ops.length > 1) e.message = `op ${i}: ${e.message}`;
      }
      throw e;
    }
  }
  return {mix: cur, results};
};

/**
 * What the page shows while operations are on their way: `mix` with every operation applied that
 * still applies. One that no longer does (its target went away meanwhile) is left out, and its
 * position is in `dropped`.
 */
export const foldMixOps = (mix: AudioMix, ops: readonly MixOp[], env: MixOpEnv): {mix: AudioMix; dropped: number[]} => {
  let cur = mix;
  let added: ChannelId | null = null;
  const dropped: number[] = [];
  for (const [i, op] of ops.entries()) {
    try {
      const out = applyMixOp(cur, op, env, added);
      cur = out.mix;
      if (op.op === 'channel.add') added = out.result.channel ?? null;
    } catch (e) {
      if (!(e instanceof MixOpError)) throw e;
      dropped.push(i);
    }
  }
  return {mix: cur, dropped};
};

// ---------------------------------------------------------------- operations from a request body

const channelId = (v: unknown, what: string): ChannelId => (typeof v === 'string' && CHANNEL_ID_RE.test(v) ? v : refuse('bad-op', `${what} must be a channel id`));
const clipId = (v: unknown): ClipId => (typeof v === 'string' && CLIP_ID_RE.test(v) ? v : refuse('bad-op', 'clip must be a clip id'));
const patchOf = (v: unknown): Record<string, unknown> => (isObj(v) ? v : refuse('bad-op', 'patch must be an object'));
const optNum = (o: Record<string, unknown>, k: string): number | undefined => (o[k] === undefined ? undefined : num(o[k]) ? (o[k] as number) : refuse('bad-op', `${k} must be a number`));
const optSample = (v: unknown): SampleId | undefined => (v === undefined ? undefined : typeof v === 'string' && SAMPLE_ID_RE.test(v) ? v : refuse('bad-op', 'sample must be a sample id'));
const beatOf = (v: unknown): {beat: number} => (isObj(v) && Number.isInteger(v.beat) ? {beat: v.beat as number} : refuse('bad-op', 'anchor must name a beat'));
/** Only the fields that were given, so an absent one stays absent. */
const given = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

const parseOp = (raw: unknown): MixOp => {
  if (!isObj(raw)) return refuse('bad-op', 'an operation is an object');
  switch (raw.op) {
    case 'channel.add':
      return {op: 'channel.add'};
    case 'channel.remove':
      return {op: 'channel.remove', channel: channelId(raw.channel, 'channel')};
    case 'channel.set': {
      const p = patchOf(raw.patch);
      if (p.mute !== undefined && typeof p.mute !== 'boolean') refuse('bad-op', 'mute must be true or false');
      return {op: 'channel.set', channel: channelId(raw.channel, 'channel'), patch: given({gain: optNum(p, 'gain'), mute: p.mute as boolean | undefined, fadeIn: optNum(p, 'fadeIn'), fadeOut: optNum(p, 'fadeOut')})};
    }
    case 'fx.set':
      if (!Array.isArray(raw.devices)) return refuse('bad-op', 'devices must be a list of effects');
      return {op: 'fx.set', target: raw.target === 'master' ? 'master' : channelId(raw.target, 'target'), devices: raw.devices as Item[]};
    case 'clip.place': {
      const c = isObj(raw.clip) ? raw.clip : refuse('bad-op', 'clip must be an object');
      const anchor = c.anchor === undefined || c.anchor === null || c.anchor === 'auto' ? c.anchor : beatOf(c.anchor);
      const clip: ClipInput = given({
        id: c.id === undefined ? undefined : clipId(c.id),
        sample: optSample(c.sample) ?? refuse('bad-op', 'sample must be a sample id'),
        start: optNum(c, 'start') ?? refuse('bad-op', 'start must be a number'),
        in: optNum(c, 'in'),
        out: optNum(c, 'out'),
        gain: optNum(c, 'gain'),
        fadeIn: optNum(c, 'fadeIn'),
        fadeOut: optNum(c, 'fadeOut'),
        anchor,
      });
      return {op: 'clip.place', channel: raw.channel === NEW_CHANNEL ? NEW_CHANNEL : channelId(raw.channel, 'channel'), clip};
    }
    case 'clip.set': {
      const p = patchOf(raw.patch);
      const patch: ClipPatch = given({
        channel: p.channel === undefined ? undefined : channelId(p.channel, 'channel'),
        sample: optSample(p.sample),
        start: optNum(p, 'start'),
        in: optNum(p, 'in'),
        out: optNum(p, 'out'),
        gain: optNum(p, 'gain'),
        fadeIn: optNum(p, 'fadeIn'),
        fadeOut: optNum(p, 'fadeOut'),
        anchor: p.anchor === undefined || p.anchor === null ? p.anchor : beatOf(p.anchor),
      });
      return {op: 'clip.set', clip: clipId(raw.clip), patch};
    }
    case 'clip.remove':
      return {op: 'clip.remove', clip: clipId(raw.clip)};
    case 'duck.set': {
      const p = patchOf(raw.patch);
      if (p.curve !== undefined && p.curve !== 'linear' && p.curve !== 'exponential') refuse('bad-op', 'curve must be "linear" or "exponential"');
      if (p.spectral !== undefined && typeof p.spectral !== 'boolean') refuse('bad-op', 'spectral must be true or false');
      return {
        op: 'duck.set',
        patch: given({
          amount: optNum(p, 'amount'),
          threshold: optNum(p, 'threshold'),
          attack: optNum(p, 'attack'),
          hold: optNum(p, 'hold'),
          release: optNum(p, 'release'),
          curve: p.curve as DuckParams['curve'] | undefined,
          spectral: p.spectral as boolean | undefined,
        }),
      };
    }
    case 'video.set': {
      const p = patchOf(raw.patch);
      return {op: 'video.set', patch: given({fadeIn: optNum(p, 'fadeIn'), fadeOut: optNum(p, 'fadeOut')})};
    }
    default:
      return refuse('bad-op', `unknown operation "${String(raw.op).slice(0, 40)}"`);
  }
};

/** The operations of a request body `{ops: [...]}`; throws a MixOpError (`bad-op`) for anything
 * that is not a list of 1 … MIX_OPS_MAX well-formed operations. */
export const parseMixOps = (body: unknown): MixOp[] => {
  const ops = isObj(body) ? body.ops : undefined;
  if (!Array.isArray(ops) || !ops.length) return refuse('bad-op', 'ops must be a list of at least one operation');
  if (ops.length > MIX_OPS_MAX) return refuse('bad-op', `a request can carry at most ${MIX_OPS_MAX} operations`);
  return ops.map((raw, i) => {
    try {
      return parseOp(raw);
    } catch (e) {
      if (e instanceof MixOpError) {
        e.index = i;
        if (ops.length > 1) e.message = `op ${i}: ${e.message}`;
      }
      throw e;
    }
  });
};

/** How the page tells apart operations that replace one another while a control is dragged: two
 * operations with the same key set the same thing, so only the newest needs sending. Null for an
 * operation that always counts on its own. */
export const coalesceKey = (op: MixOp): string | null => {
  switch (op.op) {
    case 'channel.set':
      return `channel.set:${op.channel}:${Object.keys(op.patch).sort().join(',')}`;
    case 'clip.set':
      return `clip.set:${op.clip}:${Object.keys(op.patch).sort().join(',')}`;
    case 'fx.set':
      return `fx.set:${op.target}`;
    case 'duck.set':
      return `duck.set:${Object.keys(op.patch).sort().join(',')}`;
    case 'video.set':
      return `video.set:${Object.keys(op.patch).sort().join(',')}`;
    default:
      return null;
  }
};
