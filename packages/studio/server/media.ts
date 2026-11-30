// ffmpeg/ffprobe helpers. Every external call logs failures with the command's stderr tail.
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {log} from './log';
import {trackChild} from './children';

const STDERR_TAIL = 3000;

type RunOpts = {
  context: string;
  timeoutMs?: number;
  /** Receives stdout chunks as they arrive (otherwise stdout is collected as text). */
  onStdout?: (chunk: Buffer) => void;
};

/** Spawns a media tool; resolves with stdout text, rejects (after logging the stderr tail) on failure. */
export const run = (bin: string, args: string[], {context, timeoutMs = 10 * 60_000, onStdout}: RunOpts): Promise<string> =>
  new Promise((resolve, reject) => {
    const t0 = performance.now();
    const child = trackChild(spawn(bin, args, {stdio: ['ignore', 'pipe', 'pipe']}), bin, args);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => {
      if (onStdout) onStdout(d);
      else stdout += d.toString();
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
      if (stderr.length > STDERR_TAIL * 4) stderr = stderr.slice(-STDERR_TAIL * 2);
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      log('error', context, `${bin} timed out; killing it`, {args, timeoutMs});
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      log('error', context, `failed to spawn ${bin}`, {args}, e);
      reject(e);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const ms = Math.round(performance.now() - t0);
      if (code === 0 && !timedOut) {
        log('debug', context, `${bin} finished`, {args, ms});
        resolve(stdout);
        return;
      }
      const tailText = stderr.slice(-STDERR_TAIL).trim();
      log('error', context, `${bin} failed`, {args, code, signal, ms, stderr: tailText});
      reject(new Error(`${bin} ${timedOut ? 'timed out' : `exited with ${code ?? signal}`}: ${tailText.split('\n').slice(-3).join(' | ')}`));
    });
  });

/** A temp path next to `target` with the same extension, so a finished file appears atomically. */
const tmpBeside = (target: string) => {
  const ext = path.extname(target);
  return path.join(path.dirname(target), `.${path.basename(target, ext)}.${randomBytes(4).toString('hex')}.tmp${ext}`);
};

/** Writes via `produce(tmp)` then renames onto `target`; removes the temp file on failure. */
export const atomically = async (target: string, produce: (tmp: string) => Promise<void>) => {
  await fs.mkdir(path.dirname(target), {recursive: true});
  const tmp = tmpBeside(target);
  try {
    await produce(tmp);
    await fs.rename(tmp, target);
  } catch (e) {
    await fs.rm(tmp, {force: true}).catch((rmErr) => log('warn', 'media', 'could not remove temp file', {tmp}, rmErr));
    throw e;
  }
};

export const FF = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y'];

/** ffmpeg filter: mono or stereo → stereo at unity gain. ffmpeg's own upmix (`-ac 2`, or an
 * `aformat` to stereo) puts a mono source on each side at −3 dB. */
export const UNITY_STEREO = 'pan=stereo|FL=FL+FC|FR=FR+FC';

/** Any audio → 48 kHz mono 16-bit WAV. */
export const normalizeAudio = async (input: string, outWav: string): Promise<void> => {
  const t0 = performance.now();
  await atomically(outWav, (tmp) =>
    run('ffmpeg', [...FF, '-i', input, '-vn', '-map_metadata', '-1', '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', '-f', 'wav', tmp], {
      context: 'media.normalize',
    }).then(() => undefined),
  );
  log('info', 'media.normalize', 'audio normalised', {input, outWav, ms: Math.round(performance.now() - t0)});
};

export const probeDuration = async (file: string): Promise<number> => {
  const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file], {
    context: 'media.probe',
    timeoutMs: 60_000,
  });
  const d = Number.parseFloat(out.trim());
  if (!Number.isFinite(d) || d <= 0) {
    log('error', 'media.probe', 'ffprobe returned no usable duration', {file, output: out.trim().slice(0, 200)});
    throw new Error(`could not determine the duration of ${path.basename(file)}`);
  }
  return d;
};

