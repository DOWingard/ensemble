// Project persistence: projects/<id>/project.json plus derived views. All writes to project.json go
// through updateProject (serialised per project, atomic rename, then a 'project' broadcast).
import {randomBytes} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import type {voiceTimeline as VoiceTimelineFn} from '@stack/lib/voice';
import {isSceneFolders, pruneSceneFolders} from '../../shared/folders';
import type {StagePlay} from '../../shared/stageplay';
import {parseSceneHeader as parseHeader, type SceneHeader as HeaderFields} from '../../shared/sceneHeader';
import {
  DEFAULT_STACK,
  PROJECT_ID_RE,
  SCENE_ID_RE,
  type AgentState,
  type ChannelBrief,
  type Project,
  type ProjectMode,
  type ProjectVisuals,
  type ProjectSummary,
  type ProjectView,
  type ResolvedClip,
  type SceneId,
  type SceneMeta,
  type SceneRuntime,
  type StyleResponse,
  type VerseSaveResult,
  type VoiceTimings,
  VERSE_ID,
} from '../../shared/types';
import {agentState, stopAgent} from '../agent/chat';
import {audioDirty, audioRev, commitAudio, discardAudio, forgetAudio} from '../audio/store';
import {sourceFiles} from '../build/scaffold';
import {writeStageplay, writeStageplayText} from '../build/stageplay';
import {projectChannel} from '../channel';
import {exportJob} from '../export/jobs';
import {CONFIG} from '../config';
import {bus} from '../events';
import {changedSince, ensureHistory, hasUnrecorded, lastEntry, record, revertTo} from '../history';
import {pinStyle, profileName, profileStyleFile, readStyle, repinStyle, snapshotFile, styleFileOf, styleHash} from '../style';
import {broadcast, clientCount} from '../hub';
import {log} from '../log';
import {sceneRuntime, setSceneStatus} from '../render/queue';
import {clipTransitions} from '../build/story';
import {gridProblem} from '../build/timing';
import {clearRevoice, hasSnapshot, restoreVoice, revoiceActive, revoiceView} from '../revoice/snapshot';
import {restoreBase, writeBackOnSave} from '../verse/writeback';
import {StudioError, badRequest, conflict, notFound, refuseVerse} from './errors';
import {refreshProjectDocs, scaffoldProject} from './scaffold';

/** Extensions accepted for the voiceover upload. */
export const AUDIO_EXTENSIONS = ['wav', 'mp3', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'webm', 'mp4'] as const;

// ---------------------------------------------------------------- voice timeline (from the stack)

// The stack's voiceTimeline is the single implementation of slot → frame maths (the Player, the
// render bundle and the server all use it). It is loaded from STACK_DIR at boot so an overridden
// stack location is honoured.
let voiceTimelineFn: typeof VoiceTimelineFn | null = null;
let voiceLoading: Promise<void> | null = null;

/** Loads voiceTimeline from `<STACK_DIR>/src/lib/voice.ts`. Awaited at boot; safe to call again. */
export const loadVoiceTimeline = async (): Promise<void> => {
  if (voiceTimelineFn) return;
  voiceLoading ??= (async () => {
    const file = path.join(CONFIG.stackDir, 'src', 'lib', 'voice.ts');
    try {
      const mod = (await import(pathToFileURL(file).href)) as {voiceTimeline?: unknown};
      if (typeof mod.voiceTimeline !== 'function') throw new Error(`${file} does not export voiceTimeline`);
      voiceTimelineFn = mod.voiceTimeline as typeof VoiceTimelineFn;
      log('info', 'store', 'voice timeline loaded from the stack', {file});
    } catch (e) {
      log('error', 'store', 'could not load the stack voice timeline', {file}, e);
      voiceLoading = null;
      throw e;
    }
  })();
  return voiceLoading;
};

// ---------------------------------------------------------------- paths & helpers

/** The folder of a project. The Channelverse is reached the same way, under its reserved id; its
 * folder is not in the projects folder. */
export const projectDir = (id: string): string => {
  if (id === VERSE_ID) return CONFIG.verseDir;
  if (typeof id !== 'string' || !PROJECT_ID_RE.test(id)) throw badRequest(`invalid project id "${String(id).slice(0, 80)}"`);
  return path.join(CONFIG.projectsDir, id);
};

/** URL under which the API serves a project file (project-relative path, forward slashes). */
export const fileUrl = (id: string, rel: string): string =>
  `/api/projects/${id}/files/${rel.split(/[\\/]+/).filter(Boolean).map(encodeURIComponent).join('/')}`;

/**
 * The voiceover's address, versioned by its file's modification time: a replaced voiceover, or one
 * put back by a Discard, has a new address, so a page that holds the old file fetches the new one.
 * Without the file (it is being swapped) the address carries no version.
 */
export const voiceoverUrl = async (id: string, rel: string): Promise<string> => {
  const url = fileUrl(id, rel);
  try {
    const st = await fs.stat(path.join(projectDir(id), rel));
    return `${url}?v=${Math.round(st.mtimeMs)}`;
  } catch (e) {
    log('warn', 'store', 'the voiceover file could not be read; its address carries no version', {id, file: rel}, e);
    return url;
  }
};

const isErrno = (e: unknown, code: string) => (e as NodeJS.ErrnoException)?.code === code;
const pathExists = (file: string) => fs.access(file).then(() => true, () => false);

const writeJsonAtomic = async (file: string, data: unknown) => {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const fh = await fs.open(tmp, 'w');
    try {
      await fh.writeFile(JSON.stringify(data, null, 2) + '\n');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmp, file);
  } catch (e) {
    log('error', 'store', 'atomic write failed', {file}, e);
    await fs.rm(tmp, {force: true}).catch(() => undefined);
    throw e;
  }
};

/** Runs `fn` after every earlier call with the same key has settled (per-project serialisation). */
const serialise = <T>(chains: Map<string, Promise<unknown>>, key: string, fn: () => Promise<T>): Promise<T> => {
  const prev = chains.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.catch(() => undefined);
  chains.set(key, settled);
  void settled.then(() => {
    if (chains.get(key) === settled) chains.delete(key);
  });
  return next;
};

const warnedOnce = new Set<string>();
const warnOnce = (key: string, message: string, extra: Record<string, unknown>, e?: unknown) => {
  if (warnedOnce.has(key)) return;
  warnedOnce.add(key);
  log('warn', 'store', message, extra, e);
};

// ---------------------------------------------------------------- load / validate

const isProject = (p: unknown, id: string): p is Project => {
  const o = p as Project;
  return (
    !!o &&
    typeof o === 'object' &&
    o.version === 1 &&
    o.id === id &&
    typeof o.name === 'string' &&
    typeof o.fps === 'number' &&
    typeof o.width === 'number' &&
    typeof o.height === 'number' &&
    typeof o.brief === 'string' &&
    (o.mode === 'quantitative' || o.mode === 'auto') &&
    Array.isArray(o.scenes) &&
    !!o.timeline &&
    Array.isArray(o.timeline.slots) &&
    !!o.build &&
    typeof o.build.state === 'string' &&
    !!o.agent &&
    typeof o.agent === 'object' &&
    !!o.exports &&
    typeof o.exports === 'object' &&
    (o.sceneFolders === undefined || isSceneFolders(o.sceneFolders))
  );
};

