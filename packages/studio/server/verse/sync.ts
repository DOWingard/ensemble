// Keeping the Channelverse registry true to its files, and showing it.
//
// The files in the Channelverse folder are what an entry is; the registry says what the
// application knows about each. After anything changes the files (an agent's turn, an undo, a
// Save that adds a video's assets, the job that populates it) the registry is derived again from
// disk: a file nobody had registered becomes an entry, a changed entry gets a new version and a
// line in its history, an entry whose files are gone is kept and marked missing. Nothing is ever
// removed by a sync. Each entry then gets one generated page per variant (see pages.ts).
//
// One writer at a time: everything that changes the folder runs inside lockedVerse. The agents
// that write in it for minutes (the chat, the job) cannot hold the lock that long; they announce
// themselves instead (verseBusy), and whoever takes the lock looks at that before writing.
import fs from 'node:fs';
import path from 'node:path';
import {VERSE_CATEGORIES, VERSE_ID, stackLabel, type CastKind, type SceneId, type StackId, type VerseCard, type VerseEntry, type VerseForm, type VersePatchBody, type VerseRegistry, type VerseUse, type VerseView} from '../../shared/types';
import type {Tree} from '../build/closure';
import {diskTree} from '../build/closure';
import {CONFIG} from '../config';
import {lastEntry, record, undoLast} from '../history';
import {broadcastAll, totalClients} from '../hub';
import {log} from '../log';
import {badRequest, conflict, notFound} from '../projects/errors';
import {listProjects, loadProject, projectDir, syncScenesFromDisk} from '../projects/store';
import {allowedStackIds, defaultStackId, stacks} from '../stacks';
import {profileName} from '../style';
import {adapterFor, adapters, entryClosure, variantsIn, type AssetRoot, type VerseStackAdapter} from './adapters';
import {verseChanged} from './assets';
import {versePages, writePages} from './pages';
import {ensureVerse} from './project';
import {HISTORY_MAX, VERSE_STATUSES, readRegistry, writeRegistry} from './registry';

export const CAST_KINDS: readonly CastKind[] = ['figure', 'crowd', 'prop', 'set', 'object3d'];
export const DESCRIPTION_MAX = 300;
/** What a project remembers of the last time it and the Channelverse agreed, as saved. */
export const SAVED_BASE_REL = '.studio/saved-verse-base.json';

export type RegistryChange = {added: string[]; updated: string[]; missing: string[]; restored: string[]};
const noChange = (): RegistryChange => ({added: [], updated: [], missing: [], restored: []});
export const registryChanged = (c: RegistryChange) => c.added.length + c.updated.length + c.missing.length + c.restored.length > 0;

/** What is known about an entry beyond its files, said by whoever brings it in: the video it
 * comes from, the plan of the job that makes it, the agent that describes it. */
export type Declared = Partial<Pick<VerseEntry, 'category' | 'kind' | 'description' | 'place' | 'createdIn' | 'form' | 'stack'>>;

// ---------------------------------------------------------------- one writer at a time

let chain: Promise<unknown> = Promise.resolve();
/** Runs `fn` when every earlier change to the Channelverse has finished. One Studio serves one
 * profile, so one chain in this process is the only writer. */
export const lockedVerse = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = chain.then(fn, fn);
  chain = next.catch(() => undefined);
  return next;
};

const busyProbes = new Map<string, () => boolean>();
/** An agent that writes in the Channelverse folder over a long time says so through a probe. */
export const registerVerseBusy = (name: string, probe: () => boolean): void => {
  busyProbes.set(name, probe);
};
/** True while an agent is writing in the Channelverse folder: its chat turn, the job that
 * populates it, or a build adding the characters of its stage play. Nothing else may write there
 * meanwhile. `except`: a writer that asks about the others (the chat queues its own turns). */
export const verseBusy = (opts: {except?: string} = {}): boolean => {
  for (const [name, probe] of busyProbes) {
    if (name === opts.except) continue;
    try {
      if (probe()) return true;
    } catch (e) {
      log('warn', 'verse', 'could not tell whether an agent is writing in the Channelverse; assuming it is', {probe: name}, e);
      return true;
    }
  }
  return false;
};
export const BUSY_MESSAGE = 'the Channelverse agent is working; wait for it to finish or stop it first';

// ---------------------------------------------------------------- deriving the registry

type Found = {a: VerseStackAdapter; id: string; form: VerseForm; variants: string[]; files: string[]};

/** The entries the files of a tree stand for, by id. An id two stacks (or two forms) could claim
 * goes to the entry the registry already has, else to the first found. */
