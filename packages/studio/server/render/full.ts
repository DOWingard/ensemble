// The whole video as one MP4: placed scenes with their fades, and the project mix as audio (the
// voiceover and every background channel with their effects, faders and ducking, see
// server/audio/mix.ts).
//
// It is assembled from the cached scene clips (./assemble.ts), so only stale clips and changed
// segments cost time. If ffmpeg's assembly fails, the whole video is rendered in the browser from
// the `full` composition instead and the mix muxed in afterwards.
import fs from 'node:fs';
import path from 'node:path';
import {renderMedia, selectComposition} from '@remotion/renderer';
import type {MixStats} from '../../shared/audioMix';
import type {SceneId} from '../../shared/types';
import {mixWarnings, remuxWithMix} from '../audio/mix';
import {checkCuePhrases} from '../build/cues';
import {checkProjectDetailed, formatDiagnostics, type Diagnostic} from '../check';
import {CONFIG} from '../config';
import {log, traceId} from '../log';
import {loadProject, loadVoiceTimeline, projectDir, readTimings, resolveClips, updateProject} from '../projects/store';
import {AssembleError, assembleFromClips} from './assemble';
import {withBundle} from './bundle';
import {exclusiveRender, getBrowser, isBrowserFailure, resetBrowser} from './browser';
import {readFormat} from './queue';
import {renderOptsFor} from '../stacks';
import {projectExportDir, removeStaleTemps} from '../export/folder';
import {tmpSibling, type Format} from './sources';

/** File-name slug of a project name ("Do AI apps…?" → "do-ai-apps"), falling back to the id. */
export const exportSlug = (name: string, id: string) =>
  name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '') || id;

export type FullRenderResult = {path: string; warnings: string[]};
export type FullRenderOptions = {
  /** Ignore a custom video export folder for this one export and use the default. */
  useDefaultFolder?: boolean;
};
export type FullRenderHooks = {
  /** What the export is doing now ("checking the scenes", "encoding the scenes", "mixing the audio"). */
  onStage?: (stage: string) => void;
  /** Share of the current stage done, 0…1. */
  onProgress?: (progress: number) => void;
};

const running = new Map<string, Promise<FullRenderResult>>();

type BrowserRender = {
  projectId: string;
  trace: string;
  placed: SceneId[];
  clips: ReturnType<typeof resolveClips>['clips'];
  totalFrames: number;
  fmt: Format;
  audio: string;
  tmp: string;
  hooks: FullRenderHooks;
};

/** Every frame through the browser from the `full` composition, then the project mix muxed in. */
const renderInBrowser = async ({projectId, trace, placed, clips, totalFrames, fmt, audio, tmp, hooks}: BrowserRender): Promise<{missing: string[]; stats: MixStats | null}> => {
  const inputProps = {
    ...fmt,
    clips: clips.map((c) => ({sceneId: c.sceneId, beat: c.beat, from: c.from, frames: c.frames, ...(c.fadeIn === false ? {fadeIn: false} : {}), ...(c.fadeOut === false ? {fadeOut: false} : {})})),
    audio,
  };
  let mix: {missing: string[]; stats: MixStats | null} = {missing: [], stats: null};
  const ro = renderOptsFor(projectDir(projectId), placed);
  hooks.onStage?.('waiting for other renders');
  const attempt = () =>
    exclusiveRender(() =>
      withBundle(projectId, placed, async (serveUrl) => {
        hooks.onStage?.('rendering');
        const browser = await getBrowser();
        const composition = await selectComposition({serveUrl, id: 'full', inputProps, puppeteerInstance: browser, chromiumOptions: {gl: CONFIG.gl}, timeoutInMilliseconds: ro.timeoutInMilliseconds, logLevel: 'error'});
        if (composition.durationInFrames !== totalFrames) {
          log('warn', 'render.full', 'composition length differs from the channel length', {trace, projectId, composition: composition.durationInFrames, totalFrames});
        }
        let lastBucket = -1;
        await renderMedia({
          serveUrl,
          composition,
          inputProps,
          codec: 'h264',
          audioCodec: 'aac',
          crf: 16,
          pixelFormat: 'yuv420p',
          imageFormat: 'jpeg',
          jpegQuality: 95,
          outputLocation: tmp,
          overwrite: true,
          puppeteerInstance: browser, chromiumOptions: {gl: CONFIG.gl},
          timeoutInMilliseconds: ro.timeoutInMilliseconds,
          ...(ro.concurrency !== undefined ? {concurrency: ro.concurrency} : {}),
          logLevel: 'error',
          onBrowserLog: ({type, text}) => {
            if (type === 'error') log('warn', 'render.full', 'browser console error during render', {trace, text: text.slice(0, 1000)});
          },
          onProgress: ({progress, renderedFrames, encodedFrames}) => {
            hooks.onProgress?.(progress);
            const bucket = Math.floor(progress * 10);
            if (bucket === lastBucket) return;
            lastBucket = bucket;
            log('info', 'render.full', 'full render progress', {trace, projectId, pct: bucket * 10, renderedFrames, encodedFrames, frames: composition.durationInFrames});
          },
        });
        hooks.onStage?.('mixing the audio');
        mix = await remuxWithMix(projectId, tmp, trace);
      }),
    );
  try {
    await attempt();
  } catch (e) {
    if (!isBrowserFailure(e)) throw e;
    log('warn', 'render.full', 'full render lost the browser; retrying once with a new one', {trace, projectId, attempt: 2}, e);
    await resetBrowser('browser failure during full render');
    await attempt();
  }
  return mix;
};

