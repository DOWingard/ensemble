// Background clips on the page: their frames fetched in fixed chunks from the server (never decoded
// in the browser), kept in a bounded cache, and played as buffer sources on the AudioContext's own
// clock, which runs with the video element's because the element's sound is pulled by the same
// context. The maths that turns the mix plan into start times and gain automation is pure and
// lives at the top of this module; the classes below only apply it.
//
// Clock. The video element is the master. While it plays, `anchor = ctx.currentTime −
// video.currentTime` is constant, and timeline frame t of the raw voiceover passes the voice source
// at ctx time T(t) = anchor − offsetSec + t / 48000. A background strip whose effects make it
// `lead` frames late is played that much early (frame t at T(t − lead)), so every strip reaches the
// ducker on the voiceover's timeline frame without delay lines.
import {MIX_RATE, type ChannelId, type ClipId, type SampleId} from '../../../shared/audioMix';
import {PCM_CHUNK, chunkOf, clipGainAt, clipPieces, type ClipPiece, type MixPlan, type PlanClip, type PlanStrip} from '../../../shared/mixPlan';
import {audioApi} from '../../audioApi';
import {clog} from '../../log';

export const RATE = MIX_RATE;
/** Sources are created for audio that starts within this many seconds. */
export const SCHEDULE_AHEAD_S = 1.5;
/** Chunks are fetched for audio that starts within this many seconds. */
export const PREFETCH_S = 20;
/** A source never starts sooner than this after now (the browser needs the time to start it). */
export const LATE_S = 0.03;
/** Ramp of a strip's gate when its sources are stopped (no click). */
export const GATE_S = 0.005;
/** Ramp to a fader's new value when its automation is rewritten. */
export const FADER_RAMP_S = 0.02;
/** The chunk cache keeps at least this many bytes. */
export const CACHE_MIN_BYTES = 128 * 1024 * 1024;
/** A chunk that failed to load is asked for again after this long. */
export const CHUNK_RETRY_MS = 2000;

/** Where the voiceover's timeline sits on the AudioContext clock. */
export type Clock = {anchor: number; offsetSec: number};

// ---------------------------------------------------------------- pure: time

/** Ctx time at which timeline frame `t` of the raw voiceover passes the voice source. */
export const ctxTime = (c: Clock, t: number): number => c.anchor - c.offsetSec + t / RATE;
/** Timeline frame (fractional) passing the voice source at ctx time `s`. */
export const frameAt = (c: Clock, s: number): number => (s - c.anchor + c.offsetSec) * RATE;
/** A ctx time on the sample grid, so pieces that follow one another meet without gap or overlap. */
export const onGrid = (s: number): number => Math.round(s * RATE) / RATE;

/** A video clock reading next to the AudioContext's. */
export type ClockSample = {ctx: number; video: number};
/** Readings at least this far apart (s) are compared for an anchor. */
export const ANCHOR_GAP_S = 0.03;
/** Both clocks must have advanced by the same amount within this (s). */
export const ANCHOR_TOLERANCE_S = 0.005;
/** Drift (s) beyond which the clips are stopped and laid out again. */
export const RESYNC_S = 0.04;

/**
 * The anchor two readings give, or null while they do not show the video advancing with the
 * AudioContext (just started, stalled, seeking).
 */
export const anchorOf = (prev: ClockSample | null, cur: ClockSample): number | null => {
  if (!prev) return null;
  const dc = cur.ctx - prev.ctx;
  const dv = cur.video - prev.video;
  if (dc < ANCHOR_GAP_S || dv <= 0 || Math.abs(dv - dc) >= ANCHOR_TOLERANCE_S) return null;
  return cur.ctx - cur.video;
};

/** How far the clocks have moved apart since the anchor was taken (s). */
export const driftOf = (anchor: number, cur: ClockSample): number => cur.ctx - cur.video - anchor;

// ---------------------------------------------------------------- pure: alignment

/** How many frames each strip's sources lead, and the two delays that line the voiceover up with
 * the ducked background (voiceover chain latency vs the ducker's own). */
export const alignmentOf = (plan: Pick<MixPlan, 'voice' | 'duckLatency'>): {voiceDelay: number; busDelay: number} => ({
  voiceDelay: Math.max(0, plan.duckLatency - plan.voice.latency),
  busDelay: Math.max(0, plan.voice.latency - plan.duckLatency),
});

