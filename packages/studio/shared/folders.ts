// Scene folders: how the creator sorts a project's scenes in the sidebar. Folders exist only in
// project.json (scene files stay flat in scenes/), are saved with the project and are changed by a
// list of operations that applies as a whole or not at all. This module is the whole model: the
// server applies the operations here, and the page uses the same functions to say beforehand what
// would be refused.
//
// The stored form is canonical, because "has this project unsaved changes" compares it as text:
// no folders means the field is absent; folders are kept in creation order; the scene → folder
// map is written with its keys sorted; names are cleaned (cleanFolderName). A map entry whose
// scene no longer exists is ignored by readers and dropped by Save, so undoing the deletion of a
// scene brings it back into its folder.

import type {SceneId} from './types';

export const FOLDER_ID_RE = /^f[a-z0-9]{8}$/;
/** A name a request gives a folder it creates, so later operations of the same request can use
 * the folder before its id is known. */
export const FOLDER_REF_RE = /^\$[a-z0-9]{1,8}$/;
export const FOLDER_NAME_MAX = 60;
/** A top-level folder has depth 1. */
export const FOLDER_DEPTH_MAX = 6;
export const FOLDER_COUNT_MAX = 200;
export const FOLDER_OPS_MAX = 50;

export type SceneFolder = {id: string; name: string; parent: string | null};
/** `of[sceneId]` is the id of the folder the scene is filed in; a scene without an entry is at
 * the top level. */
export type SceneFolders = {folders: SceneFolder[]; of: Record<SceneId, string>};

/** Wherever an operation names a folder, the name may be the `ref` an earlier `create` of the
 * same request gave. */
export type FolderOp =
  | {op: 'create'; name: string; parent: string | null; ref?: string}
  | {op: 'rename'; id: string; name: string}
  | {op: 'move-folder'; id: string; parent: string | null}
  | {op: 'delete'; id: string}
  | {op: 'move-scenes'; sceneIds: SceneId[]; folder: string | null};

export type FolderErrorCode = 'folder-name' | 'folder-not-found' | 'scene-not-found' | 'folder-exists' | 'folder-cycle' | 'folder-depth' | 'folder-limit' | 'scene-not-fileable';

/** Why a list of operations was refused. `index`: position of the failing operation in the list,
 * from 0; the message starts with it. */
export class FolderOpError extends Error {
  constructor(
    readonly code: FolderErrorCode,
    readonly index: number,
    detail: string,
  ) {
    super(`op ${index}: ${detail}`);
    this.name = 'FolderOpError';
  }
}

/** A folder name as it is stored: composed characters, no space at either end, one space wherever
 * there was a run of whitespace. */
export function cleanFolderName(raw: string): string {
  return raw.normalize('NFC').replace(/\s+/g, ' ').trim();
}

/** What is wrong with a folder name (judged after cleaning), or null. */
export function folderNameProblem(name: string): 'empty' | 'long' | 'chars' | null {
  const clean = cleanFolderName(name);
  if (!clean) return 'empty';
  if ([...clean].length > FOLDER_NAME_MAX) return 'long';
  if (/[/\\\u0000-\u001f\u007f]/.test(clean)) return 'chars';
  return null;
}

const NAME_PROBLEM_TEXT = {
  empty: 'a folder needs a name',
  long: `a folder name can have at most ${FOLDER_NAME_MAX} characters`,
  chars: 'a folder name cannot contain /, \\ or control characters',
} as const;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** True when `v` has the shape of stored scene folders. Only the shape is tested: a name that is
 * too long or a parent that does not exist never makes a project unreadable; readers put up with
 * both, and the next operation writes the canonical form. */
export function isSceneFolders(v: unknown): v is SceneFolders {
  if (!isRecord(v) || !Array.isArray(v.folders) || !isRecord(v.of)) return false;
  if (!v.folders.every((f) => isRecord(f) && typeof f.id === 'string' && typeof f.name === 'string' && (f.parent === null || typeof f.parent === 'string'))) return false;
  return Object.values(v.of).every((x) => typeof x === 'string');
}

