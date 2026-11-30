// A project's stored audio: its samples as files in real folders under `<project>/audio/`, the
// registry that names them, and their part in Save and Discard.
//
//   audio/**                          the samples (WAV, 48 kHz, 1 or 2 channels; see wav.ts)
//   .studio/audio/index.json          the registry as it is now
//   .studio/audio/saved.json          the registry as of the last save (absent: nothing was saved)
//   .studio/audio/trash/<id>-<hash>.wav   files deleted or replaced since the last save
//   .studio/audio/stage/, pending.json    a discard that is under way
//   .studio/audio/peaks/<hash>.json   waveforms by content (a cache)
//   .studio/audio/tmp/                scratch of a running import; gone when the import ends
//
// Samples are outside the project's file history (most are too large for it), so this module
// keeps its own journal. A saved file that is deleted or whose content is replaced moves to the
// trash instead of being removed; Save makes the registry the saved one and empties the trash;
// Discard puts back exactly the files and folders of the last save and removes what was added
// since. A file is only ever replaced by renaming another over it, never written in place, so a
// copy of the project may share its files.
//
// Everything here takes the project's folder and imports nothing from the project store. Every
// change runs under one lock per project folder (`withAudio`, and the five functions the project
// store calls take it themselves); whoever also writes the project takes this lock first. The
// slow part of an import (decoding and converting) runs before the lock is taken, in the scratch
// folder, so a long import never holds up a view of the project.
import {randomBytes} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {MIX_RATE} from '../../shared/audioMix';
import type {SampleInfo} from '../../shared/mixPlan';
import {
  AUDIO_DIR,
  AUDIO_LIMITS,
  SAMPLE_ID_RE,
  audioNameEmpty,
  cleanAudioName,
  folderChain,
  folderPathProblem,
  freeName,
  nameKey,
  parentFolder,
  samplePath,
  type AudioRegistry,
  type SampleEncoding,
  type SampleEntry,
  type SampleId,
  type SampleOrigin,
  type SampleView,
  type SavedRegistry,
} from '../../shared/projectAudio';
import {log} from '../log';
import {FF, run} from '../media';
import {StudioError} from '../projects/errors';
import {PEAK_RATE, WavError, fileHash, forgetWav, forgetWavsUnder, readWavInfo, wavIdentity, wavPeaks, type WavInfo} from './wav';

export type AudioErrorCode =
  | 'not-audio'
  | 'too-long'
  | 'sample-limit'
  | 'folder-limit'
  | 'name-taken'
  | 'bad-name'
  | 'bad-folder'
  | 'no-sample'
  | 'no-folder'
  | 'folder-not-empty'
  | 'sample-in-use'
  | 'no-library-item'
  | 'stale-hash'
  | 'nothing-to-undo';

/** A refusal with its HTTP status and a code the page can act on. */
export const audioError = (status: 400 | 404 | 409, code: AudioErrorCode, message: string, extra: Record<string, unknown> = {}): StudioError => Object.assign(new StudioError(status, message), {code, ...extra});

// ---------------------------------------------------------------- places

const metaDir = (dir: string) => path.join(dir, '.studio', 'audio');
const indexFile = (dir: string) => path.join(metaDir(dir), 'index.json');
const savedFile = (dir: string) => path.join(metaDir(dir), 'saved.json');
const pendingFile = (dir: string) => path.join(metaDir(dir), 'pending.json');
const trashDir = (dir: string) => path.join(metaDir(dir), 'trash');
const stageDir = (dir: string) => path.join(metaDir(dir), 'stage');
const peaksDir = (dir: string) => path.join(metaDir(dir), 'peaks');
/** Scratch of running imports. Whoever hands an import a file may put it here. */
export const audioTmpDir = (dir: string) => path.join(metaDir(dir), 'tmp');
const audioRoot = (dir: string) => path.join(dir, AUDIO_DIR);
const trashFile = (dir: string, id: SampleId, hash: string) => path.join(trashDir(dir), `${id}-${hash}.wav`);
const stageFile = (dir: string, id: SampleId) => path.join(stageDir(dir), `${id}.wav`);
const absOf = (dir: string, rel: string) => path.join(dir, ...rel.split('/'));
const folderAbs = (dir: string, folder: string) => (folder ? path.join(audioRoot(dir), ...folder.split('/')) : audioRoot(dir));

/** Scratch files older than this are left over from an import that never finished. */
const TMP_MAX_AGE_MS = 60 * 60_000;

const isErrno = (e: unknown, ...codes: string[]) => codes.includes((e as NodeJS.ErrnoException)?.code ?? '');
const exists = (file: string) => fs.access(file).then(() => true, () => false);

const writeJsonAtomic = async (file: string, data: unknown) => {
  await fs.mkdir(path.dirname(file), {recursive: true});
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const fh = await fs.open(tmp, 'w');
    try {
      await fh.writeFile(JSON.stringify(data, null, 1) + '\n');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmp, file);
  } catch (e) {
    log('error', 'audio.store', 'could not write a file of the audio registry', {file}, e);
    await fs.rm(tmp, {force: true}).catch(() => undefined);
    throw e;
  }
};

// ---------------------------------------------------------------- registry files

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const isEntry = (v: unknown): v is SampleEntry =>
  isObj(v) &&
  typeof v.id === 'string' &&
  SAMPLE_ID_RE.test(v.id) &&
  typeof v.path === 'string' &&
  typeof v.folder === 'string' &&
  typeof v.name === 'string' &&
  typeof v.hash === 'string' &&
  Number.isInteger(v.frames) &&
  (v.channels === 1 || v.channels === 2) &&
  (v.encoding === 's16' || v.encoding === 's24' || v.encoding === 'f32') &&
  v.path === samplePath(v.folder, v.name);

const isRegistry = (v: unknown): v is AudioRegistry => isObj(v) && v.version === 1 && Number.isInteger(v.rev) && Array.isArray(v.folders) && v.folders.every((f) => typeof f === 'string') && Array.isArray(v.samples) && v.samples.every(isEntry);

const isSaved = (v: unknown): v is SavedRegistry =>
  isObj(v) && v.version === 1 && Array.isArray(v.folders) && v.folders.every((f) => typeof f === 'string') && Array.isArray(v.samples) && v.samples.every((s) => isObj(s) && isEntry(s.entry) && s.id === s.entry.id && typeof s.path === 'string' && typeof s.hash === 'string');

/** A registry file: null when there is none; an unreadable one is an error, never an empty registry
 * (the samples it names would look deleted). */