const render = async (projectId: string, hooks: FullRenderHooks, opts: FullRenderOptions): Promise<FullRenderResult> => {
  const trace = traceId('full');
  const t0 = performance.now();
  const dir = projectDir(projectId);
  await loadVoiceTimeline();
  const [project, timings] = await Promise.all([loadProject(projectId), readTimings(projectId)]);
  if (!timings) throw new Error('the voiceover has not been aligned yet (voice/timings.json is missing)');
  if (!project.audio) throw new Error('the project has no voiceover');
  const {clips, totalFrames} = resolveClips(project, timings);
  const placed: SceneId[] = [...new Set(clips.map((c) => c.sceneId).filter((x): x is SceneId => Boolean(x)))];
  if (!placed.length) throw new Error('no scenes are placed in the scenes channel');

  hooks.onStage?.('checking the scenes');
  // A broken placed scene would fail its clip render or the browser render minutes in; report it up
  // front. An unspoken cue phrase throws mid-render (the full composition does not catch scene errors).
  const check = await checkProjectDetailed(projectId, placed);
  const blocking = new Map<SceneId, Diagnostic[]>(placed.map((id) => [id, [...(check.blocking[id] ?? [])]]));
  for (const d of checkCuePhrases(dir, placed, timings)) if (d.sceneId && blocking.has(d.sceneId)) blocking.get(d.sceneId)!.push(d);
  const failing = placed.filter((id) => blocking.get(id)!.length);
  if (failing.length) {
    log('error', 'render.full', 'placed scenes fail the check; not rendering', {trace, projectId, failing});
    throw new Error(`fix these scenes first:\n${failing.map((id) => formatDiagnostics(blocking.get(id)!)).join('\n')}`);
  }

  const fmt = readFormat(dir);
  const slug = exportSlug(project.name, project.id);
  // Checked again here, right before the work starts: the folder may have gone since the request.
  const outDir = await projectExportDir(projectId, {useDefault: opts.useDefaultFolder});
  const out = path.join(outDir, `${slug}.mp4`);
  log('info', 'render.full', 'full render started', {trace, projectId, scenes: placed, totalFrames, out});

  // The temporary file sits beside the target, so the final rename is atomic on any filesystem.
  const tmp = tmpSibling(out);
  removeStaleTemps(outDir, tmp);
  // What the mix under the picture left out and what was measured on it, whichever way the video is made.
  let mix: {missing: string[]; stats: MixStats | null} = {missing: [], stats: null};
  let method: 'clips' | 'browser' = 'clips';
  try {
    try {
      mix = await assembleFromClips(projectId, tmp, trace, hooks);
    } catch (e) {
      if (!(e instanceof AssembleError)) throw e;
      log('warn', 'render.full', 'assembling from the scene clips failed; rendering the whole video in the browser instead', {trace, projectId}, e);
      method = 'browser';
      fs.rmSync(tmp, {force: true});
      mix = await renderInBrowser({projectId, trace, placed, clips, totalFrames, fmt, audio: path.basename(project.audio.file), tmp, hooks});
    }
    fs.renameSync(tmp, out);
  } catch (e) {
    log('error', 'render.full', 'full render failed', {trace, projectId, method, ms: Math.round(performance.now() - t0)}, e);
    throw e;
  } finally {
    fs.rmSync(tmp, {force: true});
  }
  await updateProject(projectId, (p) => {
    p.exports.mp4 = out;
  });
  const warnings = mixWarnings(mix);
  log('info', 'render.full', 'full render finished', {trace, projectId, out, method, frames: totalFrames, warnings, ms: Math.round(performance.now() - t0)});
  return {path: out, warnings};
};

/** Renders the full video to <video export folder>/<project id>/<slug>.mp4 and returns its absolute path plus warnings.
 * Concurrent calls for the same project share one render (only the first caller's hooks run). */
export const renderFull = async (projectId: string, hooks: FullRenderHooks = {}, opts: FullRenderOptions = {}): Promise<FullRenderResult> => {
  const existing = running.get(projectId);
  if (existing) {
    log('info', 'render.full', 'full render already running; joining it', {projectId});
    return existing;
  }
  const job = render(projectId, hooks, opts);
  running.set(projectId, job);
  try {
    return await job;
  } finally {
    running.delete(projectId);
  }
};
