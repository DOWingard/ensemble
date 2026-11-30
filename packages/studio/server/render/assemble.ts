// The MP4 export assembled from the cached scene clips instead of a second browser render. A clip
// renders the same SceneSlot as the `full` composition without its fade shell, so frame f of a clip
// is frame from+f of the full render. ffmpeg adds what a clip lacks: the cut at the end of its beat
// (clips carry a tail handle), the scene fades (FadeShell's linear fade through black), and the V1
// fade where it falls inside the clip.
//
// Every beat becomes one encoded segment. Segments of placed scenes are cached in
// .studio/export/segments under everything that shapes their pixels (clip, length, fades, format,
// encoder), so a re-export only encodes the beats that changed. All segments use the same x264
// settings with `stitchable`, which keeps their stream headers identical, so they are joined by
// stream copy and the project mix is muxed in that same pass.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {renderMedia, selectComposition} from '@remotion/renderer';
import {mixOf, type MixStats} from '../../shared/audioMix';
import type {Project, SceneId, VoiceTimings} from '../../shared/types';
import {withProjectMix} from '../audio/mix';
import {CONFIG} from '../config';
import {fadeFrames, readSceneTransitions, type SceneTransitions} from '../export/transitions';
import {log} from '../log';
import {FF, atomically, run} from '../media';
import {loadProject, projectDir, readTimings, resolveClips} from '../projects/store';
import {withBundle} from './bundle';
import {exclusiveRender, getBrowser} from './browser';
import {readFormat, renderPlaced} from './queue';
import {renderOptsFor} from '../stacks';
import type {Format} from './sources';

/** Bumped when the segment pipeline changes in a way the cache key would not see. */
const SEGMENT_VERSION = 1;
const SEGMENTS_DIR = '.studio/export/segments';
const JOBS_DIR = '.studio/export';
/** Segment encodes in flight. x264 threads well on its own; a second encode fills the gaps of the
 * mostly serial decode and filter work. */
const ENCODE_CONCURRENCY = 2;
const SEGMENT_TIMEOUT_MS = 60 * 60_000;
const MUX_TIMEOUT_MS = 60 * 60_000;
const STALE_TMP_MS = 60 * 60_000;
/** Times the clips are re-collected when a scene is re-rendered while the export pins them. */
const PIN_ROUNDS = 3;

/** A failure of the ffmpeg assembly itself (not of the project): the browser render can still
 * make the video. */
export class AssembleError extends Error {}

export type AssembleClip = {sceneId: SceneId | null; beat: number; from: number; frames: number; fadeIn?: boolean; fadeOut?: boolean};
export type V1Fade = {fadeIn: number; fadeOut: number};

export type SegmentPlan = {
  clip: AssembleClip;
  /** Scene fade lengths in frames that ffmpeg applies (0 = cut). */
  fadeInFrames: number;
  fadeOutFrames: number;
  /** The V1 fade from black (its length, from project time 0) when it reaches into this clip. */
  v1In: number | null;
  /** The V1 fade to black (project-time start and length) when it reaches into this clip. */
  v1Out: {st: number; d: number} | null;
};

/** One segment per clip. `end` is the video length in seconds (where the V1 fade-out ends). Empty
 * beats get no scene fades here: their source is a span of the full composition, fades included. */
export const planSegments = (clips: AssembleClip[], fps: number, transitions: SceneTransitions, v1: V1Fade, end: number): SegmentPlan[] => {
  const {tin, tout, fits} = fadeFrames(transitions, fps);
  const inLen = Math.min(v1.fadeIn, end);
  const outSt = Math.max(0, end - v1.fadeOut);
  return clips.map((clip) => {
    const sceneFades = clip.sceneId !== null && fits(clip.frames);
    const t0 = clip.from / fps;
    const t1 = (clip.from + clip.frames) / fps;
    return {
      clip,
      fadeInFrames: sceneFades && clip.fadeIn !== false ? tin : 0,
      fadeOutFrames: sceneFades && clip.fadeOut !== false ? tout : 0,
      v1In: v1.fadeIn > 0 && t0 < inLen ? inLen : null,
      v1Out: v1.fadeOut > 0 && t1 > outSt ? {st: outSt, d: end - outSt} : null,
    };
  });
};