const readJson = async <T>(file: string, ok: (v: unknown) => v is T): Promise<T | null> => {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    if (isErrno(e, 'ENOENT', 'ENOTDIR')) return null;
    log('error', 'audio.store', 'cannot read a file of the audio registry', {file}, e);
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    log('error', 'audio.store', 'a file of the audio registry is not valid JSON', {file}, e);
    throw new Error(`the project's audio registry (${path.basename(file)}) is not readable`);
  }
  if (!ok(parsed)) {
    log('error', 'audio.store', 'a file of the audio registry does not have the expected shape', {file});
    throw new Error(`the project's audio registry (${path.basename(file)}) is not readable`);
  }
  return parsed;
};

// ---------------------------------------------------------------- state and lock

type State = {dir: string; reg: AudioRegistry; saved: SavedRegistry | null; missing: Set<SampleId>};

const states = new Map<string, State>();
const epochs = new Map<string, number>();
const locks = new Map<string, Promise<unknown>>();

/** Runs `fn` after every earlier call for the same project folder has settled. */
const locked = <T>(dir: string, fn: () => Promise<T>): Promise<T> => {
  const prev = locks.get(dir) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.catch(() => undefined);
  locks.set(dir, settled);
  void settled.then(() => {
    if (locks.get(dir) === settled) locks.delete(dir);
  });
  return next;
};

const bumpEpoch = (dir: string) => epochs.set(dir, (epochs.get(dir) ?? 0) + 1);

/** Changes whenever the stored audio was saved or returned to its save. What is remembered about
 * steps that can be taken back is only good for the epoch it was remembered in. */
export const audioEpoch = (dir: string): number => epochs.get(path.resolve(dir)) ?? 0;

const emptyRegistry = (): AudioRegistry => ({version: 1, rev: 0, folders: [], samples: []});
const sortFolders = (folders: Iterable<string>): string[] => [...new Set(folders)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

const writeRegistry = async (st: State) => {
  st.reg.rev++;
  await writeJsonAtomic(indexFile(st.dir), st.reg);
};

// ---------------------------------------------------------------- what is on disk

type Scan = {folders: string[]; files: string[]};

/** Folders and files under audio/, as POSIX paths relative to it. Links are not followed. */
const scanAudio = async (dir: string): Promise<Scan> => {
  const out: Scan = {folders: [], files: []};
  const walk = async (rel: string) => {
    let ents: import('node:fs').Dirent[];
    try {
      ents = await fs.readdir(folderAbs(dir, rel), {withFileTypes: true});
    } catch (e) {
      if (isErrno(e, 'ENOENT', 'ENOTDIR')) return;
      throw e;
    }
    for (const ent of ents) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        out.folders.push(r);
        await walk(r);
      } else if (ent.isFile()) out.files.push(r);
    }
  };
  await walk('');
  return out;
};

const newId = (taken: (id: SampleId) => boolean): SampleId => {
  for (;;) {
    const id = `s${randomBytes(6).toString('hex')}`;
    if (!taken(id)) return id;
  }
};

const entryOf = (id: SampleId, folder: string, name: string, info: WavInfo, hash: string, bytes: number, origin: SampleOrigin): SampleEntry => ({
  id,
  path: samplePath(folder, name),
  folder,
  name,
  hash,
  frames: info.frames,
  channels: info.channels,
  encoding: info.encoding,
  duration: info.frames / MIX_RATE,
  bytes,
  addedAt: new Date().toISOString(),
  origin,
});

/**
 * Brings the registry and the folder in line once per process: entries whose file is gone are
 * marked missing (and kept, so their clips show as missing), folders found on disk join the
 * registry, and sample files found without an entry are taken in. Anything else under audio/ is
 * left alone.
 */
const reconcile = async (st: State) => {
  const {dir, reg} = st;
  const scan = await scanAudio(dir);
  const onDisk = new Set(scan.files.map((f) => `${AUDIO_DIR}/${f}`));
  let changed = false;
  for (const e of reg.samples) {
    if (onDisk.has(e.path)) continue;
    st.missing.add(e.id);
    log('warn', 'audio.store', 'a stored sample has no file; it is shown as missing', {dir, id: e.id, path: e.path});
  }
  const folders = new Set(reg.folders);
  for (const f of scan.folders) {
    if (folders.has(f)) continue;
    if (folderPathProblem(f)) {
      log('warn', 'audio.store', 'a folder under audio/ cannot be a sample folder; ignored', {dir, folder: f});
      continue;
    }
    folders.add(f);
    changed = true;
    log('warn', 'audio.store', 'a folder found under audio/ was added to the registry', {dir, folder: f});
  }
  // A folder the registry names is a real directory.
  for (const f of folders) if (!scan.folders.includes(f)) await fs.mkdir(folderAbs(dir, f), {recursive: true});
  const known = new Set(reg.samples.map((e) => e.path));
  for (const f of scan.files) {
    const rel = `${AUDIO_DIR}/${f}`;
    if (known.has(rel)) continue;
    const folder = parentFolder(f);
    const base = path.posix.basename(f);
    const name = base.toLowerCase().endsWith('.wav') ? base.slice(0, -4) : '';
    const clash = reg.samples.some((e) => e.folder === folder && nameKey(e.name) === nameKey(name));
    if (!name || base !== `${name}.wav` || cleanAudioName(name, 'sample') !== name || (folder && !folders.has(folder)) || clash) {
      if (!base.startsWith('.')) log('warn', 'audio.store', 'a file under audio/ is not a stored sample; ignored', {dir, file: rel});
      continue;
    }
    const abs = absOf(dir, rel);
    try {
      const info = await readWavInfo(abs);
      if (info.frames < 1) throw new WavError(abs, 'no frames');
      const entry = entryOf(newId((id) => reg.samples.some((e) => e.id === id)), folder, name, info, await fileHash(abs), (await fs.stat(abs)).size, 'import');
      reg.samples.push(entry);
      known.add(rel);
      changed = true;
      log('warn', 'audio.store', 'a sample file found without an entry was added to the registry', {dir, id: entry.id, path: rel});
    } catch (e) {
      log('warn', 'audio.store', 'a file under audio/ could not be read as a stored sample; ignored', {dir, file: rel}, e);
    }
  }
  if (changed) {
    reg.folders = sortFolders(folders);
    await writeRegistry(st);
  }
};

/** Scratch files of imports that are running now, by project folder. The scratch folder is
 * removed when the last of them is done, never under one that is still being written. */
const scratch = new Map<string, Set<string>>();

const holdTmp = (dir: string, tmp: string) => {
  const held = scratch.get(dir) ?? new Set<string>();
  held.add(tmp);
  scratch.set(dir, held);
};

/** Ends the life of a scratch file: removes it if it is still there (it is not, once it was
 * renamed into the project), and the scratch folder with the last one. Never rejects. */
