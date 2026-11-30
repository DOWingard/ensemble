// What a voiceover replacement keeps of the project's last save, and the state of the replacement
// itself, both under .studio/revoice/:
//
//   state.json            the replacement as it stands (shared/revoice.ts RevoiceState)
//   next/                 staging: the new recording and everything derived from it, before any
//                         of it touches the project
//   prev/manifest.json    written last when the previous voiceover has been set aside; while it
//                         exists the project differs from its last save, and Discard can return
//   prev/files/<path>     the files the new voiceover replaced, under their project-relative paths
//
// The swap sets the previous files aside first and only then moves the staged ones into place, so
// at every instant either the manifest is missing (nothing of the project was touched) or it
// names everything needed to put the previous voiceover back. Putting it back can be repeated
// after an interruption: each step looks at what is on disk, not at what it did before.
//
// The save model asks this module four things: is there a replacement whose result is not saved
// yet (hasSnapshot), is one running (revoiceActive), forget what was kept (Save: clearRevoice),
// and put the previous voiceover back (Discard: restoreVoice).
import fs from 'node:fs';
import path from 'node:path';
import type {RevoicePhase, RevoiceState, RevoiceView} from '../../shared/revoice';
import type {Project} from '../../shared/types';
import {TIMINGS_JSON, VOICEOVER_WAV, WHISPER_JSON} from '../build/audio';
import {BUILD_STATE_DIR} from '../build/scaffold';
import {log} from '../log';
import {discardChanges, loadProject, projectDir, updateProject} from '../projects/store';

const CONTEXT = 'revoice.snapshot';

// ---------------------------------------------------------------- places

export const revoiceDir = (dir: string): string => path.join(dir, '.studio', 'revoice');
/** Where a replacement prepares the new voiceover; nothing in here is part of the project yet. */
export const stagingDir = (dir: string): string => path.join(revoiceDir(dir), 'next');
const stateFile = (dir: string) => path.join(revoiceDir(dir), 'state.json');
const prevDir = (dir: string) => path.join(revoiceDir(dir), 'prev');
const keptDir = (dir: string) => path.join(prevDir(dir), 'files');
const manifestFile = (dir: string) => path.join(prevDir(dir), 'manifest.json');

/** Names in the staging folder and the project files they become. The recording as it arrived is
 * `incoming.<ext>` and becomes `assets/original.<ext>`. */
export const STAGED = {voiceover: 'voiceover.wav', incoming: /^incoming\.[A-Za-z0-9]+$/, whisper: 'timings.whisper.json', timings: 'timings.json', narration: ['SCRIPT.md', 'plan.json', 'treatment.json']} as const;

const isErrno = (e: unknown, ...codes: string[]) => codes.includes((e as NodeJS.ErrnoException)?.code ?? '');
const exists = (file: string) => fs.promises.access(file).then(() => true, () => false);

/** Writes JSON so that the file is either the old one or the whole new one. */
const writeJson = (file: string, data: unknown): void => {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, JSON.stringify(data, null, 2) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
};

// ---------------------------------------------------------------- the replacement's state

const PHASES: readonly RevoicePhase[] = ['analysing', 'asking', 'swapped', 'agents', 'done', 'failed'];
/** Phases in which a replacement is still at work (or waits for an answer it needs to go on). */
const ACTIVE: ReadonlySet<RevoicePhase> = new Set(['analysing', 'asking', 'swapped', 'agents']);

const isState = (v: unknown): v is RevoiceState => {
  const s = v as Partial<RevoiceState> | null;
  return !!s && typeof s === 'object' && typeof s.id === 'string' && PHASES.includes(s.phase as RevoicePhase) && typeof s.stage === 'string' && Array.isArray(s.beats) && !!s.progress && typeof s.progress === 'object' && Array.isArray(s.entries);
};

// The state is read for every project view, so it is kept per file identity (mtime, size).
const states = new Map<string, {key: string; state: RevoiceState | null}>();

/** The replacement recorded for the project in `dir`, or null: there is none, or its record
 * cannot be read (logged; such a record is treated as absent, never guessed at). */
