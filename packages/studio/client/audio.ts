// Audio state of the studio (zustand, beside the main store): the audio library every project
// shares, the open project's stored samples and folders, the mix as it is being edited, what is
// selected on the audio lanes, and the voiceover envelope the ducking curve is drawn from.
//
// The mix is edited through operations (shared/mixOps.ts). An edit shows at once: the page folds
// the operations that are not acknowledged yet over the server's mix. They are sent one request at
// a time; a control being dragged replaces its own unsent operation and is sent after a short
// pause, other edits go at once. The server's answer becomes the new base; a broadcast of an older
// project state (the socket can trail the HTTP answer) does not replace a newer acknowledged mix.
// Everything still waiting is sent before a save, before the project is left and before the page
// unloads, so a save never misses the last fader move.
import {useEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {create} from 'zustand';
import {newUid, sanitizeChain, type Item} from '@ensemble/fx';
import {
  MIX_LIMITS,
  VOICE_CHANNEL,
  backgroundChannels,
  channelTag,
  clipsOfSample,
  findChannel,
  mixOf,
  snapTime,
  type AudioMix,
  type ChannelId,
  type ClipId,
  type SampleId,
  type VideoFade,
} from '../shared/audioMix';
import {MIX_OPS_MAX, NEW_CHANNEL, coalesceKey, foldMixOps, newClipId, type ChannelPatch, type ClipPatch, type MixOp, type MixOpEnv} from '../shared/mixOps';
import {planMix, type MixPlan, type SampleInfo} from '../shared/mixPlan';
import {duckActive, duckGainCurve, type DuckParams} from '../shared/ducker';
import {AUDIO_LIMITS, parentFolder, type ProjectAudioView, type SampleView} from '../shared/projectAudio';
import type {AudioLibraryItem, ProjectView} from '../shared/types';
import type {TreeFolder} from './components/FolderTree/model';
import {ApiError} from './api';
import {audioApi} from './audioApi';
import {clog} from './log';
import {useStudio} from './store';
import {onBeforeLeave, onBeforeSave} from './store/project';

/** An operation waiting in the queue. `group`: operations that must reach the server in one
 * request (a channel added and the clips placed on it). */
export type PendingOp = {op: MixOp; key: string | null; sent: boolean; group?: number};
export type Pending = {projectId: string; ops: PendingOp[]};
/** The newest mix the server answered with, and the project's `updatedAt` it carries. */
export type Acked = {projectId: string; mix: AudioMix; updatedAt: string};
export type AudioStore = {projectId: string; view: ProjectAudioView};
/** What a sample drag between the audio list and the lanes carries. */
export type SampleDrag = {source: 'project'; ids: SampleId[]} | {source: 'library'; id: string};

/** Drag type of samples dragged out of the audio list (JSON of SampleDrag). */
export const SAMPLE_DRAG_MIME = 'application/x-studio-sample';
/** Drag type of a library item dragged onto the project's folders (the item id). */
export const LIBRARY_DRAG_MIME = 'application/x-studio-library-item';

type AudioState = {
  library: AudioLibraryItem[] | null;
  libraryError: string | null;
  /** Files being added to the library. */
  uploading: number;
  store: AudioStore | null;
  storeError: string | null;
  /** Files being imported into the open project. */
  importing: number;
  pending: Pending | null;
  acked: Acked | null;
  selectedClip: ClipId | null;
  selectedStrip: ChannelId | 'master';
  /** A clip or fader drag is in progress (the Tab toggle waits for it). */
  dragging: boolean;
  /** 'p:<sampleId>' or 'l:<libraryId>' while that file plays in the list. */
  listening: string | null;
  /** The project folder whose name field is open. */
  folderRenaming: string | null;
  /** The project sample whose name field is open. */
  sampleRenaming: SampleId | null;
  /** Voiceover block peaks (linear, `rate` per second) of the open project. */
  a1Env: {projectId: string; rate: number; peaks: Float32Array} | null;

  loadLibrary(): Promise<void>;
  removeFromLibrary(itemId: string): Promise<void>;
  /** Files into the open project's folder `folder` ('' = the top level); with no project open
   * they go to the library. Resolves with the samples that were added. */
  upload(files: File[], folder?: string): Promise<SampleView[]>;
  uploadToLibrary(files: File[]): Promise<void>;
  loadStore(): Promise<void>;
  addFromLibrary(libraryId: string, folder?: string): Promise<SampleView | null>;
  renameSample(id: SampleId, name: string): Promise<string | null>;
  moveSamples(ids: SampleId[], folder: string): Promise<void>;
  deleteSample(id: SampleId, removeClips: boolean): Promise<void>;
  /** Asks first (in use, unsaved), then deletes. */
  askDeleteSample(id: SampleId): Promise<void>;
  /** Makes a new folder inside `parent` and opens its name field. */
  newFolder(parent: string): Promise<void>;
  createFolder(path: string): Promise<boolean>;
  /** Resolves to a text to show under the name field, or null when renamed. */
  renameFolder(from: string, to: string): Promise<string | null>;
  deleteFolder(path: string, recursive: boolean): Promise<void>;
  /** Empty: deleted at once; otherwise asks first. */
  askDeleteFolder(path: string): Promise<void>;

  dispatch(op: MixOp | MixOp[]): void;
  flush(): Promise<void>;
  undoMix(): Promise<void>;
  addChannel(): void;
  removeChannel(id: ChannelId): void;
  /** Empty: deleted at once; otherwise asks first. */
  askRemoveChannel(id: ChannelId): Promise<void>;
  setChannel(id: ChannelId, patch: ChannelPatch): void;
  setFx(target: ChannelId | 'master', devices: Item[]): void;
  /** Samples back to back from `start` on `channel` (NEW_CHANNEL: a channel added for them). */
  placeClips(channel: ChannelId | typeof NEW_CHANNEL, samples: SampleId[], start: number): void;
  /** A library item copied into the project, then placed. */
  placeFromLibrary(channel: ChannelId | typeof NEW_CHANNEL, libraryId: string, start: number): Promise<void>;
  /** Desktop files imported into the project, then placed. */
  placeFiles(channel: ChannelId | typeof NEW_CHANNEL, files: File[], start: number): Promise<void>;
  setClip(id: ClipId, patch: ClipPatch): void;
  removeClip(id: ClipId): void;
  setDuck(patch: Partial<DuckParams>): void;
  setVideoFade(patch: Partial<VideoFade>): void;
  selectClip(id: ClipId | null): void;
  selectStrip(id: ChannelId | 'master'): void;
  setDragging(on: boolean): void;
  setFolderRenaming(path: string | null): void;
  setSampleRenaming(id: SampleId | null): void;
  toggleListen(key: string, url: string): void;
};

/** A coalescing operation waits this long for a newer one before it is sent. */
export const COALESCE_MS = 120;
/** How long the rendered project mix waits after the last change before it is asked for again. */
export const MIX_REFETCH_MS = 2000;

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const toast = (level: 'info' | 'warn' | 'error', text: string) => useStudio.getState().pushToast(level, text);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Refusals carry a server message the creator can act on; everything else is a lost request. */
const isRefusal = (e: unknown) => e instanceof ApiError && e.status >= 400 && e.status < 500;

// ---------------------------------------------------------------- pure parts

/**
 * The queue after `op` was added: it replaces the last operation when that one is unsent and sets
 * the same thing (same coalescing key), otherwise it is appended.
 */
export const queueOp = (ops: readonly PendingOp[], op: MixOp, group?: number): PendingOp[] => {
  const key = coalesceKey(op);
  const last = ops[ops.length - 1];
  const entry: PendingOp = group === undefined ? {op, key, sent: false} : {op, key, sent: false, group};
  if (key !== null && group === undefined && last && !last.sent && last.key === key && last.group === undefined) return [...ops.slice(0, -1), entry];
  return [...ops, entry];
};

/** The unsent operations that go in the next request: at most MIX_OPS_MAX, never part of a group. */
export const nextBatch = (ops: readonly PendingOp[]): PendingOp[] => {
  const unsent = ops.filter((o) => !o.sent);
  if (unsent.length <= MIX_OPS_MAX) return unsent;
  const g = unsent[MIX_OPS_MAX].group;
  let cut = MIX_OPS_MAX;
  if (g !== undefined) while (cut > 0 && unsent[cut - 1].group === g) cut--;
  if (cut > 0) return unsent.slice(0, cut);
  // One group larger than a request: it goes whole (and the server refuses it with its reason).
  let end = 0;
  while (end < unsent.length && unsent[end].group === g) end++;
  return unsent.slice(0, end);
};

/** The mix the server holds: an acknowledged mix newer than the view's project wins. */
export const serverMix = (view: ProjectView | null, acked: Acked | null): AudioMix | null => {
  if (!view) return null;
  if (acked && acked.projectId === view.project.id && acked.updatedAt > view.project.updatedAt) return acked.mix;
  return mixOf(view.project);
};

/** Start of every narration beat in seconds (null while the voiceover is not timed). */
export const beatStartsOf = (view: ProjectView): number[] | null => (view.clips.length ? view.clips.map((c) => snapTime(c.from / view.project.fps)) : null);

/** The environment the page folds operations in: the project's samples and beats. */
export const foldEnv = (view: ProjectView, audio: ProjectAudioView | null): MixOpEnv => ({
  samples: new Map((audio?.samples ?? []).map((s) => [s.id, {duration: s.duration}])),
  beatStarts: beatStartsOf(view),
  // Only reached by a clip placed without an id, which the page never sends.
  newClipId,
  sanitizeChain: (items) => sanitizeChain(items, {maxDevices: MIX_LIMITS.devicesPerChain}).items,
  newUid,
});

/** The mix the page shows: the server's with the operations still on their way folded over it. */
export const effectiveMix = (view: ProjectView | null, st: Pick<AudioState, 'pending' | 'acked' | 'store'>): AudioMix | null => {
  const base = serverMix(view, st.acked);
  if (!view || !base) return null;
  const pending = st.pending;
  if (!pending || pending.projectId !== view.project.id || !pending.ops.length) return base;
  const audio = st.store?.projectId === view.project.id ? st.store.view : null;
  const {mix, dropped} = foldMixOps(
    base,
    pending.ops.map((o) => o.op),
    foldEnv(view, audio),
  );
  if (dropped.length) clog('warn', 'audio', 'changes that no longer apply are left out of the shown mix', {projectId: view.project.id, dropped: dropped.map((i) => pending.ops[i].op.op)});
  return mix;
};

/** End of the video on the timeline (the voiceover's length until scenes are placed): every
 * fade-out reaches silence there and nothing sounds after it. */
export const mixEndOf = (view: ProjectView): number => {
  const video = view.totalFrames / view.project.fps;
  return video > 0 ? video : (view.project.audio?.duration ?? 0);
};

/** The stored samples as the mix plan needs them. */
export const sampleInfos = (audio: ProjectAudioView | null): Map<SampleId, SampleInfo> =>
  new Map((audio?.samples ?? []).map((s) => [s.id, {id: s.id, hash: s.hash, frames: s.frames, channels: s.channels, name: s.name, missing: s.missing}]));

/** The project's audio folders as the folder tree draws them: a folder's id is its path. */
export const folderTree = (folders: readonly string[]): TreeFolder[] =>
  folders.map((path) => ({id: path, name: path.includes('/') ? path.slice(path.lastIndexOf('/') + 1) : path, parent: path.includes('/') ? parentFolder(path) : null}));

/** The path of folder `name` inside `parent` ('' = the top level). */
export const joinFolder = (parent: string | null, name: string): string => (parent ? `${parent}/${name}` : name);

/** Samples in folder `path` or below it. */
export const samplesUnder = (audio: ProjectAudioView, path: string): SampleView[] => audio.samples.filter((s) => s.folder === path || s.folder.startsWith(`${path}/`));

/** A name for a new folder in `parent` that no folder there has yet. */
export const freeFolderName = (folders: readonly string[], parent: string): string => {
  const taken = new Set(folders.map((f) => f.toLowerCase()));
  for (let i = 1; ; i++) {
    const name = i === 1 ? 'New folder' : `New folder ${i}`;
    if (!taken.has(joinFolder(parent, name).toLowerCase())) return name;
  }
};

/** Placements of `samples` back to back from `start` (seconds on the sample grid). */
export const backToBack = (samples: readonly {id: SampleId; duration: number}[], start: number, channel: ChannelId | typeof NEW_CHANNEL, ids: () => ClipId = newClipId): MixOp[] => {
  let t = snapTime(Math.max(0, start));
  return samples.map((s) => {
    const op: MixOp = {op: 'clip.place', channel, clip: {id: ids(), sample: s.id, start: t}};
    t = snapTime(t + s.duration);
    return op;
  });
};

// ---------------------------------------------------------------- memoised views of the state

const memoMix: {inputs: unknown[]; out: AudioMix | null} = {inputs: [], out: null};
const sameInputs = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((v, i) => v === b[i]);

const mixFor = (view: ProjectView | null, st: Pick<AudioState, 'pending' | 'acked' | 'store'>): AudioMix | null => {
  const inputs = [view?.project.id, view?.project.audioMix, view?.project.updatedAt, view?.clips, st.pending, st.acked, st.store];
  if (!sameInputs(inputs, memoMix.inputs)) {
    memoMix.inputs = inputs;
    memoMix.out = effectiveMix(view, st);
  }
  return memoMix.out;
};

/** The mix as the lanes and faders show it now, outside React. */
export const currentMix = (): AudioMix | null => mixFor(useStudio.getState().view, useAudio.getState());

const memoPlan: {inputs: unknown[]; out: MixPlan | null} = {inputs: [], out: null};
const planFor = (view: ProjectView | null, mix: AudioMix | null, store: AudioStore | null): MixPlan | null => {
  const audio = view && store?.projectId === view.project.id ? store.view : null;
  const end = view ? mixEndOf(view) : 0;
  const inputs = [mix, audio, end];
  if (!sameInputs(inputs, memoPlan.inputs)) {
    memoPlan.inputs = inputs;
    try {
      memoPlan.out = view && mix ? planMix(mix, sampleInfos(audio), end) : null;
    } catch (e) {
      clog('error', 'audio', 'the mix plan could not be made; the page plays the voiceover alone', {projectId: view?.project.id}, e);
      memoPlan.out = null;
    }
  }
  return memoPlan.out;
};

/** The plan of the mix shown now (what the page plays), outside React. */
export const currentPlan = (): MixPlan | null => {
  const view = useStudio.getState().view;
  return planFor(view, currentMix(), useAudio.getState().store);
};

// ---------------------------------------------------------------- sending

let timer: ReturnType<typeof setTimeout> | null = null;
let inFlight: Promise<void> | null = null;
let groupSeq = 0;
let libraryLoad: Promise<void> | null = null;
let storeSeq = 0;
let listenEl: HTMLAudioElement | null = null;

const withoutEntries = (pending: Pending | null, entries: readonly PendingOp[]): Pending | null => {
  if (!pending) return null;
  const gone = new Set(entries);
  const ops = pending.ops.filter((o) => !gone.has(o));
  return ops.length === pending.ops.length ? pending : {...pending, ops};
};

/** Sends `entries` of `projectId` as one request; resolves with the failure, or null. */
const sendBatch = async (projectId: string, entries: PendingOp[]): Promise<unknown> => {
  const ops = entries.map((e) => e.op);
  const t0 = performance.now();
  clog('debug', 'audio', 'mix changes sent', {projectId, ops: ops.length, kinds: [...new Set(ops.map((o) => o.op))]});
  try {
    const out = await audioApi.ops(projectId, ops);
    const st = useAudio.getState();
    const keep = st.acked && st.acked.projectId === projectId && st.acked.updatedAt > out.updatedAt;
    useAudio.setState({pending: withoutEntries(st.pending, entries), ...(keep ? {} : {acked: {projectId, mix: out.mix, updatedAt: out.updatedAt}})});
    clog('debug', 'audio', 'mix changes acknowledged', {projectId, ops: ops.length, updatedAt: out.updatedAt, ms: Math.round(performance.now() - t0)});
    return null;
  } catch (e) {
    const st = useAudio.getState();
    useAudio.setState({pending: withoutEntries(st.pending, entries)});
    clog('warn', 'audio', 'mix changes not applied; the shown mix falls back to the server mix and the remaining changes', {projectId, ops: ops.map((o) => o.op), status: (e as ApiError)?.status, code: (e as ApiError)?.detail?.code, recovery: 'dropped'}, e);
    toast('error', `The audio change could not be saved: ${errMsg(e)}`);
    return e;
  }
};

/** Sends the next batch of the open project's queue when nothing is on its way. */
const pump = (): Promise<unknown> => {
  if (inFlight) return inFlight.then(() => null);
  const pending = useAudio.getState().pending;
  if (!pending) return Promise.resolve(null);
  const batch = nextBatch(pending.ops);
  if (!batch.length) return Promise.resolve(null);
  const marked = new Map(batch.map((o) => [o, {...o, sent: true}]));
  useAudio.setState({pending: {...pending, ops: pending.ops.map((o) => marked.get(o) ?? o)}});
  let failure: unknown = null;
  const run = sendBatch(pending.projectId, [...marked.values()]).then((err) => {
    failure = err;
  });
  inFlight = run.finally(() => {
    inFlight = null;
    // What arrived meanwhile goes next, unless a coalescing pause is still running.
    if (!timer && useAudio.getState().pending?.ops.some((o) => !o.sent)) void pump();
  });
  return inFlight.then(() => failure);
};

const kick = () => {
  const unsent = useAudio.getState().pending?.ops.filter((o) => !o.sent) ?? [];
  if (!unsent.length) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(
    () => {
      timer = null;
      void pump();
    },
    unsent.some((o) => o.key === null || o.group !== undefined) ? 0 : COALESCE_MS,
  );
};

const setStore = (projectId: string, view: ProjectAudioView) => {
  if (useStudio.getState().view?.project.id !== projectId) return;
  useAudio.setState({store: {projectId, view}, storeError: null});
};

const openProjectId = () => useStudio.getState().view?.project.id ?? null;

// ---------------------------------------------------------------- the store

export const useAudio = create<AudioState>()((set, get) => {
  const needProject = (what: string): string | null => {
    const id = openProjectId();
    if (!id) clog('warn', 'audio', `${what} ignored: no project open`);
    return id;
  };

  const sampleOf = (id: SampleId): SampleView | null => get().store?.view.samples.find((s) => s.id === id) ?? null;

  return {
    library: null,
    libraryError: null,
    uploading: 0,
    store: null,
    storeError: null,
    importing: 0,
    pending: null,
    acked: null,
    selectedClip: null,
    selectedStrip: VOICE_CHANNEL,
    dragging: false,
    listening: null,
    folderRenaming: null,
    sampleRenaming: null,
    a1Env: null,

    // ----- library -----

    loadLibrary: () =>
      (libraryLoad ??= (async () => {
        try {
          const library = await audioApi.library();
          set({library, libraryError: null});
          clog('debug', 'audio', 'audio library loaded', {items: library.length});
        } catch (e) {
          clog('error', 'audio', 'audio library could not be loaded', {}, e);
          set({libraryError: errMsg(e)});
        } finally {
          libraryLoad = null;
        }
      })()),

    removeFromLibrary: async (itemId) => {
      const name = get().library?.find((x) => x.id === itemId)?.name ?? itemId;
      try {
        const library = await audioApi.removeFromLibrary(itemId);
        set({library});
        if (get().listening === `l:${itemId}`) {
          listenEl?.pause();
          set({listening: null});
        }
        clog('info', 'audio', 'library item deleted', {itemId});
      } catch (e) {
        clog('error', 'audio', 'library item not deleted', {itemId}, e);
        toast('error', `Could not delete “${name}”: ${errMsg(e)}`);
      }
    },

    uploadToLibrary: async (files) => {
      if (!files.length) return;
      set({uploading: get().uploading + files.length});
      try {
        const out = await audioApi.uploadToLibrary(files);
        set({library: out.items, libraryError: null});
        if (out.failed.length) toast('warn', `Not added: ${out.failed.map((f) => `${f.name} (${f.error})`).join('; ')}`);
        if (out.added.length) toast('info', `Added ${plural(out.added.length, 'audio file')} to the library.`);
      } catch (e) {
        clog('error', 'audio', 'library upload failed', {files: files.length}, e);
        toast('error', `Upload failed: ${errMsg(e)}`);
      } finally {
        set({uploading: Math.max(0, get().uploading - files.length)});
      }
    },

    // ----- the project's stored audio -----

    upload: async (files, folder = '') => {
      if (!files.length) return [];
      const id = openProjectId();
      if (!id) {
        await get().uploadToLibrary(files);
        return [];
      }
      const added: SampleView[] = [];
      const failed: {name: string; error: string}[] = [];
      set({importing: get().importing + files.length});
      try {
        for (let i = 0; i < files.length; i += AUDIO_LIMITS.filesPerImport) {
          const out = await audioApi.importSamples(id, files.slice(i, i + AUDIO_LIMITS.filesPerImport), folder);
          added.push(...out.added);
          failed.push(...out.failed);
          setStore(id, out.audio);
        }
        clog('info', 'audio', 'audio imported into the project', {projectId: id, folder, added: added.length, failed: failed.length});
      } catch (e) {
        clog('error', 'audio', 'audio import failed', {projectId: id, folder, files: files.length, added: added.length}, e);
        toast('error', `Import failed: ${errMsg(e)}`);
      } finally {
        set({importing: Math.max(0, get().importing - files.length)});
      }
      if (failed.length) toast('warn', `Not imported: ${failed.map((f) => `${f.name} (${f.error})`).join('; ')}`);
      if (added.length) toast('info', `Imported ${plural(added.length, 'audio file')} into the project.`);
      return added;
    },

    loadStore: async () => {
      const id = openProjectId();
      const seq = ++storeSeq;
      if (!id) {
        set({store: null, storeError: null});
        return;
      }
      const t0 = performance.now();
      try {
        const view = await audioApi.view(id);
        if (seq !== storeSeq) return;
        setStore(id, view);
        clog('debug', 'audio', 'project audio loaded', {projectId: id, rev: view.rev, samples: view.samples.length, folders: view.folders.length, ms: Math.round(performance.now() - t0)});
      } catch (e) {
        if (seq !== storeSeq) return;
        clog('error', 'audio', 'project audio could not be loaded', {projectId: id}, e);
        set({storeError: errMsg(e)});
      }
    },

    addFromLibrary: async (libraryId, folder) => {
      const id = needProject('adding a library item');
      if (!id) return null;
      set({importing: get().importing + 1});
      try {
        const out = await audioApi.fromLibrary(id, libraryId, folder);
        clog('info', 'audio', 'library item added to the project', {projectId: id, libraryId, sample: out.sample.id, reused: out.reused});
        await get().loadStore();
        return out.sample;
      } catch (e) {
        clog('error', 'audio', 'library item not added to the project', {projectId: id, libraryId}, e);
        toast('error', `Could not add it to the project: ${errMsg(e)}`);
        return null;
      } finally {
        set({importing: Math.max(0, get().importing - 1)});
      }
    },

    renameSample: async (sampleId, name) => {
      const id = needProject('renaming a sample');
      if (!id) return 'No project is open.';
      try {
        const out = await audioApi.patchSample(id, sampleId, {name});
        const store = get().store;
        if (store?.projectId === id) set({store: {projectId: id, view: {...store.view, samples: store.view.samples.map((s) => (s.id === sampleId ? out.sample : s))}}});
        clog('info', 'audio', 'sample renamed', {projectId: id, sampleId});
        return null;
      } catch (e) {
        clog('warn', 'audio', 'sample not renamed', {projectId: id, sampleId}, e);
        return errMsg(e);
      }
    },

    moveSamples: async (ids, folder) => {
      const id = needProject('moving samples');
      if (!id) return;
      for (const sampleId of ids) {
        if (sampleOf(sampleId)?.folder === folder) continue;
        try {
          await audioApi.patchSample(id, sampleId, {folder});
        } catch (e) {
          clog('warn', 'audio', 'sample not moved', {projectId: id, sampleId, folder}, e);
          toast('error', `Could not move “${sampleOf(sampleId)?.name ?? sampleId}”: ${errMsg(e)}`);
          break;
        }
      }
      clog('info', 'audio', 'samples moved', {projectId: id, count: ids.length, folder});
      await get().loadStore();
    },

    deleteSample: async (sampleId, removeClips) => {
      const id = needProject('deleting a sample');
      if (!id) return;
      try {
        // The server removes the clips it knows of; it must know all of them.
        await get().flush();
        const out = await audioApi.deleteSample(id, sampleId, removeClips ? 'remove' : 'refuse');
        setStore(id, out.audio);
        if (get().listening === `p:${sampleId}`) {
          listenEl?.pause();
          set({listening: null});
        }
        clog('info', 'audio', 'sample deleted', {projectId: id, sampleId, removedClips: out.removedClips});
      } catch (e) {
        clog('warn', 'audio', 'sample not deleted', {projectId: id, sampleId}, e);
        toast('error', `Could not delete the sample: ${errMsg(e)}`);
      }
    },

    askDeleteSample: async (sampleId) => {
      const s = sampleOf(sampleId);
      if (!s) return;
      const mix = currentMix();
      const uses = mix ? clipsOfSample(mix, sampleId).length : s.uses;
      const back = s.unsaved ? 'It was added since the last save, so it cannot be brought back.' : 'Until you save, Discard brings it back.';
      const body = uses > 0 ? `It is used by ${plural(uses, 'clip')}, which ${uses === 1 ? 'is' : 'are'} removed from the timeline. ${back}` : back;
      const ok = await useStudio.getState().askConfirm({title: `Delete “${s.name}”?`, body, confirmLabel: 'Delete', danger: true});
      if (ok) await get().deleteSample(sampleId, true);
    },

    newFolder: async (parent) => {
      const store = get().store;
      if (!store) return;
      const path = joinFolder(parent, freeFolderName(store.view.folders, parent));
      if (await get().createFolder(path)) set({folderRenaming: path});
    },

    createFolder: async (path) => {
      const id = needProject('creating a folder');
      if (!id) return false;
      try {
        const out = await audioApi.createFolder(id, path);
        setStore(id, out.audio);
        clog('info', 'audio', 'audio folder created', {projectId: id, path});
        return true;
      } catch (e) {
        clog('warn', 'audio', 'audio folder not created', {projectId: id, path}, e);
        toast('error', `Could not create the folder: ${errMsg(e)}`);
        return false;
      }
    },

    renameFolder: async (from, to) => {
      const id = needProject('renaming a folder');
      if (!id) return 'No project is open.';
      if (from === to) return null;
      try {
        const out = await audioApi.renameFolder(id, from, to);
        setStore(id, out.audio);
        clog('info', 'audio', 'audio folder renamed', {projectId: id, from, to});
        return null;
      } catch (e) {
        clog('warn', 'audio', 'audio folder not renamed', {projectId: id, from, to}, e);
        return errMsg(e);
      }
    },

    deleteFolder: async (path, recursive) => {
      const id = needProject('deleting a folder');
      if (!id) return;
      try {
        if (recursive) await get().flush();
        const out = await audioApi.deleteFolder(id, path, recursive);
        setStore(id, out.audio);
        clog('info', 'audio', 'audio folder deleted', {projectId: id, path, recursive, removedSamples: out.removedSamples, removedClips: out.removedClips});
      } catch (e) {
        clog('warn', 'audio', 'audio folder not deleted', {projectId: id, path, recursive}, e);
        toast('error', `Could not delete the folder: ${errMsg(e)}`);
      }
    },

    askDeleteFolder: async (path) => {
      const store = get().store;
      if (!store) return;
      const inside = samplesUnder(store.view, path);
      const subfolders = store.view.folders.filter((f) => f.startsWith(`${path}/`));
      if (!inside.length && !subfolders.length) {
        await get().deleteFolder(path, false);
        return;
      }
      const name = path.includes('/') ? path.slice(path.lastIndexOf('/') + 1) : path;
      const mix = currentMix();
      const clips = mix ? inside.reduce((n, s) => n + clipsOfSample(mix, s.id).length, 0) : 0;
      const title = inside.length ? `Delete the folder “${name}” and its ${plural(inside.length, 'sample')}?` : `Delete the folder “${name}” and the folders in it?`;
      const back = 'Until you save, Discard brings back what was saved.';
      const body = clips ? `${plural(clips, 'clip')} that use${clips === 1 ? 's' : ''} them ${clips === 1 ? 'is' : 'are'} removed from the timeline. ${back}` : back;
      const ok = await useStudio.getState().askConfirm({title, body, confirmLabel: 'Delete folder', danger: true});
      if (ok) await get().deleteFolder(path, true);
    },

    // ----- the mix -----

    dispatch: (input) => {
      const id = needProject('mix change');
      if (!id) return;
      const ops = Array.isArray(input) ? input : [input];
      if (!ops.length) return;
      const group = ops.length > 1 ? ++groupSeq : undefined;
      const cur = get().pending;
      let queue = cur && cur.projectId === id ? cur.ops : [];
      for (const op of ops) queue = queueOp(queue, op, group);
      set({pending: {projectId: id, ops: queue}});
      kick();
    },

    flush: async () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      let lost: unknown = null;
      // Bounded: every round sends or waits for one request.
      for (let round = 0; round < 1000; round++) {
        if (inFlight) {
          await inFlight;
          continue;
        }
        const pending = get().pending;
        if (!pending || !pending.ops.some((o) => !o.sent)) break;
        const err = await pump();
        if (err && !isRefusal(err)) lost = err;
      }
      // A refused change was answered (the shown mix is the server's again); a lost one leaves the
      // server behind the page, so whoever waits (a save) must not go on as if it had arrived.
      if (lost) throw lost;
    },

    undoMix: async () => {
      const id = needProject('undo of a mix change');
      if (!id) return;
      try {
        await get().flush();
        const out = await audioApi.undo(id);
        set({acked: {projectId: id, mix: out.mix, updatedAt: out.updatedAt}});
        setStore(id, out.audio);
        clog('info', 'audio', 'mix change taken back', {projectId: id, left: out.undo, restoredSamples: out.restoredSamples.length});
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) {
          clog('debug', 'audio', 'nothing in the mix to take back', {projectId: id});
          toast('info', 'There is no mix change to take back.');
          return;
        }
        clog('error', 'audio', 'mix change not taken back', {projectId: id}, e);
        toast('error', `The mix change could not be taken back: ${errMsg(e)}`);
      }
    },

    addChannel: () => {
      const mix = currentMix();
      if (mix && backgroundChannels(mix).length >= MIX_LIMITS.backgrounds) {
        toast('warn', `A project can have at most ${MIX_LIMITS.backgrounds} background channels.`);
        return;
      }
      get().dispatch({op: 'channel.add'});
    },

    removeChannel: (id) => {
      if (id === VOICE_CHANNEL) return;
      if (get().selectedStrip === id) set({selectedStrip: VOICE_CHANNEL});
      get().dispatch({op: 'channel.remove', channel: id});
    },

    askRemoveChannel: async (id) => {
      const mix = currentMix();
      const ch = mix ? findChannel(mix, id) : null;
      if (!mix || !ch || id === VOICE_CHANNEL) return;
      if (!ch.clips.length) {
        get().removeChannel(id);
        return;
      }
      const ok = await useStudio.getState().askConfirm({
        title: `Delete ${channelTag(mix, id)} Background?`,
        body: `Its ${plural(ch.clips.length, 'clip')} ${ch.clips.length === 1 ? 'is' : 'are'} removed from the timeline. Their samples stay in the project.`,
        confirmLabel: 'Delete channel',
        danger: true,
      });
      if (ok) get().removeChannel(id);
    },

    setChannel: (id, patch) => get().dispatch({op: 'channel.set', channel: id, patch}),
    setFx: (target, devices) => get().dispatch({op: 'fx.set', target, devices}),

    placeClips: (channel, samples, start) => {
      const audio = get().store?.view;
      if (!audio) {
        clog('warn', 'audio', 'clips not placed: the project audio is not loaded', {samples: samples.length});
        return;
      }
      if (channel === VOICE_CHANNEL) {
        toast('warn', 'The voiceover channel cannot hold clips.');
        return;
      }
      const mix = currentMix();
      if (channel === NEW_CHANNEL && mix && backgroundChannels(mix).length >= MIX_LIMITS.backgrounds) {
        toast('warn', `A project can have at most ${MIX_LIMITS.backgrounds} background channels.`);
        return;
      }
      const byId = new Map(audio.samples.map((s) => [s.id, s]));
      const list = samples.map((id) => byId.get(id)).filter((s): s is SampleView => !!s);
      if (!list.length) return;
      const ops = backToBack(list, start, channel);
      get().dispatch(channel === NEW_CHANNEL ? [{op: 'channel.add'}, ...ops] : ops);
      clog('info', 'audio', 'clips placed', {channel, count: ops.length, start: snapTime(Math.max(0, start))});
    },

    placeFromLibrary: async (channel, libraryId, start) => {
      const sample = await get().addFromLibrary(libraryId);
      if (sample) get().placeClips(channel, [sample.id], start);
    },

    placeFiles: async (channel, files, start) => {
      const added = await get().upload(files, '');
      if (added.length)
        get().placeClips(
          channel,
          added.map((s) => s.id),
          start,
        );
    },

    setClip: (id, patch) => get().dispatch({op: 'clip.set', clip: id, patch}),

    removeClip: (id) => {
      if (get().selectedClip === id) set({selectedClip: null});
      get().dispatch({op: 'clip.remove', clip: id});
    },

    setDuck: (patch) => get().dispatch({op: 'duck.set', patch}),
    setVideoFade: (patch) => get().dispatch({op: 'video.set', patch}),

    selectClip: (id) => set({selectedClip: id}),
    selectStrip: (id) => set({selectedStrip: id}),
    setDragging: (on) => {
      if (get().dragging !== on) set({dragging: on});
    },
    setFolderRenaming: (path) => set({folderRenaming: path}),
    setSampleRenaming: (id) => set({sampleRenaming: id}),

    toggleListen: (key, url) => {
      if (get().listening === key) {
        listenEl?.pause();
        set({listening: null});
        return;
      }
      if (!listenEl) {
        listenEl = new Audio();
        listenEl.addEventListener('ended', () => set({listening: null}));
        listenEl.addEventListener('error', () => {
          clog('warn', 'audio', 'audio file could not be played in the list', {src: listenEl?.src, code: listenEl?.error?.code});
          set({listening: null});
        });
      }
      listenEl.src = url;
      set({listening: key});
      listenEl.play().catch((e) => {
        clog('warn', 'audio', 'listening refused by the browser', {key}, e);
        if (get().listening === key) set({listening: null});
      });
    },
  };
});