const dropTmp = async (dir: string, tmp: string) => {
  await fs.rm(tmp, {force: true}).catch((e) => log('warn', 'audio.store', 'could not remove an import scratch file', {file: tmp}, e));
  const held = scratch.get(dir);
  held?.delete(tmp);
  if (held?.size) return;
  scratch.delete(dir);
  await fs.rmdir(audioTmpDir(dir)).catch(() => undefined);
};

const sweepTmp = async (dir: string) => {
  const tmp = audioTmpDir(dir);
  const names = await fs.readdir(tmp).catch(() => [] as string[]);
  let removed = 0;
  for (const n of names) {
    const f = path.join(tmp, n);
    if (scratch.get(dir)?.has(f)) continue;
    try {
      if (Date.now() - (await fs.stat(f)).mtimeMs < TMP_MAX_AGE_MS) continue;
      await fs.rm(f, {force: true, recursive: true});
      removed++;
    } catch (e) {
      log('warn', 'audio.store', 'could not remove a stale import scratch file', {file: f}, e);
    }
  }
  if (removed) log('warn', 'audio.store', 'removed stale import scratch files', {dir, removed});
  if (!scratch.get(dir)?.size) await fs.rmdir(tmp).catch(() => undefined);
};

/** The state of a project folder, loaded and brought in line on first use. Call under the lock. */
const load = async (dir: string): Promise<State> => {
  const known = states.get(dir);
  if (known) return known;
  if (await exists(pendingFile(dir))) {
    log('warn', 'audio.store', 'a discard of the stored audio was interrupted; finishing it', {dir});
    await runDiscard(dir, true);
  }
  await sweepTmp(dir);
  const st: State = {dir, reg: (await readJson(indexFile(dir), isRegistry)) ?? emptyRegistry(), saved: await readJson(savedFile(dir), isSaved), missing: new Set()};
  await reconcile(st);
  states.set(dir, st);
  return st;
};

// ---------------------------------------------------------------- save model

const stamp = (e: {id: string; path: string; hash: string; recipe?: unknown}) => `${e.id}\n${e.path}\n${e.hash}\n${JSON.stringify(e.recipe ?? null)}`;

const isDirty = (st: State): boolean => {
  const saved = st.saved;
  const w = st.reg.samples.map(stamp).sort();
  const s = (saved?.samples ?? []).map((x) => stamp({id: x.id, path: x.path, hash: x.hash, recipe: x.entry.recipe})).sort();
  if (w.length !== s.length || w.some((x, i) => x !== s[i])) return true;
  const wf = sortFolders(st.reg.folders);
  const sf = sortFolders(saved?.folders ?? []);
  return wf.length !== sf.length || wf.some((x, i) => x !== sf[i]);
};

/** True when the stored audio differs from what it was at the last save. */
export const audioDirty = (dir: string): Promise<boolean> => {
  const key = path.resolve(dir);
  return locked(key, async () => isDirty(await load(key)));
};

/** Save: the stored audio as it is now becomes the saved state, and the files kept for a discard
 * are let go. A throw fails the save. */
export const commitAudio = (dir: string): Promise<void> => {
  const key = path.resolve(dir);
  return locked(key, async () => {
    const st = await load(key);
    bumpEpoch(key);
    // A project that never stored audio gets no files from being saved.
    if (!st.reg.samples.length && !st.reg.folders.length && !st.saved && !(await exists(indexFile(key)))) return;
    const saved: SavedRegistry = {version: 1, folders: [...st.reg.folders], samples: st.reg.samples.map((e) => ({id: e.id, path: e.path, hash: e.hash, entry: e}))};
    await writeJsonAtomic(savedFile(key), saved);
    st.saved = structuredClone(saved);
    const trashFreed = (await fs.readdir(trashDir(key)).catch(() => [] as string[])).length;
    await fs.rm(trashDir(key), {recursive: true, force: true}).catch((e) => log('error', 'audio.store', 'the files kept for a discard could not be removed after the save; they stay on disk', {dir: key}, e));
    log('info', 'audio.store', 'stored audio saved', {dir: key, samples: saved.samples.length, folders: saved.folders.length, trashFreed});
  });
};

type DiscardResult = {restored: number; removed: number; missing: number};

/**
 * Puts the folder back to the last save. The steps are renames inside the project and are safe to
 * run again: a marker says how far an earlier run got, so a run that was cut short is finished the
 * next time the project's audio is used.
 *   1 saved files that are still there (wherever they were moved to) go to the staging folder
 *   2 everything left under audio/ is removed: it was added since the save
 *   3 the saved folders are made
 *   4 every saved file returns to its saved path, from the staging folder or the trash
 *   5 the registry becomes the saved one; staging folder, trash and marker go
 */
