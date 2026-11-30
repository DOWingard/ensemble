// Per-project undo history, kept as plain files under <project>/.studio/history:
//
//   objects/<sha256>   file contents, stored once each
//   log.jsonl          one entry per line, append-only; the source of truth
//   head.json          path → {hash, size, mtimeMs} of the last recorded state; a cache of the log
//   pending.json       present only while an undo is rewriting the tree
//
// Every build and agent turn that changes files becomes one entry, so any change can be undone.
// Nothing is ever rewritten: an undo is itself an entry (a revert), and repeated undos walk further
// back through changes that are not yet undone. Undo works on whole files: it restores a file only
// when its content is exactly what the undone change left, and otherwise refuses without touching
// anything, so content that is not in the store is never overwritten.
import {createHash, randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {log} from './log';
import {EPISODES_DIR} from '../shared/episodes';
import {PROJECT_STACK_DOCS} from '../shared/stacks';

export const HISTORY_DIR = '.studio/history';
/** Larger files are left out of the history (and so out of undo). */
export const MAX_FILE_BYTES = 5 * 1024 * 1024;

// Top-level names that are not part of a project's history: secrets, notes, derived media, Studio's
// own state, build inputs the agent may not edit, the project's stored audio (samples are too
// large for it and keep their own record of what a save holds), the documents Studio
// regenerates on open (recording those would make an unrelated refresh conflict with an undo),
// and the episodes of the Channelverse (exported videos and their records: an undo of a change to
// the entries must never take an episode back, and a video is never read to be compared).
const EXCLUDED_TOP = new Set([
  '.env',
  'CONTEXT',
  'renders',
  'exports',
  EPISODES_DIR,
  '.studio',
  '.git',
  'node_modules',
  'project.json',
  'assets',
  'audio',
  'voice',
  'CLAUDE.md',
  ...PROJECT_STACK_DOCS,
  'CRAFT.md',
  'tsconfig.json',
  '.gitignore',
]);
const excludedAnywhere = (name: string) => name === 'node_modules' || name === '.git' || name === '.env' || name.startsWith('.tmp-');

// File timestamps are coarser than the clock: a file written twice within this window can keep the
// same size and mtime. A cached hash is trusted only when the file is older than the cache by more.
const RACY_MS = 50;

type Hash = string;
export type HistoryKind = 'root' | 'baseline' | 'change' | 'revert';
/** files: path → [content before, content after]; null means the file did not exist. */
export type HistoryEntry = {
  n: number;
  at: string;
  kind: HistoryKind;
  subject: string;
  files: Record<string, [Hash | null, Hash | null]>;
  /** For a revert: the entry it undoes. */
  reverts?: number;
  /** Files present but too large to record. */
  skipped?: string[];
};
type HeadFile = {hash: Hash; size: number; mtimeMs: number};
type Head = {at: number; files: Record<string, HeadFile>};
export type PendingUndo = {target: number; subject: string; at: string; ops: {path: string; from: Hash | null; to: Hash | null}[]};

const storeDir = (dir: string) => path.join(dir, HISTORY_DIR);
const logFile = (dir: string) => path.join(storeDir(dir), 'log.jsonl');
const headFile = (dir: string) => path.join(storeDir(dir), 'head.json');
const pendingFile = (dir: string) => path.join(storeDir(dir), 'pending.json');
const objectFile = (dir: string, hash: Hash) => path.join(storeDir(dir), 'objects', hash);

const isErrno = (e: unknown, code: string) => (e as NodeJS.ErrnoException | null)?.code === code;
const exists = (file: string) => fs.access(file).then(() => true, () => false);
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

/** Hash of a file's content, whatever its size; null when the file does not exist. */
const hashFile = (file: string): Promise<Hash | null> =>
  new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file)
      .on('error', (e) => (isErrno(e, 'ENOENT') || isErrno(e, 'ENOTDIR') ? resolve(null) : reject(e)))
      .on('data', (d) => h.update(d))
      .on('end', () => resolve(h.digest('hex')));
  });

// ---------------------------------------------------------------- one operation at a time per project

const chains = new Map<string, Promise<unknown>>();

