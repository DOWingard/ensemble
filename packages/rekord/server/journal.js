// The journal of a saved project's sample folder: an ordered log, in <project>/.unsaved.json, of
// everything done to samples/ since the last save, so a discard can put the saved layout back.
//
//   {"version": 2, "ops": [
//     {"op": "add",     "path": "recording_….wav"},                         a file created (take, import)
//     {"op": "mkdir",   "path": "sfx"},
//     {"op": "move",    "from": "a.wav", "to": "sfx/a.wav", "kind": "file"},  a rename or a move
//     {"op": "trash",   "path": "old.wav", "token": "…", "kind": "file"},     deleted into the trash
//     {"op": "restore", "path": "old.wav", "token": "…", "kind": "file"}]}   brought back from it
//
// A file that appears in samples/ without an op (copied in from outside) belongs to the last save.
// Save empties the log; discard replays it backwards. An untitled project keeps no journal (a
// discard deletes its folder). Every operation writes the journal first, then touches the disk,
// so a crash in between leaves at worst one op whose inverse fails harmlessly.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { logger } from './log.js';
import { TRASH_DIR, TOKEN_RE, emptyTrash, wavsUnder } from './trash.js';
import { removeParts } from './samples.js';
import { samplePathProblem } from '../public/js/format.js';

const log = logger('journal');
export const JOURNAL_VERSION = 2;

const isPath = (p, kind) => samplePathProblem(p, { kind }) === null;
const isKind = (k) => k === 'file' || k === 'dir';

/** Whether `x` is a well-formed op. */
export function validOp(x) {
  if (!x || typeof x !== 'object') return false;
  switch (x.op) {
    case 'add':
      return isPath(x.path, 'file');
    case 'mkdir':
      return isPath(x.path, 'dir');
    case 'move':
      return isKind(x.kind) && isPath(x.from, x.kind) && isPath(x.to, x.kind);
    case 'trash':
    case 'restore':
      return isKind(x.kind) && isPath(x.path, x.kind) && typeof x.token === 'string' && TOKEN_RE.test(x.token);
    default:
      return false;
  }
}