export const readState = (dir: string): RevoiceState | null => {
  const file = stateFile(dir);
  let key: string;
  try {
    const st = fs.statSync(file);
    key = `${st.mtimeMs}:${st.size}`;
  } catch (e) {
    states.delete(dir);
    if (!isErrno(e, 'ENOENT', 'ENOTDIR')) log('error', CONTEXT, 'the record of the voiceover replacement cannot be looked at; treated as absent', {dir}, e);
    return null;
  }
  const hit = states.get(dir);
  if (hit?.key === key) return hit.state;
  let state: RevoiceState | null = null;
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (isState(raw)) state = raw;
    else log('error', CONTEXT, 'the record of the voiceover replacement is not one; treated as absent', {dir, file});
  } catch (e) {
    log('error', CONTEXT, 'the record of the voiceover replacement cannot be read; treated as absent', {dir, file}, e);
  }
  states.set(dir, {key, state});
  return state;
};

/** Stores the replacement's state (whole file or not at all) and stamps when. */
export const writeState = (dir: string, state: RevoiceState): RevoiceState => {
  const next: RevoiceState = {...state, updatedAt: new Date().toISOString()};
  const file = stateFile(dir);
  try {
    writeJson(file, next);
    const st = fs.statSync(file);
    states.set(dir, {key: `${st.mtimeMs}:${st.size}`, state: next});
  } catch (e) {
    states.delete(dir);
    log('error', CONTEXT, 'the state of the voiceover replacement could not be written', {dir, id: state.id, phase: state.phase, stage: state.stage}, e);
    throw e;
  }
  log('debug', CONTEXT, 'state written', {dir, id: next.id, phase: next.phase, stage: next.stage});
  return next;
};

/** Changes the stored state in one step; null when there is none to change. */
export const updateState = (dir: string, change: (state: RevoiceState) => void): RevoiceState | null => {
  const current = readState(dir);
  if (!current) return null;
  const next = structuredClone(current);
  change(next);
  return writeState(dir, next);
};

/** True once a replacement has put its new voiceover in place and the project has not been saved
 * since: the project then differs from its last save whatever its files say. */
export const hasSnapshot = (dir: string): boolean => fs.existsSync(manifestFile(dir));

/** True while a replacement is analysing, waiting for an answer or rebuilding scenes. */
export const revoiceActive = (dir: string): boolean => {
  const state = readState(dir);
  return !!state && ACTIVE.has(state.phase);
};

/** The replacement of the project in `dir` as the page shows it; null when there is none. */
export const revoiceView = (dir: string): RevoiceView | null => {
  const state = readState(dir);
  if (!state) return null;
  const {id, phase, stage, outcome, beats, changed, retimed, total, ask, progress, error} = state;
  // `snapshot` is what is on disk, not what the record last said: Discard is possible exactly
  // while the previous voiceover is kept.
  return {id, phase, stage, outcome, beats, changed, retimed, total, ask, progress, ...(error !== undefined ? {error} : {}), snapshot: hasSnapshot(dir)};
};

// ---------------------------------------------------------------- setting the previous voiceover aside

/**
 * What is kept of the last save. `files`: project-relative paths whose previous content is under
 * prev/files/. `absent`: paths the project did not have and the new voiceover brings (removed
 * when the previous one comes back). `clips`: the scene clips there were, so returning to the
 * previous voiceover does not render them again. `audio`, `source`: the project's record of its
 * recording and of where it came from (null: it had none).
 */
export type SnapshotManifest = {
  savedEntry: number | null;
  audio: Project['audio'];
  source: NonNullable<Project['source']> | null;
  files: string[];
  absent: string[];
  clips: string[];
  at: string;
};

const readManifest = (dir: string): SnapshotManifest | null => {
  const file = manifestFile(dir);
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<SnapshotManifest> | null;
    if (!m || !Array.isArray(m.files) || !Array.isArray(m.absent) || !Array.isArray(m.clips)) throw new Error('not a list of kept files');
    return m as SnapshotManifest;
  } catch (e) {
    if (isErrno(e, 'ENOENT', 'ENOTDIR')) return null;
    log('error', CONTEXT, 'the list of what was kept of the previous voiceover cannot be read', {dir, file}, e);
    throw new Error(`the previous voiceover cannot be put back: its list of kept files is unreadable (${(e as Error).message})`);
  }
};