// ---------------------------------------------------------------- hooks

export const useMix = (): AudioMix | null => {
  const view = useStudio((s) => s.view);
  const pending = useAudio((s) => s.pending);
  const acked = useAudio((s) => s.acked);
  const store = useAudio((s) => s.store);
  return mixFor(view, {pending, acked, store});
};

/** The open project's stored samples by id. */
export const useSamples = (): ReadonlyMap<SampleId, SampleView> => {
  const audio = useAudio((s) => s.store?.view);
  return useMemo(() => new Map((audio?.samples ?? []).map((s) => [s.id, s])), [audio]);
};

/** The plan of the mix shown now. */
export const usePlan = (): MixPlan | null => {
  const view = useStudio((s) => s.view);
  const mix = useMix();
  const store = useAudio((s) => s.store);
  return planFor(view, mix, store);
};

// ----- waveforms of samples, fetched once per content hash

export type Peaks = {rate: number; peaks: Float32Array};
const peakCache = new Map<string, Peaks | 'loading' | 'failed'>();
const peakSubs = new Set<() => void>();
let peakVersion = 0;

/** Decodes the server's waveform bytes (−0.5 dB per step below full scale, 255 = silence). */
export const decodePeaks = (b64: string): Float32Array => {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return Float32Array.from(bytes, (b) => (b >= 255 ? 0 : 10 ** (-b / 40)));
};