const findRoots = (tree: Tree, prev: ReadonlyMap<string, VerseEntry>): Map<string, Found> => {
  const out = new Map<string, Found>();
  for (const a of adapters()) {
    let roots: AssetRoot[];
    try {
      roots = a.roots(tree);
    } catch (e) {
      log('warn', 'verse', 'the files of a stack could not be listed; its entries are left as they are', {stack: a.stack}, e);
      continue;
    }
    log('debug', 'verse', 'entry files found', {stack: a.stack, roots: roots.length});
    for (const r of roots) {
      const have = out.get(r.id);
      if (have && have.a === a && have.form === r.form) {
        if (!have.variants.includes(r.variant)) {
          have.variants.push(r.variant);
          have.files.push(r.file);
        }
        continue;
      }
      // Another kind of entry under an id that is taken: the registry's kind keeps the id, else
      // the kind found first does.
      const known = prev.get(r.id);
      const registered = !!known && known.stack === a.stack && known.form === r.form;
      if (known ? !registered : !!have) {
        log('warn', 'verse', 'an id is used by two kinds of entry; this one is ignored', {id: r.id, ignored: `${a.stack}/${r.form}`, file: r.file, kept: known ? `${known.stack}/${known.form}` : `${have!.a.stack}/${have!.form}`});
        continue;
      }
      if (have) log('warn', 'verse', 'an id is used by two kinds of entry; the one the registry has is kept', {id: r.id, kept: `${a.stack}/${r.form}`, ignored: `${have.a.stack}/${have.form}`});
      out.set(r.id, {a, id: r.id, form: r.form, variants: [r.variant], files: [r.file]});
    }
  }
  // Variants in the stack's order, whatever order the folder listed them in.
  for (const f of out.values()) f.variants = f.a.variantsOf(f.form).filter((v) => f.variants.includes(v));
  return out;
};

const capped = <T>(history: T[]): T[] => (history.length > HISTORY_MAX ? history.slice(history.length - HISTORY_MAX) : history);

/**
 * The registry that a tree (a Channelverse folder) stands for now, given the one it had. `cause`
 * goes into the history line of every entry whose version changed. `declare`: what is known about
 * entries that are new; with `force` it also replaces what the registry says about one it has.
 */
export const deriveRegistry = (
  tree: Tree,
  prev: VerseRegistry,
  o: {at?: string; cause: string | ((id: string) => string); declare?: ReadonlyMap<string, Declared>; force?: boolean},
): {registry: VerseRegistry; change: RegistryChange} => {
  const at = o.at ?? new Date().toISOString();
  const cause = (id: string) => (typeof o.cause === 'string' ? o.cause : o.cause(id));
  const change = noChange();
  const prevById = new Map(prev.entries.map((e) => [e.id, e]));
  const found = findRoots(tree, prevById);

  const entries: VerseEntry[] = prev.entries.map((e) => {
    const a = adapterFor(e.stack);
    // An entry of a stack that is not kept any more stays exactly as it is.
    if (!a) return e;
    const variants = variantsIn(tree, a, e.id, e.form);
    if (!variants.length) {
      if (!e.missing) change.missing.push(e.id);
      return {...e, missing: true};
    }
    const c = entryClosure(tree, e);
    const {missing: wasMissing, ...rest} = e;
    let next: VerseEntry = {...rest, variants, ...a.facts(e, tree)};
    if (wasMissing) change.restored.push(e.id);
    if (c.version !== e.version) {
      if (!wasMissing) change.updated.push(e.id);
      next = {...next, version: c.version, files: c.files.map((f) => f.path), updatedAt: at, history: capped([...e.history, {version: c.version, at, cause: cause(e.id)}])};
    }
    const d = o.force ? o.declare?.get(e.id) : undefined;
    if (d) next = {...next, ...declaredFields(a, next.form, d, next)};
    return next;
  });

  for (const f of [...found.values()].sort((x, y) => (x.id < y.id ? -1 : 1))) {
    if (prevById.has(f.id)) continue;
    const d = o.declare?.get(f.id);
    // A place of the math stack needs the geometry a treatment or a plan gave it; its files
    // alone do not say where things stand in it.
    if (f.form === 'place' && !d?.place) {
      log('debug', 'verse', 'place files with no geometry on record are left alone', {id: f.id, files: f.files});
      continue;
    }
    const stub = {id: f.id, form: f.form, stack: f.a.stack};
    const c = entryClosure(tree, stub);
    let description = d?.description ?? '';
    if (!description) {
      // What the file of its first variant says about itself.
      const file = f.a.fileOf(f.id, f.form, f.variants[0]);
      const src = tree.read(file);
      try {
        description = src ? f.a.describe(file, src.toString('utf8')) : '';
      } catch (e) {
        log('warn', 'verse', 'a new entry file could not be read for its description', {id: f.id, file}, e);
      }
    }
    const base: VerseEntry = {
      id: f.id,
      category: '',
      stack: f.a.stack,
      form: f.form,
      variants: f.variants,
      description: description.slice(0, DESCRIPTION_MAX),
      version: c.version,
      files: c.files.map((x) => x.path),
      status: 'active',
      createdIn: d?.createdIn ?? VERSE_ID,
      createdAt: at,
      updatedAt: at,
      history: [{version: c.version, at, cause: cause(f.id)}],
    };
    const entry: VerseEntry = {...base, ...declaredFields(f.a, f.form, d ?? {}, null)};
    entries.push({...entry, ...f.a.facts(entry, tree)});
    change.added.push(f.id);
  }
  entries.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  return {registry: {version: 1, entries}, change};
};

