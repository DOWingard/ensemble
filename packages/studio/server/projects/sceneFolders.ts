// Scene folders on the server: reads a request's list of folder operations and applies it to the
// project. The model and its rules are shared with the page (shared/folders.ts); this module adds
// what only the server knows: which scenes exist, which are never filed, and new folder ids. A
// list applies as a whole or not at all, and the write goes through updateProject like every
// other change of project.json, so it is allowed whatever the build is doing.
import {randomBytes} from 'node:crypto';
import {FOLDER_ID_RE, FOLDER_OPS_MAX, FOLDER_REF_RE, FolderOpError, applyFolderOps, type FolderErrorCode, type FolderOp} from '../../shared/folders';
import {isKernelScene} from '../../shared/kernel';
import {SCENE_ID_RE, type SceneId} from '../../shared/types';
import {log} from '../log';
import {StudioError, badRequest} from './errors';
import {updateProject} from './store';

/** Longest raw name read from a request; the name limit itself is checked after cleaning. */
const RAW_NAME_MAX = 1000;
const SCENES_PER_OP_MAX = 500;

const STATUS: Record<FolderErrorCode, number> = {
  'folder-name': 400,
  'folder-not-found': 404,
  'scene-not-found': 404,
  'folder-exists': 409,
  'folder-cycle': 409,
  'folder-depth': 409,
  'folder-limit': 409,
  'scene-not-fileable': 409,
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The operations of a request body `{ops: [...]}`; throws a 400 that names the first malformed one. */
export function parseFolderOps(body: unknown): FolderOp[] {
  const raw = isObj(body) ? body.ops : undefined;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > FOLDER_OPS_MAX) throw badRequest(`ops must be a list of 1 to ${FOLDER_OPS_MAX} folder operations`);
  return raw.map((o, i): FolderOp => {
    const bad = (what: string): never => {
      throw badRequest(`op ${i}: ${what}`);
    };
    if (!isObj(o)) return bad('must be an object');
    /** A folder named by its id, or by the ref an earlier create of the request gave. */
    const folder = (v: unknown, field: string): string => (typeof v === 'string' && (FOLDER_ID_RE.test(v) || FOLDER_REF_RE.test(v)) ? v : bad(`${field} must be a folder id`));
    const folderOrTop = (v: unknown, field: string): string | null => (v === null ? null : folder(v, `${field} (or null for the top level)`));
    const name = (v: unknown): string => (typeof v === 'string' && v.length <= RAW_NAME_MAX ? v : bad('name must be a string'));
    switch (o.op) {
      case 'create': {
        if (o.ref !== undefined && (typeof o.ref !== 'string' || !FOLDER_REF_RE.test(o.ref))) return bad('ref must be "$" and up to 8 lower-case letters or digits');
        return {op: 'create', name: name(o.name), parent: folderOrTop(o.parent, 'parent'), ...(o.ref !== undefined ? {ref: o.ref} : {})};
      }
      case 'rename':
        return {op: 'rename', id: folder(o.id, 'id'), name: name(o.name)};
      case 'move-folder':
        return {op: 'move-folder', id: folder(o.id, 'id'), parent: folderOrTop(o.parent, 'parent')};
      case 'delete':
        return {op: 'delete', id: folder(o.id, 'id')};
      case 'move-scenes': {
        const ids = o.sceneIds;
        if (!Array.isArray(ids) || ids.length < 1 || ids.length > SCENES_PER_OP_MAX || !ids.every((x) => typeof x === 'string' && SCENE_ID_RE.test(x))) {
          return bad(`sceneIds must be a list of 1 to ${SCENES_PER_OP_MAX} scene ids`);
        }
        return {op: 'move-scenes', sceneIds: ids as SceneId[], folder: folderOrTop(o.folder, 'folder')};
      }
      default:
        return bad('op must be create, rename, move-folder, delete or move-scenes');
    }
  });
}

const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
/** 'f' and 8 random characters; applyFolderOps asks again when the id is taken. */
const newFolderId = (): string => {
  let id = 'f';
  // 252 is the largest multiple of 36 a byte can hold: larger bytes are skipped so every character is equally likely.
  while (id.length < 9) for (const b of randomBytes(12)) if (b < 252 && id.length < 9) id += ID_CHARS[b % 36];
  return id;
};

/** Applies `ops` to the project's scene folders; `created` holds the ids of the folders the create
 * operations made, in their order. A refused list leaves project.json as it is and throws the
 * refusal with its HTTP status and `code`. */
export async function patchSceneFolders(id: string, ops: FolderOp[], trace: string): Promise<{created: string[]}> {
  const t0 = performance.now();
  log('debug', 'folders', 'folder ops received', {id, ops: ops.length, kinds: [...new Set(ops.map((o) => o.op))], trace});
  let created: string[] = [];
  try {
    const project = await updateProject(id, (p) => {
      const out = applyFolderOps(p.sceneFolders, ops, {sceneIds: new Set(p.scenes.map((s) => s.id)), fileable: (s) => !isKernelScene(s), newId: newFolderId});
      created = out.created;
      if (out.next) p.sceneFolders = out.next;
      else delete p.sceneFolders;
    });
    const folders = project.sceneFolders;
    log('info', 'folders', 'scene folders changed', {id, ops: ops.length, created, folders: folders?.folders.length ?? 0, filed: folders ? Object.keys(folders.of).length : 0, ms: Math.round(performance.now() - t0), trace});
    return {created};
  } catch (e) {
    if (!(e instanceof FolderOpError)) {
      log('error', 'folders', 'scene folders could not be changed; the project is as it was', {id, ops: ops.length, trace}, e);
      throw e;
    }
    log('warn', 'folders', 'folder op rejected', {id, index: e.index, op: ops[e.index]?.op, code: e.code, trace});
    throw Object.assign(new StudioError(STATUS[e.code], e.message), {code: e.code});
  }
}
