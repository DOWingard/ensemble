// Review of an auto build: the treatment and scene designs the creator reads, edits and approves
// before the scenes are written.
import type {ReviewView, SceneId, StoryEdit} from '../../shared/types';
import {ApiError, api} from '../api';
import {clog} from '../log';
import {applyEditsLocally, designFile, editedPaths, problemsUnder, type ReviewSel} from '../review';
import {onServerEvent} from './events';
import {errMsg, requireView} from './helpers';
import type {DesignDraft, PatchResult, Slice, StoryTarget} from './types';

declare module './events' {
  interface HandledEvents {
    review: true;
  }
}

export type ReviewSlice = {
  /** Treatment, designs and review state of the open project (auto mode), from the 'review' event. */
  review: ReviewView | null;
  /** Card shown in the viewer area during the treatment review. */
  reviewSel: ReviewSel;
  /** Approve request in flight. */
  approving: boolean;
  designDrafts: Record<SceneId, DesignDraft>;

  /** Re-fetches the review view of the open project (auto mode only). */
  loadReview(): Promise<void>;
  selectReview(sel: ReviewSel): void;
  /** Applies JSON-pointer edits to treatment.json or a design; never throws. */
  patchStory(target: StoryTarget, edits: StoryEdit[]): Promise<PatchResult>;
  approveReview(): Promise<void>;
  /** Edits one design. Pointer edits while the stored file is valid; otherwise (or with a local
   * draft) the whole edited file. A refusal caused by the edited fields themselves comes back as a
   * failure; one caused only by other fields keeps the edit as a local draft. */
  editDesign(sceneId: SceneId, edits: StoryEdit[]): Promise<PatchResult>;
  discardDesignDraft(sceneId: SceneId): void;
};

