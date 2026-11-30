// A build reads the Channelverse as it was when the build started: the entries are copied into
// the project once ("pinned"), and every reader of the build uses that copy, so an edit made in
// the Channelverse meanwhile cannot change a build half way.
//
// The pin is a small Channelverse of its own under <project>/.studio/verse-pin: the files of every
// entry a build may reuse, a registry that lists those entries only, and pin.json, which says when
// it was made and which ids the live Channelverse holds (a new thing of the video must not take
// one of them, whether or not the entry made it into the pin). It is written beside its final
// name and renamed into place, so a half-written pin never exists under that name.
import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {VerseEntry, VerseRegistry} from '../../shared/types';
import {diskTree} from '../build/closure';
import {CONFIG} from '../config';
import {log} from '../log';
import {adapterFor, entryClosure} from './adapters';
import {REGISTRY_JSON, parseRegistry, readRegistry, registryText, verseTree, type VerseTree} from './registry';

/** What making a pin needs of the rest of the server: the project folders, the history, the
 * Channelverse folder and its lock. Loaded when a pin is made, never when one is read: the readers
 * (treatment validation, the check) sit low in the module graph and must not pull the project
 * store in with them. */
const makers = async () => {
  const [{projectDir}, {record}, {ensureVerse}, sync] = await Promise.all([import('../projects/store'), import('../history'), import('./project'), import('./sync')]);
  return {projectDir, record, ensureVerse, ...sync};
};

/** Where a project keeps its pin, relative to its folder. */
export const PIN_REL = '.studio/verse-pin';
const PIN_JSON = 'pin.json';
/** Prefix of the folder a pin is written in before it takes its name. Names with ".tmp-" are
 * skipped by the history. */
const TMP_PREFIX = 'verse-pin.tmp-';

/**
 * What a pin says about itself. `entries`: the ids it holds. `leftOut`: active entries it could
 * not hold (files gone, being edited, not self-contained). `taken`: every id of the live
 * Channelverse when it was made, whatever its state: none may name something new. All sorted.
 */
export type PinInfo = {at: string; mode: 'start' | 'retry'; entries: string[]; leftOut: string[]; taken: string[]};
/** A project's pin as a Channelverse to read from, with what it says about itself. */
export type PinnedVerse = VerseTree & {info: PinInfo; taken: ReadonlySet<string>};

type Gathered = {entries: VerseEntry[]; files: Map<string, Buffer>; leftOut: {id: string; why: string}[]; taken: string[]};

const sorted = (ids: Iterable<string>): string[] => [...new Set(ids)].sort();
const isErrno = (e: unknown, ...codes: string[]) => codes.includes((e as NodeJS.ErrnoException)?.code ?? '');
const texts = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Why an active entry cannot be pinned, or, when it can, the bytes of the files it is made of. */
const pinnable = (live: VerseTree, e: VerseEntry): {why: string} | {files: Map<string, Buffer>} => {
  if (e.missing) return {why: 'its files are gone'};
  if (!adapterFor(e.stack)) return {why: `the Channelverse keeps no assets of the "${e.stack}" stack`};
  try {
    const c = entryClosure(live.tree, e);
    if (!c.files.length) return {why: 'none of its files is there'};
    if (c.outside.length) return {why: `it is not self-contained: ${c.outside[0]}`};
    // Its files differ from the version the registry has: someone is changing it right now.
    if (c.version !== e.version) return {why: 'its files changed since the registry was written'};
    return {files: c.bytes};
  } catch (e2) {
    log('warn', 'verse', 'the files of an entry could not be read for the pin; it is left out', {id: e.id, stack: e.stack}, e2);
    return {why: 'its files could not be read'};
  }
};

/**
 * Under the Channelverse's lock: the registry brought in line with the files (or, while an agent
 * is writing there, the registry as written), and the bytes of every entry a build may reuse.
 * Throws when the Channelverse cannot be read at all.
 */
const gather = async (projectId: string): Promise<{got: Gathered; synced: boolean}> => {
  const {ensureVerse, lockedVerse, record, syncVerseHeld, verseBusy} = await makers();
  return lockedVerse(async () => {
    const dir = await ensureVerse();
    let registry: VerseRegistry;
    let synced = false;
    if (!verseBusy()) {
      const s = await syncVerseHeld('build pin');
      registry = s.registry;
      if (s.wrote) {
        synced = true;
        // The sync is one step of the Channelverse's history, as any other sync is.
        try {
          await record(dir, 'channelverse: sync (build pin)');
        } catch (e) {
          log('error', 'verse', 'a change to the Channelverse could not be recorded; undo will not cover it', {projectId, subject: 'build pin'}, e);
        }
      }
    } else {
      log('info', 'verse', 'an agent is writing in the Channelverse; the build pins the registry as written', {projectId});
      registry = readRegistry(dir);
    }
    const live = verseTree(dir, registry, diskTree(dir));
    const got: Gathered = {entries: [], files: new Map(), leftOut: [], taken: sorted(registry.entries.map((e) => e.id))};
    for (const e of registry.entries) {
      if (e.status !== 'active') continue;
      const p = pinnable(live, e);
      if ('why' in p) {
        got.leftOut.push({id: e.id, why: p.why});
        continue;
      }
      got.entries.push(e);
      for (const [rel, data] of p.files) got.files.set(rel, data);
    }
    if (got.leftOut.length) log('warn', 'verse', 'active entries are left out of the pin; the build cannot reuse them', {projectId, leftOut: got.leftOut});
    return {got, synced};
  });
};

/** The ids of the live registry when nothing else of the Channelverse could be read; none when
 * not even that can. */