export const loadProject = async (id: string): Promise<Project> => {
  const file = path.join(projectDir(id), 'project.json');
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    if (isErrno(e, 'ENOENT') || isErrno(e, 'ENOTDIR')) throw notFound(`project "${id}" not found`);
    log('error', 'store', 'cannot read project.json', {id, file}, e);
    throw e;
  }
  let p: unknown;
  try {
    p = JSON.parse(text);
  } catch (e) {
    log('error', 'store', 'project.json is not valid JSON', {id, file}, e);
    throw new Error(`project "${id}": project.json is not valid JSON`);
  }
  if (!isProject(p, id)) {
    log('error', 'store', 'project.json does not match the project schema', {id, file});
    throw new Error(`project "${id}": project.json is invalid`);
  }
  return p;
};

// ---------------------------------------------------------------- saved or not

/** project.json as it was at the last save. The history leaves project.json out, so the parts of
 * it the creator arranges by hand are kept here for "discard unsaved changes". */
const savedCopyFile = (dir: string) => path.join(dir, '.studio', 'saved-project.json');
/** Those parts: what plays in which slot, the audio mix, and the scene folders. Each part is
 * compared as text with the saved copy, and a discard puts each back from it. */
const arrangedParts = (p: Project) => ({slots: p.timeline.slots, audioMix: p.audioMix ?? null, sceneFolders: p.sceneFolders ?? null});
const arranged = (p: Project) => JSON.stringify(arrangedParts(p));

const readSavedCopy = async (dir: string): Promise<Project | null> => {
  try {
    return JSON.parse(await fs.readFile(savedCopyFile(dir), 'utf8')) as Project;
  } catch (e) {
    if (!isErrno(e, 'ENOENT')) log('warn', 'store', 'the copy of project.json from the last save is unreadable; the arrangement is not compared with it', {dir}, e);
    return null;
  }
};

/** True for a draft, and for a saved project that differs from its last save: file changes since
 * (recorded or not), a different arrangement, or work in progress that is about to change it. */
export const hasUnsaved = async (project: Project): Promise<boolean> => {
  // The Channelverse has no save point: every change to it takes effect at once, and undo is the
  // way back.
  if (project.id === VERSE_ID) return false;
  if (project.draft) return true;
  const dir = projectDir(project.id);
  // A replaced voiceover that was not saved yet: the recording is outside the history, and a
  // replacement that only moved beats changed no file the history follows.
  if (hasSnapshot(dir)) return true;
  // While a build or the agent is writing, the tree is changing by definition; say so without reading it mid-write.
  if (project.build.state === 'running' || agentBusy(project.id)) return true;
  // A project last saved before save points were kept has only its unrecorded changes to compare.
  if (project.savedEntry === undefined ? await hasUnrecorded(dir) : await changedSince(dir, project.savedEntry)) return true;
  // The stored audio is outside the history too.
  if (await audioDirty(dir)) return true;
  const saved = await readSavedCopy(dir);
  return !!saved && arranged(saved) !== arranged(project);
};

/** What leaving this project would leave behind, asked before another project takes the window
 * or the application closes. */
export const projectActivity = async (id: string): Promise<{id: string; name: string; draft: boolean; unsaved: boolean; building: boolean; agentBusy: boolean}> => {
  const project = await loadProject(id);
  return {id, name: project.name, draft: !!project.draft, unsaved: await hasUnsaved(project), building: project.build.state === 'running', agentBusy: agentBusy(id)};
};

// ---------------------------------------------------------------- updates

const writeChains = new Map<string, Promise<unknown>>();

/** Serialised read-modify-write of project.json; broadcasts the new view. `mutate` may throw
 * (e.g. a 409) to abort without writing. Unchanged projects are not rewritten. */
export const updateProject = async (id: string, mutate: (p: Project) => void): Promise<Project> =>
  serialise(writeChains, id, async () => {
    const p = await loadProject(id);
    const before = JSON.stringify(p);
    mutate(p);
    if (JSON.stringify(p) === before) return p;
    p.updatedAt = new Date().toISOString();
    await writeJsonAtomic(path.join(projectDir(id), 'project.json'), p);
    log('debug', 'store', 'project updated', {id});
    void broadcastView(id);
    return p;
  });

// ---------------------------------------------------------------- listing & creation

export const listProjects = async (): Promise<ProjectSummary[]> => {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(CONFIG.projectsDir, {withFileTypes: true});
  } catch (e) {
    if (isErrno(e, 'ENOENT')) {
      log('warn', 'store', 'projects directory does not exist yet', {dir: CONFIG.projectsDir});
      return [];
    }
    log('error', 'store', 'cannot list the projects directory', {dir: CONFIG.projectsDir}, e);
    throw e;
  }
  const out: ProjectSummary[] = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !PROJECT_ID_RE.test(ent.name)) continue;
    // The Channelverse lives outside the projects folder and is never listed. A folder of its name
    // in here cannot be opened as a project: the name resolves to the Channelverse.
    if (ent.name === VERSE_ID) {
      log('warn', 'store', 'a folder with the reserved name of the Channelverse is in the projects folder; it is not a project and is not listed', {folder: ent.name, dir: CONFIG.projectsDir});
      continue;
    }
    try {
      const p = await loadProject(ent.name);
      out.push({
        id: p.id,
        name: p.name,
        updatedAt: p.updatedAt,
        duration: p.audio?.duration ?? null,
        sceneCount: p.scenes.length,
        buildState: p.build.state,
        draft: !!p.draft,
      });
    } catch (e) {
      log('warn', 'store', 'skipping a folder without a valid project.json', {folder: ent.name}, e);
    }
  }
  out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return out;
};

const slugify = (name: string) =>
  name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '') || 'project';

const randomSuffix = () => {
  let s = '';
  while (s.length < 4) s += randomBytes(4).readUInt32BE(0).toString(36);
  return s.slice(-4);
};

/** Landscape canvas of the channel style: the size and frame rate every project renders at. */
export const styleCanvas = async (): Promise<{width: number; height: number; fps: number}> => {
  let style: unknown;
  try {
    style = JSON.parse(await fs.readFile(CONFIG.styleFile, 'utf8'));
  } catch (e) {
    log('error', 'store', 'cannot read the channel style file', {file: CONFIG.styleFile}, e);
    throw new Error(`cannot read the channel style file ${CONFIG.styleFile}`);
  }
  const f = (style as {canvas?: {formats?: {landscape?: {width?: unknown; height?: unknown; fps?: unknown}}}})?.canvas?.formats?.landscape;
  const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
  if (!f || !ok(f.width) || !ok(f.height) || !ok(f.fps)) {
    log('error', 'store', 'channel style has no valid canvas.formats.landscape {width,height,fps}', {file: CONFIG.styleFile, landscape: f});
    throw new Error('channel style is missing canvas.formats.landscape width/height/fps');
  }
  return {width: f.width, height: f.height, fps: f.fps};
};