/** Frames of lateness of the page's output against the picture: the alignment, then the master
 * chain and the limiter. */
export const pageLatency = (plan: Pick<MixPlan, 'voice' | 'duckLatency' | 'master' | 'limiterLatency'>): number => Math.max(plan.voice.latency, plan.duckLatency) + plan.master.latency + plan.limiterLatency;

// ---------------------------------------------------------------- pure: clips

/** A piece of a clip with where it starts on the ctx clock. `skipped`: frames of the piece left
 * out because their time had passed. */
export type PieceStart = {when: number; offset: number; frames: number; skipped: number};

/**
 * When the piece starts and from where in its chunk, on a strip that leads by `lead` frames. A
 * piece whose time has (partly) passed starts LATE_S from now, that much further into its chunk;
 * null when nothing of it is left.
 */
export const pieceStart = (piece: ClipPiece, lead: number, clock: Clock, now: number): PieceStart | null => {
  const when = onGrid(ctxTime(clock, piece.at - lead));
  const earliest = now + LATE_S;
  if (when >= earliest) return {when, offset: piece.offset, frames: piece.frames, skipped: 0};
  const skipped = Math.ceil((earliest - when) * RATE - 1e-6);
  if (skipped >= piece.frames) return null;
  return {when: when + skipped / RATE, offset: piece.offset + skipped, frames: piece.frames - skipped, skipped};
};

/** The pieces of a strip's clips that play (on the ctx clock, leading by `lead`) between
 * timeline frames `from` and `to` of the voiceover. */
export const piecesDue = (strip: Pick<PlanStrip, 'clips'>, lead: number, from: number, to: number): {clip: PlanClip; piece: ClipPiece}[] => {
  const out: {clip: PlanClip; piece: ClipPiece}[] = [];
  for (const clip of strip.clips) {
    // Clips are in start order: none after this one starts in time.
    if (clip.start - lead >= to) break;
    if (clip.start + clip.len - lead <= from) continue;
    for (const piece of clipPieces(clip)) {
      const a = piece.at - lead;
      if (a < to && a + piece.frames > from) out.push({clip, piece});
    }
  }
  return out;
};

/** One step of gain automation: at clip frame (or timeline frame) `k` the value is `v`; reached by
 * a linear ramp from the step before, or set at once (`step`). */
export type GainPoint = {k: number; v: number; step?: boolean};

/** The largest number of points that stand for the bend where a clip's fade-in and fade-out overlap. */
const BEND_POINTS = 32;

/**
 * A clip's gain from clip frame `k0` on, as automation: the value at k0, then every corner of the
 * gain law. Linear ramps between them are the law exactly; where the two ramps overlap (their
 * product is a parabola) the bend is followed by up to BEND_POINTS straight pieces.
 */
export const clipGainPoints = (c: Pick<PlanClip, 'gain' | 'len' | 'fi' | 'fo'>, k0: number): GainPoint[] => {
  const at = (k: number) => (k >= c.len ? (c.fo > 0 ? 0 : c.gain) : clipGainAt(c, k));
  const ks = new Set<number>();
  if (c.fi > 0) ks.add(Math.min(c.fi, c.len));
  if (c.fo > 0) ks.add(Math.max(0, c.len - c.fo));
  ks.add(c.len);
  const lo = Math.max(0, c.len - c.fo);
  const hi = Math.min(c.fi, c.len);
  if (c.fi > 0 && c.fo > 0 && hi > lo) {
    const n = Math.min(BEND_POINTS, Math.ceil(hi - lo));
    for (let i = 1; i < n; i++) ks.add(lo + ((hi - lo) * i) / n);
  }
  const points: GainPoint[] = [{k: k0, v: at(k0), step: true}];
  for (const k of [...ks].filter((k) => k > k0).sort((a, b) => a - b)) points.push({k, v: at(k)});
  return points;
};

// ---------------------------------------------------------------- pure: faders

/** A strip's fader in two stages whose product is the fader law: the fade-in, and the gain with
 * mute, the fade-out and the end of the video. Two stages keep two overlapping fades exact. */
