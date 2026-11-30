// Channel strip: one effects chain, a latency pad, a fader and a mute, in that order.
//
//   input -> chain -> pad (DelayNode) -> preFader -> fader -> mute -> output
//                                           | tap 'pre'           | tap 'post'
//                                           +----- fx-meter -> sink (gain 0) -> output   (while a meter is set)
//
// The pad sits between chain and fader, so `preFader` (pre-fader metering, ducking keys,
// loudness measurement) is aligned across parallel strips as well as `output`. A
// StripGroup sets the pads; a strip only reports its latency through `onLatency`.
// The same class runs in a live AudioContext and in an OfflineAudioContext (live: false).
import { logger } from './log.js';
import { Chain } from './chain.js';
import { loadProcessor } from './host.js';
import { flattenChain } from './model.js';
import { FADER_TAU } from './gain.js';

const log = logger('fx.strip');
const MUTE_RAMP = 0.01;
const MAX_PAD_S = 1;

const isPositive = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;

export class Strip {
  /**
   * @param {BaseAudioContext} ctx
   * @param {{gain?: number, muted?: boolean, items?: object[], live?: boolean, label?: string,
   *   onDeviceMeter?: (uid: string, msg: object) => void, onDeviceError?: (uid: string, message: string | null) => void,
   *   onLatency?: (samples: number) => void}} [opts]
   */
  constructor(ctx, { gain = 1, muted = false, items, live = true, label = '', onDeviceMeter, onDeviceError, onLatency } = {}) {
    this.ctx = ctx;
    this.live = live !== false;
    this.label = String(label ?? '');
    this.onLatency = typeof onLatency === 'function' ? onLatency : null;
    this.input = ctx.createGain();
    this.chain = new Chain(ctx, {
      live: this.live,
      onMeter: (uid, msg) => onDeviceMeter?.(uid, msg),
      onDeviceError: (uid, message) => onDeviceError?.(uid, message),
    });
    this.padNode = ctx.createDelay(MAX_PAD_S);
    this.preFader = ctx.createGain();
    this.faderNode = ctx.createGain();
    this.muteNode = ctx.createGain();
    this.output = ctx.createGain();
    this.input.connect(this.chain.input);
    this.chain.output.connect(this.padNode);
    this.padNode.connect(this.preFader).connect(this.faderNode).connect(this.muteNode).connect(this.output);
    this.fader = this.faderNode.gain;
    this.gainValue = isPositive(gain) ? gain : 0;
    this.fader.value = this.gainValue;
    this.mutedValue = muted === true;
    this.muteNode.gain.value = this.mutedValue ? 0 : 1;
    this.flat = [];
    this.sent = new Map(); // uid -> { ref, json } of the params last given to the chain
    this.latencyValue = 0;
    this.k = 0;
    this.pending = Promise.resolve();
    this.meter = null;
    this.meterSeq = 0;
    this.destroyed = false;
    log.info('strip created', { label: this.label, live: this.live, sampleRate: ctx.sampleRate });
    if (items !== undefined) this.setDevices(items);
  }

  /** The last value given to the constructor or setGain. */
  get gain() {
    return this.gainValue;
  }

  get muted() {
    return this.mutedValue;
  }

  get devices() {
    return this.flat;
  }

  /** Whole samples of the active devices that have a node; final once ready() resolves. */
  get latency() {
    return this.latencyValue;
  }

  get pad() {
    return this.k;
  }

  get delay() {
    return this.latencyValue + this.k;
  }

  /**
   * Move the fader to a linear gain (0 = silence) with time constant `ramp` seconds;
   * a move to 0 lands on exactly 0 after ten time constants (about -87 dB before).
   */
  setGain(gain, { ramp = FADER_TAU } = {}) {
    const g = isPositive(gain) ? gain : 0;
    this.gainValue = g;
    const t = this.ctx.currentTime;
    const f = this.fader;
    f.cancelScheduledValues(t);
    if (isPositive(ramp)) {
      f.setTargetAtTime(g, t, ramp);
      if (g === 0) f.setValueAtTime(0, t + 10 * ramp);
    } else f.setValueAtTime(g, t);
  }

  setMuted(muted) {
    this.mutedValue = muted === true;
    const g = this.muteNode.gain;
    const t = this.ctx.currentTime;
    g.cancelScheduledValues(t);
    g.setValueAtTime(g.value, t);
    g.linearRampToValueAtTime(this.mutedValue ? 0 : 1, t + MUTE_RAMP);
  }

  /**
   * Apply a chain (items as stored, groups included). Only what changed is touched:
   * a new order rebuilds the wiring, otherwise power and params go to the existing nodes.
   * Calls are serialised; the promise never rejects (failures are logged).
   */
  setDevices(items) {
    const list = Array.isArray(items) ? items : [];
    this.pending = this.pending
      .then(() => this.applyDevices(list))
      .catch((err) => log.error('applying devices failed', { err, label: this.label }));
    return this.pending;
  }

