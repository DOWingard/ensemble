// Reuse of the Channelverse in a build. A cast member or place the treatment marks `reuse` is
// taken from the Channelverse as the build pinned it: the treatment names the exact version
// (stamped here, never by an agent), the cast stage copies that version's files into the project
// before any writer runs, and until the build has finished the copies must stay what was copied.
// Every stack goes the same way: what an entry is made of is its adapter's to say.
import {createHash, randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DEFAULT_STACK, VERSE_CATEGORIES, type CastKind, type Dimension, type Place, type StackId, type Treatment, type TreatmentCast, type VerseEntry, type VerseForm, type VerseLookup, type VerseOrigin} from '../../shared/types';
import {log} from '../log';
import {adapterOf, entryClosure} from '../verse/adapters';
import type {PinnedVerse} from '../verse/pin';
import type {VerseTree} from '../verse/registry';
import {closureOf, diskTree, type Closure} from './closure';

type Report = (message: string, path: string) => void;

/** What reuse is decided against: the pinned entries, every id the Channelverse holds (`taken`,
 * retired and unpinned ones too), the active ids the pin left out because their files were not
 * the registered version, and the ids this project shares with the Channelverse already (`own`:
 * what it gave it or took from it, which are this project's to keep under their ids). */
export type ReuseVerse = VerseLookup & {taken?: ReadonlySet<string>; info?: {leftOut: string[]}; own?: ReadonlySet<string>};

/** The reuse lookup of a project: its build's pin with the ids it already shares. Null when no
 * build of the project has pinned the Channelverse. */
export const reuseVerseOf = (dir: string, pin: PinnedVerse | null): ReuseVerse | null => {
  if (!pin) return null;
  return {byId: pin.byId, taken: pin.taken, info: pin.info, own: new Set(readRemembered(dir).shared)};
};

// ---------------------------------------------------------------- what the project remembers
//
// The record of what a project and the Channelverse agree on (.studio/verse-base.json) is the
// write-back's; a build only adds to it what it copied. It is read and written here in the same
// form, without loading the write-back and the project store with it.

/** Where a project keeps what it remembers of the Channelverse; the write-back's BASE_REL. */
export const REMEMBERED_REL = '.studio/verse-base.json';
type Remembered = {version: 1; files: Record<string, string>; reused: string[]; shared: string[]};

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** What the project remembers; an empty record when it remembers nothing or the record is unreadable. */
const readRemembered = (dir: string): Remembered => {
  const empty: Remembered = {version: 1, files: {}, reused: [], shared: []};
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, REMEMBERED_REL), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'build:reuse', 'what the project remembers of the Channelverse cannot be read; it is treated as remembering nothing', {dir}, e);
    return empty;
  }
  try {
    const raw = JSON.parse(text) as Record<string, unknown> | null;
    if (typeof raw !== 'object' || raw === null || typeof raw.files !== 'object' || raw.files === null || Array.isArray(raw.files)) throw new Error('it needs a "files" record');
    const files: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.files as Record<string, unknown>)) if (typeof v === 'string') files[k] = v;
    return {version: 1, files, reused: strings(raw.reused), shared: strings(raw.shared)};
  } catch (e) {
    log('warn', 'build:reuse', 'what the project remembers of the Channelverse is not usable; it is treated as remembering nothing', {dir}, e);
    return empty;
  }
};

/** The form a treatment entry takes on its stack: a cast member is a member of the math stack
 * and a rig (living things) or a piece of art (the rest) of the story stack; a place is a place or a
 * set. */
export const formOf = (type: 'cast' | 'place', stack: StackId, kind?: CastKind): VerseForm => {
  if (stack === 'story') return type === 'place' ? 'set' : kind === 'figure' || kind === 'crowd' ? 'rig' : 'art';
  return type === 'place' ? 'place' : 'member';
};

/** The category a treatment entry falls in, as the Channelverse files it. */
const categoryOf = (type: 'cast' | 'place', stack: StackId, kind?: CastKind): string => adapterOf(stack).categoryOf(formOf(type, stack, kind), kind);
const oneOf = (category: string): string => (VERSE_CATEGORIES.find((c) => c.id === category)?.one ?? category).toLowerCase();

type Decision = {from?: VerseOrigin; entry?: VerseEntry};

/**
 * What an entry's `reuse` flag comes to. true: the id must be a pinned entry of the same stack and
 * category, and the entry is stamped with the version to copy. Absent: the id must be new to the
 * Channelverse, so a look-alike never shadows an entry every video shares.
 */
