// The mix plan: one description of the audio graph that the viewer (WebAudio) and the export (PCM
// in Node) both follow, so they produce the same mix by construction. Everything that decides how
// the mix sounds is worked out here once, in whole frames at 48 kHz: where each clip plays and with
// which gain ramps, each channel's fader law, which effects run, how late each stage makes the
// sound and what that takes to line the strips up. Neither renderer has gain or timing maths of
// its own; the cache key of a rendered mix is made from the plan too.
//
// The graph (E = end of the video in frames; nothing sounds at or after E):
//
//   voiceover ──┬──────────────────────────────────────────────► key of the ducker (as recorded)
//               └► chain(a1) ► fader(a1) ────────────────────────────────────────┐
//   clips(a2) ► Σ ► chain(a2) ► fader(a2) ─┐                                     ├► Σ ► chain(master) ► limiter ► out
//   clips(a3) ► Σ ► chain(a3) ► fader(a3) ─┴► background bus ► ducker ───────────┘
//
// Order: clip gain → channel chain → channel fader → bus → ducker → sum with the voiceover →
// master chain → safety limiter.
//
// Gain laws. A clip of `len` frames, k = frame inside the clip:
//   clipGain(k) = gain · min(1, k/fi) · min(1, (len − k)/fo)        (a ramp of 0 frames is a factor 1)
// fi and fo are the clip's fades in frames. An edge that cuts into the sound (a start after the
// sample's first frame; an end before its last, by a trim or by the end of the video) is ramped
// over at least EDGE frames (2 ms; half the clip when it is shorter than two edges), so a cut
// never clicks. An edge that is the sample's own start or end is played as recorded: an attack on
// the first frame stays an attack. Where the two ramps overlap they multiply.
// A channel's fader at timeline frame n:
//   G(n) = 0                                          when muted, n < 0 or n >= E
//   G(n) = gain · min(1, n/Fi) · min(1, (E − n)/Fo)   otherwise (a zero fade is a factor 1)
// A fader acts after its chain, on the timeline frame the chain is putting out.
//
// Alignment. A chain with look-ahead puts its input out `latency` frames late. Every strip is made
// up so that all of them meet the sum on the same timeline frame, and the bus and the ducker's key
// carry the same timeline frame at the ducker's input:
//   busLatency   = the largest latency of a background chain   (each background strip waits busLatency − its own)
//   duckLatency  = what the ducker adds to the bus             (0, or 1024 in spectral mode)
//   sumLatency   = max(voice latency, busLatency + duckLatency)
//   totalLatency = sumLatency + master latency + limiter look-ahead
// The frame that leaves the limiter at stream position i is timeline frame i − totalLatency.
import {activeDevices, chainLatency, chainSignature, type Device, type Item} from '@ensemble/fx';
import {MIX_RATE, VOICE_CHANNEL, channelTag, toFrames, type AudioMix, type ChannelId, type ClipId, type MixChannel, type SampleId} from './audioMix';
import {DUCK_DSP_VERSION, duckActive, duckLatency, type DuckParams} from './ducker';
import {LIMITER_LOOKAHEAD, LIMITER_PARAMS, LIMITER_VERSION} from './limiter';

/** Bump when the graph changes what it renders from the same plan, so cached mixes are made again. */
export const MIX_GRAPH_VERSION = 2;

/** Every clip edge is ramped over this many frames at least (2 ms). */
export const EDGE = 96;

/** A stored sample as the plan needs it. `missing`: the sample is listed but its file is gone. */
export type SampleInfo = {id: SampleId; hash: string; frames: number; channels: 1 | 2; name: string; missing?: boolean};

/** A clip in frames: it plays sample frames [in, in + len) on timeline frames [start, start + len),
 * ramped in over `fi` frames and out over `fo` (0: no ramp). */
export type PlanClip = {id: ClipId; sample: SampleId; hash: string; channels: 1 | 2; start: number; in: number; len: number; gain: number; fi: number; fo: number};

/** One channel: the effects that run (in order), their latency in frames, and the fader law. */
export type PlanStrip = {id: ChannelId; devices: Device[]; latency: number; gain: number; mute: boolean; Fi: number; Fo: number; clips: PlanClip[]};

export type MixPlan = {
  /** E: the end of the video in frames. */
  end: number;
  /** The voiceover strip (no clips). A voiceover that is muted or turned down to nothing has no
   * effects here and a gain of 0; it still keys the ducker. */
  voice: PlanStrip;
  /** The background channels that sound: not muted, a fader above 0, at least one clip that plays. */
  backgrounds: PlanStrip[];
  /** Null when ducking is off or nothing is there to duck. */
  duck: DuckParams | null;
  master: {devices: Device[]; latency: number};
  busLatency: number;
  duckLatency: number;
  sumLatency: number;
  limiterLatency: number;
  totalLatency: number;
  /** Clips of sounding channels that are left out because their sample is gone; `label` is
   * "name (A3)". */
  missing: {clip: ClipId; channel: ChannelId; label: string}[];
};

