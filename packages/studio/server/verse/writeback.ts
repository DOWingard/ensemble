// What a saved project gives the Channelverse: the characters, props and sets it made, written
// into the Channelverse when the project is saved, so the next video can use them unchanged.
//
//   - an asset the Channelverse does not have is added, with every file it is made of;
//   - an asset the project shares with the Channelverse and has changed since becomes the
//     Channelverse's new version, with a line in its history saying which video it came from;
//   - an asset that cannot move (it imports files of this video, or the Channelverse holds
//     something else under its name) stays the project's own, and the save says why.
//
// There is no state in between: what stays behind is worked out again at every save. A project
// remembers only the content it and the Channelverse last agreed on (its "base"), which is how a
// change made here is told from a change made there. Nothing is ever deleted from the
// Channelverse by a save, and a project's own copies are never touched by one.
//
// The Channelverse has one writer at a time. While its agent or the job that populates it is
// writing, a save puts what it would give aside in the project (the "outbox"); it is applied when
// the Channelverse is free again.
import {createHash, randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {VERSE_CATEGORIES, VERSE_ID, type CastKind, type Place, type StackId, type VerseEntry, type VerseForm, type VerseSaveResult} from '../../shared/types';
import {diskTree, type Closure, type Tree} from '../build/closure';
import {projectChannel} from '../channel';
import {CONFIG} from '../config';
import {hasUnrecorded, lastEntry, record, revertTo} from '../history';
import {broadcast} from '../hub';
import {log} from '../log';
import {badRequest, conflict, notFound} from '../projects/errors';
import {hasUnsaved, loadProject, projectDir} from '../projects/store';
import {adapterFor, adapters, entryClosure, type VerseStackAdapter} from './adapters';
import {assetsChanged} from './assets';
import {ensureVerse} from './project';
import {readRegistry, verseTree, type VerseTree} from './registry';
import {BUSY_MESSAGE, CAST_KINDS, DESCRIPTION_MAX, SAVED_BASE_REL, broadcastVerse, lockedVerse, syncVerseHeld, verseBusy, type Declared} from './sync';

/**
 * Why a write-back is asked for.
 * 'save': the creator saved, and nothing is writing in the project.
 * 'save-pending': the creator saved while the project's agent or build is still writing, or
 *   before its build has finished: what is on disk is not the project's saved state yet.
 * 'build': a build of a saved project finished and its result became the save point, with no
 *   Save pressed.
 */
export type WriteBackCause = 'save' | 'save-pending' | 'build';

// ---------------------------------------------------------------- what a project remembers

export const BASE_REL = '.studio/verse-base.json';
export const OUTBOX_REL = '.studio/verse-outbox';
const OUTBOX_JSON = 'outbox.json';
const OUTBOX_FILES = 'files';
/** A write-back that keeps failing is tried this often; then it waits for the next save. */
const OUTBOX_ATTEMPTS = 3;

/**
 * files: content hash of each file when this project and the Channelverse last agreed on it.
 * reused: ids the project took from the Channelverse. shared: ids the two have in common (taken
 * from it, or given to it).
 */
export type VerseBase = {version: 1; files: Record<string, string>; reused: string[]; shared: string[]};
const emptyBase = (): VerseBase => ({version: 1, files: {}, reused: [], shared: []});

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const oneLine = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

/** What the project remembers of the Channelverse; an empty record when it remembers nothing or
 * the record is unreadable (every shared file then reads as unrelated, which is the safe side:
 * nothing is overwritten on its word). */
export const readBase = (dir: string, rel: string = BASE_REL): VerseBase => {
  const file = path.join(dir, rel);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'verse:save', 'what the project remembers of the Channelverse cannot be read; it is treated as remembering nothing', {dir}, e);
    return emptyBase();
  }
  try {
    const raw = JSON.parse(text) as unknown;
    if (!isObj(raw) || !isObj(raw.files)) throw new Error('it needs a "files" record');
    const files: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.files)) if (typeof v === 'string') files[k] = v;
    return {version: 1, files, reused: strings(raw.reused), shared: strings(raw.shared)};
  } catch (e) {
    log('warn', 'verse:save', 'what the project remembers of the Channelverse is not usable; it is treated as remembering nothing', {dir}, e);
    return emptyBase();
  }
};

const writeAtomic = (file: string, data: Buffer | string): void => {
  const tmp = path.join(path.dirname(file), `.tmp-${process.pid}-${randomBytes(4).toString('hex')}-${path.basename(file)}`);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, {force: true});
    throw e;
  }
};

