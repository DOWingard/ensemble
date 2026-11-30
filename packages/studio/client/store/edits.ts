// Edits to the open project that are neither chat nor review (placing scenes, re-rendering) and
// the MP4 export with its status.
import type {SceneId} from '../../shared/types';
import {ApiError, api} from '../api';
import {clog} from '../log';
import {chatTarget} from './chat';
import {onServerEvent} from './events';
import {errMsg, requireView as viewFor} from './helpers';
import type {Slice} from './types';

declare module './events' {
  interface HandledEvents {
    export: true;
  }
}

export type EditSlice = {
  /** Why the last export could not start: its folder is unusable. Shown by the exportFolder overlay. */
  exportFolderProblem: {folder: string; reason: string; custom: boolean} | null;

  placeScene(slot: number, sceneId: SceneId | null): Promise<void>;
  renderScenes(sceneIds?: SceneId[], force?: boolean): Promise<void>;
  exportMp4(opts?: {useDefaultFolder?: boolean}): Promise<void>;
  /** Lets the user pick a new video export folder. 'ok', 'cancelled', or the reason it was refused. */
  chooseExportFolder(): Promise<string>;
  dismissExportFolderProblem(): void;
  revealExport(projectId?: string): Promise<void>;
  /** Undoes the last change of the chat the current tab talks to. */
  undo(): Promise<void>;
};