/** Runs `fn` after every earlier operation on the same project folder has finished. */
const locked = <T>(dir: string, fn: () => Promise<T>): Promise<T> => {
  const key = path.resolve(dir);
  const run = (chains.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  chains.set(key, tail);
  void tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return run;
};

// ---------------------------------------------------------------- the store's files

const writeAtomic = async (file: string, data: string | Buffer): Promise<void> => {
  const tmp = path.join(path.dirname(file), `.tmp-${process.pid}-${randomUUID().slice(0, 8)}`);
  const fh = await fs.open(tmp, 'w');
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmp, file);
};

const writeObject = async (dir: string, hash: Hash, data: Buffer): Promise<void> => {
  const file = objectFile(dir, hash);
  if (await exists(file)) return;
  await writeAtomic(file, data);
};

/** Reads the log. A torn final line (a crash mid-append) is cut off so the next append starts on a
 * clean line; an unreadable line elsewhere is skipped and reported. */
const readLog = async (dir: string): Promise<HistoryEntry[]> => {
  let raw: string;
  try {
    raw = await fs.readFile(logFile(dir), 'utf8');
  } catch (e) {
    if (isErrno(e, 'ENOENT')) return [];
    log('error', 'history', 'could not read the history log', {dir}, e);
    throw e;
  }
  const entries: HistoryEntry[] = [];
  const lines = raw.split('\n');
  let goodBytes = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const last = i === lines.length - 1;
    if (!line.trim()) {
      if (!last) goodBytes += Buffer.byteLength(line) + 1;
      continue;
    }
    try {
      entries.push(JSON.parse(line) as HistoryEntry);
      goodBytes += Buffer.byteLength(line) + (last ? 0 : 1);
    } catch (e) {
      if (last) {
        log('warn', 'history', 'the last line of the history log is incomplete; removing it', {dir, chars: line.length}, e);
        await fs.truncate(logFile(dir), goodBytes);
      } else {
        log('error', 'history', 'a line of the history log is unreadable; skipping it', {dir, line: i + 1}, e);
        goodBytes += Buffer.byteLength(line) + 1;
      }
    }
  }
  if (raw.length && !raw.endsWith('\n') && goodBytes === Buffer.byteLength(raw)) await fs.appendFile(logFile(dir), '\n');
  return entries;
};

const appendEntry = async (dir: string, entry: HistoryEntry): Promise<void> => {
  const fh = await fs.open(logFile(dir), 'a');
  try {
    await fh.appendFile(JSON.stringify(entry) + '\n');
    await fh.sync();
  } finally {
    await fh.close();
  }
};

/** The recorded state according to the log alone (no file sizes or times: every file is re-hashed once). */
const headFromLog = (entries: HistoryEntry[]): Head => {
  const files: Record<string, HeadFile> = {};
  for (const e of entries) {
    for (const [p, [, after]] of Object.entries(e.files)) {
      if (after === null) delete files[p];
      else files[p] = {hash: after, size: -1, mtimeMs: -1};
    }
  }
  return {at: 0, files};
};

const readHead = async (dir: string): Promise<Head> => {
  try {
    const head = JSON.parse(await fs.readFile(headFile(dir), 'utf8')) as Head;
    if (typeof head?.at !== 'number' || !head.files || typeof head.files !== 'object') throw new Error('unexpected shape');
    return head;
  } catch (e) {
    log(isErrno(e, 'ENOENT') ? 'info' : 'warn', 'history', 'the recorded-state cache is missing or unreadable; rebuilding it from the log', {dir}, isErrno(e, 'ENOENT') ? undefined : e);
    return headFromLog(await readLog(dir));
  }
};

const writeHead = (dir: string, head: Head) => writeAtomic(headFile(dir), JSON.stringify(head) + '\n');

// ---------------------------------------------------------------- the project's files

type Stat = {size: number; mtimeMs: number};

