// The episodes of the Channelverse: the videos the profile exported, one per video project, in
// <Channelverse>/episodes/<project id>/:
//
//   episode.json   what the episode is: title, when it was exported, the video's length, size and
//                  format, the Channelverse entries the video uses, whether a stage play is linked
//   video.mp4      a copy of the exported video (a reflink where the filesystem can make one)
//   poster.jpg     one frame of it
//   play.md        the script of the stage play it was made from, when it was made from one
//
// An episode is written under a temporary name beside its place and renamed into it, so an export
// that fails or is interrupted leaves no half-written episode and never costs the one before it.
// A later export of the same project replaces its episode.
//
// The folder is outside everything else the Channelverse does: the registry is derived from the
// entry folders only, the history and undo leave it out, and no agent may write in it. It has its
// own queue (one change at a time) instead of the Channelverse's lock, so copying a large video
// never holds up a sync, a build's pin or the tab.
import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {EPISODES_DIR, PROJECT_ID_RE, VERSE_ENTRY_ID_RE, type EpisodeLink, type EpisodeRecord, type EpisodeView, type VerseEntry} from '../../shared/types';
import {CONFIG} from '../config';
import {processAlive} from '../export/folder';
import {broadcastAll, totalClients} from '../hub';
import {log} from '../log';
import {makeThumb} from '../media';
import {badRequest, notFound} from '../projects/errors';
import {VERSE_FORMS, readRegistry} from './registry';

export const EPISODE_JSON = 'episode.json';
export const EPISODE_VIDEO = 'video.mp4';
export const EPISODE_POSTER = 'poster.jpg';
export const EPISODE_PLAY = 'play.md';
/** Free space left over after a plain copy of the video, or the copy is not started. */
export const SPACE_MARGIN_BYTES = 64 * 1024 * 1024;
const POSTER_WIDTH = 640;

/** What storing an episode needs of the machine, replaceable in tests. */
export const episodeDeps = {
  /** Makes `dest` share the blocks of `src`; throws where the filesystem cannot. */
  clone: (src: string, dest: string): Promise<void> => fs.promises.copyFile(src, dest, fs.constants.COPYFILE_FICLONE_FORCE),
  copy: (src: string, dest: string): Promise<void> => fs.promises.copyFile(src, dest),
  /** Bytes an unprivileged process can still write in the filesystem of `dir`. */
  freeBytes: (dir: string): number => {
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize;
  },
  poster: (video: string, atSeconds: number, out: string): Promise<void> => makeThumb(video, atSeconds, out, POSTER_WIDTH),
};

const root = (): string => path.join(CONFIG.verseDir, EPISODES_DIR);
/** The folder of a project's episode (whether or not it has one). */
export const episodeDir = (id: string): string => path.join(root(), id);

const checkedId = (id: string): string => {
  if (typeof id !== 'string' || !PROJECT_ID_RE.test(id)) throw badRequest('the id is not an episode id');
  return id;
};

const mb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;

// ---------------------------------------------------------------- one change at a time

let chain: Promise<unknown> = Promise.resolve();
const queued = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = chain.then(fn, fn);
  chain = next.catch(() => undefined);
  return next;
};

// ---------------------------------------------------------------- temporary names
//
// .tmp-<pid>-<random>-new-<id>   an episode being written
// .tmp-<pid>-<random>-old-<id>   the episode a replacement set aside until the new one is in place
// .tmp-<pid>-<random>-del-<id>   an episode being deleted

const TMP_RE = /^\.tmp-(\d+)-[0-9a-f]+-(new|old|del)-(.+)$/;
const tmpName = (kind: 'new' | 'old' | 'del', id: string) => `.tmp-${process.pid}-${randomBytes(4).toString('hex')}-${kind}-${id}`;

/** Clears what an interrupted change left in the episodes folder, for a caller in the queue: a
 * half-written or half-deleted episode is removed, and an episode that was set aside for a
 * replacement that never arrived is put back. Names of a writer that is still alive are left. */
