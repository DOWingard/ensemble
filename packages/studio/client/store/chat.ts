// Comments and chat: the open comment card, the references attached to the composer, and the
// conversation with the agent.
//
// The chat panel, the comment card and Edit ▸ Undo talk to "the chat of the current tab". The open
// project's chat is built in; a tab with an agent session of its own registers a chat scope, and
// from then on the same components show and drive that tab's conversation.
import {refTag} from '../../shared/types';
import type {ProjectView, Ref} from '../../shared/types';
import {api} from '../api';
import {admitImages, releaseImages, type PendingImage} from '../chatImages';
import {clog} from '../log';
import {playback} from '../playback';
import {onServerEvent, type SocketSlot} from './events';
import {emptyChat, errMsg, requireView, upsertMessage} from './helpers';
import type {ChatState, CommentDraft, Slice, StudioState, StudioTab} from './types';

declare module './events' {
  interface HandledEvents {
    'chat.message': true;
    'chat.cleared': true;
    agent: true;
  }
}

/** The texts the chat components show for one scope. */
export type ChatLabels = {
  /** Name in the chat header. */
  agentName: string;
  /** Tooltip of the New session button. */
  clearTitle: string;
  /** Composer placeholder while no reference is attached. */
  placeholder: string;
  /** Composer hint while there is nothing to talk to (the composer is then disabled); `notLoaded`
   * when left out. */
  disabledHint?: string;
  /** Title, text and suggestions of the empty conversation. */
  emptyTitle: string;
  emptyText: string;
  suggestions: string[];
  /** Shown in place of the conversation while there is nothing to talk to. */
  notLoaded: string;
  /** Label of Edit ▸ Undo. */
  undoLabel: string;
};

/** One conversation with an agent, as the chat components and the chat actions see it. */
export type ChatScope = {
  /** Chat events (chat.message, chat.cleared, agent) from this socket belong to this scope. */
  socket: SocketSlot;
  chat(s: StudioState): ChatState;
  /** The project the agent session belongs to; null = nothing to talk to (the chat is disabled). */
  project(s: StudioState): ProjectView | null;
  /** Changes this scope's conversation. */
  patch(fn: (c: ChatState) => ChatState): void;
  /** Posts a message. Reports a failure to the user and rejects, so the caller keeps the draft.
   * `images` stay the caller's: it takes them out of its input and gives their previews back. */
  send(input: {text: string; refs: Ref[]; source: 'chat' | 'comment'; images: readonly PendingImage[]}): Promise<void>;
  stop(): Promise<void>;
  clear(): Promise<void>;
  undo(): Promise<void>;
  labels: ChatLabels;
};

/** The open project's chat: what the Studio, Assets and Mastering tabs talk to. */
const PROJECT_LABELS: ChatLabels = {
  agentName: 'Agent',
  clearTitle: 'Start a fresh Claude session for this project',
  placeholder: 'Ask the agent to change the video…',
  disabledHint: 'Open a project to talk to the agent',
  emptyTitle: 'Direct the edit',
  emptyText:
    'The agent edits the scene code and the player updates live. Right-click a scene, a point in the video, or lasso a region to comment on exactly that moment — or just type below. Paste or drop an image into the message to show the agent what you mean.',
  suggestions: ['Tighten the timing of the selected scene', 'Make an alternative version of the selected scene', 'Check every scene for overlapping text'],
  notLoaded: 'No project open.',
  undoLabel: 'Undo last change',
};

const scopes = new Map<StudioTab, ChatScope>();
let projectScope: ChatScope | null = null;

const builtIn = (): ChatScope => {
  if (!projectScope) throw new Error('the chat of the open project is used before the store was created');
  return projectScope;
};

/**
 * Makes `scope` the chat of `tab`: while that tab is shown the chat panel, the comment card and
 * Edit ▸ Undo use it instead of the open project's chat. Register while the module loads, before
 * the page draws. Returns the unregister function.
 */
export function registerChatScope(tab: StudioTab, scope: ChatScope): () => void {
  if (scopes.has(tab)) clog('warn', 'chat', 'chat scope replaced', {tab});
  scopes.set(tab, scope);
  clog('debug', 'chat', 'chat scope registered', {tab, socket: scope.socket});
  return () => {
    if (scopes.get(tab) === scope) scopes.delete(tab);
  };
}

