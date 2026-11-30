// Importing audio files dropped from the desktop into the open project's samples. Every file is
// decoded here, in the page, to 48 kHz and sent to the server as 24-bit PCM WAV, so whatever the
// source format was the project only ever holds one kind of sample. A dropped folder brings its
// sub-folders along. Imports are not undo steps: like takes they are unsaved until Save, and a
// discard removes them.
//
// The top half of this module is pure (what counts as audio, names, the folders to make, the
// closing message) and is tested under Node; the bottom half reads the drop, decodes and uploads.
import { logger } from './log.js';
import { sanitiseName, segmentProblem, samplePathProblem, MAX_FOLDER_DEPTH } from './format.js';
import { wavHeader24, encodePcm24Parts, DEFAULT_CHUNK_FRAMES } from './wav.js';

export { sanitiseName };

const log = logger('import');

/** File name extensions taken as audio; a file with an `audio/*` type is taken too. */
export const IMPORT_EXT = ['wav', 'wave', 'flac', 'mp3', 'ogg', 'oga', 'opus', 'm4a', 'mp4', 'aac', 'webm'];
/** Largest source file read: 1 GiB. */
export const MAX_SOURCE_BYTES = 2 ** 30;
/** Longest sample: 60 minutes. */
export const MAX_SECONDS = 3600;
/** Most files taken from one drop. */
export const MAX_DROP_FILES = 500;
export const IMPORT_RATE = 48000;
/** Names listed in the closing message before it says "and N more". */
const LISTED = 5;

// ---------------------------------------------------------------- pure

/** Whether a dropped file is audio, by its name's extension or its type. */
export function isAudioFile(file) {
  const name = String(file?.name ?? '');
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  if (IMPORT_EXT.includes(ext)) return true;
  return typeof file?.type === 'string' && file.type.toLowerCase().startsWith('audio/');
}

/**
 * Split what was dropped into the audio files to import and the rest. An entry is a file
 * (`{name, type}`) or a record holding one (`{file, dir}`); the order is kept.
 * @returns {{ audio: object[], skipped: object[] }}
 */
export function pickAudio(entries) {
  const audio = [];
  const skipped = [];
  for (const e of entries ?? []) (isAudioFile(e?.file ?? e) ? audio : skipped).push(e);
  return { audio, skipped };
}

/**
 * The sample folder name for a dropped folder: characters a name cannot hold replaced by "_",
 * spaces and dots trimmed, at most 80 characters. Null for a hidden folder (its name starts with
 * a dot) and for a name with nothing usable in it: such folders are not imported.
 */
export function folderName(original) {
  const raw = String(original ?? '');
  if (raw.startsWith('.')) return null;
  const name = raw
    .replace(/[\u0000-\u001f\u007f/\\]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[ .]+|[ .]+$/g, '')
    .slice(0, 80)
    .replace(/[ .]+$/, '');
  return name && segmentProblem(name) === null ? name : null;
}

/**
 * The folders to make before files go into `dirs`: every folder on the way from `base` (which
 * exists) down to each of them, parents before children, each once.
 * @param {string[]} dirs target folders of the files ('' is the top level)
 * @param {string} base the folder the drop landed on
 */
export function foldersFor(dirs, base = '') {
  const out = [];
  const seen = new Set();
  const prefix = base ? `${base}/` : '';
  for (const dir of dirs) {
    if (dir === base || !dir.startsWith(prefix)) continue;
    const segs = dir.slice(prefix.length).split('/');
    let at = base;
    for (const s of segs) {
      at = at ? `${at}/${s}` : s;
      if (seen.has(at)) continue;
      seen.add(at);
      out.push(at);
    }
  }
  return out.sort((a, b) => a.split('/').length - b.split('/').length);
}

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const listed = (names) => (names.length > LISTED ? `${names.slice(0, LISTED).join(', ')} and ${names.length - LISTED} more` : names.join(', '));

/**
 * What to tell the user when an import ended.
 * @param {{ imported: number, into?: string, failed?: {name: string, why: string}[], lowered?: {name: string, db: number}[], skipped?: number, unread?: number, truncated?: boolean }} r
 *   `into` is the name of the folder dropped on ('' for the top level); `skipped` counts files that
 *   are not audio, `unread` dropped files and folders that could not be read at all.
 * @returns {{ text: string, kind: 'ok' | 'error' }}
 */
export function importSummary({ imported, into = '', failed = [], lowered = [], skipped = 0, unread = 0, truncated = false }) {
  let text;
  if (imported > 0) text = `Imported ${count(imported, 'sample')}${into ? ` into “${into}”` : ''}.`;
  else if (!failed.length && skipped > 0) text = skipped === 1 ? 'Nothing imported: the dropped file is not audio.' : `Nothing imported: none of the ${skipped} dropped files is audio.`;
  else text = 'Nothing imported.';
  if (failed.length) text += ` ${failed.length} could not be imported: ${listed(failed.map((f) => `${f.name} (${f.why})`))}.`;
  for (const l of lowered.slice(0, LISTED)) text += ` ${l.name} was lowered by ${l.db.toFixed(1)} dB so it does not clip.`;
  if (lowered.length > LISTED) text += ` ${lowered.length - LISTED} more were lowered so they do not clip.`;
  if (skipped > 0 && (imported > 0 || failed.length)) text += ` ${skipped === 1 ? '1 file that is not audio was' : `${skipped} files that are not audio were`} skipped.`;
  if (unread > 0) text += ` ${unread === 1 ? '1 dropped item' : `${unread} dropped items`} could not be read.`;
  if (truncated) text += ` Only the first ${MAX_DROP_FILES} files were taken.`;
  return { text, kind: imported > 0 && !failed.length ? 'ok' : 'error' };
}

