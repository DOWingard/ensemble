// Reading stored audio. Every sample a project stores, and its voiceover, is a WAV file of one
// kind (48 kHz, one or two channels, 16 or 24 bit integers or 32 bit floats), so one small reader
// serves frames from any position without a decoder: the viewer and the export both get their
// samples through it, which is what makes them read the same numbers.
//
// Files stay open between reads, at most MAX_OPEN of them, the least recently used closed first.
// A stored file is only ever replaced by renaming another over it, so an open descriptor would go
// on reading the old content: before every use the path is compared with the file that was opened
// (device, inode, size, time), and reopened when it is another file now.
import {createHash} from 'node:crypto';
import {createReadStream, type Stats} from 'node:fs';
import fs, {type FileHandle} from 'node:fs/promises';
import path from 'node:path';
import {MIX_RATE} from '../../shared/audioMix';
import type {SampleEncoding} from '../../shared/projectAudio';
import {log} from '../log';

/** `dataOffset`: where the first frame starts in the file, in bytes. */
export type WavInfo = {frames: number; channels: 1 | 2; encoding: SampleEncoding; sampleRate: number; dataOffset: number};

/** A file that is not a stored-audio WAV, with what was found instead. */
export class WavError extends Error {
  constructor(
    readonly file: string,
    readonly found: string,
  ) {
    super(`not a 48 kHz WAV with 1 or 2 channels of 16-bit, 24-bit or float samples (${found})`);
    this.name = 'WavError';
  }
}

/** Files kept open at most. */
export const MAX_OPEN = 32;
/** Waveform peaks per second of audio. */
export const PEAK_RATE = 100;

const BYTES: Record<SampleEncoding, number> = {s16: 2, s24: 3, f32: 4};
const FORMAT_PCM = 1;
const FORMAT_FLOAT = 3;
const FORMAT_EXTENSIBLE = 0xfffe;

const readAt = async (fh: FileHandle, length: number, position: number): Promise<Buffer> => {
  const buf = Buffer.allocUnsafe(length);
  let got = 0;
  while (got < length) {
    const {bytesRead} = await fh.read(buf, got, length - got, position + got);
    if (!bytesRead) break;
    got += bytesRead;
  }
  return got === length ? buf : buf.subarray(0, got);
};