/** The ops in `file`; [] when there is none. An unreadable journal is moved aside and reads as empty. */
export function readJournal(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') log.error('could not read the journal', { err, file });
    return [];
  }
  let data = null;
  let problem = null;
  try {
    data = JSON.parse(text);
  } catch (err) {
    problem = err;
  }
  if (!problem && (data?.version !== JOURNAL_VERSION || !Array.isArray(data.ops) || !data.ops.every(validOp))) problem = new Error('not a journal of this version');
  if (!problem) return data.ops;
  const backup = `${file}.corrupt-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    fs.renameSync(file, backup);
    log.error('journal unreadable; moved aside, so a discard keeps the samples as they are', { err: problem, file, backup });
  } catch (err) {
    log.error('journal unreadable and could not be moved aside', { err, file });
  }
  return [];
}

/** Store the ops; an empty log removes the file. */
export function writeJournal(file, ops) {
  if (!ops.length) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ version: JOURNAL_VERSION, ops }, null, 1));
  fs.renameSync(`${file}.tmp`, file);
}

/**
 * The token a new delete of `p` must use: when the last op restored `p` from the trash, deleting it
 * again cancels that restore, and the payload goes back under the token the earlier delete names.
 */
export function reusableToken(ops, p) {
  const l = ops.at(-1);
  return l?.op === 'restore' && l.path === p ? l.token : null;
}

/**
 * The log with `x` appended (pure). An op that undoes the last one cancels it instead:
 *   move a→b after move b→a (same kind) · restore p,t after trash p,t · trash p after restore p
 *   (same token, see reusableToken) · trash p after add p · trash d after mkdir d.
 */
export function append(ops, x) {
  if (!validOp(x)) throw new Error(`not a journal op: ${JSON.stringify(x)}`);
  const l = ops.at(-1);
  const pop = () => {
    log.debug('journal op cancels the last one', { op: x, cancelled: l });
    return ops.slice(0, -1);
  };
  if (l) {
    if (x.op === 'move' && l.op === 'move' && l.kind === x.kind && l.from === x.to && l.to === x.from) return pop();
    if (x.op === 'restore' && l.op === 'trash' && l.path === x.path && l.token === x.token) return pop();
    if (x.op === 'trash' && l.op === 'restore' && l.path === x.path) {
      if (x.token !== l.token) throw new Error(`deleting "${x.path}" again must reuse its trash token ${l.token}`);
      return pop();
    }
    if (x.op === 'trash' && x.kind === 'file' && l.op === 'add' && l.path === x.path) return pop();
    if (x.op === 'trash' && x.kind === 'dir' && l.op === 'mkdir' && l.path === x.path) return pop();
  }
  log.debug('journal op appended', { op: x });
  return [...ops, x];
}

/** Tokens the log still needs: those a discard would bring back. */
export function tokensIn(ops) {
  return new Set(ops.filter((o) => o.op === 'trash').map((o) => o.token));
}

const abs = (root, rel) => path.join(root, ...rel.split('/'));

/** Undo each op, last first; a failed inverse is logged and the replay goes on. */
export function replay(ops, { samples, dir }) {
  let undone = 0;
  let failed = 0;
  const fail = (o, why, err) => {
    failed++;
    log.warn(`could not undo a sample change: ${why}`, { op: o, err });
  };
  const moveBack = (o, src, dst) => {
    if (!fs.existsSync(src)) return fail(o, 'it is no longer there');
    if (fs.existsSync(dst)) return fail(o, 'its old place is taken');
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.renameSync(src, dst);
    undone++;
  };
  for (const o of [...ops].reverse()) {
    try {
      if (o.op === 'add') {
        fs.rmSync(abs(samples, o.path), { force: true });
        undone++;
      } else if (o.op === 'mkdir') {
        try {
          fs.rmdirSync(abs(samples, o.path));
          undone++;
        } catch (err) {
          if (err.code === 'ENOENT') undone++;
          else fail(o, 'the folder is not empty', err);
        }
      } else if (o.op === 'move') {
        moveBack(o, abs(samples, o.to), abs(samples, o.from));
      } else if (o.op === 'trash') {
        moveBack(o, path.join(dir, TRASH_DIR, o.token, 'payload'), abs(samples, o.path));
      } else if (o.op === 'restore') {
        fs.rmSync(abs(samples, o.path), { recursive: true, force: true });
        undone++;
      }
    } catch (err) {
      fail(o, 'the file system refused', err);
    }
  }
  return { undone, failed };
}

/**
 * Discard for a saved project: replay the log backwards, then drop the working arrangement, the
 * trash, any half-received import and the log itself.
 * @param {{name: string, dir: string, samples: string, working: string, unsaved: string}} p
 */
export function revert(p) {
  const ops = readJournal(p.unsaved);
  const { undone, failed } = replay(ops, p);
  fs.rmSync(p.working, { force: true });
  emptyTrash(p.dir);
  removeParts(p.samples);
  writeJournal(p.unsaved, []);
  log.info('samples returned to the last save', { project: p.name, ops: ops.length, undone, failed });
  return { undone, failed };
}

/**
 * How many samples a discard would delete: files added or brought back since the save, followed
 * through moves and dropped by deletes, that still exist; a folder brought back counts its files.
 */
export function unsavedSamples(p, ops) {
  const files = new Set();
  const dirs = new Set();
  const rename = (set, from, to) => {
    for (const x of [...set]) {
      if (x === from) {
        set.delete(x);
        set.add(to);
      } else if (x.startsWith(`${from}/`)) {
        set.delete(x);
        set.add(to + x.slice(from.length));
      }
    }
  };
  const drop = (set, gone) => {
    for (const x of [...set]) if (x === gone || x.startsWith(`${gone}/`)) set.delete(x);
  };
  for (const o of ops) {
    if (o.op === 'add' || (o.op === 'restore' && o.kind === 'file')) files.add(o.path);
    else if (o.op === 'restore') dirs.add(o.path);
    else if (o.op === 'move') {
      rename(files, o.from, o.to);
      rename(dirs, o.from, o.to);
    } else if (o.op === 'trash') {
      drop(files, o.path);
      drop(dirs, o.path);
    }
  }
  const counted = new Set();
  for (const d of dirs) for (const f of wavsUnder(abs(p.samples, d), d)) counted.add(f);
  for (const f of files) if (fs.existsSync(abs(p.samples, f))) counted.add(f);
  return counted.size;
}
