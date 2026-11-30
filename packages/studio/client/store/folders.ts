// The scene folders of the sidebar. Folders live in project.json and change through one route that
// takes a batch of operations; the answer carries the new project view, which is applied at once
// (the broadcast that follows changes nothing). Nothing is changed before the server agrees, so the
// list never shows a folder the server refused.
import {cleanFolderName, folderNameProblem, type FolderErrorCode, type FolderOp, type SceneFolder} from '../../shared/folders';
import type {ProjectView, SceneId} from '../../shared/types';
import {ApiError, request} from '../api';
import {clog} from '../log';
import {dispatchServerEvent} from './events';
import type {Slice} from './types';

export type FoldersSlice = {
  /** The folder whose name field is open in the scene list. */
  folderRenaming: string | null;
  setFolderRenaming(id: string | null): void;
  /** Sends a batch of folder operations: the ids of the folders it created, or null after a
   * failure that was shown as a toast. */
  folderOps(ops: FolderOp[]): Promise<string[] | null>;
  /** A new folder with a free name, filing `withScenes` in it, then its name field opens. */
  createSceneFolder(parent: string | null, opts?: {withScenes?: SceneId[]}): Promise<void>;
  /** Resolves to a text for under the name field when the name is refused, else null. */
  renameSceneFolder(id: string, name: string): Promise<string | null>;
  moveSceneFolder(id: string, parent: string | null): Promise<void>;
  moveScenesToFolder(sceneIds: SceneId[], folder: string | null): Promise<void>;
  /** Deletes a folder; one that holds scenes or folders asks first. Its contents move up. */
  deleteSceneFolder(id: string): Promise<void>;
};

const NEW_FOLDER = 'New folder';

const NAME_TEXT = {
  empty: 'Give the folder a name.',
  long: 'A name can have 60 characters at most.',
  chars: 'A name cannot contain / or \\.',
} as const;

const existsText = (name: string) => `A folder named “${name}” already exists here.`;

const CODE_TEXT: Record<Exclude<FolderErrorCode, 'folder-name' | 'folder-exists'>, string> = {
  'folder-cycle': 'A folder cannot be moved into itself.',
  'folder-depth': 'Folders can be nested 6 deep at most.',
  'folder-limit': 'A project can have 200 folders at most.',
  'folder-not-found': 'That folder no longer exists.',
  'scene-not-found': 'That scene no longer exists.',
  'scene-not-fileable': 'Kernel pages cannot be filed in folders.',
};

const CODES = new Set<string>(['folder-name', 'folder-not-found', 'scene-not-found', 'folder-exists', 'folder-cycle', 'folder-depth', 'folder-limit', 'scene-not-fileable']);

type Outcome = {ok: true; created: string[]} | {ok: false; code: FolderErrorCode | null; message: string};

/** Compares names the way the server does for clashes: cleaned, ignoring case. */
const nameKey = (name: string) => cleanFolderName(name).toLowerCase();

/** "New folder", else "New folder 2", "New folder 3" … the smallest number free among the siblings. */
export const newFolderName = (folders: SceneFolder[], parent: string | null): string => {
  const taken = new Set(folders.filter((f) => f.parent === parent).map((f) => nameKey(f.name)));
  if (!taken.has(nameKey(NEW_FOLDER))) return NEW_FOLDER;
  for (let n = 2; ; n++) if (!taken.has(nameKey(`${NEW_FOLDER} ${n}`))) return `${NEW_FOLDER} ${n}`;
};

/** What the delete confirmation says moves where: null when the folder holds nothing. */
export const deleteFolderText = (folders: SceneFolder[], of: Record<SceneId, string>, sceneIds: ReadonlySet<SceneId>, id: string): string | null => {
  const folder = folders.find((f) => f.id === id);
  if (!folder) return null;
  const scenes = Object.entries(of).filter(([sceneId, f]) => f === id && sceneIds.has(sceneId)).length;
  const subfolders = folders.filter((f) => f.parent === id).length;
  if (!scenes && !subfolders) return null;
  const parts = [scenes ? `${scenes} scene${scenes === 1 ? '' : 's'}` : '', subfolders ? `${subfolders} folder${subfolders === 1 ? '' : 's'}` : ''].filter(Boolean);
  const parentName = folder.parent ? folders.find((f) => f.id === folder.parent)?.name : undefined;
  const where = parentName ? `“${parentName}”` : 'the top of the list';
  const verb = scenes + subfolders === 1 ? 'moves' : 'move';
  return `Its ${parts.join(' and ')} ${verb} to ${where}. No scene is deleted.`;
};

