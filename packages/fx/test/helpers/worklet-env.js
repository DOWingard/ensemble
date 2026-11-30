// A fake AudioWorkletGlobalScope for Node: AudioWorkletProcessor with a recording
// port, registerProcessor, and the sampleRate / currentTime / currentFrame globals.
// Install it before importing a processor module, then drive processors with
// `render`, which advances the clock one render quantum at a time like the browser.

export const registered = new Map();
export const QUANTUM = 128;

class FakePort {
  constructor() {
    this.sent = [];
    this.onmessage = null;
  }
  postMessage(msg) {
    // Processors reuse their message objects; keep what was sent at that moment.
    this.sent.push(structuredClone(msg));
  }
  /** Deliver a message from the host, as the browser would. */
  receive(data) {
    this.onmessage?.({ data });
  }
}

export function installWorkletEnv(sampleRate = 48000) {
  globalThis.sampleRate = sampleRate;
  globalThis.currentFrame = 0;
  globalThis.currentTime = 0;
  globalThis.AudioWorkletProcessor = class AudioWorkletProcessor {
    constructor() {
      this.port = new FakePort();
    }
  };
  globalThis.registerProcessor = (name, cls) => {
    if (registered.has(name)) throw new Error(`processor ${name} registered twice`);
    registered.set(name, cls);
  };
}

/** Set the clock (seconds follow frames). */
export function setFrame(frame) {
  globalThis.currentFrame = frame;
  globalThis.currentTime = frame / globalThis.sampleRate;
}

/** Construct a registered processor as the browser does for `new AudioWorkletNode(ctx, name, {processorOptions})`. */
export function createProcessor(name, params) {
  const cls = registered.get(name);
  if (!cls) throw new Error(`no processor registered as ${name}`);
  return new cls({ processorOptions: { params: structuredClone(params) } });
}

/**
 * Run stereo input through processors in series, one render quantum at a time.
 * `connected(q)` says whether quantum q has a connected input; when it does not,
 * the first processor receives an unconnected input (`[[]]`), as in the browser.
 * Returns the output of the last processor.
 */
export function render(procs, inL, inR, { connected = () => true, startFrame = 0 } = {}) {
  const list = Array.isArray(procs) ? procs : [procs];
  const n = inL.length;
  const outL = new Float32Array(n);
  const outR = new Float32Array(n);
  for (let q = 0, s = 0; s < n; q++, s += QUANTUM) {
    setFrame(startFrame + s);
    const len = Math.min(QUANTUM, n - s);
    let input = connected(q) ? [[pad(inL.subarray(s, s + len)), pad(inR.subarray(s, s + len))]] : [[]];
    for (const p of list) {
      const out = [[new Float32Array(QUANTUM), new Float32Array(QUANTUM)]];
      p.process([input[0]], out);
      input = out;
    }
    outL.set(input[0][0].subarray(0, len), s);
    outR.set(input[0][1].subarray(0, len), s);
  }
  return { outL, outR };
}

function pad(x) {
  if (x.length === QUANTUM) return Float32Array.from(x);
  const out = new Float32Array(QUANTUM);
  out.set(x);
  return out;
}
