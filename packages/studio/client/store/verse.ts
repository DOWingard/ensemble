// The Channelverse's part of the store: what the profile's videos share (its cards, the entry
// opened on its tab), its own agent conversation, and the job that fills it from an adopted style.
// The tab works with no project open: the Channelverse is reached under its reserved project id,
// with a socket of its own, and its view and build job also arrive on the project's socket.
import {VERSE_ID, refTag, type KernelJobView, type ProjectView, type VersePatchBody, type VerseSaveResult, type VerseView} from '../../shared/types';
import {api, request} from '../api';
import {clog} from '../log';
import {connectSocket, projectSocketUrl, type ConnectionState} from '../ws';
import {registerChatScope, type ChatLabels, type ChatScope} from './chat';
import {onServerEvent} from './events';
import {emptyChat, errMsg, mergeHistory, upsertMessage} from './helpers';
import type {ChatState, Slice, StudioState, Toast} from './types';

declare module './events' {
  interface HandledEvents {
    verse: true;
    'verse-build': true;
  }
}

/** The entry opened on the tab, and which of its pages (variants) is shown. */
export type VerseSel = {id: string; variant: string};
/** A build action asked for and not yet answered by a build event: its button stays disabled. */
export type VerseBuildAsk = 'stop' | 'resume' | null;
/** What copying an entry into a project answered. */
export type VerseUsed = {id: string; category: string; stack: string; version: string; files: string[]; written: string[]};

// ---------------------------------------------------------------- the build job (pure)

/** A job that is working: reading the sheet or writing entries. */
export const jobActive = (job: KernelJobView | null | undefined): boolean => job?.state === 'planning' || job?.state === 'running';

/**
 * The newer of two views of the build job. Both sockets deliver the same events, and a view of
 * the Channelverse carries the job as well, so an older view must never replace a newer one: a
 * later job wins, and within one job the later update.
 */
export const newerJob = (current: KernelJobView | null, next: KernelJobView | null): KernelJobView | null => {
  if (!next || !current) return next ?? current;
  if (next.id !== current.id) return next.startedAt >= current.startedAt ? next : current;
  return next.updatedAt >= current.updatedAt ? next : current;
};

/** When this page was loaded: a build that ended well before it is not shown again. */
export const PAGE_LOADED_AT = new Date().toISOString();

/** Whether the tab shows the build strip: while a job exists, except one that ended with
 * nothing failed before this page was loaded. */
export const buildShown = (job: KernelJobView | null, loadedAt: string = PAGE_LOADED_AT): boolean =>
  !!job && !(job.state === 'done' && job.failed === 0 && job.updatedAt < loadedAt);

/** True while the Channelverse's agent is working or its build job is: the tab's busy mark. */
export const verseWorking = (s: Pick<StudioState, 'verseChat' | 'verseBuild'>): boolean => s.verseChat.busy || jobActive(s.verseBuild);

// ---------------------------------------------------------------- the opened entry (pure)

/** The selection a new view leaves: closed when its entry is gone or has no page, on the first
 * page when the shown variant went away. */
export const keepVerseSel = (sel: VerseSel | null, verse: VerseView): VerseSel | null => {
  if (!sel) return null;
  const card = verse.cards.find((c) => c.id === sel.id);
  if (!card || !card.pages.length) return null;
  return card.pages.some((p) => p.variant === sel.variant) ? sel : {id: sel.id, variant: card.pages[0].variant};
};

// ---------------------------------------------------------------- a Save's write-back, in words

const quoted = (s: string) => `"${s}"`;

/** The line a Save shows for what it gave the Channelverse; null when there is nothing to say. */
export const verseSaveText = (r: VerseSaveResult | null | undefined): {level: Toast['level']; text: string} | null => {
  if (!r) return null;
  if ('deferred' in r) return {level: 'info', text: "The Channelverse is busy; it takes this video's assets when it is free."};
  if ('error' in r) return {level: 'warn', text: `Saved, but the Channelverse was not updated: ${r.error}. It is tried again when Studio next starts or this project is saved.`};
  const parts: string[] = [];
  if (r.added.length) parts.push(`added ${r.added.join(', ')}`);
  if (r.updated.length) parts.push(`updated ${r.updated.join(', ')}`);
  for (const x of r.replaced) parts.push(`${x.id} replaced the version from ${quoted(x.was)}`);
  for (const x of r.skipped) parts.push(`${x.id} stays in this video (${x.reason})`);
  if (!parts.length) return null;
  return {level: r.replaced.length || r.skipped.length ? 'warn' : 'info', text: `Channelverse: ${parts.join('; ')}.`};
};