/** The format and the place of the frames of an open WAV file; throws a WavError for any other file. */
const parseHeader = async (fh: FileHandle, file: string, size: number): Promise<WavInfo> => {
  const head = await readAt(fh, 12, 0);
  if (head.length < 12 || head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') throw new WavError(file, 'not a RIFF/WAVE file');
  let fmt: {tag: number; channels: number; rate: number; align: number; bits: number} | null = null;
  // Chunks in file order; whatever is not the format or the data (metadata, a fact chunk) is skipped.
  for (let pos = 12; pos + 8 <= size; ) {
    const ch = await readAt(fh, 8, pos);
    if (ch.length < 8) break;
    const id = ch.toString('ascii', 0, 4);
    const len = ch.readUInt32LE(4);
    if (id === 'fmt ') {
      const body = await readAt(fh, Math.min(len, 40), pos + 8);
      if (body.length < 16) throw new WavError(file, 'a format chunk that is too short');
      let tag = body.readUInt16LE(0);
      // The extensible form keeps the real format in the first bytes of its sub-format.
      if (tag === FORMAT_EXTENSIBLE) {
        if (body.length < 26) throw new WavError(file, 'an extensible format chunk that is too short');
        tag = body.readUInt16LE(24);
      }
      fmt = {tag, channels: body.readUInt16LE(2), rate: body.readUInt32LE(4), align: body.readUInt16LE(12), bits: body.readUInt16LE(14)};
    } else if (id === 'data') {
      if (!fmt) throw new WavError(file, 'the data comes before the format');
      const encoding: SampleEncoding | null = fmt.tag === FORMAT_PCM && fmt.bits === 16 ? 's16' : fmt.tag === FORMAT_PCM && fmt.bits === 24 ? 's24' : fmt.tag === FORMAT_FLOAT && fmt.bits === 32 ? 'f32' : null;
      const found = `${fmt.rate} Hz, ${fmt.channels} channel${fmt.channels === 1 ? '' : 's'}, format ${fmt.tag}, ${fmt.bits} bit`;
      if (!encoding || fmt.rate !== MIX_RATE || (fmt.channels !== 1 && fmt.channels !== 2) || fmt.align !== fmt.channels * BYTES[encoding]) throw new WavError(file, found);
      const dataOffset = pos + 8;
      // A writer that could not seek back leaves the length at 0 or all ones: the data then runs to the end of the file.
      const bytes = len === 0 || len === 0xffffffff ? size - dataOffset : Math.min(len, size - dataOffset);
      return {frames: Math.floor(Math.max(0, bytes) / fmt.align), channels: fmt.channels, encoding, sampleRate: fmt.rate, dataOffset};
    }
    pos += 8 + len + (len % 2);
  }
  throw new WavError(file, fmt ? 'no data chunk' : 'no format chunk');
};

// ---------------------------------------------------------------- open files

type Open = {file: string; fh: FileHandle; info: WavInfo; dev: number; ino: number; size: number; mtimeMs: number; busy: number; used: number; stale: boolean};

const open = new Map<string, Open>();
const opening = new Map<string, Promise<Open>>();
let clock = 0;

const sameFile = (o: Open, st: Stats) => o.dev === st.dev && o.ino === st.ino && o.size === st.size && o.mtimeMs === st.mtimeMs;

const closeEntry = (o: Open, why: string) => {
  if (open.get(o.file) === o) open.delete(o.file);
  // A read still running keeps its descriptor; it is closed when that read ends.
  if (o.busy > 0) {
    o.stale = true;
    return;
  }
  log('debug', 'audio.wav', 'closing a stored audio file', {file: o.file, why});
  void o.fh.close().catch((e) => log('warn', 'audio.wav', 'could not close a stored audio file', {file: o.file}, e));
};

const evict = () => {
  if (open.size <= MAX_OPEN) return;
  const idle = [...open.values()].filter((o) => o.busy === 0).sort((a, b) => a.used - b.used);
  for (const o of idle) {
    if (open.size <= MAX_OPEN) break;
    closeEntry(o, 'least recently used');
  }
};

const openFile = async (file: string): Promise<Open> => {
  let fh: FileHandle;
  try {
    fh = await fs.open(file, 'r');
  } catch (e) {
    log('error', 'audio.wav', 'cannot open a stored audio file', {file}, e);
    throw e;
  }
  try {
    // The descriptor decides which file this is, not the path it was opened by.
    const own = await fh.stat();
    const info = await parseHeader(fh, file, own.size);
    log('debug', 'audio.wav', 'stored audio file opened', {file, frames: info.frames, channels: info.channels, encoding: info.encoding, open: open.size + 1});
    return {file, fh, info, dev: own.dev, ino: own.ino, size: own.size, mtimeMs: own.mtimeMs, busy: 0, used: ++clock, stale: false};
  } catch (e) {
    await fh.close().catch(() => undefined);
    if (e instanceof WavError) log('error', 'audio.wav', 'a stored audio file is not in the stored format', {file, found: e.found});
    else log('error', 'audio.wav', 'cannot read the header of a stored audio file', {file}, e);
    throw e;
  }
};

/** Runs `fn` with the open file at `file`, which is the file that is at that path now. */
const withFile = async <T>(file: string, fn: (o: Open) => Promise<T>): Promise<T> => {
  let st: Stats;
  try {
    st = await fs.stat(file);
  } catch (e) {
    const known = open.get(file);
    if (known) closeEntry(known, 'the file is gone');
    throw e;
  }
  let o = open.get(file);
  if (o && !sameFile(o, st)) {
    closeEntry(o, 'another file is at this path now');
    o = undefined;
  }
  if (!o) {
    let job = opening.get(file);
    if (!job) {
      job = openFile(file).finally(() => opening.delete(file));
      opening.set(file, job);
    }
    o = await job;
    // It is the file that was at the path when it was opened; should yet another have taken the
    // path since, the next use finds out.
    if (!open.has(file)) open.set(file, o);
  }
  o.busy++;
  o.used = ++clock;
  evict();
  try {
    return await fn(o);
  } finally {
    o.busy--;
    if (o.busy === 0 && (o.stale || open.get(file) !== o)) closeEntry(o, 'no longer the file at its path');
    evict();
  }
};

/** What the file at `file` holds. Throws a WavError (logged) when it is not a stored-audio WAV. */
export const readWavInfo = (file: string): Promise<WavInfo> => withFile(file, async (o) => ({...o.info}));

/** What identifies the file now at `file`: it changes when another file takes the path. */
export const wavIdentity = (file: string): Promise<string> => withFile(file, async (o) => `${o.dev}:${o.ino}:${o.size}:${o.mtimeMs}`);

const decode = (bytes: Buffer, encoding: SampleEncoding, out: Float32Array) => {
  const n = out.length;
  if (encoding === 's16') for (let i = 0; i < n; i++) out[i] = bytes.readInt16LE(2 * i) / 32768;
  else if (encoding === 's24') for (let i = 0; i < n; i++) out[i] = bytes.readIntLE(3 * i, 3) / 8388608;
  else for (let i = 0; i < n; i++) out[i] = bytes.readFloatLE(4 * i);
};

/**
 * `n` frames of the file from frame `from`, interleaved with the file's own channel count, as
 * floats (an integer sample v is v / 2^15 or v / 2^23). Shorter than `n` only at the end of the
 * file; empty past it.
 */
export const readFrames = async (file: string, from: number, n: number): Promise<Float32Array> => {
  if (!Number.isInteger(from) || from < 0 || !Number.isInteger(n) || n < 0) throw new RangeError(`cannot read ${n} frames from frame ${from}`);
  return withFile(file, async (o) => {
    const {info} = o;
    const count = Math.max(0, Math.min(n, info.frames - from));
    const out = new Float32Array(count * info.channels);
    if (!count) return out;
    const width = BYTES[info.encoding] * info.channels;
    const bytes = await readAt(o.fh, count * width, info.dataOffset + from * width);
    if (bytes.length < count * width) {
      // The file is shorter than its header said when it was opened; what is missing stays silent.
      log('error', 'audio.wav', 'short read from a stored audio file; the missing frames are silent', {file, from, frames: count, bytesWanted: count * width, bytesRead: bytes.length});
      decode(bytes, info.encoding, out.subarray(0, Math.floor(bytes.length / BYTES[info.encoding])));
      return out;
    }
    decode(bytes, info.encoding, out);
    return out;
  });
};

/** Closes what is kept open of `file`. Whoever renames, replaces or removes a stored file says so
 * here; reads would notice on their own, this only frees the descriptor at once. */
export const forgetWav = (file: string): void => {
  const o = open.get(file);
  if (o) closeEntry(o, 'forgotten');
};

/** Closes every file kept open under `dir` (a project that is going away). */
export const forgetWavsUnder = (dir: string): void => {
  const prefix = dir.endsWith(path.sep) ? dir : dir + path.sep;
  for (const o of [...open.values()]) if (o.file.startsWith(prefix)) closeEntry(o, 'its project is forgotten');
};

/** How many files are kept open now. */
export const openWavCount = (): number => open.size;

// ---------------------------------------------------------------- content

/** First 16 hex digits of the SHA-256 of a file: what identifies the content of a stored sample. */
export const fileHash = (file: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex').slice(0, 16)));
  });

/** A peak as one byte: −0.5 dB steps below full scale, 255 for silence. */
export const peakByte = (peak: number): number => (peak > 0 ? Math.min(255, Math.max(0, Math.round(-40 * Math.log10(peak)))) : 255);

/**
 * The waveform of a file: PEAK_RATE values per second, each the largest |sample| over the
 * channels in its stretch of the file, coded by peakByte. Reads the file once, a second at a time.
 */
export const wavPeaks = async (file: string): Promise<Uint8Array> => {
  const info = await readWavInfo(file);
  const bucket = info.sampleRate / PEAK_RATE;
  const out = new Uint8Array(Math.ceil(info.frames / bucket));
  for (let from = 0; from < info.frames; from += info.sampleRate) {
    const block = await readFrames(file, from, info.sampleRate);
    const frames = block.length / info.channels;
    for (let b = 0; b * bucket < frames; b++) {
      let peak = 0;
      const end = Math.min(frames, (b + 1) * bucket) * info.channels;
      for (let i = b * bucket * info.channels; i < end; i++) {
        const a = block[i] < 0 ? -block[i] : block[i];
        if (a > peak) peak = a;
      }
      out[from / bucket + b] = peakByte(peak);
    }
  }
  return out;
};
