// Live effects chain: an ordered list of device nodes between `input` and `output`.
// The same class builds the chain in a live AudioContext and in an
// OfflineAudioContext used for export, so what you hear is what you export.
// Each device sits in a slot with parallel dry/wet gains; toggling a device
// crossfades between them so bypass never clicks and never re-wires the graph.
//
// What the host asked for last always wins: parameters and power set while a
// device's node is still being created (its worklet module loading) are applied to
// the node once it exists.
import { logger } from './log.js';
import { createFxNode } from './host.js';
import { getDevice } from './devices.js';
import { isGroup, flattenChain, normalizeChain, newUid } from './model.js';

// The model helpers lived here before the model had its own module; pages still import them from this one.
export { isGroup, flattenChain, normalizeChain, newUid };

const log = logger('fx.chain');
const BYPASS_RAMP = 0.01;
const START_FAILED = 'This effect could not be started; the sound passes through unchanged.';

// UI modules by type, loaded on first use. Kept beside the DSP registry (devices.js)
// rather than derived from it, so the registry never pulls page code into Node.
export const DEVICE_TYPES = {
  eq8: () => import('./eq8/index.js'),
  gate: () => import('./gate/index.js'),
  glue: () => import('./glue/index.js'),
  saturator: () => import('./saturator/index.js'),
  limiter: () => import('./limiter/index.js'),
};

// Processor modules by type, independent of the UI modules: a device whose controls
// fail to load still runs its processor, so the page sounds like the offline render.
const PROCESSOR_URLS = {
  eq8: () => new URL('./eq8/processor.js', import.meta.url).href,
  gate: () => new URL('./gate/processor.js', import.meta.url).href,
  glue: () => new URL('./glue/processor.js', import.meta.url).href,
  saturator: () => new URL('./saturator/processor.js', import.meta.url).href,
  limiter: () => new URL('./limiter/processor.js', import.meta.url).href,
};
const warnedBare = new Set();

/** What a node needs when only the registry knows the device: its processor and latency. */
function processorOnly(type) {
  const desc = getDevice(type);
  if (!desc || !Object.hasOwn(PROCESSOR_URLS, type)) return null;
  if (!warnedBare.has(type)) {
    warnedBare.add(type);
    log.warn('effect controls missing; running its processor alone', { type });
  }
  return { id: type, name: desc.name, width: 0, processorUrl: PROCESSOR_URLS[type](), processorName: `fx-${type}`, latency: desc.latency, defaultParams: desc.defaultParams };
}

const modules = new Map(); // type -> Promise<module | null>
export function loadModule(type) {
  if (!modules.has(type)) {
    const loader = typeof type === 'string' && Object.hasOwn(DEVICE_TYPES, type) ? DEVICE_TYPES[type] : null;
    modules.set(
      type,
      loader
        ? loader()
            .then((m) => m.default)
            .catch((err) => {
              log.error('failed to load effect module', { err, type });
              return null;
            })
        : Promise.resolve(null),
    );
  }
  return modules.get(type);
}

export class Chain {
  /**
   * @param {BaseAudioContext} ctx
   * @param {{meters?: boolean, live?: boolean, onMeter?: (uid: string, msg: object) => void,
   *   onDeviceError?: (uid: string, message: string | null) => void}} [opts]
   */
  constructor(ctx, { meters = false, onMeter, onDeviceError, live = true } = {}) {
    this.ctx = ctx;
    this.live = live;
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.slots = new Map(); // uid -> { mod, node, inGain, dry, wet, out, meters }
    this.order = [];
    this.wanted = new Map(); // uid -> { params, on }: the latest the host asked for
    this.requested = new Set(); // uids of the most recent sync()
    this.failed = new Set(); // uids whose node could not be created
    this.meterTarget = meters; // true | false | Set<uid>
    this.onMeter = onMeter;
    this.onDeviceError = onDeviceError;
    this.destroyed = false;
    this.input.connect(this.output);
  }

  /** Create nodes for any new devices, drop removed ones, and re-wire in order. */
  sync(devices) {
    if (this.destroyed) return Promise.resolve();
    for (const d of devices) this.wanted.set(d.uid, { params: d.params, on: d.on });
    this.requested = new Set(devices.map((d) => d.uid));
    // Serialized so overlapping calls never create two nodes for one device.
    const snapshot = devices.map((d) => ({ uid: d.uid, type: d.type }));
    this.pending = (this.pending || Promise.resolve()).then(() => this.syncNow(snapshot));
    return this.pending;
  }

