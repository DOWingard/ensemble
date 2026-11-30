// The sample folder of a project: <project>/samples/, with real sub-folders. Takes are written at
// the top level; imports land in the folder they were dropped on. This module knows the path
// rules, lists the tree (with a cache of WAV headers), receives uploads and makes, moves and
// places files on disk. Which project, the journal and the arrangement are the project store's.
//
// Operations that change the disk take a `before` callback, run after every check passed and
// before anything is touched, so the store can write its journal first.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { logger } from './log.js';
import { checkImportHeader, readWavInfo, repairIfNeeded } from './wav.js';
import { wavsUnder } from './trash.js';
import { samplePathProblem, sanitiseName, BAD_PATH_MESSAGE, MAX_FOLDER_DEPTH } from '../public/js/format.js';

export { sanitiseName };

const log = logger('samples');
/** Largest upload accepted: a 60-minute stereo 48 kHz 24-bit sample is about 1.04 GB. */
export const MAX_IMPORT_BYTES = 1.5 * 1024 ** 3;
export const PART_RE = /^\.import-[0-9a-f]{16}\.part$/;
const LISTING_WARN = 2000;

const httpError = (status, message, code, extra = {}) => Object.assign(new Error(message), { status, detail: { code, ...extra } });
const existsError = (rel) => httpError(409, `A sample or folder called “${rel.split('/').pop()}” already exists here`, 'exists');

/** The absolute path of a sample path (already checked). */
export const sampleAbs = (samplesDir, rel) => (rel ? path.join(samplesDir, ...rel.split('/')) : samplesDir);

/** Throws 400 'bad-path' unless `rel` is a valid sample path of that kind. */
export function checkPath(rel, kind = 'file', { root = false } = {}) {
  const why = samplePathProblem(rel, { kind, root });
  if (why) {
    log.warn('refused a sample path', { path: typeof rel === 'string' ? rel.slice(0, 600) : rel, kind, why });
    throw httpError(400, BAD_PATH_MESSAGE, 'bad-path', { why });
  }
  return rel;
}

/** `name` in folder `dirAbs`, or `<stem>_2.wav`, `<stem>_3.wav`, … the first that no file or folder has. */
export function uniqueName(dirAbs, name) {
  const stem = name.replace(/\.wav$/i, '');
  let out = name;
  for (let n = 2; fs.existsSync(path.join(dirAbs, out)); n++) out = `${stem}_${n}.wav`;
  return out;
}

const statOrNull = (abs) => {
  try {
    return fs.lstatSync(abs);
  } catch {
    return null;
  }
};

/** Whether `rel` is an existing folder of the sample tree ('' is the top level). */
export function folderExists(samplesDir, rel) {
  const st = statOrNull(sampleAbs(samplesDir, rel));
  return Boolean(st?.isDirectory());
}

// ---------------------------------------------------------------- listing

/**
 * Lists sample trees. WAV headers are read once per file and kept while the file's size and
 * modification time stay the same.
 */
export class SampleIndex {
  constructor() {
    this.cache = new Map();
  }

  /**
   * Every folder (empty ones too) and every .wav file under `samplesDir`, newest file first.
   * Dot entries (half-received imports among them), links and names the rules refuse are left
   * out; so are the files in `skip` (a take still being written).
   * @returns {{ files: {file: string, duration: number, channels: number, rate: number, bits: number, size: number, mtime: number}[], dirs: string[] }}
   */
  list(samplesDir, { skip = new Set() } = {}) {
    const t0 = performance.now();
    const files = [];
    const dirs = [];
    const seen = new Set();
    const walk = (abs, rel, depth) => {
      let ents;
      try {
        ents = fs.readdirSync(abs, { withFileTypes: true });
      } catch (err) {
        if (err.code !== 'ENOENT') log.error('could not list a sample folder', { err, path: abs });
        return;
      }
      for (const ent of ents) {
        if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue;
        const r = rel ? `${rel}/${ent.name}` : ent.name;
        const full = path.join(abs, ent.name);
        if (ent.isDirectory()) {
          if (depth >= MAX_FOLDER_DEPTH || samplePathProblem(r, { kind: 'dir' })) {
            log.debug('folder left out of the listing', { path: r });
            continue;
          }
          dirs.push(r);
          walk(full, r, depth + 1);
        } else if (ent.isFile() && /\.wav$/i.test(ent.name)) {
          if (skip.has(r) || samplePathProblem(r, { kind: 'file' })) continue;
          const info = this.info(full);
          seen.add(full);
          if (!info) continue;
          files.push({ file: r, duration: info.duration, channels: info.channels, rate: info.rate, bits: info.bits, size: info.size, mtime: info.mtime });
        }
      }
    };
    walk(samplesDir, '', 0);
    for (const k of this.cache.keys()) if (k.startsWith(samplesDir + path.sep) && !seen.has(k)) this.cache.delete(k);
    files.sort((a, b) => b.mtime - a.mtime || a.file.localeCompare(b.file));
    dirs.sort((a, b) => a.localeCompare(b));
    const ms = Math.round(performance.now() - t0);
    log.debug('samples listed', { files: files.length, dirs: dirs.length, ms });
    if (files.length > LISTING_WARN) log.warn('a large sample folder: listings get slow', { files: files.length, ms });
    return { files, dirs };
  }

