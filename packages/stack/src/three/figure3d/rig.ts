// Skeleton, pose library and forward kinematics of the 3D silhouette figure. Everything is in
// units of the figure's height (H = 1) and scaled at the root, so one pose fits every height.
// Figure-local axes: +y up, +z forward (the way the figure faces), +x the figure's left.
//
// Limb angles are measured in the upright, facing-aligned frame (not the leaning torso's), like
// the 2D figure: "arm hanging" is fwd 0 whatever the lean, "arm forward" is fwd 90.
//   Arm3 = [fwd, out, roll, elbow]  fwd: shoulder flexion (+ forward/up, 180 = straight up);
//          out: abduction (+ away from the body); roll: rotation about the upper arm (+ turns the
//          elbow bend inward across the body, − outward); elbow: flexion (+ forearm forward/up)
//   Leg3 = [fwd, out, knee, foot]  fwd: hip flexion (+ thigh forward); out: abduction;
//          knee: flexion (+ shin back); foot: + toes down from level
import * as THREE from 'three';
import {type V3} from '../look3d';

export type HandShape3D = 'relaxed' | 'open' | 'fist' | 'point';
export type Arm3 = [number, number, number, number];
export type Leg3 = [number, number, number, number];

export type Pose3D = {
  /** Upper-body pitch forward at the hips (degrees; negative leans back). */
  lean: number;
  /** Extra chest pitch on top of lean. */
  chest: number;
  /** Chest yaw (+ turns the chest to the figure's left). */
  twist: number;
  /** Head pitch (+ looks down). */
  head: number;
  /** Head yaw (+ to the figure's left). */
  headTurn: number;
  /** Head roll (+ tilts toward the figure's left shoulder). */
  tilt: number;
  /** Shoulders raised (1) or dropped (−1). */
  shrug: number;
  /** Right arm: the gesturing arm ("near" hand). */
  armR: Arm3;
  armL: Arm3;
  legR: Leg3;
  legL: Leg3;
  handR: HandShape3D;
  handL: HandShape3D;
  /** Body raised by this fraction of the height (a hop, hovering altitude). */
  lift: number;
  /** 0 = stands on the ground (the lowest body point touches y = 0); 1 = airborne at standing hip height. */
  air: number;
  /** Sideways pelvis shift (fraction of height; weight shift). */
  dx: number;
};

export type Build3D = 'slim' | 'average' | 'broad' | 'heavy';
export type Hair3D = 'none' | 'short' | 'bun' | 'ponytail' | 'long';

// ------------------------------------------------------------------ proportions (H = 1)

export const BONE = {
  ankleH: 0.04,
  shin: 0.24,
  thigh: 0.245,
  hipX: 0.05,
  waistY: 0.08,
  neckY: 0.212,
  shX: 0.102,
  shY: 0.19,
  neckLen: 0.036,
  headUp: 0.058,
  upper: 0.165,
  fore: 0.15,
} as const;

/** Standing hip-joint height when the legs are straight. */
export const HIP_H = BONE.ankleH + BONE.shin + BONE.thigh;

export type BuildDims = {chest: [number, number]; pelvis: [number, number]; limb: number; neck: number; head: number};

export const BUILDS3D: Record<Build3D, BuildDims> = {
  average: {chest: [1, 1], pelvis: [1, 1], limb: 1, neck: 1, head: 1},
  slim: {chest: [0.9, 0.88], pelvis: [0.92, 0.9], limb: 0.84, neck: 0.9, head: 0.98},
  broad: {chest: [1.16, 1.12], pelvis: [1.02, 1.04], limb: 1.14, neck: 1.16, head: 1},
  heavy: {chest: [1.14, 1.3], pelvis: [1.24, 1.38], limb: 1.2, neck: 1.2, head: 1.02},
};

// ------------------------------------------------------------------ pose library