/** Every recorded file of the project: regular files outside the excluded names. Links are not followed. */
const scan = async (dir: string): Promise<Map<string, Stat>> => {
  const out = new Map<string, Stat>();
  const walk = async (rel: string): Promise<void> => {
    let ents;
    try {
      ents = await fs.readdir(path.join(dir, rel), {withFileTypes: true});
    } catch (e) {
      // A folder removed while it was being listed has no files to record.
      if (isErrno(e, 'ENOENT')) return;
      throw e;
    }
    for (const ent of ents) {
      if (excludedAnywhere(ent.name) || (!rel && EXCLUDED_TOP.has(ent.name))) continue;
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) await walk(r);
      else if (ent.isFile()) {
        try {
          const st = await fs.stat(path.join(dir, r));
          out.set(r, {size: st.size, mtimeMs: st.mtimeMs});
        } catch (e) {
          if (!isErrno(e, 'ENOENT')) throw e;
        }
      }
    }
  };
  await walk('');
  return out;
};

type Comparison = {
  /** path → [recorded, current] for every file that differs from the recorded state. */
  changes: Record<string, [Hash | null, Hash | null]>;
  /** Content of the changed files that exist, by hash, ready to be stored. */
  contents: Map<Hash, Buffer>;
  /** The recorded state with refreshed sizes and times for the files found unchanged. */
  head: Head;
  /** True when `head` differs from what is on disk only in its cache fields. */
  cacheDirty: boolean;
  /** Size and time of each changed file, read before its content was. */
  stats: Map<string, Stat>;
  skipped: string[];
};

// A recorded state whose size and time must not be trusted: the file on disk holds something else.
const unverified = (was: HeadFile): HeadFile => ({hash: was.hash, size: -1, mtimeMs: -1});

/** Compares the project's files with the recorded state. Size and time are compared first; content
 * is read only for files where they differ or are too recent to be trusted. */
const compare = async (dir: string): Promise<Comparison> => {
  const head = await readHead(dir);
  const at = Date.now();
  const found = await scan(dir);
  const changes: Comparison['changes'] = {};
  const contents = new Map<Hash, Buffer>();
  const skipped: string[] = [];
  const stats = new Map<string, Stat>();
  const next: Head = {at, files: {}};
  let cacheDirty = false;
  let hashed = 0;
  for (const [p, st] of found) {
    const was = head.files[p];
    if (st.size > MAX_FILE_BYTES) {
      skipped.push(p);
      // A recorded file that grew past the limit keeps its recorded state: it is neither stored
      // nor reported as deleted, and undo refuses to overwrite it (its content is not in the store).
      if (was) next.files[p] = unverified(was);
      continue;
    }
    if (was && was.size === st.size && was.mtimeMs === st.mtimeMs && st.mtimeMs < head.at - RACY_MS) {
      next.files[p] = was;
      continue;
    }
    let data: Buffer;
    try {
      data = await fs.readFile(path.join(dir, p));
    } catch (e) {
      if (isErrno(e, 'ENOENT')) continue; // removed since the listing: handled as absent below
      throw e;
    }
    hashed++;
    const hash = sha256(data);
    if (was && was.hash === hash) {
      next.files[p] = {hash, size: st.size, mtimeMs: st.mtimeMs};
      cacheDirty = true;
    } else {
      changes[p] = [was?.hash ?? null, hash];
      contents.set(hash, data);
      stats.set(p, st);
      if (was) next.files[p] = unverified(was);
    }
  }
  for (const [p, was] of Object.entries(head.files)) {
    if (!found.has(p) || (!(p in next.files) && !(p in changes))) changes[p] = [was.hash, null];
  }
  log('debug', 'history', 'compared the project with its recorded state', {dir, files: found.size, hashed, changed: Object.keys(changes).length});
  return {changes, contents, head: next, cacheDirty, stats, skipped};
};

/** Applies `changes` to a recorded state. `stats` must have been read before the content that was
 * hashed: a file written in between then shows a newer time than the cache and is hashed again.
 * Without a stat the file is hashed on the next comparison. */
const advanceHead = (head: Head, changes: Record<string, [Hash | null, Hash | null]>, stats?: Map<string, Stat>): Head => {
  const files = {...head.files};
  for (const [p, [, after]] of Object.entries(changes)) {
    if (after === null) delete files[p];
    else files[p] = {hash: after, size: stats?.get(p)?.size ?? -1, mtimeMs: stats?.get(p)?.mtimeMs ?? -1};
  }
  return {at: head.at, files};
};

