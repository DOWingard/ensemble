// The page's audio graph: the export's graph (server/audio/graph.ts) built from the same mix plan
// out of WebAudio nodes, with the same DSP: an effects-package strip per channel (its chain runs the
// plan's devices), the shared ducker in a worklet, the master chain, and the safety limiter as the
// effects package's limiter with the export's fixed settings.
//
//   voice source ─┬───────────────────────────────────────────────► ducker key (as recorded)
//                 └► strip(a1): chain ► fade-in ► gain/fade-out ► voice delay ─────────┐
//   clips(a2) ► strip(a2): chain ► fade-in ► gain/fade-out ─┐                         ├► sum ► strip(master) ► strip(limiter) ► mute ► out
//   clips(a3) ► strip(a3): chain ► fade-in ► gain/fade-out ─┴► bus ► ducker ► bus delay┘
//
// Alignment: each background strip's clips start as early as its chain is late (clipPlayer.ts),
// so the bus carries the voiceover's timeline frame at the ducker, like the key; the voice delay or
// the bus delay (one of them is 0) makes up the difference between the voiceover chain's latency
// and the ducker's. A strip's two fader stages (its pre-fader gain and its fader) follow the plan's
// law as automation on the ctx clock; the strips' own pads and mutes stay out of it. Works in an
// AudioContext and in an OfflineAudioContext (the level probe).
import {Strip, type StripLevel} from '@ensemble/fx/web';
import type {Device} from '@ensemble/fx';
import {VOICE_CHANNEL, type ChannelId} from '../../../shared/audioMix';
import type {DuckParams} from '../../../shared/ducker';
import {limiterDevice} from '../../../shared/limiter';
import type {MixPlan, PlanStrip} from '../../../shared/mixPlan';
import {clog} from '../../log';
import {ClipPlayer, FADER_RAMP_S, RATE, alignmentOf, applyPoints, ctxTime, fadeInAt, fadeOutAt, faderPoints, frameAt, holdParam, type ChunkLoader, type Clock} from './clipPlayer';

export type StripKey = ChannelId | 'master';

export type GraphTrouble = {kind: 'effects'; strip: StripKey | 'limiter'; uid: string; message: string} | {kind: 'ducker'; message: string};

/** What a host showing a strip's devices (an effects rack) hears from them. */
export type DeviceWatch = {onMeter(uid: string, msg: object): void; onError?(uid: string, message: string | null): void};

export type GraphOptions = {
  /** Module URL of the ducker worklet; null leaves ducking out (the bus passes untouched). */
  duckUrl: string | null;
  load: ChunkLoader;
  live: boolean;
  /** Where the mix goes (the context's destination unless told otherwise). */
  destination?: AudioNode;
  onTrouble?(t: GraphTrouble): void;
};

type StripNodes = {id: StripKey; strip: Strip; plan: PlanStrip | null};

export class MixGraph {
  readonly ctx: BaseAudioContext;
  private readonly voice: StripNodes;
  private readonly strips = new Map<ChannelId, StripNodes>();
  private readonly bus: GainNode;
  private readonly voiceDelay: DelayNode;
  private readonly busDelay: DelayNode;
  private readonly sum: GainNode;
  private readonly master: StripNodes;
  private readonly limiter: Strip;
  private readonly mute: GainNode;
  private readonly player: ClipPlayer;
  private duck: AudioWorkletNode | null = null;
  private duckSent = '';
  private duckModule: 'idle' | 'loading' | 'ready' | 'failed' = 'idle';
  private plan: MixPlan | null = null;
  private clock: Clock | null = null;
  private holdFrame = 0;
  private reduction = 0;
  private destroyed = false;
  private metering = false;
  private readonly level = new Map<StripKey, StripLevel>();
  private readonly watches = new Map<StripKey, {uids: string[]; watch: DeviceWatch}>();
  /** Strips wiring their devices and the ducker loading: what a render that is not real time waits for. */
  private readonly loading = new Set<Promise<unknown>>();

