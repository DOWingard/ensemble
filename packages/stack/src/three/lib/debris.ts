// Deterministic rigid-body debris. Instead of stepping a physics engine (which would make frame N
// depend on frames 0..N-1), each chunk's whole trajectory is solved in closed form when the scene
// is built: at rest → optionally carried by a rigid group (e.g. a toppling tower top) → ballistic
// flight with spin → landed. Any frame can then be evaluated independently.
import * as THREE from 'three';
import {type V3} from './timeline';

export const GRAVITY = 14; // m/s², a little above 9.81 so large-scale debris reads as weighty, not floaty

export type RigidGroup = {
  /** Transform of the group at time t (identity before it starts moving). */
  at: (t: number) => {pos: THREE.Vector3; quat: THREE.Quaternion; pivot: THREE.Vector3};
  /** Time at which the group breaks apart into free chunks. */
  breakAt: number;
};

export type ChunkSpec = {
  rest: V3;
  size: V3;
  /** Release into ballistic flight at this time with velocity v and spin w (axis * rad/s). */
  release?: {t: number; v: V3; w: V3};
  group?: RigidGroup;
  /** Extra ballistic velocity added when a group breaks. */
  kick?: V3;
};

export type SolvedChunk = {
  spec: ChunkSpec;
  /** Time the chunk leaves rest (or its group starts moving); Infinity if it never moves. */
  moveAt: number;
  ballistic?: {t0: number; p0: THREE.Vector3; v0: THREE.Vector3; q0: THREE.Quaternion; w: THREE.Vector3; tLand: number; pLand: THREE.Vector3; qLand: THREE.Quaternion};
};

const rotAfter = (q0: THREE.Quaternion, w: THREE.Vector3, tau: number) => {
  const rate = w.length();
  if (rate < 1e-6) return q0.clone();
  return new THREE.Quaternion().setFromAxisAngle(w.clone().divideScalar(rate), rate * tau).multiply(q0);
};

const groupPoint = (g: RigidGroup, rest: THREE.Vector3, t: number) => {
  const {pos, quat, pivot} = g.at(t);
  return rest.clone().sub(pivot).applyQuaternion(quat).add(pivot).add(pos);
};

/** Solve every chunk's trajectory. `surfaceAt(x, z)` gives the landing height (ground or roof). */
export const solveChunks = (specs: ChunkSpec[], surfaceAt: (x: number, z: number) => number): SolvedChunk[] =>
  specs.map((spec) => {
    const rest = new THREE.Vector3(...spec.rest);
    let t0: number;
    let p0: THREE.Vector3;
    let v0: THREE.Vector3;
    let q0: THREE.Quaternion;
    let w: THREE.Vector3;
    if (spec.group) {
      const g = spec.group;
      const h = 1 / 240;
      t0 = g.breakAt;
      p0 = groupPoint(g, rest, t0);
      v0 = p0.clone().sub(groupPoint(g, rest, t0 - h)).divideScalar(h).add(new THREE.Vector3(...(spec.kick ?? [0, 0, 0])));
      q0 = g.at(t0).quat.clone();
      w = new THREE.Vector3(...(spec.release?.w ?? [0, 0, 0]));
    } else if (spec.release) {
      t0 = spec.release.t;
      p0 = rest.clone();
      v0 = new THREE.Vector3(...spec.release.v);
      q0 = new THREE.Quaternion();
      w = new THREE.Vector3(...spec.release.w);
    } else {
      return {spec, moveAt: Infinity};
    }
    // Landing: solve y(τ) = surface + half-height, re-evaluating the surface under the first landing guess.
    const half = Math.min(...spec.size) / 2;
    const land = (surface: number) => {
      const dy = p0.y - (surface + half);
      const disc = v0.y * v0.y + 2 * GRAVITY * Math.max(dy, 0);
      return (v0.y + Math.sqrt(disc)) / GRAVITY;
    };
    let tau = land(0);
    const xzAt = (tt: number) => [p0.x + v0.x * tt, p0.z + v0.z * tt] as const;
    const roof = surfaceAt(...xzAt(tau));
    if (roof > 0 && roof < p0.y) tau = land(roof);
    const surface = roof > 0 && roof < p0.y ? roof : 0;
    const [lx, lz] = xzAt(tau);
    const pLand = new THREE.Vector3(lx, surface + half, lz);
    const qLand = rotAfter(q0, w, tau);
    return {spec, moveAt: spec.group ? -Infinity : t0, ballistic: {t0, p0, v0, q0, w, tLand: t0 + tau, pLand, qLand}};
  });

const IDENTITY = new THREE.Quaternion();

/** World position and orientation of a solved chunk at time t. */
export const chunkAt = (c: SolvedChunk, t: number): {pos: THREE.Vector3; quat: THREE.Quaternion} => {
  const rest = new THREE.Vector3(...c.spec.rest);
  const b = c.ballistic;
  if (!b || t < (c.spec.group ? b.t0 : c.moveAt)) {
    if (c.spec.group && b && t < b.t0) {
      return {pos: groupPoint(c.spec.group, rest, t), quat: c.spec.group.at(t).quat.clone()};
    }
    return {pos: rest, quat: IDENTITY};
  }
  if (t >= b.tLand) return {pos: b.pLand, quat: b.qLand};
  const tau = t - b.t0;
  const pos = b.p0.clone().addScaledVector(b.v0, tau);
  pos.y -= 0.5 * GRAVITY * tau * tau;
  return {pos, quat: rotAfter(b.q0, b.w, tau)};
};

/** Landing events (time, place, size) for spawning dust where debris hits the ground. */
export const landings = (chunks: SolvedChunk[]) =>
  chunks.filter((c) => c.ballistic).map((c) => ({t: c.ballistic!.tLand, p: [c.ballistic!.pLand.x, c.ballistic!.pLand.y, c.ballistic!.pLand.z] as V3, size: Math.max(...c.spec.size), speed: c.ballistic!.v0.length()}));

/** Split an axis-aligned building into a grid of chunks, marking which faces are exterior. */
export const gridChunks = (center: V3, size: V3, n: [number, number, number], base = 0) => {
  const out: {rest: V3; size: V3; idx: [number, number, number]; extP: V3; extN: V3}[] = [];
  const cs: V3 = [size[0] / n[0], size[1] / n[1], size[2] / n[2]];
  for (let ix = 0; ix < n[0]; ix++)
    for (let iy = 0; iy < n[1]; iy++)
      for (let iz = 0; iz < n[2]; iz++) {
        const rest: V3 = [center[0] - size[0] / 2 + (ix + 0.5) * cs[0], base + (iy + 0.5) * cs[1], center[2] - size[2] / 2 + (iz + 0.5) * cs[2]];
        out.push({
          rest,
          size: cs,
          idx: [ix, iy, iz],
          extP: [ix === n[0] - 1 ? 1 : 0, iy === n[1] - 1 ? 1 : 0, iz === n[2] - 1 ? 1 : 0],
          extN: [ix === 0 ? 1 : 0, 0, iz === 0 ? 1 : 0],
        });
      }
  return out;
};