/** The fields a declaration decides. `current`: the entry it is applied to, null for a new one. */
const declaredFields = (a: VerseStackAdapter, form: VerseForm, d: Declared, current: VerseEntry | null): Partial<VerseEntry> => {
  const out: Partial<VerseEntry> = {};
  const member = form === 'member';
  const kind = member ? (d.kind ?? current?.kind ?? 'prop') : undefined;
  if (kind) out.kind = kind;
  out.category = d.category ?? (current && !d.kind ? current.category : a.categoryOf(form, kind));
  if (d.description !== undefined && d.description !== '') out.description = d.description.replace(/\s+/g, ' ').trim().slice(0, DESCRIPTION_MAX);
  if (form === 'place' && d.place) out.place = d.place;
  if (d.createdIn !== undefined) out.createdIn = d.createdIn;
  return out;
};

// ---------------------------------------------------------------- syncing

export type VerseSync = {registry: VerseRegistry; change: RegistryChange; pages: {written: SceneId[]; removed: SceneId[]}; wrote: boolean};

/**
 * Brings the registry and the pages in line with the files, for a caller that holds the lock.
 * Nothing is recorded in the history here: the caller records once it has finished, so one undo
 * step takes the files, the registry and the pages back together.
 */
export const syncVerseHeld = async (cause: string | ((id: string) => string), declare?: ReadonlyMap<string, Declared>, opts: {force?: boolean} = {}): Promise<VerseSync> => {
  const t0 = performance.now();
  const dir = await ensureVerse();
  const label = typeof cause === 'string' ? cause : 'write-back';
  try {
    const {registry, change} = deriveRegistry(diskTree(dir), readRegistry(dir), {cause, declare, force: opts.force});
    const written = writeRegistry(dir, registry);
    let pages: VerseSync['pages'] = {written: [], removed: []};
    try {
      pages = writePages(dir, registry, await loadProject(VERSE_ID));
      await syncScenesFromDisk(VERSE_ID);
    } catch (e) {
      log('error', 'verse', 'the pages of the Channelverse could not be brought up to date; cards keep the pages they have', {cause: label}, e);
    }
    const wrote = written || pages.written.length + pages.removed.length > 0;
    log(wrote ? 'info' : 'debug', 'verse', wrote ? 'synced' : 'already in line with the files', {cause: label, ...change, pagesWritten: pages.written.length, pagesRemoved: pages.removed.length, entries: registry.entries.length, ms: Math.round(performance.now() - t0)});
    return {registry, change, pages, wrote};
  } catch (e) {
    log('error', 'verse', 'sync failed', {cause: label}, e);
    throw e;
  }
};

/** Records what a sync wrote as one step of the Channelverse's history. Never throws. */
const recordSync = async (dir: string, subject: string): Promise<void> => {
  try {
    await record(dir, subject);
  } catch (e) {
    log('error', 'verse', 'a change to the Channelverse could not be recorded; undo will not cover it', {subject}, e);
  }
};

/**
 * The whole sync after the files may have changed: the registry, the pages and their place in the
 * scene library, then the open tabs. What it wrote becomes one step of the history, unless the
 * caller records the change itself (`record: false`): bytes written and left unrecorded would be
 * what the next undo takes back, instead of the change the creator means.
 */