const sweep = (dir: string): void => {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'episodes', 'the episodes folder could not be listed for what an interrupted change left', {dir}, e);
    return;
  }
  for (const name of names) {
    const m = TMP_RE.exec(name);
    if (!m) continue;
    const pid = Number(m[1]);
    // Changes never overlap in this process, so its own leftovers are stale too.
    if (pid !== process.pid && processAlive(pid)) continue;
    const full = path.join(dir, name);
    const [, , kind, id] = m;
    try {
      if (kind === 'old' && PROJECT_ID_RE.test(id) && !fs.existsSync(path.join(dir, id))) {
        fs.renameSync(full, path.join(dir, id));
        log('warn', 'episodes', 'an episode set aside by an interrupted replacement was put back', {id, from: name});
        continue;
      }
      fs.rmSync(full, {recursive: true, force: true});
      log('info', 'episodes', 'removed what an interrupted change left', {name, kind, id});
    } catch (e) {
      log('warn', 'episodes', 'what an interrupted change left could not be cleared', {name, kind, id}, e);
    }
  }
};

let swept: {dir: string; done: Promise<void>} | null = null;
/** Resolves once the leftovers of an earlier run have been cleared, which is done once per folder. */
const ready = (): Promise<void> => {
  const dir = root();
  if (swept?.dir !== dir) swept = {dir, done: queued(async () => sweep(dir))};
  return swept.done;
};

// ---------------------------------------------------------------- the record

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

const linkOk = (v: unknown): v is EpisodeLink =>
  isObj(v) &&
  typeof v.id === 'string' &&
  VERSE_ENTRY_ID_RE.test(v.id) &&
  typeof v.category === 'string' &&
  typeof v.stack === 'string' &&
  (VERSE_FORMS as readonly unknown[]).includes(v.form) &&
  typeof v.description === 'string' &&
  typeof v.version === 'string' &&
  (v.origin === 'taken' || v.origin === 'given');

/** A record from its JSON text. Throws when the text is not one. */
export const parseEpisode = (text: string): EpisodeRecord => {
  const raw = JSON.parse(text) as unknown;
  if (!isObj(raw) || raw.version !== 1) throw new Error('it needs "version": 1');
  if (typeof raw.projectId !== 'string' || !PROJECT_ID_RE.test(raw.projectId)) throw new Error('"projectId" must be a project id');
  if (typeof raw.title !== 'string' || typeof raw.exportedAt !== 'string' || Number.isNaN(Date.parse(raw.exportedAt)) || typeof raw.exportPath !== 'string') throw new Error('it needs "title", "exportedAt" and "exportPath"');
  const v = raw.video;
  if (!isObj(v) || !num(v.bytes) || !num(v.duration) || !num(v.width) || !num(v.height) || !num(v.fps)) throw new Error('"video" needs bytes, duration, width, height and fps');
  if (!Array.isArray(raw.links) || !raw.links.every(linkOk)) throw new Error('"links" must list Channelverse entries');
  const p = raw.play;
  if (p !== null && (!isObj(p) || (p.title !== null && typeof p.title !== 'string') || (p.script !== null && typeof p.script !== 'string'))) throw new Error('"play" must be null or {title, script}');
  return {
    version: 1,
    projectId: raw.projectId,
    title: raw.title,
    exportedAt: raw.exportedAt,
    exportPath: raw.exportPath,
    video: {file: EPISODE_VIDEO, bytes: v.bytes, duration: v.duration, width: v.width, height: v.height, fps: v.fps},
    poster: typeof raw.poster === 'string' ? EPISODE_POSTER : null,
    links: raw.links,
    play: p === null ? null : {title: (p as {title: string | null}).title, script: (p as {script: string | null}).script === null ? null : EPISODE_PLAY},
  };
};

/** The record of a project's episode; null when it has none, or when what is there cannot be
 * read as one (which is logged: the folder is left for a person to look at). */
