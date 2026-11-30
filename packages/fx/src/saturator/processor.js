// AudioWorklet processor for the saturator: the shared device processor plus the
// input/output peaks, the input range and a decimated input trace for the curve
// display, posted at 50 Hz while meters are enabled.
import { device } from './dsp.js';
import { deviceProcessor } from '../worklet-kit.js';

const TRACE_LEN = 64; // decimated recent input samples for the curve display
const METER_HZ = 50;

class SaturatorProcessor extends deviceProcessor(device) {
  constructor(options) {
    super(options);
    this.period = Math.ceil(sampleRate / METER_HZ);
    this.decim = Math.max(1, Math.ceil(this.period / TRACE_LEN));
    this.trace = new Float32Array(TRACE_LEN);
    this.resetMeter();
  }

  onMeters() {
    this.resetMeter();
  }

  resetMeter() {
    this.count = 0;
    this.inL = 0;
    this.inR = 0;
    this.outL = 0;
    this.outR = 0;
    this.inMin = 0;
    this.inMax = 0;
    this.tn = 0;
    this.trace.fill(0);
  }

  meter(iL, iR, oL, oR, n) {
    for (let i = 0; i < n; i++) {
      const a = iL[i];
      const b = iR[i];
      const ya = oL[i];
      const yb = oR[i];
      if (Math.abs(a) > this.inL) this.inL = Math.abs(a);
      if (Math.abs(b) > this.inR) this.inR = Math.abs(b);
      if (Math.abs(ya) > this.outL) this.outL = Math.abs(ya);
      if (Math.abs(yb) > this.outR) this.outR = Math.abs(yb);
      const m = 0.5 * (a + b);
      if (m < this.inMin) this.inMin = m;
      if (m > this.inMax) this.inMax = m;
      if ((this.count + i) % this.decim === 0 && this.tn < TRACE_LEN) this.trace[this.tn++] = m;
    }
    this.count += n;
    if (this.count < this.period) return;
    this.port.postMessage({
      type: 'meter',
      inPeak: [this.inL, this.inR],
      outPeak: [this.outL, this.outR],
      inRange: [this.inMin, this.inMax],
      trace: this.trace.slice(0, this.tn),
    });
    this.resetMeter();
  }
}

registerProcessor('fx-saturator', SaturatorProcessor);