/** What the plan needs to know about effect chains. The effects package answers; tests put
 * stand-ins in its place. */
export type PlanFx = {
  /** The devices of a chain that run, in signal order (groups dissolved, switched-off ones left out). */
  devices(items: Item[]): Device[];
  /** Latency of those devices in frames at the mix rate; may be fractional. */
  latency(devices: Device[]): number;
  /** A string equal for two device lists exactly when they sound the same. */
  signature(devices: Device[]): string;
};

export const PLAN_FX: PlanFx = {
  devices: (items) => activeDevices(items),
  latency: (devices) => chainLatency(devices, MIX_RATE),
  signature: (devices) => chainSignature(devices),
};

// ---------------------------------------------------------------- gain laws

/** Gain of a clip at frame `k` inside it (0 <= k < len). */
export const clipGainAt = (c: Pick<PlanClip, 'gain' | 'len' | 'fi' | 'fo'>, k: number): number => c.gain * (c.fi > 0 ? Math.min(1, k / c.fi) : 1) * (c.fo > 0 ? Math.min(1, (c.len - k) / c.fo) : 1);

/** Gain of a channel's fader at timeline frame `n` of a video that ends at frame `end`. */
export const stripGainAt = (s: Pick<PlanStrip, 'gain' | 'mute' | 'Fi' | 'Fo'>, n: number, end: number): number => {
  if (s.mute || n < 0 || n >= end) return 0;
  return s.gain * (s.Fi > 0 ? Math.min(1, n / s.Fi) : 1) * (s.Fo > 0 ? Math.min(1, (end - n) / s.Fo) : 1);
};

/** The frames a clip edge is ramped over: the clip's own fade, and at least an edge where the
 * clip cuts into the sound. */
const edgeOf = (fade: number, cut: boolean, len: number): number => Math.max(fade, cut ? Math.min(EDGE, Math.floor(len / 2)) : 0);

// ---------------------------------------------------------------- the plan

const stripOf = (ch: MixChannel, clips: PlanClip[], fx: PlanFx): PlanStrip => {
  const devices = fx.devices(ch.fx.devices);
  // Summed first and rounded once, as the offline chain runner does.
  return {id: ch.id, devices, latency: Math.round(fx.latency(devices)), gain: ch.gain, mute: ch.mute, Fi: toFrames(ch.fadeIn), Fo: toFrames(ch.fadeOut), clips};
};

/**
 * The plan of `mix` for a video of `endSeconds`, given the project's stored samples. Pure: no
 * audio is read. Clips are in order of (start, id).
 */
export const planMix = (mix: AudioMix, samples: ReadonlyMap<SampleId, SampleInfo>, endSeconds: number, fx: PlanFx = PLAN_FX): MixPlan => {
  const end = Math.max(0, toFrames(endSeconds));
  const missing: MixPlan['missing'] = [];
  const voiceChannel = mix.channels.find((c) => c.id === VOICE_CHANNEL) ?? mix.channels[0];
  const silent = voiceChannel.mute || voiceChannel.gain <= 0;
  const voice: PlanStrip = silent ? {id: voiceChannel.id, devices: [], latency: 0, gain: 0, mute: true, Fi: 0, Fo: 0, clips: []} : stripOf(voiceChannel, [], fx);

  const backgrounds: PlanStrip[] = [];
  for (const ch of mix.channels) {
    if (ch.id === voiceChannel.id || ch.mute || ch.gain <= 0) continue;
    const clips: PlanClip[] = [];
    for (const c of ch.clips) {
      const info = samples.get(c.sample);
      if (!info || info.missing) {
        missing.push({clip: c.id, channel: ch.id, label: `${info?.name ?? c.sample} (${channelTag(mix, ch.id)})`});
        continue;
      }
      const start = toFrames(c.start);
      const from = toFrames(c.in);
      // Cut to what the sample holds and to the end of the video.
      const len = Math.min(toFrames(c.out) - from, info.frames - from, end - start);
      if (!(len > 0)) continue;
      const fi = edgeOf(toFrames(c.fadeIn), from > 0, len);
      const fo = edgeOf(toFrames(c.fadeOut), from + len < info.frames, len);
      clips.push({id: c.id, sample: c.sample, hash: info.hash, channels: info.channels, start, in: from, len, gain: c.gain, fi, fo});
    }
    if (!clips.length) continue;
    clips.sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    backgrounds.push(stripOf(ch, clips, fx));
  }

  const duck = backgrounds.length && duckActive(mix.duck) ? mix.duck : null;
  const masterDevices = fx.devices(mix.master.fx.devices);
  const master = {devices: masterDevices, latency: Math.round(fx.latency(masterDevices))};
  const busLatency = backgrounds.reduce((m, s) => Math.max(m, s.latency), 0);
  const duckLat = duck ? duckLatency(duck) : 0;
  const sumLatency = Math.max(voice.latency, busLatency + duckLat);
  return {
    end,
    voice,
    backgrounds,
    duck,
    master,
    busLatency,
    duckLatency: duckLat,
    sumLatency,
    limiterLatency: LIMITER_LOOKAHEAD,
    totalLatency: sumLatency + master.latency + LIMITER_LOOKAHEAD,
    missing,
  };
};