const STAND: Pose3D = {
  lean: 1,
  chest: -1,
  twist: 0,
  head: 0,
  headTurn: 0,
  tilt: 0,
  shrug: 0,
  armR: [-2, 7, 8, 12],
  armL: [3, 7, 8, 16],
  legR: [3, 4, 4, 0],
  legL: [-2, 5, 2, 0],
  handR: 'relaxed',
  handL: 'relaxed',
  lift: 0,
  air: 0,
  dx: 0,
};

const SIT_LEGS = {legR: [88, 6, 90, 0] as Leg3, legL: [86, 7, 88, 0] as Leg3};

export const POSES3D = {
  stand: STAND,
  /** Walking in place (treadmill); real walking comes from moves. */
  walk: STAND,
  /** Running in place. */
  run: {...STAND, lean: 8},
  gesture: {...STAND, twist: -8, lean: 2, chest: -2, head: -2, armR: [62, 16, -40, 14], armL: [2, 8, 8, 16], handR: 'open'},
  point: {...STAND, twist: -10, lean: 1, chest: -2, head: -3, armR: [86, 6, 0, 2], armL: [2, 8, 8, 14], handR: 'point'},
  reach: {...STAND, lean: -2, chest: -6, head: -22, armR: [168, 10, 0, 6], armL: [40, 12, 0, 30], legR: [2, 4, 0, 28], legL: [-6, 5, 4, 30], handR: 'open'},
  cheer: {...STAND, chest: -4, head: -12, shrug: 0.3, armR: [150, 38, -20, 28], armL: [150, 38, -20, 28], legR: [0, 7, 2, 0], legL: [0, 7, 2, 0], handR: 'fist', handL: 'fist'},
  slump: {...STAND, lean: 12, chest: 18, head: 34, shrug: -0.35, armR: [6, 4, 0, 6], armL: [8, 4, 0, 8], legR: [3, 4, 9, 0], legL: [-2, 5, 9, 0]},
  push: {...STAND, lean: 30, chest: 4, head: 2, armR: [82, 10, 10, 30], armL: [86, 10, 10, 30], legR: [34, 5, 38, 0], legL: [-26, 5, 6, 22], handR: 'open', handL: 'open'},
  carry: {...STAND, lean: -4, chest: -4, head: 4, armR: [26, 6, 34, 74], armL: [26, 6, 34, 74], legR: [3, 5, 6, 0], legL: [-3, 5, 6, 0]},
  sit: {...STAND, lean: -4, chest: 2, head: 2, armR: [16, 8, 14, 58], armL: [18, 8, 14, 56], ...SIT_LEGS},
  type: {...STAND, lean: 6, chest: 6, head: 16, armR: [26, 4, 22, 76], armL: [28, 4, 22, 74], handR: 'open', handL: 'open', ...SIT_LEGS},
  think: {...STAND, lean: -1, chest: -2, head: 10, tilt: 6, armR: [44, -4, 30, 150], armL: [22, 2, 62, 98], legR: [4, 4, 3, 0], legL: [-4, 5, 2, 0], handR: 'fist'},
  shrug: {...STAND, chest: -2, head: 6, tilt: 10, shrug: 1, armR: [8, 26, -62, 82], armL: [8, 26, -62, 82], legR: [-1, 6, 2, 0], legL: [1, 6, 2, 0], handR: 'open', handL: 'open'},
  wave: {...STAND, head: -4, tilt: -4, armR: [26, 80, -88, 104], armL: [3, 8, 8, 14], handR: 'open'},
  /** Arm out at waist height, palm open: offering something held. */
  offer: {...STAND, lean: 3, chest: 0, armR: [50, 6, -30, 30], armL: [2, 8, 8, 14], legR: [6, 4, 4, 0], legL: [-4, 5, 2, 0], handR: 'open'},
  /** Arm out at waist height toward the partner, hand upright for the grip. */
  handshake: {...STAND, lean: 4, chest: 0, armR: [46, -4, 14, 34], armL: [2, 8, 8, 14], legR: [8, 4, 6, 0], legL: [-5, 5, 2, 0], handR: 'relaxed'},
  /** Looking down at a phone held in the right hand. */
  phone: {...STAND, lean: 2, chest: 2, head: 26, armR: [20, 4, 30, 110], armL: [3, 8, 8, 14]},
  /** Superhero flight: body horizontal, right fist leading. */
  fly: {...STAND, air: 1, lift: 0.55, lean: 84, chest: -6, head: -60, armR: [96, 6, 0, 0], armL: [-84, 12, 0, 8], legR: [-78, 4, 6, 18], legL: [-70, 5, 22, 18], handR: 'fist'},
  /** Floating upright, legs hanging. */
  hover: {...STAND, air: 1, lift: 0.2, lean: 2, head: 4, armR: [12, 24, 0, 22], armL: [12, 24, 0, 22], legR: [-4, 5, 22, 32], legL: [12, 5, 40, 36]},
  /** A straight right punch from a staggered stance. */
  punch: {...STAND, lean: 8, twist: -22, head: 2, armR: [90, -4, 0, 0], armL: [44, 6, 40, 128], legR: [-16, 6, 6, 14], legL: [24, 6, 18, 0], handR: 'fist', handL: 'fist'},
  /** Knocked down onto the back (the transition falls backward). */
  fall: {...STAND, lean: -88, chest: -4, head: -10, armR: [84, 54, 0, 20], armL: [92, 40, 0, 34], legR: [80, 8, 30, 0], legL: [74, 10, 6, 0], handR: 'open', handL: 'open'},
} satisfies Record<string, Pose3D>;