const runDiscard = async (dir: string, resume: boolean): Promise<DiscardResult> => {
  const t0 = performance.now();
  const saved = (await readJson(savedFile(dir), isSaved)) ?? {version: 1 as const, folders: [], samples: []};
  const working = states.get(dir)?.reg ?? (await readJson(indexFile(dir), isRegistry)) ?? emptyRegistry();
  let step: 'stage' | 'restore' = 'stage';
  if (resume) {
    try {
      const marker = JSON.parse(await fs.readFile(pendingFile(dir), 'utf8')) as {step?: unknown};
      if (marker.step === 'restore') step = 'restore';
    } catch (e) {
      log('warn', 'audio.store', 'the marker of the interrupted discard is unreadable; starting it from the first step', {dir}, e);
    }
  }
  let restored = 0;
  let removed = 0;
  let missing = 0;
  const savedHas = new Set(saved.samples.map((s) => `${s.id}:${s.hash}`));
  if (step === 'stage') {
    await writeJsonAtomic(pendingFile(dir), {op: 'discard', at: new Date().toISOString(), step: 'stage'});
    await fs.mkdir(stageDir(dir), {recursive: true});
    for (const e of working.samples) {
      if (!savedHas.has(`${e.id}:${e.hash}`)) continue;
      const from = absOf(dir, e.path);
      forgetWav(from);
      try {
        await fs.rename(from, stageFile(dir, e.id));
      } catch (err) {
        // Already staged by the run that was interrupted, or gone: step 4 looks in the trash too.
        if (!isErrno(err, 'ENOENT')) throw err;
      }
    }
    removed = (await scanAudio(dir)).files.length;
    forgetWavsUnder(audioRoot(dir));
    await fs.rm(audioRoot(dir), {recursive: true, force: true});
    await writeJsonAtomic(pendingFile(dir), {op: 'discard', at: new Date().toISOString(), step: 'restore'});
  }
  await fs.mkdir(audioRoot(dir), {recursive: true});
  for (const f of saved.folders) await fs.mkdir(folderAbs(dir, f), {recursive: true});
  const gone = new Set<SampleId>();
  const wasAt = new Map(working.samples.map((e) => [`${e.id}:${e.hash}`, e.path]));
  for (const s of saved.samples) {
    const to = absOf(dir, s.path);
    if (await exists(to)) continue;
    await fs.mkdir(path.dirname(to), {recursive: true});
    let from: string | null = null;
    if (await exists(stageFile(dir, s.id))) from = stageFile(dir, s.id);
    else if (await exists(trashFile(dir, s.id, s.hash))) from = trashFile(dir, s.id, s.hash);
    if (!from) {
      missing++;
      gone.add(s.id);
      log('error', 'audio.store', 'a saved sample was found neither where it was nor in the trash; it is shown as missing', {dir, id: s.id, path: s.path, hash: s.hash}, new Error('saved sample file lost'));
      continue;
    }
    await fs.rename(from, to);
    if (from !== stageFile(dir, s.id) || wasAt.get(`${s.id}:${s.hash}`) !== s.path) restored++;
  }
  const prev = states.get(dir);
  const st: State = {dir, reg: {version: 1, rev: working.rev, folders: sortFolders(saved.folders), samples: saved.samples.map((s) => structuredClone(s.entry))}, saved: (await exists(savedFile(dir))) ? saved : null, missing: gone};
  // A project that never stored audio has nothing to write down.
  if (prev || working.rev > 0 || working.samples.length || working.folders.length || saved.samples.length || saved.folders.length) await writeRegistry(st);
  await fs.rm(stageDir(dir), {recursive: true, force: true});
  await fs.rm(trashDir(dir), {recursive: true, force: true});
  await fs.rm(pendingFile(dir), {force: true});
  if (prev) states.set(dir, st);
  bumpEpoch(dir);
  log('info', 'audio.store', resume ? 'interrupted discard of the stored audio finished' : 'stored audio returned to the last save', {dir, restored, removed, missing, samples: st.reg.samples.length, ms: Math.round(performance.now() - t0)});
  return {restored, removed, missing};
};

/** Discard: the stored audio returns to the saved state. `restored`: saved files put back where
 * they were (from the trash or from where they had been moved to), `removed`: files added since
 * the save and taken away, `missing`: saved files that could not be put back. */
export const discardAudio = (dir: string): Promise<DiscardResult> => {
  const key = path.resolve(dir);
  return locked(key, async () => {
    const st = await load(key);
    // Nothing stored and nothing saved: there is no folder to put back.
    if (!st.reg.samples.length && !st.reg.folders.length && !st.saved && !(await exists(audioRoot(key))) && !(await exists(indexFile(key)))) {
      bumpEpoch(key);
      return {restored: 0, removed: 0, missing: 0};
    }
    try {
      return await runDiscard(key, false);
    } catch (e) {
      // What is in memory no longer says what is on disk; the next use reads it again and
      // finishes the discard from its marker.
      states.delete(key);
      log('error', 'audio.store', 'returning the stored audio to the last save failed part way; it is finished the next time the audio is used', {dir: key}, e);
      throw e;
    }
  });
};

/** Counts the changes to the stored audio; the page fetches the audio list again when it moves. */
export const audioRev = (dir: string): Promise<number> => {
  const key = path.resolve(dir);
  return locked(key, async () => (await load(key)).reg.rev);
};

const forgetListeners: ((dir: string) => void)[] = [];
/** Registers what else is to be forgotten with a project folder (see forgetAudio). */
export const onForgetAudio = (fn: (dir: string) => void): void => void forgetListeners.push(fn);

/** Forgets what is remembered about a project folder that is being removed. */
export const forgetAudio = (dir: string): void => {
  const key = path.resolve(dir);
  states.delete(key);
  epochs.delete(key);
  forgetWavsUnder(key);
  for (const fn of forgetListeners) {
    try {
      fn(key);
    } catch (e) {
      log('warn', 'audio.store', 'something kept for a project folder could not be forgotten', {dir: key}, e);
    }
  }
};

// ---------------------------------------------------------------- importing: the slow part

type Probe = {codec: string; channels: number; bits: number; seconds: number};

const probe = async (file: string): Promise<Probe> => {
  const out = await run('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name,channels,bits_per_raw_sample,bits_per_sample,duration:format=duration', '-of', 'json', file], {context: 'audio.store'});
  const parsed = JSON.parse(out) as {streams?: {codec_name?: string; channels?: number; bits_per_raw_sample?: string; bits_per_sample?: number; duration?: string}[]; format?: {duration?: string}};
  const s = parsed.streams?.[0];
  if (!s || !s.codec_name || !(Number(s.channels) >= 1)) throw new Error('no audio stream');
  const seconds = Number(s.duration ?? parsed.format?.duration);
  return {codec: s.codec_name, channels: Number(s.channels), bits: Number(s.bits_per_raw_sample) || Number(s.bits_per_sample) || 0, seconds: Number.isFinite(seconds) ? seconds : 0};
};

/** Codecs that keep every bit of the source: only these can call for more than 16 bits. */
const LOSSLESS = /^(pcm_[su]|flac$|alac$|wavpack$|ape$|tta$|mlp$|truehd$)/;

/** How a source is stored: float for float PCM and for generated sounds, 24 bit for lossless
 * integer sources with more than 16 bits, 16 bit for everything else (every lossy codec). */
const encodingFor = (p: Probe, origin: SampleOrigin): SampleEncoding => {
  if (origin === 'generated' || /^pcm_f/.test(p.codec)) return 'f32';
  if (LOSSLESS.test(p.codec) && p.bits > 16) return 's24';
  return 's16';
};

const CODEC: Record<SampleEncoding, string> = {s16: 'pcm_s16le', s24: 'pcm_s24le', f32: 'pcm_f32le'};

/** A sample converted to the stored format, waiting in the scratch folder to be taken in. */
export type PreparedSample = {tmp: string; info: WavInfo; hash: string; bytes: number};

/**
 * A path in the project's scratch folder for a file that is about to be imported (a generated
 * sound, say). The folder exists when this resolves and stays until the file was imported or
 * dropped with dropScratchFile.
 */
export const newScratchFile = async (dir: string, ext = '.wav'): Promise<string> => {
  const key = path.resolve(dir);
  const file = path.join(audioTmpDir(key), `.tmp-${randomBytes(6).toString('hex')}${ext}`);
  holdTmp(key, file);
  try {
    await fs.mkdir(audioTmpDir(key), {recursive: true});
  } catch (e) {
    log('error', 'audio.store', 'cannot create the import scratch folder', {dir: key}, e);
    await dropTmp(key, file);
    throw e;
  }
  return file;
};