/** A path of the manifest must stay inside the project: the list is a file on disk like any other. */
const inside = (dir: string, rel: string): string => {
  const base = path.resolve(dir);
  const abs = path.resolve(base, String(rel));
  if (typeof rel !== 'string' || path.isAbsolute(rel) || !abs.startsWith(base + path.sep)) throw new Error(`"${String(rel)}" is not a file of the project`);
  return abs;
};

/** Recordings and clips are large and only ever replaced as whole files, so the kept copy shares
 * their storage. Everything else is small and may be rewritten in place, so it is copied. */
const sharesStorage = (rel: string) => rel.startsWith('assets/') || rel.startsWith('renders/');

/** Keeps the current content of one project file under prev/files/, with its modification time
 * (stages compare the times of the narration and of the timings). */
const keep = async (dir: string, rel: string): Promise<'linked' | 'copied'> => {
  const from = inside(dir, rel);
  const to = path.join(keptDir(dir), rel);
  await fs.promises.mkdir(path.dirname(to), {recursive: true});
  await fs.promises.rm(to, {force: true});
  if (sharesStorage(rel)) {
    try {
      await fs.promises.link(from, to);
      return 'linked';
    } catch (e) {
      log('debug', CONTEXT, 'could not share storage with the kept file; copying it', {dir, file: rel, error: (e as Error).message});
    }
  }
  await fs.promises.copyFile(from, to);
  const st = await fs.promises.stat(from);
  // In seconds with their fraction: a Date would cut the time to whole milliseconds and could
  // put the kept timings before a narration written in the same millisecond.
  await fs.promises.utimes(to, st.atimeMs / 1000, st.mtimeMs / 1000);
  return 'copied';
};

/**
 * Sets aside what the last save has of every path in `replace` (files the new voiceover will
 * overwrite or bring) and `remove` (files it makes obsolete), the build's memory of the scenes and
 * every scene clip. The manifest is written last: until then nothing counts as kept.
 */
export const makeSnapshot = async (projectId: string, touch: {replace: string[]; remove: string[]}): Promise<SnapshotManifest> => {
  const dir = projectDir(projectId);
  const t0 = performance.now();
  if (hasSnapshot(dir)) throw new Error('a previous voiceover is already kept for this project; save or discard before replacing the voiceover again');
  const project = await loadProject(projectId);
  // Whatever an attempt that never finished left here was never valid.
  await fs.promises.rm(prevDir(dir), {recursive: true, force: true});
  const memo = `${BUILD_STATE_DIR}/state.json`;
  const files: string[] = [];
  const absent: string[] = [];
  const how = {linked: 0, copied: 0};
  try {
    for (const rel of [...new Set([...touch.replace, ...touch.remove, memo])]) {
      if (await exists(inside(dir, rel))) {
        how[await keep(dir, rel)]++;
        files.push(rel);
      } else if (touch.replace.includes(rel)) absent.push(rel);
    }
    const clips: string[] = [];
    let names: string[] = [];
    try {
      names = await fs.promises.readdir(path.join(dir, 'renders'));
    } catch (e) {
      if (!isErrno(e, 'ENOENT')) throw e;
    }
    for (const name of names.filter((n) => n.endsWith('.mp4')).sort()) {
      const rel = `renders/${name}`;
      try {
        how[await keep(dir, rel)]++;
        clips.push(rel);
      } catch (e) {
        // A clip that cannot be kept is rendered again if the previous voiceover comes back.
        log('warn', CONTEXT, 'a scene clip could not be kept; it renders again if the previous voiceover is put back', {projectId, clip: rel}, e);
      }
    }
    const manifest: SnapshotManifest = {savedEntry: project.savedEntry ?? null, audio: project.audio, source: project.source ?? null, files, absent, clips, at: new Date().toISOString()};
    writeJson(manifestFile(dir), manifest);
    log('info', CONTEXT, 'previous voiceover set aside', {projectId, files: files.length, absent: absent.length, clips: clips.length, ...how, ms: Math.round(performance.now() - t0)});
    return manifest;
  } catch (e) {
    log('error', CONTEXT, 'the previous voiceover could not be set aside; the project was not touched', {projectId, kept: files.length}, e);
    await fs.promises.rm(prevDir(dir), {recursive: true, force: true}).catch((err) => log('warn', CONTEXT, 'what was half set aside could not be removed', {projectId}, err));
    throw e;
  }
};

// ---------------------------------------------------------------- the swap

