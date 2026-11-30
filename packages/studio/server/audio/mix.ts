// The project mix every render carries: the whole sound of the video as one lossless file, made
// by playing the mix plan through the audio graph (graph.ts): the voiceover and every background
// channel with their clips, effects, faders and fades, the background ducked by the voiceover when
// ducking is on, the master effects and the output limiter, cut to the video. The MP4 export muxes
// it under the picture and Shorts play windows of it, so a render carries every channel exactly as
// the studio plays it.
//
// `.studio/preview/mix-<key>/mix.flac` with what was measured beside it (`mix.json`). The key is
// the plan's own (everything that is heard: see shared/mixPlan.ts) plus the voiceover file, so
// the mix is made again exactly when it would sound different, and working it out reads no audio.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {mixOf, type MixStats, type SampleId} from '../../shared/audioMix';
import {mixKeyMaterial, planClipCount, planDeviceCount, planMix, type MixPlan} from '../../shared/mixPlan';
import type {Project} from '../../shared/types';
import {log} from '../log';
import {FF, run} from '../media';
import {fileUrl, loadProject, loadVoiceTimeline, projectDir, readTimings, resolveClips} from '../projects/store';
import {FX_CHAINS, renderMixGraph, type SampleReader} from './graph';
import {PcmWriter} from './pcm';
import {withAudio} from './store';
import {readFrames, readWavInfo, wavIdentity, type WavInfo} from './wav';

const MIX_DIR = '.studio/preview';
const MIX_PREFIX = 'mix-';

/** Video length in seconds (the scenes channel, else the voiceover). */
export const videoSeconds = async (project: Project): Promise<number> => {
  await loadVoiceTimeline();
  const timings = await readTimings(project.id);
  const {totalFrames} = resolveClips(project, timings);
  return totalFrames / project.fps;
};

export type ProjectMix = {
  /** Project-relative path (servable: it is under .studio/preview/). */
  rel: string;
  abs: string;
  key: string;
  /** Length of the mix = the video, seconds. */
  seconds: number;
  /** Clips left out because their sample is gone from the project, as "name (A3)". */
  missing: string[];
  /** What was measured when the mix was made; null when that record is not there. */
  stats: MixStats | null;
};

type Source = {abs: string; hash: string; frames: number; channels: 1 | 2};
type Planned = {rel: string; abs: string; key: string; seconds: number; missing: string[]; plan: MixPlan; voiceAbs: string; voiceStat: {size: number; mtimeMs: number}; sources: Map<SampleId, Source>};

/** The sources a mix read are not the ones it was planned from: a sample or the voiceover was
 * replaced while it was being made. */
class StaleSources extends Error {}

const voiceStatOf = async (projectId: string, voiceAbs: string, rel: string) => {
  try {
    const st = await fsp.stat(voiceAbs);
    return {size: st.size, mtimeMs: Math.round(st.mtimeMs)};
  } catch (e) {
    log('error', 'audio.mix', 'voiceover file is missing; cannot mix', {projectId, file: rel}, e);
    throw new Error(`voiceover file missing: ${rel}`);
  }
};

/** What the mix is made of and its cache key, as the project is now; reads no audio and makes no files. */
const planProjectMix = async (projectId: string, project: Project): Promise<Planned> => {
  if (!project.audio) throw new Error('the project has no voiceover');
  const dir = projectDir(projectId);
  const voiceAbs = path.join(dir, project.audio.file);
  const voiceStat = await voiceStatOf(projectId, voiceAbs, project.audio.file);
  const end = await videoSeconds(project);
  if (!(end > 0)) throw new Error('the video is empty (no scenes are placed and there is no voiceover)');
  const {infos, files} = await withAudio(dir, async (s) => ({infos: s.infos(), files: new Map(s.samples.map((e) => [e.id, path.join(dir, ...e.path.split('/'))]))}));
  const plan = planMix(mixOf(project), infos, end);
  const sources = new Map<SampleId, Source>();
  for (const strip of plan.backgrounds) {
    for (const c of strip.clips) {
      const info = infos.get(c.sample);
      const abs = files.get(c.sample);
      if (info && abs) sources.set(c.sample, {abs, hash: info.hash, frames: info.frames, channels: info.channels});
    }
  }
  const key = createHash('sha256')
    .update(JSON.stringify({mix: mixKeyMaterial(plan), voice: {name: path.basename(voiceAbs), ...voiceStat}}))
    .digest('hex')
    .slice(0, 12);
  const rel = `${MIX_DIR}/${MIX_PREFIX}${key}/mix.flac`;
  return {rel, abs: path.join(dir, rel), key, seconds: end, missing: plan.missing.map((m) => m.label), plan, voiceAbs, voiceStat, sources};
};

