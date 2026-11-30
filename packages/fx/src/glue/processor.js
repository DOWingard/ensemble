// AudioWorklet processor for the glue compressor: the shared device processor with
// gain reduction and levels as meters.
import { device } from './dsp.js';
import { deviceProcessor } from '../worklet-kit.js';

class GlueProcessor extends deviceProcessor(device, { meterFields: ['gr', 'grMax', 'inPeak', 'outPeak', 'scPeak'] }) {}

registerProcessor('fx-glue', GlueProcessor);
