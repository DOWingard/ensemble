// Audio engine: decodes samples, computes waveform peaks, plays the arrangement and renders it
// offline for export. One signal path serves both, built by the same function in the live
// AudioContext and in the export's OfflineAudioContext, so what is heard is what is exported:
//
//   clips of channel i (3 ms fades) -> strip_i: effects -> latency pad -> fader -> mute -+
//                                                                                       +-> bus -> master strip: effects -> output
//   clips of channel j              -> strip_j: ...                                    -+
//
// Every channel is one strip of the effects package. The strips of the channels form a group that
// pads each one up to the slowest chain, so channels stay sample-aligned whatever effects they
// carry. Mute and fader act inside the graph: changing them never reschedules a clip.
import { logger } from './log.js';
import { clipEnd, filesOf } from './model.js';
import { trimOf } from './mix.js';
import { SEGMENT_FADE } from './automix.js';
import { Strip } from '../fx/strip.js';
import { StripGroup } from '../fx/align.js';
import { activeDevices, chainLatency } from '../fx/model.js';

const log = logger('engine');
export const SAMPLE_RATE = 48000;
export const PEAK_BLOCK = 128; // frames per precomputed min/max bucket
/** Channel level reports per second. */
const METER_RATE = 30;
/** Frames rendered beyond what an export needs, so a rounding difference never cuts its end. */
const RENDER_GUARD = 128;
const SILENT = Object.freeze([0, 0]);

/** URL of a sample: its path below the project's samples folder, each name encoded on its own. */
export const sampleUrl = (file) => `/samples/${file.split('/').map(encodeURIComponent).join('/')}`;

/**
 * The strips of one audio context: one per channel into a bus, and the master strip after it.
 * `sync` brings them in line with a channel list; nothing else creates or removes a strip.
 */
class Graph {
  /**
   * @param {BaseAudioContext} ctx
   * @param {{ live: boolean,
   *   onDeviceMeter?: (target: string, uid: string, msg: object) => void,
   *   onDeviceError?: (target: string, uid: string, message: string | null) => void,
   *   onStrip?: (id: string, strip: Strip) => void, onStripGone?: (id: string) => void }} o
   */
  constructor(ctx, { live, onDeviceMeter, onDeviceError, onStrip, onStripGone }) {
    this.ctx = ctx;
    this.live = live;
    this.hooks = { onDeviceMeter, onDeviceError, onStrip, onStripGone };
    this.bus = ctx.createGain();
    this.group = new StripGroup();
    /** @type {Map<string, Strip>} */
    this.strips = new Map();
    this.master = this.makeStrip('master', { name: 'Master', gain: 1, muted: false });
    this.bus.connect(this.master.input);
    this.master.output.connect(ctx.destination);
  }

  makeStrip(target, { name, gain, muted }) {
    return new Strip(this.ctx, {
      gain,
      muted,
      live: this.live,
      label: name,
      onDeviceMeter: (uid, msg) => this.hooks.onDeviceMeter?.(target, uid, msg),
      onDeviceError: (uid, message) => this.hooks.onDeviceError?.(target, uid, message),
    });
  }

  /**
   * Bring the strips in line with `channels` ([{id, name, gain, muted, devices}]) and the master
   * chain: new channels get a strip, gone ones lose theirs, the rest take their gain, mute and
   * chain. Only what changed is touched.
   */
  sync(channels, masterItems) {
    const keep = new Set(channels.map((c) => c.id));
    for (const [id, strip] of this.strips) {
      if (keep.has(id)) continue;
      this.group.remove(strip);
      strip.destroy();
      this.strips.delete(id);
      this.hooks.onStripGone?.(id);
    }
    for (const c of channels) {
      let strip = this.strips.get(c.id);
      if (!strip) {
        strip = this.makeStrip(c.id, c);
        strip.output.connect(this.bus);
        this.group.add(strip);
        this.strips.set(c.id, strip);
        this.hooks.onStrip?.(c.id, strip);
      } else {
        if (strip.gain !== c.gain) strip.setGain(c.gain);
        if (strip.muted !== c.muted) strip.setMuted(c.muted);
      }
      strip.setDevices(c.devices);
    }
    this.master.setDevices(masterItems);
  }

