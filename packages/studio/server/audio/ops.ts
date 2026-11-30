// The audio operations of a project: the only code that writes its mix (`audioMix` in
// project.json) and its stored audio. The routes, the agents' tools and the voiceover replacement
// all go through the functions here, so every change is checked the same way, logged the same way
// and can be taken back the same way.
//
// Locking: every function runs under the project's audio lock (store.ts). A mix write happens
// inside it through `updateProject`, the project's own write chain, so the order is always audio
// lock first, project chain second. The slow part of an import runs before the lock is taken.
// When a sample and clips change together the order keeps a reader from seeing a clip without its
// sample: sample then clip for an import, clips then sample for a deletion.
//
// What a reader of the project learns: a mix write is a project update like any other (open pages
// get the new view); a change to the stored audio moves the view's `audioRev`, on which pages
// fetch the audio list again. Nothing is announced to the render queue: no picture depends on
// the audio.
//
// Taking back: each project keeps the mixes its last changes replaced, newest last, together with
// the samples a change deleted (their files wait in the store's trash). `undoMix` puts the newest
// one back. The list is cut at UNDO_MAX, has no "redo", and ends with the next Save or Discard:
// both empty the trash, and after either the earlier states are no longer what "before" means.
// It also ends with a change made by the system itself (clips following a narration that was
// timed anew): that is not an edit of the creator's, and the mixes before it belong to the old
// timing.
import {newUid, sanitizeChain, type Item} from '@ensemble/fx';
import fs from 'node:fs/promises';
import {MIX_LIMITS, backgroundChannels, clipsOfSample, findClip, mixOf, mixProblem, snapTime, storedMixProblem, type AudioMix, type ChannelId, type MixClip, type VideoFade} from '../../shared/audioMix';
import type {DuckParams} from '../../shared/ducker';
import {MIX_OPS_MAX, MixOpError, applyMixOps as applyOps, coalesceKey, newClipId, type ChannelPatch, type ClipInput, type ClipPatch, type MixOp, type MixOpEnv, type OpResult} from '../../shared/mixOps';
import {sampleNameOf, type ClipId, type ProjectAudioView, type SampleEntry, type SampleId, type SampleOrigin} from '../../shared/projectAudio';
import type {Project, VoiceTimings} from '../../shared/types';
import {log} from '../log';
import {StudioError, refuseVerse} from '../projects/errors';
import {broadcastView, loadProject, loadVoiceTimeline, projectDir, readTimings, resolveClips, updateProject} from '../projects/store';
import {libraryFile} from './library';
import {audioEpoch, audioError, discardPrepared, dropScratchFile, newScratchFile, onForgetAudio, prepareSample, withAudio, type AudioStore} from './store';

export {mixOf} from '../../shared/audioMix';

/** Who asks for a change, and the trace id its log lines carry. */
export type OpContext = {by: 'user' | 'agent' | 'system'; trace: string};

/** A mix after a write. `updatedAt` is the project's time stamp of that write: a page that holds
 * a newer one ignores a view that carries an older one. */
export type MixWritten = {mix: AudioMix; results: OpResult[]; updatedAt: string};

const NO_AUDIO = 'has no audio of its own';

// ---------------------------------------------------------------- taking back

/** Steps that can be taken back, per project. */
export const UNDO_MAX = 100;
/** Changes of one control that follow each other this closely are one step (a fader being dragged). */
const UNDO_JOIN_MS = 1500;

type UndoStep = {
  /** The mix the change replaced; `absent`: the project had none stored (defaults). */
  mix: AudioMix;
  absent: boolean;
  /** Samples the change deleted. */
  samples: SampleEntry[];
  key: string | null;
  at: number;
};
/** `last`: the mix as the newest step left it. A mix that is something else was changed by other
 * means (a version of the project put back), and the steps no longer lead anywhere. */
type UndoStack = {epoch: number; steps: UndoStep[]; last: string};

