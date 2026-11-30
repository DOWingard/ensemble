// An exported video becomes the episode of its project in the Channelverse: the video, the
// Channelverse entries it uses, and the stage play it was made from when it was made from one.
// Wherever the export itself was written, the episode is a copy of its own.
//
// This runs after the export has finished and its result is out: an episode that cannot be stored
// never fails the export and never holds its result back. The creator is told either way.
import type {SceneId} from '../../shared/types';
import {readStageplay, readStageplayText} from '../build/stageplay';
import {broadcast} from '../hub';
import {log} from '../log';
import {probeVideo} from '../media';
import {loadProject, loadVoiceTimeline, projectDir, readTimings, resolveClips} from '../projects/store';
import {episodeLinks} from '../verse/episode-links';
import {broadcastEpisodes, storeEpisode} from '../verse/episodes';

export type EpisodeOutcome = {ok: true; replaced: boolean} | {ok: false; error: string};

/** How the outcome reaches the creator, replaceable in tests: no test opens a socket. */
export const episodeNotice = {
  toProject: (projectId: string, level: 'info' | 'warn', text: string): void => broadcast(projectId, {type: 'toast', level, text}),
  changed: (): Promise<void> => broadcastEpisodes(),
};

/**
 * Stores the video at `exported` as the episode of the project, replacing the episode of an
 * earlier export. Never throws: a failure is logged, told to the project's open pages and
 * returned, and the export it follows stays the success it was.
 */
export const registerEpisode = async (projectId: string, exported: string, trace: string): Promise<EpisodeOutcome> => {
  const t0 = performance.now();
  try {
    const dir = projectDir(projectId);
    await loadVoiceTimeline();
    const [project, timings] = await Promise.all([loadProject(projectId), readTimings(projectId)]);
    const {clips, totalFrames} = resolveClips(project, timings);
    const placed: SceneId[] = [...new Set(clips.map((c) => c.sceneId).filter((x): x is SceneId => Boolean(x)))];

    // What the file is, read from the file; the project's own figures stand in when it cannot be probed.
    let video = {duration: project.fps > 0 ? totalFrames / project.fps : 0, width: project.width, height: project.height, fps: project.fps};
    try {
      video = await probeVideo(exported);
    } catch (e) {
      log('warn', 'export.episode', 'the exported video could not be probed; the episode records the format of the project', {trace, projectId, exported, ...video}, e);
    }

    const links = episodeLinks(dir, placed);
    const play = readStageplay(dir);
    const script = play ? readStageplayText(dir) : null;
    const stored = await storeEpisode({projectId, title: project.name, source: exported, video, links, play: play ? {title: play.title ?? null, script} : null});
    log('info', 'export.episode', 'the export is an episode of the Channelverse', {
      trace,
      projectId,
      replaced: stored.replaced,
      reflink: stored.reflink,
      bytes: stored.record.video.bytes,
      seconds: stored.record.video.duration,
      links: links.map((l) => l.id),
      play: !!play,
      script: script !== null,
      ms: Math.round(performance.now() - t0),
    });
    episodeNotice.toProject(projectId, 'info', stored.replaced ? "The video replaced this project's episode in the Channelverse." : 'The video is now an episode in the Channelverse.');
    await episodeNotice.changed();
    return {ok: true, replaced: stored.replaced};
  } catch (e) {
    const error = String((e as Error)?.message ?? e).slice(0, 1000);
    log('error', 'export.episode', 'the export succeeded but could not be stored as an episode of the Channelverse', {trace, projectId, exported, ms: Math.round(performance.now() - t0)}, e);
    try {
      episodeNotice.toProject(projectId, 'warn', `The MP4 was exported, but it could not be added to the Channelverse's episodes: ${error}. Export again to retry.`);
    } catch (e2) {
      log('warn', 'export.episode', 'the open pages could not be told that the episode was not stored', {trace, projectId}, e2);
    }
    return {ok: false, error};
  }
};
