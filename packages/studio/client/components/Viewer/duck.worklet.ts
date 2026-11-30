// AudioWorklet side of the viewer's ducking: input 0 is the voiceover (the sidechain, before its
// fader), input 1 the background channels after their faders; the output is the ducked background.
// Settings arrive on the port; {type: 'stop'} ends the node (process returns false).
import {Ducker, type DuckParams} from '../../../shared/ducker';

// AudioWorkletGlobalScope names that the DOM typings do not declare.
declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor();
}
declare function registerProcessor(name: string, ctor: new () => AudioWorkletProcessor): void;

type Msg = {type: 'params'; params: DuckParams} | {type: 'stop'};

const SILENT = new Float32Array(128);

class DuckProcessor extends AudioWorkletProcessor {
  private ducker: Ducker | null = null;
  private stopped = false;
  private buf: {l: Float32Array; r: Float32Array} = {l: new Float32Array(128), r: new Float32Array(128)};

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent<Msg>) => {
      const m = e.data;
      if (m.type === 'stop') {
        this.stopped = true;
        return;
      }
      try {
        if (this.ducker) this.ducker.setParams(m.params);
        else this.ducker = new Ducker(sampleRate, m.params);
      } catch (err) {
        this.port.postMessage({type: 'error', message: String((err as Error)?.message ?? err)});
      }
    };
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (this.stopped) return false;
    const out = outputs[0];
    const sc = inputs[0];
    const prog = inputs[1];
    const n = out[0]?.length ?? 128;
    const inL = prog[0] ?? SILENT;
    const inR = prog[1] ?? inL;
    if (!this.ducker) {
      // No settings yet: pass the background through untouched.
      out[0]?.set(inL.subarray(0, n));
      out[1]?.set(inR.subarray(0, n));
      return true;
    }
    if (this.buf.l.length < n) this.buf = {l: new Float32Array(n), r: new Float32Array(n)};
    const oL = out[0] ?? this.buf.l;
    const oR = out[1] ?? this.buf.r;
    this.ducker.process(sc[0] ?? null, sc[1] ?? null, inL, inR, oL, oR, n);
    return true;
  }
}

registerProcessor('studio-ducker', DuckProcessor);