  /** Every chain is built and every latency final. */
  ready() {
    return Promise.all([...this.strips.values(), this.master].map((s) => s.ready()));
  }

  destroy() {
    for (const strip of this.strips.values()) {
      this.group.remove(strip);
      strip.destroy();
    }
    this.strips.clear();
    this.master.destroy();
    this.bus.disconnect();
  }
}

/**
 * Build the signal path in `ctx` for `channels` and the master chain. Used for the live context
 * (kept, and synced as channels change) and for each offline render (built once).
 * @param {BaseAudioContext} ctx
 * @param {{ channels: {id: string, name: string, gain: number, muted: boolean, devices: object[]}[], master: object[], live: boolean,
 *   onDeviceMeter?: Function, onDeviceError?: Function, onStrip?: Function, onStripGone?: Function }} o
 */
export function buildGraph(ctx, { channels, master, ...hooks }) {
  const graph = new Graph(ctx, hooks);
  graph.sync(channels, master);
  return graph;
}

export class Engine {
  /**
   * @param {{
   *   tracks: () => {id: string, name: string, muted: boolean, gain: number, fx: {devices: object[]}}[],
   *   master: () => object[],
   *   recordingTrack?: () => string | null,
   *   onDeviceMeter?: (target: string, uid: string, msg: object) => void,
   *   onDeviceError?: (target: string, uid: string, message: string | null) => void,
   * }} o `target` is 'master' or a channel id.
   */
  constructor({ tracks, master, recordingTrack = () => null, onDeviceMeter, onDeviceError }) {
    this.tracks = tracks;
    this.master = master;
    this.recordingTrack = recordingTrack;
    this.onDeviceMeter = onDeviceMeter;
    this.onDeviceError = onDeviceError;
    this.ctx = null;
    this.graph = null;
    this.sources = new Map(); // file -> { promise, buffer, peaks, error }
    this.playing = null; // { from, t0, nodes }
    this.levels = new Map(); // channel id -> [left, right] post-fader peak of the last report
    this.meters = { target: null, uids: [] }; // which chain's devices report to the rack
  }

  /** The channels as the graph needs them; the channel a take records into is silent meanwhile. */
  channels() {
    const rec = this.recordingTrack();
    return this.tracks().map((t) => ({ id: t.id, name: t.name, gain: t.gain, muted: t.muted || t.id === rec, devices: t.fx.devices }));
  }

  ensureCtx() {
    if (!this.ctx) {
      this.ctx = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
      log.info('audio context created', { sampleRate: this.ctx.sampleRate, baseLatency: this.ctx.baseLatency });
    }
    if (!this.graph) {
      const t0 = performance.now();
      const channels = this.channels();
      try {
        this.graph = buildGraph(this.ctx, {
          channels,
          master: this.master(),
          live: true,
          onDeviceMeter: (target, uid, msg) => this.onDeviceMeter?.(target, uid, msg),
          onDeviceError: (target, uid, message) => this.onDeviceError?.(target, uid, message),
          onStrip: (id, strip) => this.attachMeter(id, strip),
          onStripGone: (id) => this.levels.delete(id),
        });
      } catch (err) {
        log.error('the audio graph could not be built', { err, tracks: channels.length });
        throw err;
      }
      log.info('audio graph built', { tracks: channels.length, devices: channels.reduce((n, c) => n + activeDevices(c.devices).length, 0) + activeDevices(this.master()).length, ms: Math.round(performance.now() - t0) });
    }
    if (this.ctx.state === 'suspended' && navigator.userActivation?.hasBeenActive !== false) {
      this.ctx.resume().catch((err) => log.warn('audio context resume failed', { err }));
    }
    return this.ctx;
  }