const undoStacks = new Map<string, UndoStack>();
onForgetAudio((dir) => void undoStacks.delete(dir));

const stackOf = (dir: string): UndoStack => {
  const epoch = audioEpoch(dir);
  let s = undoStacks.get(dir);
  if (!s || s.epoch !== epoch) {
    s = {epoch, steps: [], last: ''};
    undoStacks.set(dir, s);
  }
  return s;
};

const remember = (dir: string, by: OpContext['by'], step: Omit<UndoStep, 'at'>, after: AudioMix): void => {
  const stack = stackOf(dir);
  if (by === 'system') {
    if (stack.steps.length) log('debug', 'audio.ops', 'a change by the system ends the steps that could be taken back', {dir, steps: stack.steps.length});
    stack.steps = [];
    stack.last = JSON.stringify(after);
    return;
  }
  const now = Date.now();
  const before = JSON.stringify(step.mix);
  if (stack.steps.length && stack.last !== before) {
    log('warn', 'audio.ops', 'the mix was changed by other means; the steps that could be taken back are dropped', {dir, steps: stack.steps.length});
    stack.steps = [];
  }
  const top = stack.steps[stack.steps.length - 1];
  const joins = !!top && !!step.key && top.key === step.key && !step.samples.length && now - top.at < UNDO_JOIN_MS;
  if (joins) top.at = now;
  else {
    stack.steps.push({...step, at: now});
    if (stack.steps.length > UNDO_MAX) stack.steps.splice(0, stack.steps.length - UNDO_MAX);
  }
  stack.last = JSON.stringify(after);
};

// ---------------------------------------------------------------- the mix writer

const refusal = (e: MixOpError): StudioError => Object.assign(new StudioError(e.status, e.message), {code: e.code, index: e.index});

/** Start of every narration beat in seconds, or null while the voiceover is not timed. */
const beatStartsOf = (project: Project, timings: VoiceTimings | null): number[] | null => {
  if (!timings || !timings.beats.length) return null;
  try {
    const {clips} = resolveClips(project, timings);
    return clips.length ? clips.map((c) => snapTime(c.from / project.fps)) : null;
  } catch (e) {
    log('error', 'audio.ops', 'the starts of the narration beats could not be worked out; clips are placed without an anchor', {projectId: project.id}, e);
    return null;
  }
};

const timingsOf = async (projectId: string): Promise<VoiceTimings | null> => {
  const timings = await readTimings(projectId);
  if (!timings) return null;
  try {
    await loadVoiceTimeline();
  } catch (e) {
    log('error', 'audio.ops', 'the voice timeline is not available; clips are placed without an anchor', {projectId}, e);
    return null;
  }
  return timings;
};

type Change = (mix: AudioMix, env: MixOpEnv) => {mix: AudioMix; results: OpResult[]};
type Written = MixWritten & {before: AudioMix; absent: boolean; changed: boolean};

/**
 * One write of the mix, under the audio lock: reads the project, applies `change` to its mix and
 * stores the result, all inside the project's write chain. A refusal writes nothing.
 */
