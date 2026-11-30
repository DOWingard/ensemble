// Turns Fish Audio's WAV into the one sample format Rekord stores: 48 kHz, 24-bit PCM, mono, with
// the canonical 44-byte header Rekord's import check accepts, and finds where the speech in such a
// sample starts and ends (a voice leaves a stretch of near-silence after its last word, which
// would otherwise be added to every pause of the play).
//
// ffmpeg decodes and resamples, writing raw PCM; Scribe writes the header itself. ffmpeg's WAV
// writer cannot do it: for samples wider than 16 bits it always writes the extensible format
// header (a 40-byte fmt chunk), which is not the canonical one.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { checkImportHeader, SAMPLE_BITS, SAMPLE_RATE, wavHeader } from '../../rekord/server/wav.js';
import { logger } from './log.js';

const log = logger('audio');
const BLOCK = SAMPLE_BITS / 8;
const CONVERT_TIMEOUT_MS = 60_000;
const STDERR_TAIL = 2000;
/** A line counts as speaking where its level, taken over WINDOW_S, is above this (dB below full scale). */
const SILENCE_DBFS = -45;
const WINDOW_S = 0.01;
/** Kept either side of the speech, so a soft first or last sound is not clipped. */
const LEAD_KEEP_S = 0.01;
const TAIL_KEEP_S = 0.04;
/** A line is never taken to be shorter than this, however quiet it is. */
const MIN_SPEECH_S = 0.1;

export class AudioError extends Error {
  /** @param {string} message @param {'no-ffmpeg' | 'convert' | 'stopped'} code */
  constructor(message, code) {
    super(message);
    this.name = 'AudioError';
    this.code = code;
  }
}

/**
 * Converts the audio file `input` into a canonical sample at `output` (written whole or not at all).
 * @param {string} input
 * @param {string} output
 * @param {{ffmpeg?: string, signal?: AbortSignal, timeoutMs?: number}} [o]
 */
