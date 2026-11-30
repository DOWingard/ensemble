// Playback media for the viewer. The browser plays the project through Media Source Extensions, so
// every piece it appends must be fragmented MP4 that can be cut at any frame and placed anywhere:
//
// - clip proxies: each rendered clip re-encoded without B-frames and with a keyframe every half
//   second. Without B-frames, trimming a clip's tail (the render handle) with an append window never
//   drops a frame the kept ones depend on, and seeks decode at most half a second of video.
// - a one-second black filler in the same format, repeated under scenes that play from live code.
// - the voiceover as ten-second AAC segments on one continuous timeline.
//
// Everything lives in the project's untracked `.studio/preview/`, keyed by the source it was made
// from; the rendered clips themselves (and their cache hashes) are never touched.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {Project, SceneId} from '../../shared/types';
import {CONFIG} from '../config';
import {log} from '../log';
import {FF, atomically, run} from '../media';
import {fileUrl, projectDir} from '../projects/store';

export const PREVIEW_DIR = '.studio/preview';
const CLIPS_DIR = `${PREVIEW_DIR}/clips`;
/** Seconds per voiceover segment. */
const AUDIO_SEGMENT_SECONDS = 10;
const AUDIO_BITRATE = '128k';
/** ffmpeg threads per encode, so proxy encodes leave cores for the browser decoding playback. */
const ENCODE_THREADS = 4;
const CLIP_NAME_RE = /^([a-z0-9][a-z0-9-]{0,39})-([0-9a-f]{8})\.mp4$/;

export type Format = {fps: number; width: number; height: number};

/** Codec strings the browser's SourceBuffers are created with (H.264 High; AAC-LC). */
export const PREVIEW_CODECS = {video: 'avc1.64002a', audio: 'mp4a.40.2'};

export type AudioManifest = {
  codec: string;
  init: string;
  /** Segments on the voiceover timeline (seconds from the start of the voiceover). */
  segments: {url: string; start: number; duration: number}[];
};

const videoArgs = (fps: number) => {
  const gop = String(Math.max(1, Math.round(fps / 2)));
  return [
    '-an',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-profile:v', 'high',
    '-bf', '0',
    '-g', gop,
    '-keyint_min', gop,
    '-sc_threshold', '0',
    '-threads', String(ENCODE_THREADS),
    '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
    '-f', 'mp4',
  ];
};

// ---------------------------------------------------------------- encode queue
// On-demand requests (the viewer is waiting for that clip) go before background warming; a file
// already being produced is shared by everyone asking for it.
type Job = {key: string; priority: number; run: () => Promise<void>; promise: Promise<void>; resolve: () => void; reject: (e: unknown) => void; queuedAt: number};
const pending: Job[] = [];
const jobs = new Map<string, Job>();
let active = 0;

const pump = () => {
  while (active < CONFIG.previewEncodes && pending.length) {
    pending.sort((a, b) => b.priority - a.priority || a.queuedAt - b.queuedAt);
    const job = pending.shift()!;
    active++;
    const t0 = performance.now();
    job
      .run()
      .then(() => {
        log('debug', 'preview', 'media produced', {key: job.key, ms: Math.round(performance.now() - t0), waitedMs: Math.round(t0 - job.queuedAt), queued: pending.length});
        job.resolve();
      })
      .catch((e) => job.reject(e))
      .finally(() => {
        active--;
        jobs.delete(job.key);
        pump();
      });
  }
  if (pending.length > 8) log('debug', 'preview', 'preview encode queue is long', {queued: pending.length, active});
};

/** Produces `target` once (shared by concurrent callers); `priority` 1 = someone is waiting. */
const produce = (target: string, priority: number, make: () => Promise<void>): Promise<void> => {
  if (fs.existsSync(target)) return Promise.resolve();
  const existing = jobs.get(target);
  if (existing) {
    if (priority > existing.priority) existing.priority = priority;
    return existing.promise;
  }
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const job: Job = {key: target, priority, run: make, promise, resolve, reject, queuedAt: performance.now()};
  jobs.set(target, job);
  pending.push(job);
  pump();
  return promise;
};

// ---------------------------------------------------------------- format
const readProject = (dir: string): Partial<Project> | null => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8')) as Partial<Project>;
  } catch (e) {
    log('warn', 'preview', 'cannot read project.json', {dir}, e);
    return null;
  }
};