  /** Channel level for the header meter: post-fader, post-mute peaks, reported by the strip. */
  attachMeter(id, strip) {
    const level = [0, 0];
    this.levels.set(id, level);
    strip.setMeter(
      (lv) => {
        level[0] = lv.peak[0];
        level[1] = lv.peak[1];
      },
      { point: 'post', rate: METER_RATE },
    );
  }

  /**
   * Bring the live graph in line with the channel list and the chains: strips for new channels,
   * none for deleted ones, every gain, mute and chain as stored. Cheap when nothing changed.
   */
  syncGraph() {
    if (!this.graph) return;
    try {
      this.graph.sync(this.channels(), this.master());
      this.applyDeviceMeters();
    } catch (err) {
      log.error('syncing the audio graph failed', { err });
    }
  }

  stripOf(target) {
    if (!this.graph) return null;
    return target === 'master' ? this.graph.master : (this.graph.strips.get(target) ?? null);
  }

  /** One chain changed (an edit in the rack): apply it to its strip. Never rejects. */
  setDevices(target, items) {
    return this.stripOf(target)?.setDevices(items) ?? Promise.resolve();
  }

  /** Move a channel's fader (linear gain, 0 = silence), smoothed. */
  setGain(id, gain) {
    this.graph?.strips.get(id)?.setGain(gain);
  }

  /** Apply every channel's mute (its own, or being recorded into). Nothing is rescheduled. */
  refreshMutes() {
    if (!this.graph) return;
    for (const c of this.channels()) {
      const strip = this.graph.strips.get(c.id);
      if (strip && strip.muted !== c.muted) strip.setMuted(c.muted);
    }
  }

  /** Which devices send meter data: those with these uids in the chain of `target`; none elsewhere. */
  setDeviceMeters(target, uids = []) {
    this.meters = { target, uids: [...uids] };
    this.applyDeviceMeters();
  }

  applyDeviceMeters() {
    if (!this.graph) return;
    const { target, uids } = this.meters;
    this.graph.master.setDeviceMeters(target === 'master' ? uids : false);
    for (const [id, strip] of this.graph.strips) strip.setDeviceMeters(id === target ? uids : false);
  }

  /** [left, right] linear peak of a channel after its fader, from the last report; zeros when unknown. */
  level(id) {
    return this.levels.get(id) ?? SILENT;
  }

  entry(file) {
    return this.sources.get(file);
  }

  /** Decode a sample once; later calls share the same promise. */
  load(file) {
    const existing = this.sources.get(file);
    if (existing) return existing.promise;
    const entry = { promise: null, buffer: null, peaks: null, error: null };
    entry.promise = (async () => {
      const t0 = performance.now();
      try {
        const res = await fetch(sampleUrl(file));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.arrayBuffer();
        // decodeAudioData works on a suspended context, so no user gesture is needed here.
        const ctx = this.ctx || new OfflineAudioContext(1, 1, SAMPLE_RATE);
        entry.buffer = await ctx.decodeAudioData(data);
        entry.peaks = computePeaks(entry.buffer);
        log.debug('decoded sample', { file, seconds: entry.buffer.duration, ms: Math.round(performance.now() - t0) });
        return entry;
      } catch (err) {
        entry.error = err;
        log.error('failed to load sample', { err, file });
        throw err;
      }
    })();
    this.sources.set(file, entry);
    return entry.promise;
  }

  forget(file) {
    this.sources.delete(file);
  }

  /** A sample or a folder moved: its decoded audio is now known under the new path. */
  rename(from, to, kind) {
    if (kind === 'dir') {
      const prefix = `${from}/`;
      for (const key of [...this.sources.keys()]) {
        if (!key.startsWith(prefix)) continue;
        this.sources.set(`${to}/${key.slice(prefix.length)}`, this.sources.get(key));
        this.sources.delete(key);
      }
      return;
    }
    const entry = this.sources.get(from);
    if (!entry) return;
    this.sources.set(to, entry);
    this.sources.delete(from);
  }