/** Clips the plan plays, over all channels. */
export const planClipCount = (plan: MixPlan): number => plan.backgrounds.reduce((n, s) => n + s.clips.length, 0);
/** Effects the plan runs, over all strips and the master. */
export const planDeviceCount = (plan: MixPlan): number => plan.voice.devices.length + plan.master.devices.length + plan.backgrounds.reduce((n, s) => n + s.devices.length, 0);

// ---------------------------------------------------------------- cache key material

/**
 * What a rendered mix depends on, as plain data: two plans with equal material sound the same.
 * In it: the length of the video, every fader and fade, every clip's content, position, trim, gain
 * and ramps, the order of the channels (the order of summation), every effect that runs with its
 * sound parameters, ducking, the limiter's settings and the versions of the DSP. Not in it,
 * because they change nothing that is heard: channel and clip ids, anchors, sample ids, names and
 * paths, muted or empty channels, switched-off effects, effect uids and how an effect is shown,
 * and the picture's fade. Whoever keys a file by it adds the voiceover file's identity.
 */
export const mixKeyMaterial = (plan: MixPlan, fx: PlanFx = PLAN_FX) => ({
  v: MIX_GRAPH_VERSION,
  dsp: {duck: DUCK_DSP_VERSION, limiter: [LIMITER_VERSION, LIMITER_PARAMS.gain, LIMITER_PARAMS.ceiling, LIMITER_PARAMS.release, LIMITER_PARAMS.lookahead]},
  end: plan.end,
  voice: plan.voice.mute ? null : {gain: plan.voice.gain, Fi: plan.voice.Fi, Fo: plan.voice.Fo, fx: fx.signature(plan.voice.devices)},
  backgrounds: plan.backgrounds.map((s) => ({
    gain: s.gain,
    Fi: s.Fi,
    Fo: s.Fo,
    fx: fx.signature(s.devices),
    clips: s.clips.map((c) => [c.hash, c.channels, c.start, c.in, c.len, c.gain, c.fi, c.fo]),
  })),
  duck: plan.duck ? [plan.duck.amount, plan.duck.threshold, plan.duck.attack, plan.duck.hold, plan.duck.release, plan.duck.curve, plan.duck.spectral] : null,
  master: fx.signature(plan.master.devices),
});

// ---------------------------------------------------------------- sample chunks (the viewer)

// The viewer fetches a sample's frames in fixed chunks, so a chunk can be cached by content: chunk
// j of a sample holds its frames [j·PCM_CHUNK, (j + 1)·PCM_CHUNK).

/** Frames per chunk (10 s). */
export const PCM_CHUNK = 480000;
/** Most frames one request for sample frames may ask for. */
export const PCM_MAX_FRAMES = 3 * PCM_CHUNK;

export const chunkOf = (sampleFrame: number): number => Math.floor(sampleFrame / PCM_CHUNK);

/** One chunk's share of a clip: `frames` frames from `offset` inside chunk `chunk`, which are the
 * clip's frames from `k` on and play from timeline frame `at`. */
export type ClipPiece = {chunk: number; offset: number; frames: number; k: number; at: number};

/** A clip cut at the chunk borders of its sample, in playing order. */
export const clipPieces = (c: Pick<PlanClip, 'start' | 'in' | 'len'>): ClipPiece[] => {
  const pieces: ClipPiece[] = [];
  for (let k = 0; k < c.len; ) {
    const frame = c.in + k;
    const chunk = chunkOf(frame);
    const offset = frame - chunk * PCM_CHUNK;
    const frames = Math.min(c.len - k, PCM_CHUNK - offset);
    pieces.push({chunk, offset, frames, k, at: c.start + k});
    k += frames;
  }
  return pieces;
};
