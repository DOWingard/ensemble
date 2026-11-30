// Shorts and thumbnails made from the video (the promo part of the Assets tab): the list, the
// generation jobs and the asset shown in the viewer.
import type {AssetKey, AssetKind, PromoView} from '../../shared/types';
import {ApiError, api} from '../api';
import {clog} from '../log';
import {onServerEvent} from './events';
import {errMsg, keepAssetSel, requireView as viewFor} from './helpers';
import type {AssetSel, Slice} from './types';

declare module './events' {
  interface HandledEvents {
    promo: true;
  }
}

export type PromoSlice = {
  /** Shorts, thumbnails and generation jobs of the open project, from the 'promo' event. */
  promo: PromoView | null;
  assetSel: AssetSel | null;

  /** Shows an asset in the Assets tab; `frame` seeks a Short there. */
  selectAsset(a: AssetKey | null, frame?: number): void;
  loadPromo(): Promise<void>;
  /** Starts one generation job: 1 Short or 3 thumbnails. Never throws (toasts on failure). */
  generateAssets(kind: AssetKind, notes?: string): Promise<void>;
  stopPromoJob(jobId: string): Promise<void>;
  renderAsset(a: AssetKey): Promise<void>;
  deleteAsset(a: AssetKey): Promise<void>;
};

export const createPromoSlice: Slice<PromoSlice> = (set, get) => {
  const requireView = (action: string) => viewFor(get(), action);

  onServerEvent(
    'promo',
    (e, meta) => {
      if (meta.socket !== 'project') return;
      const s = get();
      const v = s.view;
      if (!v || e.promo.projectId !== v.project.id) {
        clog('warn', 'store', 'ignored promo view for another project', {open: v?.project.id ?? null, got: e.promo.projectId});
        return;
      }
      clog('debug', 'store', 'promo updated', {projectId: v.project.id, shorts: e.promo.shorts.length, thumbnails: e.promo.thumbnails.length, jobs: e.promo.jobs.map((j) => `${j.id}:${j.state}`)});
      set({promo: e.promo, assetSel: keepAssetSel(s.assetSel, e.promo)});
    },
    'promo',
  );

  return {
    promo: null,
    assetSel: null,

    selectAsset: (a, frame) => {
      if (!a) {
        set({assetSel: null});
        return;
      }
      set((s) => ({assetSel: {kind: a.kind, id: a.id, frame, n: (s.assetSel?.n ?? 0) + 1}, comment: null}));
      clog('debug', 'store', 'asset selected', {asset: a.id, frame: frame ?? null});
    },

    loadPromo: async () => {
      const v = get().view;
      if (!v) return;
      const id = v.project.id;
      try {
        const promo = await api.getPromo(id);
        if (get().view?.project.id !== id) return;
        set((s) => ({promo, assetSel: keepAssetSel(s.assetSel, promo)}));
        clog('debug', 'store', 'promo assets loaded', {projectId: id, shorts: promo.shorts.length, thumbnails: promo.thumbnails.length, jobs: promo.jobs.length});
      } catch (e) {
        clog('error', 'store', 'loading promo assets failed', {projectId: id}, e);
        get().pushToast('error', `Could not load the Shorts and thumbnails: ${errMsg(e)}`);
      }
    },

    generateAssets: async (kind, notes) => {
      const v = requireView('generateAssets');
      if (!v) return;
      try {
        const job = await api.generatePromo(v.project.id, kind, notes?.trim() || undefined);
        clog('info', 'store', 'promo generation started', {projectId: v.project.id, kind, job: job.id, assets: job.assets});
        // The job's reserved ids appear in the 'promo' event; show the first one while it is written.
        const s = get();
        if (s.promo?.projectId === v.project.id && !s.promo.jobs.some((j) => j.id === job.id)) set({promo: {...s.promo, jobs: [...s.promo.jobs, job]}});
      } catch (e) {
        clog('error', 'store', 'starting promo generation failed', {projectId: v.project.id, kind}, e);
        get().pushToast('error', `Could not start generating ${kind === 'short' ? 'a Short' : 'thumbnails'}: ${errMsg(e)}`);
      }
    },

    stopPromoJob: async (jobId) => {
      const v = requireView('stopPromoJob');
      if (!v) return;
      const projectId = v.project.id;
      // Shown at once: the agent process can take several seconds to wind down after the request.
      const mark = (stopping: boolean) => {
        const p = get().promo;
        if (p?.projectId !== projectId) return;
        set({promo: {...p, jobs: p.jobs.map((j) => (j.id === jobId && j.state === 'running' ? {...j, stopping} : j))}});
      };
      mark(true);
      try {
        await api.stopPromoJob(projectId, jobId);
        clog('info', 'store', 'promo generation stop requested', {projectId, job: jobId});
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) {
          // The server has no such job (a restart ends them all): the row is stale, not the stop.
          clog('warn', 'store', 'stopped job is unknown to the server; resyncing the promo view', {projectId, job: jobId, recovery: 'reload promo view'});
          await get().loadPromo();
          return;
        }
        mark(false);
        clog('error', 'store', 'stopping promo generation failed', {projectId, job: jobId}, e);
        get().pushToast('error', `Could not stop the job: ${errMsg(e)}`);
      }
    },

    renderAsset: async (a) => {
      const v = requireView('renderAsset');
      if (!v) return;
      try {
        await api.renderAsset(v.project.id, a);
        clog('info', 'store', 'asset render queued', {projectId: v.project.id, asset: a.id});
      } catch (e) {
        clog('error', 'store', 'queuing asset render failed', {projectId: v.project.id, asset: a.id}, e);
        get().pushToast('error', `Could not render ${a.id}: ${errMsg(e)}`);
      }
    },

    deleteAsset: async (a) => {
      const v = requireView('deleteAsset');
      if (!v) return;
      const projectId = v.project.id;
      // Gone from the list at once; a failure restores it from a fresh view.
      const p = get().promo;
      if (p?.projectId === projectId) {
        const drop = (l: typeof p.shorts) => l.filter((x) => !(x.kind === a.kind && x.id === a.id));
        const promo = {...p, shorts: drop(p.shorts), thumbnails: drop(p.thumbnails)};
        set((s) => ({promo, assetSel: keepAssetSel(s.assetSel, promo)}));
      }
      try {
        await api.deleteAsset(projectId, a);
        clog('info', 'store', 'asset deleted', {projectId, asset: a.id});
        get().pushToast('info', `Deleted ${a.id}.`);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) {
          // Already deleted (the view was stale): the outcome the creator asked for.
          clog('warn', 'store', 'deleted asset was already gone; resyncing the promo view', {projectId, asset: a.id, recovery: 'reload promo view'});
          await get().loadPromo();
          return;
        }
        clog('error', 'store', 'deleting asset failed; restoring the list', {projectId, asset: a.id, recovery: 'reload promo view'}, e);
        get().pushToast('error', `Could not delete ${a.id}: ${errMsg(e)}`);
        await get().loadPromo();
      }
    },
  };
};
