// The open project as the server reports it (the server is the source of truth; the store mirrors
// its latest view), the saved-project list, and everything that opens, leaves, saves or builds a
// project. Owns the project's event stream.
import type {BuildState, ChatMessage, Health, Keyword, ProjectSummary, ProjectView, VoiceTimings} from '../../shared/types';
import {ApiError, api, uploadProject} from '../api';
import {releaseImages} from '../chatImages';
import {clog} from '../log';
import {isPastGate} from '../review';
import {loadedStyleHash, reloadForStyle} from '../styleState';
import {connectSocket, disconnectSocket, projectSocketUrl, type ConnectionState, type SocketOpts} from '../ws';
import type {Overlay} from './dialogs';
import {onServerEvent} from './events';
import {WAVEFORM_BUCKETS, audioKey, clipsKey, emptyChat, errMsg, firstPlacedScene, hasWrittenScenes, mergeHistory, overlayForView, requireView} from './helpers';
import type {LeaveReason, NewProjectForm, Slice} from './types';

declare module './events' {
  interface HandledEvents {
    hello: true;
    project: true;
    build: true;
    scene: true;
    'style-changed': true;
  }
}

export type ProjectSlice = {
  health: Health | null;
  projects: ProjectSummary[];
  /** True while the saved-project list is being fetched. */
  projectsLoading: boolean;
  /** Last failure fetching the saved-project list, shown in the welcome overlay. */
  projectsError: string | null;
  /** The open project; null shows the welcome overlay. */
  view: ProjectView | null;
  timings: VoiceTimings | null;
  /** Waveform peaks (0..1) for the audio channel; null while loading, [] when unavailable. */
  waveform: number[] | null;
  /** Audio duration (s) the waveform peaks span. */
  waveformDuration: number | null;
  /** Set while the unsaved overlay asks what to do with the open project before it is left. */
  leave: {reason: LeaveReason; back: Overlay; resolve: (proceed: boolean) => void} | null;
  /** Upload progress 0..1 while the new project's audio is being sent. */
  uploadProgress: number | null;
  connection: ConnectionState;
  /** `/name` keywords offered in agent-bound inputs; null until first fetched. */
  keywords: Keyword[] | null;

  init(): Promise<void>;
  loadProjects(): Promise<void>;
  /** Opens a project. When another one is open with unsaved work, asks about it first, unless
   * `unguarded` (the caller has already settled that). */
  openProject(id: string, opts?: {unguarded?: boolean}): Promise<void>;
  closeProject(): void;
  /** Close project from the menu: asks about unsaved work first. */
  requestClose(): Promise<void>;
  /** New project from the menu or the welcome screen: asks about unsaved work, then shows the form. */
  newProject(): Promise<void>;
  /** Resolves true when the open project may be left: it has nothing unsaved, or the creator saved
   * or discarded it in the overlay this shows. False when they cancelled. */
  confirmLeave(reason: LeaveReason): Promise<boolean>;
  /** The creator's answer in the unsaved overlay. `name` saves a draft. Throws when the save or the
   * discard fails, leaving the overlay open. */
  answerLeave(answer: 'save' | 'discard' | 'cancel', name?: string): Promise<void>;
  /** Save: makes the open project's current state its saved one. A draft is named first. */
  saveProject(): Promise<void>;
  /** Save As: saves a draft under `name`; copies a saved project under `name` and opens the copy.
   * Throws on failure. */
  saveProjectAs(name: string): Promise<void>;
  /** Moves the open project to the profile's current style (one undo step); the page then loads again with it. */
  updateStyle(): Promise<void>;
  /** Uploads and starts the build; rejects (without a toast) when the upload fails. */
  createProject(form: NewProjectForm): Promise<void>;
  retryBuild(): Promise<void>;
  /** Fetches the keyword list; throttled unless `force`. Keeps the previous list on failure. */
  loadKeywords(force?: boolean): Promise<void>;
  /** `projectId` defaults to the open project (an export toast names the project it came from). */
  revealProject(projectId?: string): Promise<void>;
};

/** Opening is async; a later open or close bumps the sequence so stale results are dropped. A
 * slice that fetches for the open project compares the value it started with against this. */
