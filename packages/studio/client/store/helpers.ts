// Helpers shared by the store's slices: pure functions over the mirrored project state, plus the
// small conveniences every slice uses. Nothing here reads or writes the store.
import type {AssetKind, ChatMessage, ProjectView, PromoView, SceneId} from '../../shared/types';
import {clog} from '../log';
import {isKernelScene, isPastGate} from '../review';
import type {Overlay} from './dialogs';
import type {AssetSel, ChatState} from './types';

/** Peaks requested for the audio channel; enough for sharp drawing at high zoom. */
export const WAVEFORM_BUCKETS = 4000;

export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const emptyChat = (): ChatState => ({sessionId: null, messages: [], busy: false, queue: 0, loaded: false});

/** The open project for an action that needs one; logs and returns null when there is none. */
export const requireView = (s: {view: ProjectView | null}, action: string): ProjectView | null => {
  if (!s.view) clog('warn', 'store', `${action} ignored: no project open`);
  return s.view;
};

/** Keeps the shown asset while it exists; otherwise falls back to the newest Short, then thumbnail. */
export const keepAssetSel = (sel: AssetSel | null, promo: PromoView): AssetSel | null => {
  const list = (k: AssetKind) => (k === 'short' ? promo.shorts : promo.thumbnails);
  if (sel && list(sel.kind).some((a) => a.id === sel.id)) return sel;
  const pick = [...promo.shorts].reverse()[0] ?? [...promo.thumbnails].reverse()[0];
  if (sel) clog('info', 'store', 'shown asset is gone; showing another', {gone: sel.id, now: pick?.id ?? null});
  return pick ? {kind: pick.kind, id: pick.id, n: (sel?.n ?? 0) + 1} : null;
};

/** First scene in slot order, else the first library scene. The cast sheet scene is never picked
 * on its own: while it is the only scene, the viewer shows the cast sheet image instead. */
export const firstPlacedScene = (view: ProjectView | null): SceneId | null => {
  if (!view) return null;
  const placed = [...view.clips].sort((a, b) => a.slot - b.slot).find((c) => c.sceneId && view.project.scenes.some((s) => s.id === c.sceneId));
  return placed?.sceneId ?? view.project.scenes.find((s) => !isKernelScene(s.id))?.id ?? null;
};

export const hasWrittenScenes = (view: ProjectView | null) => !!view?.project.scenes.some((s) => !isKernelScene(s.id));

/** Which overlay a freshly opened project needs, from its build state. */
export const overlayForView = (view: ProjectView): Overlay => {
  const b = view.project.build;
  const placed = view.clips.some((c) => c.sceneId);
  // Past the review gate the editor stays usable while the scenes are written.
  if (isPastGate(b)) return null;
  if (b.state === 'running') return 'building';
  // A failed or never-started build with nothing to edit: show the build card (Retry / Back).
  if (b.state === 'failed' && !placed) return 'building';
  if (b.state === 'none' && view.project.scenes.length === 0 && view.project.audio) return 'building';
  return null;
};

const isTerminal = (m: ChatMessage) => m.status === 'done' || m.status === 'error' || m.status === 'stopped';

/** Merges a fetched transcript with live messages received over the socket (upsert by id). */
export const mergeHistory = (current: ChatMessage[], history: ChatMessage[]): ChatMessage[] => {
  const live = new Map(current.map((m) => [m.id, m]));
  const out = history.map((h) => {
    const c = live.get(h.id);
    live.delete(h.id);
    return c && !isTerminal(h) ? c : h;
  });
  for (const m of live.values()) out.push(m);
  return out.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
};

export const upsertMessage = (messages: ChatMessage[], m: ChatMessage): ChatMessage[] => {
  const i = messages.findIndex((k) => k.id === m.id);
  if (i < 0) return [...messages, m];
  const next = messages.slice();
  next[i] = m;
  return next;
};

/** Identity of what the voice timings were computed for: a change means they must be refetched. */
export const clipsKey = (v: ProjectView) => `${v.totalFrames}|${v.clips.map((c) => `${c.beat}:${c.from}:${c.frames}`).join(',')}`;
/** Identity of the project's voiceover file: a change means the waveform must be refetched. */
export const audioKey = (v: ProjectView) => (v.project.audio ? `${v.project.audio.file}|${v.project.audio.duration}` : '');

/** Scene id whose clip contains global `frame`, or null. */
export const sceneAtFrame = (view: ProjectView | null, frame: number): SceneId | null => {
  if (!view) return null;
  const c = view.clips.find((k) => frame >= k.from && frame < k.from + k.frames);
  return c?.sceneId ?? null;
};
