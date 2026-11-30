// AudioWorklet processor for the gate: the shared device processor with the
// gate's level, envelope, gain and open state as meters.
import { device } from './dsp.js';
import { deviceProcessor } from '../worklet-kit.js';

class GateProcessor extends deviceProcessor(device, { meterFields: ['inPeak', 'outPeak', 'env', 'gain', 'open'] }) {}

registerProcessor('fx-gate', GateProcessor);
