// What a Channelverse entry is made of: its own files and every file they reach through imports.
// That set is what is copied when an entry moves between a project and the Channelverse, and the
// hash over it is the entry's version: two folders that hold the same version hold the same look,
// byte for byte.
//
// Which local files a closure may contain is a rule of the entry's stack, given as `allowed`. An
// import of a local file the rule does not allow is reported (`outside`) and not followed: an
// entry with any is not self-contained and cannot be moved to another folder.
//
// The files are read through a tree, so the same code answers for a project on disk, for the
// Channelverse folder and for a copy of either.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type {Dimension, Place} from '../../shared/types';
import {log} from '../log';

/** Files of one folder tree by their path relative to it (forward slashes). `list`: the names of
 * the files directly in a folder, sorted; empty when the folder does not exist. */
export type Tree = {read: (rel: string) => Buffer | null; list: (dir: string) => string[]};

const absent = (e: unknown) => ['ENOENT', 'ENOTDIR', 'EISDIR'].includes((e as NodeJS.ErrnoException)?.code ?? '');

export const diskTree = (dir: string): Tree => ({
  read: (rel) => {
    try {
      return fs.readFileSync(path.join(dir, rel));
    } catch (e) {
      if (absent(e)) return null;
      log('error', 'closure', 'a file of the tree could not be read', {dir, rel}, e);
      throw e;
    }
  },
  list: (sub) => {
    try {
      return fs
        .readdirSync(path.join(dir, sub), {withFileTypes: true})
        .filter((ent) => ent.isFile())
        .map((ent) => ent.name)
        .sort();
    } catch (e) {
      if (absent(e)) return [];
      log('error', 'closure', 'a folder of the tree could not be listed', {dir, sub}, e);
      throw e;
    }
  },
});

export type ClosureFile = {path: string; sha256: string};
/**
 * files: the closure, sorted by path. version: the hash that names it. outside: the imports of
 * local files the closure may not contain, and of local files that do not exist, as sentences; a
 * closure with any is not self-contained. bytes: the content of each file of the closure.
 */
export type Closure = {files: ClosureFile[]; version: string; outside: string[]; bytes: Map<string, Buffer>};

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

/** The version of a set of files: one hash over their paths and content hashes, in path order.
 * Only project-relative files count, so a new package or style version changes no version. */
export const versionOf = (files: ClosureFile[]): string => sha256(JSON.stringify(files.map((f) => [f.path, f.sha256])));

/** Module specifiers a source file imports or re-exports (static declarations, type-only ones
 * included: the file would not compile without them either), in file order. */