  constructor(
    ctx: BaseAudioContext,
    private readonly source: AudioNode,
    private readonly opts: GraphOptions,
  ) {
    this.ctx = ctx;
    this.bus = ctx.createGain();
    this.voiceDelay = ctx.createDelay(1);
    this.busDelay = ctx.createDelay(1);
    this.sum = ctx.createGain();
    this.mute = ctx.createGain();
    this.player = new ClipPlayer(ctx, opts.load);

    this.voice = this.makeStrip(VOICE);
    source.connect(this.voice.strip.input);
    this.voice.strip.output.connect(this.voiceDelay).connect(this.sum);
    this.bus.connect(this.busDelay).connect(this.sum);

    // The master strip has no fader: its stages stay at unity.
    this.master = this.makeStrip('master');
    this.sum.connect(this.master.strip.input);
    this.limiter = new Strip(ctx, {
      live: opts.live,
      label: 'safety limiter',
      onDeviceMeter: (_uid, msg) => {
        const gr = (msg as {gr?: unknown}).gr;
        if (typeof gr === 'number' && gr > this.reduction) this.reduction = gr;
      },
      onDeviceError: (uid, message) => message && this.trouble({kind: 'effects', strip: 'limiter', uid, message}),
    });
    this.limiter.setDeviceMeters(true);
    this.master.strip.output.connect(this.limiter.input);
    this.limiter.output.connect(this.mute).connect(opts.destination ?? ctx.destination);
    this.track(this.limiter.setDevices([limiterDevice()]));
  }

  /** Resolves once every strip has wired its devices and the ducker is loaded (or failed). */
  async whenReady(): Promise<void> {
    while (this.loading.size) await Promise.allSettled([...this.loading]);
  }

  // ---------------------------------------------------------------- the plan

  /** Applies a plan: strips added or removed, devices re-wired or re-set, ducking, delays and the
   * fader automation. Clips that changed (or whose strip's latency did) are replaced; the rest
   * play on. */
  setPlan(plan: MixPlan | null): void {
    if (this.destroyed) return;
    const t0 = performance.now();
    this.plan = plan;
    this.applyStrip(this.voice, plan?.voice ?? null, plan?.voice.devices ?? [], plan?.voice.latency ?? null);
    this.applyStrip(this.master, null, plan?.master.devices ?? [], plan?.master.latency ?? null);

    const wanted = new Set((plan?.backgrounds ?? []).map((s) => s.id));
    for (const [id, nodes] of this.strips) {
      if (wanted.has(id)) continue;
      nodes.strip.destroy();
      this.strips.delete(id);
      this.level.delete(id);
    }
    for (const s of plan?.backgrounds ?? []) {
      let nodes = this.strips.get(s.id);
      if (!nodes) {
        nodes = this.makeStrip(s.id);
        nodes.strip.output.connect(this.bus);
        this.strips.set(s.id, nodes);
      }
      this.applyStrip(nodes, s, s.devices, s.latency);
    }

    const {voiceDelay, busDelay} = plan ? alignmentOf(plan) : {voiceDelay: 0, busDelay: 0};
    this.voiceDelay.delayTime.setValueAtTime(voiceDelay / RATE, this.ctx.currentTime);
    this.busDelay.delayTime.setValueAtTime(busDelay / RATE, this.ctx.currentTime);
    this.routeDuck(plan?.duck ?? null);

    this.player.setStrips((plan?.backgrounds ?? []).map((s) => ({plan: s, lead: s.latency, gate: this.strips.get(s.id)!.strip.input})));
    this.writeFaders();
    clog('debug', 'mixer', 'mix plan applied', {strips: plan?.backgrounds.length ?? 0, duck: !!plan?.duck, voiceDelay, busDelay, ms: Math.round(performance.now() - t0)});
  }

  // ---------------------------------------------------------------- the clock

  /** Where the voiceover sits on the ctx clock while it plays; null while it does not (paused,
   * stalled, seeking): the clips stop and the faders hold at timeline frame `frame`. */
  setClock(clock: Clock | null, frame = this.holdFrame): void {
    if (this.destroyed) return;
    this.holdFrame = frame;
    if (!clock) {
      if (this.clock) this.player.halt();
      this.clock = null;
      this.writeFaders();
      return;
    }
    this.clock = clock;
    this.writeFaders();
    this.player.schedule(clock, this.ctx.currentTime);
  }

  /** Called every tick while playing: creates the sources due soon and fetches what comes next. */
  tick(): void {
    if (this.clock && !this.destroyed) this.player.schedule(this.clock, this.ctx.currentTime);
  }

  /** Every piece of the plan's clips between timeline frames `from` and `to`, loaded first (the
   * level probe, which renders faster than real time). */
  async scheduleAll(clock: Clock, from: number, to: number): Promise<void> {
    this.clock = clock;
    this.writeFaders();
    await this.player.scheduleRange(clock, from, to);
  }

  setMuted(muted: boolean): void {
    holdParam(this.mute.gain, muted ? 0 : 1, this.ctx.currentTime);
  }

  // ---------------------------------------------------------------- what the Mastering view reads