export const createEditSlice: Slice<EditSlice> = (set, get) => {
  const requireView = (action: string) => viewFor(get(), action);

  /** Asks the server to start an export. The status chip and the result toast follow the server's
   * 'export' events, so they stay right across reloads and dropped connections. */
  const startExport = async (opts: {useDefaultFolder?: boolean} = {}): Promise<void> => {
    const v = requireView('export mp4');
    if (!v) return;
    const id = v.project.id;
    if (v.exportJob) {
      clog('info', 'store', 'export refused: another export is running', {projectId: id, running: v.exportJob});
      get().pushToast('warn', 'Another export is still running; try again when it finishes.');
      return;
    }
    try {
      const {job} = await api.startExport(id, opts);
      if (get().overlay === 'exportFolder') set({overlay: null, exportFolderProblem: null});
      const cur = get().view;
      // The 'export' event usually arrives first; this covers a socket that is reconnecting.
      if (cur?.project.id === id && !cur.exportJob) set({view: {...cur, exportJob: job}});
      clog('info', 'store', 'export started', {projectId: id});
      get().pushToast('info', 'Rendering the full video to MP4…');
    } catch (e) {
      if (e instanceof ApiError && e.detail?.code === 'export-folder') {
        // Nothing was rendered or written; the user decides where this export goes.
        const problem = {folder: String(e.detail.folder ?? ''), reason: String(e.detail.reason ?? e.message), custom: e.detail.custom === true};
        clog('warn', 'store', 'export not started: the export folder is unusable', {projectId: id, ...problem});
        set({exportFolderProblem: problem, overlay: 'exportFolder'});
        return;
      }
      if (e instanceof ApiError && e.status === 409) {
        clog('info', 'store', 'export refused by the server: one is running', {projectId: id});
        get().pushToast('warn', `${errMsg(e)}; try again when it finishes.`);
        return;
      }
      clog('error', 'store', 'could not start the export', {projectId: id}, e);
      get().pushToast('error', `Could not start the MP4 export: ${errMsg(e)}`);
    }
  };

  onServerEvent(
    'export',
    (e, meta) => {
      if (meta.socket !== 'project') return;
      const v = get().view;
      if (!v || e.projectId !== v.project.id) {
        clog('warn', 'store', 'ignored export event for another project', {open: v?.project.id ?? null, got: e.projectId});
        return;
      }
      const r = e.result;
      let project = v.project;
      if (r?.ok) project = {...project, exports: {...project.exports, mp4: r.path}};
      set({view: {...v, project, exportJob: e.job}});
      if (!r) return;
      if (r.ok) {
        clog('info', 'store', 'export finished', {projectId: v.project.id, path: r.path, warnings: r.warnings.length});
        get().pushToast('info', `MP4 saved: ${r.path}`, {label: 'Show in folder', kind: 'reveal-export', path: r.path, projectId: v.project.id});
        if (r.warnings.length) get().pushToast('warn', `MP4 export warnings: ${r.warnings.join(' · ')}`);
      } else {
        clog('error', 'store', 'export failed', {projectId: v.project.id, error: r.error});
        get().pushToast('error', `MP4 export failed: ${r.error}`);
      }
    },
    'edits',
  );

  return {
    exportFolderProblem: null,

    placeScene: async (slot, sceneId) => {
      const v = requireView('placeScene');
      if (!v) return;
      const target = v.project.timeline.slots[slot];
      if (!target) {
        clog('warn', 'store', 'placeScene: no such slot', {slot, slots: v.project.timeline.slots.length});
        get().pushToast('warn', `There is no slot ${slot + 1} in the scenes channel.`);
        return;
      }
      if (sceneId) {
        const scene = v.project.scenes.find((s) => s.id === sceneId);
        if (!scene) {
          clog('warn', 'store', 'placeScene: unknown scene', {sceneId});
          return;
        }
        if (scene.beat !== target.beat) {
          clog('info', 'store', 'placeScene rejected: beat mismatch', {sceneId, sceneBeat: scene.beat, slot, slotBeat: target.beat});
          get().pushToast('warn', `"${scene.title}" is timed to beat ${scene.beat + 1}; it can only go in the beat ${scene.beat + 1} slot.`);
          return;
        }
        if (target.sceneId === sceneId) return;
      }
      try {
        const view = await api.placeScene(v.project.id, slot, {sceneId});
        if (get().view?.project.id !== v.project.id) return;
        set({view});
        clog('info', 'store', 'scene placed', {projectId: v.project.id, slot, sceneId});
        if (sceneId) get().selectScene(sceneId);
      } catch (e) {
        clog('error', 'store', 'placing scene failed', {projectId: v.project.id, slot, sceneId}, e);
        get().pushToast(e instanceof ApiError && e.status === 409 ? 'warn' : 'error', `Could not place the scene: ${errMsg(e)}`);
      }
    },

    renderScenes: async (sceneIds, force) => {
      const v = requireView('renderScenes');
      if (!v) return;
      try {
        await api.render(v.project.id, {sceneIds, force});
        const what = sceneIds?.length ? `${sceneIds.length} scene${sceneIds.length === 1 ? '' : 's'}` : 'all scenes';
        get().pushToast('info', `Re-rendering ${what}…`);
        clog('info', 'store', 'render requested', {projectId: v.project.id, sceneIds: sceneIds ?? 'all', force: !!force});
      } catch (e) {
        clog('error', 'store', 'render request failed', {projectId: v.project.id, sceneIds}, e);
        get().pushToast('error', `Could not start rendering: ${errMsg(e)}`);
      }
    },

    exportMp4: (opts) => startExport(opts),

    chooseExportFolder: async () => {
      try {
        const r = await api.chooseExportFolder();
        if ('cancelled' in r) return 'cancelled';
        if (!r.ok) {
          clog('warn', 'store', 'chosen export folder refused', {reason: r.reason});
          return `That folder cannot be used: ${r.reason}`;
        }
        clog('info', 'store', 'video export folder changed', {dir: r.dir});
        get().pushToast('info', `Video exports now go to ${r.dir}`);
        return 'ok';
      } catch (e) {
        clog('error', 'store', 'choosing an export folder failed', {}, e);
        return `Could not open the folder chooser: ${errMsg(e)}`;
      }
    },

    dismissExportFolderProblem: () => {
      set({exportFolderProblem: null});
      get().setOverlay(null);
    },

    revealExport: async (projectId) => {
      const id = projectId ?? requireView('revealExport')?.project.id;
      if (!id) return;
      try {
        await api.revealExport(id);
        clog('info', 'store', 'export shown in its folder', {projectId: id});
      } catch (e) {
        clog('error', 'store', 'showing the export failed', {projectId: id}, e);
        get().pushToast('error', `Could not show the export: ${errMsg(e)}`);
      }
    },

    undo: () => chatTarget(get()).undo(),
  };
};