  /**
   * The decoded audio of a loaded sample as plain arrays (at most two channels), for measuring
   * without a context; null when it is not loaded.
   * @returns {{ channels: Float32Array[], length: number, sampleRate: number } | null}
   */
  sampleData(file) {
    const buffer = this.sources.get(file)?.buffer;
    if (!buffer) return null;
    const channels = Array.from({ length: Math.min(2, buffer.numberOfChannels) }, (_, i) => buffer.getChannelData(i));
    return { channels, length: buffer.length, sampleRate: buffer.sampleRate };
  }

  get isPlaying() {
    return Boolean(this.playing);
  }

  /** Current transport position in timeline seconds (only meaningful while playing). */
  position() {
    if (!this.playing) return null;
    return this.playing.from + Math.max(0, this.ctx.currentTime - this.playing.t0);
  }

  /** Start playback at timeline time `from`. Every clip is scheduled; muted channels are silent in the graph. */
  play(from, clips) {
    this.stop();
    const ctx = this.ensureCtx();
    const t0 = ctx.currentTime + 0.03;
    const nodes = scheduleClips(ctx, this.graph, this.sources, clips, from, Infinity, t0);
    this.playing = { from, t0, nodes };
    log.debug('playback started', { from, scheduled: nodes.length });
  }

  stop() {
    if (!this.playing) return null;
    const pos = this.position();
    for (const n of this.playing.nodes) {
      try {
        n.stop();
      } catch {
        /* node had not started yet or already ended */
      }
    }
    this.playing = null;
    return pos;
  }

  /**
   * Mix [a, b) of the arrangement to an AudioBuffer: every unmuted channel through its chain and
   * fader, then the master chain, with the chains' delay removed so the result starts at `a`.
   */
  async render(clips, a, b) {
    const t0 = performance.now();
    const inRange = clips.filter((c) => clipEnd(c) > a && c.start < b);
    // Only channels that will be heard get a strip: an export of one channel builds one chain.
    const audible = this.tracks().filter((t) => !t.muted && inRange.some((c) => c.trackId === t.id));
    const ids = new Set(audible.map((t) => t.id));
    const heard = inRange.filter((c) => ids.has(c.trackId));
    const used = filesOf(heard);
    try {
      await Promise.all([...used].map((f) => this.load(f)));
      const masterItems = this.master();
      const length = Math.max(1, Math.ceil((b - a) * SAMPLE_RATE));
      // The chains are stereo, so the mix is stereo whenever any effect runs; else as wide as the widest sample.
      const processed = activeDevices(masterItems).length > 0 || audible.some((t) => activeDevices(t.fx.devices).length > 0);
      const widest = Math.max(1, ...[...used].map((f) => Math.min(2, this.sources.get(f).buffer.numberOfChannels)));
      const outChannels = processed ? 2 : widest;
      // The chains delay the mix by a known number of frames; the context is that much longer.
      const slowest = Math.max(0, ...audible.map((t) => Math.round(chainLatency(t.fx.devices, SAMPLE_RATE))));
      const expected = trimOf(slowest, Math.round(chainLatency(masterItems, SAMPLE_RATE)));
      const ctx = new OfflineAudioContext(outChannels, length + expected + RENDER_GUARD, SAMPLE_RATE);
      const graph = buildGraph(ctx, {
        channels: audible.map((t) => ({ id: t.id, name: t.name, gain: t.gain, muted: false, devices: t.fx.devices })),
        master: masterItems,
        live: false,
      });
      await graph.ready();
      graph.group.align();
      let trim = trimOf(graph.group.latency, graph.master.latency);
      if (trim !== expected) {
        // An effect that could not start adds no delay; one that adds more than it declared would cut the end.
        log.warn('the chains delay the mix by another amount than their settings say', { expected, actual: trim });
        trim = Math.min(trim, expected + RENDER_GUARD);
      }
      scheduleClips(ctx, graph, this.sources, heard, a, b, 0);
      const rendered = await ctx.startRendering();
      const out = new AudioBuffer({ numberOfChannels: outChannels, length, sampleRate: SAMPLE_RATE });
      for (let c = 0; c < outChannels; c++) out.copyToChannel(rendered.getChannelData(c).subarray(trim, trim + length), c);
      graph.destroy();
      log.info('offline render complete', { seconds: b - a, channels: outChannels, tracks: audible.length, latency: trim, ms: Math.round(performance.now() - t0) });
      return out;
    } catch (err) {
      log.error('offline render failed', { err, seconds: b - a, tracks: audible.length, clips: heard.length });
      throw err;
    }
  }
}