const sortedBase = (b: VerseBase): VerseBase => ({
  version: 1,
  files: Object.fromEntries(Object.entries(b.files).sort(([x], [y]) => (x < y ? -1 : 1))),
  reused: [...new Set(b.reused)].sort(),
  shared: [...new Set(b.shared)].sort(),
});

const baseText = (base: VerseBase) => `${JSON.stringify(sortedBase(base), null, 2)}\n`;

/** Writes what the project remembers, as its working record and as the record of its last save:
 * for a write-back made from the project as it was saved. */
export const writeBase = (dir: string, base: VerseBase): void => {
  writeAtomic(path.join(dir, BASE_REL), baseText(base));
  writeAtomic(path.join(dir, SAVED_BASE_REL), baseText(base));
};

/** Discard: what the project remembers of its last write-back returns to what it was at the
 * last save. */
export const restoreBase = (projectDir: string): void => {
  const saved = path.join(projectDir, SAVED_BASE_REL);
  const live = path.join(projectDir, BASE_REL);
  if (!fs.existsSync(saved)) {
    if (fs.existsSync(live)) {
      fs.rmSync(live, {force: true});
      log('info', 'verse:save', 'the project had no saved record of the Channelverse; its working record is removed', {dir: projectDir});
    }
    return;
  }
  writeAtomic(live, fs.readFileSync(saved));
  log('debug', 'verse:save', 'the record of the Channelverse returned to the last save', {dir: projectDir});
};

// ---------------------------------------------------------------- stage: what the project has

/** One asset of a project that could be given to the Channelverse, with the files it is made of. */
export type Candidate = {
  id: string;
  stack: StackId;
  form: VerseForm;
  category: string;
  kind?: CastKind;
  variants: string[];
  description: string;
  place?: Place;
  closure: Closure;
};

/** What a treatment says about its cast and places, by id. Read leniently: a treatment that is
 * half written or of another shape describes nothing. */
const described = (raw: unknown): {cast: Map<string, {kind?: CastKind; description: string}>; places: Map<string, Place>} => {
  const t = isObj(raw) ? raw : {};
  const world = isObj(t.world) ? t.world : {};
  const cast = new Map<string, {kind?: CastKind; description: string}>();
  for (const c of (Array.isArray(t.cast) ? t.cast : []).filter(isObj)) {
    if (typeof c.id !== 'string') continue;
    cast.set(c.id, {kind: (CAST_KINDS as readonly unknown[]).includes(c.kind) ? (c.kind as CastKind) : undefined, description: oneLine(c.description)});
  }
  const places = new Map<string, Place>();
  for (const p of (Array.isArray(world.places) ? world.places : []).filter(isObj)) {
    if (typeof p.id !== 'string' || (p.dimension !== '2d' && p.dimension !== '3d') || !isObj(p.extent) || !Array.isArray(p.anchors)) continue;
    // The geometry alone: where it came from in this video is not part of the place.
    const {reuse: _reuse, from: _from, stack: _stack, ...place} = p as unknown as Place;
    places.set(p.id, place);
  }
  return {cast, places};
};

/**
 * Every asset the files of a project stand for, one per id, with what the treatment says about
 * it when there is one (else what its file says about itself). A place of the math stack
 * with no geometry in the treatment is left out: its files alone do not say where things stand
 * in it. `treatment`: the parsed treatment.json, or null.
 */
export const candidatesOf = (tree: Tree, treatment: unknown): Candidate[] => {
  const info = described(treatment);
  const found = new Map<string, {a: VerseStackAdapter; form: VerseForm; variants: string[]}>();
  for (const a of adapters()) {
    for (const r of a.roots(tree)) {
      const have = found.get(r.id);
      if (!have) found.set(r.id, {a, form: r.form, variants: [r.variant]});
      else if (have.a === a && have.form === r.form) have.variants.push(r.variant);
      else log('warn', 'verse:save', 'an id is used by two kinds of asset in the project; the second is left out', {id: r.id, kept: `${have.a.stack}/${have.form}`, ignored: `${a.stack}/${r.form}`});
    }
  }
  const out: Candidate[] = [];
  for (const [id, f] of [...found].sort(([x], [y]) => (x < y ? -1 : 1))) {
    const variants = f.a.variantsOf(f.form).filter((v) => f.variants.includes(v));
    const place = f.form === 'place' ? info.places.get(id) : undefined;
    if (f.form === 'place' && !place) {
      log('debug', 'verse:save', 'a place with no geometry in the treatment is not a candidate', {id});
      continue;
    }
    const said = f.form === 'member' ? info.cast.get(id) : undefined;
    const kind = f.form === 'member' ? (said?.kind ?? 'prop') : undefined;
    let description = said?.description || (place ? oneLine(place.description) : '');
    if (!description) {
      const file = f.a.fileOf(id, f.form, variants[0]);
      const src = tree.read(file);
      try {
        description = src ? f.a.describe(file, src.toString('utf8')) : '';
      } catch (e) {
        log('warn', 'verse:save', 'an asset file could not be read for its description', {id, file}, e);
      }
    }
    out.push({
      id,
      stack: f.a.stack,
      form: f.form,
      category: f.a.categoryOf(f.form, kind),
      ...(kind ? {kind} : {}),
      variants,
      description: description.slice(0, DESCRIPTION_MAX),
      ...(place ? {place} : {}),
      closure: entryClosure(tree, {id, form: f.form, stack: f.a.stack}),
    });
  }
  return out;
};