/** Sibling names are compared without regard to case. */
const nameKey = (name: string) => name.normalize('NFC').toLowerCase();

/** The folders from `id` up to the top, nearest first. A parent that is missing ends the walk, and
 * so does a ring (stored data is not trusted to be a tree). */
const chainOf = (folders: SceneFolder[], id: string | null): SceneFolder[] => {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const out: SceneFolder[] = [];
  const seen = new Set<string>();
  for (let f = id === null ? undefined : byId.get(id); f && !seen.has(f.id); f = f.parent === null ? undefined : byId.get(f.parent)) {
    seen.add(f.id);
    out.push(f);
  }
  return out;
};

/** How deep a folder sits: 1 at the top level, 0 for `null` (the top level itself) and for an id
 * that names no folder. */
export function folderDepth(folders: SceneFolder[], id: string | null): number {
  return chainOf(folders, id).length;
}

/** The names from the top-level folder down to `id`; empty for an id that names no folder. */
export function folderPath(folders: SceneFolder[], id: string): string[] {
  return chainOf(folders, id)
    .reverse()
    .map((f) => f.name);
}

/** Levels in the subtree of `id`, itself included: 1 for a folder without child folders. */
const subtreeHeight = (folders: SceneFolder[], id: string, seen = new Set<string>()): number => {
  if (seen.has(id)) return 0;
  seen.add(id);
  let below = 0;
  for (const f of folders) if (f.parent === id) below = Math.max(below, subtreeHeight(folders, f.id, seen));
  return 1 + below;
};

/** `base` when no folder under `parent` has that name, else `base (2)`, `base (3)` … with the
 * smallest free number. The base is cut where needed so the result keeps to the name limit. */
export function freeFolderName(folders: SceneFolder[], parent: string | null, base: string): string {
  const taken = new Set(folders.filter((f) => f.parent === parent).map((f) => nameKey(f.name)));
  if (!taken.has(nameKey(base))) return base;
  for (let n = 2; ; n++) {
    const suffix = ` (${n})`;
    const name = [...base].slice(0, FOLDER_NAME_MAX - suffix.length).join('').trimEnd() + suffix;
    if (!taken.has(nameKey(name))) return name;
  }
}

/** The canonical form: undefined without folders, entries of unknown folders dropped, keys sorted. */
const canonical = (folders: SceneFolder[], of: Record<SceneId, string>): SceneFolders | undefined => {
  if (!folders.length) return undefined;
  const ids = new Set(folders.map((f) => f.id));
  const sorted: Record<SceneId, string> = {};
  for (const sceneId of Object.keys(of).sort()) if (ids.has(of[sceneId])) sorted[sceneId] = of[sceneId];
  return {folders, of: sorted};
};

/** `v` without the entries of scenes that no longer exist, in canonical form. */
export function pruneSceneFolders(v: SceneFolders | undefined, sceneIds: ReadonlySet<SceneId>): SceneFolders | undefined {
  if (!v) return undefined;
  const of: Record<SceneId, string> = {};
  for (const [sceneId, folder] of Object.entries(v.of)) if (sceneIds.has(sceneId)) of[sceneId] = folder;
  return canonical(
    v.folders.map((f) => ({id: f.id, name: f.name, parent: f.parent})),
    of,
  );
}

const NEW_ID_TRIES = 100;

/**
 * Applies `ops` in order to a copy of `current` and returns the result in canonical form, with
 * the ids of the folders the `create` operations made (in their order). The first operation that
 * cannot be applied throws a FolderOpError and nothing is returned, so a request either applies
 * as a whole or changes nothing. `current` itself is never modified.
 *
 * `ctx.sceneIds`: the scenes that exist. `ctx.fileable`: false for scenes that are never filed.
 * `ctx.newId`: a new folder id; it is asked again when the id is taken.
 */