  async applyDevices(items) {
    if (this.destroyed) return;
    const t0 = performance.now();
    const next = flattenChain(items);
    const sameOrder = next.length === this.flat.length && next.every((d, i) => d.uid === this.flat[i].uid);
    if (!sameOrder) {
      await this.chain.sync(next);
      if (this.destroyed) return;
      for (const d of next) {
        // A new node was created with these params; an existing one may need them.
        if (this.sent.has(d.uid)) this.pushParams(d);
        else this.sent.set(d.uid, { ref: d.params, json: JSON.stringify(d.params) });
      }
      const keep = new Set(next.map((d) => d.uid));
      for (const uid of [...this.sent.keys()]) if (!keep.has(uid)) this.sent.delete(uid);
    } else {
      next.forEach((d, i) => {
        if (Boolean(d.on) !== Boolean(this.flat[i].on)) this.chain.setOn(d.uid, Boolean(d.on));
        this.pushParams(d);
      });
    }
    this.flat = next;
    const latency = Math.round(this.chain.latency(next));
    if (latency !== this.latencyValue) {
      this.latencyValue = latency;
      try {
        this.onLatency?.(latency);
      } catch (err) {
        log.error('latency handler failed', { err, label: this.label });
      }
    }
    log.debug('strip devices applied', { label: this.label, devices: next.length, latency, ms: Math.round(performance.now() - t0) });
  }

  pushParams(d) {
    const last = this.sent.get(d.uid);
    if (last && last.ref === d.params) return;
    const json = JSON.stringify(d.params);
    if (last && last.json === json) {
      last.ref = d.params;
      return;
    }
    this.sent.set(d.uid, { ref: d.params, json });
    this.chain.setParams(d.uid, d.params);
  }

  /** Delay the chain output by whole samples (alignment); at most one second. */
  setPad(samples) {
    let k = isPositive(samples) ? Math.round(samples) : 0;
    const max = Math.floor(this.ctx.sampleRate * MAX_PAD_S);
    if (k > max) {
      log.warn('latency pad exceeds the delay line; clamped', { pad: k, max, label: this.label });
      k = max;
    }
    this.k = k;
    this.padNode.delayTime.setValueAtTime(k / this.ctx.sampleRate, this.ctx.currentTime);
  }

  /** Which devices post meter messages: all, none, or the given uids (those a rack shows). */
  setDeviceMeters(target) {
    this.chain.setMeters(target);
  }

  /**
   * Meter the strip: `listener` gets {peak, rms, clipped, momentary} `rate` times a
   * second, taken after the fader and mute ('post') or before the fader ('pre');
   * `momentary` is computed only with `loudness`. null removes the meter.
   */
  async setMeter(listener, { point = 'post', rate = 30, loudness = false } = {}) {
    this.removeMeter();
    if (typeof listener !== 'function' || this.destroyed) return;
    const seq = this.meterSeq;
    const ctx = this.ctx;
    try {
      await loadProcessor(ctx, new URL('./meter.processor.js', import.meta.url).href);
      if (seq !== this.meterSeq || this.destroyed) return;
      const node = new AudioWorkletNode(ctx, 'fx-meter', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        channelCountMode: 'explicit',
        channelInterpretation: 'speakers',
        processorOptions: { rate: isPositive(rate) ? rate : 30, loudness: loudness === true },
      });
      const sink = ctx.createGain();
      sink.gain.value = 0;
      const source = point === 'pre' ? this.preFader : this.muteNode;
      source.connect(node);
      node.connect(sink).connect(this.output);
      let failed = false;
      node.port.onmessage = (e) => {
        const m = e.data;
        if (m?.type === 'log') {
          log.warn(String(m.message), { data: m.data, label: this.label });
          return;
        }
        if (m?.type !== 'level' || failed) return;
        try {
          listener({ peak: m.peak, rms: m.rms, clipped: m.clipped, momentary: m.momentary });
        } catch (err) {
          // Levels arrive many times a second: report once and stop calling the listener.
          failed = true;
          log.error('strip meter listener failed; no further levels', { err, label: this.label });
        }
      };
      this.meter = { node, sink, source };
    } catch (err) {
      log.error('strip meter could not be started', { err, label: this.label });
    }
  }

  removeMeter() {
    this.meterSeq++;
    const m = this.meter;
    if (!m) return;
    this.meter = null;
    m.node.port.onmessage = null;
    try {
      m.node.port.postMessage({ type: 'stop' });
      m.source.disconnect(m.node);
    } catch (err) {
      log.warn('strip meter was already disconnected', { err, label: this.label });
    }
    m.node.disconnect();
    m.sink.disconnect();
  }

  /** Pending device work done; latency is final. */
  ready() {
    return this.pending;
  }

  destroy() {
    if (this.destroyed) return;
    this.removeMeter();
    this.destroyed = true;
    this.chain.destroy();
    for (const n of [this.input, this.padNode, this.preFader, this.faderNode, this.muteNode, this.output]) n.disconnect();
    log.debug('strip destroyed', { label: this.label });
  }
}