// ---------------------------------------------------------------- plan: what would be written

export type Verdict = 'add' | 'update' | 'none' | 'skipped';
export type PlanItem = {
  candidate: Candidate;
  verdict: Verdict;
  /** Why it stays the project's own (skipped). */
  reason: string | null;
  /** The files to write into the Channelverse. */
  writes: string[];
  /** The Channelverse had a newer version of its own, which this one replaces. */
  replaced: boolean;
};

const categoryOne = (id: string) => VERSE_CATEGORIES.find((c) => c.id === id)?.one.toLowerCase() ?? id;

/**
 * What a write-back of `candidates` would do to a Channelverse, given what the project remembers
 * of it. Per file, with the project's content p, the Channelverse's v and the remembered b:
 *
 *   v absent              new there
 *   p = v                 the same
 *   b known, p ≠ b        changed here (and the Channelverse moved too when v ≠ b)
 *   b known, p = b        changed there only
 *   b unknown, p ≠ v      unrelated content under one name: nothing is overwritten on a guess
 *
 * An asset is written as a whole: when anything of it is new or was changed here, every file of
 * it that differs is written, so the Channelverse never holds a mix of two versions.
 */
export const planWriteBack = (candidates: Candidate[], verse: Pick<VerseTree, 'byId' | 'tree'>, base: VerseBase): PlanItem[] =>
  candidates.map((c): PlanItem => {
    const skip = (reason: string): PlanItem => ({candidate: c, verdict: 'skipped', reason, writes: [], replaced: false});
    if (!c.closure.files.length) return {candidate: c, verdict: 'none', reason: null, writes: [], replaced: false};
    if (c.closure.outside.length) {
      // "<file> imports <spec>[, which does not exist]": the reason names what it reaches for.
      const first = c.closure.outside[0];
      const m = /^(\S+) imports (\S+?)(, which does not exist)?$/.exec(first);
      return skip(m ? (m[3] ? `${m[1]} imports ${m[2]}, which does not exist` : `imports ${m[2]}, which is not part of it`) : first);
    }
    const entry = verse.byId.get(c.id);
    if (entry && (entry.stack !== c.stack || entry.form !== c.form)) return skip(`the Channelverse has another ${c.id} (${categoryOne(entry.category)})`);
    let fresh = false;
    let mine = false;
    let theirs = false;
    const differs: string[] = [];
    for (const f of c.closure.files) {
      const there = verse.tree.read(f.path);
      if (there === null) {
        fresh = true;
        differs.push(f.path);
        continue;
      }
      const v = sha256(there);
      if (v === f.sha256) continue;
      const b = base.files[f.path];
      if (b === undefined) return skip(`${f.path} differs from the Channelverse file of the same name`);
      differs.push(f.path);
      if (f.sha256 !== b) {
        mine = true;
        if (v !== b) theirs = true;
      } else theirs = true;
    }
    if (!entry || entry.missing) return {candidate: c, verdict: 'add', reason: null, writes: differs, replaced: false};
    if (fresh || mine) return {candidate: c, verdict: 'update', reason: null, writes: differs, replaced: theirs};
    return {candidate: c, verdict: 'none', reason: null, writes: [], replaced: false};
  });

// ---------------------------------------------------------------- the result, in words

const quoted = (s: string) => `"${s}"`;