  /** Strip levels on or off (they cost a worklet per strip, so only while someone looks). */
  setMetering(on: boolean): void {
    if (this.destroyed || on === this.metering) return;
    this.metering = on;
    for (const n of this.allStrips()) this.meter(n);
    this.meterLimiter();
    if (!on) this.level.clear();
  }

  /** The last level of each strip after its fader, and of the output after the limiter ('master'). */
  levels(): ReadonlyMap<StripKey, StripLevel> {
    return this.level;
  }

  /** Sends the meters of devices `uids` of a strip, and its device errors, to `watch` (null stops). */
  watchDevices(id: StripKey, uids: string[], watch: DeviceWatch | null): void {
    if (watch) this.watches.set(id, {uids, watch});
    else this.watches.delete(id);
    const n = this.nodesOf(id);
    n?.strip.setDeviceMeters(watch ? uids : false);
  }

  /** The most the safety limiter reduced since `resetMeters`, in dB (positive). */
  limiterReductionDb(): number {
    return this.reduction;
  }

  resetMeters(): void {
    this.reduction = 0;
  }

  /** Sources playing or waiting to play. */
  get sources(): number {
    return this.player.sourceCount;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.player.destroy();
    this.dropDuck();
    for (const n of this.allStrips()) n.strip.destroy();
    this.strips.clear();
    this.limiter.destroy();
    try {
      this.source.disconnect();
    } catch (e) {
      clog('debug', 'mixer', 'voice source was not connected', {}, e);
    }
    this.bus.disconnect();
    this.voiceDelay.disconnect();
    this.busDelay.disconnect();
    this.sum.disconnect();
    this.mute.disconnect();
    clog('debug', 'mixer', 'mix graph taken down');
  }

  // ---------------------------------------------------------------- inside

  private allStrips(): StripNodes[] {
    return [this.voice, ...this.strips.values(), this.master];
  }

  private nodesOf(id: StripKey): StripNodes | null {
    if (id === 'master') return this.master;
    if (id === VOICE) return this.voice;
    return this.strips.get(id) ?? null;
  }

  private trouble(t: GraphTrouble) {
    try {
      this.opts.onTrouble?.(t);
    } catch (e) {
      clog('error', 'mixer', 'trouble handler failed', {kind: t.kind}, e);
    }
  }

  private makeStrip(id: StripKey): StripNodes {
    const strip = new Strip(this.ctx, {
      live: this.opts.live,
      label: id,
      onDeviceMeter: (uid, msg) => this.watches.get(id)?.watch.onMeter(uid, msg),
      onDeviceError: (uid, message) => {
        this.watches.get(id)?.watch.onError?.(uid, message);
        if (message) this.trouble({kind: 'effects', strip: id, uid, message});
      },
    });
    // Two channels always, so a mono voiceover or clip runs the chain as both sides at unity, as
    // in the export.
    strip.input.channelCount = 2;
    strip.input.channelCountMode = 'explicit';
    strip.input.channelInterpretation = 'speakers';
    const n: StripNodes = {id, strip, plan: null};
    const w = this.watches.get(id);
    if (w) strip.setDeviceMeters(w.uids);
    this.meter(n);
    return n;
  }

  private meter(n: StripNodes): void {
    // The master's level is the output's, taken after the limiter.
    if (n.id === 'master') return;
    void n.strip.setMeter(this.metering ? (l) => this.level.set(n.id, l) : null);
  }

  private meterLimiter(): void {
    void this.limiter.setMeter(this.metering ? (l) => this.level.set('master', l) : null);
  }

  private applyStrip(n: StripNodes, plan: PlanStrip | null, devices: Device[], want: number | null): void {
    n.plan = plan;
    this.track(
      n.strip.setDevices(devices).then(() => {
        // The plan says how late the chain makes the sound and the clips start that much early:
        // a chain that disagrees puts that strip out of time with the picture.
        if (want !== null && !this.destroyed && n.strip.latency !== want) clog('warn', 'mixer', 'a strip on the page is not as late as the plan says; it plays out of time by the difference', {strip: n.id, page: n.strip.latency, plan: want});
      }),
    );
  }

