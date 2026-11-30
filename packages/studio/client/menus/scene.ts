// Menu items on scenes (a scene row of the sidebar, a clip of the scenes channel, the picture), on
// the folders of the scene list, and on the empty part of the list.
import {FOLDER_DEPTH_MAX, folderDepth, folderPath} from '../../shared/folders';
import type {Ref} from '../../shared/types';
import {commentItem} from '../menu/items';
import {MENU_ORDER, registerMenu, type MenuItem, type MenuSeparator, type MenuTargets} from '../menu/registry';

/** What a comment on the right-clicked scene points at: the point of the picture, the clip, or the scene. */
const commentRef = (t: MenuTargets['scene']): Ref => {
  if (t.source === 'viewer' && t.point) return t.point;
  if (t.source === 'timeline') return t.slot === undefined ? {kind: 'scene', sceneId: t.sceneId, source: 'timeline'} : {kind: 'scene', sceneId: t.sceneId, source: 'timeline', slot: t.slot};
  return {kind: 'scene', sceneId: t.sceneId, source: 'sidebar'};
};

registerMenu('scene', ({target, anchor}) => [commentItem(commentRef(target), anchor)], {id: 'scene.comment', order: MENU_ORDER.comment});

// ---------------------------------------------------------------- folders

const collator = new Intl.Collator(undefined, {numeric: true, sensitivity: 'base'});
const comparePaths = (a: string[], b: string[]) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const c = collator.compare(a[i], b[i]);
    if (c) return c;
  }
  return a.length - b.length;
};

/** "Move to folder ▸" on a scene row of the sidebar: no folder, every folder by its path, a new one. */
registerMenu(
  'scene',
  ({target, state}) => {
    const view = state.view;
    if (target.source !== 'sidebar' || target.kernel || !view) return [];
    const sf = view.project.sceneFolders;
    const folders = sf?.folders ?? [];
    const current = sf?.of[target.sceneId];
    const filedIn = current !== undefined && folders.some((f) => f.id === current) ? current : null;
    const move = (folder: string | null) => () => state.moveScenesToFolder([target.sceneId], folder);
    const byPath = folders.map((f) => ({id: f.id, path: folderPath(folders, f.id)})).sort((a, b) => comparePaths(a.path, b.path) || (a.id < b.id ? -1 : 1));
    const entries: (MenuItem | MenuSeparator)[] = [
      {id: 'folder:none', label: 'No folder', checked: filedIn === null, run: filedIn === null ? () => undefined : move(null)},
      ...byPath.map((f): MenuItem => ({id: `folder:${f.id}`, label: f.path.join(' / '), checked: f.id === filedIn, run: f.id === filedIn ? () => undefined : move(f.id)})),
      {kind: 'separator'},
      {id: 'folder:new', label: 'New folder…', run: () => state.createSceneFolder(null, {withScenes: [target.sceneId]})},
    ];
    return [{kind: 'submenu', id: 'move-to-folder', label: 'Move to folder', entries}];
  },
  {id: 'scene.folders', order: MENU_ORDER.organise},
);

registerMenu(
  'scene-folder',
  ({target, state}) => {
    const folders = state.view?.project.sceneFolders?.folders ?? [];
    if (!folders.some((f) => f.id === target.folderId)) return [];
    const deepest = folderDepth(folders, target.folderId) >= FOLDER_DEPTH_MAX;
    return [
      {
        id: 'folder:new-inside',
        label: 'New folder inside',
        disabled: deepest,
        disabledReason: deepest ? `Folders can be nested ${FOLDER_DEPTH_MAX} deep at most` : undefined,
        run: () => state.createSceneFolder(target.folderId),
      },
      {id: 'folder:rename', label: 'Rename', hint: 'F2', run: () => state.setFolderRenaming(target.folderId)},
      {kind: 'separator'},
      {id: 'folder:delete', label: 'Delete folder', hint: 'Del', danger: true, run: () => state.deleteSceneFolder(target.folderId)},
    ];
  },
  {id: 'scene.folder', order: MENU_ORDER.organise},
);

registerMenu('scene-list', ({state}) => (state.view ? [{id: 'folder:new', label: 'New folder', run: () => state.createSceneFolder(null)}] : []), {id: 'scene.list-folders', order: MENU_ORDER.organise});