const moveFile = async (from: string, to: string) => {
  try {
    await fs.rename(from, to);
  } catch (e) {
    if (!isErrno(e, 'EXDEV')) throw e;
    log('debug', 'store', 'upload is on another filesystem; copying instead of renaming', {from, to});
    await fs.copyFile(from, to);
    await fs.rm(from, {force: true});
  }
};

/** Creates and scaffolds the project directory, imports the audio, writes project.json (build.state='none'). */
/** Creates an empty folder for a new project named `name` and returns its id (slug + suffix). */
const allocateProjectDir = async (name: string): Promise<{id: string; dir: string}> => {
  await fs.mkdir(CONFIG.projectsDir, {recursive: true});
  for (let attempt = 0; ; attempt++) {
    const id = `${slugify(name)}-${randomSuffix()}`;
    // An id always ends in a suffix, so this cannot happen; whatever hands out ids later is held
    // to it here, because the reserved id would resolve to the Channelverse's folder.
    if (id === VERSE_ID) {
      log('error', 'store', 'a new project was about to get the reserved id of the Channelverse', {id, name});
      throw conflict(`the id "${VERSE_ID}" is reserved for the Channelverse; a project cannot have it`);
    }
    const dir = projectDir(id);
    try {
      await fs.mkdir(dir);
      return {id, dir};
    } catch (e) {
      if (!isErrno(e, 'EEXIST') || attempt >= 8) {
        log('error', 'store', 'cannot create the project directory', {id, dir}, e);
        throw e;
      }
      log('debug', 'store', 'project id collision; picking another suffix', {id});
    }
  }
};

const cleanName = (raw: string) => raw.trim().replace(/\s+/g, ' ').slice(0, 120);

const agentBusy = (id: string): boolean => {
  try {
    return agentState(id).busy;
  } catch (e) {
    log('debug', 'store', 'agent state unavailable; assuming the agent is idle', {id}, e);
    return false;
  }
};

/** 409 with a code the page acts on: a draft is saved under a name. */
const needsName = () => Object.assign(new StudioError(409, 'this project has not been saved yet; give it a name'), {code: 'needs-name'});

/** 409: a save made while a voiceover replacement runs would put the save point in the middle of
 * it, and a discard could then no longer return to the voiceover before. */
const revoiceRunning = () => Object.assign(conflict('The voiceover replacement is still running; save when it has finished.'), {code: 'revoice-running'});

/** The write-back to the Channelverse of a save or a finished build. Never throws: a failure is
 * the result. */
const writeBack = async (id: string, cause: Parameters<typeof writeBackOnSave>[1]): Promise<VerseSaveResult | null> => {
  try {
    return await writeBackOnSave(id, cause);
  } catch (e) {
    log('error', 'store', 'the write-back to the Channelverse failed; the project itself is saved', {id, cause}, e);
    return {error: (e as Error)?.message ?? String(e)};
  }
};

/** Save: makes the project as it is now its saved state. File changes not yet in the history are
 * recorded as one checkpoint, the newest entry becomes the point "discard unsaved changes" returns
 * to, and the arrangement in project.json is copied beside it. A draft is saved under `rawName`
 * and stops being one. While the agent or a build is mid-change nothing is recorded: what they
 * are writing lands after the save point and counts as unsaved when they finish. `commit` is the
 * number of the checkpoint entry, or null when nothing had changed. `verse` is what the save gave
 * the Channelverse (null: nothing). Refused while a voiceover replacement runs. */
export const saveProject = async (id: string, rawName?: unknown): Promise<{savedAt: string; commit: number | null; deferred: boolean; name: string; verse: VerseSaveResult | null}> => {
  refuseVerse(id, 'is not saved: every change to it takes effect at once');
  const project = await loadProject(id);
  const dir = projectDir(id);
  if (revoiceActive(dir)) throw revoiceRunning();
  const name = typeof rawName === 'string' ? cleanName(rawName) : '';
  if (project.draft && !name) throw needsName();
  const deferred = project.build.state === 'running' || agentBusy(id);
  let commit: number | null = null;
  if (!deferred) {
    try {
      commit = await record(dir, 'save: checkpoint');
    } catch (e) {
      log('error', 'store', 'recording the save checkpoint failed; the files on disk are unaffected', {id}, e);
      throw e;
    }
  }
  // The stored audio as it is now is the saved audio. Called outside the project's write chain
  // (the audio store serialises itself first, then writes the project); a failure fails the save.
  try {
    await commitAudio(dir);
  } catch (e) {
    log('error', 'store', 'the stored audio could not be saved; the project is not saved', {id}, e);
    throw e;
  }
  const entry = await lastEntry(dir);
  const savedAt = new Date().toISOString();
  let staleFiled: SceneId[] = [];
  const saved = await updateProject(id, (p) => {
    p.savedAt = savedAt;
    p.savedEntry = entry;
    if (p.draft) {
      delete p.draft;
      p.name = name;
    }
    // Scenes that are gone were kept in their folders so an undo could bring them back there; a
    // save is where that stops.
    const pruned = pruneSceneFolders(p.sceneFolders, new Set(p.scenes.map((sc) => sc.id)));
    staleFiled = Object.keys(p.sceneFolders?.of ?? {}).filter((sceneId) => !(sceneId in (pruned?.of ?? {})));
    if (pruned) p.sceneFolders = pruned;
    else delete p.sceneFolders;
  });
  if (staleFiled.length) log('info', 'projects', 'stale folder entries dropped on save', {id, dropped: staleFiled});
  try {
    await writeJsonAtomic(savedCopyFile(dir), saved);
  } catch (e) {
    // The save stands; only a later discard cannot put the arrangement back.
    log('error', 'store', 'could not keep a copy of project.json for the save; a discard will leave the arrangement as it is', {id}, e);
  }
  if (project.draft) {
    // The documents the agents read carry the project's name.
    await refreshProjectDocs(dir, {id, name: saved.name}).catch((e) => log('warn', 'store', 'the project documents could not be rewritten for the new name; they follow when the project is next opened', {id}, e));
  }
  // The new voiceover is kept: what was held of the previous one goes.
  await clearRevoice(dir).catch((e) => log('error', 'store', 'what was kept of the previous voiceover could not be removed after the save; the save stands', {id}, e));
  // The save stands whatever happens to the write-back; the Channelverse is told in every case,
  // also when what is on disk is not final yet, so it can put the write-back aside or say why
  // there is none.
  const settled = !deferred && (saved.build.state === 'none' || saved.build.state === 'done');
  const verse = await writeBack(id, settled ? 'save' : 'save-pending');
  log('info', 'store', project.draft ? 'draft saved for the first time' : 'project saved', {id, name: saved.name, commit, entry, deferred, verse: verse ? Object.keys(verse) : null});
  return {savedAt, commit, deferred, name: saved.name, verse};
};