const writeMix = async (projectId: string, store: AudioStore, ctx: OpContext, what: string[], change: Change): Promise<Written> => {
  const t0 = performance.now();
  const timings = await timingsOf(projectId);
  const samples = new Map(store.samples.map((e) => [e.id, {duration: e.duration}]));
  // Filled by the write below, which runs inside the project's write chain.
  const got: {v: {before: AudioMix; absent: boolean; mix: AudioMix; results: OpResult[]; changed: boolean} | null} = {v: null};
  let project: Project;
  try {
    project = await updateProject(projectId, (p) => {
      // A stored mix that cannot be read is never replaced by defaults behind the creator's back.
      const problem = storedMixProblem(p);
      if (problem) throw new MixOpError('mix-invalid', `the mix stored with this project cannot be read (${problem}); it was left as it is`);
      const before = mixOf(p);
      const env: MixOpEnv = {
        samples,
        beatStarts: beatStartsOf(p, timings),
        newClipId,
        sanitizeChain: (items) => sanitizeChain(items, {maxDevices: MIX_LIMITS.devicesPerChain}).items,
        newUid,
      };
      const next = change(before, env);
      const invalid = mixProblem(next.mix);
      if (invalid) throw new Error(`a change to the mix produced a mix that is not valid: ${invalid}`);
      const changed = JSON.stringify(next.mix) !== JSON.stringify(before);
      got.v = {before, absent: p.audioMix === undefined, mix: next.mix, results: next.results, changed};
      if (changed) p.audioMix = next.mix;
    });
  } catch (e) {
    if (e instanceof MixOpError) {
      log('warn', 'audio.ops', 'a change to the mix was refused', {projectId, by: ctx.by, trace: ctx.trace, ops: what, index: e.index, code: e.code}, e);
      throw refusal(e);
    }
    if (!(e instanceof StudioError)) log('error', 'audio.ops', 'a change to the mix failed; nothing was written', {projectId, by: ctx.by, trace: ctx.trace, ops: what}, e);
    throw e;
  }
  const done = got.v;
  if (!done) throw new Error('the project was written without the mix being looked at');
  log('info', 'audio.ops', done.changed ? 'mix changed' : 'the mix is already as asked; nothing written', {
    projectId,
    by: ctx.by,
    trace: ctx.trace,
    ops: what.length > 12 ? [...what.slice(0, 12), `… ${what.length - 12} more`] : what,
    channels: done.mix.channels.length,
    clips: done.mix.channels.reduce((n, c) => n + c.clips.length, 0),
    ms: Math.round(performance.now() - t0),
  });
  return {before: done.before, absent: done.absent, mix: done.mix, results: done.results, updatedAt: project.updatedAt, changed: done.changed};
};

/** Runs `fn` under the project's audio lock. A bad project id rejects like every other failure. */
const locked = async <T>(projectId: string, fn: (store: AudioStore, dir: string) => Promise<T>): Promise<T> => {
  const dir = projectDir(projectId);
  return withAudio(dir, (store) => fn(store, store.dir));
};

/** Applies a list of operations in one write and remembers the mix they replaced. */
const run = async (projectId: string, ops: MixOp[], ctx: OpContext): Promise<MixWritten> => {
  refuseVerse(projectId, NO_AUDIO);
  if (!Array.isArray(ops) || ops.length < 1 || ops.length > MIX_OPS_MAX) throw refusal(new MixOpError('bad-op', `a change carries 1 to ${MIX_OPS_MAX} operations`));
  return locked(projectId, async (store, dir) => {
    const w = await writeMix(projectId, store, ctx, ops.map((o) => String(o?.op)), (mix, env) => applyOps(mix, ops, env));
    if (w.changed) remember(dir, ctx.by, {mix: w.before, absent: w.absent, samples: [], key: ops.length === 1 ? coalesceKey(ops[0]) : null}, w.mix);
    return {mix: w.mix, results: w.results, updatedAt: w.updatedAt};
  });
};

// ---------------------------------------------------------------- the mix

/** The project's mix as it is stored (defaults when it has none). */
export const readMix = async (projectId: string): Promise<AudioMix> => mixOf(await loadProject(projectId));

/** Applies the operations in order, all or none: the first one that is refused refuses the list
 * (its error carries `code`, `status` and the operation's `index`) and nothing is written. */
export const applyMixOps = (projectId: string, ops: MixOp[], ctx: OpContext): Promise<MixWritten> => run(projectId, ops, ctx);

export const addChannel = async (projectId: string, ctx: OpContext): Promise<{mix: AudioMix; channel: ChannelId}> => {
  const w = await run(projectId, [{op: 'channel.add'}], ctx);
  return {mix: w.mix, channel: w.results[0].channel as ChannelId};
};