export const syncVerse = async (cause: string, opts: {record?: boolean} = {}): Promise<VerseSync> => {
  const out = await lockedVerse(async () => {
    const synced = await syncVerseHeld(cause);
    // While an agent is writing, what is on disk is half its work: its turn records it when it ends.
    if (synced.wrote && opts.record !== false && !verseBusy()) await recordSync(CONFIG.verseDir, `channelverse: sync (${cause})`);
    return synced;
  });
  await broadcastVerse();
  return out;
};

/**
 * Undo in the Channelverse: the newest change is taken back, and the registry and pages follow
 * the files it brought back. Refused while an agent is writing there: an undo would first record
 * its half-written files as a change and then take exactly those away from under it. Returns the
 * subject of the change undone, or null when there was nothing to undo.
 */
export const undoVerse = async (): Promise<string | null> => {
  const reverted = await lockedVerse(async () => {
    if (verseBusy()) throw conflict(BUSY_MESSAGE);
    const dir = await ensureVerse();
    const subject = await undoLast(dir);
    if (subject === null) return null;
    // The undo brought the registry of that time back with the files; a sync that still finds
    // something to write is recorded, so the next undo does not stumble over it.
    const synced = await syncVerseHeld('undo');
    if (synced.wrote) await recordSync(dir, 'channelverse: sync (undo)');
    log('info', 'verse', 'change undone', {subject, entry: await lastEntry(dir).catch(() => null)});
    return subject;
  });
  await broadcastVerse();
  return reverted;
};

// ---------------------------------------------------------------- the view

type BaseFile = {mtimeMs: number; shared: string[]};
const baseCache = new Map<string, BaseFile>();

/** The ids a saved project has in common with the Channelverse, from what it remembers of its
 * last save; none when it remembers nothing. */
const sharedOf = (dir: string, projectId: string): string[] => {
  const file = path.join(dir, SAVED_BASE_REL);
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'verse', 'a project\'s record of what it shares with the Channelverse cannot be read; it is counted as using nothing', {project: projectId}, e);
    baseCache.delete(file);
    return [];
  }
  const hit = baseCache.get(file);
  if (hit && hit.mtimeMs === mtimeMs) return hit.shared;
  let shared: string[] = [];
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {shared?: unknown};
    shared = Array.isArray(raw.shared) ? raw.shared.filter((x): x is string => typeof x === 'string') : [];
  } catch (e) {
    log('warn', 'verse', 'a project\'s record of what it shares with the Channelverse is unreadable; it is counted as using nothing', {project: projectId}, e);
  }
  baseCache.set(file, {mtimeMs, shared});
  return shared;
};

/** Which saved projects hold which entries: a project uses an entry it took from the Channelverse
 * or gave to it. */
export const usesOf = async (r: VerseRegistry): Promise<Map<string, VerseUse[]>> => {
  const known = new Set(r.entries.map((e) => e.id));
  const uses = new Map<string, VerseUse[]>();
  for (const p of await listProjects()) {
    if (p.draft) continue;
    let dir: string;
    try {
      dir = projectDir(p.id);
    } catch (e) {
      log('debug', 'verse', 'a project folder name is not a project id; skipped', {project: p.id}, e);
      continue;
    }
    for (const id of sharedOf(dir, p.id)) {
      if (!known.has(id)) continue;
      uses.set(id, [...(uses.get(id) ?? []), {projectId: p.id, name: p.name}]);
    }
  }
  return uses;
};

/** The view of the job that populates the Channelverse, given by its module when it loads. */
let buildView: () => VerseView['build'] = () => null;
export const registerBuildView = (fn: () => VerseView['build']): void => {
  buildView = fn;
};

const stackRows = (): VerseView['stacks'] => {
  let allowed: StackId[] = [];
  let lead: StackId | null = null;
  try {
    allowed = allowedStackIds();
    lead = defaultStackId();
  } catch (e) {
    log('warn', 'verse', 'the profile\'s channel could not be read; the view marks no stack as allowed', {}, e);
  }
  return stacks().map((s) => ({id: s.id, label: stackLabel(s.id), allowed: allowed.includes(s.id), lead: s.id === lead}));
};

/** Everything the Channelverse tab shows. Throws when the registry is unusable. */
export const verseView = async (): Promise<VerseView> => {
  const dir = await ensureVerse();
  const registry = readRegistry(dir);
  const uses = await usesOf(registry);
  const cards: VerseCard[] = registry.entries.map((e) => ({...e, pages: versePages(dir, e), uses: uses.get(e.id) ?? []}));
  return {dir, profile: profileName(), categories: VERSE_CATEGORIES, stacks: stackRows(), cards, build: buildView()};
};