  /** Header facts of one file, from the cache when it has not changed; null when unreadable. */
  info(full) {
    let st;
    try {
      st = fs.statSync(full);
    } catch {
      return null;
    }
    const hit = this.cache.get(full);
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.info;
    const wav = readWavInfo(full);
    const info = wav ? { duration: wav.duration, channels: wav.channels, rate: wav.rate, bits: wav.bits, size: wav.fileSize, mtime: st.mtimeMs } : null;
    if (!info) log.warn('unreadable wav left out of the samples', { path: full });
    this.cache.set(full, { size: st.size, mtimeMs: st.mtimeMs, info });
    return info;
  }
}

// ---------------------------------------------------------------- folders and moves

/**
 * Make folder `dir` (its parent must exist).
 * @param {{before?: () => void}} [o]
 */
export function makeDir(samplesDir, dir, { before } = {}) {
  checkPath(dir, 'dir');
  const parent = path.posix.dirname(dir) === '.' ? '' : path.posix.dirname(dir);
  if (!folderExists(samplesDir, parent)) throw httpError(404, `The folder “${parent}” no longer exists`, 'no-such-folder');
  if (statOrNull(sampleAbs(samplesDir, dir))) throw existsError(dir);
  before?.();
  try {
    fs.mkdirSync(sampleAbs(samplesDir, dir));
  } catch (err) {
    log.error('could not make a sample folder', { err, path: dir });
    throw err;
  }
  log.info('sample folder made', { path: dir });
  return dir;
}

/**
 * Move or rename a sample or a folder. `to` is the full new path (a file keeps .wav). Answers
 * every sample file that moved, old and new path, so the page can follow them.
 * @param {{before?: (info: {kind: 'file' | 'dir'}) => void}} [o]
 * @returns {{ from: string, to: string, kind: 'file' | 'dir', moved: {from: string, to: string}[] }}
 */
export function moveSample(samplesDir, from, to, { before } = {}) {
  checkPath(from, 'any');
  const st = statOrNull(sampleAbs(samplesDir, from));
  if (!st || (!st.isFile() && !st.isDirectory())) throw httpError(404, `“${from}” is not in this project's samples`, 'no-such-sample');
  const kind = st.isDirectory() ? 'dir' : 'file';
  checkPath(from, kind);
  checkPath(to, kind);
  if (from === to) return { from, to, kind, moved: [] };
  if (kind === 'dir' && to.startsWith(`${from}/`)) throw httpError(409, 'A folder cannot be moved into itself', 'into-itself');
  const parent = path.posix.dirname(to) === '.' ? '' : path.posix.dirname(to);
  if (!folderExists(samplesDir, parent)) throw httpError(404, `The folder “${parent}” no longer exists`, 'no-such-folder');
  if (statOrNull(sampleAbs(samplesDir, to))) throw existsError(to);
  if (kind === 'dir' && to.split('/').length + depthBelow(sampleAbs(samplesDir, from)) > MAX_FOLDER_DEPTH) {
    throw httpError(400, `Folders cannot nest deeper than ${MAX_FOLDER_DEPTH} levels`, 'bad-path');
  }
  before?.({ kind });
  try {
    fs.renameSync(sampleAbs(samplesDir, from), sampleAbs(samplesDir, to));
  } catch (err) {
    log.error('could not move a sample', { err, from, to, kind });
    throw err;
  }
  const moved = kind === 'file' ? [{ from, to }] : wavsUnder(sampleAbs(samplesDir, to), to).map((f) => ({ from: from + f.slice(to.length), to: f }));
  log.info('sample moved', { from, to, kind, files: moved.length });
  return { from, to, kind, moved };
}

/** How many folder levels lie below `abs` (0 for a folder with no sub-folders). */
function depthBelow(abs) {
  let max = 0;
  for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
    if (ent.isDirectory() && !ent.isSymbolicLink() && !ent.name.startsWith('.')) max = Math.max(max, 1 + depthBelow(path.join(abs, ent.name)));
  }
  return max;
}

// ---------------------------------------------------------------- imports

/**
 * Receive an uploaded sample into `samplesDir/.import-<hex>.part`. The first 44 bytes must be the
 * canonical header of 48 kHz 24-bit PCM (checked before anything is written) and the body must
 * hold exactly the data the header declares. Anything else, a body over `limit` (by
 * Content-Length or by count) or a closed connection removes the part file; the remaining body
 * is drained so the refusal can be answered.
 * @param {import('node:stream').Readable & {headers: Record<string, string | undefined>}} req
 * @returns {Promise<{ tmp: string, channels: number, rate: number, bits: number, dataBytes: number, bytes: number }>}
 */