/**
 * Schedule every segment intersecting [from, until) into its channel's strip, to start at context
 * time t0. Clips of a channel that has no strip (not part of this render) are left out.
 */
function scheduleClips(ctx, graph, sources, clips, from, until, t0) {
  const nodes = [];
  const missing = new Set();
  for (const c of clips) {
    if (clipEnd(c) <= from || c.start >= until) continue;
    const dest = graph.strips.get(c.trackId)?.input;
    if (!dest) continue;
    let segStart = c.start;
    for (const g of c.segs) {
      const segEnd = segStart + g.dur;
      const a = Math.max(from, segStart);
      const b = Math.min(until, segEnd);
      const entry = sources.get(g.file);
      if (b > a && entry?.buffer) {
        const src = ctx.createBufferSource();
        src.buffer = entry.buffer;
        const gain = ctx.createGain();
        const when = t0 + (a - from);
        const len = b - a;
        // The de-click ramp at each end; Automix measures with the same one.
        const fade = Math.min(SEGMENT_FADE, len / 2);
        gain.gain.setValueAtTime(0, when);
        gain.gain.linearRampToValueAtTime(1, when + fade);
        gain.gain.setValueAtTime(1, when + len - fade);
        gain.gain.linearRampToValueAtTime(0, when + len);
        src.connect(gain).connect(dest);
        src.start(when, g.offset + (a - segStart), len);
        nodes.push(src);
      } else if (b > a) missing.add(g.file);
      segStart = segEnd;
    }
  }
  if (missing.size) log.warn('segments skipped: their samples are not loaded', { files: [...missing].slice(0, 20), count: missing.size });
  return nodes;
}

/** Min/max per PEAK_BLOCK frames across all channels. */
function computePeaks(buffer) {
  const n = Math.ceil(buffer.length / PEAK_BLOCK);
  const min = new Float32Array(n);
  const max = new Float32Array(n);
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const d = buffer.getChannelData(ch);
    for (let i = 0; i < n; i++) {
      let lo = min[i];
      let hi = max[i];
      const end = Math.min(d.length, (i + 1) * PEAK_BLOCK);
      for (let j = i * PEAK_BLOCK; j < end; j++) {
        const v = d[j];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      min[i] = lo;
      max[i] = hi;
    }
  }
  return { min, max };
}

/** Min/max of a source over [t0, t1) seconds, from peaks or raw samples at high zoom. */
export function rangePeak(entry, t0, t1) {
  const buf = entry.buffer;
  const f0 = Math.max(0, Math.floor(t0 * buf.sampleRate));
  const f1 = Math.min(buf.length, Math.ceil(t1 * buf.sampleRate));
  if (f1 <= f0) return null;
  let lo = 0;
  let hi = 0;
  if (f1 - f0 >= PEAK_BLOCK) {
    const { min, max } = entry.peaks;
    for (let i = Math.floor(f0 / PEAK_BLOCK), e = Math.ceil(f1 / PEAK_BLOCK); i < e; i++) {
      if (min[i] < lo) lo = min[i];
      if (max[i] > hi) hi = max[i];
    }
  } else {
    for (let ch = 0; ch < buf.numberOfChannels; ch++) {
      const d = buf.getChannelData(ch);
      for (let j = f0; j < f1; j++) {
        if (d[j] < lo) lo = d[j];
        if (d[j] > hi) hi = d[j];
      }
    }
  }
  return [lo, hi];
}