/** The ffmpeg filter graph that turns a clip into its segment (input 0 → [v]). ffmpeg's frame fade
 * scales frame k of a fade-in by k/n, as FadeShell's black overlay does; the V1 fade runs on
 * project time like the browser render's remux did, so the segment is shifted there and back. */
export const segmentFilter = (seg: SegmentPlan, fps: number): string => {
  const {from, frames} = seg.clip;
  const f = [`trim=end_frame=${frames}`, 'setpts=PTS-STARTPTS'];
  if (seg.fadeInFrames) f.push(`fade=t=in:s=0:n=${seg.fadeInFrames}`);
  if (seg.fadeOutFrames) f.push(`fade=t=out:s=${frames - seg.fadeOutFrames}:n=${seg.fadeOutFrames}`);
  if (seg.v1In !== null || seg.v1Out) {
    f.push(`setpts=PTS+${from}/(${fps}*TB)`);
    if (seg.v1In !== null) f.push(`fade=t=in:st=0:d=${seg.v1In.toFixed(3)}`);
    if (seg.v1Out) f.push(`fade=t=out:st=${seg.v1Out.st.toFixed(3)}:d=${seg.v1Out.d.toFixed(3)}`);
    f.push('setpts=PTS-STARTPTS');
  }
  f.push('format=yuv420p');
  return `[0:v]${f.join(',')}[v]`;
};

/** Encoder settings every segment shares; identical settings + `stitchable` = identical headers. */
export const encodeArgs = (fps: number) => [
  '-an',
  '-c:v', 'libx264',
  '-preset', 'medium',
  '-crf', '16',
  '-pix_fmt', 'yuv420p',
  '-x264-params', 'stitchable=1',
  '-video_track_timescale', String(fps * 1000),
];

/** Cache key of a placed scene's segment: the clip file name already carries the scene's content
 * hash; the filter carries length, fades and V1 overlap; the encoder build changes the headers. */
export const segmentKey = (seg: SegmentPlan, clipFile: string, fmt: Format, encoder: string): string =>
  createHash('sha256')
    .update(JSON.stringify({v: SEGMENT_VERSION, clip: path.basename(clipFile), filter: segmentFilter(seg, fmt.fps), fmt, enc: encodeArgs(fmt.fps), encoder}))
    .digest('hex')
    .slice(0, 16);

let encoderVersion: Promise<string> | null = null;
/** First line of `ffmpeg -version` (its x264 build decides the segment headers). */
const ffmpegVersion = (): Promise<string> => {
  encoderVersion ??= run('ffmpeg', ['-hide_banner', '-version'], {context: 'export.assemble', timeoutMs: 30_000})
    .then((out) => out.split('\n')[0]?.trim() ?? 'unknown')
    .catch((e) => {
      encoderVersion = null;
      throw new AssembleError(`cannot run ffmpeg: ${(e as Error).message}`);
    });
  return encoderVersion;
};

type Probe = {frames: number; headers: string};
const probeVideo = async (file: string): Promise<Probe> => {
  const out = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=nb_frames,extradata', '-show_data', '-of', 'json', file], {
    context: 'export.assemble',
    timeoutMs: 60_000,
  });
  const s = (JSON.parse(out) as {streams?: {nb_frames?: string; extradata?: string}[]}).streams?.[0];
  return {frames: Number(s?.nb_frames ?? NaN), headers: createHash('sha256').update(s?.extradata ?? '').digest('hex').slice(0, 16)};
};

/** Hard link (or copy across filesystems) so a clip pruned by a re-render stays readable. */
export const pin = (src: string, dst: string): 'linked' | 'copied' => {
  try {
    fs.linkSync(src, dst);
    return 'linked';
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'EXDEV' && code !== 'EPERM') throw e;
    log('debug', 'export.assemble', 'hard link not possible here; copying the clip instead', {code, src, dst});
    fs.copyFileSync(src, dst);
    return 'copied';
  }
};

type Pinned = {project: Project; timings: VoiceTimings; clips: AssembleClip[]; totalFrames: number; files: Record<SceneId, string>};