/** The line a save shows for what it gave the Channelverse; null when there is nothing to say. */
export const verseSaveText = (r: VerseSaveResult | null): {level: 'info' | 'warn'; text: string} | null => {
  if (!r) return null;
  if ('deferred' in r) return {level: 'info', text: 'The Channelverse is busy; it takes this video\'s assets when it is free.'};
  if ('error' in r) return {level: 'warn', text: `Saved, but the Channelverse was not updated: ${r.error}. It is tried again when Studio next starts or this project is saved.`};
  const parts: string[] = [];
  if (r.added.length) parts.push(`added ${r.added.join(', ')}`);
  if (r.updated.length) parts.push(`updated ${r.updated.join(', ')}`);
  for (const x of r.replaced) parts.push(`${x.id} replaced the version from ${quoted(x.was)}`);
  for (const x of r.skipped) parts.push(`${x.id} stays in this video (${x.reason})`);
  if (!parts.length) return null;
  return {level: r.replaced.length || r.skipped.length ? 'warn' : 'info', text: `Channelverse: ${parts.join('; ')}.`};
};

// ---------------------------------------------------------------- apply

type Staged = {projectId: string; name: string; candidates: Candidate[]};
type Written = Extract<VerseSaveResult, {added: string[]}>;
const nothing = (r: Written) => !r.added.length && !r.updated.length && !r.skipped.length;

/** Where the version a save replaced came from, as its history line names it: the video for one
 * a save gave ("The pilot"), else the line itself ("kernel build"). */