// ---------------------------------------------------------------- the chat of the tab

const VERSE_LABELS: ChatLabels = {
  agentName: 'Channelverse agent',
  clearTitle: 'Start a fresh session with the Channelverse agent',
  placeholder: 'Ask for a new character, prop or set, or a change to one…',
  disabledHint: 'The Channelverse is not open yet',
  emptyTitle: 'Shape what every video shares',
  emptyText:
    "The agent makes and changes the characters, props and sets of this profile's Channelverse. Right-click an entry's page to comment on a spot, lasso a part of it, or just type below. Paste or drop an image into the message to show the agent what you mean. Videos already built keep their copy; later videos get the new version.",
  suggestions: ['Add a prop the videos keep needing', 'Make a set for where most scenes happen', 'Check every entry for literal colours'],
  notLoaded: 'Opening the Channelverse…',
  undoLabel: 'Undo last Channelverse change',
};
/** While a build job works, the agent takes no requests (the server refuses them). */
const BUILD_LABELS: ChatLabels = {
  ...VERSE_LABELS,
  placeholder: 'The Channelverse is being built…',
  disabledHint: 'The Channelverse is being built…',
  notLoaded: 'The Channelverse is being built. Its agent takes requests again once the build stops or ends; the progress is shown on the left.',
};

let verseScope: ChatScope | null = null;
let scopeInstalled = false;

/**
 * Gives the Channelverse tab its own conversation: from then on the chat panel, the comment card
 * and Edit ▸ Undo talk to the Channelverse's agent while the tab is shown. Called once while the
 * page loads, by the module that mounts the tab; later calls do nothing.
 */
export function installVerseChat(): void {
  if (scopeInstalled) return;
  if (!verseScope) throw new Error('the Channelverse chat is installed before the store was created');
  scopeInstalled = true;
  registerChatScope('verse', verseScope);
}

// ---------------------------------------------------------------- slice

export type VerseSlice = {
  verse: VerseView | null;
  verseLoading: boolean;
  /** Why the Channelverse could not be opened; shown on the tab with a way to try again. */
  verseError: string | null;
  /** The Channelverse as the project it is addressed as: its pages are scenes, its agent has a session. */
  verseProject: ProjectView | null;
  verseChat: ChatState;
  verseSel: VerseSel | null;
  /** The job that fills the Channelverse from the adopted style's sheet; null when there is none. */
  verseBuild: KernelJobView | null;
  verseBuildAsk: VerseBuildAsk;

  /** Opens the Channelverse and follows it from then on. Never throws: a failure is `verseError`. */
  loadVerse(): Promise<void>;
  /** Fetches the build job once, so the tab's busy mark is right before any build event arrives. */
  loadVerseBuild(): Promise<void>;
  selectVerse(sel: VerseSel | null): void;
  /** Changes an entry's details; false (after a toast) when the server refused. */
  patchVerse(id: string, body: VersePatchBody): Promise<boolean>;
  /** Renders a page's still again. */
  renderVerseStill(sceneId: string): Promise<void>;
  stopVerseBuild(): Promise<void>;
  /** Resumes a stopped or interrupted build, or retries its failed entries. */
  resumeVerseBuild(): Promise<void>;
  /** Copies an entry into the open project as unsaved changes (Save keeps them). */
  useVerseEntry(id: string): Promise<void>;
  /** Shows what a Save gave the Channelverse. */
  noteVerseSave(result: VerseSaveResult | null | undefined): void;
};

const enc = encodeURIComponent;

