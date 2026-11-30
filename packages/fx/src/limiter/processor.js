// AudioWorklet processor for the limiter: the shared device processor with input
// level, gain reduction and output level as meters.
import { device } from './dsp.js';
import { deviceProcessor } from '../worklet-kit.js';

class LimiterProcessor extends deviceProcessor(device, { meterFields: ['inPeak', 'outPeak', 'gr'] }) {}

registerProcessor('fx-limiter', LimiterProcessor);