export const decide = (type: 'cast' | 'place', id: string, flag: unknown, stack: StackId, kind: CastKind | undefined, verse: ReuseVerse | null | undefined, at: string, error: Report): Decision => {
  const hit = verse?.byId.get(id);
  const taken = (!!hit || !!verse?.taken?.has(id)) && !verse?.own?.has(id);
  if (flag === true) {
    const refuse = (why: string): Decision => {
      log('warn', 'build:reuse', 'a reuse mark cannot be kept', {id, type, stack, why});
      error(`${id} cannot be reused: ${why}`, `${at}/reuse`);
      return {};
    };
    if (!hit) return refuse(!taken ? 'not in the Channelverse' : verse?.info?.leftOut.includes(id) ? 'its files are missing' : 'retired');
    if (hit.stack !== stack) return refuse(`it belongs to the ${hit.stack} stack`);
    const wanted = categoryOf(type, stack, kind);
    const form = formOf(type, stack, kind);
    if (hit.category !== wanted || hit.form !== form) return refuse(`it is a ${oneOf(hit.category)}, not a ${oneOf(wanted)}`);
    return {from: {id, version: hit.version}, entry: hit};
  }
  if (taken) {
    error(hit ? `${id} is in the Channelverse: mark it reuse: true to take it as it is, or choose another id` : `${id} is taken in the Channelverse and cannot be reused in this video: choose another id`, `${at}/id`);
  }
  return {};
};

/** A cast entry of a treatment under the reuse rules; problems are reported as fatal. A reused
 * member looks as the Channelverse says: its kind (math stack) and description come from there. */
export const castWithReuse = (entry: TreatmentCast, flag: unknown, index: number, verse: ReuseVerse | null | undefined, error: Report): TreatmentCast => {
  const stack = entry.stack ?? DEFAULT_STACK;
  const d = decide('cast', entry.id, flag, stack, entry.kind, verse, `/cast/${index}`, error);
  if (!d.entry || !d.from) return entry;
  return {
    ...entry,
    kind: d.entry.kind ?? entry.kind,
    description: d.entry.description || entry.description,
    reuse: true,
    from: d.from,
  };
};

/**
 * A place entry under the reuse rules. A reused place is returned whole, with the Channelverse's
 * geometry: a math place as its entry keeps it, a story set with its marks (their positions
 * live in the set's own file). For any other entry the caller validates the geometry it was given.
 */
export const placeReuse = (raw: {id: string; meaning?: string}, flag: unknown, stack: StackId, index: number, verse: ReuseVerse | null | undefined, error: Report): Place | null => {
  const d = decide('place', raw.id, flag, stack, undefined, verse, `/world/places/${index}`, error);
  if (!d.entry || !d.from) return null;
  const e = d.entry;
  if (e.place) {
    const p = e.place;
    return {id: e.id, dimension: p.dimension, description: e.description || p.description, meaning: raw.meaning || p.meaning, extent: p.extent, anchors: p.anchors, ...(p.generator ? {generator: p.generator} : {}), stack, reuse: true, from: d.from};
  }
  if (e.form === 'set')
    return {id: e.id, dimension: '3d', description: e.description, meaning: raw.meaning ?? '', extent: {x: 0, z: 0, w: 0, d: 0}, anchors: (e.marks ?? []).map((name) => ({name, at: []})), stack, reuse: true, from: d.from};
  log('error', 'build:reuse', 'a reused place has no geometry in the Channelverse', {id: e.id, form: e.form, stack});
  error(`${e.id} cannot be reused: the Channelverse keeps no geometry for it`, `/world/places/${index}/reuse`);
  return null;
};

// ---------------------------------------------------------------- copying

export type ReuseCopy = {
  /** Every copied file, project-relative, sorted. Writers may read them and never change them. */
  files: string[];
  /** Reused math members with the variants they came with. */
  members: Map<string, Set<Dimension>>;
  /** Reused places (math) and sets (story). */
  places: Set<string>;
  /** Reused story rigs and art. */
  assets: Set<string>;
  /** Copied files that were on disk with other bytes and were put back. */
  restored: string[];
};

export const noReuse = (): ReuseCopy => ({files: [], members: new Map(), places: new Set(), assets: new Set(), restored: []});

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

/** Records in what the project remembers of the Channelverse that it took these entries as
 * these bytes, so a later Save knows a change made here from one made there. */
const rememberCopies = (dir: string, ids: string[], files: Map<string, Buffer>): void => {
  const base = readRemembered(dir);
  for (const [rel, data] of files) base.files[rel] = sha256(data);
  const next = {
    version: 1,
    files: Object.fromEntries(Object.entries(base.files).sort(([a], [b]) => (a < b ? -1 : 1))),
    reused: [...new Set([...base.reused, ...ids])].sort(),
    shared: [...new Set([...base.shared, ...ids])].sort(),
  };
  const file = path.join(dir, REMEMBERED_REL);
  const tmp = path.join(path.dirname(file), `.tmp-${process.pid}-${randomBytes(4).toString('hex')}-${path.basename(file)}`);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, {force: true});
    log('error', 'build:reuse', 'what the project remembers of the Channelverse could not be written', {dir, ids}, e);
    throw e;
  }
};