/** Cache key of the project mix as the project is now, or null when it has no voiceover. Cheap: no
 * audio is read. */
export const projectMixKey = async (projectId: string): Promise<string | null> => {
  const project = await loadProject(projectId);
  if (!project.audio) return null;
  return (await planProjectMix(projectId, project)).key;
};

const statsFile = (mixAbs: string) => path.join(path.dirname(mixAbs), 'mix.json');

const readStats = async (mixAbs: string): Promise<MixStats | null> => {
  try {
    const raw = JSON.parse(await fsp.readFile(statsFile(mixAbs), 'utf8')) as {stats?: MixStats};
    return raw.stats && typeof raw.stats.seconds === 'number' && typeof raw.stats.limitedDb === 'number' ? raw.stats : null;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'audio.mix', 'the record of what was measured on a mix is unreadable; the mix is used without it', {file: statsFile(mixAbs)}, e);
    return null;
  }
};

/** Mix files in use by a render; never pruned while pinned. */
const mixPins = new Map<string, number>();
const mixJobs = new Map<string, Promise<MixStats>>();

/** What identifies the files a mix reads, to tell afterwards that it read what it was planned from. */
const identities = async (p: Planned): Promise<string> => {
  const parts: string[] = [];
  for (const [id, s] of p.sources) parts.push(`${id}:${s.hash}:${await wavIdentity(s.abs)}`);
  return parts.join('|');
};

const encodeMix = async (projectId: string, p: Planned, trace: string): Promise<MixStats> => {
  const t0 = performance.now();
  const {plan} = p;
  let voice: WavInfo;
  try {
    voice = await readWavInfo(p.voiceAbs);
  } catch (e) {
    log('error', 'audio.mix', 'the voiceover cannot be read for the mix', {trace, projectId, key: p.key, file: path.basename(p.voiceAbs)}, e);
    throw new Error(`mixing the audio failed: the voiceover could not be read (${(e as Error).message})`);
  }
  const before = await identities(p);
  const reader: SampleReader = {
    read: (id, from, n) => readFrames(id === 'voice' ? p.voiceAbs : (p.sources.get(id) as Source).abs, from, n),
    channels: (id) => (id === 'voice' ? voice.channels : (p.sources.get(id) as Source).channels),
    frames: (id) => (id === 'voice' ? voice.frames : (p.sources.get(id) as Source).frames),
  };
  await fsp.mkdir(path.dirname(p.abs), {recursive: true});
  const tmp = `${p.abs}.${process.pid}.tmp.flac`;
  const enc = new PcmWriter(tmp, ['-c:a', 'flac', '-sample_fmt', 's32'], 'audio.mix');
  let reached = 0;
  let stats: MixStats;
  try {
    stats = await renderMixGraph(plan, reader, FX_CHAINS, (frames) => enc.write(frames), {trace, onProgress: (f) => (reached = f)});
    await enc.finish();
    // Read from what it was planned from? A sample or the voiceover replaced meanwhile makes this
    // the mix of another key.
    const [after, voiceNow, registry] = await Promise.all([
      identities(p).catch(() => ''),
      voiceStatOf(projectId, p.voiceAbs, path.basename(p.voiceAbs)).catch(() => null),
      withAudio(projectDir(projectId), async (s) => s.infos()),
    ]);
    const sameContent = [...p.sources].every(([id, s]) => registry.get(id)?.hash === s.hash && !registry.get(id)?.missing);
    if (after !== before || !sameContent || !voiceNow || voiceNow.size !== p.voiceStat.size || voiceNow.mtimeMs !== p.voiceStat.mtimeMs) throw new StaleSources('the audio changed while it was being mixed');
    await fsp.rename(tmp, p.abs);
  } catch (e) {
    enc.kill();
    await fsp.rm(tmp, {force: true}).catch(() => undefined);
    if (e instanceof StaleSources) {
      log('warn', 'audio.mix', 'the audio changed while it was being mixed; the mix is made again from what is there now', {trace, projectId, key: p.key});
      throw e;
    }
    log('error', 'audio.mix', 'could not make the project mix', {trace, projectId, key: p.key, reached: +reached.toFixed(3), strips: plan.backgrounds.length + 1, clips: planClipCount(plan)}, e);
    throw new Error(`mixing the audio failed: ${(e as Error).message}`);
  }
  await fsp.writeFile(statsFile(p.abs), JSON.stringify({stats}) + '\n').catch((e) => log('warn', 'audio.mix', 'could not keep what was measured on the mix; the mix is used without it', {trace, projectId, key: p.key}, e));
  log('info', 'audio.mix', 'project mix encoded', {trace, projectId, key: p.key, seconds: +stats.seconds.toFixed(2), strips: plan.backgrounds.length + 1, clips: planClipCount(plan), devices: planDeviceCount(plan), ducking: !!plan.duck, ms: Math.round(performance.now() - t0), stats});
  if (stats.limitedDb > 0.1) log('warn', 'audio.mix', 'the output limiter held the mix down', {trace, projectId, key: p.key, limitedDb: +stats.limitedDb.toFixed(2), limitedFrames: stats.limitedFrames});
  // Mixes of earlier settings are useless once this one exists, unless a render still reads one.
  const root = path.join(projectDir(projectId), MIX_DIR);
  for (const name of await fsp.readdir(root).catch(() => [] as string[])) {
    if (!name.startsWith(MIX_PREFIX) || name === `${MIX_PREFIX}${p.key}` || mixPins.has(path.join(root, name, 'mix.flac'))) continue;
    await fsp.rm(path.join(root, name), {recursive: true, force: true}).catch((e) => log('warn', 'audio.mix', 'could not remove an old project mix', {projectId, name}, e));
  }
  return stats;
};