/** The scope of the current tab, else the open project's. */
export const chatTarget = (s: StudioState): ChatScope => scopes.get(s.tab) ?? builtIn();
/** The conversation the current tab shows. */
export const chatOf = (s: StudioState): ChatState => chatTarget(s).chat(s);
/** The project the current tab's agent session belongs to; null when there is nothing to talk to. */
export const chatProjectOf = (s: StudioState): ProjectView | null => chatTarget(s).project(s);

/** The scope whose conversation a socket's chat events belong to. */
const scopeOfSocket = (socket: SocketSlot): ChatScope | null => {
  if (socket === 'project') return builtIn();
  for (const scope of scopes.values()) if (scope.socket === socket) return scope;
  return null;
};

export type ChatSlice = {
  comment: CommentDraft | null;
  /** Refs attached to the chat composer ("Attach to chat" in the comment overlay). */
  composerRefs: Ref[];
  /** Text handed to the composer (from a comment card's "Attach to chat"); the composer appends it. */
  composerInsert: {text: string; n: number} | null;
  /** Images pasted or dropped into the composer, waiting for the message they go with. */
  composerImages: PendingImage[];
  /** The conversation with the open project's agent. */
  chat: ChatState;

  openComment(ref: Ref, anchor: {x: number; y: number}, design?: CommentDraft['design']): void;
  closeComment(): void;
  /** Adds a reference chip to the composer; `text` typed alongside it is appended to the draft. */
  attachRef(ref: Ref, text?: string): void;
  detachRef(index: number): void;
  /** Takes image files into the composer; what cannot be attached is said in a toast. */
  attachImages(files: File[]): void;
  /** Puts images that are already previews (a comment card's, a failed send's) into the composer. */
  restoreImages(images: readonly PendingImage[]): void;
  detachImage(id: string): void;
  /** Posts a chat message to the chat of the current tab. Toasts and rejects on failure so callers
   * can keep the draft. */
  sendChat(text: string, refs: Ref[], opts?: {source?: 'chat' | 'comment'; images?: readonly PendingImage[]}): Promise<void>;
  stopAgent(): Promise<void>;
  clearSession(): Promise<void>;
};

