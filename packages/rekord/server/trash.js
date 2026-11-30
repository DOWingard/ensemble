// Reversible deletes in a project's sample folder. A deleted sample or folder is moved whole into
// <project>/.trash/<token>/payload (one rename), with <token>/meta.json saying where it came from:
//   {"path": "sfx/whoosh.wav", "kind": "file" | "dir", "at": "<ISO time>"}
// The page undoes a delete by restoring its token; a discard puts back what the journal says was
// deleted since the last save. Which entries may go, and when, is decided by the project store.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { logger } from './log.js';
import { samplePathProblem, BAD_PATH_MESSAGE } from '../public/js/format.js';

const log = logger('trash');
export const TRASH_DIR = '.trash';
export const TOKEN_RE = /^[a-z0-9]+-[a-f0-9]{8}$/;
const META = 'meta.json';
const PAYLOAD = 'payload';

const httpError = (status, message, code) => Object.assign(new Error(message), { status, ...(code ? { detail: { code } } : {}) });

/** A new trash token: `<base36 ms>-<8 hex>`. */
export const newToken = () => `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;

export function checkToken(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw httpError(400, 'invalid trash token', 'bad-token');
  return token;
}

const entryDir = (projectDir, token) => path.join(projectDir, TRASH_DIR, token);

/** The .wav files at or under `abs`, as sample paths below `rel` (dot entries and links skipped). */
export function wavsUnder(abs, rel) {
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return [];
  }
  if (st.isFile()) return /\.wav$/i.test(abs) ? [rel] : [];
  if (!st.isDirectory()) return [];
  const out = [];
  for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
    if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue;
    out.push(...wavsUnder(path.join(abs, ent.name), rel ? `${rel}/${ent.name}` : ent.name));
  }
  return out;
}

/** What a trash entry holds, or null when its meta file is missing or not one of ours. */
export function readMeta(projectDir, token) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(entryDir(projectDir, token), META), 'utf8'));
    if (m && (m.kind === 'file' || m.kind === 'dir') && samplePathProblem(m.path, { kind: m.kind }) === null) return { path: m.path, kind: m.kind, at: String(m.at ?? '') };
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn('unreadable trash entry', { err, token });
  }
  return null;
}

/**
 * Move samples/<rel> (a file or a folder) into the trash. `token` reuses a known token (an undone
 * delete deleted again); its entry must hold no payload. `before` runs once every check passed,
 * before the disk is touched. Returns the token, what was deleted and every sample file it took.
 * @param {{token?: string | null, before?: (info: {token: string, kind: 'file' | 'dir'}) => void}} [o]
 * @returns {{ token: string, kind: 'file' | 'dir', files: string[] }}
 */
export function trashPath(projectDir, samplesDir, rel, { token = null, before } = {}) {
  const badPath = () => httpError(400, BAD_PATH_MESSAGE, 'bad-path');
  if (samplePathProblem(rel, { kind: 'any' }) !== null) throw badPath();
  const abs = path.join(samplesDir, ...rel.split('/'));
  let st = null;
  try {
    st = fs.lstatSync(abs);
  } catch {
    // missing: answered below
  }
  if (!st || (!st.isFile() && !st.isDirectory())) throw httpError(404, `“${rel}” is not in this project's samples`, 'no-such-sample');
  const kind = st.isDirectory() ? 'dir' : 'file';
  if (samplePathProblem(rel, { kind }) !== null) throw badPath();
  const t = token === null ? newToken() : checkToken(token);
  const dir = entryDir(projectDir, t);
  if (fs.existsSync(path.join(dir, PAYLOAD))) throw httpError(409, 'that trash entry is still in use', 'trash-busy');
  const files = wavsUnder(abs, rel);
  before?.({ token: t, kind });
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, META), JSON.stringify({ path: rel, kind, at: new Date().toISOString() }));
    fs.renameSync(abs, path.join(dir, PAYLOAD));
  } catch (err) {
    log.error('could not move into the trash', { err, path: rel, kind, token: t });
    if (!fs.existsSync(path.join(dir, PAYLOAD))) fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  log.info('moved to trash', { path: rel, kind, token: t, files: files.length });
  return { token: t, kind, files };
}

/**
 * Put a trash entry back where it came from. Refused when that place is taken or its folder is
 * gone. `before` runs once every check passed. The entry is removed once its payload is back.
 * @param {{before?: (info: {path: string, kind: 'file' | 'dir'}) => void}} [o]
 * @returns {{ path: string, kind: 'file' | 'dir', files: string[] }}
 */
export function restoreToken(projectDir, samplesDir, token, { before } = {}) {
  checkToken(token);
  const meta = readMeta(projectDir, token);
  const payload = path.join(entryDir(projectDir, token), PAYLOAD);
  if (!meta || !fs.existsSync(payload)) throw httpError(404, 'That sample is no longer in the trash', 'gone');
  const to = path.join(samplesDir, ...meta.path.split('/'));
  const name = meta.path.split('/').pop();
  if (fs.existsSync(to)) throw httpError(409, `A sample or folder called “${name}” already exists here`, 'exists');
  if (!fs.existsSync(path.dirname(to))) throw httpError(409, `The folder “${path.posix.dirname(meta.path)}” no longer exists`, 'no-such-folder');
  before?.({ path: meta.path, kind: meta.kind });
  try {
    fs.renameSync(payload, to);
  } catch (err) {
    log.error('could not restore from the trash', { err, path: meta.path, token });
    throw err;
  }
  fs.rmSync(entryDir(projectDir, token), { recursive: true, force: true });
  const files = wavsUnder(to, meta.path);
  log.info('restored from trash', { path: meta.path, kind: meta.kind, token, files: files.length });
  return { path: meta.path, kind: meta.kind, files };
}

/** Delete one trash entry for good. Returns whether there was one. */
export function purgeToken(projectDir, token) {
  checkToken(token);
  const dir = entryDir(projectDir, token);
  if (!fs.existsSync(dir)) return false;
  const meta = readMeta(projectDir, token);
  fs.rmSync(dir, { recursive: true, force: true });
  log.info('purged from trash', { path: meta?.path ?? null, kind: meta?.kind ?? null, token });
  return true;
}

/** The entries of the trash with what each holds. Entries that are not ours are left alone. */
export function listTrash(projectDir) {
  const dir = path.join(projectDir, TRASH_DIR);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn('could not read the trash', { err, dir });
    return [];
  }
  const out = [];
  for (const token of names) {
    const meta = TOKEN_RE.test(token) ? readMeta(projectDir, token) : null;
    if (meta) out.push({ token, ...meta, payload: fs.existsSync(path.join(dir, token, PAYLOAD)) });
    else log.warn('ignoring a foreign entry in the trash', { dir, name: token });
  }
  return out;
}

/** Remove the whole trash. Returns how many entries it held. */
export function emptyTrash(projectDir) {
  const dir = path.join(projectDir, TRASH_DIR);
  if (!fs.existsSync(dir)) return 0;
  let n = 0;
  try {
    n = fs.readdirSync(dir).length;
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    log.error('could not empty the trash', { err, dir });
    throw err;
  }
  if (n) log.info('emptied the trash', { projectDir, entries: n });
  return n;
}