const warnSkipped = (dir: string, skipped: string[]) => {
  if (skipped.length) log('warn', 'history', 'files over the size limit are not recorded and cannot be undone', {dir, limitBytes: MAX_FILE_BYTES, files: skipped.slice(0, 20)});
};

// ---------------------------------------------------------------- undo: rewriting the tree

/** Sets one project file to the stored content `to` (null: removes it). */
const restore = async (dir: string, rel: string, to: Hash | null): Promise<void> => {
  const file = path.join(dir, rel);
  if (to === null) {
    await fs.rm(file, {force: true});
    // Folders the removal left empty go too, except the project's top-level folders.
    let parent = path.dirname(rel);
    while (parent !== '.' && parent.includes('/')) {
      try {
        await fs.rmdir(path.join(dir, parent));
      } catch (e) {
        if (!isErrno(e, 'ENOTEMPTY') && !isErrno(e, 'ENOENT')) log('warn', 'history', 'could not remove a folder left empty by undo', {dir, folder: parent}, e);
        break;
      }
      parent = path.dirname(parent);
    }
    return;
  }
  const data = await fs.readFile(objectFile(dir, to));
  await fs.mkdir(path.dirname(file), {recursive: true});
  const mode = await fs.stat(file).then((s) => s.mode, () => undefined);
  const tmp = path.join(path.dirname(file), `.tmp-undo-${process.pid}-${randomUUID().slice(0, 8)}`);
  await fs.writeFile(tmp, data, mode === undefined ? {} : {mode});
  await fs.rename(tmp, file);
};

/** Finishes an undo that was interrupted after it had been decided (a crash or a kill between the
 * first restored file and the log entry). A file is restored only while it still holds what the
 * undone change left; anything else is left alone and reported. */
const finishPending = async (dir: string): Promise<void> => {
  let pending: PendingUndo;
  try {
    pending = JSON.parse(await fs.readFile(pendingFile(dir), 'utf8')) as PendingUndo;
  } catch (e) {
    if (isErrno(e, 'ENOENT')) return;
    log('error', 'history', 'the interrupted-undo record is unreadable; removing it, the tree is left as it is', {dir}, e);
    await fs.rm(pendingFile(dir), {force: true});
    return;
  }
  log('warn', 'history', 'an undo was interrupted; finishing it', {dir, target: pending.target, subject: pending.subject, files: pending.ops.length});
  const done: Record<string, [Hash | null, Hash | null]> = {};
  for (const op of pending.ops) {
    try {
      const current = await hashFile(path.join(dir, op.path));
      if (current === op.to) done[op.path] = [op.from, op.to];
      else if (current === op.from) {
        await restore(dir, op.path, op.to);
        done[op.path] = [op.from, op.to];
      } else log('error', 'history', 'a file changed since the interrupted undo; leaving it as it is', {dir, file: op.path});
    } catch (e) {
      log('error', 'history', 'could not finish restoring a file of the interrupted undo', {dir, file: op.path}, e);
    }
  }
  const entries = await readLog(dir);
  if (!entries.some((e) => e.kind === 'revert' && e.reverts === pending.target)) {
    await appendEntry(dir, {n: (entries.at(-1)?.n ?? 0) + 1, at: new Date().toISOString(), kind: 'revert', subject: `revert: ${pending.subject}`, files: done, reverts: pending.target});
  }
  // The cache may describe either side of the interruption; the log is right.
  await fs.rm(headFile(dir), {force: true});
  await fs.rm(pendingFile(dir), {force: true});
  log('info', 'history', 'interrupted undo finished', {dir, target: pending.target, restored: Object.keys(done).length, of: pending.ops.length});
};

/** Newest change that is not undone yet. The walk stops at a baseline (the finished build: undoing
 * past it would delete every scene) and at the root. */
const undoTarget = (entries: HistoryEntry[]): HistoryEntry | null => {
  const reverted = new Set<number>();
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.kind === 'revert') {
      if (e.reverts !== undefined) reverted.add(e.reverts);
      continue;
    }
    if (e.kind === 'root' || e.kind === 'baseline') return null;
    if (reverted.has(e.n)) continue;
    return e;
  }
  return null;
};