/** What a video file is: its length in seconds, its picture size and its frame rate. */
export const probeVideo = async (file: string): Promise<{duration: number; width: number; height: number; fps: number}> => {
  const out = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate:format=duration', '-of', 'json', file], {
    context: 'media.probe',
    timeoutMs: 60_000,
  });
  let raw: {streams?: {width?: unknown; height?: unknown; r_frame_rate?: unknown}[]; format?: {duration?: unknown}};
  try {
    raw = JSON.parse(out) as typeof raw;
  } catch (e) {
    log('error', 'media.probe', 'ffprobe did not answer in JSON', {file, output: out.trim().slice(0, 200)}, e);
    throw new Error(`could not read what ${path.basename(file)} is`);
  }
  const stream = raw.streams?.[0];
  const [n, d] = String(stream?.r_frame_rate ?? '').split('/').map(Number);
  const fps = d ? n / d : n;
  const duration = Number.parseFloat(String(raw.format?.duration ?? ''));
  const width = Number(stream?.width);
  const height = Number(stream?.height);
  if (!(duration > 0) || !(width > 0) || !(height > 0) || !(fps > 0)) {
    log('error', 'media.probe', 'ffprobe found no usable video stream', {file, output: out.trim().slice(0, 300)});
    throw new Error(`${path.basename(file)} has no video that can be read`);
  }
  return {duration, width, height, fps: Math.round(fps * 1000) / 1000};
};

// Waveforms are decoded at 8 kHz mono; per 5 ms block the max |sample| is kept, then blocks are
// folded into the requested number of buckets. Memory stays small even for hour-long audio.
const WAVE_RATE = 8000;
const BLOCK = 40;
const MAX_BUCKETS = 20000;

type WaveCache = {mtimeMs: number; size: number; buckets: number; duration: number; peaks: number[]};

const decodeBlockPeaks = async (audio: string): Promise<{blocks: Float32Array; samples: number}> => {
  let blocks = new Float32Array(1 << 14);
  let nBlocks = 0;
  let inBlock = 0;
  let blockMax = 0;
  let samples = 0;
  let carry: Buffer | null = null;
  const push = (v: number) => {
    if (nBlocks === blocks.length) {
      const grown = new Float32Array(blocks.length * 2);
      grown.set(blocks);
      blocks = grown;
    }
    blocks[nBlocks++] = v;
  };
  await run('ffmpeg', [...FF, '-i', audio, '-vn', '-ac', '1', '-ar', String(WAVE_RATE), '-f', 's16le', '-acodec', 'pcm_s16le', 'pipe:1'], {
    context: 'media.waveform',
    onStdout: (chunk) => {
      let buf = chunk;
      if (carry) {
        buf = Buffer.concat([carry, chunk]);
        carry = null;
      }
      const even = buf.length & ~1;
      for (let i = 0; i < even; i += 2) {
        const v = Math.abs(buf.readInt16LE(i));
        if (v > blockMax) blockMax = v;
        samples++;
        if (++inBlock === BLOCK) {
          push(blockMax);
          inBlock = 0;
          blockMax = 0;
        }
      }
      if (even < buf.length) carry = buf.subarray(even);
    },
  });
  if (inBlock > 0) push(blockMax);
  return {blocks: blocks.subarray(0, nBlocks), samples};
};

/** Peaks (0..1, normalised by the loudest bucket) plus duration, cached in `cacheDir`
 * (default: next to the audio) and invalidated when the audio file changes. */