/** Renders stale clips, then pins the clip of every placed scene into `jobDir`. */
const pinClips = async (projectId: string, jobDir: string, trace: string): Promise<Pinned> => {
  for (let round = 1; round <= PIN_ROUNDS; round++) {
    const current = await renderPlaced(projectId);
    const [project, timings] = await Promise.all([loadProject(projectId), readTimings(projectId)]);
    if (!timings) throw new Error('the voiceover has not been aligned yet (voice/timings.json is missing)');
    const {clips, totalFrames} = resolveClips(project, timings);
    const files: Record<SceneId, string> = {};
    let lost: SceneId | null = null;
    for (const c of clips) {
      if (!c.sceneId || files[c.sceneId]) continue;
      const src = current[c.sceneId];
      const dst = src ? path.join(jobDir, path.basename(src)) : '';
      try {
        if (!src) throw Object.assign(new Error('no clip'), {code: 'ENOENT'});
        pin(src, dst);
        files[c.sceneId] = dst;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        lost = c.sceneId;
        break;
      }
    }
    if (!lost) return {project, timings, clips, totalFrames, files};
    log('info', 'export.assemble', 'a scene was re-rendered while its clip was being collected; collecting again', {trace, projectId, sceneId: lost, round});
    for (const f of Object.values(files)) fs.rmSync(f, {force: true});
  }
  log('error', 'export.assemble', 'placed scenes kept changing while their clips were collected', {trace, projectId});
  throw new Error('scenes kept changing while the export collected their clips; try again when the agent is idle');
};

/** An empty beat as the full composition draws it (a "no scene placed" card, with its fades). */
// It mounts no scene, so it takes the options of the scene whose bundle it borrows.
const renderEmptyBeat = (projectId: string, bundleScene: SceneId, clip: AssembleClip, fmt: Format, target: string, trace: string) => {
  const ro = renderOptsFor(projectDir(projectId), [bundleScene]);
  return exclusiveRender(() =>
    withBundle(projectId, [bundleScene], async (serveUrl) => {
      const t0 = performance.now();
      const browser = await getBrowser();
      const spec = {sceneId: null, beat: clip.beat, from: clip.from, frames: clip.frames, ...(clip.fadeIn === false ? {fadeIn: false} : {}), ...(clip.fadeOut === false ? {fadeOut: false} : {})};
      const inputProps = {...fmt, clips: [spec], audio: null};
      const composition = await selectComposition({serveUrl, id: 'full', inputProps, puppeteerInstance: browser, chromiumOptions: {gl: CONFIG.gl}, timeoutInMilliseconds: ro.timeoutInMilliseconds, logLevel: 'error'});
      await renderMedia({
        serveUrl,
        composition,
        inputProps,
        codec: 'h264',
        crf: 16,
        pixelFormat: 'yuv420p',
        imageFormat: 'jpeg',
        jpegQuality: 95,
        muted: true,
        frameRange: [clip.from, clip.from + clip.frames - 1],
        outputLocation: target,
        overwrite: true,
        puppeteerInstance: browser,
        chromiumOptions: {gl: CONFIG.gl},
        timeoutInMilliseconds: ro.timeoutInMilliseconds,
        ...(ro.concurrency !== undefined ? {concurrency: ro.concurrency} : {}),
        logLevel: 'error',
      });
      log('info', 'export.assemble', 'empty beat rendered', {trace, projectId, beat: clip.beat, frames: clip.frames, ms: Math.round(performance.now() - t0)});
    }),
  );
};

/** Encodes one segment atomically; `onFrame` receives the frames encoded so far. */
const encodeSegment = (source: string, filter: string, fps: number, target: string, onFrame: (n: number) => void) =>
  atomically(target, async (tmp) => {
    let rest = '';
    await run('ffmpeg', [...FF, '-nostats', '-progress', 'pipe:1', '-i', source, '-filter_complex', filter, '-map', '[v]', ...encodeArgs(fps), '-f', 'mp4', tmp], {
      context: 'export.assemble',
      timeoutMs: SEGMENT_TIMEOUT_MS,
      onStdout: (chunk) => {
        const lines = (rest + chunk.toString()).split('\n');
        rest = lines.pop() ?? '';
        for (const line of lines) if (line.startsWith('frame=')) onFrame(Number(line.slice(6)) || 0);
      },
    });
  });

/** Runs `fn` over `items` with at most `n` in flight; stops taking new items after a failure. */
const pool = async <T>(items: T[], n: number, fn: (item: T) => Promise<void>) => {
  let next = 0;
  let failed = false;
  await Promise.all(
    Array.from({length: Math.min(n, items.length)}, async () => {
      while (!failed && next < items.length) {
        const item = items[next++];
        try {
          await fn(item);
        } catch (e) {
          failed = true;
          throw e;
        }
      }
    }),
  );
};

