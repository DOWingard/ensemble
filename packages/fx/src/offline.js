// Offline chain runner over Float32 blocks, for Node (export mixes, measurements) and
// pages alike. It runs exactly what the worklet processors run: each device's
// `createDsp(sampleRate, params)` and then only `dsp.process`, so an offline render
// equals the live chain to float rounding.
//
// One aligned mix of N channels:
//   const strips = channels.map((c) => new OfflineStrip(c.devices, 48000, {gain: c.gain}));
//   const lmax = alignStrips(strips);              // sets the pads
//   const master = new OfflineStrip(masterDevices, 48000);
//   const skip = lmax + master.delay;              // drop this many frames at the start of the
//                                                  // master output, and feed `skip` zero frames
//                                                  // after the last input block
import { getDevice } from './devices.js';
import { flattenChain } from './model.js';
import { logger } from './log.js';

const log = logger('fx.offline');

function checkRate(sampleRate) {
  if (!(Number.isFinite(sampleRate) && sampleRate > 0)) throw new RangeError(`invalid sample rate ${sampleRate}`);
}

function copy(from, to, n) {
  if (from !== to) for (let i = 0; i < n; i++) to[i] = from[i];
}

export class ChainRunner {
  /** Build the DSP of every device that is on; unknown types are skipped and listed in `skipped`. */
  constructor(items, sampleRate) {
    checkRate(sampleRate);
    this.sampleRate = sampleRate;
    this.devices = [];
    this.skipped = [];
    this.dsps = [];
    this.warned = [];
    let exact = 0;
    const flat = flattenChain(Array.isArray(items) ? items : []).filter((d) => d && d.on);
    for (const d of flat) {
      const desc = getDevice(d.type);
      if (!desc) {
        log.warn('skipping unknown device type', { type: String(d.type), uid: d.uid });
        this.skipped.push({ uid: String(d.uid), type: String(d.type), reason: 'unknown device type' });
        continue;
      }
      const params = desc.sanitizeParams(d.params);
      let dsp;
      try {
        dsp = desc.createDsp(sampleRate, params);
      } catch (err) {
        log.error('effect could not be created', { err, type: d.type, uid: d.uid, sampleRate });
        throw err;
      }
      this.devices.push({ uid: d.uid, type: d.type, params });
      this.dsps.push(dsp);
      this.warned.push(false);
      exact += desc.latency(params, sampleRate);
    }
    this.latencyExact = exact;
    this.latency = Math.round(exact);
    this.zeros = null;
    log.debug('chain runner created', { devices: this.dsps.length, latency: this.latency, sampleRate });
  }

  /**
   * Process n frames from in to out. `outL` may be `inL`, `outR` may be `inR`, `inR`
   * may be `inL` or null (mono source); `outL` must differ from `outR`. Returns the
   * number of non-finite events (0 normally); the first of each device is logged.
   */
  process(inL, inR, outL, outR, n) {
    const r = inR ?? inL;
    const dsps = this.dsps;
    if (dsps.length === 0) {
      // R first: inR may be inL, which may be outL.
      copy(r, outR, n);
      copy(inL, outL, n);
      return 0;
    }
    let bad = 0;
    for (let k = 0; k < dsps.length; k++) {
      const e = k === 0 ? dsps[0].process(inL, r, outL, outR, n) : dsps[k].process(outL, outR, outL, outR, n);
      if (e) {
        bad += e;
        if (!this.warned[k]) {
          this.warned[k] = true;
          const d = this.devices[k];
          log.warn('non-finite samples in offline chain', { type: d.type, uid: d.uid, events: e });
        }
      }
    }
    return bad;
  }

  /** Run n zero frames (default: the latency) through the chain into out: the tail. Returns n. */
  flush(outL, outR, n = this.latency) {
    if (!this.zeros || this.zeros.length < n) this.zeros = new Float32Array(n);
    this.process(this.zeros, this.zeros, outL, outR, n);
    return n;
  }

  /** Clear every device's signal state. */
  reset() {
    for (const dsp of this.dsps) dsp.reset();
  }
}

/** The runner for `items` at `sampleRate`. */
export function createChainRunner(items, sampleRate) {
  return new ChainRunner(items, sampleRate);
}

/**
 * One channel offline: chain -> integer delay of `pad` frames -> optional pre-fader
 * tap -> gain (0 when muted). `gain` and `muted` apply from the next call.
 */
export class OfflineStrip {
  constructor(items, sampleRate, { gain = 1, muted = false, pad = 0 } = {}) {
    this.runner = createChainRunner(items, sampleRate);
    this.gain = gain;
    this.muted = muted;
    this.onLatency = null; // the chain is fixed, so the latency never changes; present for StripGroup
    this.ringL = new Float32Array(0);
    this.ringR = new Float32Array(0);
    this.pos = 0;
    this.k = 0;
    this.zeros = null;
    this.setPad(pad);
  }

  /** Whole samples of the chain. */
  get latency() {
    return this.runner.latency;
  }

  get pad() {
    return this.k;
  }

  /** latency + pad */
  get delay() {
    return this.runner.latency + this.k;
  }

  /** Delay the chain output by `samples` whole frames (alignment); clears the delay line when it changes. */
  setPad(samples) {
    let k = samples;
    if (!Number.isFinite(k) || k < 0) {
      log.warn('invalid pad; using 0', { pad: String(samples) });
      k = 0;
    }
    k = Math.round(k);
    if (k === this.k) return;
    this.k = k;
    if (this.ringL.length < k) {
      this.ringL = new Float32Array(k);
      this.ringR = new Float32Array(k);
    } else {
      this.ringL.fill(0);
      this.ringR.fill(0);
    }
    this.pos = 0;
  }

  /**
   * Process n frames from in to out (aliasing as for ChainRunner.process). `pre`
   * receives the padded signal before gain and mute. Returns non-finite events.
   */
  process(inL, inR, outL, outR, n, pre) {
    const bad = this.runner.process(inL, inR, outL, outR, n);
    const k = this.k;
    if (k > 0) {
      const rl = this.ringL;
      const rr = this.ringR;
      let p = this.pos;
      for (let i = 0; i < n; i++) {
        const l = rl[p];
        const r = rr[p];
        rl[p] = outL[i];
        rr[p] = outR[i];
        outL[i] = l;
        outR[i] = r;
        if (++p === k) p = 0;
      }
      this.pos = p;
    }
    if (pre) {
      copy(outL, pre.l, n);
      copy(outR, pre.r, n);
    }
    const g = this.muted ? 0 : this.gain;
    if (g === 0) {
      outL.fill(0, 0, n);
      outR.fill(0, 0, n);
    } else if (g !== 1) {
      for (let i = 0; i < n; i++) {
        outL[i] *= g;
        outR[i] *= g;
      }
    }
    return bad;
  }

  /** Run n zero frames (default: the whole delay) through the strip: the tail. Returns n. */
  flush(outL, outR, n = this.delay, pre) {
    if (!this.zeros || this.zeros.length < n) this.zeros = new Float32Array(n);
    this.process(this.zeros, this.zeros, outL, outR, n, pre);
    return n;
  }

  /** Clear the chain's and the delay line's state. */
  reset() {
    this.runner.reset();
    this.ringL.fill(0);
    this.ringR.fill(0);
    this.pos = 0;
  }
}