export const readEpisode = (id: string): EpisodeRecord | null => {
  const file = path.join(episodeDir(checkedId(id)), EPISODE_JSON);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') log('warn', 'episodes', 'the record of an episode cannot be read; the episode is not shown', {id, file, code}, e);
    return null;
  }
  try {
    const record = parseEpisode(text);
    if (record.projectId !== id) throw new Error(`it is the record of "${record.projectId}"`);
    return record;
  } catch (e) {
    log('warn', 'episodes', 'the record of an episode is not usable; the episode is not shown', {id, file}, e);
    return null;
  }
};

/** Every episode of the profile, newest export first. */
export const listEpisodes = async (): Promise<EpisodeRecord[]> => {
  await ready();
  const dir = root();
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    log('error', 'episodes', 'the episodes folder cannot be listed', {dir}, e);
    throw e;
  }
  const out: EpisodeRecord[] = [];
  for (const name of names) {
    if (!PROJECT_ID_RE.test(name)) continue;
    const record = readEpisode(name);
    if (record) out.push(record);
  }
  out.sort((a, b) => (a.exportedAt < b.exportedAt ? 1 : a.exportedAt > b.exportedAt ? -1 : a.projectId < b.projectId ? -1 : 1));
  log('debug', 'episodes', 'episodes listed', {dir, episodes: out.length});
  return out;
};

/** The file of an episode a request may be sent: its video, or its poster. 404 when the episode
 * or that file is not there. */
export const episodeFile = (id: string, which: 'video' | 'poster'): string => {
  const record = readEpisode(id);
  if (!record) throw notFound(`no episode "${id}"`);
  if (which === 'poster' && !record.poster) throw notFound(`the episode "${id}" has no poster`);
  const file = path.join(episodeDir(id), which === 'video' ? EPISODE_VIDEO : EPISODE_POSTER);
  if (!fs.existsSync(file)) {
    log('warn', 'episodes', 'a file of an episode is gone from its folder', {id, which, file});
    throw notFound(`the ${which} of the episode "${id}" is no longer in its folder`);
  }
  return file;
};

/** The script of the stage play an episode was made from; null when it has none. */
export const episodeScript = (record: EpisodeRecord): string | null => {
  if (!record.play?.script) return null;
  const file = path.join(episodeDir(record.projectId), EPISODE_PLAY);
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    log('warn', 'episodes', 'the script of an episode cannot be read; the episode is shown without it', {id: record.projectId, file}, e);
    return null;
  }
};

// ---------------------------------------------------------------- the view

const projectExists = (id: string): boolean => fs.existsSync(path.join(CONFIG.projectsDir, id, 'project.json'));

/** An episode as the tab shows it. `entries`: the Channelverse's entries by id as they are now;
 * null when the registry could not be read, and every link then counts as there. */
export const episodeView = (record: EpisodeRecord, entries: ReadonlyMap<string, VerseEntry> | null): EpisodeView => {
  const id = record.projectId;
  const v = Date.parse(record.exportedAt);
  const base = `/api/verse/episodes/${encodeURIComponent(id)}`;
  return {
    id,
    title: record.title,
    exportedAt: record.exportedAt,
    exportPath: record.exportPath,
    file: path.join(episodeDir(id), EPISODE_VIDEO),
    bytes: record.video.bytes,
    duration: record.video.duration,
    width: record.video.width,
    height: record.video.height,
    fps: record.video.fps,
    // The address changes with every export, so a replaced video is never played from a cache.
    videoUrl: `${base}/video?v=${v}`,
    posterUrl: record.poster ? `${base}/poster?v=${v}` : null,
    links: record.links.map((l) => {
      const entry = entries?.get(l.id);
      return {...l, present: entries ? !!entry : true, status: entry?.status ?? null};
    }),
    play: record.play ? {title: record.play.title, script: record.play.script !== null} : null,
    projectExists: projectExists(id),
  };
};

/** The Channelverse's entries by id, for the links of a view; null (logged) when its registry is
 * unusable: an episode is shown whatever the state of the registry. */
const entriesNow = (): ReadonlyMap<string, VerseEntry> | null => {
  try {
    return new Map(readRegistry(CONFIG.verseDir).entries.map((e) => [e.id, e]));
  } catch (e) {
    log('warn', 'episodes', 'the Channelverse registry is unusable; the links of the episodes are shown without their state', {dir: CONFIG.verseDir}, e);
    return null;
  }
};