/** How often a mix is started over because its sources changed under it. */
const STALE_RETRIES = 3;

/** Runs `fn` with the project mix as the project is now (made first if needed); the file is not
 * pruned until `fn` settles. */
export const withProjectMix = async <T>(projectId: string, trace: string, fn: (mix: ProjectMix) => Promise<T>): Promise<T> => {
  const t0 = performance.now();
  for (let attempt = 1; ; attempt++) {
    const p = await planProjectMix(projectId, await loadProject(projectId));
    if (p.missing.length) log('warn', 'audio.mix', 'clips whose samples are gone from the project are left out of the mix', {trace, projectId, missing: p.missing});
    // Pinned before it exists, so a concurrent mix of other settings cannot prune it.
    mixPins.set(p.abs, (mixPins.get(p.abs) ?? 0) + 1);
    try {
      let stats: MixStats | null;
      if (fs.existsSync(p.abs)) {
        log('debug', 'audio.mix', 'project mix cache hit', {trace, projectId, key: p.key});
        stats = await readStats(p.abs);
      } else {
        let job = mixJobs.get(p.abs);
        if (!job) {
          log('info', 'audio.mix', 'making the project mix', {trace, projectId, key: p.key, seconds: +p.seconds.toFixed(2), strips: p.plan.backgrounds.length + 1, clips: planClipCount(p.plan), devices: planDeviceCount(p.plan)});
          job = encodeMix(projectId, p, trace);
          mixJobs.set(p.abs, job);
          void job.finally(() => mixJobs.delete(p.abs)).catch(() => undefined);
        }
        try {
          stats = await job;
        } catch (e) {
          if (e instanceof StaleSources && attempt < STALE_RETRIES) continue;
          if (e instanceof StaleSources) throw new Error('mixing the audio failed: the audio kept changing while it was being mixed');
          throw e;
        }
        log('info', 'audio.mix', 'project mix ready', {trace, projectId, key: p.key, ms: Math.round(performance.now() - t0)});
      }
      return await fn({rel: p.rel, abs: p.abs, key: p.key, seconds: p.seconds, missing: p.missing, stats});
    } finally {
      const n = (mixPins.get(p.abs) ?? 1) - 1;
      if (n > 0) mixPins.set(p.abs, n);
      else mixPins.delete(p.abs);
    }
  }
};