/** Removes a background channel with the clips on it. */
export const removeChannel = async (projectId: string, channel: ChannelId, ctx: OpContext): Promise<{mix: AudioMix; removedClips: number}> => {
  const w = await run(projectId, [{op: 'channel.remove', channel}], ctx);
  return {mix: w.mix, removedClips: w.results[0].removedClips ?? 0};
};

export const setChannel = async (projectId: string, channel: ChannelId, patch: ChannelPatch, ctx: OpContext): Promise<AudioMix> => (await run(projectId, [{op: 'channel.set', channel, patch}], ctx)).mix;

/** The effect chain of a channel, or of the master. */
export const setChannelFx = async (projectId: string, target: ChannelId | 'master', devices: Item[], ctx: OpContext): Promise<AudioMix> => (await run(projectId, [{op: 'fx.set', target, devices}], ctx)).mix;

const clipOf = (w: MixWritten): {mix: AudioMix; clip: MixClip} => {
  const hit = findClip(w.mix, w.results[0].clip as ClipId);
  if (!hit) throw new Error('the clip that was just written is not in the mix');
  return {mix: w.mix, clip: hit.clip};
};

export const placeClip = async (projectId: string, channel: ChannelId, clip: ClipInput, ctx: OpContext): Promise<{mix: AudioMix; clip: MixClip}> => clipOf(await run(projectId, [{op: 'clip.place', channel, clip}], ctx));

/** Changes a clip. A new `start` anchors an anchored clip to the beat the new start falls in. */
export const updateClip = async (projectId: string, clip: ClipId, patch: ClipPatch, ctx: OpContext): Promise<{mix: AudioMix; clip: MixClip}> => clipOf(await run(projectId, [{op: 'clip.set', clip, patch}], ctx));

export const removeClip = async (projectId: string, clip: ClipId, ctx: OpContext): Promise<AudioMix> => (await run(projectId, [{op: 'clip.remove', clip}], ctx)).mix;

export const setDuck = async (projectId: string, patch: Partial<DuckParams>, ctx: OpContext): Promise<AudioMix> => (await run(projectId, [{op: 'duck.set', patch}], ctx)).mix;

export const setVideoFade = async (projectId: string, patch: Partial<VideoFade>, ctx: OpContext): Promise<AudioMix> => (await run(projectId, [{op: 'video.set', patch}], ctx)).mix;

/** The first background channel without clips, in lane order; a new one when none is empty. */
export const ensureEmptyChannel = async (projectId: string, ctx: OpContext): Promise<{channel: ChannelId; created: boolean}> => {
  refuseVerse(projectId, NO_AUDIO);
  return locked(projectId, async (store, dir) => {
    const empty = backgroundChannels(mixOf(await loadProject(projectId))).find((c) => !c.clips.length);
    if (empty) return {channel: empty.id, created: false};
    const ops: MixOp[] = [{op: 'channel.add'}];
    const w = await writeMix(projectId, store, ctx, ['channel.add'], (mix, env) => applyOps(mix, ops, env));
    if (w.changed) remember(dir, ctx.by, {mix: w.before, absent: w.absent, samples: [], key: null}, w.mix);
    return {channel: w.results[0].channel as ChannelId, created: true};
  });
};

/**
 * After the narration was timed anew: every anchored clip moves to where its beat starts now, at
 * its unchanged distance from that start. A clip whose beat no longer exists loses its anchor and
 * stays where it is. What a clip plays of its sample never changes.
 */