export const episodesView = async (): Promise<EpisodeView[]> => {
  const records = await listEpisodes();
  const entries = records.some((r) => r.links.length) ? entriesNow() : null;
  return records.map((r) => episodeView(r, entries));
};

/** One episode opened; 404 when the project has none. */
export const episodeDetail = (id: string): {episode: EpisodeView; script: string | null} => {
  const record = readEpisode(id);
  if (!record) throw notFound(`no episode "${id}"`);
  return {episode: episodeView(record, record.links.length ? entriesNow() : null), script: episodeScript(record)};
};

/** Sends the episodes to every open page. Never rejects. */
export const broadcastEpisodes = async (): Promise<void> => {
  try {
    if (totalClients() === 0) return;
    broadcastAll({type: 'episodes', episodes: await episodesView()});
  } catch (e) {
    log('error', 'episodes', 'the episodes could not be sent to the open pages', {}, e);
  }
};

// ---------------------------------------------------------------- storing

export type EpisodeInput = {
  projectId: string;
  title: string;
  /** The exported video, which is copied; it is never changed or moved. */
  source: string;
  exportedAt?: string;
  video: {duration: number; width: number; height: number; fps: number};
  links: EpisodeLink[];
  /** The stage play the video was made from, and its script when the project holds it. */
  play: {title: string | null; script: string | null} | null;
};
export type StoredEpisode = {record: EpisodeRecord; dir: string; replaced: boolean; reflink: boolean};

/** The video into the episode being written: sharing the export's blocks where the filesystem can,
 * else as a copy, which needs the space. Returns whether the blocks are shared. */
const copyVideo = async (src: string, dest: string, bytes: number, dir: string): Promise<boolean> => {
  try {
    await episodeDeps.clone(src, dest);
    return true;
  } catch (e) {
    fs.rmSync(dest, {force: true});
    log('debug', 'episodes', 'the video cannot share its blocks with the export here; copying it', {dir, code: (e as NodeJS.ErrnoException).code ?? null});
  }
  let free: number | null = null;
  try {
    free = episodeDeps.freeBytes(dir);
  } catch (e) {
    log('warn', 'episodes', 'the free space of the Channelverse folder could not be read; copying the video without knowing it', {dir}, e);
  }
  if (free !== null && free < bytes + SPACE_MARGIN_BYTES) {
    log('warn', 'episodes', 'not enough free space for the episode', {dir, bytes, free, margin: SPACE_MARGIN_BYTES});
    throw new Error(`there is not enough free space for it: the video is ${mb(bytes)} and ${mb(free)} are free where the Channelverse is kept (${dir})`);
  }
  await episodeDeps.copy(src, dest);
  return false;
};

/** Puts the written episode in its place, the one before it aside until it is there. Returns
 * whether there was one before. */
const swapIn = (dir: string, tmp: string, id: string): boolean => {
  const final = path.join(dir, id);
  let old: string | null = null;
  if (fs.existsSync(final)) {
    old = path.join(dir, tmpName('old', id));
    fs.renameSync(final, old);
  }
  try {
    fs.renameSync(tmp, final);
  } catch (e) {
    if (old) {
      try {
        fs.renameSync(old, final);
      } catch (e2) {
        log('error', 'episodes', 'the episode before could not be put back after a failed replacement; it is put back when the episodes are next used', {id, at: old}, e2);
      }
    }
    throw e;
  }
  if (old) {
    try {
      fs.rmSync(old, {recursive: true, force: true});
    } catch (e) {
      log('warn', 'episodes', 'the replaced episode could not be removed; it is removed when the episodes are next used', {id, at: old}, e);
    }
  }
  return old !== null;
};

/**
 * Stores (or replaces) the episode of a project. Rejects, after logging, when it cannot: nothing
 * of the attempt is left then, and an episode the project already had is as it was. A poster that
 * cannot be taken does not stop it: the episode is stored without one.
 */
