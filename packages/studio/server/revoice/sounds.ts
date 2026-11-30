// Sounds placed on a beat follow it when a new voiceover moves the beats: a clip anchored to a
// beat whose words stayed keeps its distance from the beat's start, one on a beat that was read
// again at another pace moves with the words around it, and one on a beat whose words changed
// keeps its distance but never past the beat's new end (it may no longer sit on the right word;
// the completion note asks the creator to check those). Clips without an anchor were placed on
// the timeline itself and stay where they are. Every move goes through the mix writer.
import type {BeatVerdict} from '../../shared/revoice';
import type {AudioMix} from '../../shared/audioMix';
import {snapTime} from '../../shared/audioMix';
import {MIX_OPS_MAX, type MixOp} from '../../shared/mixOps';
import type {SceneId, VoiceTimings} from '../../shared/types';
import {applyMixOps, readMix} from '../audio/ops';
import {log} from '../log';
import {beatSlots} from '../build/timing';
import {sceneIdForBeat} from '../build/scenes';
import {localMap} from './retime';

const CONTEXT = 'revoice.sounds';

/** `ops`: one clip.set per clip that moves. `inChanged`: per scene whose words changed, how many
 * anchored clips it has. `missing`: clips anchored to a beat the new timings do not have. */
export type SoundPlan = {ops: MixOp[]; inChanged: Record<SceneId, number>; missing: number};

/**
 * Where every anchored clip goes when the beats move from `old` to `next` (both on their frame
 * grid at `fps`). Pure: reads nothing, writes nothing.
 */
export const planSounds = (mix: AudioMix, old: VoiceTimings, next: VoiceTimings, fps: number, verdicts: readonly BeatVerdict[]): SoundPlan => {
  const before = beatSlots(old, fps);
  const after = beatSlots(next, fps);
  const maps = new Map<number, (f: number) => number>();
  const mapOf = (beat: number) => {
    let m = maps.get(beat);
    if (!m) {
      m = localMap(old, next, fps, beat, verdicts[beat] ?? 'retimed');
      maps.set(beat, m);
    }
    return m;
  };
  const ops: MixOp[] = [];
  const inChanged: Record<SceneId, number> = {};
  let missing = 0;
  for (const channel of mix.channels) {
    for (const clip of channel.clips) {
      if (!clip.anchor) continue;
      const {beat, offset} = clip.anchor;
      if (!before[beat] || !after[beat]) {
        missing++;
        log('warn', CONTEXT, 'a clip is anchored to a beat the timings do not have; it stays where it is', {clip: clip.id, beat, beats: after.length});
        continue;
      }
      if (verdicts[beat] === 'changed') inChanged[sceneIdForBeat(beat)] = (inChanged[sceneIdForBeat(beat)] ?? 0) + 1;
      // A clip that starts before its beat (placed by hand there) keeps that lead.
      const frames = offset >= 0 ? mapOf(beat)(offset * fps) : offset * fps;
      const start = snapTime(Math.max(0, (after[beat].from + frames) / fps));
      log('debug', CONTEXT, 'clip placed for the new timing', {clip: clip.id, beat, verdict: verdicts[beat], from: clip.start, to: start});
      if (start === clip.start) continue;
      ops.push({op: 'clip.set', clip: clip.id, patch: {start, anchor: {beat}}});
    }
  }
  return {ops, inChanged, missing};
};

export type SoundMove = {moved: number; inChanged: Record<SceneId, number>; failed: boolean};

/** Moves the anchored clips of the project for the new timings; never throws (a mix that cannot
 * be written leaves the clips where they were, logged, and `failed` says so). */
export const moveSounds = async (projectId: string, input: {old: VoiceTimings; next: VoiceTimings; fps: number; verdicts: readonly BeatVerdict[]; trace: string}): Promise<SoundMove> => {
  let plan: SoundPlan;
  try {
    plan = planSounds(await readMix(projectId), input.old, input.next, input.fps, input.verdicts);
  } catch (e) {
    log('error', CONTEXT, 'the placed sounds could not be planned for the new timing; they stay where they were', {projectId, trace: input.trace}, e);
    return {moved: 0, inChanged: {}, failed: true};
  }
  if (!plan.ops.length) {
    log('info', CONTEXT, 'no placed sound needs to move', {projectId, trace: input.trace, inChanged: plan.inChanged});
    return {moved: 0, inChanged: plan.inChanged, failed: false};
  }
  let moved = 0;
  try {
    for (let i = 0; i < plan.ops.length; i += MIX_OPS_MAX) {
      const ops = plan.ops.slice(i, i + MIX_OPS_MAX);
      await applyMixOps(projectId, ops, {by: 'system', trace: input.trace});
      moved += ops.length;
    }
  } catch (e) {
    log('error', CONTEXT, 'the placed sounds could not all be moved to the new timing; the rest stay where they were', {projectId, trace: input.trace, moved, total: plan.ops.length}, e);
    return {moved, inChanged: plan.inChanged, failed: true};
  }
  log('info', CONTEXT, 'placed sounds moved to the new timing', {projectId, trace: input.trace, moved, missing: plan.missing, inChanged: plan.inChanged});
  return {moved, inChanged: plan.inChanged, failed: false};
};