export type PoseName3D = keyof typeof POSES3D;

/** Poses whose loop is the gait (no translation). */
export const IN_PLACE: Partial<Record<PoseName3D, 'walk' | 'run'>> = {walk: 'walk', run: 'run'};

type Delta = {armR?: Arm3; armL?: Arm3; head?: number; lift?: number; chest?: number};

/** Repeating motion layered on a held pose, as a function of seconds since the pose began. */
export const LOOPS3D: Partial<Record<PoseName3D, (t: number) => Delta>> = {
  wave: (t) => ({armR: [0, 0, 0, 22 * Math.sin(2 * Math.PI * 1.6 * t)]}),
  type: (t) => ({armR: [0, 0, 0, 5 * Math.max(0, Math.sin(2 * Math.PI * 4.5 * t))], armL: [0, 0, 0, 5 * Math.max(0, Math.sin(2 * Math.PI * 4.5 * t + Math.PI))]}),
  phone: (t) => ({armR: [0, 0, 0, 4 * Math.max(0, Math.sin(2 * Math.PI * 0.7 * t)) ** 8]}),
  hover: (t) => ({lift: 0.012 * Math.sin(2 * Math.PI * 0.45 * t)}),
  fly: (t) => ({lift: 0.008 * Math.sin(2 * Math.PI * 0.6 * t)}),
};

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const lerp4 = <T extends number[]>(a: T, b: T, t: number) => a.map((v, i) => lerp(v, b[i], t)) as T;

export const lerpPose3D = (a: Pose3D, b: Pose3D, t: number): Pose3D => ({
  lean: lerp(a.lean, b.lean, t),
  chest: lerp(a.chest, b.chest, t),
  twist: lerp(a.twist, b.twist, t),
  head: lerp(a.head, b.head, t),
  headTurn: lerp(a.headTurn, b.headTurn, t),
  tilt: lerp(a.tilt, b.tilt, t),
  shrug: lerp(a.shrug, b.shrug, t),
  armR: lerp4(a.armR, b.armR, t),
  armL: lerp4(a.armL, b.armL, t),
  legR: lerp4(a.legR, b.legR, t),
  legL: lerp4(a.legL, b.legL, t),
  handR: t < 0.5 ? a.handR : b.handR,
  handL: t < 0.5 ? a.handL : b.handL,
  lift: lerp(a.lift, b.lift, t),
  air: lerp(a.air, b.air, t),
  dx: lerp(a.dx, b.dx, t),
});

// ------------------------------------------------------------------ forward kinematics