/** The waveform of a sample's content when it is loaded; asks for it otherwise. */
export const peaksOf = (projectId: string | null, sample: Pick<SampleView, 'id' | 'hash'> | undefined): Peaks | null => {
  if (!sample) return null;
  const hit = peakCache.get(sample.hash);
  if (typeof hit === 'object') return hit;
  if (hit || !projectId) return null;
  peakCache.set(sample.hash, 'loading');
  audioApi.peaks(projectId, sample.id, sample.hash).then(
    (r) => {
      peakCache.set(sample.hash, {rate: r.rate, peaks: decodePeaks(r.data)});
      peakVersion++;
      peakSubs.forEach((fn) => fn());
    },
    (e) => {
      peakCache.set(sample.hash, 'failed');
      clog('warn', 'audio', 'waveform of a sample unavailable; its clips are drawn without one', {projectId, sampleId: sample.id}, e);
      // Asked again after a while: the sample may have been in the middle of being replaced.
      setTimeout(() => peakCache.get(sample.hash) === 'failed' && peakCache.delete(sample.hash), 10_000);
    },
  );
  return null;
};

/** Calls `fn` whenever a waveform arrives. */
export const onPeaks = (fn: () => void): (() => void) => {
  peakSubs.add(fn);
  return () => void peakSubs.delete(fn);
};