export const fadeInAt = (s: Pick<PlanStrip, 'Fi'>, n: number): number => (n < 0 ? 0 : s.Fi > 0 ? Math.min(1, n / s.Fi) : 1);
export const fadeOutAt = (s: Pick<PlanStrip, 'gain' | 'mute' | 'Fo'>, n: number, end: number): number => (s.mute || n < 0 || n >= end ? 0 : s.gain * (s.Fo > 0 ? Math.min(1, (end - n) / s.Fo) : 1));

/**
 * The automation of both stages from timeline frame `n0` on (their values there first), in
 * timeline frames. A step marks a jump: where the video starts and, without a fade-out, where it
 * ends.
 */
export const faderPoints = (s: Pick<PlanStrip, 'gain' | 'mute' | 'Fi' | 'Fo'>, end: number, n0: number): {fadeIn: GainPoint[]; out: GainPoint[]} => {
  const fadeIn: GainPoint[] = [{k: n0, v: fadeInAt(s, n0)}];
  if (n0 < 0) fadeIn.push({k: 0, v: s.Fi > 0 ? 0 : 1, step: s.Fi <= 0});
  if (s.Fi > 0 && s.Fi > n0) fadeIn.push({k: s.Fi, v: 1});
  const out: GainPoint[] = [{k: n0, v: fadeOutAt(s, n0, end)}];
  if (!s.mute && end > 0) {
    if (n0 < 0) out.push({k: 0, v: fadeOutAt(s, 0, end), step: true});
    const knee = end - s.Fo;
    if (s.Fo > 0 && knee > Math.max(n0, 0)) out.push({k: knee, v: s.gain});
    if (end > n0) out.push({k: end, v: 0, step: s.Fo <= 0});
  }
  return {fadeIn, out};
};

/** Writes automation onto `param`: from `now` a short ramp to the first point, then the rest;
 * `timeOf` turns a point's frame into ctx time. Points before the ramp's end are skipped. */
export const applyPoints = (param: AudioParam, points: GainPoint[], timeOf: (k: number) => number, now: number, ramp: number): void => {
  param.cancelScheduledValues(now);
  param.setValueAtTime(param.value, now);
  const [first, ...rest] = points;
  const rampEnd = now + ramp;
  param.linearRampToValueAtTime(first.v, rampEnd);
  for (const p of rest) {
    const t = timeOf(p.k);
    if (t <= rampEnd) continue;
    if (p.step) param.setValueAtTime(p.v, t);
    else param.linearRampToValueAtTime(p.v, t);
  }
};

/** Holds `param` at `v` from `now` (no automation). */
export const holdParam = (param: AudioParam, v: number, now: number, ramp = FADER_RAMP_S): void => {
  param.cancelScheduledValues(now);
  param.setValueAtTime(param.value, now);
  param.linearRampToValueAtTime(v, now + ramp);
};

// ---------------------------------------------------------------- pure: the chunk budget

export type ChunkRef = {key: string; sample: SampleId; hash: string; chunk: number; channels: 1 | 2};

export const chunkKey = (hash: string, chunk: number) => `${hash}:${chunk}`;

/** The chunks the clips of `strips` need between timeline frames `from` and `to` (each strip's
 * sources leading by its latency). */
export const chunksDue = (strips: readonly Pick<PlanStrip, 'clips' | 'latency'>[], from: number, to: number): ChunkRef[] => {
  const seen = new Map<string, ChunkRef>();
  for (const s of strips) {
    for (const {clip, piece} of piecesDue(s, s.latency, from, to)) {
      const key = chunkKey(clip.hash, piece.chunk);
      if (!seen.has(key)) seen.set(key, {key, sample: clip.sample, hash: clip.hash, chunk: piece.chunk, channels: clip.channels});
    }
  }
  return [...seen.values()];
};

/** Bytes of one chunk as the page keeps it (32-bit floats). */
export const chunkBytes = (channels: number) => PCM_CHUNK * channels * 4;

/** What the cache may hold: at least CACHE_MIN_BYTES, and room for what the next PREFETCH_S
 * seconds need with a quarter to spare, so a busy mix never evicts what it is about to play. */
export const chunkBudget = (due: readonly ChunkRef[]): number => Math.max(CACHE_MIN_BYTES, 1.25 * due.reduce((n, c) => n + chunkBytes(c.channels), 0));