export type PartId =
  | 'pelvis'
  | 'chest'
  | 'neck'
  | 'head'
  | 'upper'
  | 'fore'
  | 'thigh'
  | 'shin'
  | 'foot'
  | 'hand-relaxed'
  | 'hand-open'
  | 'hand-fist'
  | 'hand-point'
  | 'hair-short'
  | 'hair-bun'
  | 'hair-ponytail'
  | 'hair-long';

export type PartInstance = {part: PartId; m: THREE.Matrix4};

export type FigureSolve = {
  parts: PartInstance[];
  /** World transforms of the palms (origin at the grip point, −y along the fingers). */
  handR: THREE.Matrix4;
  handL: THREE.Matrix4;
  /** World points. */
  head: V3;
  chest: V3;
  pelvis: V3;
  /** Lowest body point above the ground (0 when standing; > 0 when airborne). */
  clearance: number;
};

const D = Math.PI / 180;
const T = (x: number, y: number, z: number) => new THREE.Matrix4().makeTranslation(x, y, z);
const RX = (deg: number) => new THREE.Matrix4().makeRotationX(deg * D);
const RY = (deg: number) => new THREE.Matrix4().makeRotationY(deg * D);
const RZ = (deg: number) => new THREE.Matrix4().makeRotationZ(deg * D);
const SC = (x: number, y: number, z: number) => new THREE.Matrix4().makeScale(x, y, z);
const mul = (...ms: THREE.Matrix4[]) => ms.reduce((acc, m) => acc.multiply(m), new THREE.Matrix4());
const pt = (m: THREE.Matrix4, x = 0, y = 0, z = 0): V3 => {
  const v = new THREE.Vector3(x, y, z).applyMatrix4(m);
  return [v.x, v.y, v.z];
};

/** Grip point offset from the wrist (palm centre) per hand shape. */
const GRIP: Record<HandShape3D, number> = {relaxed: 0.036, open: 0.042, fist: 0.026, point: 0.026};

export type SolveInput = {x: number; z: number; yaw: number; height: number; build: Build3D; hair: Hair3D; pose: Pose3D};

/**
 * World transforms of every body part for a pose. The figure stands on the ground: the lowest body
 * point is placed at y = 0, unless the pose is airborne (`air`), where the hips float at standing
 * height plus `lift`.
 */