export type SwapOptions = {
  /** same: only the recording changes; the timings and the narration in the project stay. */
  outcome: 'same' | 'retimed' | 'changed';
  /** Length of the new voiceover in seconds. */
  duration: number;
  /** Where the new recording came from; left as it is when not given. */
  source?: NonNullable<Project['source']>;
};

/** What the swap moves and removes, from what the staging folder holds. */
const planSwap = async (dir: string, project: Project, outcome: SwapOptions['outcome']): Promise<{moves: {staged: string; to: string}[]; remove: string[]; original: string | null}> => {
  const staged = await fs.promises.readdir(stagingDir(dir)).catch((e) => {
    if (isErrno(e, 'ENOENT')) return [] as string[];
    throw e;
  });
  if (!staged.includes(STAGED.voiceover)) throw new Error('no new voiceover is staged');
  const moves: {staged: string; to: string}[] = [{staged: STAGED.voiceover, to: VOICEOVER_WAV}];
  const incoming = staged.find((n) => STAGED.incoming.test(n));
  const original = incoming ? `assets/original${path.extname(incoming).toLowerCase()}` : null;
  if (incoming && original) moves.push({staged: incoming, to: original});
  if (outcome !== 'same') {
    for (const [name, to] of [[STAGED.whisper, WHISPER_JSON], [STAGED.timings, TIMINGS_JSON]] as const) {
      if (!staged.includes(name)) throw new Error(`the staged voiceover has no ${name}`);
      moves.push({staged: name, to});
    }
    for (const name of STAGED.narration) if (staged.includes(name)) moves.push({staged: name, to: name});
  }
  // The recording as it arrived replaces the one before it, whatever that one's extension was.
  const remove: string[] = [];
  if (original) {
    const assets = await fs.promises.readdir(path.join(dir, 'assets')).catch(() => [] as string[]);
    for (const name of assets) if (/^original\./.test(name) && `assets/${name}` !== original) remove.push(`assets/${name}`);
    if (project.audio?.original && project.audio.original !== original && project.audio.original !== VOICEOVER_WAV && !remove.includes(project.audio.original) && (await exists(path.join(dir, project.audio.original)))) remove.push(project.audio.original);
  }
  return {moves, remove, original};
};

/**
 * Puts the staged voiceover in place: sets the previous one aside (makeSnapshot), moves the
 * staged files over the project's, removes the recording the new one makes obsolete and records
 * the new recording in the project. The caller holds renders for the duration and has made sure
 * the project is exactly its last save. When a step fails the previous voiceover is put back,
 * the replacement's folder is removed and the error is thrown: the project is as it was.
 */
export const swapIn = async (projectId: string, opts: SwapOptions): Promise<{moved: string[]; removed: string[]; manifest: SnapshotManifest}> => {
  const dir = projectDir(projectId);
  const t0 = performance.now();
  const project = await loadProject(projectId);
  const plan = await planSwap(dir, project, opts.outcome);
  const manifest = await makeSnapshot(projectId, {replace: plan.moves.map((m) => m.to), remove: plan.remove});
  const moved: string[] = [];
  let step = 'move';
  try {
    for (const m of plan.moves) {
      step = `move ${m.staged} to ${m.to}`;
      const to = inside(dir, m.to);
      await fs.promises.mkdir(path.dirname(to), {recursive: true});
      await fs.promises.rename(path.join(stagingDir(dir), m.staged), to);
      moved.push(m.to);
      log('debug', CONTEXT, 'staged file moved into the project', {projectId, from: m.staged, to: m.to});
    }
    for (const rel of plan.remove) {
      step = `remove ${rel}`;
      await fs.promises.rm(inside(dir, rel), {force: true});
    }
    if (moved.includes(TIMINGS_JSON)) {
      // The timings count as made from the narration only while they are not older than it.
      step = 'date the narration before the timings';
      const timings = await fs.promises.stat(path.join(dir, TIMINGS_JSON));
      const script = await fs.promises.stat(path.join(dir, 'SCRIPT.md')).catch(() => null);
      if (script && script.mtimeMs > timings.mtimeMs) await fs.promises.utimes(path.join(dir, 'SCRIPT.md'), script.atime, new Date(timings.mtimeMs - 1));
    }
    step = 'record the new recording in the project';
    await updateProject(projectId, (p) => {
      p.audio = {file: VOICEOVER_WAV, original: plan.original ?? p.audio?.original ?? VOICEOVER_WAV, duration: opts.duration};
      if (opts.source) p.source = opts.source;
    });
  } catch (e) {
    log('error', CONTEXT, 'the new voiceover could not be put in place; putting the previous one back', {projectId, step, moved}, e);
    await restoreVoice(projectId).catch((err) => log('error', CONTEXT, 'the previous voiceover could not be put back after a failed swap; it is still kept, and discarding changes tries again', {projectId}, err));
    throw e;
  }
  log('info', CONTEXT, 'new voiceover in place', {projectId, outcome: opts.outcome, moved: moved.length, removed: plan.remove.length, ms: Math.round(performance.now() - t0)});
  return {moved, removed: plan.remove, manifest};
};