export const retimeAnchoredClips = async (projectId: string, ctx: OpContext): Promise<{moved: number; unanchored: number}> => {
  refuseVerse(projectId, NO_AUDIO);
  return locked(projectId, async (store, dir) => {
    let moved = 0;
    const dropped: {clip: ClipId; beat: number}[] = [];
    const w = await writeMix(projectId, store, ctx, ['retime'], (mix, env) => {
      moved = 0;
      dropped.length = 0;
      const starts = env.beatStarts;
      // Not timed at all: there is nothing to move to, and nothing says the anchors are wrong.
      if (!starts) return {mix, results: []};
      const channels = mix.channels.map((c) => ({
        ...c,
        clips: c.clips.map((k) => {
          if (!k.anchor) return k;
          if (!(k.anchor.beat < starts.length)) {
            dropped.push({clip: k.id, beat: k.anchor.beat});
            const {anchor: _gone, ...rest} = k;
            return rest;
          }
          const start = Math.max(0, snapTime(starts[k.anchor.beat] + k.anchor.offset));
          if (start === k.start) return k;
          moved++;
          return {...k, start};
        }),
      }));
      return {mix: {...mix, channels}, results: []};
    });
    if (w.changed) remember(dir, ctx.by, {mix: w.before, absent: w.absent, samples: [], key: null}, w.mix);
    if (dropped.length) log('warn', 'audio.ops', 'clips lost their anchor: the narration no longer has their beat', {projectId, by: ctx.by, trace: ctx.trace, clips: dropped.slice(0, 50), count: dropped.length});
    log('info', 'audio.ops', 'anchored clips moved to the new timing', {projectId, by: ctx.by, trace: ctx.trace, moved, unanchored: dropped.length});
    return {moved, unanchored: dropped.length};
  });
};

/** Steps of the project's mix that can be taken back now. */
export const undoDepth = (projectId: string): number => stackOf(projectDir(projectId)).steps.length;

/**
 * Takes back the newest change to the mix: the mix it replaced returns, and so do the samples it
 * deleted. A clip whose sample cannot be brought back is left out. 409 `nothing-to-undo` when no
 * step is left.
 */
export const undoMix = async (projectId: string, ctx: OpContext): Promise<{mix: AudioMix; updatedAt: string; restoredSamples: SampleId[]; undo: number}> => {
  refuseVerse(projectId, NO_AUDIO);
  return locked(projectId, async (store, dir) => {
    const stack = stackOf(dir);
    const step = stack.steps[stack.steps.length - 1];
    if (!step) throw audioError(409, 'nothing-to-undo', 'There is nothing to undo in the mix.');
    if (stack.last !== JSON.stringify(mixOf(await loadProject(projectId)))) {
      log('warn', 'audio.ops', 'the mix was changed by other means; the steps that could be taken back are dropped', {projectId, steps: stack.steps.length, trace: ctx.trace});
      stack.steps = [];
      throw audioError(409, 'nothing-to-undo', 'There is nothing to undo in the mix.');
    }
    // Samples first, then the clips that play them.
    const restored: SampleId[] = [];
    for (const entry of step.samples) {
      const back = await store.restore(entry);
      if (back) restored.push(back.id);
      else log('warn', 'audio.ops', 'a deleted sample could not be brought back; its clips are left out', {projectId, sample: entry.id, path: entry.path, trace: ctx.trace});
    }
    const known = new Set(store.samples.map((e) => e.id));
    let left = 0;
    const target: AudioMix = {
      ...step.mix,
      channels: step.mix.channels.map((c) => {
        const clips = c.clips.filter((k) => known.has(k.sample));
        left += c.clips.length - clips.length;
        return clips.length === c.clips.length ? c : {...c, clips};
      }),
    };
    const project = await updateProject(projectId, (p) => {
      if (step.absent && !left) delete p.audioMix;
      else p.audioMix = target;
    });
    stack.steps.pop();
    stack.last = JSON.stringify(target);
    if (restored.length) void broadcastView(projectId);
    log('info', 'audio.ops', 'mix change taken back', {projectId, by: ctx.by, trace: ctx.trace, restoredSamples: restored.length, clipsLeftOut: left, stepsLeft: stack.steps.length});
    return {mix: target, updatedAt: project.updatedAt, restoredSamples: restored, undo: stack.steps.length};
  });
};

// ---------------------------------------------------------------- the stored audio