const takenAfterFailure = (projectId: string): string[] => {
  try {
    return sorted(readRegistry(CONFIG.verseDir).entries.map((e) => e.id));
  } catch (e) {
    log('warn', 'verse', 'the Channelverse registry is unreadable; the pin marks no id as taken', {projectId, dir: CONFIG.verseDir}, e);
    return [];
  }
};

/** Writes the pin beside its final place and renames it there. Throws (after logging) when it
 * cannot be written; the folder written so far is removed. */
const writePin = (pd: string, info: PinInfo, entries: VerseEntry[], files: Map<string, Buffer>): void => {
  const final = path.join(pd, PIN_REL);
  const tmp = path.join(path.dirname(final), `${TMP_PREFIX}${randomBytes(6).toString('hex')}`);
  let rel = '';
  try {
    fs.mkdirSync(tmp, {recursive: true});
    for (const [file, data] of files) {
      rel = file;
      const abs = path.join(tmp, file);
      fs.mkdirSync(path.dirname(abs), {recursive: true});
      fs.writeFileSync(abs, data);
    }
    rel = REGISTRY_JSON;
    fs.writeFileSync(path.join(tmp, REGISTRY_JSON), registryText({version: 1, entries}));
    rel = PIN_JSON;
    fs.writeFileSync(path.join(tmp, PIN_JSON), `${JSON.stringify(info, null, 2)}\n`);
    rel = '';
    fs.rmSync(final, {recursive: true, force: true});
    fs.renameSync(tmp, final);
  } catch (e) {
    try {
      fs.rmSync(tmp, {recursive: true, force: true});
    } catch (e2) {
      log('warn', 'verse', 'a half-written pin could not be removed', {dir: tmp}, e2);
    }
    log('error', 'verse', 'the Channelverse could not be pinned into the project', {dir: final, file: rel || undefined, files: files.size}, e);
    throw e;
  }
};

/**
 * Pins the Channelverse for a build of the project: every active entry whose files are whole and
 * match its registered version is copied into the project. A retry keeps the pin of the build it
 * continues. A Channelverse that cannot be read gives an empty pin (the build makes everything
 * new) and never fails the build; a pin that cannot be written does.
 */
export const pinVerse = async (projectId: string, mode: 'start' | 'retry'): Promise<void> => {
  const t0 = performance.now();
  const {projectDir, broadcastVerse} = await makers();
  let pd: string;
  try {
    pd = projectDir(projectId);
  } catch (e) {
    log('error', 'verse', 'the project to pin the Channelverse for has no folder', {projectId, mode}, e);
    throw e;
  }
  if (mode === 'retry') {
    if (fs.existsSync(path.join(pd, PIN_REL, PIN_JSON))) {
      if (pinnedVerse(pd)) {
        log('debug', 'verse', 'the retry keeps the pin of the build it continues', {projectId});
        return;
      }
      log('warn', 'verse', 'the pin of the build a retry continues is unreadable; the Channelverse is pinned again', {projectId});
    }
  }

  let got: Gathered;
  let synced = false;
  try {
    ({got, synced} = await gather(projectId));
  } catch (e) {
    const taken = takenAfterFailure(projectId);
    log('error', 'verse', 'the Channelverse could not be read for the build; it is pinned empty and the build makes everything new', {projectId, mode, taken: taken.length}, e);
    got = {entries: [], files: new Map(), leftOut: [], taken};
  }
  // Open pages see what the sync brought in line; never rejects.
  if (synced) await broadcastVerse();

  const info: PinInfo = {at: new Date().toISOString(), mode, entries: sorted(got.entries.map((e) => e.id)), leftOut: sorted(got.leftOut.map((l) => l.id)), taken: got.taken};
  writePin(pd, info, got.entries, got.files);
  log('info', 'verse', 'Channelverse pinned for the build', {projectId, mode, entries: info.entries.length, files: got.files.size, leftOut: info.leftOut, ms: Math.round(performance.now() - t0)});
};

const parseInfo = (text: string): PinInfo => {
  const raw = JSON.parse(text) as Record<string, unknown> | null;
  if (typeof raw !== 'object' || raw === null || typeof raw.at !== 'string' || (raw.mode !== 'start' && raw.mode !== 'retry') || !texts(raw.entries) || !texts(raw.leftOut) || !texts(raw.taken)) {
    throw new Error('pin.json needs "at", "mode" ("start" or "retry") and the lists "entries", "leftOut" and "taken"');
  }
  return {at: raw.at, mode: raw.mode, entries: raw.entries, leftOut: raw.leftOut, taken: raw.taken};
};

/** The Channelverse as pinned for the project's build; null when there is no pin, or when the pin
 * cannot be read (the build then reuses nothing). */
export const pinnedVerse = (pd: string): PinnedVerse | null => {
  const dir = path.join(pd, PIN_REL);
  let infoText: string;
  try {
    infoText = fs.readFileSync(path.join(dir, PIN_JSON), 'utf8');
  } catch (e) {
    if (isErrno(e, 'ENOENT', 'ENOTDIR')) {
      log('debug', 'verse', 'the project has no pinned Channelverse', {projectDir: pd});
      return null;
    }
    log('warn', 'verse', 'the pinned Channelverse cannot be read; the build reuses nothing from it', {dir}, e);
    return null;
  }
  try {
    const info = parseInfo(infoText);
    const registry = parseRegistry(fs.readFileSync(path.join(dir, REGISTRY_JSON)));
    return {...verseTree(dir, registry, diskTree(dir)), info, taken: new Set(info.taken)};
  } catch (e) {
    log('warn', 'verse', 'the pinned Channelverse is not usable; the build reuses nothing from it', {dir}, e);
    return null;
  }
};