/** What a build makes belongs to the saved project it was made for: when a build finishes, a saved
 * project's save point moves to the build's result, arrangement included. A draft has none. */
export const adoptBuild = async (id: string): Promise<void> => {
  const project = await loadProject(id);
  if (project.draft) return;
  const dir = projectDir(id);
  const entry = await lastEntry(dir);
  const before = await readSavedCopy(dir);
  // The sounds the build stored belong to the save point too (outside the project's write chain,
  // as in saveProject).
  await commitAudio(dir);
  const saved = await updateProject(id, (p) => {
    p.savedEntry = entry;
  });
  // The build made the scenes, their slots and its sounds; the folders are the creator's alone.
  // Folder changes made while the build ran therefore stay unsaved, and a discard returns them.
  const copy: Project = {...saved};
  if (before) {
    if (before.sceneFolders) copy.sceneFolders = before.sceneFolders;
    else delete copy.sceneFolders;
  }
  await writeJsonAtomic(savedCopyFile(dir), copy);
  log('info', 'store', 'save point moved to the finished build', {id, entry});
  // What the build made reaches the Channelverse now, not only at a later Save with nothing to save.
  if (id !== VERSE_ID) await writeBack(id, 'build');
};

/** Discard unsaved changes of a saved project: its files go back to the last save (one history
 * entry, which undo can take back) and the arrangement with them. A working agent is stopped
 * first. Refused until the project's build has finished: what a build makes is kept, and a
 * half-built project has no state to return to that its build could carry on from. */
export const discardChanges = async (id: string): Promise<{files: number; skipped: number}> => {
  refuseVerse(id, 'has nothing to discard: use Undo');
  const project = await loadProject(id);
  if (project.draft) throw badRequest('a draft has no save to return to');
  if (project.build.state !== 'done') throw conflict(project.build.state === 'running' ? 'the build is still running; changes can be discarded when it has finished' : 'the build of this project has not finished; changes can be discarded once it has');
  const dir = projectDir(id);
  const t0 = performance.now();
  if (agentBusy(id)) {
    log('info', 'store', 'stopping the agent before discarding changes', {id});
    await stopAgent(id);
  }
  // A project last saved before save points were kept returns to its newest entry: only changes
  // not recorded yet are discarded.
  const to = project.savedEntry ?? (await lastEntry(dir));
  // Putting a previous voiceover back changes the timing of every scene; renders wait until the
  // files, the recording and the arrangement are all back.
  const voice = hasSnapshot(dir);
  if (voice) bus.emitEvent('agent-turn-start', {projectId: id, label: 'revoice'});
  try {
    const out = await revertTo(dir, to, 'discard unsaved changes');
    // Outside the project's write chain: the audio store serialises itself first.
    const audio = await discardAudio(dir);
    try {
      restoreBase(dir);
    } catch (e) {
      log('error', 'store', 'what the project remembers of its last write-back to the Channelverse could not be put back; the discard goes on', {id}, e);
    }
    const voiceRestored = await restoreVoice(id);
    const saved = await readSavedCopy(dir);
    if (saved) {
      await updateProject(id, (p) => {
        p.timeline = saved.timeline;
        if (saved.audioMix) p.audioMix = saved.audioMix;
        else delete p.audioMix;
        if (saved.sceneFolders) p.sceneFolders = saved.sceneFolders;
        else delete p.sceneFolders;
      });
    }
    log('info', 'store', 'unsaved changes discarded', {id, to, files: out.files, skipped: out.skipped, arrangement: !!saved, audio, voiceRestored, ms: Math.round(performance.now() - t0)});
    return {files: out.files, skipped: out.skipped};
  } finally {
    if (voice) {
      let touched: string[] = [];
      try {
        touched = sourceFiles(dir);
      } catch (e) {
        log('warn', 'store', 'could not list the source files after the discard; scenes re-render when they are next touched', {id}, e);
      }
      bus.emitEvent('agent-turn-end', {projectId: id, label: 'revoice', touched, ok: true});
    }
  }
};

/** Forgets what this module remembers about a project that is being removed. */
export const forgetProject = (id: string): void => {
  opened.delete(id);
  timingsCache.delete(id);
  forgetAudio(projectDir(id));
  for (const key of [...headerErrors.keys()]) if (key.startsWith(`${id}/`)) headerErrors.delete(key);
};

// Save As copies a project folder. Derived caches (render bundles, stills, captures, MP4 export
// segments) are rebuilt on demand and exports reference the original folder's clips, so they are
// left behind. Large media that is only ever replaced by rename (clips, thumbnails, the voiceover)
// is hard-linked instead of copied.
// Also left behind: what the stored audio keeps for a discard and its scratch folders (the copy
// is saved as it stands), what a voiceover replacement kept of the previous voiceover (the copy
// keeps the new one), and the write-backs to the Channelverse that are still waiting (they are the
// original's to deliver). What the project took from the Channelverse and what it remembers of
// its last write-back are copied. Stored samples are only ever replaced by rename, so they are
// linked.
const SAVE_AS_SKIP = new Set([
  'exports',
  'node_modules',
  '.studio/bundles',
  '.studio/stills',
  '.studio/captures',
  '.studio/export',
  '.studio/audio/trash',
  '.studio/audio/stage',
  '.studio/audio/tmp',
  '.studio/revoice',
  '.studio/verse-outbox',
]);
const SAVE_AS_LINK = ['renders/', 'assets/', '.studio/thumbs/', 'audio/'];

const copyProjectTree = async (src: string, dst: string, rel = ''): Promise<{copied: number; linked: number}> => {
  let copied = 0;
  let linked = 0;
  for (const ent of await fs.readdir(path.join(src, rel), {withFileTypes: true})) {
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    if (SAVE_AS_SKIP.has(r) || ent.name.startsWith('.tmp-')) continue;
    const from = path.join(src, r);
    const to = path.join(dst, r);
    if (ent.isDirectory()) {
      await fs.mkdir(to, {recursive: true});
      const sub = await copyProjectTree(src, dst, r);
      copied += sub.copied;
      linked += sub.linked;
    } else if (ent.isFile()) {
      if (SAVE_AS_LINK.some((pre) => r.startsWith(pre))) {
        try {
          await fs.link(from, to);
          linked++;
          continue;
        } catch (e) {
          log('debug', 'store', 'hard link failed; copying instead', {file: r, error: (e as Error).message});
        }
      }
      await fs.copyFile(from, to);
      copied++;
    } else if (ent.isSymbolicLink()) {
      await fs.symlink(await fs.readlink(from), to);
    }
  }
  return {copied, linked};
};

/** The style the project is previewed and rendered with, and the profile's style now. */
export const projectStyle = async (id: string): Promise<StyleResponse> => {
  const project = await loadProject(id);
  const dir = projectDir(id);
  const file = styleFileOf(dir);
  const {style, hash} = readStyle(file);
  const pinned = file === snapshotFile(dir);
  const current = {profile: profileName(), hash: styleHash(profileStyleFile())};
  // The record in project.json describes the copy only while the copy is the one it was written for.
  const rec = pinned && project.style?.hash === hash ? project.style : null;
  return {style, hash, profile: rec?.profile ?? current.profile, pinnedAt: rec?.pinnedAt ?? null, current};
};

