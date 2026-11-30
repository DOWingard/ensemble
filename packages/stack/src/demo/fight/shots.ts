// Shot list. Each shot owns a span of screen time, maps it to world time (speed ramps, overlap
// cuts) and frames a camera. Screen time s and world time T are both in seconds.
import {type V3, add, cross, easeInOut, easeOutCubic, lerp, lerp3, mul, norm, smoothstep, sub} from '../../three/lib/timeline';
import {CLASH_AT, T_CLASH, T_ENTRY, T_EXIT, T_PUNCH, TOWER_B, heroPos} from './choreo';

export type Framing = {T: number; pos: V3; target: V3; fov: number; shot: number};
type Shot = {from: number; to: number; frame: (s: number) => Omit<Framing, 'shot'>};

const u = (s: number, a: number, b: number) => Math.min(1, Math.max(0, (s - a) / (b - a)));
const mid = (a: V3, b: V3, k = 0.5) => lerp3(a, b, k);
const O = (T: number) => heroPos('ember', T);
const C = (T: number) => heroPos('tide', T);

const AXIS = norm(sub(heroPos('ember', 7.3), heroPos('tide', 7.3)));
const SIDE = norm(cross(AXIS, [0, 1, 0]));
const rotY = (v: V3, a: number): V3 => [v[0] * Math.cos(a) + v[2] * Math.sin(a), v[1], -v[0] * Math.sin(a) + v[2] * Math.cos(a)];

const SHOT1_FROM: V3 = [-36, 22, 150];
const SHOT1_TO: V3 = [-26, 30, 126];
const SHOT6_FROM: V3 = [-34, 20, 168];
const SHOT6_TO: V3 = [-40, 17, 180];
/** Camera→subject segments the city generator keeps free of tall buildings. */
export const SIGHTLINES: [V3, V3][] = [
  [SHOT1_FROM, [0, 59, 40]],
  [SHOT1_TO, [0, 59, 40]],
  [SHOT6_FROM, [20, 50, 60]],
  [SHOT6_TO, [20, 50, 60]],
  [SHOT6_TO, [16, 55, -18]],
];

export const SHOTS: Shot[] = [
  {
    // 1. Establishing: low over the street, craning up as two streaks converge and collide.
    from: 0,
    to: 2.6,
    frame: (s) => {
      const k = easeInOut(u(s, 0, 2.6));
      return {T: s, pos: lerp3(SHOT1_FROM, SHOT1_TO, k), target: lerp3([2, 54, 36], [0, 59, 40], k), fov: lerp(36, 32, k)};
    },
  },
  {
    // 2. Side-on medium: Ember's lunge, the hit, and Tide hurled toward Tower A.
    from: 2.6,
    to: 3.55,
    frame: (s) => {
      const T = s;
      const follow = smoothstep(T_PUNCH, T_ENTRY - 0.05, T);
      const target = lerp3(mid(O(T), C(T)), C(T), follow);
      return {T, pos: [8.5, 58.4, 37.5 - 7 * (T - 2.6)], target, fov: lerp(34, 40, follow)};
    },
  },
  {
    // 3. Reverse angle behind the tower: Tide bursts out of the back face, slowed for the burst.
    from: 3.55,
    to: 4.95,
    frame: (s) => {
      const T = s < 4.05 ? lerp(3.5, 3.75, u(s, 3.55, 4.05)) : lerp(3.75, 4.85, u(s, 4.05, 4.95));
      const exit: V3 = [0.3, 50, -6.5];
      const target = lerp3(exit, C(T), smoothstep(T_EXIT - 0.02, T_EXIT + 0.25, T));
      return {T, pos: add([-17, 45, -44], [3 * u(s, 3.55, 4.95), 1 * u(s, 3.55, 4.95), 0]), target, fov: 40};
    },
  },
  {
    // 4. Over Tide's shoulder: the charge, the beam, the miss, and Tower B sliced in the distance.
    from: 4.95,
    to: 6.95,
    frame: (s) => {
      const T = s - 0.1;
      const k = smoothstep(5.85, 6.6, T);
      const target = lerp3(O(T), [TOWER_B.x, 62, TOWER_B.z], k);
      const push = u(s, 4.95, 6.95);
      return {T, pos: add(C(T), [2.1 - 0.4 * push, 0.45, -4.4 + 0.8 * push]), target, fov: lerp(40, 44, k)};
    },
  },
  {
    // 5. The final rush, orbiting and closing in while time slows to a stop at the clash.
    from: 6.95,
    to: 8.9,
    frame: (s) => {
      const T = s < 7.55 ? lerp(6.85, 7.45, u(s, 6.95, 7.55)) : 7.45 + (T_CLASH - 7.45) * easeOutCubic(u(s, 7.55, 8.9));
      const k = easeInOut(u(s, 6.95, 8.9));
      const r = lerp(34, 6.5, k);
      const dir = rotY(SIDE, lerp(-0.12, 0.35, k));
      return {T, pos: add(CLASH_AT, add(mul(dir, r), [0, lerp(4, 1.1, k), 0])), target: add(CLASH_AT, [0, lerp(1.5, 0.1, k), 0]), fov: lerp(46, 30, k)};
    },
  },
  {
    // 6. Wide aerial aftermath: the shock ring rolls across the city as Tower B's top comes down.
    from: 8.9,
    to: 10,
    frame: (s) => {
      const k = u(s, 8.9, 10);
      return {T: T_CLASH + (s - 8.9), pos: lerp3(SHOT6_FROM, SHOT6_TO, easeOutCubic(k)), target: lerp3([12, 47, 60], [7, 35, 63], k), fov: 46};
    },
  },
];

export const framingAt = (s: number): Framing => {
  const i = Math.max(0, SHOTS.findIndex((sh) => s >= sh.from && s < sh.to));
  const shot = s >= SHOTS[SHOTS.length - 1].to ? SHOTS.length - 1 : i;
  return {...SHOTS[shot].frame(s), shot};
};

/** Angular camera shake (radians) from impacts in world time. */
const SHAKES: [number, number][] = [
  [2.0, 0.008],
  [T_PUNCH, 0.02],
  [T_ENTRY, 0.022],
  [T_EXIT, 0.016],
  [T_CLASH, 0.03],
];
export const shakeAt = (T: number) => {
  let a = 0;
  for (const [t0, amp] of SHAKES) if (T >= t0) a += amp * Math.exp(-(T - t0) / 0.22);
  a += 0.003 * smoothstep(5.6, 5.65, T) * (1 - smoothstep(6.2, 6.35, T));
  return {
    amp: a,
    yaw: a * (0.6 * Math.sin(T * 53) + 0.4 * Math.sin(T * 91 + 1.3)),
    pitch: a * (0.6 * Math.sin(T * 61 + 0.7) + 0.4 * Math.sin(T * 107 + 2.1)),
  };
};