/** Sends the view to every open page. Never rejects. */
export const broadcastVerse = async (): Promise<void> => {
  try {
    if (totalClients() === 0) return;
    broadcastAll({type: 'verse', verse: await verseView()});
    // What each open project still has to give depends on what the Channelverse holds.
    verseChanged();
  } catch (e) {
    log('error', 'verse', 'the Channelverse view could not be sent to the open pages', {}, e);
  }
};

// ---------------------------------------------------------------- edits to what the registry says

const cleanText = (v: unknown, field: string): string => {
  if (typeof v !== 'string') throw badRequest(`${field} must be text`);
  return v.replace(/\s+/g, ' ').trim();
};

/**
 * Changes what the registry says about one entry. The creator may retire it or put it back in
 * use, reword it and file it under another category; the Channelverse's agent (`by: 'agent'`) may
 * say what an entry is (category, kind, description), which is also how it tells the studio about
 * one it has just written. A creator's edit is one step of the history and is refused while an
 * agent is writing in the folder; an agent's is part of the turn that makes it.
 */
export const patchEntry = (id: string, body: VersePatchBody, by: 'user' | 'agent'): Promise<VerseView> =>
  lockedVerse(async () => {
    const dir = await ensureVerse();
    const busy = verseBusy();
    if (by === 'user' && busy) throw conflict(BUSY_MESSAGE);
    if (by === 'agent' && body.status !== undefined) throw badRequest('whether an entry is retired is the creator\'s to decide');
    if (body.status !== undefined && !VERSE_STATUSES.includes(body.status)) throw badRequest(`status must be one of ${VERSE_STATUSES.join(', ')}`);
    if (body.category !== undefined && !VERSE_CATEGORIES.some((c) => c.id === body.category)) throw badRequest(`unknown category "${String(body.category).slice(0, 40)}"; one of: ${VERSE_CATEGORIES.map((c) => c.id).join(', ')}`);
    if (body.kind !== undefined && !CAST_KINDS.includes(body.kind)) throw badRequest(`kind must be one of ${CAST_KINDS.join(', ')}`);
    const description = body.description === undefined ? undefined : cleanText(body.description, 'description');
    if (description !== undefined && description.length > DESCRIPTION_MAX) throw badRequest(`description is longer than ${DESCRIPTION_MAX} characters`);

    // The files as they are now: an entry the agent has just written is found before it is described.
    const synced = await syncVerseHeld(by === 'agent' ? 'made in the Channelverse' : 'edited');
    const registry = synced.registry;
    const entry = registry.entries.find((e) => e.id === id);
    if (!entry) {
      const place = adapters().some((x) => x.forms.includes('place') && variantsIn(diskTree(dir), x, id, 'place').length > 0);
      throw notFound(`no Channelverse entry "${String(id).slice(0, 80)}"${place ? ': its files are a place, and a place enters the Channelverse with the geometry of the video or the plan that defines it' : ''}`);
    }
    if (body.kind !== undefined && entry.form !== 'member') throw badRequest('kind applies to math members only');
    const a = adapterFor(entry.stack);
    const before = JSON.stringify(entry);
    if (description !== undefined) entry.description = description;
    if (body.status !== undefined) entry.status = body.status;
    if (body.kind !== undefined) entry.kind = body.kind;
    if (body.category !== undefined) entry.category = body.category;
    else if (body.kind !== undefined && a) entry.category = a.categoryOf('member', body.kind);
    const fields = (['status', 'description', 'category', 'kind'] as const).filter((k) => body[k] !== undefined);
    const edited = JSON.stringify(entry) !== before;
    if (edited) {
      entry.updatedAt = new Date().toISOString();
      writeRegistry(dir, registry);
      // A kind decides where a member stands on its page.
      try {
        writePages(dir, registry, await loadProject(VERSE_ID));
        await syncScenesFromDisk(VERSE_ID);
      } catch (e) {
        log('error', 'verse', 'the pages could not be rewritten after an entry was edited', {id}, e);
      }
    }
    // While an agent is writing, its turn records everything it did as one step.
    if ((edited || synced.wrote) && !busy) await recordSync(dir, `channelverse: ${id}: ${fields.join(', ') || 'declared'}${body.status ? ` (${body.status})` : ''}`);
    log(edited ? 'info' : 'debug', 'verse', edited ? 'entry patched' : 'entry edit changed nothing', {id, by, fields});
    const view = await verseView();
    if (totalClients() > 0) broadcastAll({type: 'verse', verse: view});
    return view;
  });