/** The project mix as the viewer and the Assets tab play it: its URL and what is known about it. */
export const projectMixInfo = async (projectId: string): Promise<{url: string; key: string; missing: string[]; stats: MixStats | null}> =>
  withProjectMix(projectId, `mix-${projectId}`, async (m) => ({url: fileUrl(projectId, m.rel), key: m.key, missing: m.missing, stats: m.stats}));

/** Replaces the audio of `video` (in place) with the project mix. The video is stream-copied unless
 * the picture's fade is set; then it is re-encoded with the fade from/to black. Returns the clips
 * that were left out because their samples are gone, and what was measured on the mix. */
export const remuxWithMix = async (projectId: string, video: string, trace: string): Promise<{missing: string[]; stats: MixStats | null}> =>
  withProjectMix(projectId, trace, async (pm) => {
    const t0 = performance.now();
    const mix = mixOf(await loadProject(projectId));
    const end = pm.seconds;
    const dur = end.toFixed(3);
    const vf: string[] = [];
    if (mix.v1.fadeIn > 0) vf.push(`fade=t=in:st=0:d=${Math.min(mix.v1.fadeIn, end).toFixed(3)}:color=black`);
    if (mix.v1.fadeOut > 0) {
      const st = Math.max(0, end - mix.v1.fadeOut);
      vf.push(`fade=t=out:st=${st.toFixed(3)}:d=${(end - st).toFixed(3)}:color=black`);
    }
    const videoArgs = vf.length ? ['-filter_complex', `[0:v]${vf.join(',')}[vout]`, '-map', '[vout]', '-c:v', 'libx264', '-preset', 'medium', '-crf', '16', '-pix_fmt', 'yuv420p'] : ['-map', '0:v', '-c:v', 'copy'];
    const tmp = `${video}.${process.pid}.mix.mp4`;
    try {
      await run('ffmpeg', [...FF, '-i', video, '-i', pm.abs, ...videoArgs, '-map', '1:a', '-c:a', 'aac', '-b:a', '192k', '-t', dur, '-movflags', '+faststart', tmp], {context: 'audio.mix', timeoutMs: 60 * 60_000});
      await fsp.rename(tmp, video);
    } catch (e) {
      await fsp.rm(tmp, {force: true}).catch(() => undefined);
      log('error', 'audio.mix', 'could not mux the project mix into the export', {trace, projectId, mix: pm.key, videoFade: vf.length > 0}, e);
      throw new Error(`muxing the audio failed: ${(e as Error).message}`);
    }
    log('info', 'audio.mix', 'export audio muxed', {trace, projectId, mix: pm.key, v1: mix.v1, reencoded: vf.length > 0, ms: Math.round(performance.now() - t0)});
    return {missing: pm.missing, stats: pm.stats};
  });

/** The name of a left-out clip's sample, without the channel it was on. */
const sampleOf = (label: string) => label.replace(/ \(A\d+\)$/, '');

/**
 * What an export tells the creator about its sound: clips that were left out because their
 * samples are gone, and a mix the output limiter had to hold down by more than a tenth of a
 * decibel. Empty when there is nothing to tell.
 */
export const mixWarnings = (mix: {missing: string[]; stats: MixStats | null}): string[] => {
  const out: string[] = [];
  const n = mix.missing.length;
  if (n) {
    const names = [...new Set(mix.missing.map(sampleOf))];
    const shown = names.length > 5 ? `${names.slice(0, 5).join(', ')} and ${names.length - 5} more` : names.join(', ');
    out.push(n === 1 ? `1 clip was left out of the mix: its sample is missing from the project (${shown}).` : `${n} clips were left out of the mix: their samples are missing from the project (${shown}).`);
  }
  if (mix.stats && mix.stats.limitedDb > 0.1) out.push(`The mix was limited by up to ${mix.stats.limitedDb.toFixed(1)} dB to stay under −1 dBFS.`);
  return out;
};
