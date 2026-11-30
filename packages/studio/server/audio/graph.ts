// The export's audio graph: the mix plan played through, in blocks of frames, in Node.
//
//   voiceover ──────────────► chain ► fader ► delay ─────────────────────────────┐
//       │ (as recorded: the key of the ducker)                                    ├► master chain ► limiter ► out
//   each background channel: clips ► chain ► fader ► delay ─► bus ► ducker ► delay ┘
//
// It is the same graph the viewer builds from the same plan, with the same gain laws, the same
// ducker and the same limiter; the delays line the strips up to the sample whatever their
// effects' latencies are (the numbers come from the plan). The fader of a strip follows its
// chain, so it is applied at the timeline frame the sound belongs to, not the frame it arrives.
//
// Nothing here is as long as the video: sources are read a block at a time, every buffer is a
// block or a delay line, and the output is handed on a block at a time (the sink is awaited, so a
// slow encoder holds the graph back). An hour of video costs the same memory as a second.
import {LoudnessMeter, createChainRunner, type Device} from '@ensemble/fx';
import {MIX_RATE, type MixStats, type SampleId} from '../../shared/audioMix';
import {Ducker} from '../../shared/ducker';
import {SafetyLimiter} from '../../shared/limiter';
import {clipGainAt, stripGainAt, type MixPlan, type PlanClip, type PlanStrip} from '../../shared/mixPlan';
import {log} from '../log';

/** Where the graph gets its frames. */
export type SampleReader = {
  /** `n` frames from frame `from`, interleaved with the source's own channel count; shorter only
   * at the end of the source. */
  read(id: SampleId | 'voice', from: number, n: number): Promise<Float32Array>;
  channels(id: SampleId | 'voice'): 1 | 2;
  frames(id: SampleId | 'voice'): number;
};

/** A chain of effects over blocks: `n` frames from in to out, `latency` frames late. In and out
 * may be the same arrays. */
export type ChainRunnerLike = {latency: number; process(inL: Float32Array, inR: Float32Array | null, outL: Float32Array, outR: Float32Array, n: number): unknown};
export type GraphDeps = {createChain(devices: Device[], rate: number): ChainRunnerLike};
/** The effects package's own runner. */
export const FX_CHAINS: GraphDeps = {createChain: (devices, rate) => createChainRunner(devices, rate)};

export type GraphOptions = {
  /** Frames per block: a multiple of 128 (the viewer's block), 4096 by default. */
  block?: number;
  onProgress?(fraction: number): void;
  trace?: string;
};

/** A stereo delay line of `frames` frames, over blocks, in place. */
class Delay {
  private readonly l: Float32Array;
  private readonly r: Float32Array;
  private pos = 0;
  constructor(readonly frames: number) {
    this.l = new Float32Array(frames);
    this.r = new Float32Array(frames);
  }
  process(l: Float32Array, r: Float32Array | null, n: number): void {
    const d = this.frames;
    if (!d) return;
    const bl = this.l;
    const br = this.r;
    let p = this.pos;
    for (let i = 0; i < n; i++) {
      const a = bl[p];
      bl[p] = l[i];
      l[i] = a;
      if (r) {
        const b = br[p];
        br[p] = r[i];
        r[i] = b;
      }
      if (++p === d) p = 0;
    }
    this.pos = p;
  }
}