/** The first and last chunk a clip reads (for diagnostics and tests). */
export const clipChunks = (c: Pick<PlanClip, 'in' | 'len'>): [number, number] => [chunkOf(c.in), chunkOf(c.in + c.len - 1)];

// ---------------------------------------------------------------- the chunk cache

/** Loads chunk `chunk` of a sample's content as an AudioBuffer at the mix rate. */
export type ChunkLoader = (ref: ChunkRef, signal: AbortSignal) => Promise<AudioBuffer>;

/** Loads a chunk of a sample's frames from the server as an AudioBuffer at the mix rate. */
export const pcmLoader =
  (ctx: BaseAudioContext, projectId: string): ChunkLoader =>
  async (ref, signal) => {
    const block = await audioApi.pcm(audioApi.pcmUrl(projectId, ref.sample, ref.hash, ref.chunk * PCM_CHUNK, PCM_CHUNK), signal);
    return toBuffer(ctx, block.channels, block.frames, block.data);
  };

/** Interleaved frames as an AudioBuffer at the mix rate (one silent frame when there are none). */
export const toBuffer = (ctx: BaseAudioContext, channels: number, frames: number, data: Float32Array): AudioBuffer => {
  const buf = ctx.createBuffer(channels, Math.max(1, frames), RATE);
  for (let c = 0; c < channels; c++) {
    const ch = buf.getChannelData(c);
    for (let i = 0; i < frames; i++) ch[i] = data[i * channels + c];
  }
  return buf;
};

type Entry = {ref: ChunkRef; buffer: AudioBuffer | null; loading: Promise<void> | null; failedAt: number; lastUse: number; pinUntil: number; bytes: number};

export class ChunkCache {
  private entries = new Map<string, Entry>();
  private bytes = 0;
  private budget = CACHE_MIN_BYTES;
  private abort = new AbortController();
  private warned = new Set<string>();

  constructor(private readonly load: ChunkLoader) {}

  /** The buffer of a chunk when it is there; starts loading it otherwise. */
  get(ref: ChunkRef, now: number): AudioBuffer | null {
    const e = this.entries.get(ref.key) ?? this.add(ref);
    e.lastUse = now;
    if (e.buffer) return e.buffer;
    this.fetch(e);
    return null;
  }

  /** Keeps the chunk from eviction until ctx time `until`. */
  pin(ref: ChunkRef, until: number): void {
    const e = this.entries.get(ref.key) ?? this.add(ref);
    e.pinUntil = Math.max(e.pinUntil, until);
  }

  /** Asks for every chunk in `due`, sizes the budget for them and evicts what is not needed. */
  prefetch(due: readonly ChunkRef[], now: number): void {
    this.budget = chunkBudget(due);
    for (const ref of due) {
      const e = this.entries.get(ref.key) ?? this.add(ref);
      e.lastUse = Math.max(e.lastUse, now);
      if (!e.buffer) this.fetch(e);
    }
    this.evict(now);
  }

  get size(): {chunks: number; bytes: number; budget: number} {
    return {chunks: this.entries.size, bytes: this.bytes, budget: this.budget};
  }

  /** Loads every chunk of `due` and resolves when they are all there (or failed). */
  async loadAll(due: readonly ChunkRef[]): Promise<void> {
    await Promise.all(
      due.map((ref) => {
        const e = this.entries.get(ref.key) ?? this.add(ref);
        this.fetch(e);
        return e.loading ?? Promise.resolve();
      }),
    );
  }

  destroy(): void {
    this.abort.abort();
    this.entries.clear();
    this.bytes = 0;
  }

  private add(ref: ChunkRef): Entry {
    const e: Entry = {ref, buffer: null, loading: null, failedAt: 0, lastUse: 0, pinUntil: 0, bytes: 0};
    this.entries.set(ref.key, e);
    return e;
  }

