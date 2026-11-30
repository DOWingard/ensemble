// The Channelverse registry: <verse folder>/registry.json, the list of the profile's shared
// characters, props and sets with what the application knows about each (what it is, which stack
// it is drawn with, whether builds may reuse it, which exact files it is). The files themselves
// live beside it, laid out as in a project.
//
// The registry is derived from those files (see sync.ts): it never says more than they do, except
// for what a person or an agent declared about an entry (its category, its description, whether
// it is retired).
import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {EPISODES_DIR, VERSE_ENTRY_ID_RE, type VerseEntry, type VerseForm, type VerseRegistry, type VerseStatus} from '../../shared/types';
import {diskTree, type Tree} from '../build/closure';
import {CONFIG} from '../config';
import {log} from '../log';

export const REGISTRY_JSON = 'registry.json';
/** What the Channelverse's agents may read and never edit, as globs below its folder: the
 * registry and the pages (the studio derives both) and the episodes (exported videos). */
export const VERSE_PROTECTED: string[] = [REGISTRY_JSON, 'scenes/**', `${EPISODES_DIR}/**`];
/** An entry keeps this many lines of its history; the oldest go first. */
export const HISTORY_MAX = 50;
export const VERSE_FORMS: readonly VerseForm[] = ['member', 'place', 'rig', 'art', 'set'];
export const VERSE_STATUSES: readonly VerseStatus[] = ['active', 'retired'];

export const emptyRegistry = (): VerseRegistry => ({version: 1, entries: []});

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const texts = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const entryOk = (o: Record<string, unknown>) =>
  typeof o.id === 'string' &&
  VERSE_ENTRY_ID_RE.test(o.id) &&
  typeof o.category === 'string' &&
  typeof o.stack === 'string' &&
  (VERSE_FORMS as readonly unknown[]).includes(o.form) &&
  texts(o.variants) &&
  typeof o.description === 'string' &&
  typeof o.version === 'string' &&
  texts(o.files) &&
  (VERSE_STATUSES as readonly unknown[]).includes(o.status) &&
  typeof o.createdIn === 'string' &&
  typeof o.createdAt === 'string' &&
  typeof o.updatedAt === 'string' &&
  Array.isArray(o.history);

/** A registry from its JSON text. Throws when the text is not a registry: a broken registry must
 * never be read as an empty one, or the next write would drop every entry. */
export const parseRegistry = (text: string | Uint8Array): VerseRegistry => {
  const raw = JSON.parse(typeof text === 'string' ? text : Buffer.from(text).toString('utf8')) as unknown;
  if (!isObj(raw) || raw.version !== 1 || !Array.isArray(raw.entries)) throw new Error('not a Channelverse registry: it needs "version": 1 and an "entries" list');
  const seen = new Set<string>();
  for (const e of raw.entries) {
    if (!isObj(e) || !entryOk(e)) throw new Error(`not a Channelverse registry: entry ${JSON.stringify(isObj(e) ? e.id : e).slice(0, 80)} is incomplete`);
    if (seen.has(e.id as string)) throw new Error(`not a Channelverse registry: entry "${e.id as string}" is listed twice`);
    seen.add(e.id as string);
  }
  return raw as unknown as VerseRegistry;
};

/** The registry in a Channelverse folder; an empty one when the folder has none yet. */
export const readRegistry = (verseDir: string): VerseRegistry => {
  const file = path.join(verseDir, REGISTRY_JSON);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR') return emptyRegistry();
    log('error', 'verse', 'the Channelverse registry cannot be read', {file}, e);
    throw e;
  }
  try {
    const registry = parseRegistry(text);
    log('debug', 'verse', 'registry read', {file, entries: registry.entries.length, bytes: text.length});
    return registry;
  } catch (e) {
    log('error', 'verse', 'the Channelverse registry is not usable; nothing is changed until it is repaired', {file}, e);
    throw new Error(`the Channelverse registry ${file} is not usable: ${(e as Error).message}`);
  }
};

const byId = (a: VerseEntry, b: VerseEntry) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The registry as it is stored: entries by id, so its bytes depend on what it says alone. */
export const registryText = (r: VerseRegistry): string => `${JSON.stringify({version: 1, entries: [...r.entries].sort(byId)}, null, 2)}\n`;

/** Writes the registry when it differs from the one on disk; returns whether it was written. */
export const writeRegistry = (verseDir: string, r: VerseRegistry): boolean => {
  const file = path.join(verseDir, REGISTRY_JSON);
  const text = registryText(r);
  try {
    if (fs.readFileSync(file, 'utf8') === text) return false;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'verse', 'the registry on disk could not be compared; writing it', {file}, e);
  }
  // Not a ".tmp-" name: the history skips those, and this one never outlives the rename.
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(verseDir, {recursive: true});
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, {force: true});
    log('error', 'verse', 'the Channelverse registry could not be written', {file}, e);
    throw e;
  }
  log('info', 'verse', 'registry written', {file, entries: r.entries.length});
  return true;
};

/** A Channelverse to read from: its folder, its registry, the entries by id and its files. The
 * live one is the profile's folder; a build reads the copy it pinned. */
export type VerseTree = {dir: string; registry: VerseRegistry; byId: ReadonlyMap<string, VerseEntry>; tree: Tree};

export const verseTree = (dir: string, registry: VerseRegistry, tree: Tree = diskTree(dir)): VerseTree => ({
  dir,
  registry,
  byId: new Map(registry.entries.map((e) => [e.id, e])),
  tree,
});

/** The profile's Channelverse as it is on disk now. Throws when its registry is unusable. */
export const liveVerse = (): VerseTree => verseTree(CONFIG.verseDir, readRegistry(CONFIG.verseDir));
