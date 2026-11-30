// Frame to stage time. Story scenes are animated "on holds": a drawing stays for one exposure (rate
// drawings per second) while the camera moves on every frame. Everything here is scene-relative:
// the only thing a scene takes from its place on the project timeline is the exposure phase, so a
// scene whose beat did not change keeps its pixels when earlier beats move, and two scenes that
// meet at a cut still change drawings on the same project frames.

import {rng} from './engine/rand';
import type {Tick} from './engine/types';

export interface ClockSpec {
  /** Frames per second of the composition. */
  fps: number;
  /** Frames the scene draws; frame numbers are clamped to [0, frames - 1]. */
  frames: number;
  /** Exposure phase, frames in [0, fps / rate): see `exposurePhase`. */
  phase: number;
  /** Exposures per second (the look's exposure rate). */
  rate: number;
}

/**
 * Exposure phase of a scene that starts on project frame `gridFrom`: `gridFrom mod (fps / rate)`,
 * in frames. Computed as `((gridFrom · rate) mod fps) / rate` so integer inputs give an exact result
 * even when a hold is not a whole number of frames (30 fps at rate 12 holds 2.5 frames).
 */
export function exposurePhase(gridFrom: number, fps: number, rate: number): number {
  const m = (gridFrom * rate) % fps;
  return (m < 0 ? m + fps : m) / rate;
}

/**
 * The tick of a scene-local frame. `hold` is the exposure index, `now` the exact time and `t` the
 * held time: the time of the first frame of the exposure, never before the scene start. Because
 * `t` is a whole frame found from `hold` alone, every frame of one exposure gets the identical `t`,
 * which is what lets a drawing be reused bit for bit across the frames it holds for. The 1e-6
 * absorbs float error at exact exposure boundaries.
 */
export function tickAt(frame: number, c: ClockSpec): Tick {
  const n = Math.max(1, Math.round(c.frames));
  const f = Number.isFinite(frame) ? Math.max(0, Math.min(n - 1, Math.round(frame))) : 0;
  const holdOf = (g: number) => Math.floor(((c.phase + g) * c.rate) / c.fps + 1e-6);
  const hold = holdOf(f);
  // At most fps / rate steps back (5 at 60 fps and rate 12).
  let first = f;
  while (first > 0 && holdOf(first - 1) === hold) first--;
  return {t: first / c.fps, now: f / c.fps, frame: f, hold, fps: c.fps};
}

/** How long a blink keeps the eyes fully closed, then half closed, seconds. */
const BLINK_SHUT = 0.13;
const BLINK_HALF = 0.2;

/**
 * Blink times of one actor in one scene, seconds of scene-local time, up to `until`. Seeded by the
 * actor's name and the scene id, so a scene blinks the same way however its start moves.
 */
export function blinkTimes(name: string, sceneId: string, until: number): number[] {
  const r = rng(`blink:${sceneId}:${name}`);
  const out: number[] = [];
  for (let b = 0.6 + 2.5 * r(); b <= until; b += 1.4 + 4.2 * r()) out.push(b);
  return out;
}

/** Automatic eyelid at time `t`: 1 shut, 0.5 half shut, 0 open. `times` must be sorted. */
export function blinkAt(times: number[], t: number): number {
  let lo = 0;
  let hi = times.length - 1;
  let k = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) {
      k = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (k < 0) return 0;
  const d = t - times[k];
  return d < BLINK_SHUT ? 1 : d < BLINK_HALF ? 0.5 : 0;
}