const originOf = (entry: VerseEntry | undefined): string => {
  const cause = entry?.history.at(-1)?.cause ?? '';
  return /^(?:added|updated) from "(.+?)"(?: \(|$)/.exec(cause)?.[1] ?? (cause || 'an earlier change');
};

/** The cause written into an entry's history when a project's save changed it. */
const causeOf = (name: string, items: PlanItem[], before: ReadonlyMap<string, VerseEntry>) => (id: string): string => {
  const item = items.find((x) => x.candidate.id === id);
  if (!item || item.verdict === 'add') return `added from ${quoted(name)}`;
  return `updated from ${quoted(name)}${item.replaced ? ` (replaced the version from ${quoted(originOf(before.get(id)))})` : ''}`;
};

/**
 * Plans against the Channelverse as it is now and writes what the plan says. Runs inside the
 * lock. On any failure the Channelverse is put back to what it was and the error is thrown.
 * Returns the result and, for the caller's record of what was agreed, the plan.
 */
const applyHeld = async (staged: Staged, base: VerseBase): Promise<{result: Written; items: PlanItem[]; verse: VerseTree}> => {
  const t0 = performance.now();
  const dir = await ensureVerse();
  // Files someone put there by hand are found (and recorded) first, so this save's step holds
  // exactly what this save wrote, and undoing it takes back nothing else.
  const pre = await syncVerseHeld('found before a save');
  if (pre.wrote || (await hasUnrecorded(dir))) await record(dir, 'channelverse: sync (before a save)');
  const before = verseTree(dir, readRegistry(dir));
  const items = planWriteBack(staged.candidates, before, base);
  for (const it of items) log('debug', 'verse:save', 'plan', {projectId: staged.projectId, id: it.candidate.id, verdict: it.verdict, writes: it.writes, replaced: it.replaced, reason: it.reason});
  const acting = items.filter((it) => it.verdict === 'add' || it.verdict === 'update');
  const result: Written = {
    added: acting.filter((it) => it.verdict === 'add').map((it) => it.candidate.id),
    updated: acting.filter((it) => it.verdict === 'update').map((it) => it.candidate.id),
    replaced: acting.filter((it) => it.replaced).map((it) => ({id: it.candidate.id, was: originOf(before.byId.get(it.candidate.id))})),
    skipped: items.filter((it) => it.verdict === 'skipped').map((it) => ({id: it.candidate.id, reason: it.reason ?? 'it cannot be copied'})),
  };
  for (const s of result.skipped) log('warn', 'verse:save', 'candidate skipped', {projectId: staged.projectId, ...s});
  for (const r of result.replaced) log('warn', 'verse:save', 'newer version replaced', {projectId: staged.projectId, ...r});
  if (!acting.length) return {result, items, verse: before};

  const n = await lastEntry(dir);
  try {
    for (const it of acting) for (const rel of it.writes) writeAtomic(path.join(dir, rel), it.candidate.closure.bytes.get(rel)!);
    // What the project says about an asset is recorded for one that is new; for one the
    // Channelverse has, only a place's geometry follows, because its anchors file just did.
    const declare = new Map<string, Declared>();
    for (const it of acting) {
      const c = it.candidate;
      if (it.verdict === 'add' && !before.byId.has(c.id)) declare.set(c.id, {category: c.category, kind: c.kind, description: c.description, place: c.place, createdIn: staged.projectId});
      else if (c.place) declare.set(c.id, {place: c.place});
    }
    const synced = await syncVerseHeld(causeOf(staged.name, items, before.byId), declare, {force: true});
    const subject = `save from ${quoted(staged.name)}: ${[result.added.length ? `added ${result.added.join(', ')}` : '', result.updated.length ? `updated ${result.updated.join(', ')}` : ''].filter(Boolean).join('; ')}`;
    await record(dir, subject);
    log('info', 'verse:save', 'written back', {projectId: staged.projectId, added: result.added, updated: result.updated, replaced: result.replaced.map((r) => r.id), skipped: result.skipped.map((s) => s.id), ms: Math.round(performance.now() - t0)});
    return {result, items, verse: verseTree(dir, synced.registry)};
  } catch (e) {
    log('error', 'verse:save', 'apply failed and reverted', {projectId: staged.projectId}, e);
    try {
      await revertTo(dir, n, `write-back from ${quoted(staged.name)} undone`);
      await syncVerseHeld('write-back undone');
      if (await hasUnrecorded(dir)) await record(dir, 'channelverse: sync (write-back undone)');
    } catch (e2) {
      log('error', 'verse:save', 'the Channelverse could not be put back after a failed write-back; undo in its tab takes back what is left of it', {projectId: staged.projectId}, e2);
    }
    throw e;
  }
};

/** After a write-back: the content the project and the Channelverse now agree on. */
const agreedBase = (base: VerseBase, candidates: Candidate[], verse: Pick<VerseTree, 'byId' | 'tree'>): VerseBase => {
  const next: VerseBase = {version: 1, files: {...base.files}, reused: [...base.reused], shared: [...base.shared]};
  for (const c of candidates) {
    const entry = verse.byId.get(c.id);
    if (!entry || entry.missing || entry.stack !== c.stack || entry.form !== c.form) continue;
    let agreed = false;
    for (const f of c.closure.files) {
      const there = verse.tree.read(f.path);
      if (there === null || sha256(there) !== f.sha256) continue;
      next.files[f.path] = f.sha256;
      agreed = true;
    }
    if (agreed && !next.shared.includes(c.id)) next.shared.push(c.id);
  }
  return next;
};

// ---------------------------------------------------------------- the outbox

/**
 * A write-back that waits. Two kinds: one put aside with its bytes because the Channelverse was
 * busy (applied from those bytes, whatever the project's files have become since), and a note
 * (`pending`) that the project was saved while it was still being written, with nothing staged:
 * its files were not its saved state then, so it is written back from them once they are.
 */
type OutboxFile = {
  version: 1;
  at: string;
  projectId: string;
  name: string;
  attempts: number;
  pending?: true;
  candidates: Omit<Candidate, 'closure'>[];
  files: {path: string; sha256: string}[];
};

const outboxDir = (dir: string) => path.join(dir, OUTBOX_REL);

const dropOutbox = (dir: string): void => {
  try {
    fs.rmSync(outboxDir(dir), {recursive: true, force: true});
  } catch (e) {
    log('warn', 'verse:save', 'a write-back that was put aside could not be removed; it is applied once more when the Channelverse is next free', {dir}, e);
  }
};

/** Puts what a save would give aside in the project, replacing what an earlier save put there. */
const stageOutbox = (dir: string, staged: Staged, attempts = 0): void => {
  const box = outboxDir(dir);
  fs.rmSync(box, {recursive: true, force: true});
  const files = new Map<string, Buffer>();
  for (const c of staged.candidates) for (const [rel, data] of c.closure.bytes) files.set(rel, data);
  for (const [rel, data] of files) writeAtomic(path.join(box, OUTBOX_FILES, rel), data);
  const out: OutboxFile = {
    version: 1,
    at: new Date().toISOString(),
    projectId: staged.projectId,
    name: staged.name,
    attempts,
    candidates: staged.candidates.map(({closure: _closure, ...c}) => c),
    files: [...files].map(([p, data]) => ({path: p, sha256: sha256(data)})).sort((a, b) => (a.path < b.path ? -1 : 1)),
  };
  writeAtomic(path.join(box, OUTBOX_JSON), `${JSON.stringify(out, null, 2)}\n`);
};

/** Notes in the project that it has something to give once it is at rest. */
const notePending = (dir: string, projectId: string, name: string): void => {
  const box = outboxDir(dir);
  fs.rmSync(box, {recursive: true, force: true});
  const out: OutboxFile = {version: 1, at: new Date().toISOString(), projectId, name, attempts: 0, pending: true, candidates: [], files: []};
  writeAtomic(path.join(box, OUTBOX_JSON), `${JSON.stringify(out, null, 2)}\n`);
};

/** What was put aside in a project; null when there is nothing, or it cannot be used (logged,
 * and removed: it would never apply). */
const readOutbox = (dir: string): {staged: Staged; attempts: number; pending: boolean} | null => {
  const box = outboxDir(dir);
  let raw: OutboxFile;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(box, OUTBOX_JSON), 'utf8')) as OutboxFile;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    log('error', 'verse:save', 'a write-back that was put aside is unreadable; it is dropped, and the next save of the project writes back again', {dir}, e);
    dropOutbox(dir);
    return null;
  }
  try {
    if (raw?.version !== 1 || typeof raw.projectId !== 'string' || typeof raw.name !== 'string' || !Array.isArray(raw.candidates) || !Array.isArray(raw.files)) throw new Error('it is not a write-back record');
    const tree = diskTree(path.join(box, OUTBOX_FILES));
    for (const f of raw.files) {
      const data = tree.read(f.path);
      if (data === null || sha256(data) !== f.sha256) throw new Error(`${f.path} is missing or was changed`);
    }
    const candidates: Candidate[] = [];
    for (const c of raw.candidates) {
      if (!adapterFor(c.stack)) throw new Error(`the "${c.stack}" stack is not kept any more`);
      candidates.push({...c, closure: entryClosure(tree, c)});
    }
    return {staged: {projectId: raw.projectId, name: raw.name, candidates}, attempts: Number.isInteger(raw.attempts) ? raw.attempts : 0, pending: raw.pending === true};
  } catch (e) {
    log('error', 'verse:save', 'a write-back that was put aside is not usable; it is dropped, and the next save of the project writes back again', {dir}, e);
    dropOutbox(dir);
    return null;
  }
};

