// Choreography of the sky-fight demo in world time T (seconds). Shots sample this world with their
// own time remaps, so slow motion and overlapping cuts never desynchronise the action.
//
//  T 0.0–2.0  Ember (orange) and Tide (cyan) streak in and collide above the city
//  T 2.6–3.1  Ember lunges; the punch lands at 3.1
//  T 3.45–3.6 Tide is driven clean through Tower A
//  T 4.9–5.6  Tide recovers behind the tower and charges
//  T 5.6–6.25 Tide's beam misses Ember and slices the top off Tower B, which topples
//  T 6.9–8.0  both wind up and rush; fists meet at 8.0 in a city-wide shockwave
import {type PathKey, type V3, add, len, mul, norm, pathAt, scalarAt, smoothstep, sub, velocityAt} from '../../three/lib/timeline';

export const TOWER_A = {x: 0, z: 0, w: 13, d: 13, h: 80};
export const TOWER_B = {x: 20, z: 60, w: 13, d: 13, h: 80};

export const T_COLLIDE = 2.0;
export const T_PUNCH = 3.1;
export const T_ENTRY = 3.45;
export const T_EXIT = 3.6;
export const T_BEAM_ON = 5.6;
export const T_BEAM_OFF = 6.25;
export const T_TOPPLE = 6.25;
export const T_BREAK = 7.15;
export const T_CLASH = 8.0;

export const COLLIDE_AT: V3 = [0, 60, 40];
const O_WIND: V3 = [8, 62, 6];
const C_WIND: V3 = [24, 50, -44];
export const CLASH_AT: V3 = [16.5, 55, -18];
const AXIS = norm(sub(O_WIND, C_WIND));
const FIST_GAP = 0.86;

const O_KEYS: PathKey[] = [
  {t: -1.0, p: [-165, 90, 105]},
  {t: 0.0, p: [-110, 80, 80]},
  {t: 1.0, p: [-55, 68, 58]},
  {t: 1.6, p: [-20, 62.5, 46]},
  {t: T_COLLIDE, p: [-0.9, 60, 40], corner: true},
  {t: 2.3, p: [-6, 61.5, 42.5]},
  {t: 2.6, p: [-5.5, 60.5, 42]},
  {t: 2.95, p: [-2.2, 58.2, 37.2]},
  {t: T_PUNCH, p: [-0.3, 56.6, 34.2], corner: true},
  {t: 3.5, p: [0.4, 55.8, 30.5]},
  {t: 4.2, p: [8, 59, 22]},
  {t: 4.8, p: [16, 58, 10]},
  {t: 5.3, p: [21, 54, 1]},
  {t: T_BEAM_ON, p: [22, 53, -2], corner: true},
  {t: 5.72, p: [19.5, 55.8, -2.6]},
  {t: 6.1, p: [17, 57.5, -3.2]},
  {t: 6.6, p: [12, 60, 2]},
  {t: 7.3, p: O_WIND, corner: true},
  {t: T_CLASH, p: add(CLASH_AT, mul(AXIS, FIST_GAP)), corner: true},
  {t: 8.6, p: add(CLASH_AT, mul(AXIS, 14))},
  {t: 9.6, p: add(CLASH_AT, mul(AXIS, 22))},
];

const C_KEYS: PathKey[] = [
  {t: -1.0, p: [165, 95, 15]},
  {t: 0.0, p: [110, 82, 24]},
  {t: 1.0, p: [55, 70, 34]},
  {t: 1.6, p: [20, 63.5, 38.5]},
  {t: T_COLLIDE, p: [0.9, 60, 40], corner: true},
  {t: 2.3, p: [6, 59.5, 38.5]},
  {t: 2.6, p: [5.5, 58.5, 37.5]},
  {t: 2.95, p: [2.4, 57.4, 35.2]},
  {t: T_PUNCH, p: [0.5, 56.3, 32.9], corner: true},
  {t: T_ENTRY, p: [0.4, 52, 6.5]},
  {t: T_EXIT, p: [0.3, 50, -6.5]},
  {t: 3.9, p: [4, 48.5, -18]},
  {t: 4.4, p: [14, 49, -28]},
  {t: 4.85, p: [19, 50, -31.5]},
  {t: T_BEAM_ON, p: [20, 50, -32]},
  {t: 6.3, p: [20, 50.3, -32]},
  {t: 6.9, p: [21, 50.6, -35], corner: true},
  {t: 7.3, p: C_WIND, corner: true},
  {t: T_CLASH, p: add(CLASH_AT, mul(AXIS, -FIST_GAP)), corner: true},
  {t: 8.6, p: add(CLASH_AT, mul(AXIS, -14))},
  {t: 9.6, p: add(CLASH_AT, mul(AXIS, -22))},
];