/** Removes a scratch file that will not be imported after all. Never rejects. */
export const dropScratchFile = (dir: string, file: string): Promise<void> => dropTmp(path.resolve(dir), file);

/** Removes a prepared sample that was not taken in. Never rejects. */
export const discardPrepared = (dir: string, p: PreparedSample): Promise<void> => dropTmp(path.resolve(dir), p.tmp);

/**
 * Converts any decodable audio file to the stored format, into the project's scratch folder.
 * Runs outside the lock. `file` is removed afterwards, also when the conversion fails, unless
 * `consume` is false. Refuses a file that is not audio (400 `not-audio`) or is too long (400
 * `too-long`).
 */
export const prepareSample = async (dir: string, file: string, opts: {origin: SampleOrigin; consume?: boolean; label?: string}): Promise<PreparedSample> => {
  const key = path.resolve(dir);
  const label = opts.label ?? path.basename(file);
  const t0 = performance.now();
  const tmp = path.join(audioTmpDir(key), `.tmp-${randomBytes(6).toString('hex')}.wav`);
  holdTmp(key, tmp);
  try {
    let p: Probe;
    try {
      p = await probe(file);
    } catch (e) {
      // The tool itself is missing: that says nothing about the file.
      if (isErrno(e, 'ENOENT', 'EACCES')) throw e;
      log('warn', 'audio.store', 'a file offered as a sample is not decodable audio; refused', {dir: key, file: label}, e);
      throw audioError(400, 'not-audio', `"${label}" could not be read as audio`);
    }
    if (p.seconds > AUDIO_LIMITS.sampleSeconds) {
      log('warn', 'audio.store', 'a file offered as a sample is too long; refused', {dir: key, file: label, seconds: p.seconds});
      throw audioError(400, 'too-long', `"${label}" is longer than ${AUDIO_LIMITS.sampleSeconds / 3600} hours`);
    }
    const encoding = encodingFor(p, opts.origin);
    await fs.mkdir(audioTmpDir(key), {recursive: true});
    try {
      // No metadata and no encoder tag: the same sound gives the same file, whatever made it.
      await run('ffmpeg', [...FF, '-i', file, '-vn', '-map_metadata', '-1', '-fflags', '+bitexact', '-ar', String(MIX_RATE), '-ac', String(Math.min(p.channels, 2)), '-c:a', CODEC[encoding], '-f', 'wav', tmp], {
        context: 'audio.store',
        timeoutMs: 30 * 60_000,
      });
    } catch (e) {
      if (isErrno(e, 'ENOENT', 'EACCES')) throw e;
      log('warn', 'audio.store', 'a file offered as a sample could not be converted; refused', {dir: key, file: label}, e);
      throw audioError(400, 'not-audio', `"${label}" could not be read as audio`);
    }
    const info = await readWavInfo(tmp);
    forgetWav(tmp);
    if (info.encoding !== encoding) throw new WavError(tmp, `${info.encoding} where ${encoding} was asked for`);
    if (info.frames < 1) throw audioError(400, 'not-audio', `"${label}" holds no audio`);
    if (info.frames / MIX_RATE > AUDIO_LIMITS.sampleSeconds) throw audioError(400, 'too-long', `"${label}" is longer than ${AUDIO_LIMITS.sampleSeconds / 3600} hours`);
    const [hash, st] = await Promise.all([fileHash(tmp), fs.stat(tmp)]);
    log('debug', 'audio.store', 'sample converted to the stored format', {dir: key, file: label, source: p.codec, channels: info.channels, encoding, frames: info.frames, ms: Math.round(performance.now() - t0)});
    return {tmp, info, hash, bytes: st.size};
  } catch (e) {
    if (!(e instanceof StudioError)) log('error', 'audio.store', 'preparing a sample failed', {dir: key, file: label}, e);
    forgetWav(tmp);
    await dropTmp(key, tmp);
    throw e;
  } finally {
    if (opts.consume !== false) {
      // A source that was itself a scratch file ends its life like one.
      if (scratch.get(key)?.has(file)) await dropTmp(key, file);
      else await fs.rm(file, {force: true}).catch((e) => log('warn', 'audio.store', 'could not remove the file a sample was made from', {file}, e));
    }
  }
};

// ---------------------------------------------------------------- the store, under its lock

export type AddInput = {name: string; folder?: string; origin: SampleOrigin; source?: string; libraryId?: string; recipe?: unknown};

/** The stored audio of one project while its lock is held (see withAudio). */
export class AudioStore {
  constructor(private readonly st: State) {}

  get dir(): string {
    return this.st.dir;
  }
  get rev(): number {
    return this.st.reg.rev;
  }
  get folders(): string[] {
    return [...this.st.reg.folders];
  }
  get samples(): SampleEntry[] {
    return this.st.reg.samples.map((e) => ({...e}));
  }
  get dirty(): boolean {
    return isDirty(this.st);
  }

  private find(id: SampleId): SampleEntry {
    const e = this.st.reg.samples.find((x) => x.id === id);
    if (!e) throw audioError(404, 'no-sample', `the project has no sample ${String(id).slice(0, 20)}`);
    return e;
  }

  entry(id: SampleId): SampleEntry | null {
    const e = this.st.reg.samples.find((x) => x.id === id);
    return e ? {...e} : null;
  }

  /** The sample's file, or null when the sample is unknown or its file is gone. */
  file(id: SampleId): {abs: string; entry: SampleEntry} | null {
    const e = this.st.reg.samples.find((x) => x.id === id);
    return e && !this.st.missing.has(id) ? {abs: absOf(this.st.dir, e.path), entry: {...e}} : null;
  }

  isMissing(id: SampleId): boolean {
    return this.st.missing.has(id);
  }

  /** True when the last save does not hold this content of the sample: it was added since, or its
   * content was replaced since. A discard cannot bring such content back. */
  isUnsaved(e: {id: SampleId; hash: string}): boolean {
    return !this.st.saved?.samples.some((s) => s.id === e.id && s.hash === e.hash);
  }

  view(e: SampleEntry, uses: number): SampleView {
    const {recipe, ...rest} = e;
    return {...rest, hasRecipe: recipe !== undefined, uses, unsaved: this.isUnsaved(e), missing: this.st.missing.has(e.id)};
  }

  /** The samples as the mix plan needs them. */
  infos(): Map<SampleId, SampleInfo> {
    return new Map(this.st.reg.samples.map((e) => [e.id, {id: e.id, hash: e.hash, frames: e.frames, channels: e.channels, name: e.name, ...(this.st.missing.has(e.id) ? {missing: true} : {})}]));
  }