export const solveFigure = ({x, z, yaw, height: H, build, hair, pose: p}: SolveInput): FigureSolve => {
  const b = BUILDS3D[build] ?? BUILDS3D.average;
  const yawM = RY(yaw);
  // Root (pelvis centre) before grounding; world = T(x, y, z) · yaw · scale(H) · local.
  const W = mul(T(x, 0, z), yawM, SC(H, H, H));
  const parts: PartInstance[] = [];
  // Clone: the grounding shift below is applied to every entry, and parts may share a frame.
  const add = (part: PartId, m: THREE.Matrix4) => parts.push({part, m: m.clone()});
  const thick = (m: THREE.Matrix4, k: number) => m.clone().multiply(SC(k, 1, k));

  const pelvis = mul(W, T(p.dx, 0, 0), RY(p.twist * 0.3), RX(p.lean));
  add('pelvis', pelvis.clone().multiply(SC(b.pelvis[0], 1, b.pelvis[1])));
  const chest = mul(pelvis, T(0, BONE.waistY, 0), RX(p.chest), RY(p.twist * 0.7));
  add('chest', chest.clone().multiply(SC(b.chest[0], 1, b.chest[1])));
  const neckBase = mul(chest, T(0, BONE.neckY, 0));
  const headPivot = mul(neckBase, RX(p.head * 0.35), T(0, BONE.neckLen, 0));
  add('neck', thick(mul(neckBase, RX(p.head * 0.35)), b.neck));
  const head = mul(headPivot, RX(p.head * 0.65), RY(p.headTurn), RZ(-p.tilt), T(0, BONE.headUp, 0), SC(b.head, b.head, b.head));
  add('head', head);
  if (hair !== 'none') add('hair-short', head);
  if (hair === 'bun') add('hair-bun', head);
  if (hair === 'ponytail') add('hair-ponytail', head);
  if (hair === 'long') add('hair-long', head);

  // Arms hang from the chest's shoulder points but are oriented in the upright facing frame (+ twist).
  const armFrame = (side: 1 | -1, arm: Arm3) => {
    const [fwd, out, roll, elbow] = arm;
    const sh = pt(chest, side * BONE.shX * b.chest[0], BONE.shY + 0.018 * p.shrug, 0);
    const upper = mul(T(...sh), yawM, SC(H, H, H), RY(p.twist), RX(-fwd), RZ(side * out), RY(-side * roll));
    const fore = mul(upper, T(0, -BONE.upper, 0), RX(-elbow));
    const wrist = mul(fore, T(0, -BONE.fore, 0));
    return {upper, fore, wrist};
  };
  const hands: Record<'R' | 'L', THREE.Matrix4> = {R: new THREE.Matrix4(), L: new THREE.Matrix4()};
  for (const [side, arm, hand, key] of [
    [-1, p.armR, p.handR, 'R'],
    [1, p.armL, p.handL, 'L'],
  ] as const) {
    const f = armFrame(side, arm);
    add('upper', thick(f.upper, b.limb));
    add('fore', thick(f.fore, b.limb));
    add(`hand-${hand}` as PartId, f.wrist.clone().multiply(SC(b.limb ** 0.5, 1, b.limb ** 0.5)));
    hands[key] = mul(f.wrist, T(0, -GRIP[hand], 0));
  }

  const ankles: V3[] = [];
  const feet: THREE.Matrix4[] = [];
  const knees: V3[] = [];
  for (const [side, leg] of [
    [-1, p.legR],
    [1, p.legL],
  ] as const) {
    const [fwd, out, knee, foot] = leg;
    const hip = pt(pelvis, side * BONE.hipX * b.pelvis[0], 0, 0);
    const thigh = mul(T(...hip), yawM, SC(H, H, H), RX(-fwd), RZ(side * out));
    const shin = mul(thigh, T(0, -BONE.thigh, 0), RX(knee));
    add('thigh', thick(thigh, b.limb));
    add('shin', thick(shin, b.limb));
    const ankle = pt(shin, 0, -BONE.shin, 0);
    const footM = mul(T(...ankle), yawM, SC(H, H, H), RZ(side * out * 0.4), RX(foot));
    add('foot', footM.clone().multiply(SC(b.limb ** 0.5, 1, 1)));
    ankles.push(ankle);
    feet.push(footM);
    knees.push(pt(shin));
  }

  // Grounding: lowest point of the body (sole, knees, hips, back, head, hands) sits on y = 0.
  const low: [V3, number][] = [];
  for (const f of feet) {
    low.push([pt(f, 0, -BONE.ankleH + 0.022, -0.03), 0.022 * H]);
    low.push([pt(f, 0, -BONE.ankleH + 0.02, 0.1), 0.02 * H]);
  }
  for (const k of knees) low.push([k, 0.037 * H * b.limb]);
  low.push([pt(pelvis), 0.075 * H * b.pelvis[1]]);
  low.push([pt(chest, 0, 0.12, 0), 0.07 * H * b.chest[1]]);
  low.push([pt(head), 0.064 * H]);
  low.push([pt(hands.R), 0.025 * H]);
  low.push([pt(hands.L), 0.025 * H]);
  const minY = Math.min(...low.map(([q, r]) => q[1] - r));
  const grounded = -minY;
  const airborne = HIP_H * H - pt(pelvis)[1] + 0; // pelvis root at standing hip height
  const dy = grounded + (airborne - grounded) * Math.min(1, Math.max(0, p.air)) + p.lift * H;
  const shift = T(0, dy, 0);
  for (const q of parts) q.m.premultiply(shift);
  hands.R.premultiply(shift);
  hands.L.premultiply(shift);
  const up = (v: V3): V3 => [v[0], v[1] + dy, v[2]];
  return {
    parts,
    handR: hands.R,
    handL: hands.L,
    head: up(pt(head)),
    chest: up(pt(chest, 0, 0.12, 0)),
    pelvis: up(pt(pelvis)),
    clearance: minY + dy,
  };
};