  /** Writes every fader's automation from now (playing) or holds it at the paused frame. */
  private writeFaders(): void {
    const plan = this.plan;
    const now = this.ctx.currentTime;
    const faders: [StripNodes, PlanStrip | null, number][] = [[this.voice, plan?.voice ?? null, plan?.voice.latency ?? 0]];
    // Background chains put out the voiceover's timeline frame (their clips lead).
    for (const s of this.strips.values()) faders.push([s, s.plan, 0]);
    for (const [n, s, shift] of faders) {
      const fadeInParam = n.strip.preFader.gain;
      const outParam = n.strip.fader;
      if (!plan || !s) {
        // Without a plan the voiceover plays as recorded.
        const v = !plan && n === this.voice ? 1 : 0;
        holdParam(fadeInParam, v, now);
        holdParam(outParam, v, now);
        continue;
      }
      const clock = this.clock;
      if (!clock) {
        holdParam(fadeInParam, fadeInAt(s, this.holdFrame), now);
        holdParam(outParam, fadeOutAt(s, this.holdFrame, plan.end), now);
        continue;
      }
      // A fader acts on what its chain puts out: on the voiceover strip that is `shift` frames
      // behind the frame passing the voice source.
      const timeOf = (k: number) => ctxTime(clock, k + shift);
      const n0 = frameAt(clock, now + FADER_RAMP_S) - shift;
      const {fadeIn, out} = faderPoints(s, plan.end, n0);
      applyPoints(fadeInParam, fadeIn, timeOf, now, FADER_RAMP_S);
      applyPoints(outParam, out, timeOf, now, FADER_RAMP_S);
    }
  }

  private routeDuck(params: DuckParams | null): void {
    const want = !!params && !!this.opts.duckUrl;
    if (!want) {
      if (this.duck) this.dropDuck();
      return;
    }
    if (this.duckModule === 'idle') this.loadDuck();
    if (this.duckModule !== 'ready') return;
    if (!this.duck) {
      try {
        const node = new AudioWorkletNode(this.ctx, 'studio-ducker', {numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers'});
        node.port.onmessage = (e: MessageEvent<{type?: string; message?: string}>) => {
          if (e.data?.type === 'error') clog('error', 'mixer', 'ducker rejected its settings', {message: e.data.message});
        };
        node.onprocessorerror = (e) => {
          clog('error', 'mixer', 'ducker crashed; the background passes unducked', {}, e);
          this.duckModule = 'failed';
          this.dropDuck();
          this.trouble({kind: 'ducker', message: 'the ducker stopped'});
        };
        this.source.connect(node, 0, 0);
        this.bus.disconnect();
        this.bus.connect(node, 0, 1);
        node.connect(this.busDelay);
        this.duck = node;
        this.duckSent = '';
        clog('info', 'mixer', 'ducking on', {params});
      } catch (e) {
        clog('error', 'mixer', 'ducker could not be created; the background passes unducked', {}, e);
        this.duckModule = 'failed';
        this.trouble({kind: 'ducker', message: (e as Error)?.message ?? String(e)});
        return;
      }
    }
    const key = JSON.stringify(params);
    if (key !== this.duckSent) {
      this.duck.port.postMessage({type: 'params', params});
      this.duckSent = key;
    }
  }

  private loadDuck(): void {
    const url = this.opts.duckUrl;
    if (!url) return;
    this.duckModule = 'loading';
    const t0 = performance.now();
    const loaded = this.ctx.audioWorklet.addModule(url).then(
      () => {
        if (this.destroyed) return;
        this.duckModule = 'ready';
        clog('debug', 'mixer', 'ducker loaded', {ms: Math.round(performance.now() - t0)});
        this.routeDuck(this.plan?.duck ?? null);
      },
      (e) => {
        if (this.destroyed) return;
        this.duckModule = 'failed';
        clog('error', 'mixer', 'ducker failed to load; the background plays unducked on the page (exports still duck)', {url}, e);
        this.trouble({kind: 'ducker', message: (e as Error)?.message ?? String(e)});
      },
    );
    this.track(loaded);
  }

  private track(p: Promise<unknown>): void {
    const tracked = p.catch((e) => clog('error', 'mixer', 'part of the mix graph could not be set up', {}, e));
    this.loading.add(tracked);
    void tracked.finally(() => this.loading.delete(tracked));
  }

  private dropDuck(): void {
    const duck = this.duck;
    this.duck = null;
    this.duckSent = '';
    if (!duck) return;
    duck.port.postMessage({type: 'stop'});
    try {
      this.source.disconnect(duck);
    } catch (e) {
      clog('debug', 'mixer', 'ducker key was not connected', {}, e);
    }
    duck.disconnect();
    this.bus.disconnect();
    this.bus.connect(this.busDelay);
    clog('info', 'mixer', 'ducking off');
  }
}

const VOICE: ChannelId = VOICE_CHANNEL;