export const moduleSpecifiers = (file: string, source: string): string[] => {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: string[] = [];
  for (const st of sf.statements) {
    if ((ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) out.push(st.moduleSpecifier.text);
  }
  return out;
};

/** The tree file a relative import from `from` names (extensionless and index imports included);
 * null for a package. `found` is false for a relative import of a file the tree does not have. */
const resolveIn = (tree: Tree, from: string, spec: string): {rel: string; found: boolean} | null => {
  if (!spec.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  for (const cand of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (tree.read(cand) !== null) return {rel: cand, found: true};
  }
  return {rel: base, found: false};
};

/**
 * The closure of `roots` (files of the tree, relative to it): the roots and every local file they
 * reach through imports that `allowed(from, to)` lets in. Roots the tree does not have are left
 * out, so the closure of an entry with one variant is that variant's, and an entry whose files are
 * gone has an empty closure.
 */
export const closureOf = (tree: Tree, roots: string[], allowed: (from: string, to: string) => boolean): Closure => {
  const bytes = new Map<string, Buffer>();
  const outside = new Set<string>();
  const stack = [...roots];
  while (stack.length) {
    const rel = stack.pop()!;
    if (bytes.has(rel)) continue;
    const data = tree.read(rel);
    if (data === null) continue;
    bytes.set(rel, data);
    for (const spec of moduleSpecifiers(rel, data.toString('utf8'))) {
      const hit = resolveIn(tree, rel, spec);
      if (!hit) continue;
      if (!allowed(rel, hit.rel)) outside.add(`${rel} imports ${spec}`);
      else if (hit.found) stack.push(hit.rel);
      else outside.add(`${rel} imports ${spec}, which does not exist`);
    }
  }
  const files = [...bytes].map(([p, data]) => ({path: p, sha256: sha256(data)})).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {files, version: versionOf(files), outside: [...outside].sort(), bytes};
};

// ---------------------------------------------------------------- the math stack
//
// In shared/cast and shared/world every file belongs to exactly one entry: the one its name starts
// with. `<id>.tsx` and `<id>.3d.tsx` are the entry's variants; `<id>.<part>.ts` or `.tsx` is a
// helper of its own (a place's `<id>.anchors.ts` is one). An entry imports packages and its own
// files, and nothing else of the project: not another entry, and not what a whole video's cast
// shares. Two names in shared/cast are that shared kind and are never entries: `util` (the
// constants that fix one video's look, which each video writes for itself) and `index` (generated
// from the folder). A file that imports either cannot be moved to another video.
//
// Because no file belongs to two entries, a change to one entry never changes the version of
// another, and copying one never overwrites a file of another.

export const CAST_DIR = 'shared/cast';
export const WORLD_DIR = 'shared/world';
/** Names in shared/cast and shared/world that belong to the whole folder, never to an entry. */
export const FOLDER_WIDE_NAMES: readonly string[] = ['util', 'index'];

const EXPLAINER_FILE_RE = /^([a-z][a-z0-9-]{0,31})(?:\.[a-z0-9-]+)*\.tsx?$/;

/** The entry a file of shared/cast or shared/world belongs to (`rel`: project-relative); null for
 * a file elsewhere, in a subfolder, with a folder-wide name or with a name no entry can have. */
export const mathOwner = (rel: string): {dir: typeof CAST_DIR | typeof WORLD_DIR; id: string} | null => {
  const dir = path.posix.dirname(rel);
  if (dir !== CAST_DIR && dir !== WORLD_DIR) return null;
  const m = EXPLAINER_FILE_RE.exec(path.posix.basename(rel));
  if (!m || FOLDER_WIDE_NAMES.includes(m[1])) return null;
  return {dir, id: m[1]};
};

/** The math stack's closure rule: `from` may import `to` when both belong to the same entry. */
export const mathAllowed = (from: string, to: string): boolean => {
  const a = mathOwner(from);
  const b = mathOwner(to);
  return !!a && !!b && a.dir === b.dir && a.id === b.id;
};

/** File of a cast member's component in one dimension (relative to shared/cast/). */
export const castFile = (id: string, dim: Dimension) => (dim === '3d' ? `${id}.3d.tsx` : `${id}.tsx`);
/** File of a place's component, relative to the project. */
export const placeFile = (p: Pick<Place, 'id' | 'dimension'>) => `${WORLD_DIR}/${p.id}${p.dimension === '3d' ? '.3d' : ''}.tsx`;
/** File of a place's constants (extent, anchors, generated city), relative to the project. */
export const anchorsFile = (id: string) => `${WORLD_DIR}/${id}.anchors.ts`;

/** The files a member has of its own: one per variant. */
export const memberRoots = (id: string): string[] => (['2d', '3d'] as Dimension[]).map((dim) => `${CAST_DIR}/${castFile(id, dim)}`);
/** A place's own files: its component and its anchors. */
export const placeRoots = (p: Pick<Place, 'id' | 'dimension'>): string[] => [placeFile(p), anchorsFile(p.id)];

/** The variants of a member the tree has. */
export const memberVariants = (tree: Tree, id: string): Dimension[] => (['2d', '3d'] as Dimension[]).filter((dim) => tree.read(`${CAST_DIR}/${castFile(id, dim)}`) !== null);

export const memberClosure = (tree: Tree, id: string): Closure => closureOf(tree, memberRoots(id), mathAllowed);
export const placeClosure = (tree: Tree, p: Pick<Place, 'id' | 'dimension'>): Closure => closureOf(tree, placeRoots(p), mathAllowed);