// ---------------------------------------------------------------- the entry points

const toast = (projectId: string, r: VerseSaveResult | null): void => {
  const line = verseSaveText(r);
  if (line) broadcast(projectId, {type: 'toast', level: line.level, text: line.text});
};

/** The project's candidates as they are on disk now; empty when it has none. */
/** What a project folder holds that could be an entry of the Channelverse, as it is on disk now. */
export const projectCandidates = (dir: string): Candidate[] => {
  let treatment: unknown = null;
  try {
    treatment = JSON.parse(fs.readFileSync(path.join(dir, 'treatment.json'), 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'verse:save', 'the treatment could not be read; assets are described by their files alone and places are left out', {dir}, e);
  }
  return candidatesOf(diskTree(dir), treatment);
};

/** Whether a plan would give the Channelverse anything, or leave something behind with a reason. */
const hasNews = (items: PlanItem[]) => items.some((it) => it.verdict !== 'none');

/**
 * Gives the Channelverse what the project made and it does not hold, and what the project
 * changed of what they share; null when there is nothing to give. A failure is part of the
 * result ({error}), never a throw the save would fail on.
 *
 * A save made while the project is still being written ('save-pending') gives nothing: what is
 * on disk then is not what was saved. It answers {deferred} when the project has something to
 * give and leaves a note in the project; the end of the build, the next save made at rest, or
 * the first moment the project is at rest with nothing unsaved gives it. The end of a build
 * ('build') has no one waiting for the answer, so the result goes to the open pages as a note.
 */
export const writeBackOnSave = async (projectId: string, cause: WriteBackCause = 'save'): Promise<VerseSaveResult | null> => {
  if (projectId === VERSE_ID) return null;
  const t0 = performance.now();
  let out: VerseSaveResult | null = null;
  try {
    const dir = projectDir(projectId);
    const candidates = projectCandidates(dir);
    // A project with no asset of its own never touches the Channelverse, not even to read it.
    if (!candidates.length) {
      if (fs.existsSync(outboxDir(dir))) dropOutbox(dir);
      log('debug', 'verse:save', 'the project has nothing for the Channelverse', {projectId, cause});
      return null;
    }
    const project = await loadProject(projectId);
    const base = readBase(dir);
    const staged: Staged = {projectId, name: project.name, candidates};

    if (cause === 'save-pending') {
      const live = verseTree(await ensureVerse(), readRegistry(CONFIG.verseDir));
      const news = hasNews(planWriteBack(candidates, live, base));
      log(news ? 'info' : 'debug', 'verse:save', 'saved while the project is still being written or built; nothing is given to the Channelverse until it is at rest', {projectId, candidates: candidates.length, news});
      if (news) {
        notePending(dir, projectId, project.name);
        out = {deferred: true};
      }
      return out;
    }

    out = await lockedVerse(async (): Promise<VerseSaveResult | null> => {
      // Looked at inside the lock: an agent that started meanwhile is seen here.
      if (verseBusy()) {
        const live = verseTree(await ensureVerse(), readRegistry(CONFIG.verseDir));
        if (!hasNews(planWriteBack(candidates, live, base))) return null;
        stageOutbox(dir, staged);
        log('warn', 'verse:save', 'deferred, verse busy', {projectId, candidates: candidates.length});
        return {deferred: true};
      }
      try {
        const {result, verse} = await applyHeld(staged, base);
        writeBase(dir, agreedBase(base, candidates, verse));
        dropOutbox(dir);
        return nothing(result) ? null : result;
      } catch (e) {
        // What it would have given is kept, and tried again when the Channelverse is next free.
        try {
          stageOutbox(dir, staged, 1);
        } catch (e2) {
          log('error', 'verse:save', 'a failed write-back could not be put aside either; the next save of the project writes back again', {projectId}, e2);
        }
        return {error: (e as Error)?.message ?? String(e)};
      }
    });
    if (out && 'added' in out && (out.added.length || out.updated.length)) await broadcastVerse();
    return out;
  } catch (e) {
    log('error', 'verse:save', 'the write-back failed before anything was written', {projectId, cause}, e);
    out = {error: (e as Error)?.message ?? String(e)};
    return out;
  } finally {
    if (cause === 'build') toast(projectId, out);
    if (out) assetsChanged(projectId);
    log('debug', 'verse:save', 'write-back finished', {projectId, cause, result: out ? Object.keys(out) : null, ms: Math.round(performance.now() - t0)});
  }
};

/** The candidates of a project whose files are its saved state: built (or never built), nothing
 * writing in it, nothing unsaved. Null while that is not so, or cannot be told. */
const atRest = async (projectId: string, dir: string): Promise<Candidate[] | null> => {
  try {
    const project = await loadProject(projectId);
    if (project.draft || (project.build.state !== 'none' && project.build.state !== 'done') || (await hasUnsaved(project))) return null;
    return projectCandidates(dir);
  } catch (e) {
    log('warn', 'verse:save', 'a project with a write-back waiting could not be read; the write-back keeps waiting', {projectId}, e);
    return null;
  }
};

const drainAll = async (): Promise<void> => {
  try {
    let names: string[];
    try {
      names = fs.readdirSync(CONFIG.projectsDir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'verse:save', 'the projects folder cannot be listed; write-backs that were put aside wait', {dir: CONFIG.projectsDir}, e);
      return;
    }
    for (const name of names) {
      const dir = path.join(CONFIG.projectsDir, name);
      if (name === VERSE_ID || !fs.existsSync(path.join(outboxDir(dir), OUTBOX_JSON))) continue;
      const box = readOutbox(dir);
      if (!box) continue;
      if (box.attempts >= OUTBOX_ATTEMPTS) {
        log('debug', 'verse:save', 'a write-back that failed three times waits for the next save of its project', {projectId: box.staged.projectId});
        continue;
      }
      if (box.pending) {
        // Nothing was staged: the project's files are written back once they are its saved
        // state. Until then the note waits (a save or the end of its build gets there first).
        const candidates = await atRest(name, dir);
        if (!candidates) continue;
        if (!candidates.length) {
          dropOutbox(dir);
          continue;
        }
        box.staged.candidates = candidates;
      }
      const result = await lockedVerse(async (): Promise<VerseSaveResult | null> => {
        if (verseBusy()) return {deferred: true};
        try {
          const applied = await applyHeld(box.staged, readBase(dir));
          // The project may have moved on since this was put aside: each of its two records
          // learns what was agreed, and neither takes over what the other holds.
          for (const rel of [BASE_REL, SAVED_BASE_REL]) writeAtomic(path.join(dir, rel), baseText(agreedBase(readBase(dir, rel), box.staged.candidates, applied.verse)));
          dropOutbox(dir);
          log('info', 'verse:save', 'outbox drained', {projectId: box.staged.projectId});
          return nothing(applied.result) ? null : applied.result;
        } catch (e) {
          const attempts = box.attempts + 1;
          log('error', 'verse:save', 'outbox attempt failed', {projectId: box.staged.projectId, attempts, left: Math.max(0, OUTBOX_ATTEMPTS - attempts)}, e);
          try {
            stageOutbox(dir, box.staged, attempts);
          } catch (e2) {
            log('error', 'verse:save', 'the count of failed attempts could not be kept', {projectId: box.staged.projectId}, e2);
          }
          return {error: (e as Error)?.message ?? String(e)};
        }
      });
      // Busy again: everything that is left waits for the next time.
      if (result && 'deferred' in result) return;
      toast(box.staged.projectId, result);
      if (result) assetsChanged(box.staged.projectId);
      if (result && 'added' in result) await broadcastVerse();
    }
  } catch (e) {
    log('error', 'verse:save', 'write-backs that were put aside could not be applied; they are tried again when the Channelverse is next free', {}, e);
  }
};

let drains: Promise<void> = Promise.resolve();

/**
 * Applies the write-backs that were put aside while the Channelverse was busy: one project after
 * the other, each as its save would have. One that fails stays for the next time, three times;
 * after that it waits until the project is saved again. The result reaches the project's open
 * pages as a note. Passes run one after the other, so one asked for while another runs still
 * sees what was put aside meanwhile. Never rejects.
 */
export const drainOutboxes = (): Promise<void> => {
  drains = drains.then(drainAll);
  return drains;
};

// ---------------------------------------------------------------- the other direction

/** What taking an entry into a project did: the files it is made of, and the ones written. */
export type VerseUsed = {id: string; category: string; stack: StackId; version: string; files: string[]; written: string[]};

/**
 * Copies an entry of the Channelverse into a project as it is, outside a build: what the
 * project's agent does instead of drawing again what exists. The project remembers that it took
 * the entry and what it agreed on, so a later save knows a change made here from one made there.
 * Nothing of the project is replaced except an earlier copy of the same entry it has not changed.
 * The files land in the project unsaved, like any other edit.
 */
export const useInProject = async (projectId: string, id: string): Promise<VerseUsed> => {
  if (projectId === VERSE_ID) throw badRequest('the Channelverse takes nothing from itself');
  const project = await loadProject(projectId);
  if (project.build.state === 'running' || project.build.state === 'review') throw conflict('a build takes what its treatment marks for reuse from the Channelverse by itself; use this once the build has finished');
  const dir = projectDir(projectId);
  const t0 = performance.now();
  return lockedVerse(async () => {
    // Half of an agent's work is not an entry to copy.
    if (verseBusy()) throw conflict(BUSY_MESSAGE);
    const live = verseTree(await ensureVerse(), readRegistry(CONFIG.verseDir));
    const entry = live.byId.get(id);
    if (!entry) throw notFound(`no Channelverse entry "${String(id).slice(0, 80)}"`);
    const refuse = (why: string) => conflict(`${entry.id} cannot be used: ${why}`);
    if (entry.missing) throw refuse('its files are missing');
    if (entry.status === 'retired') throw refuse('it is retired');
    if (!projectChannel(dir).stacks.includes(entry.stack)) throw refuse(`it belongs to the ${entry.stack} stack, which this project does not use`);
    const closure = entryClosure(live.tree, entry);
    if (!closure.files.length) throw refuse('its files are missing');
    if (closure.outside.length) throw refuse(`it is not self-contained (${closure.outside[0]})`);

    const base = readBase(dir);
    const mine = diskTree(dir);
    const differs: string[] = [];
    for (const f of closure.files) {
      const here = mine.read(f.path);
      if (here !== null && sha256(here) === f.sha256) continue;
      // Only a copy the project took earlier and left alone may be replaced by the newer one.
      if (here !== null && base.files[f.path] !== sha256(here)) throw conflict(`${f.path} is in this project with other content; ${entry.id} is not copied over it. Use another id for what this project made, or remove the file first`);
      differs.push(f.path);
    }
    try {
      for (const rel of differs) writeAtomic(path.join(dir, rel), closure.bytes.get(rel)!);
      const next: VerseBase = {version: 1, files: {...base.files}, reused: [...new Set([...base.reused, entry.id])], shared: [...new Set([...base.shared, entry.id])]};
      for (const f of closure.files) next.files[f.path] = f.sha256;
      writeAtomic(path.join(dir, BASE_REL), baseText(next));
    } catch (e) {
      log('error', 'verse:save', 'an entry could not be copied into the project; files already written stay as unsaved changes', {projectId, id: entry.id, files: differs}, e);
      throw e;
    }
    log('info', 'verse:save', 'entry taken into a project', {projectId, id: entry.id, version: entry.version.slice(0, 12), written: differs, ms: Math.round(performance.now() - t0)});
    assetsChanged(projectId);
    return {id: entry.id, category: entry.category, stack: entry.stack, version: entry.version, files: closure.files.map((f) => f.path), written: differs};
  });
};
