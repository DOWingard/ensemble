// What the Player shows, derived from the project view and the selection. Pure functions so the
// render path and imperative calls (seek from the timeline, keys, chat chips) agree even before
// React has re-rendered with a new selection.
import type {ProjectView, ResolvedClip, SceneId, SceneRuntime, VoiceTimings} from '../../../shared/types';
import {timelineFor} from '../../../runtime/scene';

export type ViewerMode =
  | {kind: 'empty'; title: string; detail?: string}
  /** The project composition (placed scenes back to back). Range = playable window (scene focus). */
  | {kind: 'project'; key: 'project'; duration: number; range: {start: number; end: number} | null; clip: ResolvedClip | null}
  /** A library scene that is not in the scenes channel, previewed alone with its beat's audio. */
  | {kind: 'single'; key: string; sceneId: SceneId; beat: number; duration: number; offset: number};

/** Frame span of a narration beat on the project timeline (from the resolved clips, else timings). */
export const beatSpan = (view: ProjectView, timings: VoiceTimings, beat: number): {from: number; frames: number} | null => {
  const clip = view.clips.find((c) => c.beat === beat);
  if (clip && clip.frames > 0) return {from: clip.from, frames: clip.frames};
  try {
    const t = timelineFor(timings, view.project.fps).scenes[beat];
    if (!t) return null;
    return {from: Math.round(t.start * view.project.fps), frames: t.frames};
  } catch {
    return null;
  }
};

export const isPlaced = (view: ProjectView, sceneId: SceneId | null) => !!sceneId && view.clips.some((c) => c.sceneId === sceneId);

export const clipOf = (view: ProjectView, sceneId: SceneId | null) => (sceneId ? view.clips.find((c) => c.sceneId === sceneId) ?? null : null);

export const clipAt = (view: ProjectView, frame: number) => view.clips.find((c) => frame >= c.from && frame < c.from + c.frames) ?? null;

/** Player in/out window for a clip, or null when the Player cannot express it (too short / out of range). */
export const clipRange = (clip: ResolvedClip | null, duration: number) => {
  if (!clip) return null;
  const start = Math.max(0, clip.from);
  const end = Math.min(duration - 1, clip.from + clip.frames - 1);
  return end > start ? {start, end} : null;
};

export const computeMode = (
  view: ProjectView | null,
  timings: VoiceTimings | null,
  selectedSceneId: SceneId | null,
  focus: 'scene' | 'full',
): ViewerMode => {
  if (!view) return {kind: 'empty', title: 'No project open'};
  const build = view.project.build;
  if (!timings) {
    if (build.state === 'running') return {kind: 'empty', title: 'Building…', detail: build.detail ?? 'Scenes appear here once the narration is aligned.'};
    if (build.state === 'failed') return {kind: 'empty', title: 'Build failed', detail: build.error ?? 'Retry the build to generate scenes.'};
    return {kind: 'empty', title: 'Waiting for voice timings', detail: 'The narration has not been aligned yet.'};
  }
  const selected = selectedSceneId ? view.project.scenes.find((s) => s.id === selectedSceneId) ?? null : null;
  if (selected && !isPlaced(view, selected.id)) {
    const span = beatSpan(view, timings, selected.beat);
    if (!span || span.frames < 1) return {kind: 'empty', title: `Scene ${selected.id} has no beat`, detail: `Beat ${selected.beat + 1} is not in the voice timings.`};
    return {kind: 'single', key: `single:${selected.id}:${span.from}:${span.frames}`, sceneId: selected.id, beat: selected.beat, duration: Math.max(1, span.frames), offset: span.from};
  }
  if (view.totalFrames < 1 || !view.clips.length) {
    if (!view.project.scenes.length) return {kind: 'empty', title: 'No scenes yet', detail: build.state === 'running' ? build.detail : 'Ask the agent to write a scene.'};
    return {kind: 'empty', title: 'The scenes channel is empty', detail: 'Pick a scene in the sidebar to preview it.'};
  }
  const duration = Math.max(1, view.totalFrames);
  const clip = clipOf(view, selected?.id ?? null);
  const range = focus === 'scene' ? clipRange(clip, duration) : null;
  return {kind: 'project', key: 'project', duration, range, clip};
};

/** Global (project timeline) frame → Player frame for a mode, clamped to what it can show. */
export const toPlayerFrame = (mode: ViewerMode, global: number) => {
  if (mode.kind === 'single') return Math.min(mode.duration - 1, Math.max(0, Math.round(global - mode.offset)));
  if (mode.kind === 'project') {
    const lo = mode.range?.start ?? 0;
    const hi = mode.range?.end ?? mode.duration - 1;
    return Math.min(hi, Math.max(lo, Math.round(global)));
  }
  return 0;
};

/** Player frame → global frame. */
export const toGlobalFrame = (mode: ViewerMode, playerFrame: number) => (mode.kind === 'single' ? mode.offset + playerFrame : playerFrame);

/** Scene and scene-local frame at a Player frame, or null when no scene is there. */
export const sceneAt = (view: ProjectView, mode: ViewerMode, playerFrame: number): {sceneId: SceneId; frame: number; globalFrame: number; clipFrom: number; frames: number} | null => {
  if (mode.kind === 'single') return {sceneId: mode.sceneId, frame: playerFrame, globalFrame: mode.offset + playerFrame, clipFrom: mode.offset, frames: mode.duration};
  if (mode.kind === 'project') {
    const clip = clipAt(view, playerFrame);
    if (!clip?.sceneId) return null;
    return {sceneId: clip.sceneId, frame: playerFrame - clip.from, globalFrame: playerFrame, clipFrom: clip.from, frames: clip.frames};
  }
  return null;
};

/**
 * Why a scene plays from its live code rather than its rendered clip, or null when the render can
 * play: it must exist, match the current source and not be about to change (agent editing,
 * re-render queued or running, last check failed). `hotEdited`: the browser already runs a newer
 * version than the server has evaluated.
 */
export const liveReason = (rt: SceneRuntime | undefined, hotEdited: boolean): string | null => {
  if (hotEdited) return 'edited';
  if (!rt?.render) return 'no render';
  if (!rt.render.fresh) return 'stale render';
  if (rt.status !== 'idle') return rt.status;
  return null;
};

/** First and last Player frame playback runs between (the scene range, or the whole composition). */
export const playBounds = (mode: ViewerMode): {lo: number; hi: number} => {
  if (mode.kind === 'project') return {lo: mode.range?.start ?? 0, hi: mode.range?.end ?? mode.duration - 1};
  if (mode.kind === 'single') return {lo: 0, hi: mode.duration - 1};
  return {lo: 0, hi: 0};
};
