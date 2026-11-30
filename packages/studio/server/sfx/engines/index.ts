// The sound engines: the programs an agent's sound code runs in. Every engine takes the same job
// (code, duration, channels, seed) and returns interleaved float samples at 48 kHz; this module
// keeps the registry, says which engines are available and why not, runs at most two jobs at once
// (a job that waits too long for its turn fails with `busy`), and holds every result to the
// requested length: within one video frame it is trimmed or padded, beyond that it is refused.
import type {SfxEngineId, SfxEngineInfo} from '../../../shared/sound';
import {SFX_ENGINES, SFX_SAMPLE_RATE} from '../../../shared/sound';
import {log} from '../../log';
import {createCsoundEngine} from './csound';
import {createPdEngine} from './pd';
import {createPythonEngine} from './python';
import {SfxError, stopJobs} from './sandbox';
import {createToneEngine} from './tone';

export {SfxError} from './sandbox';

export type EngineJob = {
  engine: SfxEngineId;
  code: string;
  durationSec: number;
  channels: 1 | 2;
  seed: number;
  projectDir: string;
  fps: number;
  /** Aborts the job (its caller left); the job is killed and its folder removed. */
  signal?: AbortSignal;
};

/** What an engine returns before the length is settled. */
export type RawRender = {pcm: Float32Array; frames: number; channels: 1 | 2; engineVersion: string; sandbox: 'bwrap' | 'limits-only' | 'page'; log: string};
export type EngineResult = RawRender & {ms: number};

export type Engine = {
  id: SfxEngineId;
  info: () => Promise<SfxEngineInfo>;
  render: (job: EngineJob) => Promise<RawRender>;
  /** Shutdown: end whatever the engine keeps running. */
  stop?: () => Promise<void>;
};

export const MAX_DURATION_SEC = 180;
export const MIN_DURATION_SEC = 0.02;
export const MAX_RUNNING = 2;
export const QUEUE_WAIT_MS = 120_000;

/** How code for each engine must look; given to the agent for the engines that are available. */
export const ENGINE_CONTRACTS: Record<SfxEngineId, string> = {
  python: `### python (numpy, scipy, pedalboard)
In scope: sr (48000), duration (seconds), channels (1 or 2), seed, rng (numpy Generator seeded with seed), np.
Define render() returning a float array of exactly round(sr*duration) frames, shape (n,) or (n, channels),
inside ±0.99. Allowed imports: numpy, scipy.*, pedalboard, math. No files, network, processes or OS access.
Randomness only from rng.
\`\`\`python
import scipy.signal as sig
def render():
    n = int(round(sr * duration)); t = np.arange(n) / sr
    burst = rng.standard_normal(n) * np.exp(-t / 0.004)                 # 4 ms noise transient
    b, a = sig.butter(2, 2000 / (sr / 2), "high"); burst = sig.lfilter(b, a, burst)
    body = sum(g * np.sin(2 * np.pi * f * t) * np.exp(-t / d) for f, g, d in [(180, 1.0, .09), (410, .5, .06), (730, .25, .04)])
    x = 0.5 * burst + 0.4 * body
    x[: int(.001 * sr)] *= np.linspace(0, 1, int(.001 * sr))            # 1 ms ramp from zero
    x[-int(.02 * sr):] *= np.linspace(1, 0, int(.02 * sr))              # fade the tail to zero
    return 0.9 * x / np.max(np.abs(x))
\`\`\`
Use pedalboard for reverb, convolution, filters and distortion: \`Pedalboard([Reverb(room_size=0.2)])(x.astype(np.float32), sr)\`.`,
  tone: `### tone (Tone.js 15)
The code is the body of an async function. In scope: Tone, duration, channels, seed, rand() (seeded, 0–1).
It runs inside Tone.Offline: create nodes, connect them to Tone.getDestination(), schedule with absolute
seconds from 0. Math.random is seeded. No fetch, no audio files (Player and Sampler have nothing to load).
\`\`\`js
const noise = new Tone.Noise("pink").start(0).stop(duration);
const band = new Tone.Filter({type: "bandpass", frequency: 400, Q: 2});
const amp = new Tone.Gain(0).toDestination();
noise.chain(band, amp);
band.frequency.exponentialRampToValueAtTime(2500, duration * 0.6);
band.frequency.exponentialRampToValueAtTime(600, duration);
amp.gain.linearRampToValueAtTime(0.8, duration * 0.6);
amp.gain.linearRampToValueAtTime(0, duration);
\`\`\``,
  csound: `### csound (Csound 7)
The code is one complete CSD document. The host sets the sample rate (48000), the channel count, the output
and the seed; do not write output options and do not use "seed 0". The score must end by \`duration\` seconds.
Keep 0dbfs = 1 and the output inside ±0.99.`,
  pd: `### pd (Pure Data, only when installed)
The code is the text of one abstraction with one [outlet~] per channel; it starts on [loadbang]. The host
records \`duration\` seconds from its outlets. No file or network objects.`,
};

const engines = new Map<SfxEngineId, Engine>();

/** Adds an engine, or replaces the one with its id. */
export const registerEngine = (engine: Engine) => {
  engines.set(engine.id, engine);
};

registerEngine(createPythonEngine());
registerEngine(createToneEngine());
registerEngine(createCsoundEngine());
registerEngine(createPdEngine());

const unknownInfo = (id: SfxEngineId): SfxEngineInfo => ({id, available: false, reason: 'this engine is not part of this build'});