  private fetch(e: Entry): void {
    if (e.buffer || e.loading || (e.failedAt && performance.now() - e.failedAt < CHUNK_RETRY_MS)) return;
    const t0 = performance.now();
    e.loading = this.load(e.ref, this.abort.signal).then(
      (buffer) => {
        e.loading = null;
        if (this.entries.get(e.ref.key) !== e) return;
        e.buffer = buffer;
        e.bytes = buffer.length * buffer.numberOfChannels * 4;
        this.bytes += e.bytes;
        e.failedAt = 0;
        this.warned.delete(e.ref.key);
        clog('debug', 'mixer', 'sample chunk loaded', {sample: e.ref.sample, chunk: e.ref.chunk, frames: buffer.length, ms: Math.round(performance.now() - t0), cache: this.size});
      },
      (err) => {
        e.loading = null;
        if ((err as {name?: string})?.name === 'AbortError') return;
        e.failedAt = performance.now();
        if (!this.warned.has(e.ref.key)) {
          this.warned.add(e.ref.key);
          clog('warn', 'mixer', 'sample chunk could not be loaded; its clips are silent there until it is fetched again', {sample: e.ref.sample, chunk: e.ref.chunk, retryMs: CHUNK_RETRY_MS}, err);
        }
      },
    );
  }

  private evict(now: number): void {
    if (this.bytes <= this.budget) return;
    const loaded = [...this.entries.values()].filter((e) => e.buffer && e.pinUntil < now).sort((a, b) => a.lastUse - b.lastUse);
    for (const e of loaded) {
      if (this.bytes <= this.budget) break;
      this.entries.delete(e.ref.key);
      this.bytes -= e.bytes;
    }
    if (this.bytes > this.budget) clog('warn', 'mixer', 'sample cache is over its budget with only pinned chunks left', {cache: this.size});
  }
}

// ---------------------------------------------------------------- the player

/** What a strip's clips play into: its gate (stopping sources ramps it) and how far it leads. */
export type StripInput = {plan: PlanStrip; lead: number; gate: GainNode};

type Live = {key: string; gain: GainNode | null; sources: AudioBufferSourceNode[]; done: Set<number>; stopping: boolean};

/** The identity of what a clip plays: when it changes, its sources are replaced. */
export const clipKey = (c: PlanClip, lead: number) => `${c.hash}|${c.channels}|${c.start}|${c.in}|${c.len}|${c.gain}|${c.fi}|${c.fo}|${lead}`;

export class ClipPlayer {
  private strips = new Map<ChannelId, StripInput>();
  private live = new Map<ChannelId, Map<ClipId, Live>>();
  readonly cache: ChunkCache;

  constructor(
    private readonly ctx: BaseAudioContext,
    load: ChunkLoader,
  ) {
    this.cache = new ChunkCache(load);
  }

  /** The strips to play (from a new plan). Clips that changed or went away stop now; new ones
   * start on the next `schedule`. */
  setStrips(strips: StripInput[]): void {
    const now = this.ctx.currentTime;
    const next = new Map(strips.map((s) => [s.plan.id, s]));
    for (const [id, clips] of this.live) {
      const s = next.get(id);
      const keys = new Map(s ? s.plan.clips.map((c) => [c.id, clipKey(c, s.lead)]) : []);
      for (const [clipId, l] of clips) {
        if (keys.get(clipId) === l.key) continue;
        this.stopLive(l, now);
        clips.delete(clipId);
      }
      if (!s) this.live.delete(id);
    }
    this.strips = next;
  }

  /** Creates the sources of every piece that starts within SCHEDULE_AHEAD_S and fetches what the
   * next PREFETCH_S need. */
  schedule(clock: Clock, now: number): void {
    const from = frameAt(clock, now);
    const to = frameAt(clock, now + SCHEDULE_AHEAD_S);
    this.cache.prefetch(chunksDue([...this.strips.values()].map((s) => ({clips: s.plan.clips, latency: s.lead})), from, frameAt(clock, now + PREFETCH_S)), now);
    for (const s of this.strips.values()) this.scheduleStrip(s, clock, now, from, to);
  }

  /** Every piece between timeline frames `from` and `to`, with their chunks loaded first (for a
   * render that is not real time). */
  async scheduleRange(clock: Clock, from: number, to: number): Promise<void> {
    const strips = [...this.strips.values()];
    await this.cache.loadAll(chunksDue(strips.map((s) => ({clips: s.plan.clips, latency: s.lead})), from, to));
    for (const s of strips) this.scheduleStrip(s, clock, this.ctx.currentTime - LATE_S, from, to);
  }