  private namesIn(folder: string, except?: SampleId): Set<string> {
    return new Set(this.st.reg.samples.filter((e) => e.folder === folder && e.id !== except).map((e) => nameKey(e.name)));
  }

  private requireFolder(folder: unknown): string {
    const bad = folderPathProblem(folder);
    if (bad) throw audioError(400, 'bad-folder', bad);
    return folder as string;
  }

  /** Makes `folder` and the folders above it, in the registry and on disk. Does not write the registry. */
  private async ensureFolder(folder: string): Promise<void> {
    if (!folder) return void (await fs.mkdir(audioRoot(this.st.dir), {recursive: true}));
    const have = new Set(this.st.reg.folders);
    const fresh = folderChain(folder).filter((f) => !have.has(f));
    if (have.size + fresh.length > AUDIO_LIMITS.folders) throw audioError(409, 'folder-limit', `a project can have at most ${AUDIO_LIMITS.folders} audio folders`);
    for (const f of fresh) {
      const siblings = this.st.reg.folders.filter((x) => parentFolder(x) === parentFolder(f)).map((x) => nameKey(path.posix.basename(x)));
      if (siblings.includes(nameKey(path.posix.basename(f)))) throw audioError(409, 'name-taken', `A folder named “${path.posix.basename(f)}” is already here.`);
    }
    await fs.mkdir(folderAbs(this.st.dir, folder), {recursive: true});
    this.st.reg.folders = sortFolders([...have, ...fresh]);
  }

  /** The saved copy of a sample's file goes to the trash (a discard needs it); a file the last save
   * does not hold is removed, unless `keep` asks for it to wait in the trash as well. */
  private async retire(e: SampleEntry, keep: boolean): Promise<void> {
    const {dir} = this.st;
    const abs = absOf(dir, e.path);
    forgetWav(abs);
    if (this.st.missing.has(e.id)) return;
    try {
      if (keep || !this.isUnsaved(e)) {
        await fs.mkdir(trashDir(dir), {recursive: true});
        await fs.rename(abs, trashFile(dir, e.id, e.hash));
      } else await fs.rm(abs, {force: true});
    } catch (err) {
      if (isErrno(err, 'ENOENT')) log('warn', 'audio.store', 'the file of a sample that is being removed was already gone', {dir, id: e.id, path: e.path});
      else {
        log('error', 'audio.store', 'the file of a sample could not be moved away', {dir, id: e.id, path: e.path}, err);
        throw err;
      }
    }
  }

  /**
   * Takes a prepared sample in: the fast part of an import. The same content already in the
   * target folder is reused instead of stored twice; a taken name gets " 2", " 3" …; the folder
   * is made when it does not exist.
   */
  async add(p: PreparedSample, input: AddInput): Promise<{sample: SampleEntry; reused: boolean}> {
    const {st} = this;
    const t0 = performance.now();
    try {
      const folder = this.requireFolder(input.folder ?? '');
      const twin = st.reg.samples.find((e) => e.folder === folder && e.hash === p.hash && !st.missing.has(e.id));
      if (twin) {
        log('info', 'audio.store', 'the same audio is already in this folder; kept the existing sample', {dir: st.dir, id: twin.id, path: twin.path});
        return {sample: {...twin}, reused: true};
      }
      if (st.reg.samples.length >= AUDIO_LIMITS.samples) throw audioError(409, 'sample-limit', `a project can store at most ${AUDIO_LIMITS.samples} samples`);
      await this.ensureFolder(folder);
      const taken = this.namesIn(folder);
      let name = freeName(cleanAudioName(input.name, 'sample'), taken);
      // A file the registry does not know may sit at the path; it is not written over.
      while (await exists(absOf(st.dir, samplePath(folder, name)))) {
        taken.add(nameKey(name));
        name = freeName(cleanAudioName(input.name, 'sample'), taken);
      }
      const entry = entryOf(newId((id) => st.reg.samples.some((e) => e.id === id) || !!st.saved?.samples.some((s) => s.id === id)), folder, name, p.info, p.hash, p.bytes, input.origin);
      if (input.source !== undefined) entry.source = input.source.slice(0, 300);
      if (input.libraryId !== undefined) entry.libraryId = input.libraryId;
      if (input.recipe !== undefined) entry.recipe = input.recipe;
      const abs = absOf(st.dir, entry.path);
      await fs.rename(p.tmp, abs);
      st.reg.samples.push(entry);
      try {
        await writeRegistry(st);
      } catch (e) {
        st.reg.samples.pop();
        await fs.rm(abs, {force: true}).catch(() => undefined);
        throw e;
      }
      log('info', 'audio.store', 'sample stored', {dir: st.dir, id: entry.id, path: entry.path, origin: entry.origin, bytes: entry.bytes, duration: +entry.duration.toFixed(3), channels: entry.channels, encoding: entry.encoding, ms: Math.round(performance.now() - t0)});
      return {sample: {...entry}, reused: false};
    } finally {
      await dropTmp(st.dir, p.tmp);
    }
  }

  /** New content for a sample: the new file takes the old path and the id stays. */
  async replace(id: SampleId, p: PreparedSample, meta: {recipe?: unknown; origin?: SampleOrigin} = {}): Promise<SampleEntry> {
    const {st} = this;
    try {
      const e = this.find(id);
      const abs = absOf(st.dir, e.path);
      // The same content again changes no file.
      if (p.hash !== e.hash || st.missing.has(id)) {
        forgetWav(abs);
        if (!st.missing.has(id) && !this.isUnsaved(e)) {
          // The saved content is kept for a discard. It gets its second name before the new file
          // takes the path, so the path is never without a file.
          const kept = trashFile(st.dir, e.id, e.hash);
          await fs.mkdir(trashDir(st.dir), {recursive: true});
          try {
            await fs.link(abs, kept);
          } catch (err) {
            if (isErrno(err, 'ENOENT')) log('warn', 'audio.store', 'the file of a sample whose content is being replaced was already gone', {dir: st.dir, id, path: e.path});
            else if (!isErrno(err, 'EEXIST')) {
              log('warn', 'audio.store', 'could not link the saved content of a sample into the trash; moving it there', {dir: st.dir, id, path: e.path}, err);
              await fs.rename(abs, kept);
            }
          }
        }
        await fs.mkdir(path.dirname(abs), {recursive: true});
        try {
          await fs.rename(p.tmp, abs);
        } catch (err) {
          log('error', 'audio.store', 'the new content of a sample could not be put in place', {dir: st.dir, id, path: e.path}, err);
          if (!(await exists(abs))) st.missing.add(id);
          throw err;
        }
        st.missing.delete(id);
        Object.assign(e, {hash: p.hash, frames: p.info.frames, channels: p.info.channels, encoding: p.info.encoding, duration: p.info.frames / MIX_RATE, bytes: p.bytes});
      }
      // It is no longer the library item or the file it was made from.
      delete e.libraryId;
      delete e.source;
      if (meta.origin) e.origin = meta.origin;
      if ('recipe' in meta) {
        if (meta.recipe === undefined) delete e.recipe;
        else e.recipe = meta.recipe;
      }
      await writeRegistry(st);
      log('info', 'audio.store', 'sample content replaced', {dir: st.dir, id, path: e.path, bytes: e.bytes, duration: +e.duration.toFixed(3), channels: e.channels, encoding: e.encoding});
      return {...e};
    } finally {
      await dropTmp(st.dir, p.tmp);
    }
  }

