// The voiceover replacement's part of the store: a new voiceover from Rekord replacing the open
// project's, from the analysis through the question it may ask to the scenes it rebuilds. Its
// record arrives with the project view (view.revoice) and with the server event `revoice`, which
// patches that same field, so the view stays the one source of what the page shows.
//
// The slice also keeps the overlay in step with the replacement (its dialog covers the editor
// while the voiceover is analysed, while it asks, and after a failure; the editor is usable while
// the scenes are rebuilt), asks its own question before the project is left while it runs, and
// refetches the waveform and timings when the voiceover in place changes.
import {REVOICE_OPEN, type RevoicePhase, type RevoiceView} from '../../shared/revoice';
import {ApiError, api, request} from '../api';
import {clog} from '../log';
import type {Overlay} from './dialogs';
import {onServerEvent} from './events';
import {WAVEFORM_BUCKETS, errMsg} from './helpers';
import {onBeforeLeave} from './project';
import type {LeaveReason, Slice, StudioState} from './types';

declare module './events' {
  interface HandledEvents {
    revoice: true;
  }
}

declare module './types' {
  interface LeaveReasons {
    /** A new voiceover from Rekord is about to replace the open project's. */
    revoice: true;
  }
}

/** The registered dialog that shows the replacement. */
export const REVOICE_DIALOG = 'revoice';

/** Phases during which the replacement runs: it can be cancelled, and leaving cancels it. */
export const REVOICE_ACTIVE: readonly RevoicePhase[] = ['analysing', 'asking', 'swapped', 'agents'];
export const isRevoiceActive = (rv: RevoiceView | null | undefined): rv is RevoiceView => !!rv && REVOICE_ACTIVE.includes(rv.phase);
export const revoiceOf = (s: Pick<StudioState, 'view'>): RevoiceView | null => s.view?.revoice ?? null;

/** What the replacement's dialog shows: the analysis, the question, the failure, or the question
 * before leaving. Null when the editor is not covered (the scenes are being rebuilt, or nothing
 * runs). */
export type RevoiceFace = 'analysis' | 'ask' | 'failed' | 'leave';

export const revoiceFace = (s: Pick<StudioState, 'view' | 'revoiceLeave'>): RevoiceFace | null => {
  if (!s.view) return null;
  if (s.revoiceLeave) return 'leave';
  const rv = s.view.revoice;
  if (rv && (REVOICE_ACTIVE.includes(rv.phase) || rv.phase === 'failed')) {
    if (rv.phase === 'analysing') return 'analysis';
    if (rv.phase === 'asking') return 'ask';
    if (rv.phase === 'failed') return 'failed';
    return null;
  }
  // The build can report the replacement before its first record arrives.
  const b = s.view.project?.build;
  if (b?.state === 'running' && b.kind === 'revoice' && !(b.stage && (REVOICE_OPEN as readonly string[]).includes(b.stage))) return 'analysis';
  return null;
};

export type RevoiceChoice = 'scoped' | 'new-project' | 'cancel';

/** One word of a narration compared with the other: in both, only in the old one, only in the new. */
export type WordPart = {text: string; op: 'same' | 'del' | 'ins'};

const wordKey = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, '');

/**
 * The old and the new narration of a beat as one sequence of words, each marked as kept, removed
 * or added (longest common subsequence over words, ignoring case and punctuation). Pure.
 */