// ---------------------------------------------------------------- reading the drop

/**
 * Take what a drop carries. This must run inside the drop event: the browser forgets the items
 * as soon as the handler returns. Folders come as entries; where the browser has no entries, only
 * the files are taken.
 * @returns {{ entries: object[], files: File[] }}
 */
export function collectDropped(dataTransfer) {
  const entries = [];
  const files = [];
  const items = Array.from(dataTransfer?.items ?? []).filter((it) => it.kind === 'file');
  if (items.length && typeof items[0].webkitGetAsEntry === 'function') {
    for (const it of items) {
      const entry = it.webkitGetAsEntry();
      if (entry) entries.push(entry);
      else {
        const f = it.getAsFile();
        if (f) files.push(f);
      }
    }
  } else files.push(...Array.from(dataTransfer?.files ?? []));
  return { entries, files };
}

const entryFile = (entry) => new Promise((resolve, reject) => entry.file(resolve, reject));

/** Every child of a dropped folder; the browser hands them out in batches. */
async function childrenOf(entry) {
  const reader = entry.createReader();
  const out = [];
  for (;;) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) return out;
    out.push(...batch);
  }
}

/**
 * Walk what was dropped into a flat list of files, each with the sample folder it goes to.
 * Folders are walked to the depth sample folders may nest; hidden folders are left out.
 * @param {{ entries: object[], files: File[] }} dropped
 * @param {string} base the sample folder the drop landed on ('' is the top level)
 * @returns {Promise<{ items: {file: File, dir: string}[], truncated: boolean, unread: number }>}
 *   `unread` counts files and folders that could not be read or lie too deep.
 */
export async function readDropped(dropped, base = '') {
  const out = { items: dropped.files.map((file) => ({ file, dir: base })), truncated: false, unread: 0 };
  const walk = async (entry, dir) => {
    if (out.items.length >= MAX_DROP_FILES) {
      out.truncated = true;
      return;
    }
    try {
      if (entry.isFile) {
        out.items.push({ file: await entryFile(entry), dir });
        return;
      }
      if (!entry.isDirectory) return;
      const name = folderName(entry.name);
      const sub = name ? (dir ? `${dir}/${name}` : name) : null;
      if (!sub || samplePathProblem(sub, { kind: 'dir' }) !== null || sub.split('/').length > MAX_FOLDER_DEPTH) {
        out.unread++;
        log.warn('a dropped folder is not imported', { name: String(entry.name).slice(0, 120), hidden: !name });
        return;
      }
      for (const child of await childrenOf(entry)) await walk(child, sub);
    } catch (err) {
      out.unread++;
      log.warn('a dropped entry could not be read', { err, name: String(entry?.name).slice(0, 120) });
    }
  };
  for (const entry of dropped.entries) await walk(entry, base);
  return out;
}

// ---------------------------------------------------------------- decoding

/** An import failure with the words shown to the user after the file's name. */
const refuse = (why, cause) => Object.assign(new Error(why), { why, cause });
const breathe = () => (typeof globalThis.scheduler?.yield === 'function' ? globalThis.scheduler.yield() : new Promise((resolve) => setTimeout(resolve, 0)));

/**
 * Decode an audio file and encode it as a 48 kHz 24-bit WAV, mono or stereo. More than two
 * channels are mixed down to stereo; audio that peaks above full scale is lowered to fit.
 * @param {File} file
 * @returns {Promise<{ blob: Blob, seconds: number, channels: number, loweredDb: number }>}
 *   Rejects with an Error whose `why` is the reason to show (`this audio format cannot be read`, …).
 */
