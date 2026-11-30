// The live mix of media-engine playback. The engine's <video> carries the voiceover; its sound is
// routed into an AudioContext and through the same graph as the export (mixGraph.ts): every
// channel's effects and fader, the background clips (played from PCM chunks, clipPlayer.ts), the
// ducker, the master chain and the safety limiter. Changes apply while playing.
//
// The video element is never touched beyond reading its clock: no seek, no rate change, nothing
// done to its MediaSource. Its sound is taken once per mounted element (an element can be routed
// into an AudioContext only once; afterwards its sound reaches the speakers only through it).
//
// Clock. While the video plays, ctx.currentTime − video.currentTime is constant: two readings at
// least 30 ms apart that advance together give that anchor, and the clips are laid out on it.
// Every tick compares the clocks again; a pause, a stall, a seek or drift beyond 40 ms stops the
// clips (a 5 ms ramp) and a new anchor lays them out again.
//
// The graph is built on the first play (inside the click that starts playback, so the browser lets
// the AudioContext run).
import type {MixPlan} from '../../../shared/mixPlan';
import {clog} from '../../log';
import {useStudio} from '../../store';
import {RATE, RESYNC_S, anchorOf, driftOf, pcmLoader, type ClockSample} from './clipPlayer';
import {MixGraph, type DeviceWatch, type GraphTrouble, type StripKey} from './mixGraph';
import {installMixProbe} from './mixProbe';
import duckWorkletUrl from './duck.worklet.ts?worker&url';

export type MixerConfig = {
  projectId: string | null;
  /** What to play; null plays the voiceover alone as recorded. */
  plan: MixPlan | null;
  /** Timeline seconds at video time 0 (the beat start when one library scene plays alone). */
  offsetSec: number;
  muted: boolean;
};

export type MixerHooks = {
  /** The page cannot run the live mix at all (no AudioContext at the mix rate). */
  onUnsupported?(): void;
};

/** How often the clocks are compared and the next clips created (ms). */
const TICK_MS = 50;

// ---------------------------------------------------------------- the mixer the page plays through

let active: AudioMixer | null = null;
const activeSubs = new Set<() => void>();
const setActive = (m: AudioMixer | null) => {
  if (active === m) return;
  active = m;
  for (const fn of activeSubs) {
    try {
      fn();
    } catch (e) {
      clog('error', 'mixer', 'a listener of the live mix failed', {}, e);
    }
  }
};

/** The mixer that has a running graph (playback has started at least once), or null. */
export const activeMixer = (): AudioMixer | null => active;
/** Calls `fn` when the active mixer comes or goes; returns the unsubscribe. */
export const onActiveMixer = (fn: () => void): (() => void) => {
  activeSubs.add(fn);
  return () => activeSubs.delete(fn);
};

/** The AudioContext and source of each routed element: one per mounted element, kept if a mixer
 * of the same element is made again while it is still mounted. */
const routed = new WeakMap<HTMLMediaElement, {ctx: AudioContext; source: MediaElementAudioSourceNode}>();