/** The project's samples and folders as the page lists them. */
export const listAudio = (projectId: string): Promise<ProjectAudioView> =>
  locked(projectId, async (store, dir) => {
    const mix = mixOf(await loadProject(projectId));
    const uses = new Map<SampleId, number>();
    for (const c of mix.channels) for (const k of c.clips) uses.set(k.sample, (uses.get(k.sample) ?? 0) + 1);
    const samples = store.samples.sort((a, b) => (a.path.toLowerCase() < b.path.toLowerCase() ? -1 : a.path.toLowerCase() > b.path.toLowerCase() ? 1 : 0)).map((e) => store.view(e, uses.get(e.id) ?? 0));
    return {rev: store.rev, folders: store.folders, samples, dirty: store.dirty, undo: stackOf(dir).steps.length};
  });

/** A sample with everything stored about it (its recipe included), or null. */
export const getSample = (projectId: string, id: SampleId): Promise<SampleEntry | null> => locked(projectId, async (store) => store.entry(id));

/** A sample's file, or null when the sample is unknown or its file is gone. */
export const sampleFile = (projectId: string, id: SampleId): Promise<{abs: string; entry: SampleEntry} | null> => locked(projectId, async (store) => store.file(id));

/** A path for a file that is about to be handed to importSample or replaceSample, in the
 * project's own scratch folder (so the import is a rename away from where the sample will live). */
export const scratchFile = (projectId: string, ext = '.wav'): Promise<string> => newScratchFile(projectDir(projectId), ext);
/** Removes a scratch file that will not be imported after all. */
export const dropScratch = (projectId: string, file: string): Promise<void> => dropScratchFile(projectDir(projectId), file);

const consume = (file: string) => fs.rm(file, {force: true}).catch((e) => log('warn', 'audio.ops', 'could not remove a file that was handed in for import', {file}, e));

/**
 * Stores a file as a sample of the project. `file` is the absolute path of any decodable audio
 * file and is used up, also when the import is refused. `folder` is made when it does not exist.
 * The same audio already in that folder is not stored twice (`reused`).
 */
export const importSample = async (
  projectId: string,
  input: {file: string; name: string; folder?: string; origin: SampleOrigin; source?: string; recipe?: unknown},
  ctx: OpContext,
): Promise<{sample: SampleEntry; reused: boolean}> => {
  let dir: string;
  try {
    refuseVerse(projectId, NO_AUDIO);
    dir = projectDir(projectId);
    await loadProject(projectId);
  } catch (e) {
    await consume(input.file);
    throw e;
  }
  const t0 = performance.now();
  const prepared = await prepareSample(dir, input.file, {origin: input.origin, label: input.source ?? input.name});
  const out = await withAudio(dir, (store) => store.add(prepared, {name: input.name, folder: input.folder ?? '', origin: input.origin, source: input.source, recipe: input.recipe})).catch(async (e) => {
    await discardPrepared(dir, prepared);
    throw e;
  });
  if (!out.reused) void broadcastView(projectId);
  log('info', 'audio.ops', out.reused ? 'import: the audio was already stored' : 'sample imported', {projectId, by: ctx.by, trace: ctx.trace, sample: out.sample.id, path: out.sample.path, origin: input.origin, ms: Math.round(performance.now() - t0)});
  return out;
};

/** Copies an item of the audio library into the project as a sample. An item that is already in
 * the target folder, unchanged, is used as it is. 404 `no-library-item` for an unknown item. */
