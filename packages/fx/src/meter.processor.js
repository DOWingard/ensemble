// AudioWorklet processor `fx-meter`: the level meter of a channel strip. Per window of
// 1/rate seconds it posts {type: 'level', peak: [l, r], rms: [l, r], clipped, momentary}:
// linear peak and RMS per channel, the number of samples at or above full scale, and,
// with `loudness`, the K-weighted 400 ms loudness in LUFS (null for silence). Its output
// is silent; the strip pulls it through a zero gain so it runs whenever the strip does.
// An unconnected input counts as silence. {type: 'stop'} ends the processor.
import { LoudnessMeter } from './loudness.js';

const LOG_INTERVAL_S = 1;

class MeterProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options?.processorOptions ?? {};
    const rate = Number.isFinite(o.rate) && o.rate > 0 ? Math.min(60, Math.max(1, o.rate)) : 30;
    this.window = Math.max(1, Math.round(sampleRate / rate));
    this.loudness = o.loudness === true ? new LoudnessMeter(sampleRate, 2, { integrated: false }) : null;
    this.zeros = new Float32Array(128);
    this.stopped = false;
    this.lastLog = -Infinity;
    this.badSince = 0;
    this.msg = { type: 'level', peak: [0, 0], rms: [0, 0], clipped: 0, momentary: null };
    this.clear();
    this.port.onmessage = (e) => {
      if (e.data?.type === 'stop') this.stopped = true;
    };
  }

  clear() {
    this.pkL = 0;
    this.pkR = 0;
    this.sqL = 0;
    this.sqR = 0;
    this.clips = 0;
    this.count = 0;
  }

  process(inputs, outputs) {
    if (this.stopped) return false;
    for (const ch of outputs[0] ?? []) ch.fill(0);
    const input = inputs[0] ?? [];
    const n = input[0]?.length || outputs[0]?.[0]?.length || 128;
    if (this.zeros.length < n) this.zeros = new Float32Array(n);
    const l = input[0] ?? this.zeros;
    const r = input[1] ?? l;
    let bad = 0;
    let i = 0;
    while (i < n) {
      const start = i;
      const take = Math.min(n - i, this.window - this.count);
      const end = i + take;
      for (; i < end; i++) {
        let a = l[i];
        let b = r[i];
        if (!Number.isFinite(a)) {
          a = 0;
          bad++;
        }
        if (!Number.isFinite(b)) {
          b = 0;
          bad++;
        }
        const aa = a < 0 ? -a : a;
        const bb = b < 0 ? -b : b;
        if (aa > this.pkL) this.pkL = aa;
        if (bb > this.pkR) this.pkR = bb;
        if (aa >= 1) this.clips++;
        if (bb >= 1) this.clips++;
        this.sqL += a * a;
        this.sqR += b * b;
      }
      // Loudness sees exactly the samples up to the end of the window it reports on.
      if (this.loudness) {
        if (take === n) this.loudness.push(l, r, n);
        else this.loudness.push(l.subarray(start, end), r.subarray(start, end), take);
      }
      this.count += take;
      if (this.count === this.window) this.post();
    }
    if (bad) this.report(bad);
    return true;
  }

  post() {
    const m = this.msg;
    m.peak[0] = this.pkL;
    m.peak[1] = this.pkR;
    m.rms[0] = Math.sqrt(this.sqL / this.count);
    m.rms[1] = Math.sqrt(this.sqR / this.count);
    m.clipped = this.clips;
    m.momentary = this.loudness ? this.loudness.momentary : null;
    this.port.postMessage(m);
    this.clear();
  }

  /** Non-finite input is metered as silence and reported at most once per second. */
  report(count) {
    this.badSince += count;
    if (currentTime - this.lastLog < LOG_INTERVAL_S) return;
    this.lastLog = currentTime;
    this.port.postMessage({ type: 'log', level: 'warn', message: 'meter: non-finite input ignored', data: { samples: this.badSince, frame: currentFrame } });
    this.badSince = 0;
  }
}

registerProcessor('fx-meter', MeterProcessor);