export class AudioMixer {
  private ctx: AudioContext | null = null;
  private graph: MixGraph | null = null;
  private graphProject: string | null = null;
  private failed = false;
  private running = false;
  private timer = 0;
  private reading: ClockSample | null = null;
  private anchor: number | null = null;
  private warned = new Set<string>();
  private metering = false;
  private readonly watches = new Map<StripKey, {uids: string[]; watch: DeviceWatch}>();
  private cfg: MixerConfig = {projectId: null, plan: null, offsetSec: 0, muted: false};
  private readonly onMedia = (e: Event) => {
    if (this.anchor === null) return;
    clog('debug', 'mixer', 'video clock interrupted; clips stop until it runs again', {event: e.type, t: +this.video.currentTime.toFixed(3)});
    this.unlock();
  };

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly hooks: MixerHooks = {},
  ) {
    for (const ev of ['seeking', 'pause', 'waiting', 'emptied']) video.addEventListener(ev, this.onMedia);
  }

  configure(cfg: MixerConfig) {
    const prev = this.cfg;
    this.cfg = cfg;
    if (!this.ctx) return;
    if (cfg.projectId !== this.graphProject) {
      this.rebuild();
      return;
    }
    if (!this.graph) return;
    this.graph.setPlan(cfg.plan);
    if (cfg.muted !== prev.muted) this.graph.setMuted(cfg.muted);
    if (cfg.offsetSec !== prev.offsetSec && this.anchor !== null) {
      clog('debug', 'mixer', 'composition moved on the timeline; clips are laid out again', {from: prev.offsetSec, to: cfg.offsetSec});
      this.unlock();
    }
  }

  /** Builds the graph if needed; called synchronously from the play gesture. */
  prepare() {
    if (this.failed) return;
    if (this.ctx) {
      if (this.ctx.state === 'suspended') void this.ctx.resume().catch((e) => clog('warn', 'mixer', 'audio context could not resume', {}, e));
      return;
    }
    const t0 = performance.now();
    try {
      let r = routed.get(this.video);
      if (!r) {
        const ctx = new AudioContext({sampleRate: RATE, latencyHint: 'interactive'});
        r = {ctx, source: ctx.createMediaElementSource(this.video)};
        routed.set(this.video, r);
      } else clog('debug', 'mixer', 'the video was routed already; its audio context is used again');
      this.ctx = r.ctx;
      if (r.ctx.state === 'suspended') void r.ctx.resume().catch((e) => clog('warn', 'mixer', 'audio context could not resume', {}, e));
      this.rebuild();
      clog('info', 'mixer', 'live mix ready', {sampleRate: r.ctx.sampleRate, baseLatencyMs: +(r.ctx.baseLatency * 1000).toFixed(1), state: r.ctx.state, ms: Math.round(performance.now() - t0)});
    } catch (e) {
      this.failed = true;
      clog('error', 'mixer', 'the live mix cannot run here; the viewer falls back to the rendered mix', {sampleRate: RATE}, e);
      useStudio.getState().pushToast('warn', 'This browser cannot run the live mix; the viewer plays the mix the export would have, updated after each change.');
      this.hooks.onUnsupported?.();
    }
  }

  start() {
    if (this.running) return;
    this.prepare();
    this.running = true;
    this.reading = null;
    this.graph?.resetMeters();
    this.timer = window.setInterval(() => this.tick(), TICK_MS);
    this.tick();
  }

  stop() {
    this.running = false;
    window.clearInterval(this.timer);
    this.timer = 0;
    this.unlock();
  }

  // ---------------------------------------------------------------- what the Mastering view reads

  get started(): boolean {
    return !!this.graph;
  }

  get sampleRate(): number {
    return this.ctx?.sampleRate ?? RATE;
  }

  /** Strip levels on or off (only while they are shown). */
  setMetering(on: boolean): void {
    this.metering = on;
    this.graph?.setMetering(on);
  }

  /** The last level of each strip after its fader, and of the output ('master'). */
  levels() {
    return this.graph?.levels() ?? null;
  }

  /** Sends the meters and errors of devices `uids` of a strip to an effects rack (null stops). */
  watchDevices(id: StripKey, uids: string[], watch: DeviceWatch | null): void {
    if (watch) this.watches.set(id, {uids, watch});
    else this.watches.delete(id);
    this.graph?.watchDevices(id, uids, watch);
  }

  /** The most the safety limiter reduced since playback started, in dB. */
  limiterReductionDb(): number {
    return this.graph?.limiterReductionDb() ?? 0;
  }

  destroy() {
    this.stop();
    for (const ev of ['seeking', 'pause', 'waiting', 'emptied']) this.video.removeEventListener(ev, this.onMedia);
    this.graph?.destroy();
    this.graph = null;
    if (active === this) setActive(null);
    const r = routed.get(this.video);
    if (r && r.ctx === this.ctx) {
      if (this.video.isConnected) {
        // The same element may get a new mixer: its routing has to survive.
        void r.ctx.suspend().catch((e) => clog('debug', 'mixer', 'audio context suspend failed', {}, e));
      } else {
        routed.delete(this.video);
        void r.ctx.close().catch((e) => clog('debug', 'mixer', 'audio context close failed', {}, e));
      }
    }
    this.ctx = null;
    clog('debug', 'mixer', 'destroyed');
  }

  // ---------------------------------------------------------------- inside

  private rebuild() {
    const ctx = this.ctx;
    const r = routed.get(this.video);
    if (!ctx || !r) return;
    this.unlock();
    this.graph?.destroy();
    this.graph = null;
    const projectId = this.cfg.projectId;
    this.graphProject = projectId;
    if (!projectId) {
      // Nothing to mix: the voiceover goes straight out.
      r.source.disconnect();
      r.source.connect(ctx.destination);
      if (active === this) setActive(null);
      return;
    }
    r.source.disconnect();
    this.graph = new MixGraph(ctx, r.source, {
      duckUrl: duckWorkletUrl,
      load: pcmLoader(ctx, projectId),
      live: true,
      onTrouble: (t) => this.onTrouble(t),
    });
    this.graph.setPlan(this.cfg.plan);
    this.graph.setMuted(this.cfg.muted);
    this.graph.setMetering(this.metering);
    for (const [id, w] of this.watches) this.graph.watchDevices(id, w.uids, w.watch);
    setActive(this);
  }

  private onTrouble(t: GraphTrouble) {
    if (this.warned.has(t.kind)) return;
    this.warned.add(t.kind);
    clog('warn', 'mixer', 'part of the live mix does not run; exports are not affected', {trouble: t});
    useStudio
      .getState()
      .pushToast('warn', t.kind === 'effects' ? 'Effects cannot run in this browser; the viewer plays without them. Exports still apply them.' : 'Ducking cannot run in this browser; the viewer plays the background unducked. Exports still duck.');
  }

  private tick() {
    const g = this.graph;
    const ctx = this.ctx;
    if (!g || !ctx || !this.running) return;
    const v = this.video;
    const cur: ClockSample = {ctx: ctx.currentTime, video: v.currentTime};
    if (v.paused || v.seeking || v.readyState < 3 || ctx.state !== 'running') {
      if (this.anchor !== null) this.unlock();
      this.reading = null;
      return;
    }
    if (this.anchor === null) {
      const a = anchorOf(this.reading, cur);
      if (a === null) {
        // Too close to the last reading to tell: keep that one; otherwise compare from this one.
        if (!this.reading || cur.ctx - this.reading.ctx >= 0.03) this.reading = cur;
        return;
      }
      this.anchor = a;
      g.setClock({anchor: a, offsetSec: this.cfg.offsetSec});
      clog('debug', 'mixer', 'clips laid out on the video clock', {t: +cur.video.toFixed(3), sources: g.sources});
      return;
    }
    const drift = driftOf(this.anchor, cur);
    if (Math.abs(drift) > RESYNC_S) {
      clog('debug', 'mixer', 'video and audio clocks moved apart; clips are laid out again', {driftMs: Math.round(drift * 1000), t: +cur.video.toFixed(3)});
      this.unlock();
      this.reading = cur;
      return;
    }
    g.tick();
  }

  private unlock() {
    this.anchor = null;
    this.graph?.setClock(null, Math.round((this.video.currentTime + this.cfg.offsetSec) * RATE));
  }
}

installMixProbe();