export const usePeaks = (sample: SampleView | undefined): Peaks | null => {
  const projectId = useAudio((s) => s.store?.projectId ?? null);
  useSyncExternalStore(onPeaks, () => peakVersion, () => peakVersion);
  return peaksOf(projectId, sample);
};

// ----- the rendered project mix (fallback player, Short previews)

/**
 * URL of the rendered project mix (every channel as the export carries it), asked for again
 * `MIX_REFETCH_MS` after the server's mix, the stored audio or the video length last changed:
 * rendering is a whole pass over the video, so it does not run for every fader step. Until the
 * first one is ready the result is null; afterwards the last one plays until a newer one is there.
 */
export const useProjectMixUrl = (view: ProjectView | null, enabled: boolean): string | null => {
  const acked = useAudio((s) => s.acked);
  const id = view?.project.id ?? null;
  const hasAudio = !!view?.project.audio;
  const base = serverMix(view, acked);
  const sig = useMemo(
    () => (view?.project.audio ? JSON.stringify({audio: view.project.audio, mix: base, rev: view.audioRev ?? 0, frames: view.totalFrames}) : ''),
    [view?.project.audio, base, view?.audioRev, view?.totalFrames], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const [got, setGot] = useState<{projectId: string; sig: string; url: string} | null>(null);
  const first = useRef(true);
  useEffect(() => {
    if (!id || !enabled || !hasAudio) return;
    let cancelled = false;
    const delay = first.current ? 0 : MIX_REFETCH_MS;
    first.current = false;
    const t = setTimeout(() => {
      const t0 = performance.now();
      audioApi.projectMix(id).then(
        (r) => {
          if (cancelled) return;
          clog('debug', 'audio', 'project mix ready', {projectId: id, key: r.mix?.key ?? null, missing: r.mix?.missing.length ?? 0, ms: Math.round(performance.now() - t0)});
          setGot(r.mix ? {projectId: id, sig, url: r.mix.url} : null);
        },
        (e) => {
          if (!cancelled) clog('warn', 'audio', 'project mix unavailable; the bare voiceover plays instead', {projectId: id}, e);
        },
      );
    }, delay);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [id, sig, enabled, hasAudio]);
  return got && got.projectId === id ? got.url : null;
};

// ----- ducking curve

/** Fetches the voiceover envelope once ducking is on for a project with a voiceover. */
let envKey = '';
let envSeq = 0;
const refreshEnvelope = (view: ProjectView | null) => {
  const audio = view?.project.audio;
  const on = !!view && !!audio && duckActive(currentMix()?.duck);
  const key = on ? `${view!.project.id}|${audio!.file}|${audio!.duration}` : envKey;
  if (!on || key === envKey) return;
  envKey = key;
  const seq = ++envSeq;
  const projectId = view!.project.id;
  const t0 = performance.now();
  audioApi.a1Envelope(projectId).then(
    (r) => {
      if (seq !== envSeq) return;
      useAudio.setState({a1Env: {projectId, rate: r.rate, peaks: decodePeaks(r.data)}});
      clog('debug', 'audio', 'voiceover envelope loaded', {projectId, rate: r.rate, ms: Math.round(performance.now() - t0)});
    },
    (e) => {
      if (seq !== envSeq) return;
      envKey = ''; // asked again on the next change
      clog('warn', 'audio', 'voiceover envelope unavailable; the ducking curve is not drawn (playback and exports still duck)', {projectId}, e);
    },
  );
};

/** The duck gain over time (per envelope block) of the open project; null when off or not loaded. */
export const duckCurveOf = (() => {
  let memo: {peaks: Float32Array; key: string; gains: Float32Array} | null = null;
  return (env: AudioState['a1Env'], duck: DuckParams | undefined, projectId: string | undefined): {rate: number; gains: Float32Array} | null => {
    if (!env || !duck || env.projectId !== projectId || !duckActive(duck)) return null;
    const key = JSON.stringify(duck);
    if (!memo || memo.peaks !== env.peaks || memo.key !== key) memo = {peaks: env.peaks, key, gains: duckGainCurve(env.peaks, env.rate, duck)};
    return {rate: env.rate, gains: memo.gains};
  };
})();

/** Duck gain at timeline time `t` from a curve (1 outside it). */
export const duckGainAt = (c: {rate: number; gains: Float32Array} | null, t: number): number => {
  if (!c || t < 0) return 1;
  const k = Math.floor(t * c.rate);
  return k < c.gains.length ? c.gains[k] : 1;
};

/** Current duck curve of the open project, outside React. */
export const currentDuckCurve = () => {
  const view = useStudio.getState().view;
  return duckCurveOf(useAudio.getState().a1Env, currentMix()?.duck, view?.project.id);
};

export const useDuckCurve = () => {
  const mix = useMix();
  const env = useAudio((s) => s.a1Env);
  const projectId = useStudio((s) => s.view?.project.id);
  const duck = mix?.duck;
  return useMemo(() => duckCurveOf(env, duck, projectId), [env, duck, projectId]);
};

// ---------------------------------------------------------------- following the project

let lastProject: string | null = null;
useStudio.subscribe((s, prev) => {
  const id = s.view?.project.id ?? null;
  if (id !== lastProject) {
    lastProject = id;
    const old = useAudio.getState().pending;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    // Changes made in the project that was open go out now, after whatever is on its way.
    const leftover = old && old.projectId !== id ? old.ops.filter((o) => !o.sent) : [];
    if (old && leftover.length) {
      const before = inFlight ?? Promise.resolve();
      inFlight = before.then(() => sendBatch(old.projectId, leftover)).then(() => undefined);
      clog('debug', 'audio', 'changes of the project left behind are sent', {projectId: old.projectId, ops: leftover.length});
    }
    envKey = '';
    useAudio.setState({pending: null, acked: null, store: null, storeError: null, selectedClip: null, selectedStrip: VOICE_CHANNEL, folderRenaming: null, sampleRenaming: null, a1Env: null});
    if (id) void useAudio.getState().loadStore();
  } else if (s.view && s.view.audioRev !== prev.view?.audioRev && s.view.audioRev !== useAudio.getState().store?.view.rev) {
    void useAudio.getState().loadStore();
  }
  if (s.view !== prev.view) refreshEnvelope(s.view);
});
// Turning ducking on (an edit) also needs the envelope.
useAudio.subscribe((st, prev) => {
  if (st.pending !== prev.pending || st.acked !== prev.acked) refreshEnvelope(useStudio.getState().view);
});

// The library is fetched when the sidebar's Audio tab is shown.
useStudio.subscribe((s, p) => {
  if (s.sideTab === 'audio' && p.sideTab !== 'audio') void useAudio.getState().loadLibrary();
});
if (useStudio.getState().sideTab === 'audio') void useAudio.getState().loadLibrary();

// Saving waits for every change still on its way; leaving the project does too (the unsaved
// prompt and Discard then see the server's state, which is the shown one).
onBeforeSave(() => useAudio.getState().flush());
onBeforeLeave(async (reason) => {
  try {
    await useAudio.getState().flush();
  } catch (e) {
    clog('warn', 'audio', 'changes could not be sent before leaving the project', {reason}, e);
  }
  return null;
});

// A page that unloads cannot wait for an answer; what is still unsent goes out as a keepalive
// request, so the server's unsaved state matches what was on screen.
(globalThis as {addEventListener?: (type: string, fn: () => void) => void}).addEventListener?.('beforeunload', () => {
  const pending = useAudio.getState().pending;
  const unsent = pending?.ops.filter((o) => !o.sent) ?? [];
  if (!pending || !unsent.length) return;
  try {
    void fetch(audioApi.opsUrl(pending.projectId), {method: 'POST', keepalive: true, headers: {'content-type': 'application/json'}, body: JSON.stringify({ops: unsent.map((o) => o.op)})});
    clog('info', 'audio', 'unsent mix changes sent as the page unloads', {projectId: pending.projectId, ops: unsent.length});
  } catch (e) {
    clog('error', 'audio', 'unsent mix changes lost as the page unloads', {projectId: pending.projectId, ops: unsent.length}, e);
  }
});