export async function decodeToWav(file) {
  if (file.size > MAX_SOURCE_BYTES) throw refuse('larger than 1 GB');
  let data;
  try {
    data = await file.arrayBuffer();
  } catch (err) {
    throw refuse('the file could not be read', err);
  }
  let buffer;
  try {
    // Decoding resamples to the context's rate.
    buffer = await new OfflineAudioContext(1, 1, IMPORT_RATE).decodeAudioData(data);
  } catch (err) {
    throw refuse('this audio format cannot be read', err);
  }
  data = null;
  if (!buffer.length) throw refuse('no audio in it');
  if (buffer.duration > MAX_SECONDS) throw refuse('longer than 60 minutes');
  try {
    if (buffer.numberOfChannels > 2) {
      const ctx = new OfflineAudioContext(2, buffer.length, IMPORT_RATE);
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(ctx.destination);
      src.start();
      buffer = await ctx.startRendering();
    }
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
    let peak = 0;
    for (const d of channels) {
      for (let i = 0; i < d.length; i++) {
        const v = d[i] < 0 ? -d[i] : d[i];
        if (v > peak) peak = v;
      }
    }
    const scale = peak > 1 ? 1 / peak : 1;
    const parts = [wavHeader24(buffer.length, channels.length, IMPORT_RATE)];
    // Ten seconds at a time, with a pause between, so a long file does not freeze the page.
    for (let start = 0; start < buffer.length; start += DEFAULT_CHUNK_FRAMES) {
      const n = Math.min(DEFAULT_CHUNK_FRAMES, buffer.length - start);
      parts.push(...encodePcm24Parts(channels.map((c) => c.subarray(start, start + n)), { scale, chunkFrames: n }).parts);
      await breathe();
    }
    return { blob: new Blob(parts, { type: 'audio/wav' }), seconds: buffer.duration, channels: channels.length, loweredDb: peak > 1 ? 20 * Math.log10(peak) : 0 };
  } catch (err) {
    if (err.why) throw err;
    throw refuse('it could not be converted (not enough memory?)', err);
  }
}

// ---------------------------------------------------------------- the import itself

/** Runs imports one after another; a drop made while one runs waits behind it. */
export class Importer {
  /** @param {{ app: object, onStart?: (dir: string) => void }} o `onStart` is told the folder a drop goes to. */
  constructor({ app, onStart }) {
    this.app = app;
    this.onStart = onStart;
    this.queue = [];
    this.running = false;
  }

  /**
   * Import what was dropped onto sample folder `base`.
   * @param {{ entries: object[], files: File[] }} dropped from collectDropped
   */
  add(dropped, base = '') {
    if (!dropped.entries.length && !dropped.files.length) return;
    this.queue.push({ dropped, base });
    log.info('import queued', { base, entries: dropped.entries.length, files: dropped.files.length, waiting: this.queue.length - 1 });
    if (!this.running) this.drain();
  }

  async drain() {
    this.running = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift();
        try {
          await this.run(job);
        } catch (err) {
          log.error('import failed', { err, base: job.base });
          this.app.toast(`The import failed: ${err.message}`, 'error', 8000);
        }
      }
    } finally {
      this.running = false;
      this.app.setImporting(null);
    }
  }

  async run({ dropped, base }) {
    const { app } = this;
    const t0 = performance.now();
    // From here until the end nothing may leave or rewind the project: files are on their way into it.
    app.setImporting({ done: 0, total: 0, name: '' });
    const read = await readDropped(dropped, base);
    const { audio, skipped } = pickAudio(read.items);
    const failed = [];
    const lowered = [];
    let imported = 0;
    if (audio.length) this.onStart?.(base);
    for (const dir of foldersFor(audio.map((a) => a.dir), base)) {
      try {
        await app.api('POST', app.withProject('/api/samples/mkdir'), { dir });
      } catch (err) {
        // A folder of that name is already there: the files join it. Anything else shows per file below.
        if (err.detail?.code !== 'exists') log.warn('could not make a folder for the import', { err, dir });
      }
    }
    for (let i = 0; i < audio.length; i++) {
      const { file, dir } = audio[i];
      app.setImporting({ done: i, total: audio.length, name: file.name });
      try {
        const wav = await decodeToWav(file);
        const res = await app.api('POST', app.withProject(`/api/samples/import?${new URLSearchParams({ dir, name: file.name })}`), wav.blob);
        imported++;
        if (wav.loweredDb >= 0.05) lowered.push({ name: file.name, db: wav.loweredDb });
        log.info('sample imported', { file: res.file, seconds: Math.round(wav.seconds * 1000) / 1000, channels: wav.channels, loweredDb: Math.round(wav.loweredDb * 100) / 100 });
      } catch (err) {
        const why = err.why ?? err.message;
        failed.push({ name: file.name, why });
        log.warn('a file was not imported', { name: file.name, size: file.size, type: file.type, why, cause: err.cause instanceof Error ? err.cause.message : undefined, code: err.detail?.code });
        if (err.detail?.code === 'stale-project') {
          // Another project is open on the server: nothing more of this drop belongs anywhere.
          for (const rest of audio.slice(i + 1)) failed.push({ name: rest.file.name, why });
          break;
        }
      }
    }
    const summary = importSummary({ imported, into: base.slice(base.lastIndexOf('/') + 1), failed, lowered, skipped: skipped.length, unread: read.unread, truncated: read.truncated });
    log.info('import finished', { base, imported, failed: failed.length, skipped: skipped.length, unread: read.unread, truncated: read.truncated, ms: Math.round(performance.now() - t0) });
    if (!this.queue.length) app.setImporting(null);
    app.status(summary.text);
    app.toast(summary.text, summary.kind, summary.kind === 'ok' && !lowered.length ? 5000 : 12_000);
    await app.refreshSamples();
  }
}