/** Every engine in the fixed order, available or not, with the reason when not. */
export const listEngines = async (): Promise<SfxEngineInfo[]> =>
  Promise.all(
    SFX_ENGINES.map(async (id) => {
      const e = engines.get(id);
      if (!e) return unknownInfo(id);
      try {
        return await e.info();
      } catch (err) {
        log('error', 'sfx', 'an engine could not report whether it is available', {engine: id}, err);
        return {id, available: false, reason: 'its state could not be read; see the Studio log'};
      }
    }),
  );

// ---------------------------------------------------------------- queue

let running = 0;
const waiting: {go: () => void}[] = [];

/** A turn in the engine queue; resolves with its release, or fails with `busy` / `cancelled`. */
const turn = (signal?: AbortSignal, waitMs = QUEUE_WAIT_MS): Promise<() => void> =>
  new Promise((resolve, reject) => {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      running--;
      waiting.shift()?.go();
    };
    if (signal?.aborted) {
      reject(new SfxError('cancelled', 'the render was cancelled'));
      return;
    }
    if (running < MAX_RUNNING) {
      running++;
      resolve(release);
      return;
    }
    const entry = {
      go: () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        running++;
        resolve(release);
      },
    };
    const leave = () => {
      const i = waiting.indexOf(entry);
      if (i >= 0) waiting.splice(i, 1);
    };
    const timer = setTimeout(() => {
      leave();
      signal?.removeEventListener('abort', onAbort);
      log('warn', 'sfx', 'a render waited too long for an engine', {waitMs, running, waiting: waiting.length});
      reject(new SfxError('busy', `the engines stayed busy for ${Math.round(waitMs / 1000)} s; try again`));
    }, waitMs);
    const onAbort = () => {
      leave();
      clearTimeout(timer);
      reject(new SfxError('cancelled', 'the render was cancelled'));
    };
    signal?.addEventListener('abort', onAbort, {once: true});
    log('debug', 'sfx', 'render waits for an engine', {running, waiting: waiting.length + 1});
    waiting.push(entry);
  });

/** Queue state, for tests and logs. */
export const engineQueue = () => ({running, waiting: waiting.length});

/** Test seam: how long a render may wait for its turn. */
export const queueOptions = {waitMs: QUEUE_WAIT_MS};

// ---------------------------------------------------------------- render

/** Holds a result to the requested shape: the exact frame count (within one video frame of it),
 * and the requested channel count (a mono result is copied to both sides of a stereo job). */
export const settleLength = (raw: RawRender, job: Pick<EngineJob, 'durationSec' | 'channels' | 'fps'>): RawRender => {
  const expected = Math.round(job.durationSec * SFX_SAMPLE_RATE);
  const tolerance = Math.round(SFX_SAMPLE_RATE / Math.max(1, job.fps));
  if (!raw.frames || Math.abs(raw.frames - expected) > tolerance) {
    throw new SfxError('bad-output', `the sound has ${raw.frames} frames; ${expected} were asked for (round(48000 × durationSec))`, {frames: raw.frames, expected});
  }
  if (raw.channels === 2 && job.channels === 1) throw new SfxError('bad-output', 'the code returned 2 channels for a 1-channel sound', {frames: raw.frames, expected});
  const out = new Float32Array(expected * job.channels);
  const n = Math.min(expected, raw.frames);
  for (let i = 0; i < n; i++) {
    if (raw.channels === job.channels) {
      for (let c = 0; c < job.channels; c++) out[i * job.channels + c] = raw.pcm[i * raw.channels + c];
    } else {
      out[2 * i] = out[2 * i + 1] = raw.pcm[i];
    }
  }
  return {...raw, pcm: out, frames: expected, channels: job.channels};
};

/** Runs one job: availability, a turn in the queue, the engine, then the length rules. */
export const renderWithEngine = async (job: EngineJob): Promise<EngineResult> => {
  if (!(job.durationSec >= MIN_DURATION_SEC && job.durationSec <= MAX_DURATION_SEC)) throw new SfxError('invalid-input', `durationSec must be within ${MIN_DURATION_SEC}…${MAX_DURATION_SEC}`);
  const engine = engines.get(job.engine);
  const info = engine ? await engine.info() : unknownInfo(job.engine);
  if (!engine || !info.available) {
    const available = (await listEngines()).filter((e) => e.available).map((e) => e.id);
    log('info', 'sfx', 'render asked for an engine that is not available', {engine: job.engine, reason: info.reason, available});
    throw new SfxError('engine-unavailable', `the ${job.engine} engine is not available: ${info.reason ?? 'unknown reason'}`, {engine: job.engine, reason: info.reason ?? null, installable: info.installable === true, available});
  }
  const release = await turn(job.signal, queueOptions.waitMs);
  const t0 = performance.now();
  try {
    const raw = await engine.render(job);
    const settled = settleLength(raw, job);
    const ms = Math.round(performance.now() - t0);
    log('info', 'sfx', 'render finished', {engine: job.engine, frames: settled.frames, channels: settled.channels, sandbox: settled.sandbox, ms});
    return {...settled, ms};
  } catch (e) {
    const ms = Math.round(performance.now() - t0);
    if (e instanceof SfxError) log('info', 'sfx', 'render refused', {engine: job.engine, code: e.code, ms});
    else log('error', 'sfx', 'an engine failed unexpectedly', {engine: job.engine, ms}, e);
    throw e;
  } finally {
    release();
  }
};

/** Shutdown: ends every engine process and waits for them. */
export const stopEngines = async (): Promise<void> => {
  await Promise.all(
    [...engines.values()].map((e) =>
      e.stop?.().catch((err) => {
        log('warn', 'sfx', 'an engine did not stop cleanly', {engine: e.id}, err);
      }),
    ),
  );
  await stopJobs();
};