// ---------------------------------------------------------------- operations

const hasScenes = async (dir: string): Promise<boolean> => {
  try {
    return (await fs.readdir(path.join(dir, 'scenes'))).some((f) => !f.startsWith('.'));
  } catch (e) {
    if (!isErrno(e, 'ENOENT')) log('warn', 'history', 'could not list the scenes folder; treating the project as new', {dir}, e);
    return false;
  }
};

/** Creates the store when the project has none, with the current files as its first entry. A
 * project that already has scenes starts at a baseline, so undo can never remove what was built
 * before its history began. Also finishes an interrupted undo. Not locked: callers hold the lock. */
const open = async (dir: string): Promise<void> => {
  if (await exists(logFile(dir))) {
    await finishPending(dir);
    return;
  }
  const t0 = performance.now();
  await fs.mkdir(path.join(storeDir(dir), 'objects'), {recursive: true});
  // Leftovers of a store whose log was lost describe a state nothing can vouch for.
  await fs.rm(pendingFile(dir), {force: true});
  await writeHead(dir, {at: 0, files: {}});
  const {changes, contents, head, stats, skipped} = await compare(dir);
  warnSkipped(dir, skipped);
  for (const [hash, data] of contents) await writeObject(dir, hash, data);
  const kind: HistoryKind = (await hasScenes(dir)) ? 'baseline' : 'root';
  await appendEntry(dir, {n: 1, at: new Date().toISOString(), kind, subject: 'history started', files: changes, ...(skipped.length ? {skipped} : {})});
  await writeHead(dir, advanceHead(head, changes, stats));
  log('info', 'history', 'project history started', {dir, kind, files: Object.keys(changes).length, ms: Math.round(performance.now() - t0)});
};

/** Makes sure the project has a history store. */
export const ensureHistory = (dir: string): Promise<void> => locked(dir, () => open(dir));

/** True when the project's files differ from the last recorded state. A project with no history
 * has nothing to compare against: false. */
export const hasUnrecorded = (dir: string): Promise<boolean> =>
  locked(dir, async () => {
    if (!(await exists(logFile(dir)))) return false;
    try {
      await finishPending(dir);
      const c = await compare(dir);
      if (c.cacheDirty) await writeHead(dir, c.head);
      return Object.keys(c.changes).length > 0;
    } catch (e) {
      log('warn', 'history', 'could not compare the project with its history; treating it as changed', {dir}, e);
      return true;
    }
  });

const recordLocked = async (dir: string, subject: string, kind: 'change' | 'baseline'): Promise<number | null> => {
  const t0 = performance.now();
  const c = await compare(dir);
  const paths = Object.keys(c.changes);
  if (!paths.length) {
    if (c.cacheDirty) await writeHead(dir, c.head);
    log('debug', 'history', 'nothing to record', {dir, subject});
    return null;
  }
  warnSkipped(dir, c.skipped);
  // Content first, then the log line that refers to it: a crash in between leaves unused objects, never a dangling entry.
  for (const [hash, data] of c.contents) await writeObject(dir, hash, data);
  const entries = await readLog(dir);
  const n = (entries.at(-1)?.n ?? 0) + 1;
  await appendEntry(dir, {n, at: new Date().toISOString(), kind, subject, files: c.changes, ...(c.skipped.length ? {skipped: c.skipped} : {})});
  await writeHead(dir, advanceHead(c.head, c.changes, c.stats));
  log('info', 'history', 'recorded', {dir, n, kind, subject, files: paths.length, ms: Math.round(performance.now() - t0)});
  return n;
};

/** Records every file change since the last entry as one entry; returns its number, or null when
 * nothing changed. `baseline` marks the entry as one undo never walks past. */
export const record = (dir: string, subject: string, opts: {baseline?: boolean} = {}): Promise<number | null> =>
  locked(dir, async () => {
    try {
      await open(dir);
      return await recordLocked(dir, subject, opts.baseline ? 'baseline' : 'change');
    } catch (e) {
      log('error', 'history', 'could not record the project state', {dir, subject}, e);
      throw e;
    }
  });