export const storeEpisode = (input: EpisodeInput): Promise<StoredEpisode> =>
  queued(async () => {
    const t0 = performance.now();
    const id = checkedId(input.projectId);
    const dir = root();
    let step = 'folder';
    let tmp: string | null = null;
    try {
      fs.mkdirSync(dir, {recursive: true});
      sweep(dir);
      step = 'source';
      const bytes = fs.statSync(input.source).size;
      if (!bytes) throw new Error(`the exported video ${input.source} is empty`);
      tmp = path.join(dir, tmpName('new', id));
      fs.mkdirSync(tmp);
      step = 'video';
      const video = path.join(tmp, EPISODE_VIDEO);
      const reflink = await copyVideo(input.source, video, bytes, dir);
      const copied = fs.statSync(video).size;
      if (copied !== bytes) throw new Error(`the copy of the video is ${copied} bytes and the export is ${bytes}`);
      step = 'poster';
      let poster: string | null = EPISODE_POSTER;
      try {
        // A frame a third of the way in: the opening frames of a video are often a fade from nothing.
        await episodeDeps.poster(video, Math.max(0, Math.min(input.video.duration / 3, input.video.duration - 0.5)), path.join(tmp, EPISODE_POSTER));
      } catch (e) {
        poster = null;
        log('warn', 'episodes', 'no poster frame could be taken; the episode is stored without one', {id}, e);
      }
      step = 'script';
      const script = input.play?.script ?? null;
      if (script !== null) fs.writeFileSync(path.join(tmp, EPISODE_PLAY), script);
      step = 'record';
      const record: EpisodeRecord = {
        version: 1,
        projectId: id,
        title: input.title,
        exportedAt: input.exportedAt ?? new Date().toISOString(),
        exportPath: input.source,
        video: {file: EPISODE_VIDEO, bytes, ...input.video},
        poster,
        links: input.links,
        play: input.play ? {title: input.play.title, script: script !== null ? EPISODE_PLAY : null} : null,
      };
      fs.writeFileSync(path.join(tmp, EPISODE_JSON), `${JSON.stringify(record, null, 2)}\n`);
      step = 'place';
      const replaced = swapIn(dir, tmp, id);
      tmp = null;
      log('info', 'episodes', replaced ? 'episode replaced' : 'episode stored', {id, bytes, reflink, poster: poster !== null, links: record.links.map((l) => l.id), play: record.play !== null, script: script !== null, ms: Math.round(performance.now() - t0)});
      return {record, dir: path.join(dir, id), replaced, reflink};
    } catch (e) {
      log('error', 'episodes', 'the episode could not be stored; an episode the project already had is kept as it was', {id, step, source: input.source, ms: Math.round(performance.now() - t0)}, e);
      if (tmp) {
        try {
          fs.rmSync(tmp, {recursive: true, force: true});
        } catch (e2) {
          log('warn', 'episodes', 'a half-written episode could not be removed; it is removed when the episodes are next used', {id, at: tmp}, e2);
        }
      }
      throw e;
    }
  });

/** Deletes the episode of a project: its video, poster, script and record. False when it has none. */
export const deleteEpisode = (rawId: string): Promise<boolean> =>
  queued(async () => {
    const t0 = performance.now();
    const id = checkedId(rawId);
    const dir = root();
    sweep(dir);
    const final = path.join(dir, id);
    if (!fs.existsSync(final)) {
      log('info', 'episodes', 'no episode to delete', {id});
      return false;
    }
    const bytes = readEpisode(id)?.video.bytes ?? null;
    // Out of its place first: a half-deleted episode is never listed.
    const gone = path.join(dir, tmpName('del', id));
    try {
      fs.renameSync(final, gone);
    } catch (e) {
      log('error', 'episodes', 'the episode could not be deleted; it is as it was', {id}, e);
      throw e;
    }
    try {
      fs.rmSync(gone, {recursive: true, force: true});
    } catch (e) {
      log('warn', 'episodes', 'the files of a deleted episode could not all be removed; the rest is removed when the episodes are next used', {id, at: gone}, e);
    }
    log('info', 'episodes', 'episode deleted', {id, bytes, ms: Math.round(performance.now() - t0)});
    return true;
  });