// ---------------------------------------------------------------- back to the previous voiceover, or on without it

const restoring = new Map<string, Promise<boolean>>();

const restore = async (projectId: string): Promise<boolean> => {
  const dir = projectDir(projectId);
  const t0 = performance.now();
  const manifest = readManifest(dir);
  if (!manifest) {
    // Nothing was set aside, so nothing of the project was touched. A record of a replacement
    // that is not at work has nothing left to say about a project that returns to its last save.
    if (!revoiceActive(dir) && fs.existsSync(revoiceDir(dir))) await clearRevoice(dir);
    return false;
  }
  let back = 0;
  let missing = 0;
  for (const rel of manifest.files) {
    const kept = path.join(keptDir(dir), rel);
    const to = inside(dir, rel);
    try {
      await fs.promises.mkdir(path.dirname(to), {recursive: true});
      await fs.promises.rename(kept, to);
      back++;
      log('debug', CONTEXT, 'previous file put back', {projectId, file: rel});
    } catch (e) {
      if (!isErrno(e, 'ENOENT')) {
        log('error', CONTEXT, 'a file of the previous voiceover could not be put back; what was kept stays, so this can be tried again', {projectId, file: rel, back}, e);
        throw e;
      }
      // Put back by a run of this that was interrupted.
      missing++;
      log('warn', CONTEXT, 'a kept file is no longer set aside; taken as already put back', {projectId, file: rel});
    }
  }
  for (const rel of manifest.absent) await fs.promises.rm(inside(dir, rel), {force: true});
  let clips = 0;
  for (const rel of manifest.clips) {
    const to = inside(dir, rel);
    if (await exists(to)) continue;
    try {
      await fs.promises.mkdir(path.dirname(to), {recursive: true});
      await fs.promises.rename(path.join(keptDir(dir), rel), to);
      clips++;
    } catch (e) {
      if (!isErrno(e, 'ENOENT')) log('warn', CONTEXT, 'a kept scene clip could not be put back; the scene renders again', {projectId, clip: rel}, e);
    }
  }
  await updateProject(projectId, (p) => {
    p.audio = manifest.audio;
    if (manifest.source) p.source = manifest.source;
    else delete p.source;
  });
  await clearRevoice(dir);
  log('info', CONTEXT, 'previous voiceover put back', {projectId, files: back, alreadyBack: missing, removed: manifest.absent.length, clips, ms: Math.round(performance.now() - t0)});
  return true;
};

/** Discard returns to the previous voiceover: its files, the project's audio record and where the
 * project came from, then removes everything the replacement kept. True when there was something
 * to put back. Safe to call again after an interruption, and calls for one project never overlap. */
export const restoreVoice = (projectId: string): Promise<boolean> => {
  const running = restoring.get(projectId);
  if (running) return running;
  const run = restore(projectId).finally(() => restoring.delete(projectId));
  restoring.set(projectId, run);
  return run;
};

/** Save keeps the new voiceover: what was kept of the previous one is removed, and with it the
 * record of the replacement and anything still staged. */
export const clearRevoice = async (dir: string): Promise<void> => {
  const had = fs.existsSync(revoiceDir(dir));
  try {
    await fs.promises.rm(revoiceDir(dir), {recursive: true, force: true, maxRetries: 2, retryDelay: 100});
  } catch (e) {
    log('error', CONTEXT, 'the folder of the voiceover replacement could not be removed', {dir}, e);
    throw e;
  } finally {
    states.delete(dir);
  }
  if (had) log('info', CONTEXT, 'voiceover replacement cleared', {dir});
};