export const createChatSlice: Slice<ChatSlice> = (set, get) => {
  projectScope = {
    socket: 'project',
    chat: (s) => s.chat,
    project: (s) => s.view,
    patch: (fn) => set((s) => ({chat: fn(s.chat)})),

    send: async ({text, refs, source, images}) => {
      const v = get().view;
      if (!v) {
        clog('warn', 'store', 'sendChat ignored: no project open');
        throw new Error('no project open');
      }
      const id = v.project.id;
      const body = {text: text.trim(), refs, source, selectedSceneId: get().selectedSceneId, playheadFrame: playback.frame};
      if (!body.text && refs.length === 0 && images.length === 0) return;
      clog('info', 'store', 'sending chat message', {projectId: id, source, chars: body.text.length, refs: refs.map(refTag), images: images.length});
      try {
        const {message, unknownKeywords} = await api.sendChat(id, body, images.map((i) => i.file));
        const unknown = Array.isArray(unknownKeywords) ? unknownKeywords.filter((k) => typeof k === 'string' && k) : [];
        if (unknown.length) {
          const names = unknown.map((k) => `/${k}`).join(', ');
          clog('warn', 'store', 'message contained unknown keywords; sent as plain text', {projectId: id, source, unknown});
          get().pushToast('warn', `Unknown keyword${unknown.length === 1 ? '' : 's'} ${names} — sent as plain text.`);
        }
        if (message.meta?.keywords?.length) clog('debug', 'store', 'keywords resolved', {projectId: id, keywords: message.meta.keywords});
        const s = get();
        if (s.view?.project.id === id) {
          // Attached refs that went out with this message leave the composer.
          const composerRefs = s.composerRefs.filter((r) => !refs.includes(r));
          set({chat: {...s.chat, messages: upsertMessage(s.chat.messages, message)}, composerRefs});
        }
      } catch (e) {
        clog('error', 'store', 'sending chat message failed', {projectId: id}, e);
        get().pushToast('error', `Message not sent: ${errMsg(e)}`);
        throw e;
      }
    },

    stop: async () => {
      const v = requireView(get(), 'stopAgent');
      if (!v) return;
      try {
        await api.stopChat(v.project.id);
        clog('info', 'store', 'agent stop requested', {projectId: v.project.id});
      } catch (e) {
        clog('error', 'store', 'stopping the agent failed', {projectId: v.project.id}, e);
        get().pushToast('error', `Could not stop the agent: ${errMsg(e)}`);
      }
    },

    clear: async () => {
      const v = requireView(get(), 'clearSession');
      if (!v) return;
      try {
        await api.clearChat(v.project.id);
        const s = get();
        if (s.view?.project.id === v.project.id) set({chat: {...s.chat, sessionId: null, messages: [], loaded: true}});
        clog('info', 'store', 'chat session cleared', {projectId: v.project.id});
      } catch (e) {
        clog('error', 'store', 'clearing the chat session failed', {projectId: v.project.id}, e);
        get().pushToast('error', `Could not start a new session: ${errMsg(e)}`);
      }
    },

    undo: async () => {
      const v = requireView(get(), 'undo');
      if (!v) return;
      try {
        // The server announces the result to every tab of the project (a toast event).
        const {reverted} = await api.undo(v.project.id);
        clog('info', 'store', 'undo', {projectId: v.project.id, reverted});
      } catch (e) {
        clog('error', 'store', 'undo failed', {projectId: v.project.id}, e);
        get().pushToast('error', `Undo failed: ${errMsg(e)}`);
      }
    },

    labels: PROJECT_LABELS,
  };

  /** The scope a chat event is for; an event of a socket no scope claims is dropped. */
  const scopeFor = (socket: SocketSlot, type: string): ChatScope | null => {
    const scope = scopeOfSocket(socket);
    if (!scope) clog('debug', 'chat', 'chat event dropped: no chat scope claims its socket', {type, socket});
    return scope;
  };

  onServerEvent(
    'chat.message',
    (e, meta) => {
      scopeFor(meta.socket, e.type)?.patch((c) => ({...c, messages: upsertMessage(c.messages, e.message), loaded: true}));
    },
    'chat',
  );

  onServerEvent(
    'chat.cleared',
    (e, meta) => {
      const scope = scopeFor(meta.socket, e.type);
      if (!scope) return;
      clog('info', 'store', 'chat cleared by server', {sessionId: e.sessionId});
      scope.patch((c) => ({...c, sessionId: e.sessionId, messages: [], loaded: true}));
    },
    'chat',
  );

  onServerEvent(
    'agent',
    (e, meta) => {
      if (meta.socket === 'project') {
        // The open project mirrors the agent state in its view too: one update for both.
        const s = get();
        const v = s.view;
        set({
          chat: {...s.chat, busy: e.agent.busy, queue: e.agent.queue, sessionId: e.agent.sessionId},
          ...(v ? {view: {...v, agent: e.agent}} : {}),
        });
        return;
      }
      scopeFor(meta.socket, e.type)?.patch((c) => ({...c, busy: e.agent.busy, queue: e.agent.queue, sessionId: e.agent.sessionId}));
    },
    'chat',
  );

  return {
    comment: null,
    composerRefs: [],
    composerInsert: null,
    composerImages: [],
    chat: emptyChat(),

    openComment: (ref, anchor, design) => set({comment: design ? {ref, anchor, design} : {ref, anchor}}),
    closeComment: () => set({comment: null}),
    attachRef: (ref, text) =>
      set((s) => ({
        composerRefs: [...s.composerRefs, ref],
        composerInsert: text?.trim() ? {text: text.trim(), n: (s.composerInsert?.n ?? 0) + 1} : s.composerInsert,
      })),
    detachRef: (i) => set((s) => ({composerRefs: s.composerRefs.filter((_, k) => k !== i)})),
    attachImages: (files) => {
      const {images, refused} = admitImages(files, get().composerImages.length);
      if (images.length) set((s) => ({composerImages: [...s.composerImages, ...images]}));
      if (refused.length) get().pushToast('warn', refused.join(' '));
    },
    restoreImages: (images) => set((s) => ({composerImages: [...images.filter((i) => !s.composerImages.includes(i)), ...s.composerImages]})),
    detachImage: (id) => {
      releaseImages(get().composerImages.filter((i) => i.id === id));
      set((s) => ({composerImages: s.composerImages.filter((i) => i.id !== id)}));
    },

    sendChat: (text, refs, opts) => chatTarget(get()).send({text, refs, source: opts?.source ?? 'chat', images: opts?.images ?? []}),
    stopAgent: () => chatTarget(get()).stop(),
    clearSession: () => chatTarget(get()).clear(),
  };
};
