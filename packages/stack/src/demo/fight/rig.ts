// Forward kinematics for the two fliers, computed in plain JS so effects (beam origin, fist flashes,
// cape anchors) can read joint positions for the same frame the meshes are drawn in.
// Body frame: +Y head, +Z chest/front, +X the figure's left.
import * as THREE from 'three';
import {type V3, cross, dot, len, lerp, norm, smoothstep, sub} from '../../three/lib/timeline';
import {type HeroId, type PoseName, POSE_KEYS, heroPos, heroVel, knocked, opponent, tumble} from './choreo';

type Arm = {x: number; z: number; el: number};
type Leg = {x: number; z: number; kn: number};
export type Pose = {head: number; r: Arm; l: Arm; rl: Leg; ll: Leg};

const P: Record<PoseName, Pose> = {
  fly: {head: -0.75, r: {x: -3.0, z: 0.08, el: 0}, l: {x: 0.25, z: 0.18, el: -0.15}, rl: {x: 0.05, z: 0.04, kn: 0.2}, ll: {x: -0.12, z: 0.05, kn: 0.5}},
  lunge: {head: -0.7, r: {x: -3.1, z: 0.05, el: 0}, l: {x: 0.55, z: 0.25, el: -0.7}, rl: {x: 0.1, z: 0.05, kn: 0.15}, ll: {x: -0.2, z: 0.06, kn: 0.7}},
  hover: {head: 0, r: {x: -0.55, z: 0.25, el: -1.7}, l: {x: -0.45, z: 0.25, el: -1.6}, rl: {x: -0.15, z: 0.08, kn: 0.3}, ll: {x: -0.4, z: 0.08, kn: 0.7}},
  cock: {head: 0.05, r: {x: 0.75, z: 0.4, el: -2.2}, l: {x: -0.95, z: 0.15, el: -1.3}, rl: {x: -0.2, z: 0.1, kn: 0.4}, ll: {x: -0.55, z: 0.08, kn: 0.9}},
  punch: {head: 0, r: {x: -1.55, z: 0.05, el: -0.05}, l: {x: 0.45, z: 0.2, el: -1.5}, rl: {x: -0.1, z: 0.06, kn: 0.3}, ll: {x: -0.3, z: 0.06, kn: 0.6}},
  hurt: {head: 0.55, r: {x: -2.4, z: 0.7, el: -0.35}, l: {x: -2.2, z: 0.8, el: -0.5}, rl: {x: -0.9, z: 0.15, kn: 1.3}, ll: {x: -0.5, z: 0.2, kn: 0.9}},
  charge: {head: 0.05, r: {x: -1.5, z: -0.16, el: -0.12}, l: {x: -1.5, z: -0.16, el: -0.12}, rl: {x: -0.2, z: 0.1, kn: 0.35}, ll: {x: -0.45, z: 0.1, kn: 0.8}},
  dodge: {head: 0.25, r: {x: -2.6, z: 0.9, el: -0.5}, l: {x: -0.3, z: 0.9, el: -1.0}, rl: {x: -0.35, z: 0.25, kn: 0.9}, ll: {x: -0.1, z: 0.3, kn: 0.4}},
  windup: {head: -0.1, r: {x: 0.95, z: 0.45, el: -2.0}, l: {x: -1.0, z: 0.2, el: -1.0}, rl: {x: -0.3, z: 0.1, kn: 0.6}, ll: {x: -0.6, z: 0.1, kn: 1.0}},
};

const mixArm = (a: Arm, b: Arm, k: number): Arm => ({x: lerp(a.x, b.x, k), z: lerp(a.z, b.z, k), el: lerp(a.el, b.el, k)});
const mixLeg = (a: Leg, b: Leg, k: number): Leg => ({x: lerp(a.x, b.x, k), z: lerp(a.z, b.z, k), kn: lerp(a.kn, b.kn, k)});

export const poseAt = (id: HeroId, t: number): Pose => {
  const keys = POSE_KEYS[id];
  let i = 0;
  while (i < keys.length - 1 && keys[i + 1][0] <= t) i++;
  const [t0, a] = keys[i];
  const [t1, b] = keys[Math.min(i + 1, keys.length - 1)];
  const k = t1 > t0 ? smoothstep(t0, t1, t) : 0;
  const A = P[a];
  const B = P[b];
  return {head: lerp(A.head, B.head, k), r: mixArm(A.r, B.r, k), l: mixArm(A.l, B.l, k), rl: mixLeg(A.rl, B.rl, k), ll: mixLeg(A.ll, B.ll, k)};
};

export type Part = 'torso' | 'pelvis' | 'head' | 'upper' | 'fore' | 'fist' | 'thigh' | 'shin' | 'boot' | 'emblem' | 'visor' | 'crest';
export type Rig = {
  parts: {part: Part; m: THREE.Matrix4}[];
  root: THREE.Matrix4;
  quat: THREE.Quaternion;
  pos: V3;
  vel: V3;
  speed: number;
  fistR: V3;
  fistL: V3;
  up: V3;
  front: V3;
};