export let openSeq = 0;
let initStarted = false;
// Keys of the timings/waveform last fetched, so repeated project events do not refetch.
const media = {projectId: '', timingsKey: '', audioKey: ''};

const setProjectInUrl = (id: string | null) => {
  try {
    const url = new URL(location.href);
    if (id) url.searchParams.set('project', id);
    else url.searchParams.delete('project');
    history.replaceState(null, '', url);
  } catch (e) {
    clog('warn', 'store', 'could not update the URL', {projectId: id}, e);
  }
};

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Keywords hot-reload on the server, so menus refetch when they open, at most this often.
const KEYWORDS_TTL_MS = 5000;
let keywordsFetchedAt = 0;
let keywordsInFlight: Promise<void> | null = null;

// ---------------------------------------------------------------- hooks around saving and leaving

const beforeSave = new Set<() => Promise<void> | void>();

/**
 * Registers work that has to reach the server before the project is saved: edits a module keeps
 * back for a moment before sending them. Save, Save As and the Save answer of the unsaved prompt
 * wait for every registered function first; one that fails stops the save, which then reports the
 * failure as its own, so a save never silently leaves the latest edits out. Returns the
 * unregister function.
 */
export const onBeforeSave = (fn: () => Promise<void> | void): (() => void) => {
  beforeSave.add(fn);
  return () => void beforeSave.delete(fn);
};

const flushBeforeSave = async (projectId: string, action: string): Promise<void> => {
  if (!beforeSave.size) return;
  const t0 = performance.now();
  try {
    for (const fn of [...beforeSave]) await fn();
  } catch (e) {
    clog('error', 'store', 'pending edits could not be sent before the save; nothing was saved', {projectId, action, hooks: beforeSave.size}, e);
    throw e;
  }
  clog('debug', 'store', 'pending edits sent before the save', {projectId, action, hooks: beforeSave.size, ms: Math.round(performance.now() - t0)});
};

/** A leave guard's verdict: true = the project may be left, false = stay, null = no opinion. */
export type LeaveGuard = (reason: LeaveReason) => Promise<boolean | null> | boolean | null;
const leaveGuards = new Set<LeaveGuard>();

/**
 * Registers a question that takes the place of the unsaved prompt while something else than
 * unsaved work decides whether the open project may be left (a job that leaving would cancel).
 * Guards are asked in registration order whenever the project is about to be left; the first
 * verdict that is not null settles it. Returns the unregister function.
 */
export const onBeforeLeave = (fn: LeaveGuard): (() => void) => {
  leaveGuards.add(fn);
  return () => void leaveGuards.delete(fn);
};

// ---------------------------------------------------------------- slice