export type HeroId = 'ember' | 'tide';

/** Hover bob for slow, upright moments; fades out with speed so flight paths stay exact. */
const bob = (t: number, speed: number, phase: number): V3 => {
  const k = 1 - smoothstep(2, 10, speed);
  return [0, k * 0.18 * Math.sin(t * 2.3 + phase), k * 0.06 * Math.sin(t * 1.7 + phase)];
};

export const heroPos = (id: HeroId, t: number): V3 => {
  const keys = id === 'ember' ? O_KEYS : C_KEYS;
  const p = pathAt(keys, t);
  return add(p, bob(t, len(velocityAt(keys, t)), id === 'ember' ? 0 : 1.9));
};
export const heroVel = (id: HeroId, t: number): V3 => velocityAt(id === 'ember' ? O_KEYS : C_KEYS, t);

export const POSES = ['fly', 'lunge', 'hover', 'cock', 'punch', 'hurt', 'charge', 'dodge', 'windup'] as const;
export type PoseName = (typeof POSES)[number];

/** Pose timeline per hero: [time, pose]; blended smoothly between consecutive keys. */
export const POSE_KEYS: Record<HeroId, [number, PoseName][]> = {
  ember: [[-1, 'fly'], [1.55, 'fly'], [1.85, 'lunge'], [2.2, 'hover'], [2.62, 'cock'], [2.95, 'lunge'], [3.4, 'lunge'], [3.9, 'fly'], [5.1, 'hover'], [5.55, 'hover'], [5.7, 'dodge'], [6.2, 'hover'], [6.9, 'windup'], [7.3, 'windup'], [7.5, 'lunge'], [9.6, 'lunge']],
  tide: [[-1, 'fly'], [1.55, 'fly'], [1.85, 'lunge'], [2.2, 'hover'], [2.85, 'hover'], [3.05, 'hurt'], [4.3, 'hurt'], [4.8, 'hover'], [5.0, 'charge'], [6.3, 'charge'], [6.7, 'hover'], [6.95, 'windup'], [7.3, 'windup'], [7.5, 'lunge'], [9.6, 'lunge']],
};

/** Knock-back tumble: Tide spins head-over-heels after the punch (radians about its own x axis). */
export const tumble = (id: HeroId, t: number) => (id === 'tide' ? scalarAt([[T_PUNCH, 0], [4.55, -Math.PI * 2]], t) : 0);
export const knocked = (id: HeroId, t: number) => (id === 'tide' ? scalarAt([[T_PUNCH - 0.02, 0], [T_PUNCH + 0.04, 1], [4.3, 1], [4.75, 0]], t) : 0);

/** Glow levels (multipliers on the hero's accent emission) for charge-ups and hits. */
export const glow = (id: HeroId, t: number) =>
  id === 'tide'
    ? scalarAt([[4.9, 1], [5.55, 3.2], [5.62, 4], [6.25, 3], [6.6, 1.2], [7.4, 1.6], [7.95, 3.5], [8.3, 1.5]], t)
    : scalarAt([[2.6, 1], [3.05, 2.6], [3.4, 1.2], [7.4, 1.6], [7.95, 3.5], [8.3, 1.5]], t);

export const opponent = (id: HeroId): HeroId => (id === 'ember' ? 'tide' : 'ember');