/** Deletes cached segments this export did not use; temp files only once abandoned. */
const pruneSegments = (segDir: string, keep: Set<string>, trace: string, projectId: string) => {
  let removed = 0;
  for (const name of fs.readdirSync(segDir)) {
    const abs = path.join(segDir, name);
    if (keep.has(abs)) continue;
    try {
      if (name.startsWith('.') && Date.now() - fs.statSync(abs).mtimeMs < STALE_TMP_MS) continue;
      fs.rmSync(abs, {force: true});
      removed++;
    } catch (e) {
      log('warn', 'export.assemble', 'could not prune an export segment', {trace, projectId, file: name}, e);
    }
  }
  if (removed) log('info', 'export.assemble', 'pruned unused export segments', {trace, projectId, removed, kept: keep.size});
};

export type AssembleHooks = {onStage?: (stage: string) => void; onProgress?: (progress: number) => void};

/** Writes the whole video with the project mix to `out` from the scene clips (stale ones are
 * rendered first). Throws AssembleError when ffmpeg's part fails; other errors are the project's. */
export const assembleFromClips = async (projectId: string, out: string, trace: string, hooks: AssembleHooks = {}): Promise<{missing: string[]; stats: MixStats | null}> => {
  const t0 = performance.now();
  const dir = projectDir(projectId);
  const segDir = path.join(dir, SEGMENTS_DIR);
  const jobDir = path.join(dir, JOBS_DIR, `job-${trace}`);
  fs.mkdirSync(segDir, {recursive: true});
  fs.mkdirSync(jobDir, {recursive: true});
  try {
    hooks.onStage?.('rendering stale clips');
    const {clips, totalFrames, files} = await pinClips(projectId, jobDir, trace);
    const fmt = readFormat(dir);
    let at = 0;
    for (const c of clips) {
      if (c.from !== at) throw new AssembleError(`the scenes channel is not contiguous at beat ${c.beat + 1} (starts at frame ${c.from}, expected ${at})`);
      at += c.frames;
    }
    if (at !== totalFrames) throw new AssembleError(`the clips cover ${at} frames but the video has ${totalFrames}`);
    const placedIds = clips.map((c) => c.sceneId).filter((x): x is SceneId => Boolean(x));
    if (!placedIds.length) throw new Error('no scenes are placed in the scenes channel');
    const encoder = await ffmpegVersion();

    return await withProjectMix(projectId, trace, async (pm) => {
      const v1 = mixOf(await loadProject(projectId)).v1;
      const plans = planSegments(clips, fmt.fps, readSceneTransitions(projectDir(projectId)), v1, pm.seconds);
      type Job = {plan: SegmentPlan; source: string; target: string; cached: boolean; empty: boolean};
      const jobs: Job[] = plans.map((plan, i) => {
        const id = plan.clip.sceneId;
        if (!id) return {plan, source: path.join(jobDir, `empty-${i}.mp4`), target: path.join(jobDir, `segment-empty-${i}.mp4`), cached: false, empty: true};
        const target = path.join(segDir, `${id}-${segmentKey(plan, files[id], fmt, encoder)}.mp4`);
        return {plan, source: files[id], target, cached: fs.existsSync(target), empty: false};
      });
      const todo = jobs.filter((j) => !j.cached);
      log('info', 'export.assemble', 'assembling the video from scene clips', {
        trace,
        projectId,
        segments: jobs.length,
        cached: jobs.length - todo.length,
        encode: todo.length,
        emptyBeats: jobs.filter((j) => j.empty).length,
        frames: totalFrames,
        v1,
      });

      for (const j of jobs.filter((x) => x.empty)) await renderEmptyBeat(projectId, placedIds[0], j.plan.clip, fmt, j.source, trace);

      hooks.onStage?.('encoding the scenes');
      let done = jobs.filter((j) => j.cached).reduce((n, j) => n + j.plan.clip.frames, 0);
      const live = new Map<Job, number>();
      const report = () => hooks.onProgress?.(Math.min(1, (done + [...live.values()].reduce((a, b) => a + b, 0)) / totalFrames));
      report();
      const tEnc = performance.now();
      try {
        await pool(todo, ENCODE_CONCURRENCY, async (j) => {
          const ts = performance.now();
          await encodeSegment(j.source, segmentFilter(j.plan, fmt.fps), fmt.fps, j.target, (n) => {
            live.set(j, Math.min(n, j.plan.clip.frames));
            report();
          });
          live.delete(j);
          done += j.plan.clip.frames;
          report();
          const ms = Math.round(performance.now() - ts);
          log('debug', 'export.assemble', 'segment encoded', {trace, projectId, sceneId: j.plan.clip.sceneId, beat: j.plan.clip.beat, frames: j.plan.clip.frames, ms, fps: +((j.plan.clip.frames * 1000) / Math.max(1, ms)).toFixed(1)});
        });
      } catch (e) {
        log('error', 'export.assemble', 'encoding a segment failed', {trace, projectId}, e);
        throw new AssembleError(`encoding the scenes failed: ${(e as Error).message}`);
      }
      if (todo.length) {
        const ms = Math.round(performance.now() - tEnc);
        const frames = todo.reduce((n, j) => n + j.plan.clip.frames, 0);
        log('info', 'export.assemble', 'segments encoded', {trace, projectId, segments: todo.length, frames, ms, fps: +((frames * 1000) / Math.max(1, ms)).toFixed(1)});
      }

      // A cached segment from a broken write, or headers that differ, would corrupt the stream copy.
      const probes = await Promise.all(jobs.map((j) => probeVideo(j.target)));
      const votes = new Map<string, number>();
      for (const p of probes) votes.set(p.headers, (votes.get(p.headers) ?? 0) + 1);
      const headers = [...votes].sort((a, b) => b[1] - a[1])[0][0];
      const bad = jobs.map((j, i) => ({j, p: probes[i]})).filter(({j, p}) => p.frames !== j.plan.clip.frames || p.headers !== headers);
      if (bad.length) {
        const detail = bad.map(({j, p}) => ({beat: j.plan.clip.beat, sceneId: j.plan.clip.sceneId, cached: j.cached, expected: j.plan.clip.frames, got: p.frames, headers: p.headers}));
        log('error', 'export.assemble', 'segments do not fit together; dropping them from the cache', {trace, projectId, headers, bad: detail});
        for (const {j} of bad) fs.rmSync(j.target, {force: true});
        throw new AssembleError(`${bad.length} encoded scene segment(s) did not match (frame count or stream headers)`);
      }

      hooks.onStage?.('mixing the audio');
      hooks.onProgress?.(1);
      const list = path.join(jobDir, 'segments.txt');
      fs.writeFileSync(list, jobs.map((j) => `file '${j.target.replace(/'/g, "'\\''")}'\nduration ${(j.plan.clip.frames / fmt.fps).toFixed(9)}\n`).join(''));
      const tMux = performance.now();
      try {
        await run(
          'ffmpeg',
          [...FF, '-f', 'concat', '-safe', '0', '-i', list, '-i', pm.abs, '-map', '0:v', '-c:v', 'copy', '-map', '1:a', '-c:a', 'aac', '-b:a', '192k', '-t', pm.seconds.toFixed(3), '-movflags', '+faststart', '-f', 'mp4', out],
          {context: 'export.assemble', timeoutMs: MUX_TIMEOUT_MS},
        );
      } catch (e) {
        log('error', 'export.assemble', 'joining the segments with the project mix failed', {trace, projectId, mix: pm.key}, e);
        throw new AssembleError(`joining the scenes with the audio failed: ${(e as Error).message}`);
      }
      const final = await probeVideo(out);
      if (final.frames !== totalFrames) {
        log('error', 'export.assemble', 'the joined video has the wrong number of frames', {trace, projectId, expected: totalFrames, got: final.frames});
        throw new AssembleError(`the joined video has ${final.frames} frames instead of ${totalFrames}`);
      }
      pruneSegments(segDir, new Set(jobs.filter((j) => !j.empty).map((j) => j.target)), trace, projectId);
      log('info', 'export.assemble', 'video assembled from scene clips', {
        trace,
        projectId,
        frames: totalFrames,
        encoded: todo.length,
        cached: jobs.length - todo.length,
        muxMs: Math.round(performance.now() - tMux),
        ms: Math.round(performance.now() - t0),
      });
      return {missing: pm.missing, stats: pm.stats};
    });
  } finally {
    fs.rmSync(jobDir, {recursive: true, force: true});
  }
};
