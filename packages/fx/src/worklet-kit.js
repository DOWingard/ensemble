// What every device processor shares (AudioWorklet scope). A processor is the
// device's DSP descriptor plus messaging: it creates the DSP with
// `device.createDsp(sampleRate, params)` and then only calls `dsp.process`, exactly
// as the offline runner does, so a chain sounds the same live and offline.
//
// Port protocol:
//   in:  { type: 'params', params }   full params object; sanitised, then smoothed by the DSP
//        { type: 'meters', enabled }  meter messages only while enabled
//   out: { type: 'meter', ... }       device-specific, at most 60 Hz
//        { type: 'log', level: 'warn' | 'error', message, data }   at most one per second
//
// An unconnected input is processed as a block of zeros, never as a reset: a filter's
// ring-out and a detector's release continue exactly as the offline runner computes
// them when it is fed silence.
//
// Nothing here touches `window` or `document`, and nothing logs except through the
// port: the host's logger lives in another realm.

export const LOG_INTERVAL_S = 1;
export const METER_HZ = 60;

const now = () => (typeof currentTime === 'number' ? currentTime : 0);
const frameNow = () => (typeof currentFrame === 'number' ? currentFrame : null);

/** Keys given in `raw` whose value the sanitiser had to replace (unknown keys are ignored). */
export function fixedKeys(raw, clean) {
  if (!raw || typeof raw !== 'object') return [];
  const out = [];
  for (const k of Object.keys(raw)) {
    if (Object.hasOwn(clean, k) && JSON.stringify(raw[k]) !== JSON.stringify(clean[k])) out.push(k);
  }
  return out;
}

/**
 * Base class of a device processor. Subclasses add their meters: either list
 * `meterFields`, which posts those fields of `dsp.core.takeMeters()` at 60 Hz, or
 * override `meter(iL, iR, oL, oR, n)`; `onParams(params)` and `onMeters(enabled)`
 * are optional hooks. Must be called inside the worklet scope, where
 * `AudioWorkletProcessor` and `sampleRate` exist.
 */
export function deviceProcessor(device, { meterFields = null } = {}) {
  const type = device.type;
  return class DeviceProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super();
      this.lastLog = -Infinity;
      this.suppressed = 0;
      this.badEvents = 0;
      this.metersOn = false;
      this.zeros = new Float32Array(128);
      this.spareR = null;
      this.meterEvery = Math.max(1, Math.round(sampleRate / METER_HZ));
      this.meterAcc = 0;
      this.meterMsg = { type: 'meter' };
      const raw = options?.processorOptions?.params;
      this.params = device.sanitizeParams(raw);
      this.dsp = device.createDsp(sampleRate, this.params);
      const fixed = fixedKeys(raw, this.params);
      if (fixed.length) this.log('warn', `${type}: invalid params replaced`, { keys: fixed });
      this.port.onmessage = (e) => this.onMessage(e.data);
    }

    onMessage(msg) {
      try {
        if (msg?.type === 'params') {
          const clean = device.sanitizeParams(msg.params);
          const fixed = fixedKeys(msg.params, clean);
          if (fixed.length) this.log('warn', `${type}: invalid params replaced`, { keys: fixed });
          this.dsp.setParams(clean);
          const prev = this.params;
          this.params = clean;
          this.onParams(clean, prev);
        } else if (msg?.type === 'meters') {
          this.metersOn = !!msg.enabled;
          this.meterAcc = 0;
          this.onMeters(this.metersOn);
        }
      } catch (err) {
        this.log('error', `${type}: message handling failed`, { type: msg?.type, error: String(err?.message || err), stack: err?.stack });
      }
    }

    onParams() {}

    onMeters() {
      this.dsp.core.resetMeters?.();
    }

    /** Post a log message to the host at most once per second; returns false when rate-limited. */
    log(level, message, data) {
      const t = now();
      if (t - this.lastLog < LOG_INTERVAL_S) {
        this.suppressed++;
        return false;
      }
      this.lastLog = t;
      this.port.postMessage({ type: 'log', level, message, data: { ...data, suppressed: this.suppressed } });
      this.suppressed = 0;
      return true;
    }

    /** Default meters: the listed fields of the DSP's own meter snapshot, at 60 Hz. */
    meter(iL, iR, oL, oR, n) {
      if (!meterFields) return;
      this.meterAcc += n;
      if (this.meterAcc < this.meterEvery) return;
      this.meterAcc -= this.meterEvery;
      const m = this.dsp.core.takeMeters();
      const msg = this.meterMsg;
      for (const k of meterFields) msg[k] = m[k];
      this.port.postMessage(msg);
    }

    process(inputs, outputs) {
      const out = outputs[0];
      if (!out || out.length === 0) return true;
      const oL = out[0];
      const n = oL.length;
      let oR = out[1];
      if (!oR) {
        // Never expected (the host asks for two output channels), but the DSP needs two distinct buffers.
        if (!this.spareR || this.spareR.length < n) this.spareR = new Float32Array(n);
        oR = this.spareR;
      }
      const inp = inputs[0];
      let iL;
      let iR;
      if (!inp || inp.length === 0) {
        if (this.zeros.length < n) this.zeros = new Float32Array(n);
        iL = iR = this.zeros;
      } else {
        iL = inp[0];
        iR = inp[1] ?? inp[0];
      }
      const bad = this.dsp.process(iL, iR, oL, oR, n);
      if (bad) {
        this.badEvents += bad;
        if (this.log('warn', `${type}: non-finite input or state; affected samples zeroed`, { events: this.badEvents, frame: frameNow() })) this.badEvents = 0;
      }
      if (this.metersOn) this.meter(iL, iR, oL, oR, n);
      return true;
    }
  };
}