const T = (x: number, y: number, z: number) => new THREE.Matrix4().makeTranslation(x, y, z);
const RX = (a: number) => new THREE.Matrix4().makeRotationX(a);
const RZ = (a: number) => new THREE.Matrix4().makeRotationZ(a);
const chain = (...ms: THREE.Matrix4[]) => ms.reduce((acc, m) => acc.multiply(m), new THREE.Matrix4());
const origin = (m: THREE.Matrix4): V3 => {
  const v = new THREE.Vector3().setFromMatrixPosition(m);
  return [v.x, v.y, v.z];
};

/** Body orientation: upright and facing the opponent when slow; aligned with flight when fast. */
const orient = (id: HeroId, t: number, pos: V3, vel: V3) => {
  const speed = len(vel);
  const vdir = norm(vel);
  const toOpp = norm(sub(heroPos(opponent(id), t), pos));
  const k = smoothstep(7, 26, speed);
  const kn = knocked(id, t);
  // Knocked back: chest faces where the blow came from, head trails upward.
  let up = norm([lerp(0, vdir[0], k), lerp(1, vdir[1], k), lerp(0, vdir[2], k)] as V3);
  if (kn > 0) up = norm([lerp(up[0], 0, kn), lerp(up[1], 1, kn), lerp(up[2], 0, kn)] as V3);
  const project = (v: V3): V3 => sub(v, up.map((c) => c * dot(v, up)) as V3);
  const faceOpp = project(kn > 0 ? (vdir.map((c) => -c) as V3) : toOpp);
  const faceDown = project([0, -1, 0]);
  const w = smoothstep(0.15, 0.5, len(faceOpp));
  let front = norm([0, 1, 2].map((c) => faceOpp[c] * w + faceDown[c] * (1 - w)) as V3);
  if (len(front) < 0.5) front = norm(project([0, 0, 1]));
  const left = cross(up, front);
  const basis = new THREE.Matrix4().makeBasis(new THREE.Vector3(...left), new THREE.Vector3(...up), new THREE.Vector3(...front));
  const quat = new THREE.Quaternion().setFromRotationMatrix(basis);
  const spin = tumble(id, t);
  if (spin !== 0) quat.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), spin));
  return {quat, speed};
};

export const rigAt = (id: HeroId, t: number): Rig => {
  const pos = heroPos(id, t);
  const vel = heroVel(id, t);
  const {quat, speed} = orient(id, t, pos, vel);
  const pose = poseAt(id, t);
  const root = new THREE.Matrix4().compose(new THREE.Vector3(...pos), quat, new THREE.Vector3(1, 1, 1));
  const parts: Rig['parts'] = [];
  const add = (part: Part, m: THREE.Matrix4) => parts.push({part, m});
  add('torso', chain(root, T(0, 0.02, 0)));
  add('pelvis', chain(root, T(0, -0.3, 0)));
  add('emblem', chain(root, T(0, 0.08, 0.16)));
  const head = chain(root, T(0, 0.34, 0), RX(pose.head), T(0, 0.12, 0));
  add('head', head);
  add('visor', chain(head, T(0, 0.02, 0.0)));
  if (id === 'tide') add('crest', chain(head, T(0, 0.09, -0.02)));
  const fists: Record<string, V3> = {};
  for (const [side, arm] of [[1, pose.l], [-1, pose.r]] as const) {
    const sh = chain(root, T(side * 0.25, 0.2, 0), RX(arm.x), RZ(arm.z * side));
    add('upper', chain(sh, T(0, -0.15, 0)));
    const el = chain(sh, T(0, -0.31, 0), RX(arm.el));
    add('fore', chain(el, T(0, -0.14, 0)));
    const fist = chain(el, T(0, -0.3, 0));
    add('fist', fist);
    fists[side === 1 ? 'l' : 'r'] = origin(fist);
  }
  for (const [side, leg] of [[1, pose.ll], [-1, pose.rl]] as const) {
    const hip = chain(root, T(side * 0.1, -0.38, 0), RX(leg.x), RZ(leg.z * side));
    add('thigh', chain(hip, T(0, -0.22, 0)));
    const knee = chain(hip, T(0, -0.45, 0), RX(leg.kn));
    add('shin', chain(knee, T(0, -0.21, 0)));
    add('boot', chain(knee, T(0, -0.45, 0.04)));
  }
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(quat);
  const front = new THREE.Vector3(0, 0, 1).applyQuaternion(quat);
  return {parts, root, quat, pos, vel, speed, fistR: fists.r, fistL: fists.l, up: [up.x, up.y, up.z], front: [front.x, front.y, front.z]};
};