/**
 * Copies the files of every reused entry of the treatment into the project, from the pinned
 * Channelverse at the version the treatment names. All come from that one tree, so two entries
 * never bring different bytes for one path. Throws when an entry cannot be copied as the
 * treatment names it: building on anything else would not be what the creator approved.
 */
export const copyReused = (dir: string, t: Treatment, verse: VerseTree | null): ReuseCopy => {
  const out = noReuse();
  const wanted = [
    ...t.cast.filter((c) => c.from).map((c) => ({id: c.id, from: c.from!, place: false})),
    ...t.world.places.filter((p) => p.from).map((p) => ({id: p.id, from: p.from!, place: true})),
  ];
  if (!wanted.length) return out;
  const ids = wanted.map((w) => w.id);
  if (!verse) {
    log('error', 'build:reuse', 'the treatment reuses entries but the build has no pinned Channelverse', {dir, ids});
    throw new Error(`the treatment reuses ${ids.map((id) => `"${id}"`).join(', ')} from the Channelverse, but this build has no copy of it; retry the build from the director`);
  }
  const files = new Map<string, Buffer>();
  for (const w of wanted) {
    const entry = verse.byId.get(w.from.id);
    const fail = (why: string): never => {
      log('error', 'build:reuse', 'a reused entry cannot be copied', {dir, id: w.id, version: w.from.version.slice(0, 12), why});
      throw new Error(`"${w.id}" cannot be taken from the Channelverse: ${why}`);
    };
    if (!entry) fail('the copy this build pinned does not have it');
    const c: Closure = entryClosure(verse.tree, entry!);
    if (!c.files.length) fail('its files are missing');
    if (c.outside.length) fail(`it is not self-contained (${c.outside.join('; ')})`);
    if (c.version !== w.from.version) fail(`its files are not the version the treatment names (${w.from.version.slice(0, 12)})`);
    for (const [rel, data] of c.bytes) files.set(rel, data);
    if (entry!.form === 'member') out.members.set(w.id, new Set(entry!.variants.filter((v): v is Dimension => v === '2d' || v === '3d')));
    else if (w.place) out.places.add(w.id);
    else out.assets.add(w.id);
  }
  for (const [rel, data] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const file = path.join(dir, rel);
    let prev: Buffer | null = null;
    try {
      prev = fs.readFileSync(file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        log('error', 'build:reuse', 'a file of a reused entry cannot be read in the project', {dir, file: rel}, e);
        throw e;
      }
    }
    if (!prev || !prev.equals(data)) {
      fs.mkdirSync(path.dirname(file), {recursive: true});
      fs.writeFileSync(file, data);
      if (prev) out.restored.push(rel);
    }
    out.files.push(rel);
  }
  rememberCopies(dir, ids, files);
  log('info', 'build:reuse', 'reused entries copied from the Channelverse', {dir, members: [...out.members.keys()], places: [...out.places], assets: [...out.assets], files: out.files.length, restored: out.restored});
  if (out.restored.length) log('warn', 'build:reuse', 'files of reused entries had been changed in the project; put back as the Channelverse has them', {dir, files: out.restored});
  return out;
};

// ---------------------------------------------------------------- identity

export type IdentityProblem = {id: string; file: string; message: string};

/**
 * Every reused entry of the treatment, in the variants it came with, is still the version the
 * treatment names. A video may add a variant a member came without: that is a file of its own
 * beside the copy, not a change to it, so only the variants of the pinned entry are compared. The
 * file named is the first one that is missing or differs from the pinned copy.
 */
export const verseIdentity = (dir: string, entries: {id: string; from?: VerseOrigin}[], verse: Pick<VerseTree, 'byId' | 'tree'>): IdentityProblem[] => {
  const tree = diskTree(dir);
  const out: IdentityProblem[] = [];
  for (const e of entries) {
    if (!e.from) continue;
    const pinned = verse.byId.get(e.from.id);
    if (!pinned) continue;
    const a = adapterOf(pinned.stack);
    const own = a.filesOf({id: pinned.id, form: pinned.form, variants: pinned.variants});
    const c = closureOf(tree, own.filter((f) => tree.read(f) !== null), a.allowed);
    if (c.files.length && c.version === e.from.version) continue;
    const copied = entryClosure(verse.tree, pinned);
    const changed = copied.files.find((f) => {
      const here = tree.read(f.path);
      return here === null || sha256(here) !== f.sha256;
    });
    const file = changed?.path ?? own[0];
    out.push({id: e.id, file, message: `verse-identity: "${e.id}" is taken from the Channelverse as it is, and ${file} is no longer what this build copied. Put it back (the build copies it again when it is resumed) and add what this video needs in a file of its own.`});
  }
  return out;
};
