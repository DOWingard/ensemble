// Looking the Channelverse up: by words, and one entry in full. A build looks at the Channelverse
// as it was when the build started (the copy it pinned), so what its agents find is what the
// build copies; everyone else looks at it as it is now.
import {VERSE_CATEGORIES, VERSE_ID, isStackId, type PlaceExtent2D, type PlaceRect3D, type VerseEntry, type VerseRegistry} from '../../shared/types';
import {exportsOf} from '../build/barrel';
import {diskTree, type Tree} from '../build/closure';
import {log} from '../log';
import {badRequest, notFound} from '../projects/errors';
import {loadProject, projectDir} from '../projects/store';
import {adapterFor} from './adapters';
import {pinnedVerse} from './pin';
import {ensureVerse} from './project';
import {readRegistry, type VerseTree} from './registry';

/** A Channelverse to look up. `pinned`: it is the copy a running build of a project made. `tree`:
 * its files, when they can be read. */
export type VerseSource = {pinned: boolean; registry: VerseRegistry; tree: Tree | null};

/**
 * The Channelverse a lookup is answered from. A project whose build is running answers from the
 * copy that build pinned, so its agents see what the build will copy; anything else (no project,
 * the Channelverse's own agent, a project that is not building) from the live one.
 */
export const verseSourceFor = async (projectId?: string): Promise<VerseSource> => {
  if (projectId && projectId !== VERSE_ID) {
    const project = await loadProject(projectId);
    if (project.build.state === 'running' || project.build.state === 'review') {
      const pinned = pinnedVerse(projectDir(projectId));
      if (pinned) {
        const full = pinned as Partial<VerseTree>;
        log('debug', 'verse', 'lookup answered from the copy the build pinned', {projectId, entries: pinned.byId.size});
        return {pinned: true, registry: full.registry ?? {version: 1, entries: [...pinned.byId.values()]}, tree: full.tree ?? null};
      }
    }
  }
  const dir = await ensureVerse();
  return {pinned: false, registry: readRegistry(dir), tree: diskTree(dir)};
};

export type VerseHit = VerseEntry & {matched: number; line: string};

const tokens = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
/** A query word matches a word of an entry when one begins with the other ("founder", "founders"). */
const matches = (q: string, w: string) => w === q || (q.length >= 3 && w.startsWith(q)) || (w.length >= 4 && q.startsWith(w));

const categoryOf = (id: string) => VERSE_CATEGORIES.find((c) => c.id === id);

/** A category filter as given in a request: undefined when there is none; 400 for an unknown one. */
export const parseCategory = (raw: unknown): string | undefined => {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'string' && categoryOf(raw)) return raw;
  throw badRequest(`unknown category "${String(raw).slice(0, 40)}"; one of: ${VERSE_CATEGORIES.map((c) => c.id).join(', ')}`);
};

/** A stack filter as given in a request: undefined when there is none; 400 for an unknown one. */
export const parseStack = (raw: unknown): string | undefined => {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (isStackId(raw)) return raw;
  throw badRequest(`unknown stack "${String(raw).slice(0, 40)}"`);
};

const extentText = (e: VerseEntry): string => {
  const p = e.place;
  if (!p) return '';
  if (p.dimension === '3d') {
    const r = p.extent as PlaceRect3D;
    return `3d ${r.w}×${r.d} m`;
  }
  const r = p.extent as PlaceExtent2D;
  return `2d ${r.x1 - r.x0} px wide, ground at ${r.groundY}`;
};

/** One entry on one line, as agents read it:
 * `- <id> | <category> | <stack> | <variants> | <description>`, a place with its anchors and
 * extent, a story set with its marks and cameras. */
export const entryLine = (e: VerseEntry): string => {
  const parts = [e.id, categoryOf(e.category)?.one ?? e.category, e.stack, e.variants.join(','), e.description || '(no description)'];
  if (e.place) parts.push(`anchors: ${e.place.anchors.map((a) => a.name).join(', ') || 'none'}`, extentText(e));
  if (e.marks || e.cams) parts.push(`marks: ${(e.marks ?? []).join(', ') || 'none'}`, `cams: ${(e.cams ?? []).join(', ') || 'none'}`);
  const flags = [e.status === 'retired' ? 'retired' : '', e.missing ? 'files missing' : ''].filter(Boolean);
  return `- ${parts.join(' | ')}${flags.length ? ` | ${flags.join(', ')}` : ''}`;
};

/**
 * The entries the words of `text` are found in: their id, description, category and kind. Most
 * matched words first, then by id. No words: every entry. Retired entries and entries whose files
 * are gone are returned too, and say so.
 */
export const searchVerse = (r: VerseRegistry, text: string, filter: {category?: string; stack?: string} = {}): VerseHit[] => {
  const words = [...new Set(tokens(text))];
  const rows: VerseHit[] = [];
  for (const e of r.entries) {
    if ((filter.category && e.category !== filter.category) || (filter.stack && e.stack !== filter.stack)) continue;
    const hay = tokens(`${e.id} ${e.id.replace(/([a-z0-9])([A-Z])/g, '$1 $2')} ${e.description} ${categoryOf(e.category)?.label ?? ''} ${categoryOf(e.category)?.one ?? ''} ${e.kind ?? ''}`);
    const matched = words.filter((q) => hay.some((w) => matches(q, w))).length;
    if (words.length && !matched) continue;
    rows.push({...e, matched, line: entryLine(e)});
  }
  return rows.sort((a, b) => b.matched - a.matched || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
};

export type VerseShown = {entry: VerseEntry; files: {path: string; exports: string[]; doc: string}[]};

/** One entry in full: what the registry says, and for each of its own files the names it exports
 * with the comment above the first of them. 404 when the Channelverse has none of that id. */
export const showVerse = (src: VerseSource, id: string): VerseShown => {
  const entry = src.registry.entries.find((e) => e.id === id);
  if (!entry) throw notFound(`no Channelverse entry "${String(id).slice(0, 80)}"`);
  const a = adapterFor(entry.stack);
  const files: VerseShown['files'] = [];
  for (const rel of a ? a.filesOf(entry) : []) {
    const data = src.tree?.read(rel) ?? null;
    if (data === null) {
      files.push({path: rel, exports: [], doc: ''});
      continue;
    }
    try {
      const found = exportsOf(rel, data.toString('utf8')).entries.filter((e) => !e.type);
      files.push({path: rel, exports: found.map((e) => e.name), doc: found.find((e) => e.doc)?.doc ?? ''});
    } catch (e) {
      log('warn', 'verse', 'an entry file could not be read for its exports', {id, file: rel}, e);
      files.push({path: rel, exports: [], doc: ''});
    }
  }
  return {entry, files};
};