/** The fader of a strip over the block that starts at timeline frame `t0`. */
const applyFader = (s: PlanStrip, l: Float32Array, r: Float32Array, t0: number, n: number, end: number): void => {
  // Wholly inside the part where the fader stands still.
  if (t0 >= s.Fi && t0 + n <= end - s.Fo) {
    const g = s.gain;
    if (g === 1) return;
    for (let i = 0; i < n; i++) {
      l[i] *= g;
      r[i] *= g;
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const g = stripGainAt(s, t0 + i, end);
    l[i] *= g;
    r[i] *= g;
  }
};

type Strip = {plan: PlanStrip; chain: ChainRunnerLike | null; delay: Delay; next: number; live: PlanClip[]};

/**
 * Plays `plan` and hands the result to `sink`: exactly `plan.end` stereo frames, interleaved, in
 * blocks (a fresh array every call). Returns what was measured on the way.
 */
export const renderMixGraph = async (plan: MixPlan, reader: SampleReader, deps: GraphDeps, sink: (stereo: Float32Array) => Promise<void>, opts: GraphOptions = {}): Promise<MixStats> => {
  const t0 = performance.now();
  const B = opts.block ?? 4096;
  if (!Number.isInteger(B) || B < 128 || B % 128 !== 0) throw new RangeError(`the block size of the mix must be a multiple of 128 frames, not ${B}`);
  const E = plan.end;
  const P = plan.totalLatency;
  const total = E + P;
  const trace = opts.trace;

  const voiceOn = !plan.voice.mute;
  const keyed = !!plan.duck;
  const needVoice = voiceOn || keyed;
  const voiceFrames = needVoice ? Math.min(E, reader.frames('voice')) : 0;
  const voiceStereo = needVoice && reader.channels('voice') === 2;
  const chainOf = (devices: Device[]): ChainRunnerLike | null => (devices.length ? deps.createChain(devices, MIX_RATE) : null);

  const voiceChain = voiceOn ? chainOf(plan.voice.devices) : null;
  const voiceDelay = new Delay(plan.sumLatency - plan.voice.latency);
  const strips: Strip[] = plan.backgrounds.map((s) => ({plan: s, chain: chainOf(s.devices), delay: new Delay(plan.busLatency - s.latency), next: 0, live: []}));
  const hasBus = strips.length > 0;
  const ducker = plan.duck ? new Ducker(MIX_RATE, plan.duck) : null;
  const keyDelay = new Delay(plan.busLatency);
  const busDelay = new Delay(plan.sumLatency - plan.busLatency - plan.duckLatency);
  const master = chainOf(plan.master.devices);
  const limiter = new SafetyLimiter(MIX_RATE);
  const meter = new LoudnessMeter(MIX_RATE, 2);
  log('debug', 'audio.graph', 'mix graph built', {trace, frames: E, block: B, strips: strips.length, voice: voiceOn, ducking: keyed, delays: {voice: voiceDelay.frames, bus: busDelay.frames, key: keyDelay.frames, channels: strips.map((s) => s.delay.frames)}, latency: P});

  const rawL = new Float32Array(B);
  const rawR = new Float32Array(B);
  const vL = new Float32Array(B);
  const vR = new Float32Array(B);
  const xL = new Float32Array(B);
  const xR = new Float32Array(B);
  const busL = new Float32Array(B);
  const busR = new Float32Array(B);
  const mL = new Float32Array(B);
  const mR = new Float32Array(B);

  let peak = 0;
  let bad = 0;
  let written = 0;
  let shortReads = 0;
  let blocks = 0;
  let tenth = 0;

  /** Adds the part of clip `c` that falls into the block [i0, i0 + n) to xL/xR. */
  const addClip = async (c: PlanClip, i0: number, n: number): Promise<void> => {
    const a = Math.max(i0, c.start);
    const b = Math.min(i0 + n, c.start + c.len);
    if (b <= a) return;
    const k0 = a - c.start;
    const data = await reader.read(c.sample, c.in + k0, b - a);
    const ch = reader.channels(c.sample);
    const got = Math.min(b - a, Math.floor(data.length / ch));
    if (got < b - a && shortReads++ === 0) log('warn', 'audio.graph', 'a sample is shorter than the project says; the rest of the clip is silent', {trace, sample: c.sample, clip: c.id, wanted: b - a, got});
    const o = a - i0;
    const flat = k0 >= c.fi && k0 + got <= c.len - c.fo;
    for (let j = 0; j < got; j++) {
      const g = flat ? c.gain : clipGainAt(c, k0 + j);
      // One channel plays on both sides at full level.
      if (ch === 2) {
        xL[o + j] += data[2 * j] * g;
        xR[o + j] += data[2 * j + 1] * g;
      } else {
        const v = data[j] * g;
        xL[o + j] += v;
        xR[o + j] += v;
      }
    }
  };

  for (let i0 = 0; i0 < total; i0 += B) {
    const n = Math.min(B, total - i0);

    // The voiceover as recorded: silence past its end and past the end of the video.
    if (needVoice) {
      rawL.fill(0, 0, n);
      rawR.fill(0, 0, n);
      if (i0 < voiceFrames) {
        const want = Math.min(n, voiceFrames - i0);
        const data = await reader.read('voice', i0, want);
        const got = Math.min(want, Math.floor(data.length / (voiceStereo ? 2 : 1)));
        if (got < want && shortReads++ === 0) log('warn', 'audio.graph', 'the voiceover is shorter than the project says; the rest is silent', {trace, wanted: want, got, at: i0});
        if (voiceStereo) {
          for (let j = 0; j < got; j++) {
            rawL[j] = data[2 * j];
            rawR[j] = data[2 * j + 1];
          }
        } else {
          rawL.set(data.subarray(0, got));
          rawR.set(data.subarray(0, got));
        }
      }
    }

    if (voiceOn) {
      if (voiceChain) voiceChain.process(rawL, rawR, vL, vR, n);
      else {
        vL.set(rawL.subarray(0, n));
        vR.set(rawR.subarray(0, n));
      }
      applyFader(plan.voice, vL, vR, i0 - plan.voice.latency, n, E);
      voiceDelay.process(vL, vR, n);
    }

    if (hasBus) {
      busL.fill(0, 0, n);
      busR.fill(0, 0, n);
      for (const s of strips) {
        xL.fill(0, 0, n);
        xR.fill(0, 0, n);
        const clips = s.plan.clips;
        while (s.next < clips.length && clips[s.next].start < i0 + n) s.live.push(clips[s.next++]);
        if (s.live.length) {
          for (const c of s.live) await addClip(c, i0, n);
          s.live = s.live.filter((c) => c.start + c.len > i0 + n);
        }
        if (s.chain) s.chain.process(xL, xR, xL, xR, n);
        applyFader(s.plan, xL, xR, i0 - s.plan.latency, n, E);
        s.delay.process(xL, xR, n);
        for (let i = 0; i < n; i++) {
          busL[i] += xL[i];
          busR[i] += xR[i];
        }
      }
      if (ducker) {
        // The key is the voiceover before its effects and its fader, lined up with the bus.
        keyDelay.process(rawL, voiceStereo ? rawR : null, n);
        ducker.process(rawL, voiceStereo ? rawR : null, busL, busR, busL, busR, n);
      }
      busDelay.process(busL, busR, n);
    }

    for (let i = 0; i < n; i++) {
      mL[i] = (voiceOn ? vL[i] : 0) + (hasBus ? busL[i] : 0);
      mR[i] = (voiceOn ? vR[i] : 0) + (hasBus ? busR[i] : 0);
    }
    if (master) master.process(mL, mR, mL, mR, n);
    bad += limiter.process(mL, mR, mL, mR, n);

    // Frame t of the video leaves the graph at stream index t + P: the first P frames are the
    // graph filling up, and what follows is exactly the video.
    const lo = Math.max(i0, P) - i0;
    if (lo < n) {
      const count = n - lo;
      const out = new Float32Array(2 * count);
      for (let j = 0; j < count; j++) {
        const l = mL[lo + j];
        const r = mR[lo + j];
        out[2 * j] = l;
        out[2 * j + 1] = r;
        const al = l < 0 ? -l : l;
        const ar = r < 0 ? -r : r;
        if (al > peak) peak = al;
        if (ar > peak) peak = ar;
      }
      meter.push(mL.subarray(lo, n), mR.subarray(lo, n), count);
      await sink(out);
      written += count;
    }

    // Other work of the server gets its turn.
    if (++blocks % 8 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    const done = Math.floor(((i0 + n) / total) * 10);
    if (done > tenth) {
      tenth = done;
      opts.onProgress?.((i0 + n) / total);
      log('debug', 'audio.graph', 'mix graph progress', {trace, percent: done * 10});
    }
  }

  if (written !== E) throw new Error(`the mix graph produced ${written} frames for a video of ${E}`);
  if (bad) log('warn', 'audio.graph', 'samples that are not numbers reached the limiter and were made silent', {trace, samples: bad});
  const loudness = meter.finish();
  const stats: MixStats = {
    seconds: E / MIX_RATE,
    lufs: loudness.integrated,
    peakDb: peak > 0 ? 20 * Math.log10(peak) : null,
    limitedDb: limiter.limitedDb,
    limitedFrames: limiter.limitedFrames,
    channels: strips.length + (voiceOn ? 1 : 0),
    ms: Math.round(performance.now() - t0),
  };
  log('debug', 'audio.graph', 'mix graph finished', {trace, ...stats});
  return stats;
};