export const waveform = async (audio: string, buckets: number, cacheDir = path.dirname(audio)): Promise<{peaks: number[]; duration: number}> => {
  const n = Math.max(1, Math.min(MAX_BUCKETS, Math.floor(buckets)));
  const st = await fs.stat(audio);
  const cacheFile = path.join(cacheDir, `waveform-${n}.json`);
  try {
    const cached = JSON.parse(await fs.readFile(cacheFile, 'utf8')) as WaveCache;
    if (cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.buckets === n && Array.isArray(cached.peaks)) {
      log('debug', 'media.waveform', 'waveform cache hit', {cacheFile});
      return {peaks: cached.peaks, duration: cached.duration};
    }
    log('debug', 'media.waveform', 'waveform cache stale', {cacheFile});
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') log('warn', 'media.waveform', 'unreadable waveform cache; recomputing', {cacheFile}, e);
    else log('debug', 'media.waveform', 'waveform cache miss', {cacheFile});
  }
  const t0 = performance.now();
  const {blocks, samples} = await decodeBlockPeaks(audio);
  const peaks = new Array<number>(n).fill(0);
  if (blocks.length) {
    for (let b = 0; b < n; b++) {
      const lo = Math.floor((b * blocks.length) / n);
      const hi = Math.max(lo + 1, Math.floor(((b + 1) * blocks.length) / n));
      let m = 0;
      for (let i = lo; i < hi && i < blocks.length; i++) if (blocks[i] > m) m = blocks[i];
      peaks[b] = m;
    }
  }
  const globalMax = peaks.reduce((a, b) => Math.max(a, b), 0);
  if (globalMax === 0) log('warn', 'media.waveform', 'audio is silent or empty', {audio, samples});
  const normalised = peaks.map((p) => (globalMax > 0 ? Math.round((p / globalMax) * 1000) / 1000 : 0));
  const duration = samples / WAVE_RATE;
  const entry: WaveCache = {mtimeMs: st.mtimeMs, size: st.size, buckets: n, duration, peaks: normalised};
  try {
    await fs.mkdir(cacheDir, {recursive: true});
    await atomically(cacheFile, (tmp) => fs.writeFile(tmp, JSON.stringify(entry)));
  } catch (e) {
    log('warn', 'media.waveform', 'could not write waveform cache; serving uncached', {cacheFile}, e);
  }
  log('info', 'media.waveform', 'waveform computed', {audio, buckets: n, duration, ms: Math.round(performance.now() - t0)});
  return {peaks: normalised, duration};
};

/** Peak amplitude per bucket, 0..1, cached next to the audio (or in `cacheDir`). */
export const waveformPeaks = async (audio: string, buckets: number, cacheDir?: string): Promise<number[]> =>
  (await waveform(audio, buckets, cacheDir)).peaks;

/** Exact frame (0-based, at `fps`) of a video as PNG. The seek lands a quarter frame before the
 * frame's timestamp, so float rounding can never skip to the next frame; accurate seeking then
 * drops everything earlier and the first decoded frame is `frame`. */
export const grabFrame = async (video: string, frame: number, fps: number, outPng: string): Promise<void> => {
  if (!Number.isInteger(frame) || frame < 0 || !(fps > 0)) {
    log('error', 'media.frame', 'invalid frame request', {video, frame, fps});
    throw new Error(`invalid frame ${frame} at ${fps} fps`);
  }
  const ss = Math.max(0, (frame - 0.25) / fps).toFixed(6);
  await atomically(outPng, (tmp) =>
    run('ffmpeg', [...FF, '-accurate_seek', '-ss', ss, '-i', video, '-frames:v', '1', '-an', '-f', 'image2', '-c:v', 'png', tmp], {
      context: 'media.frame',
      timeoutMs: 120_000,
    }).then(async () => {
      const st = await fs.stat(tmp).catch(() => null);
      if (!st || st.size === 0) {
        log('error', 'media.frame', 'ffmpeg produced no frame (past the end of the video?)', {video, frame, fps});
        throw new Error(`frame ${frame} is past the end of ${path.basename(video)}`);
      }
    }),
  );
  log('debug', 'media.frame', 'frame grabbed', {video, frame, fps, outPng});
};

export const makeThumb = async (video: string, atSeconds: number, outJpg: string, width = 320): Promise<void> => {
  const ss = Math.max(0, atSeconds).toFixed(3);
  const w = Math.max(16, Math.round(width));
  await atomically(outJpg, (tmp) =>
    run('ffmpeg', [...FF, '-ss', ss, '-i', video, '-frames:v', '1', '-an', '-vf', `scale=${w}:-2`, '-q:v', '4', '-f', 'image2', '-c:v', 'mjpeg', tmp], {
      context: 'media.thumb',
      timeoutMs: 120_000,
    }).then(async () => {
      const st = await fs.stat(tmp).catch(() => null);
      if (!st || st.size === 0) {
        log('error', 'media.thumb', 'ffmpeg produced no thumbnail', {video, atSeconds});
        throw new Error(`no frame at ${ss}s in ${path.basename(video)}`);
      }
    }),
  );
  log('debug', 'media.thumb', 'thumbnail written', {video, atSeconds, outJpg, width: w});
};