export function receiveImport(req, { samplesDir, limit = MAX_IMPORT_BYTES }) {
  const declared = Number(req.headers?.['content-length']);
  if (Number.isFinite(declared) && declared > limit) {
    req.resume();
    log.warn('upload refused: larger than the limit', { declared, limit });
    return Promise.reject(httpError(413, 'The file is larger than 1.5 GB', 'too-large'));
  }
  const tmp = path.join(samplesDir, `.import-${crypto.randomBytes(8).toString('hex')}.part`);
  return new Promise((resolve, reject) => {
    let out = null;
    let head = Buffer.alloc(0);
    let header = null;
    let received = 0;
    let settled = false;
    const cleanup = () => {
      const remove = () => fs.rm(tmp, { force: true }, (err) => err && log.error('could not remove a part file', { err, tmp }));
      if (out && !out.closed) out.destroy();
      if (out) out.once('close', remove);
      remove();
    };
    const fail = (err, why) => {
      if (settled) return;
      settled = true;
      req.off('data', onData);
      req.resume();
      cleanup();
      log.warn(`upload refused: ${why}`, { received, status: err.status });
      reject(err);
    };
    const onData = (chunk) => {
      received += chunk.length;
      if (received > limit) return fail(httpError(413, 'The file is larger than 1.5 GB', 'too-large'), 'over the limit while receiving');
      if (!header) {
        head = Buffer.concat([head, chunk]);
        if (head.length < 44) return;
        header = checkImportHeader(head.subarray(0, 44));
        if (!header) return fail(httpError(400, 'The upload is not a 48 kHz 24-bit WAV', 'not-wav'), 'not a 48 kHz 24-bit WAV header');
        if (44 + header.dataBytes > limit) return fail(httpError(413, 'The file is larger than 1.5 GB', 'too-large'), 'the header declares more than the limit');
        try {
          out = fs.createWriteStream(tmp, { flags: 'wx' });
        } catch (err) {
          return fail(Object.assign(err, { status: 500 }), 'the part file could not be made');
        }
        out.on('error', (err) => {
          log.error('writing an upload failed', { err, tmp });
          fail(Object.assign(err, { status: 500 }), 'the disk refused');
        });
        chunk = head;
        head = null;
      }
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => req.resume());
      }
    };
    let ended = false;
    req.on('data', onData);
    req.on('close', () => {
      if (!ended) fail(httpError(400, 'The upload was interrupted', 'aborted'), 'the connection closed early');
    });
    req.on('error', (err) => fail(Object.assign(err, { status: 400 }), 'the request failed'));
    req.on('end', () => {
      ended = true;
      if (settled) return;
      if (!header) return fail(httpError(400, 'The upload is not a 48 kHz 24-bit WAV', 'not-wav'), 'too short for a WAV header');
      if (received !== 44 + header.dataBytes) {
        return fail(httpError(400, 'The upload is not a 48 kHz 24-bit WAV', 'not-wav'), `the body holds ${received - 44} data bytes, the header says ${header.dataBytes}`);
      }
      out.end(() => {
        if (settled) return;
        settled = true;
        resolve({ tmp, ...header, bytes: received });
      });
    });
  });
}

/**
 * Give a received upload its place: a unique sample name from the original file name in folder
 * `dir` ('' is the top level). Answers the new sample path. The part file is removed on refusal.
 * @param {{before?: (rel: string) => void}} [o]
 */
export function placeImport(tmp, samplesDir, dir, original, { before } = {}) {
  try {
    checkPath(dir, 'dir', { root: true });
    if (!folderExists(samplesDir, dir)) throw httpError(404, `The folder “${dir}” no longer exists`, 'no-such-folder');
    const dirAbs = sampleAbs(samplesDir, dir);
    const name = uniqueName(dirAbs, sanitiseName(original));
    const rel = dir ? `${dir}/${name}` : name;
    checkPath(rel, 'file');
    before?.(rel);
    fs.renameSync(tmp, path.join(dirAbs, name));
    return rel;
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    if (!err.status) log.error('could not place an imported sample', { err, dir, original });
    throw err;
  }
}

/** Remove half-received uploads at the top of the sample folder. Returns how many there were. */
export function removeParts(samplesDir) {
  let n = 0;
  let names = [];
  try {
    names = fs.readdirSync(samplesDir);
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn('could not look for half-received uploads', { err, samplesDir });
    return 0;
  }
  for (const f of names) {
    if (!PART_RE.test(f)) continue;
    try {
      fs.rmSync(path.join(samplesDir, f), { force: true });
      n++;
    } catch (err) {
      log.error('could not remove a half-received upload', { err, file: f });
    }
  }
  if (n) log.info('removed half-received uploads', { samplesDir, files: n });
  return n;
}

/** Fix the header sizes of takes cut short by a crash: only top-level recording_*.wav files. */
export function repairTakes(samplesDir) {
  let names = [];
  try {
    names = fs.readdirSync(samplesDir);
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn('could not look for takes to repair', { err, samplesDir });
    return 0;
  }
  let n = 0;
  for (const f of names) {
    if (/^recording_.*\.wav$/i.test(f) && statOrNull(path.join(samplesDir, f))?.isFile() && repairIfNeeded(path.join(samplesDir, f))) n++;
  }
  return n;
}