  async updateMeta(id: SampleId, meta: {recipe?: unknown}): Promise<SampleEntry> {
    const e = this.find(id);
    if ('recipe' in meta) {
      if (meta.recipe === undefined) delete e.recipe;
      else e.recipe = meta.recipe;
      await writeRegistry(this.st);
      log('info', 'audio.store', 'sample recipe updated', {dir: this.st.dir, id, hasRecipe: meta.recipe !== undefined});
    }
    return {...e};
  }

  private async relocate(e: SampleEntry, folder: string, name: string): Promise<void> {
    const {st} = this;
    const to = samplePath(folder, name);
    if (this.namesIn(folder, e.id).has(nameKey(name))) throw audioError(409, 'name-taken', `A sample named “${name}” is already in this folder.`);
    const from = absOf(st.dir, e.path);
    const abs = absOf(st.dir, to);
    if (!st.missing.has(e.id)) {
      // Only a change of case may land on the file itself.
      if (to.toLowerCase() !== e.path.toLowerCase() && (await exists(abs))) throw audioError(409, 'name-taken', `A sample named “${name}” is already in this folder.`);
      forgetWav(from);
      try {
        await fs.rename(from, abs);
      } catch (err) {
        log('error', 'audio.store', 'a sample file could not be renamed', {dir: st.dir, id: e.id, from: e.path, to}, err);
        throw err;
      }
    }
    const before = e.path;
    Object.assign(e, {path: to, folder, name});
    await writeRegistry(st);
    log('info', 'audio.store', 'sample moved', {dir: st.dir, id: e.id, from: before, to});
  }

  async rename(id: SampleId, rawName: unknown): Promise<SampleEntry> {
    const e = this.find(id);
    if (audioNameEmpty(rawName, 'sample')) throw audioError(400, 'bad-name', 'a sample needs a name');
    const name = cleanAudioName(rawName as string, 'sample');
    if (name !== e.name) await this.relocate(e, e.folder, name);
    return {...e};
  }

  async move(id: SampleId, rawFolder: unknown): Promise<SampleEntry> {
    const e = this.find(id);
    const folder = this.requireFolder(rawFolder);
    if (folder && !this.st.reg.folders.includes(folder)) throw audioError(404, 'no-folder', `the project has no audio folder “${folder}”`);
    if (folder !== e.folder) await this.relocate(e, folder, e.name);
    return {...e};
  }

  /** Removes a sample. `keep`: its file waits in the trash until the next save or discard even
   * when the last save does not hold it, so the removal can be taken back (see restore). */
  async remove(id: SampleId, opts: {keep?: boolean} = {}): Promise<SampleEntry> {
    const {st} = this;
    const e = this.find(id);
    await this.retire(e, !!opts.keep);
    st.reg.samples = st.reg.samples.filter((x) => x.id !== id);
    st.missing.delete(id);
    await writeRegistry(st);
    log('info', 'audio.store', 'sample removed', {dir: st.dir, id, path: e.path, kept: !!opts.keep || !this.isUnsaved(e)});
    return {...e};
  }

  /** Takes back the removal of a sample while its file still waits in the trash: same id, same
   * place (another name when the place was taken meanwhile). Null when the file is gone. */
  async restore(removed: SampleEntry): Promise<SampleEntry | null> {
    const {st} = this;
    if (st.reg.samples.some((e) => e.id === removed.id)) return this.entry(removed.id);
    const from = trashFile(st.dir, removed.id, removed.hash);
    if (!(await exists(from))) {
      log('warn', 'audio.store', 'a removed sample cannot be brought back: its file is no longer kept', {dir: st.dir, id: removed.id, path: removed.path});
      return null;
    }
    if (st.reg.samples.length >= AUDIO_LIMITS.samples) throw audioError(409, 'sample-limit', `a project can store at most ${AUDIO_LIMITS.samples} samples`);
    await this.ensureFolder(removed.folder);
    const taken = this.namesIn(removed.folder);
    let name = freeName(removed.name, taken);
    while (await exists(absOf(st.dir, samplePath(removed.folder, name)))) {
      taken.add(nameKey(name));
      name = freeName(removed.name, taken);
    }
    const entry: SampleEntry = {...removed, name, path: samplePath(removed.folder, name)};
    await fs.rename(from, absOf(st.dir, entry.path));
    st.reg.samples.push(entry);
    await writeRegistry(st);
    log('info', 'audio.store', 'removed sample brought back', {dir: st.dir, id: entry.id, path: entry.path});
    return {...entry};
  }

  async createFolder(rawPath: unknown): Promise<string> {
    const folder = this.requireFolder(rawPath);
    if (!folder) throw audioError(400, 'bad-folder', 'a folder needs a name');
    const key = nameKey(path.posix.basename(folder));
    const siblings = this.st.reg.folders.filter((f) => parentFolder(f) === parentFolder(folder));
    if (siblings.some((f) => nameKey(path.posix.basename(f)) === key)) throw audioError(409, 'name-taken', `A folder named “${path.posix.basename(folder)}” is already here.`);
    if (await exists(folderAbs(this.st.dir, folder))) throw audioError(409, 'name-taken', `A folder named “${path.posix.basename(folder)}” is already here.`);
    await this.ensureFolder(folder);
    await writeRegistry(this.st);
    log('info', 'audio.store', 'audio folder created', {dir: this.st.dir, folder});
    return folder;
  }

