// AudioWorklet processor for EQ 8: the shared device processor plus the post-EQ
// spectrum analyser and output peak, posted while meters are enabled.
import { device, SpectrumAnalyser } from './dsp.js';
import { deviceProcessor } from '../worklet-kit.js';

class Eq8Processor extends deviceProcessor(device) {
  constructor(options) {
    super(options);
    this.analyser = new SpectrumAnalyser(sampleRate);
    this.analyzerOn = this.params.analyzer;
    this.skip = 0;
    this.peak = new Float32Array(2);
    this.msg = {
      type: 'meter',
      spectrum: this.analyser.spectrum,
      fMin: this.analyser.fMin,
      bandsPerOct: this.analyser.bandsPerOct,
      peak: this.peak,
    };
  }

  onParams(params) {
    if (!params.analyzer && this.analyzerOn) this.analyser.reset();
    this.analyzerOn = params.analyzer;
  }

  onMeters(enabled) {
    if (!enabled) this.analyser.reset();
  }

  meter(iL, iR, L, R, n) {
    let pl = this.peak[0];
    let pr = this.peak[1];
    for (let i = 0; i < n; i++) {
      const a = L[i] < 0 ? -L[i] : L[i];
      const b = R[i] < 0 ? -R[i] : R[i];
      if (a > pl) pl = a;
      if (b > pr) pr = b;
    }
    this.peak[0] = pl;
    this.peak[1] = pr;
    let ready;
    if (this.analyzerOn) ready = this.analyser.push(L, R, n);
    else if ((this.skip += n) >= this.analyser.hop) {
      // Analyser off: keep posting the output peak at the same rate.
      this.skip = 0;
      ready = true;
    }
    if (ready) {
      this.port.postMessage(this.msg);
      this.peak[0] = 0;
      this.peak[1] = 0;
    }
  }
}

registerProcessor('fx-eq8', Eq8Processor);