  /** Stops every source with a short ramp of the strip gates (a pause, a seek, a resync). */
  halt(): void {
    const now = this.ctx.currentTime;
    for (const s of this.strips.values()) {
      const g = s.gate.gain;
      g.cancelScheduledValues(now);
      g.setValueAtTime(g.value, now);
      g.linearRampToValueAtTime(0, now + GATE_S);
      g.setValueAtTime(1, now + 2 * GATE_S);
    }
    for (const clips of this.live.values()) for (const l of clips.values()) this.stopSources(l, now + GATE_S);
    this.live.clear();
  }

  /** Sources playing or waiting to play now. */
  get sourceCount(): number {
    let n = 0;
    for (const clips of this.live.values()) for (const l of clips.values()) n += l.sources.length;
    return n;
  }

  destroy(): void {
    this.halt();
    this.cache.destroy();
    this.strips.clear();
  }

  private scheduleStrip(s: StripInput, clock: Clock, now: number, from: number, to: number): void {
    let clips = this.live.get(s.plan.id);
    if (!clips) this.live.set(s.plan.id, (clips = new Map()));
    for (const {clip, piece} of piecesDue(s.plan, s.lead, from, to)) {
      let l = clips.get(clip.id);
      if (!l) clips.set(clip.id, (l = {key: clipKey(clip, s.lead), gain: null, sources: [], done: new Set(), stopping: false}));
      if (l.done.has(piece.k)) continue;
      const start = pieceStart(piece, s.lead, clock, now);
      if (!start) {
        l.done.add(piece.k);
        continue;
      }
      const ref: ChunkRef = {key: chunkKey(clip.hash, piece.chunk), sample: clip.sample, hash: clip.hash, chunk: piece.chunk, channels: clip.channels};
      const buffer = this.cache.get(ref, now);
      // Not there yet: tried again on the next tick, starting later into the piece if need be.
      if (!buffer) continue;
      const frames = Math.min(start.frames, buffer.length - start.offset);
      if (frames <= 0) {
        l.done.add(piece.k);
        continue;
      }
      // The clip's automation starts where the clip is now (or where this piece starts, if
      // sooner), so a piece that comes in late from the cache still gets the clip's own gain.
      const kNow = Math.floor(frameAt(clock, now + LATE_S) - (clip.start - s.lead));
      if (!l.gain) l.gain = this.clipGain(clip, s, clock, Math.min(piece.k + start.skipped, Math.max(0, kNow)));
      const src = this.ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(l.gain);
      src.start(start.when, start.offset / RATE, frames / RATE);
      const live = l;
      src.onended = () => {
        live.sources = live.sources.filter((x) => x !== src);
        src.disconnect();
      };
      l.sources.push(src);
      l.done.add(piece.k);
      this.cache.pin(ref, start.when + frames / RATE);
    }
  }

  /** The clip's gain node with its automation from clip frame `k0` on, into the strip's gate. */
  private clipGain(clip: PlanClip, s: StripInput, clock: Clock, k0: number): GainNode {
    const g = this.ctx.createGain();
    const time = (k: number) => onGrid(ctxTime(clock, clip.start + k - s.lead));
    const [first, ...rest] = clipGainPoints(clip, k0);
    g.gain.setValueAtTime(first.v, Math.max(0, time(first.k)));
    for (const p of rest) {
      if (p.step) g.gain.setValueAtTime(p.v, time(p.k));
      else g.gain.linearRampToValueAtTime(p.v, time(p.k));
    }
    g.connect(s.gate);
    return g;
  }

  private stopLive(l: Live, now: number): void {
    if (l.gain && !l.stopping) {
      const g = l.gain.gain;
      g.cancelScheduledValues(now);
      g.setValueAtTime(g.value, now);
      g.linearRampToValueAtTime(0, now + GATE_S);
    }
    l.stopping = true;
    this.stopSources(l, now + GATE_S);
  }

  private stopSources(l: Live, at: number): void {
    for (const src of l.sources) {
      try {
        src.stop(at);
      } catch (e) {
        clog('debug', 'mixer', 'a source had stopped already', {}, e);
      }
    }
    l.sources = [];
    // The clip's gain node goes once its sources are silent.
    const gain = l.gain;
    if (gain) setTimeout(() => gain.disconnect(), Math.max(0, (at - this.ctx.currentTime) * 1000) + 50);
  }
}