export const createFoldersSlice: Slice<FoldersSlice> = (set, get, api) => {
  // The name field belongs to the project it was opened in.
  api.subscribe((s, prev) => {
    if (s.folderRenaming !== null && s.view?.project.id !== prev.view?.project.id) set({folderRenaming: null});
  });

  const foldersOf = () => get().view?.project.sceneFolders?.folders ?? [];

  const post = async (ops: FolderOp[]): Promise<Outcome> => {
    const id = get().view?.project.id;
    if (!id) {
      clog('warn', 'folders', 'folder change without an open project', {ops: ops.map((o) => o.op)});
      return {ok: false, code: null, message: 'No project is open.'};
    }
    const t0 = performance.now();
    try {
      const res = await request<{view: ProjectView; created: string[]}>('POST', `/api/projects/${encodeURIComponent(id)}/scene-folders`, {body: {ops}, quiet: [400, 404, 409]});
      if (get().view?.project.id === id) dispatchServerEvent({type: 'project', view: res.view}, {socket: 'project'});
      else clog('info', 'folders', 'folder change answered after the project was closed', {projectId: id});
      clog('info', 'folders', 'folders changed', {projectId: id, ops: ops.map((o) => o.op), created: res.created.length, ms: Math.round(performance.now() - t0)});
      return {ok: true, created: res.created};
    } catch (err) {
      const raw = err instanceof ApiError ? err.detail?.code : undefined;
      const code = typeof raw === 'string' && CODES.has(raw) ? (raw as FolderErrorCode) : null;
      const message = err instanceof Error ? err.message : String(err);
      if (code) clog('warn', 'folders', 'folder change refused', {projectId: id, ops: ops.map((o) => o.op), code, serverError: message});
      else clog('error', 'folders', 'folder change failed', {projectId: id, ops: ops.map((o) => o.op), status: err instanceof ApiError ? err.status : null}, err);
      return {ok: false, code, message};
    }
  };

  /** Shows a refusal or a failure as a toast. `name` is what a "folder exists" refusal is about. */
  const report = (out: Extract<Outcome, {ok: false}>, name?: string) => {
    const s = get();
    if (out.code === 'folder-exists') s.pushToast('warn', existsText(name ?? NEW_FOLDER));
    else if (out.code === 'folder-name') s.pushToast('warn', out.message);
    else if (out.code) s.pushToast('warn', CODE_TEXT[out.code]);
    else s.pushToast('error', `Could not change the folders: ${out.message}`);
  };

  return {
    folderRenaming: null,
    setFolderRenaming: (folderRenaming) => set({folderRenaming}),

    folderOps: async (ops) => {
      const out = await post(ops);
      if (out.ok) return out.created;
      const named = ops.find((o): o is Extract<FolderOp, {name: string}> => 'name' in o);
      report(out, named?.name);
      return null;
    },

    createSceneFolder: async (parent, opts) => {
      const name = newFolderName(foldersOf(), parent);
      const ops: FolderOp[] = [{op: 'create', name, parent, ref: '$n'}];
      if (opts?.withScenes?.length) ops.push({op: 'move-scenes', sceneIds: opts.withScenes, folder: '$n'});
      const created = await get().folderOps(ops);
      if (created?.[0]) set({folderRenaming: created[0]});
    },

    renameSceneFolder: async (id, raw) => {
      const name = cleanFolderName(raw);
      const problem = folderNameProblem(name);
      if (problem) return NAME_TEXT[problem];
      const out = await post([{op: 'rename', id, name}]);
      if (out.ok) return null;
      if (out.code === 'folder-name') return NAME_TEXT[folderNameProblem(name) ?? 'chars'];
      if (out.code === 'folder-exists') return existsText(name);
      report(out, name);
      return null;
    },

    moveSceneFolder: async (id, parent) => {
      const folder = foldersOf().find((f) => f.id === id);
      if (folder && folder.parent === parent) return;
      const out = await post([{op: 'move-folder', id, parent}]);
      if (!out.ok) report(out, folder?.name);
    },

    moveScenesToFolder: async (sceneIds, folder) => {
      if (!sceneIds.length) return;
      await get().folderOps([{op: 'move-scenes', sceneIds, folder}]);
    },

    deleteSceneFolder: async (id) => {
      const v = get().view;
      const sf = v?.project.sceneFolders;
      const folder = sf?.folders.find((f) => f.id === id);
      if (!v || !sf || !folder) {
        clog('warn', 'folders', 'delete asked for a folder that is not there', {folder: id});
        get().pushToast('warn', CODE_TEXT['folder-not-found']);
        return;
      }
      const body = deleteFolderText(sf.folders, sf.of, new Set(v.project.scenes.map((s) => s.id)), id);
      if (body) {
        const ok = await get().askConfirm({title: `Delete folder “${folder.name}”?`, body, confirmLabel: 'Delete folder', danger: true});
        if (!ok) {
          clog('debug', 'folders', 'folder delete cancelled', {folder: id});
          return;
        }
      }
      await get().folderOps([{op: 'delete', id}]);
    },
  };
};
