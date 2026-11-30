// Streaming raw PCM through ffmpeg: decode any audio to 48 kHz float stereo frames read on demand
// (with backpressure, so hour-long files never sit in memory), and encode such frames to a file.
import {spawn, type ChildProcess, type ChildProcessByStdio, type ChildProcessWithoutNullStreams} from 'node:child_process';
import type {Readable} from 'node:stream';
import {once} from 'node:events';
import {trackChild} from '../children';
import {log} from '../log';
import {FF, UNITY_STEREO} from '../media';

export const PCM_RATE = 48000;

const HIGH_WATER = 8 << 20;
const LOW_WATER = 2 << 20;
const STDERR_TAIL = 2000;

const wire = (child: ChildProcess & {stderr: Readable}, context: string, args: string[]) => {
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => {
    stderr = (stderr + d.toString()).slice(-STDERR_TAIL);
  });
  const done = new Promise<void>((resolve, reject) => {
    child.on('error', (e) => {
      log('error', context, 'failed to spawn ffmpeg', {args}, e);
      reject(e);
    });
    child.on('close', (code, signal) => {
      if (code === 0) return resolve();
      const tail = stderr.trim();
      log('error', context, 'ffmpeg failed', {args, code, signal, stderr: tail});
      reject(new Error(`ffmpeg exited with ${code ?? signal}: ${tail.split('\n').slice(-3).join(' | ')}`));
    });
  });
  // The caller may stop reading early (an error elsewhere); never leave an unhandled rejection.
  done.catch(() => undefined);
  return done;
};

/** Interleaved stereo float frames of `file`, padded with silence / cut to exactly `frames` (or
 * its natural length when `frames` is null). */
export class PcmReader {
  private readonly child: ChildProcessByStdio<null, Readable, Readable>;
  private readonly done: Promise<void>;
  private chunks: Buffer[] = [];
  private queued = 0;
  private ended = false;
  private failure: Error | null = null;
  private wake: (() => void) | null = null;

  constructor(readonly file: string, frames: number | null, private readonly context: string) {
    const length = frames === null ? '' : `,apad=whole_len=${frames},atrim=end_sample=${frames}`;
    const args = [...FF, '-i', file, '-vn', '-af', `${UNITY_STEREO},aresample=${PCM_RATE},aformat=sample_fmts=flt:channel_layouts=stereo${length}`, '-f', 'f32le', 'pipe:1'];
    this.child = trackChild(spawn('ffmpeg', args, {stdio: ['ignore', 'pipe', 'pipe']}), 'ffmpeg', args);
    this.done = wire(this.child, context, args);
    this.done.then(
      () => this.finish(null),
      (e: Error) => this.finish(e),
    );
    this.child.stdout.on('data', (d: Buffer) => {
      this.chunks.push(d);
      this.queued += d.length;
      if (this.queued > HIGH_WATER) this.child.stdout.pause();
      this.notify();
    });
  }

  private finish(e: Error | null) {
    this.ended = true;
    this.failure = e;
    this.notify();
  }

  private notify() {
    const w = this.wake;
    this.wake = null;
    w?.();
  }

  /** The next `frames` frames (interleaved L R); shorter only at the end of the stream. */
  async read(frames: number): Promise<Float32Array> {
    const want = frames * 8;
    while (this.queued < want && !this.ended) {
      this.child.stdout.resume();
      await new Promise<void>((r) => (this.wake = r));
    }
    if (this.failure) throw this.failure;
    const bytes = Math.min(want, this.queued - (this.queued % 8));
    const out = new Float32Array(bytes / 4);
    const view = new Uint8Array(out.buffer);
    let at = 0;
    while (at < bytes) {
      const c = this.chunks[0];
      const take = Math.min(c.length, bytes - at);
      view.set(c.subarray(0, take), at);
      at += take;
      if (take === c.length) this.chunks.shift();
      else this.chunks[0] = c.subarray(take);
    }
    this.queued -= bytes;
    if (this.queued < LOW_WATER) this.child.stdout.resume();
    return out;
  }

  /** Waits for ffmpeg to exit cleanly (after the last read). */
  async close(): Promise<void> {
    this.child.stdout.resume();
    await this.done;
  }

  kill() {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      log('debug', this.context, 'stopping the decoder early', {file: this.file});
      this.child.kill('SIGKILL');
    }
  }
}

/** Encodes interleaved stereo float frames written to it into `out` (format from `codecArgs`). */
export class PcmWriter {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly done: Promise<void>;

  constructor(readonly out: string, codecArgs: string[], private readonly context: string) {
    const args = [...FF, '-f', 'f32le', '-ar', String(PCM_RATE), '-ac', '2', '-i', 'pipe:0', ...codecArgs, out];
    this.child = trackChild(spawn('ffmpeg', args, {stdio: ['pipe', 'pipe', 'pipe']}), 'ffmpeg', args);
    this.child.stdout.resume();
    this.done = wire(this.child, context, args);
    this.child.stdin.on('error', (e) => log('debug', context, 'encoder input closed', {out}, e));
  }

  async write(frames: Float32Array): Promise<void> {
    if (!this.child.stdin.write(Buffer.from(frames.buffer, frames.byteOffset, frames.byteLength))) {
      await Promise.race([once(this.child.stdin, 'drain'), this.done]);
    }
  }

  async finish(): Promise<void> {
    this.child.stdin.end();
    await this.done;
  }

  kill() {
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL');
  }
}