/** The profile's current style, for a page with no project open. */
export const profileStyle = (): StyleResponse => {
  const {style, hash} = readStyle(profileStyleFile());
  return {style, hash, profile: profileName(), pinnedAt: null, current: {profile: profileName(), hash}};
};

/** Moves the project to the profile's current style as one undo step: the copy is replaced, every
 * clip re-renders (their keys include the style), and undo brings the old style and keys back. */
export const updateProjectStyle = async (id: string): Promise<{changed: boolean; from: string | null; to: string}> => {
  refuseVerse(id, 'has no style of its own');
  const project = await loadProject(id);
  if (project.build.state === 'running') throw conflict('cannot change the style while the build is running');
  if (agentBusy(id)) throw conflict('cannot change the style while the agent is working; wait for it or stop it');
  const dir = projectDir(id);
  // Changes not yet in the history get their own entry, so undoing the style change undoes only that.
  await record(dir, 'chore: snapshot unsaved changes').catch((e) => log('warn', 'store', 'could not record pending changes before the style update; they will share its undo step', {id}, e));
  const result = repinStyle(dir);
  if (!result) {
    log('info', 'store', 'style update: the project already has the profile style', {id});
    return {changed: false, from: styleHash(snapshotFile(dir)), to: styleHash(snapshotFile(dir))};
  }
  await updateProject(id, (p) => {
    p.style = result.record;
  });
  try {
    await record(dir, `style: update to the current style of "${result.record.profile}"`);
  } catch (e) {
    log('error', 'store', 'the style was updated but could not be recorded; undo will not cover it', {id}, e);
  }
  // The documents the agents read quote the style, so they follow it.
  try {
    await refreshProjectDocs(dir, {id, name: project.name});
  } catch (e) {
    log('warn', 'store', 'the project documents could not be rewritten for the new style; they follow when the project is next opened', {id}, e);
  }
  log('info', 'store', 'project style updated', {id, from: result.from?.slice(0, 12) ?? null, to: result.record.hash.slice(0, 12)});
  return {changed: true, from: result.from, to: result.record.hash};
};

/** After an undo: when it changed the style copy, project.json's note about the copy is brought in line. */
export const syncStyleRecord = async (id: string): Promise<void> => {
  const dir = projectDir(id);
  if (!(await pathExists(snapshotFile(dir)))) return;
  const hash = styleHash(snapshotFile(dir));
  const project = await loadProject(id);
  if (project.style?.hash === hash) return;
  await updateProject(id, (p) => {
    p.style = {profile: p.style?.profile ?? profileName(), hash, pinnedAt: new Date().toISOString()};
  });
  log('info', 'store', 'style record brought in line with the style copy', {id, hash: hash.slice(0, 12)});
};

/** Save As: copies the project as it is now under a new name (a new project with its own id and
 * folder, history included), saved; the original returns to its last save, so the changes since
 * live only in the copy. The copy starts a fresh agent chat, since an agent session belongs to the
 * folder it ran in. A draft has no earlier save: it is saved in place under the name instead. */
export const saveProjectAs = async (id: string, rawName: string): Promise<Project> => {
  refuseVerse(id, 'is not saved: every change to it takes effect at once');
  const name = cleanName(rawName);
  if (!name) throw badRequest('a name is required');
  const source = await loadProject(id);
  if (revoiceActive(projectDir(id))) throw revoiceRunning();
  if (source.draft) {
    await saveProject(id, name);
    return loadProject(id);
  }
  if (source.build.state === 'running') throw conflict('cannot save a copy while the build is running');
  if (agentBusy(id)) throw conflict('cannot save a copy while the agent is working; wait for it or stop it');
  const src = projectDir(id);
  const t0 = performance.now();
  // Record pending changes first so the copy's history matches its files.
  await record(src, 'chore: snapshot before Save As').catch((e) => log('warn', 'store', 'recording the changes before Save As failed; copying the files as they are', {id}, e));
  const {id: newId, dir} = await allocateProjectDir(name);
  try {
    const counts = await copyProjectTree(src, dir);
    const now = new Date().toISOString();
    const copy: Project = {
      ...structuredClone(source),
      id: newId,
      name,
      updatedAt: now,
      savedAt: now,
      agent: {sessionId: null, sessionStartedAt: null},
      exports: {},
    };
    await writeJsonAtomic(path.join(dir, 'project.json'), copy);
    // Resumable agent sessions of an unfinished build belong to the original folder too.
    const state = path.join(dir, '.studio/build/state.json');
    try {
      const memo = JSON.parse(await fs.readFile(state, 'utf8')) as Record<string, unknown>;
      memo.sessions = {};
      memo.designSessions = {};
      await writeJsonAtomic(state, memo);
    } catch (e) {
      if (!isErrno(e, 'ENOENT')) log('warn', 'store', 'could not reset build sessions in the copy', {id: newId}, e);
    }
    await scaffoldProject(dir, {id: newId, name});
    await record(dir, `chore: saved as "${name}" from ${id}`).catch((e) => log('warn', 'store', 'could not record the copy in its history; it is usable without that entry', {id: newId}, e));
    // The copy is saved as it stands.
    const saved = await saveProject(newId);
    log('info', 'store', 'project saved as a copy', {from: id, to: newId, name, ...counts, ms: Math.round(performance.now() - t0)});
    // The original keeps what it had at its own last save.
    await discardChanges(id).catch((e) => log('error', 'store', 'the original could not be returned to its last save after Save As; it keeps its unsaved changes', {id}, e));
    return {...copy, savedAt: saved.savedAt};
  } catch (e) {
    log('error', 'store', 'Save As failed; removing the partial copy', {from: id, to: newId}, e);
    await fs.rm(dir, {recursive: true, force: true}).catch((rmErr) => log('error', 'store', 'could not remove the partial copy', {dir}, rmErr));
    throw e;
  }
};