export function applyFolderOps(
  current: SceneFolders | undefined,
  ops: FolderOp[],
  ctx: {sceneIds: ReadonlySet<SceneId>; fileable(id: SceneId): boolean; newId(): string},
): {next: SceneFolders | undefined; created: string[]} {
  const folders: SceneFolder[] = (current?.folders ?? []).map((f) => ({id: f.id, name: f.name, parent: f.parent}));
  const of: Record<SceneId, string> = {...(current?.of ?? {})};
  const refs = new Map<string, string>();
  const created: string[] = [];

  ops.forEach((op, index) => {
    const refuse = (code: FolderErrorCode, detail: string): never => {
      throw new FolderOpError(code, index, detail);
    };
    const folderOf = (name: string): SceneFolder => folders.find((f) => f.id === (refs.get(name) ?? name)) ?? refuse('folder-not-found', `folder "${name}" does not exist`);
    /** The id of the folder `name` stands for; null stays null (the top level). */
    const parentOf = (name: string | null): string | null => (name === null ? null : folderOf(name).id);
    const cleanName = (raw: string): string => {
      const problem = folderNameProblem(raw);
      return problem ? refuse('folder-name', NAME_PROBLEM_TEXT[problem]) : cleanFolderName(raw);
    };
    const clash = (parent: string | null, name: string, self?: string) => {
      if (folders.some((f) => f.parent === parent && f.id !== self && nameKey(f.name) === nameKey(name))) refuse('folder-exists', `a folder named "${name}" already exists here`);
    };
    const tooDeep = () => refuse('folder-depth', `folders can be nested at most ${FOLDER_DEPTH_MAX} deep`);

    switch (op.op) {
      case 'create': {
        const name = cleanName(op.name);
        const parent = parentOf(op.parent);
        if (folders.length >= FOLDER_COUNT_MAX) refuse('folder-limit', `a project can have at most ${FOLDER_COUNT_MAX} folders`);
        if (folderDepth(folders, parent) + 1 > FOLDER_DEPTH_MAX) tooDeep();
        clash(parent, name);
        let id = ctx.newId();
        for (let tries = 1; folders.some((f) => f.id === id); tries++) {
          if (tries >= NEW_ID_TRIES) throw new Error('no free folder id could be drawn');
          id = ctx.newId();
        }
        folders.push({id, name, parent});
        created.push(id);
        if (op.ref !== undefined) refs.set(op.ref, id);
        return;
      }
      case 'rename': {
        const folder = folderOf(op.id);
        const name = cleanName(op.name);
        // Renaming a folder to its own name in another case clashes with nothing.
        clash(folder.parent, name, folder.id);
        folder.name = name;
        return;
      }
      case 'move-folder': {
        const folder = folderOf(op.id);
        const parent = parentOf(op.parent);
        if (parent === folder.parent) return;
        if (chainOf(folders, parent).some((f) => f.id === folder.id)) refuse('folder-cycle', 'a folder cannot be moved into itself or into a folder inside it');
        if (folderDepth(folders, parent) + subtreeHeight(folders, folder.id) > FOLDER_DEPTH_MAX) tooDeep();
        clash(parent, folder.name, folder.id);
        folder.parent = parent;
        return;
      }
      case 'delete': {
        const folder = folderOf(op.id);
        folders.splice(folders.indexOf(folder), 1);
        // What was inside moves up one level; a folder whose name is taken there gets a number.
        for (const child of folders.filter((f) => f.parent === folder.id)) {
          child.name = freeFolderName(folders, folder.parent, child.name);
          child.parent = folder.parent;
        }
        for (const sceneId of Object.keys(of)) {
          if (of[sceneId] !== folder.id) continue;
          if (folder.parent === null) delete of[sceneId];
          else of[sceneId] = folder.parent;
        }
        return;
      }
      case 'move-scenes': {
        for (const sceneId of op.sceneIds) if (!ctx.sceneIds.has(sceneId)) refuse('scene-not-found', `scene "${sceneId}" is not in the project`);
        for (const sceneId of op.sceneIds) if (!ctx.fileable(sceneId)) refuse('scene-not-fileable', `scene "${sceneId}" cannot be put in a folder`);
        const target = parentOf(op.folder);
        for (const sceneId of op.sceneIds) {
          if (target === null) delete of[sceneId];
          else of[sceneId] = target;
        }
        return;
      }
    }
  });

  return {next: canonical(folders, of), created};
}