export const importFromLibrary = async (projectId: string, libraryId: string, opts: {folder?: string}, ctx: OpContext): Promise<{sample: SampleEntry; reused: boolean}> => {
  refuseVerse(projectId, NO_AUDIO);
  const dir = projectDir(projectId);
  await loadProject(projectId);
  const hit = typeof libraryId === 'string' ? await libraryFile(libraryId) : null;
  if (!hit) throw audioError(404, 'no-library-item', 'that item is not in the audio library');
  const folder = opts.folder ?? '';
  const known = await withAudio(dir, async (store) => store.samples.find((e) => e.libraryId === libraryId && e.folder === folder && !store.isMissing(e.id)) ?? null);
  if (known) {
    log('info', 'audio.ops', 'library item is already in the project', {projectId, by: ctx.by, trace: ctx.trace, libraryId, sample: known.id});
    return {sample: known, reused: true};
  }
  const prepared = await prepareSample(dir, hit.abs, {origin: 'library', consume: false, label: hit.item.name});
  const out = await withAudio(dir, (store) => store.add(prepared, {name: sampleNameOf(hit.item.name), folder, origin: 'library', source: hit.item.name, libraryId})).catch(async (e) => {
    await discardPrepared(dir, prepared);
    throw e;
  });
  if (!out.reused) void broadcastView(projectId);
  log('info', 'audio.ops', 'library item copied into the project', {projectId, by: ctx.by, trace: ctx.trace, libraryId, sample: out.sample.id, path: out.sample.path, reused: out.reused});
  return out;
};

/** New content for a sample: same id, same place, so every clip of it plays the new sound. `file`
 * is used up. `meta.recipe` replaces how the sound was made (undefined removes it). */
export const replaceSample = async (projectId: string, id: SampleId, file: string, ctx: OpContext, meta?: {recipe?: unknown}): Promise<SampleEntry> => {
  let dir: string;
  let current: SampleEntry | null;
  try {
    refuseVerse(projectId, NO_AUDIO);
    dir = projectDir(projectId);
    current = await withAudio(dir, async (store) => store.entry(id));
    if (!current) throw audioError(404, 'no-sample', `the project has no sample ${String(id).slice(0, 20)}`);
  } catch (e) {
    await consume(file);
    throw e;
  }
  const prepared = await prepareSample(dir, file, {origin: current.origin, label: current.name});
  let out: SampleEntry;
  try {
    out = await withAudio(dir, (store) => store.replace(id, prepared, meta && 'recipe' in meta ? {recipe: meta.recipe} : {}));
  } catch (e) {
    await discardPrepared(dir, prepared);
    throw e;
  }
  void broadcastView(projectId);
  log('info', 'audio.ops', 'sample content replaced', {projectId, by: ctx.by, trace: ctx.trace, sample: id, path: out.path});
  return out;
};

const storeChange = async <T>(projectId: string, ctx: OpContext, what: string, extra: Record<string, unknown>, fn: (store: AudioStore, dir: string) => Promise<T>): Promise<T> => {
  refuseVerse(projectId, NO_AUDIO);
  try {
    const out = await locked(projectId, fn);
    void broadcastView(projectId);
    log('info', 'audio.ops', what, {projectId, by: ctx.by, trace: ctx.trace, ...extra});
    return out;
  } catch (e) {
    if (e instanceof StudioError) log('warn', 'audio.ops', `refused: ${what}`, {projectId, by: ctx.by, trace: ctx.trace, ...extra, code: (e as {code?: unknown}).code}, e);
    else log('error', 'audio.ops', `failed: ${what}`, {projectId, by: ctx.by, trace: ctx.trace, ...extra}, e);
    throw e;
  }
};

export const updateSampleMeta = (projectId: string, id: SampleId, meta: {recipe?: unknown}, ctx: OpContext): Promise<SampleEntry> => storeChange(projectId, ctx, 'sample recipe set', {sample: id}, (store) => store.updateMeta(id, meta));

export const renameSample = (projectId: string, id: SampleId, name: string, ctx: OpContext): Promise<SampleEntry> => storeChange(projectId, ctx, 'sample renamed', {sample: id}, (store) => store.rename(id, name));

export const moveSample = (projectId: string, id: SampleId, folder: string, ctx: OpContext): Promise<SampleEntry> => storeChange(projectId, ctx, 'sample moved', {sample: id, folder}, (store) => store.move(id, folder));

/** The mix without the clips of the given samples, written and remembered together with the
 * samples that go. Returns the ids of the clips that went. */