export const createProject = async (input: {
  name: string;
  brief: string;
  audioTmpPath: string;
  audioOriginalName: string;
  mode?: ProjectMode;
  visuals?: ProjectVisuals;
  source?: Project['source'];
  /** The build fills the video with sound effects. */
  fillAudioFx?: boolean;
  /** The stage play the recording was voiced from, already checked; kept as stageplay.json. */
  stageplay?: StagePlay;
  /** The script that play was written as, already checked; kept as stageplay.md. */
  stageplayText?: string;
}): Promise<Project> => {
  const ext = path.extname(input.audioOriginalName ?? '').slice(1).toLowerCase();
  if (!(AUDIO_EXTENSIONS as readonly string[]).includes(ext)) {
    throw badRequest(`unsupported audio type ".${ext}"; use one of ${AUDIO_EXTENSIONS.join(', ')}`);
  }
  const fallbackName = path.basename(input.audioOriginalName, path.extname(input.audioOriginalName)).trim();
  const name = (input.name ?? '').trim().replace(/\s+/g, ' ').slice(0, 120) || fallbackName || 'Untitled';
  const brief = typeof input.brief === 'string' ? input.brief.replace(/\r\n/g, '\n') : '';
  const canvas = await styleCanvas();

  const {id, dir} = await allocateProjectDir(name);

  try {
    await scaffoldProject(dir, {id, name});
    const original = `assets/original.${ext}`;
    await moveFile(input.audioTmpPath, path.join(dir, original));
    await fs.writeFile(path.join(dir, 'brief.md'), brief.trim() ? brief.trim() + '\n' : '');
    // Before the project exists for anyone: its build reads the play from its first step.
    if (input.stageplay) writeStageplay(dir, input.stageplay);
    if (input.stageplay && input.stageplayText) writeStageplayText(dir, input.stageplayText);
    const now = new Date().toISOString();
    const project: Project = {
      version: 1,
      id,
      name,
      createdAt: now,
      updatedAt: now,
      fps: canvas.fps,
      width: canvas.width,
      height: canvas.height,
      audio: null,
      brief,
      mode: input.mode ?? 'auto',
      // Left unset unless given: visualsOf reads an unset value as 2D.
      ...((input.mode ?? 'auto') === 'auto' && input.visuals ? {visuals: input.visuals} : {}),
      // Unsaved until the creator saves it; a discard before that removes the whole project.
      draft: true,
      build: {state: 'none'},
      scenes: [],
      timeline: {slots: []},
      agent: {sessionId: null, sessionStartedAt: null},
      exports: {},
      ...(input.source ? {source: input.source} : {}),
      ...(input.fillAudioFx ? {fillAudioFx: true as const} : {}),
      // The project keeps the style it is created with; later changes to the profile leave it alone.
      style: pinStyle(dir) ?? undefined,
    };
    await writeJsonAtomic(path.join(dir, 'project.json'), project);
    try {
      await ensureHistory(dir);
    } catch (e) {
      // The project is fully usable without history; undo will report nothing to undo.
      log('error', 'store', 'could not create the project history; continuing without it', {id}, e);
    }
    log('info', 'store', 'project created', {id, name, original, mode: project.mode, visuals: project.visuals, briefChars: brief.length, stageplay: !!input.stageplay, stageplayText: !!(input.stageplay && input.stageplayText), ...canvas});
    return project;
  } catch (e) {
    log('error', 'store', 'project creation failed; removing the partial project folder', {id, dir}, e);
    await fs.rm(dir, {recursive: true, force: true}).catch((rmErr) => log('error', 'store', 'could not remove the partial project folder', {dir}, rmErr));
    throw e;
  }
};

/** The voiceover exactly as uploaded (assets/original.<ext>), or null if it is missing. */
export const originalAudioPath = async (id: string): Promise<string | null> => {
  const assets = path.join(projectDir(id), 'assets');
  const names = await fs.readdir(assets).catch(() => [] as string[]);
  const hit = names.find((n) => /^original\.[a-z0-9]+$/.test(n) && (AUDIO_EXTENSIONS as readonly string[]).includes(n.split('.')[1]));
  return hit ? path.join(assets, hit) : null;
};

// ---------------------------------------------------------------- timings & clips

/** The timings as the aligner writes them, with or without the frame grid. A stored grid is
 * checked here, once per read of the file: one that does not tile the video is reported and then
 * ignored by every reader (they count frames from the seconds instead), so a damaged grid never
 * makes a project look as if it had not been aligned. */
const isTimings = (t: unknown): t is VoiceTimings => {
  const o = t as VoiceTimings;
  const shaped =
    !!o &&
    typeof o === 'object' &&
    !!o.audio &&
    typeof o.audio.duration === 'number' &&
    Array.isArray(o.beats) &&
    Array.isArray(o.words) &&
    o.beats.every((b) => typeof b?.start === 'number' && typeof b?.end === 'number') &&
    o.words.every((w) => typeof w?.start === 'number' && typeof w?.end === 'number' && Number.isInteger(w?.beat));
  if (!shaped) return false;
  if (o.grid !== undefined) {
    const why = gridProblem(o);
    if (why) log('error', 'store', 'the frame grid stored with the voice timings is not consistent; frames are counted from the seconds instead', {why, fps: o.grid?.fps});
  }
  return true;
};

const timingsCache = new Map<string, {mtimeMs: number; size: number; timings: VoiceTimings}>();

/** Aligned voice timings (voice/timings.json), or null before alignment or if the file is invalid.
 * The same object is returned while the file is unchanged. */