export const createProjectSlice: Slice<ProjectSlice> = (set, get) => {
  /** Fetches timings and/or waveform for the open project and stores them if still current. */
  const refreshMedia = async (projectId: string, what: {timings?: boolean; waveform?: boolean}) => {
    const jobs: Promise<void>[] = [];
    if (what.timings) {
      jobs.push(
        api.getTimings(projectId).then(
          (timings) => {
            if (get().view?.project.id === projectId) set({timings});
          },
          (e) => {
            clog('warn', 'store', 'could not refresh timings; keeping previous and retrying on the next update', {projectId}, e);
            if (media.projectId === projectId) media.timingsKey = '';
          },
        ),
      );
    }
    if (what.waveform) {
      jobs.push(
        api.getWaveform(projectId, WAVEFORM_BUCKETS).then(
          (w) => {
            if (get().view?.project.id === projectId) set({waveform: w.peaks, waveformDuration: w.duration});
          },
          (e) => clog('warn', 'store', 'could not refresh waveform; keeping previous', {projectId}, e),
        ),
      );
    }
    await Promise.all(jobs);
  };

  /** Re-fetches the whole view plus media (after a build completes). */
  const refreshAll = async (projectId: string) => {
    try {
      const view = await api.getProject(projectId);
      if (get().view?.project.id !== projectId) return;
      media.timingsKey = clipsKey(view);
      media.audioKey = audioKey(view);
      const sel = get().selectedSceneId;
      const keep = sel && view.project.scenes.some((s) => s.id === sel);
      set({view, selectedSceneId: keep ? sel : firstPlacedScene(view)});
      await refreshMedia(projectId, {timings: true, waveform: !!view.project.audio});
      clog('info', 'store', 'project refreshed', {projectId, scenes: view.project.scenes.length, totalFrames: view.totalFrames});
    } catch (e) {
      clog('error', 'store', 'project refresh failed', {projectId}, e);
    }
  };

  const onBuildChange = (projectId: string, prev: BuildState | undefined, next: BuildState) => {
    if (prev?.state === next.state) return;
    clog('info', 'store', 'build state changed', {projectId, from: prev?.state ?? null, to: next.state, stage: next.stage, error: next.error});
    const overlay = get().overlay;
    // A voiceover replacement that ends reports its own outcome; it is not a build finishing.
    const revoice = prev?.kind === 'revoice';
    if (next.state === 'running') {
      if (isPastGate(next)) {
        if (overlay === 'building') set({overlay: null});
        clog('info', 'store', 'build resumed past the review gate; editor stays open', {projectId, stage: next.stage, approvedAt: next.approvedAt});
      } else if (overlay === null) set({overlay: 'building'});
    } else if (next.state === 'done') {
      if (overlay === 'building') set({overlay: null});
      if (!revoice) get().pushToast('info', 'Build complete. Scenes keep rendering in the background.');
      void refreshAll(projectId);
      void get().loadProjects();
      if (get().view?.project.mode === 'auto') void get().loadReview();
    } else if (next.state === 'failed') {
      if (overlay !== 'building' && !revoice) get().pushToast('error', `Build failed: ${next.error ?? 'unknown error'}`);
      void get().loadProjects();
    } else if (next.state === 'review') {
      // The build waits for the creator; the locked build card would be a dead end meanwhile.
      if (overlay === 'building') set({overlay: null});
      void get().loadProjects();
      // Usually already sent as a 'review' event; fetched too so review mode never opens empty.
      void get().loadReview();
    }
  };

  /** The event stream of the open project. */
  const socketOpts = (projectId: string): SocketOpts => ({
    url: projectSocketUrl(projectId),
    expectProject: projectId,
    // Events of a project that is no longer the open one are dropped.
    accept: () => get().view?.project.id === projectId,
    onState: (connection) => {
      if (get().view?.project.id === projectId || connection === 'closed') set({connection});
    },
    onOpen: (reconnect) => {
      // Messages that finished while the socket was down (or, on the first connect, between the
      // history fetch and joining) are only in the persisted transcript.
      api.getChat(projectId).then(
        (h) => {
          if (get().view?.project.id !== projectId) return;
          const chat = get().chat;
          const sameSession = h.sessionId === chat.sessionId;
          set({chat: {...chat, sessionId: h.sessionId, messages: sameSession ? mergeHistory(chat.messages, h.messages) : h.messages, loaded: true}});
          clog(reconnect ? 'info' : 'debug', 'store', 'chat resynced', {projectId, reconnect, messages: h.messages.length, sameSession});
        },
        (e) => clog('warn', 'store', 'chat resync failed', {projectId, reconnect}, e),
      );
      // Review events missed while the socket was down.
      if (reconnect && get().view?.project.mode === 'auto') void get().loadReview();
      // Promo jobs that ended while the socket was down (a server restart ends them all) and
      // renders that finished meanwhile; otherwise a dead job row keeps its Stop button.
      if (reconnect && get().promo) void get().loadPromo();
    },
  });

  /**
   * Loads a project into the store and connects its socket. Throws on failure (the caller decides
   * how to report it). `forceOverlay` keeps the build card up for a project that was just created.
   */
  const loadInto = async (id: string, seq: number, forceOverlay?: Overlay) => {
    const t0 = performance.now();
    const view = await api.getProject(id);
    if (seq !== openSeq) return;
    const [timings, chat, wave, review] = await Promise.all([
      api.getTimings(id).catch((e) => {
        clog('warn', 'store', 'timings unavailable on open; continuing without', {projectId: id}, e);
        return null;
      }),
      api.getChat(id).catch((e) => {
        clog('warn', 'store', 'chat history unavailable on open; starting empty', {projectId: id}, e);
        get().pushToast('warn', `Chat history could not be loaded: ${errMsg(e)}`);
        return {sessionId: view.agent.sessionId, messages: [] as ChatMessage[]};
      }),
      view.project.audio
        ? api.getWaveform(id, WAVEFORM_BUCKETS).catch((e) => {
            // Empty peaks mark "unavailable" (null means "still loading").
            clog('warn', 'store', 'waveform unavailable on open; audio channel stays blank', {projectId: id}, e);
            return {peaks: [] as number[], duration: view.project.audio?.duration ?? 0};
          })
        : Promise.resolve(null),
      view.project.mode === 'auto'
        ? api.getReview(id).catch((e) => {
            clog('warn', 'store', 'review unavailable on open; waiting for the next review event', {projectId: id, build: view.project.build.state}, e);
            return null;
          })
        : Promise.resolve(null),
    ]);
    if (seq !== openSeq) return;
    media.projectId = id;
    // Left empty when the fetch failed, so the next project event fetches the timings again.
    media.timingsKey = timings ? clipsKey(view) : '';
    media.audioKey = audioKey(view);
    releaseImages(get().composerImages);
    const overlay = forceOverlay ?? overlayForView(view);
    set({
      view,
      timings,
      waveform: wave?.peaks ?? null,
      waveformDuration: wave?.duration ?? null,
      chat: {sessionId: chat.sessionId, messages: chat.messages, busy: view.agent.busy, queue: view.agent.queue, loaded: true},
      selectedSceneId: firstPlacedScene(view),
      focus: 'scene',
      overlay,
      comment: null,
      composerRefs: [],
      composerInsert: null,
      composerImages: [],
      dragSceneId: null,
      review,
      reviewSel: {kind: 'treatment'},
      approving: false,
      designDrafts: {},
      // Opening a project always lands on the long-form editor.
      tab: 'studio',
      focusBeforeMastering: null,
      promo: null,
      assetSel: null,
    });
    setProjectInUrl(id);
    void get().loadPromo();
    connectSocket('project', socketOpts(id));
    clog('info', 'store', 'project opened', {
      projectId: id,
      scenes: view.project.scenes.length,
      build: view.project.build.state,
      overlay,
      ms: Math.round(performance.now() - t0),
    });
    // A failed build that still has scenes opens the editor; say why the build card is not shown.
    if (!forceOverlay && overlay === null && view.project.build.state === 'failed') {
      get().pushToast('warn', `The last build failed: ${view.project.build.error ?? 'unknown error'}. The scenes it wrote are open for editing.`);
    }
  };

  /** What is shown with no project open: the welcome dialog, except on the Channelverse tab,
   * which works without a project. */
  const idleOverlay = (): Overlay => (get().tab === 'verse' ? null : 'welcome');

  onServerEvent(
    'hello',
    (e, meta) => {
      if (meta.socket !== 'project') return;
      clog('debug', 'store', 'server hello', {projectId: e.projectId});
    },
    'project',
  );

  onServerEvent(
    'project',
    (e, meta) => {
      if (meta.socket !== 'project') return;
      const s = get();
      const prev = s.view;
      const next = e.view;
      if (prev && prev.project.id !== next.project.id) {
        clog('warn', 'store', 'ignored view for another project', {open: prev.project.id, got: next.project.id});
        return;
      }
      const sel = s.selectedSceneId;
      let selectedSceneId = sel;
      if (sel && !next.project.scenes.some((k) => k.id === sel)) selectedSceneId = firstPlacedScene(next);
      // The first written scene replaces the empty viewer (or the cast sheet shown meanwhile).
      else if (!sel && !hasWrittenScenes(prev) && hasWrittenScenes(next)) selectedSceneId = firstPlacedScene(next);
      set({
        view: next,
        selectedSceneId,
        chat: {...s.chat, busy: next.agent.busy, queue: next.agent.queue, sessionId: next.agent.sessionId},
      });
      const id = next.project.id;
      const tk = clipsKey(next);
      const ak = audioKey(next);
      const wantTimings = media.projectId === id && tk !== media.timingsKey;
      const wantWave = media.projectId === id && ak !== media.audioKey && !!next.project.audio;
      if (wantTimings) media.timingsKey = tk;
      if (wantWave) media.audioKey = ak;
      if (wantTimings || wantWave) {
        clog('debug', 'store', 'timeline or audio changed; refetching', {projectId: id, timings: wantTimings, waveform: wantWave});
        void refreshMedia(id, {timings: wantTimings, waveform: wantWave});
      }
      onBuildChange(id, prev?.project.build, next.project.build);
    },
    'project',
  );

  onServerEvent(
    'build',
    (e, meta) => {
      if (meta.socket !== 'project') return;
      const v = get().view;
      if (!v) return;
      const prev = v.project.build;
      set({view: {...v, project: {...v.project, build: e.build}}});
      onBuildChange(v.project.id, prev, e.build);
    },
    'project',
  );

  onServerEvent(
    'scene',
    (e, meta) => {
      if (meta.socket !== 'project') return;
      const v = get().view;
      if (!v) return;
      const before = v.runtime[e.sceneId]?.status;
      if (before !== e.runtime.status) clog('debug', 'store', 'scene status', {sceneId: e.sceneId, from: before ?? null, to: e.runtime.status, error: e.runtime.error});
      set({view: {...v, runtime: {...v.runtime, [e.sceneId]: e.runtime}}});
    },
    'project',
  );

  onServerEvent(
    'style-changed',
    (e, meta) => {
      if (meta.socket !== 'project') return;
      const v = get().view;
      if (!v) return;
      if (e.hash === loadedStyleHash()) {
        clog('debug', 'store', 'style change announced; this page already has it', {projectId: v.project.id});
        return;
      }
      reloadForStyle(v.project.id, 'the project style changed');
    },
    'project',
  );

  return {
    health: null,
    projects: [],
    projectsLoading: false,
    projectsError: null,
    view: null,
    timings: null,
    waveform: null,
    waveformDuration: null,
    leave: null,
    uploadProgress: null,
    connection: 'closed',
    keywords: null,

    init: async () => {
      if (initStarted) return;
      initStarted = true;
      clog('info', 'store', 'studio client starting', {url: location.pathname + location.search});
      const healthJob = api.health().then(
        (health) => {
          set({health});
          const missing = Object.entries(health.tools)
            .filter(([, ok]) => !ok)
            .map(([t]) => t);
          if (missing.length) clog('warn', 'store', 'server reports missing tools', {missing});
          if (!health.tools.claude) get().pushToast('error', 'The claude CLI was not found on the server. The agent cannot run.');
        },
        (e) => {
          clog('error', 'store', 'health check failed', {}, e);
          get().pushToast('error', `Studio server unreachable: ${errMsg(e)}`);
        },
      );
      await Promise.all([healthJob, get().loadProjects()]);
      // Reloading the page keeps the open project (deep link ?project=<id>).
      let wanted: string | null = null;
      try {
        wanted = new URL(location.href).searchParams.get('project');
      } catch {
        wanted = null;
      }
      if (wanted) {
        if (get().projects.some((p) => p.id === wanted)) await get().openProject(wanted);
        else {
          clog('warn', 'store', 'project in URL not found; showing welcome', {projectId: wanted});
          setProjectInUrl(null);
        }
      }
    },

    loadProjects: async () => {
      set({projectsLoading: true});
      try {
        const projects = await api.listProjects();
        projects.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
        set({projects, projectsLoading: false, projectsError: null});
        clog('debug', 'store', 'projects loaded', {count: projects.length});
      } catch (e) {
        set({projectsLoading: false, projectsError: errMsg(e)});
        clog('error', 'store', 'loading projects failed', {}, e);
      }
    },

    openProject: async (id, opts) => {
      const open = get().view?.project.id;
      if (!opts?.unguarded && open && open !== id && !(await get().confirmLeave('open'))) {
        clog('info', 'store', 'open cancelled at the unsaved prompt', {projectId: id, open});
        return;
      }
      const seq = ++openSeq;
      clog('info', 'store', 'opening project', {projectId: id});
      // This page can only draw with the style it was started with. A project with another style
      // is opened by loading the page for it; one with the same style opens in place.
      try {
        const {hash} = await api.projectStyle(id);
        if (seq !== openSeq) return;
        if (loadedStyleHash() !== hash) return reloadForStyle(id, 'the project has a different style');
      } catch (e) {
        clog('warn', 'store', 'could not compare the project style with the loaded one; opening in place', {projectId: id}, e);
      }
      disconnectSocket('project');
      try {
        await loadInto(id, seq);
      } catch (e) {
        if (seq !== openSeq) return;
        clog('error', 'store', 'opening project failed', {projectId: id}, e);
        get().pushToast('error', `Could not open the project: ${errMsg(e)}`);
        const cur = get().view;
        if (!cur) set({overlay: 'welcome'});
        // The previous project stays open; restore its event stream.
        else connectSocket('project', socketOpts(cur.project.id));
      }
    },

    requestClose: async () => {
      if (await get().confirmLeave('close')) get().closeProject();
    },

    newProject: async () => {
      if (await get().confirmLeave('new')) get().setOverlay('new');
    },

    confirmLeave: async (reason) => {
      const v = get().view;
      if (!v) return true;
      if (get().leave) {
        clog('warn', 'store', 'leave refused: the unsaved prompt is already open', {projectId: v.project.id, reason});
        return false;
      }
      const id = v.project.id;
      for (const guard of [...leaveGuards]) {
        try {
          const verdict = await guard(reason);
          if (verdict === null) continue;
          clog('info', 'store', 'leaving settled by a guard', {projectId: id, reason, proceed: verdict});
          return verdict;
        } catch (e) {
          // The unsaved prompt below still protects the work.
          clog('error', 'store', 'a leave guard failed; asking about unsaved work instead', {projectId: id, reason}, e);
        }
      }
      if (get().view?.project.id !== id) return true;
      // The view's flag can trail the server by an event; ask before deciding.
      let unsaved = v.unsaved;
      try {
        unsaved = (await api.activity(id)).unsaved;
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) {
          clog('warn', 'store', 'the open project no longer exists; nothing to save', {projectId: id, reason});
          return true;
        }
        clog('warn', 'store', 'could not ask whether the project has unsaved work; going by the view', {projectId: id, reason, unsaved}, e);
      }
      if (get().view?.project.id !== id) return true;
      if (!unsaved) return true;
      clog('info', 'store', 'asking about unsaved work', {projectId: id, reason, draft: !!v.project.draft});
      return new Promise<boolean>((resolve) => set({leave: {reason, back: get().overlay, resolve}, overlay: 'unsaved'}));
    },

    answerLeave: async (answer, name) => {
      const leave = get().leave;
      const v = get().view;
      if (!leave) return;
      // The overlay it covered comes back, unless that was a build card whose build has moved on.
      const back = () => {
        const cur = get().view;
        return leave.back === 'building' && cur && overlayForView(cur) !== 'building' ? null : leave.back;
      };
      const finish = (proceed: boolean) => {
        set({leave: null, overlay: get().view ? back() : idleOverlay()});
        leave.resolve(proceed);
      };
      if (answer === 'cancel' || !v) {
        clog('info', 'store', 'unsaved prompt cancelled', {projectId: v?.project.id ?? null, reason: leave.reason});
        finish(false);
        return;
      }
      const id = v.project.id;
      if (answer === 'save') {
        try {
          await flushBeforeSave(id, 'save at the unsaved prompt');
          const out = await api.save(id, v.project.draft ? name : undefined);
          clog('info', 'store', 'project saved at the unsaved prompt', {projectId: id, reason: leave.reason, ...out});
        } catch (e) {
          clog('error', 'store', 'save at the unsaved prompt failed', {projectId: id, reason: leave.reason}, e);
          throw e;
        }
        void get().loadProjects();
        finish(true);
        return;
      }
      try {
        const out = await api.discard(id);
        clog('info', 'store', 'unsaved work discarded', {projectId: id, reason: leave.reason, ...out});
        if (out.deleted) {
          // The project is gone; nothing of it may stay on screen.
          get().closeProject();
        } else if (out.skipped) {
          get().pushToast('warn', `${out.skipped} file${out.skipped === 1 ? ' was' : 's were'} left as ${out.skipped === 1 ? 'it is' : 'they are'}: changed outside Studio since the last save.`);
        }
      } catch (e) {
        clog('error', 'store', 'discard at the unsaved prompt failed', {projectId: id, reason: leave.reason}, e);
        throw e;
      }
      finish(true);
    },

    saveProject: async () => {
      const v = requireView(get(), 'saveProject');
      if (!v) return;
      if (v.project.draft) {
        // A draft has no name of its own yet: the first save asks for one.
        set({overlay: 'saveAs'});
        return;
      }
      try {
        await flushBeforeSave(v.project.id, 'save');
        const out = await api.save(v.project.id);
        clog('info', 'store', 'project saved', {projectId: v.project.id, ...out});
        get().pushToast('info', out.deferred ? 'Saved. The agent or the build is still working; what it changes from here is not saved yet.' : out.commit ? 'Saved.' : 'Saved (nothing had changed).');
        get().noteVerseSave(out.verse);
      } catch (e) {
        clog('error', 'store', 'save failed', {projectId: v.project.id}, e);
        get().pushToast('error', `Save failed: ${errMsg(e)}`);
      }
    },

    saveProjectAs: async (name) => {
      const v = requireView(get(), 'saveProjectAs');
      if (!v) return;
      if (v.project.draft) {
        try {
          await flushBeforeSave(v.project.id, 'first save');
          const out = await api.save(v.project.id, name);
          clog('info', 'store', 'draft saved for the first time', {projectId: v.project.id, ...out});
          set({overlay: null});
          void get().loadProjects();
          get().pushToast('info', out.deferred ? `Saved as “${out.name}”. The build is still working; what it makes is kept with the project.` : `Saved as “${out.name}”.`);
          get().noteVerseSave(out.verse);
        } catch (e) {
          clog('error', 'store', 'first save failed', {projectId: v.project.id}, e);
          throw e;
        }
        return;
      }
      let copy: {id: string; name: string};
      try {
        await flushBeforeSave(v.project.id, 'save as');
        copy = await api.saveAs(v.project.id, name);
      } catch (e) {
        clog('error', 'store', 'save as failed', {projectId: v.project.id}, e);
        throw e;
      }
      clog('info', 'store', 'project saved as', {from: v.project.id, to: copy.id});
      set({overlay: null});
      void get().loadProjects();
      await get().openProject(copy.id, {unguarded: true});
      get().pushToast('info', `Saved as “${copy.name}”. You are now working in the copy; the original is back at its last save.`);
    },

    updateStyle: async () => {
      const v = requireView(get(), 'updateStyle');
      if (!v) return;
      const out = await api.updateStyle(v.project.id);
      clog('info', 'store', 'style update', {projectId: v.project.id, ...out});
      set({overlay: null});
      if (!out.changed) get().pushToast('info', 'The project already has the current style.');
      // Otherwise the server announces the new style and this page loads again with it.
    },

    closeProject: () => {
      openSeq++;
      const s = get();
      const id = s.view?.project.id ?? null;
      disconnectSocket('project');
      media.projectId = '';
      media.timingsKey = '';
      media.audioKey = '';
      // The Channelverse tab works with no project open, so it stays, with its own comment card
      // and composer references; every other tab goes back to the long-form editor.
      const onVerse = s.tab === 'verse';
      if (!onVerse) releaseImages(s.composerImages);
      set({
        view: null,
        timings: null,
        waveform: null,
        waveformDuration: null,
        chat: emptyChat(),
        selectedSceneId: null,
        ...(onVerse ? {} : {comment: null, composerRefs: [], composerImages: []}),
        overlay: onVerse ? null : 'welcome',
        leave: null,
        uploadProgress: null,
        connection: 'closed',
        dragSceneId: null,
        review: null,
        reviewSel: {kind: 'treatment'},
        approving: false,
        designDrafts: {},
        tab: onVerse ? 'verse' : 'studio',
        // Mastering plays the whole programme; the focus chosen before it comes back with the editor.
        ...(s.focusBeforeMastering ? {focus: s.focusBeforeMastering} : {}),
        focusBeforeMastering: null,
        promo: null,
        assetSel: null,
      });
      setProjectInUrl(null);
      clog('info', 'store', 'project closed', {projectId: id});
      void get().loadProjects();
    },

    createProject: async (form) => {
      const s = get();
      if (s.uploadProgress !== null || s.overlay === 'building') {
        clog('warn', 'store', 'createProject ignored: a build is already being submitted');
        return;
      }
      const name = form.name.trim() || form.audio.name.replace(/\.[^.]+$/, '') || 'Untitled';
      set({uploadProgress: 0});
      let id: string;
      try {
        ({id} = await uploadProject({name, brief: form.brief, mode: form.mode, visuals: form.visuals, fillAudioFx: form.fillAudioFx ?? false, audio: form.audio}, (f) => set({uploadProgress: f})));
      } catch (e) {
        // The new-project form shows the failure inline and stays filled for a retry.
        set({uploadProgress: null});
        clog('error', 'store', 'creating project failed', {name, fileName: form.audio.name}, e);
        throw e;
      }
      // The project exists now and the build is starting; open it behind the locked build card.
      const seq = ++openSeq;
      disconnectSocket('project');
      for (let attempt = 1; ; attempt++) {
        try {
          await loadInto(id, seq, 'building');
          break;
        } catch (e) {
          if (seq !== openSeq) return;
          if (attempt >= 4) {
            clog('error', 'store', 'new project created but could not be opened', {projectId: id, attempts: attempt}, e);
            set({uploadProgress: null, overlay: 'welcome'});
            get().pushToast('error', `The project was created and is building, but it could not be opened: ${errMsg(e)}. Open it from the list.`);
            void get().loadProjects();
            return;
          }
          const wait = 500 * 2 ** (attempt - 1);
          clog('warn', 'store', 'opening the new project failed; retrying', {projectId: id, attempt, retryInMs: wait}, e);
          await delay(wait);
          if (seq !== openSeq) return;
        }
      }
      set({uploadProgress: null});
      clog('info', 'store', 'new project submitted', {projectId: id, name, mode: form.mode});
      void get().loadProjects();
    },

    retryBuild: async () => {
      const v = requireView(get(), 'retryBuild');
      if (!v) return;
      const id = v.project.id;
      try {
        await api.retryBuild(id);
        const cur = get().view;
        if (cur?.project.id === id && cur.project.build.state !== 'running') {
          // Show the hourglass immediately; the server's build events replace this right away.
          set({
            view: {...cur, project: {...cur.project, build: {...cur.project.build, state: 'running', stage: 'queued', detail: 'Restarting the build…', error: undefined}}},
            overlay: 'building',
          });
        }
        clog('info', 'store', 'build retry requested', {projectId: id});
      } catch (e) {
        clog('error', 'store', 'build retry failed', {projectId: id}, e);
        get().pushToast('error', `Could not restart the build: ${errMsg(e)}`);
      }
    },

    loadKeywords: async (force) => {
      if (keywordsInFlight) return keywordsInFlight;
      if (!force && Date.now() - keywordsFetchedAt < KEYWORDS_TTL_MS) return;
      // Stamped before the request so a failing server is not hammered on every keystroke.
      keywordsFetchedAt = Date.now();
      const t0 = performance.now();
      keywordsInFlight = (async () => {
        try {
          const list = await api.keywords();
          if (!Array.isArray(list)) throw new Error('keyword list is not an array');
          const keywords = list.filter(
            (k): k is Keyword => !!k && typeof k.name === 'string' && typeof k.description === 'string' && Array.isArray(k.scope),
          );
          if (keywords.length !== list.length) clog('warn', 'store', 'dropped malformed keywords', {received: list.length, kept: keywords.length});
          set({keywords});
          clog('debug', 'store', 'keywords loaded', {count: keywords.length, ms: Math.round(performance.now() - t0)});
        } catch (e) {
          clog('warn', 'store', 'loading keywords failed; keeping the previous list', {previous: get().keywords?.length ?? null, force: !!force}, e);
        } finally {
          keywordsInFlight = null;
        }
      })();
      return keywordsInFlight;
    },

    revealProject: async (projectId) => {
      const id = projectId ?? requireView(get(), 'revealProject')?.project.id;
      if (!id) return;
      try {
        await api.reveal(id);
        clog('info', 'store', 'project folder revealed', {projectId: id});
      } catch (e) {
        clog('error', 'store', 'revealing the project folder failed', {projectId: id}, e);
        get().pushToast('error', `Could not open the project folder: ${errMsg(e)}`);
      }
    },
  };
};