  /** Renames or moves a folder (`to` is its new full path) with everything in it. */
  async renameFolder(rawFrom: unknown, rawTo: unknown): Promise<void> {
    const {st} = this;
    const from = this.requireFolder(rawFrom);
    const to = this.requireFolder(rawTo);
    if (!from || !st.reg.folders.includes(from)) throw audioError(404, 'no-folder', `the project has no audio folder “${String(from).slice(0, 80)}”`);
    if (!to) throw audioError(400, 'bad-folder', 'a folder needs a name');
    if (to === from) return;
    if (to.startsWith(`${from}/`)) throw audioError(400, 'bad-folder', 'a folder cannot be moved into itself');
    const parent = parentFolder(to);
    if (parent && !st.reg.folders.includes(parent)) throw audioError(404, 'no-folder', `the project has no audio folder “${parent}”`);
    const inside = st.reg.folders.filter((f) => f === from || f.startsWith(`${from}/`));
    const deepest = Math.max(...inside.map((f) => (to + f.slice(from.length)).split('/').length));
    if (deepest > AUDIO_LIMITS.folderDepth) throw audioError(400, 'bad-folder', `folders can be nested at most ${AUDIO_LIMITS.folderDepth} deep`);
    const key = nameKey(path.posix.basename(to));
    if (st.reg.folders.some((f) => f !== from && parentFolder(f) === parent && nameKey(path.posix.basename(f)) === key)) throw audioError(409, 'name-taken', `A folder named “${path.posix.basename(to)}” is already here.`);
    if (to.toLowerCase() !== from.toLowerCase() && (await exists(folderAbs(st.dir, to)))) throw audioError(409, 'name-taken', `A folder named “${path.posix.basename(to)}” is already here.`);
    const moved = st.reg.samples.filter((e) => e.folder === from || e.folder.startsWith(`${from}/`));
    for (const e of moved) forgetWav(absOf(st.dir, e.path));
    try {
      await fs.rename(folderAbs(st.dir, from), folderAbs(st.dir, to));
    } catch (err) {
      log('error', 'audio.store', 'an audio folder could not be renamed', {dir: st.dir, from, to}, err);
      throw err;
    }
    for (const e of moved) {
      const folder = to + e.folder.slice(from.length);
      Object.assign(e, {folder, path: samplePath(folder, e.name)});
    }
    st.reg.folders = sortFolders(st.reg.folders.map((f) => (f === from || f.startsWith(`${from}/`) ? to + f.slice(from.length) : f)));
    await writeRegistry(st);
    log('info', 'audio.store', 'audio folder moved', {dir: st.dir, from, to, samples: moved.length});
  }

  /** The samples in a folder and in the folders under it. */
  samplesUnder(folder: string): SampleEntry[] {
    return this.st.reg.samples.filter((e) => e.folder === folder || e.folder.startsWith(`${folder}/`)).map((e) => ({...e}));
  }

  /** Removes a folder. Not empty (samples, or folders, in it): only with `recursive`, which
   * removes the samples under it too (see remove for `keep`). Returns the removed samples. */
  async deleteFolder(rawPath: unknown, opts: {recursive?: boolean; keep?: boolean} = {}): Promise<SampleEntry[]> {
    const {st} = this;
    const folder = this.requireFolder(rawPath);
    if (!folder || !st.reg.folders.includes(folder)) throw audioError(404, 'no-folder', `the project has no audio folder “${String(folder).slice(0, 80)}”`);
    const under = st.reg.samples.filter((e) => e.folder === folder || e.folder.startsWith(`${folder}/`));
    const subfolders = st.reg.folders.filter((f) => f.startsWith(`${folder}/`));
    if (!opts.recursive && (under.length || subfolders.length)) throw audioError(409, 'folder-not-empty', `the folder “${path.posix.basename(folder)}” is not empty`, {samples: under.length, folders: subfolders.length});
    for (const e of under) await this.retire(e, !!opts.keep);
    const gone = new Set(under.map((e) => e.id));
    st.reg.samples = st.reg.samples.filter((e) => !gone.has(e.id));
    for (const id of gone) st.missing.delete(id);
    st.reg.folders = st.reg.folders.filter((f) => f !== folder && !f.startsWith(`${folder}/`));
    await fs.rm(folderAbs(st.dir, folder), {recursive: true, force: true}).catch((err) => log('error', 'audio.store', 'an audio folder could not be removed from disk; it is no longer listed', {dir: st.dir, folder}, err));
    await writeRegistry(st);
    log('info', 'audio.store', 'audio folder removed', {dir: st.dir, folder, samples: under.length, folders: subfolders.length + 1});
    return under.map((e) => ({...e}));
  }
}

/** Runs `fn` with the project's stored audio, under the project's audio lock. Do not call any
 * other locking function of this module from inside `fn`. */
export const withAudio = <T>(dir: string, fn: (store: AudioStore) => Promise<T>): Promise<T> => {
  const key = path.resolve(dir);
  return locked(key, async () => fn(new AudioStore(await load(key))));
};

// ---------------------------------------------------------------- waveforms

/**
 * The waveform of a sample (see wav.ts wavPeaks) as base64 bytes, kept by content in the project's
 * cache folder. Null when the sample is unknown or its file is gone.
 */
export const samplePeaks = async (dir: string, id: SampleId): Promise<{hash: string; rate: number; data: string} | null> => {
  const key = path.resolve(dir);
  for (let attempt = 0; attempt < 2; attempt++) {
    const hit = await withAudio(key, async (s) => s.file(id));
    if (!hit) return null;
    const cache = path.join(peaksDir(key), `${hit.entry.hash}.json`);
    try {
      const c = JSON.parse(await fs.readFile(cache, 'utf8')) as {rate?: unknown; data?: unknown};
      if (c.rate === PEAK_RATE && typeof c.data === 'string') return {hash: hit.entry.hash, rate: PEAK_RATE, data: c.data};
    } catch (e) {
      if (!isErrno(e, 'ENOENT')) log('warn', 'audio.store', 'unreadable waveform cache; computing it again', {dir: key, id}, e);
    }
    const t0 = performance.now();
    const before = await wavIdentity(hit.abs);
    const data = Buffer.from(await wavPeaks(hit.abs)).toString('base64');
    // The file was replaced while it was read: what was computed belongs to neither content.
    if ((await wavIdentity(hit.abs).catch(() => '')) !== before) continue;
    await writeJsonAtomic(cache, {rate: PEAK_RATE, data}).catch((e) => log('warn', 'audio.store', 'could not keep a waveform in the cache; serving it uncached', {dir: key, id}, e));
    log('debug', 'audio.store', 'waveform computed', {dir: key, id, hash: hit.entry.hash, ms: Math.round(performance.now() - t0)});
    return {hash: hit.entry.hash, rate: PEAK_RATE, data};
  }
  log('warn', 'audio.store', 'a sample kept changing while its waveform was computed', {dir: key, id});
  return null;
};