  async syncNow(devices) {
    if (this.destroyed) return;
    const t0 = performance.now();
    for (const d of devices) {
      if (this.slots.has(d.uid)) continue;
      const mod = (await loadModule(d.type)) ?? processorOnly(d.type);
      if (this.destroyed) return;
      if (!mod) {
        this.reportFailure(d.uid);
        continue;
      }
      const params = this.wanted.get(d.uid)?.params;
      let node;
      try {
        node = await createFxNode(this.ctx, mod, params);
      } catch (err) {
        log.error('failed to create effect node', { err, type: d.type, live: this.live });
        this.reportFailure(d.uid);
        continue;
      }
      if (this.destroyed) {
        node.disconnect();
        return;
      }
      const want = this.wanted.get(d.uid) ?? { params, on: true };
      const slot = { mod, node, inGain: this.ctx.createGain(), dry: this.ctx.createGain(), wet: this.ctx.createGain(), out: this.ctx.createGain(), meters: false };
      slot.inGain.connect(node).connect(slot.wet).connect(slot.out);
      slot.inGain.connect(slot.dry).connect(slot.out);
      slot.wet.gain.value = want.on ? 1 : 0;
      slot.dry.gain.value = want.on ? 0 : 1;
      node.port.onmessage = (e) => this.onPort(d, e.data);
      // An edit that arrived while the node was being created.
      if (want.params !== params) node.port.postMessage({ type: 'params', params: want.params });
      this.slots.set(d.uid, slot);
      this.applyMeters(d.uid, slot);
      if (this.failed.delete(d.uid)) this.notifyError(d.uid, null);
    }
    const keep = new Set(devices.map((d) => d.uid));
    for (const [uid, slot] of this.slots) {
      if (keep.has(uid)) continue;
      this.dropSlot(slot);
      this.slots.delete(uid);
    }
    for (const uid of this.failed) if (!keep.has(uid)) this.failed.delete(uid);
    for (const uid of this.wanted.keys()) if (!keep.has(uid) && !this.requested.has(uid)) this.wanted.delete(uid);
    this.rewire(devices.map((d) => d.uid).filter((u) => this.slots.has(u)));
    // Moving a device into or out of a switched-off group changes its effective state.
    for (const d of devices) if (this.slots.has(d.uid)) this.setOn(d.uid, this.wanted.get(d.uid)?.on ?? true);
    log.debug('chain synced', { devices: this.order.length, live: this.live, ms: Math.round(performance.now() - t0) });
  }

  reportFailure(uid) {
    if (this.failed.has(uid)) return;
    this.failed.add(uid);
    this.notifyError(uid, START_FAILED);
  }

  notifyError(uid, message) {
    try {
      this.onDeviceError?.(uid, message);
    } catch (err) {
      log.error('device error handler failed', { err, uid });
    }
  }

  dropSlot(slot) {
    slot.node.port.onmessage = null;
    slot.out.disconnect();
    slot.inGain.disconnect();
    slot.node.disconnect();
    slot.dry.disconnect();
    slot.wet.disconnect();
  }

  rewire(order) {
    this.input.disconnect();
    for (const uid of this.order) this.slots.get(uid)?.out.disconnect();
    let prev = this.input;
    for (const uid of order) {
      const s = this.slots.get(uid);
      prev.connect(s.inGain);
      prev = s.out;
    }
    prev.connect(this.output);
    this.order = order;
  }

  onPort(device, msg) {
    if (!msg) return;
    if (msg.type === 'meter') this.onMeter?.(device.uid, msg);
    else if (msg.type === 'log') logger(`fx.device.${device.type}`)[msg.level === 'error' ? 'error' : 'warn'](String(msg.message), { data: msg.data });
  }

  setParams(uid, params) {
    if (this.destroyed) return;
    this.wanted.set(uid, { on: true, ...this.wanted.get(uid), params });
    this.slots.get(uid)?.node.port.postMessage({ type: 'params', params });
  }

  setOn(uid, on) {
    if (this.destroyed) return;
    const w = this.wanted.get(uid);
    this.wanted.set(uid, { ...w, on });
    const s = this.slots.get(uid);
    if (!s) return;
    const t = this.ctx.currentTime;
    for (const [g, v] of [
      [s.wet.gain, on ? 1 : 0],
      [s.dry.gain, on ? 0 : 1],
    ]) {
      g.cancelScheduledValues(t);
      g.setValueAtTime(g.value, t);
      g.linearRampToValueAtTime(v, t + BYPASS_RAMP);
    }
  }

  /** Which devices post meter messages: all (`true`), none (`false`), or the given uids. */
  setMeters(target) {
    if (this.destroyed) return;
    this.meterTarget = typeof target === 'boolean' ? target : new Set(target ?? []);
    for (const [uid, slot] of this.slots) this.applyMeters(uid, slot);
  }

  applyMeters(uid, slot) {
    const t = this.meterTarget;
    const on = t === true || (t instanceof Set && t.has(uid));
    if (on === slot.meters) return;
    slot.meters = on;
    slot.node.port.postMessage({ type: 'meters', enabled: on });
  }

  /** Total latency in samples of the active devices (for export alignment). */
  latency(devices) {
    let total = 0;
    for (const d of devices) {
      if (!d.on || !this.slots.has(d.uid)) continue;
      const lat = this.slots.get(d.uid).mod.latency;
      let v = lat || 0;
      if (typeof lat === 'function') {
        try {
          v = lat(d.params || {}, this.ctx.sampleRate);
        } catch (err) {
          log.error('device latency function failed; assuming 0', { err, type: d.type });
          v = 0;
        }
      }
      if (!Number.isFinite(v) || v < 0) {
        log.warn('device reported invalid latency; assuming 0', { type: d.type, latency: String(v) });
        v = 0;
      }
      total += v;
    }
    return total;
  }

  /** Disconnect everything; pending and later calls do nothing. */
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const slot of this.slots.values()) this.dropSlot(slot);
    const devices = this.slots.size;
    this.slots.clear();
    this.order = [];
    this.wanted.clear();
    this.failed.clear();
    this.input.disconnect();
    this.output.disconnect();
    log.debug('chain destroyed', { devices, live: this.live });
  }
}
