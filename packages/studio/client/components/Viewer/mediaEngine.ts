// Playback through Media Source Extensions: one <video> element plays the whole composition and its
// clock is the playhead. Rendered clips (as server-made proxies) and the voiceover are appended into
// the same MediaSource, so picture and sound come from one pipeline and cannot drift apart; nothing
// re-seeks a playing element, and main-thread stalls do not stop the picture.
//
// Spans without a usable render (and gaps between clips) get a black filler so the timeline stays
// contiguous; the Viewer draws the live scene over them. The engine only knows segments and URLs —
// what a segment shows is the Viewer's business.
import {clog} from '../../log';

export const VIDEO_TYPE = 'video/mp4; codecs="avc1.64002a"';

export type EngineSegment = {
  /** Identity of what the span shows; a new key replaces the span's buffered media. */
  key: string;
  /** Composition frames. */
  start: number;
  frames: number;
  /** Proxy URL of the rendered clip; null plays the filler (the Viewer draws live code). */
  url: string | null;
};

export type EngineTimeline = {
  /** Identity of the media timeline (project, composition, duration, audio offset); a new id
   * rebuilds the MediaSource. */
  id: string;
  fps: number;
  durationFrames: number;
  /** Voiceover frame that plays at composition frame 0. */
  audioOffsetFrames: number;
  audioManifestUrl: string | null;
  fillerUrl: string;
  /** Contiguous, ordered, covering [0, durationFrames). */
  segments: EngineSegment[];
};

type AudioManifest = {codec: string; init: string; segments: {url: string; start: number; duration: number}[]};

export type EngineHandlers = {
  /** Frame under the playhead while playing (once per animation frame when it changes). */
  onFrame(frame: number): void;
  onPlaying(playing: boolean): void;
  onBuffering(buffering: boolean): void;
  /** The engine cannot play this timeline; the Viewer falls back to live playback. */
  onFatal(error: Error): void;
};

type Unit = {key: string; start: number; end: number; url: string; filler: boolean};
type Span = {start: number; end: number};

/** Seconds kept behind the playhead and buffered ahead of it. */
const BEHIND = 10;
const AHEAD = 30;
/** Units starting this far past the ahead window are evicted (hysteresis against churn). */
const EVICT_SLACK = 15;
/** A stall longer than this is logged as a warning with the buffered ranges. */
const STALL_WARN_MS = 2000;

const ranges = (tr: TimeRanges) => Array.from({length: tr.length}, (_, i) => [+tr.start(i).toFixed(3), +tr.end(i).toFixed(3)]);

class StaleGeneration extends Error {}

export const engineSupported = () => {
  try {
    return typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(VIDEO_TYPE) && MediaSource.isTypeSupported('audio/mp4; codecs="mp4a.40.2"');
  } catch {
    return false;
  }
};