const dropClipsOf = async (projectId: string, store: AudioStore, ctx: OpContext, what: string, ids: ReadonlySet<SampleId>): Promise<{w: Written; removed: ClipId[]}> => {
  const removed: ClipId[] = [];
  const w = await writeMix(projectId, store, ctx, [what], (mix) => {
    removed.length = 0;
    const channels = mix.channels.map((c) => {
      const clips = c.clips.filter((k) => !ids.has(k.sample));
      for (const k of c.clips) if (ids.has(k.sample)) removed.push(k.id);
      return clips.length === c.clips.length ? c : {...c, clips};
    });
    return {mix: removed.length ? {...mix, channels} : mix, results: []};
  });
  return {w, removed};
};

/**
 * Deletes a sample. `clips: 'remove'` deletes the clips that play it in the same step;
 * `'refuse'` (the default) answers 409 `sample-in-use` (with `clips`, their number) when any does.
 */
export const deleteSample = (projectId: string, id: SampleId, ctx: OpContext, opts: {clips: 'remove' | 'refuse'} = {clips: 'refuse'}): Promise<{removedClips: ClipId[]}> =>
  storeChange(projectId, ctx, 'sample deleted', {sample: id, clips: opts.clips}, async (store, dir) => {
    const entry = store.entry(id);
    if (!entry) throw audioError(404, 'no-sample', `the project has no sample ${String(id).slice(0, 20)}`);
    const used = clipsOfSample(mixOf(await loadProject(projectId)), id).length;
    if (used && opts.clips !== 'remove') throw audioError(409, 'sample-in-use', `“${entry.name}” is used by ${used} clip${used === 1 ? '' : 's'}`, {clips: used});
    // The clips go first, so no reader sees a clip whose sample is gone.
    const {w, removed} = await dropClipsOf(projectId, store, ctx, 'sample.delete', new Set([id]));
    let gone: SampleEntry[] = [];
    try {
      gone = [await store.remove(id, {keep: true})];
    } finally {
      if (w.changed || gone.length) remember(dir, ctx.by, {mix: w.before, absent: w.absent, samples: gone, key: null}, w.mix);
    }
    return {removedClips: removed};
  });

export const createFolder = (projectId: string, folder: string, ctx: OpContext): Promise<void> => storeChange(projectId, ctx, 'audio folder created', {folder}, async (store) => void (await store.createFolder(folder)));

/** Renames a folder, or moves it: `to` is its new full path. */
export const renameFolder = (projectId: string, from: string, to: string, ctx: OpContext): Promise<void> => storeChange(projectId, ctx, 'audio folder moved', {from, to}, (store) => store.renameFolder(from, to));

/** Deletes a folder. One that holds samples or folders goes only with `recursive`, together with
 * its samples and the clips that play them; otherwise 409 `folder-not-empty`. */
export const deleteFolder = (projectId: string, folder: string, ctx: OpContext, opts: {recursive: boolean} = {recursive: false}): Promise<{removedSamples: number; removedClips: number}> =>
  storeChange(projectId, ctx, 'audio folder deleted', {folder, recursive: !!opts.recursive}, async (store, dir) => {
    if (!opts.recursive) {
      await store.deleteFolder(folder);
      return {removedSamples: 0, removedClips: 0};
    }
    // Refused before anything is touched when the folder is not one.
    if (typeof folder !== 'string' || !store.folders.includes(folder)) await store.deleteFolder(folder, {recursive: true, keep: true});
    const ids = new Set(store.samplesUnder(folder).map((e) => e.id));
    const {w, removed} = await dropClipsOf(projectId, store, ctx, 'folder.delete', ids);
    let gone: SampleEntry[] = [];
    try {
      gone = await store.deleteFolder(folder, {recursive: true, keep: true});
    } finally {
      if (w.changed || gone.length) remember(dir, ctx.by, {mix: w.before, absent: w.absent, samples: gone, key: null}, w.mix);
    }
    return {removedSamples: gone.length, removedClips: removed.length};
  });