const formatOf = (p: Partial<Project> | null): Format => {
  if (p?.fps && p.width && p.height) return {fps: p.fps, width: p.width, height: p.height};
  log('warn', 'preview', 'project has no format; using 60 fps 1920×1080');
  return {fps: 60, width: 1920, height: 1080};
};

// ---------------------------------------------------------------- clips
export const isClipName = (name: string) => CLIP_NAME_RE.test(name);

/** Where the playback proxy of clip `name` (as in renders/) lives. */
export const clipProxyPath = (dir: string, name: string) => path.join(dir, CLIPS_DIR, name);

/** Absolute path of a clip's proxy; produced from `renders/<name>` if missing. Throws when the
 * render does not exist (`code: 'ENOENT'`). */
export const ensureClipProxy = async (projectId: string, name: string, priority: number): Promise<string> => {
  if (!CLIP_NAME_RE.test(name)) throw Object.assign(new Error(`"${name}" is not a clip name`), {status: 400});
  const dir = projectDir(projectId);
  const source = path.join(dir, 'renders', name);
  const target = path.join(dir, CLIPS_DIR, name);
  if (fs.existsSync(target)) return target;
  if (!fs.existsSync(source)) throw Object.assign(new Error(`renders/${name} does not exist`), {code: 'ENOENT', status: 404});
  const {fps} = formatOf(readProject(dir));
  await produce(target, priority, async () => {
    const t0 = performance.now();
    await atomically(target, (tmp) => run('ffmpeg', [...FF, '-i', source, ...videoArgs(fps), tmp], {context: 'preview'}).then(() => undefined));
    log('info', 'preview', 'clip proxy encoded', {projectId, name, priority, ms: Math.round(performance.now() - t0)});
  });
  return target;
};

/** Background: makes the proxy of a freshly rendered clip so the viewer never waits for it. */
export const warmClip = (projectId: string, renderFile: string) => {
  const name = path.basename(renderFile);
  if (!CLIP_NAME_RE.test(name)) return;
  ensureClipProxy(projectId, name, 0).catch((e) => log('warn', 'preview', 'could not warm a clip proxy; the viewer will retry on demand', {projectId, name}, e));
};

/** Removes proxies whose render no longer exists (a scene keeps only its current render). */
export const pruneOrphanProxies = async (projectId: string, dir: string = projectDir(projectId)): Promise<void> => {
  let names: string[];
  try {
    names = await fsp.readdir(path.join(dir, CLIPS_DIR));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'preview', 'cannot list clip proxies', {projectId}, e);
    return;
  }
  let removed = 0;
  for (const name of names) {
    if (!CLIP_NAME_RE.test(name) || fs.existsSync(path.join(dir, 'renders', name))) continue;
    await fsp.rm(path.join(dir, CLIPS_DIR, name), {force: true}).then(
      () => removed++,
      (e) => log('warn', 'preview', 'could not remove an orphaned clip proxy', {projectId, name}, e),
    );
  }
  if (removed) log('info', 'preview', 'removed orphaned clip proxies', {projectId, removed});
};