export class MediaEngine {
  private gen = 0;
  private abort = new AbortController();
  private tl: EngineTimeline | null = null;
  private ms: MediaSource | null = null;
  private vb: SourceBuffer | null = null;
  private ab: SourceBuffer | null = null;
  private ready: Promise<void> | null = null;
  private manifest: AudioManifest | null = null;
  private manifests = new Map<string, AudioManifest>();
  private vUnits: Unit[] = [];
  private aUnits: Unit[] = [];
  private vDone = new Map<string, Span>();
  private aDone = new Map<string, Span>();
  private audioInit = false;
  private chains = new Map<SourceBuffer, Promise<void>>();
  private filler: {url: string; buf: Promise<ArrayBuffer>} | null = null;
  /** Clip URLs that failed to load (played as filler/live) and clips shorter than their slot. */
  private failed = new Set<string>();
  private short = new Map<string, number>();
  private pumping = false;
  private repump = false;
  private wantPlay = false;
  private raf = 0;
  private lastFrame = -1;
  private lastKick = 0;
  private stallAt = 0;
  private stallTimer = 0;

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly h: EngineHandlers,
  ) {
    video.addEventListener('waiting', this.onWaiting);
    video.addEventListener('playing', this.onResumed);
    video.addEventListener('error', this.onVideoError);
  }

  get playing() {
    return this.wantPlay;
  }

  get timelineId() {
    return this.tl?.id ?? null;
  }

  /** Frame under the playhead (from the media clock). */
  frame() {
    const tl = this.tl;
    if (!tl) return 0;
    return Math.min(tl.durationFrames - 1, Math.max(0, Math.floor(this.video.currentTime * tl.fps + 1e-3)));
  }

  /** Whether `frame` shows the rendered clip (true) or needs the live scene drawn over the filler. */
  showsVideo(frame: number) {
    const seg = this.segmentAt(frame);
    if (!seg?.url || this.failed.has(seg.url)) return false;
    const covered = this.short.get(seg.url);
    return covered === undefined || frame - seg.start < covered;
  }

  segmentAt(frame: number) {
    const segs = this.tl?.segments ?? [];
    let lo = 0;
    let hi = segs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const s = segs[mid];
      if (frame < s.start) hi = mid - 1;
      else if (frame >= s.start + s.frames) lo = mid + 1;
      else return s;
    }
    return null;
  }

  // ---------------------------------------------------------------- timeline
  /** Loads a timeline (a new MediaSource when its id changes, otherwise an in-place update). */
  load(tl: EngineTimeline) {
    if (this.tl && this.ms && this.tl.id === tl.id) {
      this.update(tl);
      return;
    }
    this.teardown();
    const gen = this.gen;
    this.tl = tl;
    this.buildUnits();
    const t0 = performance.now();
    this.ready = this.open(tl, gen).then(
      () => clog('info', 'engine', 'media timeline ready', {id: tl.id, segments: tl.segments.length, rendered: tl.segments.filter((s) => s.url).length, audio: !!this.ab, ms: Math.round(performance.now() - t0)}),
      (e) => {
        if (e instanceof StaleGeneration || gen !== this.gen) return;
        this.fatal('could not open the media timeline', e);
      },
    );
  }

  private async open(tl: EngineTimeline, gen: number) {
    let manifest: AudioManifest | null = null;
    if (tl.audioManifestUrl) {
      manifest = this.manifests.get(tl.audioManifestUrl) ?? null;
      if (!manifest) {
        const t0 = performance.now();
        const res = await fetch(tl.audioManifestUrl, {signal: this.abort.signal});
        if (!res.ok) throw new Error(`voiceover segments: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
        manifest = (await res.json()) as AudioManifest;
        if (!Array.isArray(manifest?.segments) || !manifest.segments.length || typeof manifest.init !== 'string') throw new Error('voiceover manifest is malformed');
        this.manifests.set(tl.audioManifestUrl, manifest);
        clog('debug', 'engine', 'voiceover manifest loaded', {segments: manifest.segments.length, ms: Math.round(performance.now() - t0)});
      }
    }
    this.check(gen);
    const ms = new MediaSource();
    const src = URL.createObjectURL(ms);
    this.video.src = src;
    await new Promise<void>((resolve, reject) => {
      ms.addEventListener('sourceopen', () => resolve(), {once: true});
      this.abort.signal.addEventListener('abort', () => reject(new StaleGeneration()), {once: true});
    });
    URL.revokeObjectURL(src);
    this.check(gen);
    ms.duration = tl.durationFrames / tl.fps;
    // Every SourceBuffer must exist before the first append.
    this.vb = ms.addSourceBuffer(VIDEO_TYPE);
    if (manifest) {
      const ab = ms.addSourceBuffer(`audio/mp4; codecs="${manifest.codec}"`);
      ab.timestampOffset = -tl.audioOffsetFrames / tl.fps;
      ab.appendWindowStart = 0;
      ab.appendWindowEnd = ms.duration;
      this.ab = ab;
    }
    this.ms = ms;
    this.manifest = manifest;
    this.buildUnits();
    this.kick();
  }

  /** Same media timeline, new segments (a scene re-rendered, went stale or was moved). */
  private update(tl: EngineTimeline) {
    const prev = this.tl;
    this.tl = tl;
    this.buildUnits();
    if (!this.vb || !prev) return;
    const keep = new Set(this.vUnits.map((u) => u.key));
    const dropped: Span[] = [];
    for (const [key, span] of this.vDone) {
      if (keep.has(key)) continue;
      this.vDone.delete(key);
      dropped.push(span);
      void this.remove(this.vb, span, tl.fps).catch((e) => this.onAppendError('removing replaced media', e));
    }
    if (dropped.length) {
      const t = this.video.currentTime;
      // Replacing the span under a playing playhead waits briefly for the new media.
      clog('info', 'engine', 'segments replaced', {replaced: dropped.length, underPlayhead: this.wantPlay && dropped.some((d) => t >= d.start && t < d.end)});
    }
    this.kick();
  }

  private buildUnits() {
    const tl = this.tl;
    if (!tl) return;
    const v: Unit[] = [];
    const fillerUnits = (key: string, from: number, to: number) => {
      for (let s = from, i = 0; s < to; s += tl.fps, i++) v.push({key: `${key}#${i}`, start: s, end: Math.min(to, s + tl.fps), url: tl.fillerUrl, filler: true});
    };
    for (const seg of tl.segments) {
      const end = seg.start + seg.frames;
      if (seg.url && !this.failed.has(seg.url)) {
        const covered = this.short.get(seg.url);
        const clipEnd = covered === undefined ? end : seg.start + covered;
        v.push({key: seg.key, start: seg.start, end: clipEnd, url: seg.url, filler: false});
        if (clipEnd < end) fillerUnits(`${seg.key}~tail`, clipEnd, end);
      } else fillerUnits(seg.key, seg.start, end);
    }
    this.vUnits = v;
    const a: Unit[] = [];
    const m = this.manifest;
    if (m) {
      const off = tl.audioOffsetFrames / tl.fps;
      const dur = tl.durationFrames / tl.fps;
      m.segments.forEach((s, i) => {
        const start = s.start - off;
        const end = start + s.duration;
        if (end > 0 && start < dur) a.push({key: `a${i}`, start: start * tl.fps, end: end * tl.fps, url: s.url, filler: false});
      });
    }
    this.aUnits = a;
  }

  // ---------------------------------------------------------------- transport
  async play(frame: number) {
    const tl = this.tl;
    if (!tl) return;
    this.wantPlay = true;
    this.h.onPlaying(true);
    this.seekNow(frame);
    try {
      await this.ready;
      if (!this.wantPlay || this.tl !== tl) return;
      this.startClock();
      await this.video.play();
      clog('debug', 'engine', 'playing', {frame});
    } catch (e) {
      if ((e as DOMException)?.name === 'AbortError') return; // paused before it started
      clog('warn', 'engine', 'the media element refused to play', {frame, recovery: 'stays paused'}, e);
      this.pause();
    }
  }

  /** Pauses; returns the frame it stopped on. */
  pause() {
    const was = this.wantPlay;
    this.wantPlay = false;
    this.video.pause();
    this.stopClock();
    this.endStall();
    if (was) this.h.onPlaying(false);
    return this.frame();
  }

  seek(frame: number) {
    this.seekNow(frame);
  }

  /** Positions the media (paused) and buffers around it, so a later play starts at once. */
  prime(frame: number) {
    if (this.wantPlay) return;
    this.seekNow(frame);
  }

  setMuted(muted: boolean) {
    this.video.muted = muted;
  }

  private seekNow(frame: number) {
    const tl = this.tl;
    if (!tl) return;
    const f = Math.min(tl.durationFrames - 1, Math.max(0, Math.round(frame)));
    // A quarter frame in, so rounding never lands on the previous frame.
    const t = (f + 0.25) / tl.fps;
    void (this.ready ?? Promise.resolve()).then(() => {
      if (this.tl !== tl || !this.ms) return;
      if (Math.abs(this.video.currentTime - t) > 0.5 / tl.fps) this.video.currentTime = t;
      this.lastFrame = -1;
      this.kick();
    });
  }

  private startClock() {
    this.stopClock();
    const tick = () => {
      this.raf = requestAnimationFrame(tick);
      const f = this.frame();
      if (f !== this.lastFrame) {
        this.lastFrame = f;
        this.h.onFrame(f);
      }
      // Buffer ahead as the playhead moves (cheap when nothing is missing).
      const now = performance.now();
      if (now - this.lastKick > 500) {
        this.lastKick = now;
        this.kick();
      }
    };
    this.raf = requestAnimationFrame(tick);
  }

  private stopClock() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  // ---------------------------------------------------------------- buffering
  private kick() {
    if (this.pumping) {
      this.repump = true;
      return;
    }
    void this.pump();
  }

  private async pump() {
    const gen = this.gen;
    this.pumping = true;
    try {
      do {
        this.repump = false;
        while (gen === this.gen && this.ms) {
          const fps = this.tl!.fps;
          const at = this.video.currentTime * fps;
          const v = this.next(this.vUnits, this.vDone, at, fps);
          const a = this.ab ? this.next(this.aUnits, this.aDone, at, fps) : null;
          if (!v && !a) break;
          await Promise.all([v ? this.appendVideo(v, gen) : null, a ? this.appendAudio(a, gen) : null]);
        }
        if (gen === this.gen && this.ms) this.maybeEndStream();
        if (gen === this.gen && this.ms) await this.evict();
      } while (this.repump && gen === this.gen);
    } catch (e) {
      if (!(e instanceof StaleGeneration) && gen === this.gen) this.onAppendError('buffering', e);
    } finally {
      if (gen === this.gen) this.pumping = false;
    }
  }

  /** Ends the stream once everything from the playhead to the end is buffered. Until then the
   * element treats the end of the shorter track as missing data: a voiceover that stops before the
   * video does would stall playback there with the buffering spinner. Any later append or removal
   * (a seek back after eviction, a re-rendered clip) reopens the stream by itself. */
  private maybeEndStream() {
    const ms = this.ms;
    const tl = this.tl;
    if (!ms || !tl || ms.readyState !== 'open' || this.vb?.updating || this.ab?.updating) return;
    const at = this.video.currentTime * tl.fps;
    if (at + AHEAD * tl.fps < tl.durationFrames) return;
    const missing = (units: Unit[], done: Map<string, Span>) => units.some((u) => u.end > at && !done.has(u.key));
    if (missing(this.vUnits, this.vDone) || (this.ab && missing(this.aUnits, this.aDone))) return;
    try {
      ms.endOfStream();
      clog('debug', 'engine', 'media stream ended (everything to the end is buffered)', {at: +this.video.currentTime.toFixed(2), video: this.vb ? ranges(this.vb.buffered) : null, audio: this.ab ? ranges(this.ab.buffered) : null});
    } catch (e) {
      clog('warn', 'engine', 'could not end the media stream; playback may wait at the end of the shorter track', {at: +this.video.currentTime.toFixed(2)}, e);
    }
  }

  /** First unit not yet buffered: the one under the playhead, then onward through the ahead window. */
  private next(units: Unit[], done: Map<string, Span>, at: number, fps: number): Unit | null {
    const until = at + AHEAD * fps;
    for (const u of units) {
      if (u.end <= at) continue;
      if (u.start > until) break;
      if (!done.has(u.key)) return u;
    }
    return null;
  }

  private async appendVideo(u: Unit, gen: number) {
    const tl = this.tl!;
    const vb = this.vb!;
    let buf: ArrayBuffer;
    try {
      buf = u.filler ? await this.fillerBuffer(u.url) : await this.fetchBuffer(u.url);
    } catch (e) {
      this.check(gen);
      if (u.filler) throw e;
      // One clip failing must not stop playback: its span plays live over the filler.
      this.failed.add(u.url);
      clog('warn', 'engine', 'rendered clip could not be loaded; playing the scene live', {url: u.url, recovery: 'filler + live scene for this span'}, e);
      this.buildUnits();
      return;
    }
    this.check(gen);
    if (!this.vUnits.some((x) => x.key === u.key)) return; // replaced while loading
    await this.op(vb, gen, () => {
      vb.appendWindowEnd = Infinity;
      vb.appendWindowStart = Math.max(0, (u.start - 0.25) / tl.fps);
      vb.appendWindowEnd = (u.end + 0.25) / tl.fps;
      vb.timestampOffset = u.start / tl.fps;
      vb.appendBuffer(buf);
    });
    // Replaced while appending: the replacement is appended over it, so it is not recorded (eviction
    // would otherwise remove the replacement's frames later).
    if (!this.vUnits.some((x) => x.key === u.key)) return;
    this.vDone.set(u.key, {start: u.start / tl.fps, end: u.end / tl.fps});
    if (!u.filler) this.checkCoverage(u, vb, tl.fps);
  }

  /** A clip whose proxy is shorter than its slot would leave a hole that stalls playback; the rest
   * of the slot gets filler (and the live scene). */
  private checkCoverage(u: Unit, vb: SourceBuffer, fps: number) {
    const s = (u.start + 0.5) / fps;
    let end = s;
    for (let i = 0; i < vb.buffered.length; i++) if (vb.buffered.start(i) <= s && vb.buffered.end(i) >= s) end = vb.buffered.end(i);
    const covered = Math.floor(end * fps + 1e-3) - u.start;
    if (covered >= u.end - u.start - 0.5) return;
    if (this.short.get(u.url) === covered) return;
    this.short.set(u.url, Math.max(0, covered));
    clog('warn', 'engine', 'rendered clip is shorter than its slot; the rest plays live', {url: u.url, slotFrames: u.end - u.start, coveredFrames: covered});
    this.buildUnits();
  }

  private async appendAudio(u: Unit, gen: number) {
    const ab = this.ab!;
    if (!this.audioInit) {
      const init = await this.fetchBuffer(this.manifest!.init);
      this.check(gen);
      await this.op(ab, gen, () => ab.appendBuffer(init));
      this.audioInit = true;
    }
    const buf = await this.fetchBuffer(u.url);
    this.check(gen);
    await this.op(ab, gen, () => ab.appendBuffer(buf));
    const fps = this.tl!.fps;
    this.aDone.set(u.key, {start: u.start / fps, end: u.end / fps});
  }

  /** Drops whole units outside the window around the playhead. */
  private async evict() {
    const tl = this.tl!;
    const t = this.video.currentTime;
    const lo = t - BEHIND;
    const hi = t + AHEAD + EVICT_SLACK;
    const out: Promise<void>[] = [];
    for (const [buffer, done, isVideo] of [[this.vb, this.vDone, true], [this.ab, this.aDone, false]] as const) {
      if (!buffer) continue;
      for (const [key, span] of done) {
        if (span.end > lo && span.start < hi) continue;
        done.delete(key);
        out.push(isVideo ? this.remove(buffer, span, tl.fps) : this.removeExact(buffer, span));
      }
    }
    if (out.length) {
      await Promise.all(out);
      clog('debug', 'engine', 'evicted media outside the buffer window', {units: out.length, at: +t.toFixed(2)});
    }
  }

  /** Removes a video unit's frames. Half a frame inside each edge: the previous unit's last frame
   * and the next unit's first (a keyframe) stay. */
  private remove(sb: SourceBuffer, span: Span, fps: number) {
    const a = Math.max(0, span.start - 0.5 / fps);
    const b = span.end - 0.5 / fps;
    return b > a ? this.op(sb, this.gen, () => sb.remove(a, b)) : Promise.resolve();
  }

  private removeExact(sb: SourceBuffer, span: Span) {
    const a = Math.max(0, span.start);
    return span.end > a ? this.op(sb, this.gen, () => sb.remove(a, span.end)) : Promise.resolve();
  }

  /** Runs one SourceBuffer operation after the previous one on that buffer finished. A full buffer
   * drops everything behind the playhead and retries once. */
  private op(sb: SourceBuffer, gen: number, fn: () => void, retried = false): Promise<void> {
    const run = () =>
      new Promise<void>((resolve, reject) => {
        if (gen !== this.gen || !this.ms || this.ms.readyState === 'closed') return reject(new StaleGeneration());
        const done = () => {
          sb.removeEventListener('error', failed);
          resolve();
        };
        const failed = () => {
          sb.removeEventListener('updateend', done);
          reject(new Error('SourceBuffer operation failed'));
        };
        sb.addEventListener('updateend', done, {once: true});
        sb.addEventListener('error', failed, {once: true});
        try {
          fn();
        } catch (e) {
          sb.removeEventListener('updateend', done);
          sb.removeEventListener('error', failed);
          reject(e);
        }
      });
    const p = (this.chains.get(sb) ?? Promise.resolve()).then(run);
    this.chains.set(
      sb,
      p.catch(() => undefined),
    );
    return p.catch(async (e) => {
      if ((e as DOMException)?.name !== 'QuotaExceededError' || retried) throw e;
      clog('warn', 'engine', 'media buffer full; evicting behind the playhead and retrying', {at: +this.video.currentTime.toFixed(2), buffered: ranges(sb.buffered)});
      const t = this.video.currentTime - 1;
      const done = sb === this.vb ? this.vDone : this.aDone;
      for (const [key, span] of done) if (span.end <= t) done.delete(key);
      if (t > 0) await this.op(sb, gen, () => sb.remove(0, t), true).catch((err) => clog('warn', 'engine', 'eviction after a full buffer failed', {}, err));
      return this.op(sb, gen, fn, true);
    });
  }

  private fillerBuffer(url: string) {
    if (this.filler?.url !== url) {
      const buf = this.fetchBuffer(url);
      this.filler = {url, buf};
      buf.catch(() => {
        if (this.filler?.buf === buf) this.filler = null;
      });
    }
    return this.filler.buf;
  }

  private async fetchBuffer(url: string) {
    const t0 = performance.now();
    const res = await fetch(url, {signal: this.abort.signal});
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
    const buf = await res.arrayBuffer();
    const ms = Math.round(performance.now() - t0);
    if (ms > 1000) clog('info', 'engine', 'slow media fetch (the proxy was probably made on demand)', {url, ms, bytes: buf.byteLength});
    return buf;
  }

  // ---------------------------------------------------------------- events & errors
  private onWaiting = () => {
    if (!this.wantPlay || this.stallAt) return;
    this.stallAt = performance.now();
    this.h.onBuffering(true);
    this.kick();
    this.stallTimer = window.setTimeout(() => {
      clog('warn', 'engine', 'playback is waiting for media', {
        at: +this.video.currentTime.toFixed(3),
        video: this.vb ? ranges(this.vb.buffered) : null,
        audio: this.ab ? ranges(this.ab.buffered) : null,
      });
    }, STALL_WARN_MS);
  };

  private onResumed = () => this.endStall();

  private endStall() {
    if (!this.stallAt) return;
    const ms = Math.round(performance.now() - this.stallAt);
    this.stallAt = 0;
    window.clearTimeout(this.stallTimer);
    this.h.onBuffering(false);
    clog('debug', 'engine', 'playback resumed after waiting for media', {ms});
  }

  private onVideoError = () => {
    if (!this.ms) return;
    const err = this.video.error;
    this.fatal('the media element failed', new Error(`MediaError ${err?.code ?? '?'}: ${err?.message || 'unknown'}`));
  };

  private onAppendError(what: string, e: unknown) {
    if (e instanceof StaleGeneration) return;
    this.fatal(`media append failed while ${what}`, e);
  }

  private fatal(message: string, e: unknown) {
    clog('error', 'engine', message, {timeline: this.tl?.id, at: +this.video.currentTime.toFixed(3), recovery: 'live playback in the Player'}, e);
    const err = e instanceof Error ? e : new Error(String(e));
    this.teardown();
    this.h.onFatal(err);
  }

  private check(gen: number) {
    if (gen !== this.gen) throw new StaleGeneration();
  }

  // ---------------------------------------------------------------- lifecycle
  /** Drops the MediaSource and every pending operation; the element stays. */
  private teardown() {
    this.gen++;
    this.abort.abort();
    this.abort = new AbortController();
    if (this.wantPlay) this.pause();
    this.stopClock();
    this.endStall();
    this.ms = null;
    this.vb = null;
    this.ab = null;
    this.ready = null;
    this.manifest = null;
    this.tl = null;
    this.vDone.clear();
    this.aDone.clear();
    this.chains.clear();
    this.audioInit = false;
    this.pumping = false;
    this.repump = false;
    this.lastFrame = -1;
    this.short.clear();
    if (this.video.getAttribute('src')) {
      this.video.removeAttribute('src');
      this.video.load();
    }
  }

  destroy() {
    this.teardown();
    this.video.removeEventListener('waiting', this.onWaiting);
    this.video.removeEventListener('playing', this.onResumed);
    this.video.removeEventListener('error', this.onVideoError);
    clog('debug', 'engine', 'destroyed');
  }
}