export const createVerseSlice: Slice<VerseSlice> = (set, get) => {
  /** True while this slice holds the Channelverse socket open. Frames claiming to come from the
   * Channelverse's socket while it does not are not the Channelverse's. */
  let linked = false;
  let buildFetched = false;

  /** Takes a new view of the Channelverse; the opened entry stays open while it is there. */
  const applyVerse = (verse: VerseView, why: string) => {
    const s = get();
    const verseSel = keepVerseSel(s.verseSel, verse);
    if (s.verseSel && !verseSel) clog('info', 'verse', 'the opened entry is gone; showing the cards', {id: s.verseSel.id, why});
    const verseBuild = newerJob(s.verseBuild, verse.build);
    set({verse, verseError: null, verseLoading: false, verseSel, ...(verseBuild !== s.verseBuild ? {verseBuild} : {})});
  };

  const patchChat = (fn: (c: ChatState) => ChatState) => set((s) => ({verseChat: fn(s.verseChat)}));

  verseScope = {
    socket: 'verse',
    chat: (s) => s.verseChat,
    // Nothing to talk to while the Channelverse is not open, or while its build job works.
    project: (s) => (jobActive(s.verseBuild) ? null : s.verseProject),
    patch: patchChat,

    send: async ({text, refs, source, images}) => {
      const s = get();
      if (jobActive(s.verseBuild)) {
        clog('warn', 'verse', 'message not sent: the Channelverse is being built', {source});
        get().pushToast('warn', 'The Channelverse is being built; stop the build or wait.');
        throw new Error('the Channelverse is being built');
      }
      if (!s.verseProject) {
        clog('warn', 'verse', 'message not sent: the Channelverse is not open', {source});
        throw new Error('the Channelverse is not open');
      }
      // What was selected in the editor says nothing about the Channelverse.
      const body = {text: text.trim(), refs, source};
      if (!body.text && refs.length === 0 && images.length === 0) return;
      clog('info', 'verse', 'sending a message to the Channelverse agent', {source, chars: body.text.length, refs: refs.map(refTag), images: images.length});
      try {
        const {message, unknownKeywords} = await api.sendChat(VERSE_ID, body, images.map((i) => i.file));
        const unknown = Array.isArray(unknownKeywords) ? unknownKeywords.filter((k) => typeof k === 'string' && k) : [];
        if (unknown.length) {
          clog('warn', 'verse', 'message contained unknown keywords; sent as plain text', {source, unknown});
          get().pushToast('warn', `Unknown keyword${unknown.length === 1 ? '' : 's'} ${unknown.map((k) => `/${k}`).join(', ')} — sent as plain text.`);
        }
        patchChat((c) => ({...c, messages: upsertMessage(c.messages, message)}));
        // Attached refs that went out with this message leave the composer.
        set((cur) => ({composerRefs: cur.composerRefs.filter((r) => !refs.includes(r))}));
      } catch (e) {
        clog('error', 'verse', 'sending a message to the Channelverse agent failed', {source}, e);
        get().pushToast('error', `Message not sent: ${errMsg(e)}`);
        throw e;
      }
    },

    stop: async () => {
      try {
        await api.stopChat(VERSE_ID);
        clog('info', 'verse', 'Channelverse agent stop requested');
      } catch (e) {
        clog('error', 'verse', 'stopping the Channelverse agent failed', {}, e);
        get().pushToast('error', `Could not stop the agent: ${errMsg(e)}`);
      }
    },

    clear: async () => {
      try {
        await api.clearChat(VERSE_ID);
        patchChat((c) => ({...c, sessionId: null, messages: [], loaded: true}));
        clog('info', 'verse', 'Channelverse chat session cleared');
      } catch (e) {
        clog('error', 'verse', 'clearing the Channelverse chat session failed', {}, e);
        get().pushToast('error', `Could not start a new session: ${errMsg(e)}`);
      }
    },

    undo: async () => {
      try {
        // The server says what it took back with a toast on the Channelverse's socket.
        const {reverted} = await api.undo(VERSE_ID);
        clog('info', 'verse', 'Channelverse undo', {reverted});
      } catch (e) {
        clog('error', 'verse', 'Channelverse undo failed', {}, e);
        get().pushToast('error', `Undo failed: ${errMsg(e)}`);
      }
    },

    get labels() {
      return jobActive(get().verseBuild) ? BUILD_LABELS : VERSE_LABELS;
    },
  };

  // ---- server events. The view and the build job reach every socket, so they are taken from
  // whichever delivers them; the newer job always wins.
  onServerEvent(
    'verse',
    (e, meta) => {
      clog('debug', 'verse', 'Channelverse view received', {socket: meta.socket, cards: e.verse.cards.length});
      applyVerse(e.verse, 'event');
    },
    'verse',
  );

  onServerEvent(
    'verse-build',
    (e, meta) => {
      const s = get();
      const verseBuild = e.job === null ? null : newerJob(s.verseBuild, e.job);
      clog('debug', 'verse', 'build job update', {socket: meta.socket, state: e.job?.state ?? null, done: e.job?.done ?? null, total: e.job?.total ?? null});
      if (verseBuild !== s.verseBuild || s.verseBuildAsk) set({verseBuild, verseBuildAsk: null});
    },
    'verse',
  );

  // ---- what only the Channelverse's own socket says: its project view (pages and agent), page
  // renders and the server's notes. Its chat events go to the chat scope by socket.
  onServerEvent(
    'project',
    (e, meta) => {
      if (meta.socket !== 'verse' || !linked) return;
      if (e.view.project.id !== VERSE_ID) {
        clog('warn', 'verse', 'a project view of another project arrived on the Channelverse socket; ignored', {projectId: e.view.project.id});
        return;
      }
      const s = get();
      set({verseProject: e.view, verseChat: {...s.verseChat, busy: e.view.agent.busy, queue: e.view.agent.queue, sessionId: e.view.agent.sessionId}});
    },
    'verse',
  );

  onServerEvent(
    'scene',
    (e, meta) => {
      if (meta.socket !== 'verse' || !linked) return;
      const v = get().verseProject;
      if (!v) return;
      set({verseProject: {...v, runtime: {...v.runtime, [e.sceneId]: e.runtime}}});
    },
    'verse',
  );

  onServerEvent(
    'toast',
    (e, meta) => {
      if (meta.socket !== 'verse' || !linked) return;
      get().pushToast(e.level, e.text, e.action);
    },
    'verse',
  );

  onServerEvent(
    'agent',
    (e, meta) => {
      // The conversation's state goes to the chat scope; the view keeps the agent too.
      if (meta.socket !== 'verse' || !linked) return;
      const v = get().verseProject;
      if (v) set({verseProject: {...v, agent: e.agent}});
    },
    'verse',
  );

  /** The conversation as the server has it, merged into what arrived meanwhile. */
  const syncChat = async (why: string) => {
    try {
      const h = await api.getChat(VERSE_ID);
      const chat = get().verseChat;
      const sameSession = h.sessionId === chat.sessionId;
      set({verseChat: {...chat, sessionId: h.sessionId, messages: sameSession ? mergeHistory(chat.messages, h.messages) : h.messages, loaded: true}});
    } catch (e) {
      clog('warn', 'verse', 'the Channelverse chat could not be fetched; keeping what is shown', {why}, e);
      if (!get().verseChat.loaded) patchChat((c) => ({...c, loaded: true}));
    }
  };

  const link = () => {
    linked = true;
    connectSocket('verse', {
      url: projectSocketUrl(VERSE_ID),
      expectProject: VERSE_ID,
      onState: (state: ConnectionState) => {
        if (state === 'closed') linked = false;
        clog('debug', 'verse', 'Channelverse socket', {state});
      },
      onOpen: (reconnect) => {
        void syncChat(reconnect ? 'reconnect' : 'open');
        // Changes made while the socket was down (a still finished, another window saved).
        if (reconnect)
          api.getProject(VERSE_ID).then(
            (view) => set({verseProject: view}),
            (e) => clog('warn', 'verse', 'the Channelverse view could not be fetched after a reconnect; its socket delivers it', {}, e),
          );
      },
    });
  };

  const buildAction = async (ask: Exclude<VerseBuildAsk, null>, route: string) => {
    set({verseBuildAsk: ask});
    try {
      if (ask === 'stop') {
        const {stopped} = await request<{stopped: boolean}>('POST', route);
        clog('info', 'verse', 'build stop asked', {stopped});
        if (!stopped) {
          set({verseBuildAsk: null});
          get().pushToast('info', 'The Channelverse build had already stopped.');
        }
        return;
      }
      const {job} = await request<{job: KernelJobView}>('POST', route);
      clog('info', 'verse', 'build resumed', {job: job.id, state: job.state});
      set((s) => ({verseBuild: newerJob(s.verseBuild, job)}));
    } catch (e) {
      clog('error', 'verse', ask === 'stop' ? 'stopping the build failed' : 'resuming the build failed', {}, e);
      set({verseBuildAsk: null});
      get().pushToast('error', `${ask === 'stop' ? 'Could not stop the Channelverse build' : 'Could not resume the Channelverse build'}: ${errMsg(e)}`);
    }
  };

  return {
    verse: null,
    verseLoading: false,
    verseError: null,
    verseProject: null,
    verseChat: emptyChat(),
    verseSel: null,
    verseBuild: null,
    verseBuildAsk: null,

    loadVerse: async () => {
      if (get().verseLoading) return;
      set({verseLoading: true, verseError: null});
      const t0 = performance.now();
      try {
        const verse = await request<VerseView>('GET', '/api/verse');
        applyVerse(verse, 'load');
        clog('info', 'verse', 'Channelverse loaded', {cards: verse.cards.length, build: verse.build?.state ?? null, ms: Math.round(performance.now() - t0)});
      } catch (e) {
        clog('error', 'verse', 'loading the Channelverse failed', {ms: Math.round(performance.now() - t0)}, e);
        set({verseLoading: false, verseError: errMsg(e)});
        return;
      }
      if (linked) return;
      // Its project view and conversation; every later change arrives on its socket.
      const project = await api.getProject(VERSE_ID).catch((e) => {
        clog('warn', 'verse', 'the Channelverse project view is unavailable; its socket delivers it', {}, e);
        return null;
      });
      if (project) set((s) => ({verseProject: project, verseChat: {...s.verseChat, busy: project.agent.busy, queue: project.agent.queue, sessionId: project.agent.sessionId}}));
      link();
    },

    loadVerseBuild: async () => {
      if (buildFetched) return;
      buildFetched = true;
      try {
        const {job} = await request<{job: KernelJobView | null}>('GET', '/api/verse/kernel-build', {timeoutMs: 15_000});
        set((s) => ({verseBuild: newerJob(s.verseBuild, job)}));
        clog('debug', 'verse', 'build job fetched', {state: job?.state ?? null});
      } catch (e) {
        // The socket events bring it as soon as anything happens.
        buildFetched = false;
        clog('warn', 'verse', 'the Channelverse build job could not be fetched; waiting for its events', {}, e);
      }
    },

    selectVerse: (verseSel) => {
      set({verseSel, comment: null});
      clog('debug', 'verse', 'entry selected', {id: verseSel?.id ?? null, variant: verseSel?.variant ?? null});
    },

    patchVerse: async (id, body) => {
      try {
        const view = await request<VerseView>('PATCH', `/api/verse/entries/${enc(id)}`, {body});
        applyVerse(view, 'patch');
        clog('info', 'verse', 'entry edited', {id, fields: Object.keys(body)});
        return true;
      } catch (e) {
        clog('error', 'verse', 'editing an entry failed', {id, fields: Object.keys(body)}, e);
        get().pushToast('error', `Could not change ${id}: ${errMsg(e)}`);
        return false;
      }
    },

    renderVerseStill: async (sceneId) => {
      try {
        await api.render(VERSE_ID, {sceneIds: [sceneId], force: true});
        clog('info', 'verse', 'page still queued', {page: sceneId});
      } catch (e) {
        clog('error', 'verse', 'the page still could not be queued', {page: sceneId}, e);
        get().pushToast('error', `Could not render the still: ${errMsg(e)}`);
      }
    },

    stopVerseBuild: () => buildAction('stop', '/api/verse/kernel-build/stop'),
    resumeVerseBuild: () => buildAction('resume', '/api/verse/kernel-build/resume'),

    useVerseEntry: async (id) => {
      const v = get().view;
      if (!v) {
        clog('warn', 'verse', 'entry not copied: no project open', {id});
        get().pushToast('warn', 'Open a project to copy an entry into it.');
        return;
      }
      try {
        const used = await request<VerseUsed>('POST', `/api/verse/entries/${enc(id)}/use?project=${enc(v.project.id)}`);
        clog('info', 'verse', 'entry copied into the open project', {id, projectId: v.project.id, written: used.written.length});
        get().pushToast(
          'info',
          used.written.length
            ? `${id} is now in ${v.project.name} as the Channelverse has it (${used.written.length} file${used.written.length === 1 ? '' : 's'}). Save keeps it.`
            : `${v.project.name} already has ${id} as the Channelverse has it.`,
        );
      } catch (e) {
        clog('error', 'verse', 'copying an entry into the open project failed', {id, projectId: v.project.id}, e);
        get().pushToast('error', `Could not copy ${id}: ${errMsg(e)}`);
      }
    },

    noteVerseSave: (result) => {
      const line = verseSaveText(result);
      if (!line) return;
      clog(line.level === 'warn' ? 'warn' : 'info', 'verse', 'save gave the Channelverse', {result: result ? Object.keys(result) : null});
      get().pushToast(line.level, line.text);
    },
  };
};