// ---------------------------------------------------------------- filler
/** One second of black in the proxy format. */
export const ensureFiller = async (projectId: string): Promise<string> => {
  const dir = projectDir(projectId);
  const {fps, width, height} = formatOf(readProject(dir));
  const target = path.join(dir, PREVIEW_DIR, `filler-${width}x${height}-${fps}.mp4`);
  await produce(target, 1, async () => {
    await atomically(target, (tmp) =>
      run('ffmpeg', [...FF, '-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:r=${fps}:d=1`, ...videoArgs(fps), tmp], {context: 'preview'}).then(() => undefined),
    );
    log('info', 'preview', 'filler encoded', {projectId, width, height, fps});
  });
  return target;
};

// ---------------------------------------------------------------- audio
/** Identity of the voiceover file: a new import (new size or mtime) gets new segments. */
const audioKey = (file: string) => {
  const st = fs.statSync(file);
  return createHash('sha256').update(`${file}:${st.size}:${st.mtimeMs}`).digest('hex').slice(0, 8);
};

const parsePlaylist = (text: string): {name: string; duration: number}[] => {
  const out: {name: string; duration: number}[] = [];
  let duration: number | null = null;
  for (const line of text.split('\n').map((l) => l.trim())) {
    const m = /^#EXTINF:([0-9.]+)/.exec(line);
    if (m) duration = Number(m[1]);
    else if (line && !line.startsWith('#') && duration !== null) {
      out.push({name: line, duration});
      duration = null;
    }
  }
  return out;
};

/** The voiceover as fMP4 AAC segments; null when the project has no voiceover. */
export const ensureAudio = async (projectId: string, priority: number): Promise<AudioManifest | null> => {
  const dir = projectDir(projectId);
  const p = readProject(dir);
  if (!p?.audio?.file) return null;
  const source = path.join(dir, p.audio.file);
  if (!fs.existsSync(source)) {
    log('warn', 'preview', 'the voiceover file is missing', {projectId, file: p.audio.file});
    return null;
  }
  const key = audioKey(source);
  const rel = `${PREVIEW_DIR}/audio-${key}`;
  const outDir = path.join(dir, rel);
  const playlist = path.join(outDir, 'index.m3u8');
  await produce(playlist, priority, async () => {
    const t0 = performance.now();
    const tmp = path.join(dir, PREVIEW_DIR, `.tmp-audio-${key}-${process.pid}`);
    await fsp.rm(tmp, {recursive: true, force: true});
    await fsp.mkdir(tmp, {recursive: true});
    try {
      await run(
        'ffmpeg',
        [
          ...FF,
          '-i', source,
          '-vn',
          '-c:a', 'aac',
          '-b:a', AUDIO_BITRATE,
          '-f', 'hls',
          '-hls_time', String(AUDIO_SEGMENT_SECONDS),
          '-hls_playlist_type', 'vod',
          '-hls_segment_type', 'fmp4',
          '-hls_fmp4_init_filename', 'init.mp4',
          '-hls_segment_filename', path.join(tmp, 'seg-%04d.m4s'),
          path.join(tmp, 'index.m3u8'),
        ],
        {context: 'preview'},
      );
      await fsp.rm(outDir, {recursive: true, force: true});
      await fsp.rename(tmp, outDir);
    } catch (e) {
      await fsp.rm(tmp, {recursive: true, force: true}).catch((rmErr) => log('warn', 'preview', 'could not remove temp audio segments', {tmp}, rmErr));
      throw e;
    }
    log('info', 'preview', 'voiceover segmented', {projectId, key, ms: Math.round(performance.now() - t0)});
    // Segments of earlier voiceovers are useless once the new ones exist.
    for (const name of await fsp.readdir(path.join(dir, PREVIEW_DIR)).catch(() => [] as string[])) {
      if (!name.startsWith('audio-') || name === `audio-${key}`) continue;
      await fsp.rm(path.join(dir, PREVIEW_DIR, name), {recursive: true, force: true}).catch((e) => log('warn', 'preview', 'could not remove old voiceover segments', {name}, e));
    }
  });
  const segments = parsePlaylist(await fsp.readFile(playlist, 'utf8'));
  if (!segments.length) throw new Error(`the voiceover playlist ${rel}/index.m3u8 lists no segments`);
  let start = 0;
  return {
    codec: PREVIEW_CODECS.audio,
    init: fileUrl(projectId, `${rel}/init.mp4`),
    segments: segments.map((s) => {
      const seg = {url: fileUrl(projectId, `${rel}/${s.name}`), start, duration: s.duration};
      start += s.duration;
      return seg;
    }),
  };
};

// ---------------------------------------------------------------- warm-up
/** Background: voiceover segments, filler and every current clip's proxy, in timeline order. */
export const warmProject = (projectId: string, freshRenders: {sceneId: SceneId; file: string}[]) => {
  const t0 = performance.now();
  const dir = projectDir(projectId);
  void (async () => {
    await pruneOrphanProxies(projectId, dir);
    await ensureAudio(projectId, 0).catch((e) => log('warn', 'preview', 'could not warm the voiceover segments; the viewer will retry on demand', {projectId}, e));
    await ensureFiller(projectId).catch((e) => log('warn', 'preview', 'could not warm the filler; the viewer will retry on demand', {projectId}, e));
    const missing = freshRenders.filter((r) => !fs.existsSync(path.join(dir, CLIPS_DIR, path.basename(r.file))));
    if (missing.length) log('info', 'preview', 'warming clip proxies', {projectId, missing: missing.length, of: freshRenders.length});
    await Promise.all(missing.map((r) => ensureClipProxy(projectId, path.basename(r.file), 0).catch((e) => log('warn', 'preview', 'could not warm a clip proxy', {projectId, sceneId: r.sceneId}, e))));
    if (missing.length) log('info', 'preview', 'clip proxies warmed', {projectId, count: missing.length, ms: Math.round(performance.now() - t0)});
  })();
};