/** Undoes the most recent not-yet-undone change; returns its subject, or null when there is nothing
 * to undo. Unrecorded edits count as the most recent change: they are recorded first (so they stay
 * in the store) and that entry is what gets undone. Throws with status 409, having changed nothing,
 * when a file of the change no longer holds what the change left. */
export const undoLast = (dir: string): Promise<string | null> =>
  locked(dir, async () => {
    const t0 = performance.now();
    await open(dir);
    const unrecorded = await recordLocked(dir, 'chore: snapshot unsaved changes', 'change');
    if (unrecorded !== null) log('warn', 'history', 'unrecorded changes found before undo; recorded them so they can be undone', {dir, n: unrecorded});
    const entries = await readLog(dir);
    const target = undoTarget(entries);
    if (!target) {
      log('info', 'history', 'nothing to undo', {dir});
      return null;
    }
    const ops: PendingUndo['ops'] = [];
    const conflicts: string[] = [];
    for (const [p, [before, after]] of Object.entries(target.files)) {
      const current = await hashFile(path.join(dir, p));
      if (current === before) continue; // already as it was before the change
      if (current !== after) conflicts.push(p);
      else if (before !== null && !(await exists(objectFile(dir, before)))) {
        log('error', 'history', 'the earlier content of a file is missing from the store', {dir, file: p, hash: before});
        conflicts.push(p);
      } else ops.push({path: p, from: after, to: before});
    }
    if (conflicts.length) {
      log('error', 'history', 'undo refused: files no longer hold what the change left; nothing was changed', {dir, target: target.n, subject: target.subject, files: conflicts.slice(0, 20)});
      throw Object.assign(new Error(`cannot undo "${target.subject}": it conflicts with later changes`), {status: 409});
    }
    await writeAtomic(pendingFile(dir), JSON.stringify({target: target.n, subject: target.subject, at: new Date().toISOString(), ops} satisfies PendingUndo) + '\n');
    try {
      for (const op of ops) await restore(dir, op.path, op.to);
    } catch (e) {
      // pending.json stays: the next operation on this project finishes the undo.
      log('error', 'history', 'undo failed while restoring files; it will be finished on the next operation', {dir, target: target.n, subject: target.subject}, e);
      throw e;
    }
    const files = Object.fromEntries(ops.map((op) => [op.path, [op.from, op.to] as [Hash | null, Hash | null]]));
    // A change that was already undone by hand still gets its revert entry, so the walk moves on.
    await appendEntry(dir, {n: (entries.at(-1)?.n ?? 0) + 1, at: new Date().toISOString(), kind: 'revert', subject: `revert: ${target.subject}`, files, reverts: target.n});
    await writeHead(dir, advanceHead(await readHead(dir), files));
    await fs.rm(pendingFile(dir), {force: true});
    log('info', 'history', 'undid change', {dir, reverted: target.n, subject: target.subject, files: ops.length, ms: Math.round(performance.now() - t0)});
    return target.subject;
  });

/** What the next undo would take back, without undoing anything: the number and the subject of
 * the entry. Edits not recorded yet count as the most recent change (an undo records them first
 * and takes that entry back), so they are reported as the target, with the number and subject
 * that entry would get. null when there is nothing to undo, for a project with no history, and
 * when the history cannot be read (the undo itself then reports the failure). */
export const nextUndo = (dir: string): Promise<{n: number; subject: string} | null> =>
  locked(dir, async () => {
    if (!(await exists(logFile(dir)))) return null;
    try {
      await finishPending(dir);
      const c = await compare(dir);
      if (c.cacheDirty) await writeHead(dir, c.head);
      const entries = await readLog(dir);
      if (Object.keys(c.changes).length > 0) return {n: (entries.at(-1)?.n ?? 0) + 1, subject: 'chore: snapshot unsaved changes'};
      const target = undoTarget(entries);
      return target ? {n: target.n, subject: target.subject} : null;
    } catch (e) {
      log('warn', 'history', 'could not tell what the next undo would take back; treating it as nothing', {dir}, e);
      return null;
    }
  });

// ---------------------------------------------------------------- the state at an earlier entry

/** What the entries after `n` changed in total: path → [content at entry n, content now recorded].
 * Files that ended up as they were are left out. A baseline after `n` (a build that finished since)
 * moves the starting point to itself: what a build made is never part of the difference. */
