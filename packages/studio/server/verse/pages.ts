// The pages of the Channelverse: one generated scene per entry and variant that shows the entry
// alone, with its default props. The studio renders one still of each, which is what its card
// shows, and the tab plays the page live. Pages are generated from the registry; nobody edits them.
import fs from 'node:fs';
import path from 'node:path';
import {VERSE_ID, VERSE_PAGE_FRAME, type SceneId, type VerseEntry, type VersePage, type VerseRegistry} from '../../shared/types';
import {log} from '../log';
import {fileUrl} from '../projects/store';
import {diskTree} from '../build/closure';
import {PAGE_MARKER, adapterFor, entryClosure, type Canvas} from './adapters';
import {readRegistry} from './registry';

/** Names a generated page can have: m-<id>, m-<id>-3d, p-<id>. */
const PAGE_FILE_RE = /^[mp]-[a-zA-Z0-9-]+\.tsx$/;

/** The pages an entry has: one per variant, in the entry's order. None for an entry whose files
 * are gone or whose stack is not kept any more. */
export const pagesOf = (e: VerseEntry): {sceneId: SceneId; variant: string}[] => {
  const a = adapterFor(e.stack);
  if (!a || e.missing) return [];
  const seen = new Set<SceneId>();
  const out: {sceneId: SceneId; variant: string}[] = [];
  for (const variant of e.variants) {
    const sceneId = a.pageId(e, variant);
    if (seen.has(sceneId)) continue;
    seen.add(sceneId);
    out.push({sceneId, variant});
  }
  return out;
};

/**
 * Writes the page of every entry and variant whose files are there, and removes generated pages
 * no entry owns. Returns the scene ids written and removed.
 */
export const writePages = (dir: string, r: VerseRegistry, canvas: Canvas): {written: SceneId[]; removed: SceneId[]} => {
  const wanted = new Map<SceneId, string>();
  for (const e of r.entries) {
    const a = adapterFor(e.stack);
    if (!a) continue;
    for (const {sceneId, variant} of pagesOf(e)) {
      const rel = a.fileOf(e.id, e.form, variant);
      let source: string;
      try {
        source = fs.readFileSync(path.join(dir, rel), 'utf8');
      } catch (err) {
        log('warn', 'verse', 'a file of the Channelverse could not be read for its page', {dir, file: rel}, err);
        continue;
      }
      const tsx = a.pageTsx(e, variant, source, canvas);
      if (tsx === null) log('warn', 'verse', 'an entry file exports nothing a page can show; it gets no page', {dir, entry: e.id, variant, file: rel});
      else wanted.set(sceneId, tsx);
    }
  }
  const scenes = path.join(dir, 'scenes');
  fs.mkdirSync(scenes, {recursive: true});
  const written: SceneId[] = [];
  const removed: SceneId[] = [];
  for (const [id, src] of wanted) {
    const file = path.join(scenes, `${id}.tsx`);
    let prev: string | null = null;
    try {
      prev = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'verse', 'a page could not be read; writing it again', {file}, e);
    }
    if (prev === src) continue;
    fs.writeFileSync(file, src);
    written.push(id);
  }
  for (const name of fs.readdirSync(scenes)) {
    if (!PAGE_FILE_RE.test(name) || wanted.has(name.slice(0, -4))) continue;
    const file = path.join(scenes, name);
    try {
      if (fs.readFileSync(file, 'utf8').split('\n', 2)[1] !== PAGE_MARKER) continue;
      fs.rmSync(file, {force: true});
      removed.push(name.slice(0, -4));
    } catch (e) {
      log('warn', 'verse', 'a stale page could not be removed', {file}, e);
    }
  }
  if (written.length || removed.length) log('info', 'verse', 'pages written', {dir, written, removed});
  return {written, removed};
};

/** The newest still of a page on disk, as a URL; null before its first render. */
export const stillOf = (dir: string, sceneId: SceneId): string | null => {
  const folder = path.join(dir, '.studio', 'stills');
  let best: {name: string; mtimeMs: number} | null = null;
  try {
    for (const name of fs.readdirSync(folder)) {
      if (!name.startsWith(`${sceneId}-f${VERSE_PAGE_FRAME}-`) || !name.endsWith('.png')) continue;
      const mtimeMs = fs.statSync(path.join(folder, name)).mtimeMs;
      if (!best || mtimeMs > best.mtimeMs) best = {name, mtimeMs};
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'verse', 'the stills folder cannot be read; cards show no still', {folder}, e);
  }
  return best ? fileUrl(VERSE_ID, `.studio/stills/${best.name}`) : null;
};

/** An entry's pages as the tab shows them. */
export const versePages = (dir: string, e: VerseEntry): VersePage[] => pagesOf(e).map((p) => ({...p, stillUrl: stillOf(dir, p.sceneId)}));

/** The files each generated page draws: its entry's own files and what they import, by scene id.
 * Throws when the registry is unusable. */
export const pageFiles = (dir: string): Map<SceneId, string[]> => {
  const tree = diskTree(dir);
  const out = new Map<SceneId, string[]>();
  for (const e of readRegistry(dir).entries) {
    const pages = pagesOf(e);
    if (!pages.length) continue;
    const files = entryClosure(tree, e).files.map((f) => f.path);
    for (const p of pages) out.set(p.sceneId, files);
  }
  return out;
};