export const createReviewSlice: Slice<ReviewSlice> = (set, get) => {
  onServerEvent(
    'review',
    (e, meta) => {
      if (meta.socket !== 'project') return;
      const s = get();
      const v = s.view;
      if (!v || e.review.projectId !== v.project.id) {
        clog('warn', 'store', 'ignored review for another project', {open: v?.project.id ?? null, got: e.review.projectId});
        return;
      }
      clog('debug', 'store', 'review updated', {projectId: v.project.id, build: e.review.build.state, problems: e.review.problems.length, approvable: e.review.approvable});
      // Keep the card the user is on; fall back to the treatment only if its scene is gone.
      const sel = s.reviewSel;
      const keep = sel.kind === 'treatment' || !e.review.treatment || sel.sceneId in e.review.designs;
      if (!keep) clog('info', 'store', 'selected scene left the treatment; showing the treatment card', {sceneId: sel.kind === 'scene' ? sel.sceneId : null});
      set({review: e.review, ...(keep ? {} : {reviewSel: {kind: 'treatment'} as ReviewSel})});
    },
    'review',
  );

  return {
    review: null,
    reviewSel: {kind: 'treatment'},
    approving: false,
    designDrafts: {},

    loadReview: async () => {
      const v = get().view;
      if (!v || v.project.mode !== 'auto') return;
      const id = v.project.id;
      try {
        const review = await api.getReview(id);
        if (get().view?.project.id !== id) return;
        set({review});
        clog('debug', 'store', 'review loaded', {projectId: id, build: review.build.state, problems: review.problems.length, approvable: review.approvable});
      } catch (e) {
        clog('warn', 'store', 'loading the review failed; keeping the previous one', {projectId: id}, e);
      }
    },

    selectReview: (reviewSel) => {
      const cur = get().reviewSel;
      if (cur.kind === reviewSel.kind && (cur.kind === 'treatment' || (reviewSel.kind === 'scene' && cur.sceneId === reviewSel.sceneId))) return;
      set({reviewSel});
      clog('debug', 'store', 'review selection', {sel: reviewSel.kind === 'scene' ? reviewSel.sceneId : 'treatment'});
    },

    patchStory: async (target, edits) => {
      const v = get().view;
      if (!v) {
        clog('warn', 'store', 'patchStory ignored: no project open');
        return {ok: false, message: 'No project is open.', problems: []};
      }
      const id = v.project.id;
      const what = target.kind === 'treatment' ? 'treatment.json' : designFile(target.sceneId);
      const t0 = performance.now();
      clog('info', 'store', 'story edit', {projectId: id, file: what, paths: edits.map((e) => e.path)});
      try {
        const review = target.kind === 'treatment' ? await api.patchTreatment(id, edits) : await api.patchDesign(id, target.sceneId, edits);
        if (get().view?.project.id === id) set({review});
        clog('info', 'store', 'story edit saved', {projectId: id, file: what, edits: edits.length, problems: review.problems.length, ms: Math.round(performance.now() - t0)});
        return {ok: true};
      } catch (e) {
        const problems = e instanceof ApiError ? (e.problems ?? []) : [];
        const status = e instanceof ApiError ? e.status : 0;
        clog(status === 422 ? 'info' : 'warn', 'store', status === 422 ? 'story edit rejected by validation' : 'story edit failed', {
          projectId: id,
          file: what,
          paths: edits.map((x) => x.path),
          status,
          problems: problems.map((p) => p.message).slice(0, 5),
        }, status === 422 ? undefined : e);
        return {ok: false, message: errMsg(e), problems};
      }
    },

    editDesign: async (sceneId, edits) => {
      const review = get().review;
      const draft = get().designDrafts[sceneId];
      const raw = review?.rawDesigns?.[sceneId] ?? null;
      const valid = !!review?.designs[sceneId];
      const base = draft ? draft.doc : raw;
      const whole = !!draft || !valid;
      const next = applyEditsLocally(base, edits);
      const r = await get().patchStory({kind: 'design', sceneId}, whole ? [{path: '', value: next}] : edits);
      const drop = () =>
        set((s) => {
          const {[sceneId]: _, ...rest} = s.designDrafts;
          return {designDrafts: rest};
        });
      if (r.ok) {
        if (draft) {
          drop();
          clog('info', 'store', 'design draft saved: the design validates again', {sceneId});
        }
        return r;
      }
      if (!r.problems.length) return r;
      const file = designFile(sceneId);
      const own = problemsUnder(r.problems, file, editedPaths(base, edits));
      if (own.length) return {ok: false, message: r.message, problems: own};
      set((s) => ({designDrafts: {...s.designDrafts, [sceneId]: {doc: next, problems: r.problems, base: draft ? draft.base : raw}}}));
      clog('info', 'store', 'design edit kept as a local draft until the design validates', {
        sceneId,
        paths: edits.map((e) => e.path),
        remaining: r.problems.filter((p) => p.severity === 'error').length,
      });
      return {ok: true};
    },

    discardDesignDraft: (sceneId) => {
      if (!get().designDrafts[sceneId]) return;
      set((s) => {
        const {[sceneId]: _, ...rest} = s.designDrafts;
        return {designDrafts: rest};
      });
      clog('info', 'store', 'design draft discarded', {sceneId});
    },

    approveReview: async () => {
      const v = requireView(get(), 'approveReview');
      if (!v || get().approving) return;
      const id = v.project.id;
      set({approving: true});
      clog('info', 'store', 'approving the treatment and designs', {projectId: id, scenes: Object.keys(get().review?.designs ?? {}).length});
      try {
        const {approvedAt} = await api.approveReview(id);
        clog('info', 'store', 'review approved; build resuming', {projectId: id, approvedAt});
        get().pushToast('info', 'Approved. The cast is built first, then the scenes appear one by one; the editor stays open.');
      } catch (e) {
        const problems = e instanceof ApiError ? (e.problems ?? []) : [];
        clog('error', 'store', 'approve failed', {projectId: id, status: e instanceof ApiError ? e.status : 0, problems: problems.length}, e);
        get().pushToast(problems.length ? 'warn' : 'error', problems.length ? `Not approved: fix ${problems.length} problem${problems.length === 1 ? '' : 's'} first.` : `Could not approve: ${errMsg(e)}`);
        void get().loadReview();
      } finally {
        if (get().view?.project.id === id) set({approving: false});
      }
    },
  };
};