const netSince = (entries: HistoryEntry[], n: number): Record<string, [Hash | null, Hash | null]> => {
  let floor = n;
  for (const e of entries) if (e.kind === 'baseline' && e.n > floor) floor = e.n;
  const net: Record<string, [Hash | null, Hash | null]> = {};
  for (const e of entries) {
    if (e.n <= floor) continue;
    for (const [p, [before, after]] of Object.entries(e.files)) {
      if (p in net) net[p][1] = after;
      else net[p] = [before, after];
    }
  }
  for (const p of Object.keys(net)) if (net[p][0] === net[p][1]) delete net[p];
  return net;
};

/** Number of the newest entry (0 for a project whose history could not be started). */
export const lastEntry = (dir: string): Promise<number> =>
  locked(dir, async () => {
    await open(dir);
    return (await readLog(dir)).at(-1)?.n ?? 0;
  });

/** True when the project's files differ from what they were at entry `n`: changes recorded since
 * that do not cancel out, or changes not recorded yet. A project with no history: false. */
export const changedSince = (dir: string, n: number): Promise<boolean> =>
  locked(dir, async () => {
    if (!(await exists(logFile(dir)))) return false;
    try {
      await finishPending(dir);
      const c = await compare(dir);
      if (c.cacheDirty) await writeHead(dir, c.head);
      if (Object.keys(c.changes).length > 0) return true;
      return Object.keys(netSince(await readLog(dir), n)).length > 0;
    } catch (e) {
      log('warn', 'history', 'could not compare the project with an earlier entry; treating it as changed', {dir, n}, e);
      return true;
    }
  });

/** Puts every recorded file back to what it was at entry `n` (see netSince for a build finished
 * since). Changes not recorded yet are recorded first, so they stay in the store, and the return
 * itself is one ordinary entry named `subject`: undo can take it back. A file whose content is not
 * what the history last recorded is left as it is and counted in `skipped`. An interruption leaves
 * some files returned and the rest not; calling this again finishes it. */
export const revertTo = (dir: string, n: number, subject: string): Promise<{files: number; skipped: number; entry: number | null}> =>
  locked(dir, async () => {
    const t0 = performance.now();
    try {
      await open(dir);
      const unrecorded = await recordLocked(dir, 'chore: snapshot unsaved changes', 'change');
      const entries = await readLog(dir);
      const ops: PendingUndo['ops'] = [];
      const skipped: string[] = [];
      for (const [p, [was, now]] of Object.entries(netSince(entries, n))) {
        const current = await hashFile(path.join(dir, p));
        if (current === was) continue;
        if (current !== now) skipped.push(p);
        else if (was !== null && !(await exists(objectFile(dir, was)))) {
          log('error', 'history', 'the earlier content of a file is missing from the store; leaving the file as it is', {dir, file: p, hash: was});
          skipped.push(p);
        } else ops.push({path: p, from: now, to: was});
      }
      if (skipped.length) log('warn', 'history', 'files that no longer hold what the history recorded were left as they are', {dir, n, files: skipped.slice(0, 20)});
      if (!ops.length) {
        log('info', 'history', 'nothing to return to the earlier entry', {dir, n, unrecorded, skipped: skipped.length});
        return {files: 0, skipped: skipped.length, entry: null};
      }
      for (const op of ops) await restore(dir, op.path, op.to);
      const files = Object.fromEntries(ops.map((op) => [op.path, [op.from, op.to] as [Hash | null, Hash | null]]));
      const entry = (entries.at(-1)?.n ?? 0) + 1;
      await appendEntry(dir, {n: entry, at: new Date().toISOString(), kind: 'change', subject, files});
      await writeHead(dir, advanceHead(await readHead(dir), files));
      log('info', 'history', 'returned the project to an earlier entry', {dir, to: n, entry, subject, files: ops.length, skipped: skipped.length, ms: Math.round(performance.now() - t0)});
      return {files: ops.length, skipped: skipped.length, entry};
    } catch (e) {
      log('error', 'history', 'could not return the project to an earlier entry; files already returned stay returned', {dir, n, subject}, e);
      throw e;
    }
  });