export function convertToSample(input, output, o = {}) {
  const bin = o.ffmpeg ?? 'ffmpeg';
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', input, '-vn', '-map_metadata', '-1', '-fflags', '+bitexact', '-flags:a', '+bitexact', '-ar', String(SAMPLE_RATE), '-ac', '1', '-c:a', 'pcm_s24le', '-f', 's24le', 'pipe:1'];
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) return reject(new AudioError('Stopped.', 'stopped'));
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      log.error('ffmpeg could not be started', { err, bin });
      return reject(new AudioError(`ffmpeg could not be started: ${err.message}`, 'no-ffmpeg'));
    }
    const chunks = [];
    let stderr = '';
    let settled = false;
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => child.kill('SIGKILL');
    o.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      log.error('ffmpeg took too long converting a voice line; stopping it', { input, ms: o.timeoutMs ?? CONVERT_TIMEOUT_MS });
      child.kill('SIGKILL');
    }, o.timeoutMs ?? CONVERT_TIMEOUT_MS);
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => {
      stderr = (stderr + c).slice(-STDERR_TAIL);
    });
    child.on('error', (err) =>
      finish(() => {
        log.error('ffmpeg could not be started', { err, bin, code: err.code });
        reject(new AudioError(err.code === 'ENOENT' ? 'ffmpeg was not found. Start Scribe from Ensemble, which provides it, or install ffmpeg.' : `ffmpeg could not be started: ${err.message}`, 'no-ffmpeg'));
      }),
    );
    child.on('close', (code, signal) =>
      finish(() => {
        if (o.signal?.aborted) return reject(new AudioError('Stopped.', 'stopped'));
        if (code !== 0) {
          log.error('ffmpeg could not convert a voice line', { input, exitCode: code, signal, stderr: stderr.trim() });
          return reject(new AudioError(`ffmpeg could not convert a voice line: ${stderr.trim().split('\n').pop() || `exit ${code ?? signal}`}`, 'convert'));
        }
        let pcm = Buffer.concat(chunks);
        pcm = pcm.subarray(0, pcm.length - (pcm.length % BLOCK));
        if (!pcm.length) {
          log.error('ffmpeg converted a voice line to no audio', { input });
          return reject(new AudioError('A voice line converted to no audio.', 'convert'));
        }
        const header = wavHeader({ rate: SAMPLE_RATE, channels: 1, bits: SAMPLE_BITS, dataBytes: pcm.length });
        if (!checkImportHeader(header)) {
          log.error('the sample header is not the one Rekord accepts', { input });
          return reject(new AudioError('The converted voice line is not in the format Rekord accepts.', 'convert'));
        }
        const tmp = `${output}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
        try {
          fs.writeFileSync(tmp, Buffer.concat([header, pcm]));
          fs.renameSync(tmp, output);
        } catch (err) {
          fs.rmSync(tmp, { force: true });
          log.error('could not write a converted voice line', { err, output });
          return reject(err);
        }
        log.debug('voice line converted', { output, seconds: Math.round((pcm.length / BLOCK / SAMPLE_RATE) * 1000) / 1000, ms: Math.round(performance.now() - t0) });
        resolve();
      }),
    );
  });
}

/** A canonical sample's length in seconds, or null when `file` is missing or not one. */
export function sampleDuration(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(44);
    if (fs.readSync(fd, head, 0, 44, 0) < 44) return null;
    const info = checkImportHeader(head);
    if (!info || fs.fstatSync(fd).size < 44 + info.dataBytes || !info.dataBytes) return null;
    return info.dataBytes / (info.rate * info.channels * (info.bits / 8));
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn('could not read a cached voice line; it is made again', { err, file });
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Where the speech of a canonical sample is: `offset` seconds into the file and `dur` seconds long,
 * with the near-silence before and after it left out; `total` is the whole file. A sample that is
 * quiet throughout is taken whole. Null when `file` is missing or not a canonical sample.
 * @param {string} file
 * @returns {{offset: number, dur: number, total: number} | null}
 */
export function speechBounds(file) {
  const t0 = performance.now();
  let wav;
  try {
    wav = fs.readFileSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn('could not read a voice line to find its speech; it is used whole', { err, file });
    return null;
  }
  const info = wav.length >= 44 ? checkImportHeader(wav.subarray(0, 44)) : null;
  if (!info || !info.dataBytes || wav.length < 44 + info.dataBytes || info.channels !== 1 || info.bits !== SAMPLE_BITS) {
    log.warn('a voice line is not a canonical sample; its speech cannot be found', { file, bytes: wav.length });
    return null;
  }
  const frames = info.dataBytes / BLOCK;
  const total = frames / info.rate;
  const win = Math.max(1, Math.round(WINDOW_S * info.rate));
  const threshold = 10 ** (SILENCE_DBFS / 20) * 2 ** (SAMPLE_BITS - 1);
  const floor = threshold * threshold * win;
  /** Whether the window that starts at frame `from` is above the threshold. */
  const loud = (from) => {
    let sum = 0;
    const to = Math.min(frames, from + win);
    for (let i = from; i < to; i++) {
      const v = wav.readIntLE(44 + i * BLOCK, BLOCK);
      sum += v * v;
    }
    return sum > floor;
  };
  let first = 0;
  while (first < frames && !loud(first)) first += win;
  if (first >= frames) {
    log.warn('a voice line is quiet throughout; it is used whole', { file, seconds: Math.round(total * 1000) / 1000, thresholdDb: SILENCE_DBFS });
    return { offset: 0, dur: total, total };
  }
  let last = Math.floor((frames - 1) / win) * win;
  while (last > first && !loud(last)) last -= win;
  const start = Math.max(0, first - Math.round(LEAD_KEEP_S * info.rate));
  let end = Math.min(frames, last + win + Math.round(TAIL_KEEP_S * info.rate));
  if ((end - start) / info.rate < MIN_SPEECH_S) end = Math.min(frames, start + Math.round(MIN_SPEECH_S * info.rate));
  const out = { offset: start / info.rate, dur: (end - start) / info.rate, total };
  log.debug('speech found in a voice line', { file, head: Math.round(out.offset * 1000) / 1000, tail: Math.round((total - out.offset - out.dur) * 1000) / 1000, seconds: Math.round(out.dur * 1000) / 1000, ms: Math.round(performance.now() - t0) });
  return out;
}