export const wordDiff = (before: string, after: string): WordPart[] => {
  const a = before.split(/\s+/).filter(Boolean);
  const b = after.split(/\s+/).filter(Boolean);
  const ka = a.map(wordKey);
  const kb = b.map(wordKey);
  // lcs[i][j]: length of the common subsequence of a[i..] and b[j..].
  const lcs = Array.from({length: a.length + 1}, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = ka[i] === kb[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out: WordPart[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (ka[i] === kb[j]) {
      out.push({text: b[j], op: 'same'});
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) out.push({text: a[i++], op: 'del'});
    else out.push({text: b[j++], op: 'ins'});
  }
  while (i < a.length) out.push({text: a[i++], op: 'del'});
  while (j < b.length) out.push({text: b[j++], op: 'ins'});
  return out;
};

/** What the server hands back for a new project made from the new voiceover. */
type CreateBody = Record<string, unknown> & {path: string; name: string};

export type RevoiceSlice = {
  /** Set while the page asks whether to leave the project although a replacement runs. `back`:
   * the dialog to show again when the creator stays. `leaving`: the replacement is being
   * cancelled. */
  revoiceLeave: {reason: LeaveReason; back: Overlay; leaving: boolean; resolve(verdict: boolean | null): void} | null;
  /** The answer to that question: true cancels the replacement and lets the project be left. */
  answerRevoiceLeave(leave: boolean): Promise<void>;
  /** The answer to the replacement's question. `beats`: the changed beats to rebuild (all when
   * left out); the others keep their scenes. Throws when the server refuses, for the dialog to
   * show; a new project that cannot be made afterwards is reported as a toast. */
  answerRevoice(choice: RevoiceChoice, beats?: number[]): Promise<void>;
  /** Stops the replacement; after the swap the project returns to its last save. True when it
   * was stopped or had already ended; false (with a toast) when it could not be stopped. */
  cancelRevoice(): Promise<boolean>;
  /** After a failed rebuild: run the unfinished steps again. Throws on refusal. */
  retryRevoice(): Promise<void>;
  /** After a failed rebuild: keep the project as it is. Throws on refusal. */
  dismissRevoice(): Promise<void>;
  /** After a failed rebuild: return to the last save (the previous voiceover). Throws on failure. */
  discardRevoice(): Promise<void>;
  /** Opens the Rekord project the voiceover came from; failures are shown as toasts. */
  openInRekord(): Promise<void>;
  /**
   * Before the application sends a new voiceover to project `id`: waits until that project is
   * open in this page, then settles its unsaved work with the unsaved question. 'ok' after Save or
   * Discard (or with nothing unsaved), 'cancel' when the creator cancelled, 'not-ready' when the
   * project did not open in time.
   */
  prepareForRevoice(id: string, waitMs?: number): Promise<'ok' | 'cancel' | 'not-ready'>;
};

const p = (id: string) => `/api/projects/${encodeURIComponent(id)}`;
/** How long the page waits for the project the application loaded for a new voiceover. */
const PREPARE_WAIT_MS = 30_000;

export const createRevoiceSlice: Slice<RevoiceSlice> = (set, get, store) => {
  onServerEvent(
    'revoice',
    (e, meta) => {
      if (meta.socket !== 'project') return;
      const v = get().view;
      if (!v) return;
      const before = v.revoice ?? null;
      set({view: {...v, revoice: e.revoice}});
      if (before?.phase !== e.revoice?.phase || before?.stage !== e.revoice?.stage) {
        clog('info', 'revoice', 'voiceover replacement moved on', {projectId: v.project.id, job: e.revoice?.id ?? before?.id ?? null, phase: e.revoice?.phase ?? null, stage: e.revoice?.stage ?? null, snapshot: e.revoice?.snapshot ?? false});
      }
    },
    'revoice',
  );

  // ---------------------------------------------------------------- the dialog follows the replacement

  const syncOverlay = (s: StudioState) => {
    if (!s.view) return;
    const want = revoiceFace(s);
    const o = s.overlay;
    const b = s.view.project?.build;
    // The locked build card would show while the replacement runs; this dialog takes its place.
    const buildCard = o === 'building' && b?.state === 'running' && b.kind === 'revoice';
    if (want) {
      if (o === `x:${REVOICE_DIALOG}`) return;
      // Another dialog the creator opened stays on top; this one comes back when it closes. The
      // question before leaving answers what the creator just did, so it shows at once.
      if (o === null || buildCard || want === 'leave') {
        clog('debug', 'revoice', 'replacement dialog shown', {projectId: s.view.project?.id, face: want, over: o});
        get().openOverlay(REVOICE_DIALOG);
      }
      return;
    }
    if (o === `x:${REVOICE_DIALOG}` || buildCard) {
      clog('debug', 'revoice', 'replacement dialog closed; the editor is usable', {projectId: s.view.project?.id, phase: s.view.revoice?.phase ?? null});
      get().setOverlay(null);
    }
  };

  // ---------------------------------------------------------------- the voiceover in place changed

  // The waveform and timings are refetched by the project when the voiceover's file or length
  // changes; a new voiceover of the same length (or the previous one coming back) changes neither.
  let seen: {projectId: string | null; snapshot: boolean} = {projectId: null, snapshot: false};
  const refreshVoice = async (projectId: string) => {
    const t0 = performance.now();
    const [timings, wave] = await Promise.all([
      api.getTimings(projectId).catch((e: unknown) => {
        clog('warn', 'revoice', 'timings of the voiceover in place could not be fetched; keeping the ones shown', {projectId}, e);
        return undefined;
      }),
      api.getWaveform(projectId, WAVEFORM_BUCKETS).catch((e: unknown) => {
        clog('warn', 'revoice', 'waveform of the voiceover in place could not be fetched; keeping the one shown', {projectId}, e);
        return undefined;
      }),
    ]);
    if (get().view?.project.id !== projectId) return;
    set({...(timings !== undefined ? {timings} : {}), ...(wave ? {waveform: wave.peaks, waveformDuration: wave.duration} : {})});
    clog('debug', 'revoice', 'voiceover in place refetched', {projectId, timings: timings !== undefined, waveform: !!wave, ms: Math.round(performance.now() - t0)});
  };
  const watchVoice = (s: StudioState) => {
    const projectId = s.view?.project?.id ?? null;
    const snapshot = !!s.view?.revoice?.snapshot;
    if (projectId !== seen.projectId) {
      seen = {projectId, snapshot};
      return;
    }
    if (snapshot === seen.snapshot || !projectId) return;
    seen = {projectId, snapshot};
    void refreshVoice(projectId);
  };

  store.subscribe((s, prev) => {
    if (s.view === prev.view && s.overlay === prev.overlay && s.revoiceLeave === prev.revoiceLeave) return;
    try {
      watchVoice(s);
      syncOverlay(s);
    } catch (e) {
      // The other listeners of the store must still run; the next change tries again.
      clog('error', 'revoice', 'the replacement dialog could not follow the project', {projectId: s.view?.project?.id ?? null, overlay: s.overlay}, e);
    }
  });

  // ---------------------------------------------------------------- leaving while it runs

  /** The server has dropped the record of the replacement (cancelled, or answered with a new
   * project); the view follows at once instead of waiting for the event. */
  const ended = (projectId: string) => {
    const v = get().view;
    if (v?.project.id === projectId && v.revoice) set({view: {...v, revoice: null}});
  };

  /** 'cancelled': stopped now. 'ended': nothing was running any more. 'failed': still running. */
  const cancel = async (): Promise<'cancelled' | 'ended' | 'failed'> => {
    const v = get().view;
    if (!v) return 'ended';
    const id = v.project.id;
    try {
      const out = await request<{ok: true; restored: boolean}>('POST', `${p(id)}/revoice/cancel`, {timeoutMs: 120_000, quiet: [409]});
      clog('info', 'revoice', 'voiceover replacement cancelled', {projectId: id, restored: out.restored});
      ended(id);
      return 'cancelled';
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && (e.detail as {code?: unknown} | undefined)?.code === 'not-running') {
        clog('info', 'revoice', 'nothing to cancel: the voiceover replacement had already ended', {projectId: id});
        return 'ended';
      }
      clog('error', 'revoice', 'the voiceover replacement could not be cancelled; it keeps running', {projectId: id}, e);
      get().pushToast('error', `The voiceover replacement could not be stopped: ${errMsg(e)}`);
      return 'failed';
    }
  };

  onBeforeLeave(async (reason) => {
    // A new voiceover arriving is settled by the unsaved question; the refusals of the server
    // stop a second one while this one runs.
    if (reason === 'revoice') return null;
    const s = get();
    const rv = revoiceOf(s);
    if (!isRevoiceActive(rv)) return null;
    if (s.revoiceLeave) {
      clog('warn', 'revoice', 'leave refused: the question about the running replacement is already open', {projectId: s.view?.project.id, reason});
      return false;
    }
    clog('info', 'revoice', 'asking before leaving a project whose voiceover is being replaced', {projectId: s.view?.project.id, reason, phase: rv.phase});
    return new Promise<boolean | null>((resolve) => set({revoiceLeave: {reason, back: s.overlay, leaving: false, resolve}}));
  });

  /** The dialog to show again once the question before leaving is gone. */
  const restore = (back: Overlay) => get().setOverlay(back === `x:${REVOICE_DIALOG}` ? null : back);

  return {
    revoiceLeave: null,

    answerRevoiceLeave: async (leave) => {
      const q = get().revoiceLeave;
      if (!q || q.leaving) return;
      const projectId = get().view?.project.id ?? null;
      if (!leave) {
        clog('info', 'revoice', 'stayed: the voiceover replacement carries on', {projectId, reason: q.reason});
        set({revoiceLeave: null});
        restore(q.back);
        q.resolve(false);
        return;
      }
      set({revoiceLeave: {...q, leaving: true}});
      const out = await cancel();
      set({revoiceLeave: null});
      // Stopped: the project is at its last save, so nothing is left to ask. Already ended: the
      // unsaved question decides. Not stopped: the project stays open.
      const verdict = out === 'cancelled' ? true : out === 'ended' ? null : false;
      if (verdict === false) restore(q.back);
      clog('info', 'revoice', 'leaving a project whose voiceover was being replaced', {projectId, reason: q.reason, outcome: out});
      q.resolve(verdict);
    },

    answerRevoice: async (choice, beats) => {
      const v = get().view;
      if (!v) return;
      const id = v.project.id;
      let out: {ok: true; create?: CreateBody};
      try {
        out = await request<{ok: true; create?: CreateBody}>('POST', `${p(id)}/revoice/answer`, {body: {choice, ...(beats ? {beats} : {})}, quiet: [400, 409]});
      } catch (e) {
        clog('error', 'revoice', 'the answer to the voiceover replacement was refused', {projectId: id, choice, beats: beats?.length ?? null}, e);
        throw e;
      }
      clog('info', 'revoice', 'voiceover replacement answered', {projectId: id, choice, beats: beats?.length ?? null});
      // Cancel and a new project end the replacement before the server answers; its event may
      // still be on its way, and leaving for the new project must not ask about it.
      if (choice !== 'scoped') ended(id);
      if (choice !== 'new-project') return;
      if (!out.create) {
        clog('error', 'revoice', 'the server did not say how to make the new project', {projectId: id});
        get().pushToast('error', 'The new project could not be made: the server did not describe it.');
        return;
      }
      try {
        const made = await request<{id: string}>('POST', '/api/projects/from-export', {body: out.create, timeoutMs: 120_000});
        clog('info', 'revoice', 'new project made from the new voiceover', {projectId: id, created: made.id});
        await get().openProject(made.id);
        void get().loadProjects();
      } catch (e) {
        clog('error', 'revoice', 'the new project of the new voiceover could not be made; this project stays as it is', {projectId: id}, e);
        get().pushToast('error', `The new project could not be made: ${errMsg(e)}`);
      }
    },

    cancelRevoice: async () => (await cancel()) !== 'failed',

    retryRevoice: async () => {
      const v = get().view;
      if (!v) return;
      try {
        await request('POST', `${p(v.project.id)}/revoice/retry`, {quiet: [409]});
        clog('info', 'revoice', 'rebuilding the scenes of the new voiceover again', {projectId: v.project.id});
      } catch (e) {
        clog('error', 'revoice', 'retrying the voiceover replacement was refused', {projectId: v.project.id}, e);
        throw e;
      }
    },

    dismissRevoice: async () => {
      const v = get().view;
      if (!v) return;
      try {
        await request('POST', `${p(v.project.id)}/revoice/dismiss`, {quiet: [409]});
        clog('info', 'revoice', 'failed rebuild kept as it is', {projectId: v.project.id});
      } catch (e) {
        clog('error', 'revoice', 'keeping the failed rebuild was refused', {projectId: v.project.id}, e);
        throw e;
      }
    },

    discardRevoice: async () => {
      const v = get().view;
      if (!v) return;
      const id = v.project.id;
      try {
        const out = await api.discard(id);
        clog('info', 'revoice', 'returned to the last save after a failed rebuild', {projectId: id, ...out});
        if (out.skipped) get().pushToast('warn', `${out.skipped} file${out.skipped === 1 ? ' was' : 's were'} left as ${out.skipped === 1 ? 'it is' : 'they are'}: changed outside Studio since the last save.`);
      } catch (e) {
        clog('error', 'revoice', 'discarding after a failed rebuild failed', {projectId: id}, e);
        throw e;
      }
    },

    openInRekord: async () => {
      const v = get().view;
      if (!v) return;
      const id = v.project.id;
      try {
        // Rekord may first ask about its own unsaved work, so there is no time limit.
        const out = await request<{ok: true; already?: boolean}>('POST', `${p(id)}/host/open-rekord`, {timeoutMs: 0, quiet: [404, 409, 503]});
        clog('info', 'revoice', 'Rekord project opened', {projectId: id, already: !!out.already});
      } catch (e) {
        const status = e instanceof ApiError ? e.status : 0;
        clog(status === 404 || status === 0 ? 'error' : 'warn', 'revoice', 'Open in Rekord did not open the project', {projectId: id, status}, e);
        get().pushToast(status === 409 ? 'warn' : 'error', errMsg(e));
      }
    },

    prepareForRevoice: async (id, waitMs = PREPARE_WAIT_MS) => {
      const t0 = performance.now();
      const loaded = get().view?.project.id === id || (await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          off();
          resolve(false);
        }, waitMs);
        const off = store.subscribe((s) => {
          if (s.view?.project.id !== id) return;
          clearTimeout(timer);
          off();
          resolve(true);
        });
      }));
      if (!loaded) {
        clog('warn', 'revoice', 'the project for the new voiceover did not open in time', {projectId: id, open: get().view?.project.id ?? null, waitMs});
        return 'not-ready';
      }
      const proceed = await get().confirmLeave('revoice');
      clog('info', 'revoice', 'unsaved work settled before the new voiceover', {projectId: id, proceed, ms: Math.round(performance.now() - t0)});
      return proceed ? 'ok' : 'cancel';
    },
  };
};