/** A replacement leaves the build marked as running while it works; when it is given up or found
 * interrupted the project must not look busy any more. Builds of another kind are left alone. */
const endBuild = (projectId: string): Promise<Project> =>
  updateProject(projectId, (p) => {
    if (p.build.kind !== 'revoice') return;
    // Nothing of the replacement stays on the build: a later build or the page would read it as one.
    const {kind: _k, stage: _s, detail: _d, progress: _p, sceneJobs: _j, ...rest} = p.build;
    p.build = {...rest, state: p.build.state === 'running' ? 'done' : p.build.state, finishedAt: new Date().toISOString()};
  });

/**
 * Gives up a replacement that is no longer at work (its job has returned, or the application was
 * closed under it): the project returns to its last save. `reason` is what the record says while
 * that happens. The order matters, because a discard is refused while a replacement or a build
 * counts as running: first the replacement stops counting as active, then the build is marked as
 * finished, then changes are discarded (which puts the previous voiceover back). True when a
 * previous voiceover was put back; false when the new one had not been put in place yet.
 */
export const abandonRevoice = async (projectId: string, reason: string): Promise<boolean> => {
  const dir = projectDir(projectId);
  if (!hasSnapshot(dir)) {
    await clearRevoice(dir);
    await endBuild(projectId);
    log('info', CONTEXT, 'voiceover replacement given up before the new voiceover was in place', {projectId, reason});
    return false;
  }
  updateState(dir, (s) => {
    s.phase = 'failed';
    s.error = reason;
  });
  await endBuild(projectId);
  try {
    await discardChanges(projectId);
  } catch (e) {
    // The recording and the timings at least must not stay half replaced.
    log('error', CONTEXT, 'changes could not be discarded while giving up a voiceover replacement; putting the previous voiceover back on its own', {projectId, reason}, e);
    await restoreVoice(projectId);
    throw e;
  }
  if (fs.existsSync(revoiceDir(dir))) await clearRevoice(dir);
  log('info', CONTEXT, 'voiceover replacement given up; the project is at its last save', {projectId, reason});
  return true;
};

/** What start-up did about a replacement a previous run left behind. none: there was nothing.
 * cleared: nothing of the project had been touched; the leftovers are gone. restored: it stopped
 * in the middle of the swap and the project is back at its last save. interrupted: the new
 * voiceover is in place and scenes were being remade; the creator can retry, save or discard.
 * kept: it had finished or failed already and is left as it is. */
export type Recovery = 'none' | 'cleared' | 'restored' | 'interrupted' | 'kept';

/** At start-up: puts a replacement that a previous run left unfinished into a state the creator
 * can continue or discard from. */
export const recoverRevoice = async (projectId: string): Promise<Recovery> => {
  const dir = projectDir(projectId);
  if (!fs.existsSync(revoiceDir(dir))) return 'none';
  const state = readState(dir);
  const phase = state?.phase ?? null;
  let outcome: Recovery;
  if (!state) {
    if (hasSnapshot(dir)) {
      // The files say a new voiceover is in place; without a record nobody knows how far the
      // scenes got. Save and Discard both still work from here.
      log('error', CONTEXT, 'a voiceover replacement left a kept voiceover but no readable record; the project counts as unsaved until it is saved or discarded', {projectId});
      outcome = 'kept';
    } else {
      await clearRevoice(dir);
      outcome = 'cleared';
    }
    await endBuild(projectId);
  } else if (state.phase === 'analysing' || state.phase === 'asking') {
    if (hasSnapshot(dir)) {
      await abandonRevoice(projectId, 'interrupted while the new voiceover was being put in place');
      outcome = 'restored';
    } else {
      await clearRevoice(dir);
      await endBuild(projectId);
      outcome = 'cleared';
    }
  } else if (state.phase === 'swapped' || state.phase === 'agents') {
    updateState(dir, (s) => {
      s.phase = 'failed';
      s.error = 'interrupted — retry to continue';
    });
    await endBuild(projectId);
    outcome = 'interrupted';
  } else {
    await endBuild(projectId);
    outcome = 'kept';
  }
  log(outcome === 'kept' ? 'debug' : 'warn', CONTEXT, 'voiceover replacement of a previous run looked at', {projectId, phase, outcome});
  return outcome;
};