export const readTimings = async (id: string): Promise<VoiceTimings | null> => {
  const file = path.join(projectDir(id), 'voice', 'timings.json');
  let st: import('node:fs').Stats;
  try {
    st = await fs.stat(file);
  } catch (e) {
    if (isErrno(e, 'ENOENT')) return null;
    log('error', 'store', 'cannot stat voice timings', {id, file}, e);
    throw e;
  }
  const hit = timingsCache.get(id);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.timings;
  let raw: unknown;
  try {
    raw = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (e) {
    // Can happen transiently while the aligner is writing the file.
    log('warn', 'store', 'voice timings are not valid JSON; treating as not aligned', {id, file}, e);
    return null;
  }
  if (!isTimings(raw)) {
    log('warn', 'store', 'voice timings do not match the expected shape; treating as not aligned', {id, file});
    return null;
  }
  timingsCache.set(id, {mtimeMs: st.mtimeMs, size: st.size, timings: raw});
  return raw;
};

/** Slots → frames via the voice timeline (cuts at silence midpoints), same maths as stack voiceTimeline.
 * The scenes channel has one slot per narration beat, so clip i is slot i is beat i. */
export const resolveClips = (project: Project, timings: VoiceTimings | null): {clips: ResolvedClip[]; totalFrames: number} => {
  const audioFrames = project.audio ? Math.round(project.audio.duration * project.fps) : 0;
  if (!timings || !timings.beats.length) {
    if (project.timeline.slots.some((s) => s.sceneId)) {
      warnOnce(`no-timings:${project.id}`, 'scenes are placed but voice timings are missing; the channel cannot be timed', {id: project.id});
    }
    return {clips: [], totalFrames: audioFrames};
  }
  if (!voiceTimelineFn) throw new Error('voice timeline not loaded (loadVoiceTimeline must run at boot)');
  const T = voiceTimelineFn(timings, project.fps);
  const known = new Set(project.scenes.map((s) => s.id));
  const byBeat = new Map<number, SceneId | null>();
  for (const s of project.timeline.slots) {
    if (!Number.isInteger(s.beat) || s.beat < 0 || s.beat >= T.scenes.length) {
      warnOnce(`bad-slot:${project.id}:${s.beat}`, 'timeline slot refers to a beat the timings do not have; ignored', {id: project.id, beat: s.beat, beats: T.scenes.length});
      continue;
    }
    if (byBeat.has(s.beat)) continue;
    if (s.sceneId && !known.has(s.sceneId)) {
      warnOnce(`ghost:${project.id}:${s.sceneId}`, 'timeline slot refers to a scene that is not in the library; shown empty', {id: project.id, sceneId: s.sceneId});
      byBeat.set(s.beat, null);
      continue;
    }
    byBeat.set(s.beat, s.sceneId ?? null);
  }
  // Auto projects fade only where an act starts or ends (treatment.json); quantitative ones fade
  // every scene (the fields stay absent).
  const fades = project.mode === 'auto' ? clipTransitions(projectDir(project.id), T.scenes.length) : null;
  const clips: ResolvedClip[] = T.scenes.map((sc, i) => ({
    slot: i,
    beat: i,
    sceneId: byBeat.get(i) ?? null,
    from: Math.round(sc.start * project.fps),
    frames: sc.frames,
    ...(fades ? fades[i] : {}),
  }));
  return {clips, totalFrames: T.totalFrames};
};

/** Rewrites slots to exactly one per beat (in beat order), keeping valid placements. */
export const normalizeSlots = (project: Project, beatCount: number): void => {
  const byId = new Map(project.scenes.map((s) => [s.id, s]));
  const prev = new Map<number, SceneId | null>();
  for (const s of project.timeline.slots) if (!prev.has(s.beat)) prev.set(s.beat, s.sceneId);
  project.timeline.slots = Array.from({length: beatCount}, (_, beat) => {
    const id = prev.get(beat) ?? null;
    return {beat, sceneId: id && byId.get(id)?.beat === beat ? id : null};
  });
};

/** Places `sceneId` (or clears with null) in channel slot `slot`; 409 if the scene is timed to another beat. */
export const placeScene = async (id: string, slot: number, sceneId: SceneId | null): Promise<Project> => {
  const timings = await readTimings(id);
  return updateProject(id, (p) => {
    if (timings) normalizeSlots(p, timings.beats.length);
    const s = p.timeline.slots[slot];
    if (!s) throw notFound(`slot ${slot} does not exist (the scenes channel has ${p.timeline.slots.length} slots)`);
    if (sceneId === null) {
      s.sceneId = null;
      return;
    }
    const scene = p.scenes.find((x) => x.id === sceneId);
    if (!scene) throw notFound(`scene "${sceneId}" is not in the project`);
    if (scene.beat !== s.beat) throw conflict(`scene "${sceneId}" is timed to beat ${scene.beat}, but slot ${slot} plays beat ${s.beat}`);
    s.sceneId = sceneId;
  });
};

// ---------------------------------------------------------------- views

const safeRuntime = (id: string): Record<SceneId, SceneRuntime> => {
  try {
    return sceneRuntime(id) ?? {};
  } catch (e) {
    warnOnce('runtime-unavailable', 'scene runtime unavailable; views show no render status', {id}, e);
    return {};
  }
};

const safeAgent = (project: Project): AgentState => {
  try {
    return agentState(project.id);
  } catch (e) {
    warnOnce('agent-unavailable', 'agent state unavailable; views show an idle agent', {id: project.id}, e);
    return {sessionId: project.agent.sessionId, busy: false, queue: 0};
  }
};

export const getView = async (id: string): Promise<ProjectView> => {
  await loadVoiceTimeline();
  const project = await loadProject(id);
  const timings = await readTimings(id);
  let resolved: {clips: ResolvedClip[]; totalFrames: number};
  try {
    resolved = resolveClips(project, timings);
  } catch (e) {
    log('error', 'store', 'could not resolve the scenes channel; showing it empty', {id}, e);
    resolved = {clips: [], totalFrames: project.audio ? Math.round(project.audio.duration * project.fps) : 0};
  }
  const dir = projectDir(id);
  const channel = projectChannel(dir);
  return {
    project,
    dir,
    clips: resolved.clips,
    totalFrames: resolved.totalFrames,
    runtime: safeRuntime(id),
    audioUrl: project.audio ? await voiceoverUrl(id, project.audio.file) : null,
    agent: safeAgent(project),
    exportJob: exportJob(id),
    unsaved: await hasUnsaved(project).catch((e) => {
      log('warn', 'store', 'could not tell whether the project has unsaved changes; showing it as unsaved', {id}, e);
      return true;
    }),
    channel: {type: channel.type, stacks: channel.stacks} satisfies ChannelBrief,
    audioRev: await audioRev(dir).catch((e) => {
      log('warn', 'store', 'could not read the revision of the stored audio; the view carries 0', {id}, e);
      return 0;
    }),
    revoice: revoiceView(dir),
  };
};

const broadcasts = new Map<string, {again: boolean}>();

/** Re-broadcasts the full project view (after runtime/agent state changes that alter the view).
 * Calls made while one is in flight coalesce into one more broadcast. Never rejects. */
export const broadcastView = async (id: string): Promise<void> => {
  const inflight = broadcasts.get(id);
  if (inflight) {
    inflight.again = true;
    return;
  }
  const st = {again: false};
  broadcasts.set(id, st);
  try {
    do {
      st.again = false;
      if (clientCount(id) === 0) break;
      const view = await getView(id);
      broadcast(id, {type: 'project', view});
    } while (st.again);
  } catch (e) {
    log('error', 'store', 'could not broadcast the project view', {id}, e);
  } finally {
    broadcasts.delete(id);
  }
};

// ---------------------------------------------------------------- scene headers

export type SceneHeader = ({ok: true} & HeaderFields) | {ok: false; error: string};

/** Line 1 of a scene file (shared/sceneHeader.ts), flattened for the library sync. */
export const parseSceneHeader = (source: string): SceneHeader => {
  const h = parseHeader(source);
  return h.ok ? {ok: true, ...h.header} : h;
};

const safeSetStatus = (id: string, sceneId: SceneId, patch: Partial<SceneRuntime>) => {
  try {
    setSceneStatus(id, sceneId, patch);
  } catch (e) {
    log('warn', 'store', 'could not report scene status', {id, sceneId, patch}, e);
  }
};

const syncChains = new Map<string, Promise<unknown>>();
/** Header errors this module reported, so they can be cleared once the header is fixed. */
const headerErrors = new Map<string, string>();

/** Re-reads `// @scene` headers in scenes/*.tsx, adds/updates/removes library entries, emits 'scenes-synced'. */
export const syncScenesFromDisk = async (id: string): Promise<Project> =>
  serialise(syncChains, id, async () => {
    const dir = projectDir(id);
    const scenesDir = path.join(dir, 'scenes');
    let names: string[];
    try {
      names = await fs.readdir(scenesDir);
    } catch (e) {
      if (!isErrno(e, 'ENOENT')) {
        log('error', 'store', 'cannot read the scenes folder', {id, scenesDir}, e);
        throw e;
      }
      log('warn', 'store', 'scenes folder is missing; recreating it', {id, scenesDir});
      await fs.mkdir(scenesDir, {recursive: true});
      names = [];
    }
    const timings = await readTimings(id);
    const parsed = new Map<SceneId, SceneHeader>();
    for (const name of names) {
      if (!name.endsWith('.tsx') || name.startsWith('.')) continue;
      const sceneId = name.slice(0, -4);
      if (!SCENE_ID_RE.test(sceneId)) {
        warnOnce(`bad-scene-id:${id}:${sceneId}`, 'scene file name is not a valid scene id; ignored', {id, file: `scenes/${name}`, pattern: String(SCENE_ID_RE)});
        continue;
      }
      try {
        const src = await fs.readFile(path.join(scenesDir, name), 'utf8');
        let h = parseSceneHeader(src);
        if (h.ok && timings && h.beat >= timings.beats.length) {
          h = {ok: false, error: `@scene beat=${h.beat} does not exist: the narration has ${timings.beats.length} beats (0–${timings.beats.length - 1})`};
        }
        parsed.set(sceneId, h);
      } catch (e) {
        // Deleted between readdir and read: treat as gone.
        if (!isErrno(e, 'ENOENT')) log('warn', 'store', 'cannot read scene file', {id, sceneId}, e);
      }
    }

    const added: string[] = [];
    const removed: string[] = [];
    const changed: string[] = [];
    const invalid: {sceneId: SceneId; error: string}[] = [];
    const emptied = new Set<number>();
    const replaced: {beat: number; sceneId: SceneId}[] = [];
    const project = await updateProject(id, (p) => {
      const origin: SceneMeta['origin'] = p.build.state === 'running' ? 'build' : 'agent';
      const now = new Date().toISOString();
      const kept: SceneMeta[] = [];
      for (const meta of p.scenes) {
        const h = parsed.get(meta.id);
        if (!h) {
          removed.push(meta.id);
          for (const s of p.timeline.slots) {
            if (s.sceneId !== meta.id) continue;
            s.sceneId = null;
            emptied.add(s.beat);
          }
          continue;
        }
        if (!h.ok) {
          invalid.push({sceneId: meta.id, error: h.error});
          kept.push(meta);
          continue;
        }
        const frameless = h.frameless || undefined;
        if (meta.title !== h.title || meta.beat !== h.beat || !!meta.frameless !== h.frameless || (meta.stack ?? DEFAULT_STACK) !== h.stack) {
          changed.push(meta.id);
          if (meta.beat !== h.beat) {
            for (const s of p.timeline.slots) if (s.sceneId === meta.id && s.beat !== h.beat) s.sceneId = null;
          }
          const next: SceneMeta = {...meta, title: h.title, beat: h.beat};
          if (frameless) next.frameless = true;
          else delete next.frameless;
          // Stored only off the default stack, as frameless is stored only when true.
          if (h.stack !== DEFAULT_STACK) next.stack = h.stack;
          else delete next.stack;
          kept.push(next);
        } else kept.push(meta);
      }
      const known = new Set(p.scenes.map((s) => s.id));
      for (const [sceneId, h] of [...parsed].sort(([a], [b]) => a.localeCompare(b))) {
        if (known.has(sceneId)) continue;
        if (!h.ok) {
          invalid.push({sceneId, error: h.error});
          continue;
        }
        const meta: SceneMeta = {id: sceneId, title: h.title, beat: h.beat, file: `scenes/${sceneId}.tsx`, origin, createdAt: now};
        if (h.frameless) meta.frameless = true;
        if (h.stack !== DEFAULT_STACK) meta.stack = h.stack;
        kept.push(meta);
        added.push(sceneId);
      }
      p.scenes = kept;
      // A placed scene that disappeared (typically an undone variant) gives its slot back to another
      // scene of that beat, preferring the build's canonical one, so the channel keeps no hole.
      for (const s of p.timeline.slots) {
        if (s.sceneId || !emptied.has(s.beat)) continue;
        const same = kept.filter((m) => m.beat === s.beat && !p.timeline.slots.some((o) => o.sceneId === m.id));
        const pick = same.find((m) => /^s\d+$/.test(m.id)) ?? same.sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
        if (!pick) continue;
        s.sceneId = pick.id;
        replaced.push({beat: s.beat, sceneId: pick.id});
      }
    });

    if (replaced.length) log('info', 'store', 'slots of removed scenes given to another scene of their beat', {id, replaced});
    const inLibrary = new Set(project.scenes.map((s) => s.id));
    for (const {sceneId, error} of invalid) {
      if (inLibrary.has(sceneId)) {
        log('warn', 'store', 'scene header invalid; keeping the previous library entry', {id, sceneId, error});
        headerErrors.set(`${id}/${sceneId}`, error);
        safeSetStatus(id, sceneId, {status: 'error', error});
      } else {
        log('warn', 'store', 'new scene file has no valid header; not added to the library yet', {id, sceneId, error});
      }
    }
    // A header that was reported broken and is now valid: clear the error this module set.
    for (const sceneId of inLibrary) {
      const key = `${id}/${sceneId}`;
      const reported = headerErrors.get(key);
      if (reported === undefined || invalid.some((x) => x.sceneId === sceneId)) continue;
      headerErrors.delete(key);
      try {
        const rt = sceneRuntime(id)?.[sceneId];
        if (rt?.status === 'error' && rt.error === reported) safeSetStatus(id, sceneId, {status: 'idle', error: undefined});
      } catch (e) {
        log('debug', 'store', 'could not read scene runtime to clear a header error', {id, sceneId}, e);
      }
    }
    for (const sceneId of removed) headerErrors.delete(`${id}/${sceneId}`);

    if (added.length || removed.length || changed.length) {
      log('info', 'store', 'scene library synced from disk', {id, added, removed, changed});
      bus.emitEvent('scenes-synced', {projectId: id, added, removed, changed});
    } else {
      log('debug', 'store', 'scene library already in sync', {id, scenes: project.scenes.length});
    }
    return project;
  });

// ---------------------------------------------------------------- opening

const opened = new Set<string>();

/** First open of a project in this process: refresh its agent docs and start watching its sources.
 * Idempotent; failures are logged and do not block opening. */
export const projectOpened = async (id: string): Promise<void> => {
  if (opened.has(id)) return;
  opened.add(id);
  try {
    if (id === VERSE_ID) {
      // The Channelverse has documents of its own, written when it is made ready.
      const {ensureVerse} = await import('../verse/project');
      await ensureVerse();
    } else {
      const p = await loadProject(id);
      const dir = projectDir(id);
      await refreshProjectDocs(dir, {id, name: p.name});
    }
  } catch (e) {
    log('error', 'store', 'could not refresh project documents on open', {id}, e);
  }
  try {
    // A project whose history could not be written when it was created gets its first entry here,
    // before anything can change it, so the first change made afterwards is the first thing undo
    // can take back.
    await ensureHistory(projectDir(id));
  } catch (e) {
    log('error', 'store', 'could not open the project history; undo is unavailable until it can be', {id}, e);
  }
  try {
    const {watchProject} = await import('./watch');
    watchProject(id);
  } catch (e) {
    opened.delete(id);
    log('error', 'store', 'could not start watching the project', {id}, e);
  }
};
