// Faceless matte silhouette character for 3D graphic scenes: a smooth capsule-limbed body that
// stands on the ground, strikes named poses on frame cues (the same vocabulary as the 2D Figure),
// walks paths with planted feet, faces where it goes, breathes while idle and can hold a prop in
// either hand. All motion is a pure function of the frame (see figure3d/motion.ts).
import React, {useEffect} from 'react';
import * as THREE from 'three';
import {useCurrentFrame, useVideoConfig} from 'remotion';
import {EASE, S, prog} from '../style';
import {finite, logOnce, type V3} from './look3d';
import {useStage3D} from './lib/stage';
import {FigureBatch} from './figure3d/Batch';
import {BUILDS3D, POSES3D, type Build3D, type Hair3D, type HandShape3D, type Pose3D, type PoseName3D, type Arm3, type Leg3} from './figure3d/rig';
import {evalFigure3D, figure3DPosition, figure3DSeatHeight, FIGURE3D_HEIGHT, type FigureSpec, type MoveCue3D, type PoseCue3D} from './figure3d/motion';

export {POSES3D, figure3DPosition, figure3DSeatHeight, FIGURE3D_HEIGHT, evalFigure3D};
export type {Build3D, Hair3D, HandShape3D, Pose3D, PoseName3D, Arm3, Leg3, MoveCue3D, PoseCue3D};

export type Hold3D = {
  /** three/R3F objects drawn around (0, 0, 0) = the grip point, in metres (e.g. <Laptop3D x={0} z={0} />). */
  node: React.ReactNode;
  /** 'near' = the right (gesturing) hand, 'far' = the left, 'both' = between the palms (carry). */
  hand?: 'near' | 'far' | 'both' | 'right' | 'left';
  /** Rotate with the hand instead of staying upright and facing the figure's way. */
  follow?: boolean;
  /** Offset from the grip point in the held frame (metres; +z forward, +y up). */
  offset?: V3;
};

export type Figure3DProps = {
  /** Ground point between the feet (metres). */
  x: number;
  z: number;
  /** Standing height in metres (default 1.8). */
  height?: number;
  color?: string;
  /** Yaw in degrees before any cue or move: 0 faces +z (toward the default camera), 90 faces +x. */
  facing?: number;
  build?: Build3D;
  hair?: Hair3D;
  poses?: PoseCue3D[];
  moves?: MoveCue3D[];
  /** Breathing and weight shift (default true). */
  idle?: boolean;
  /** Seed for the idle phase; give every figure in a scene its own. */
  seed?: string;
  /** Entrance: fades in over `short` from this frame (omit = present). */
  start?: number;
  opacity?: number;
  hold?: Hold3D;
  /** Soft contact shadow under the feet (default true). */
  contact?: boolean;
};

export type Joint3D = 'handR' | 'handL' | 'hands' | 'head' | 'chest' | 'pelvis';

const specOf = (p: Figure3DProps): FigureSpec => ({x: p.x, z: p.z, height: p.height, facing: p.facing, build: p.build, hair: p.hair, poses: p.poses, moves: p.moves, idle: p.idle, seed: p.seed});

const posOf = (m: THREE.Matrix4): V3 => [m.elements[12], m.elements[13], m.elements[14]];

/**
 * World position of a joint of a figure with these props on `frame` (pure): attach props to a
 * hand, aim a camera at a head, place a label over a figure. 'hands' = between the palms.
 */
export const figure3DJoint = (props: Figure3DProps, joint: Joint3D, frame: number, fps: number): V3 => {
  const e = evalFigure3D(specOf(props), frame, fps);
  const s = e.solve;
  if (joint === 'handR') return posOf(s.handR);
  if (joint === 'handL') return posOf(s.handL);
  if (joint === 'hands') {
    const a = posOf(s.handR);
    const b = posOf(s.handL);
    return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
  }
  return s[joint];
};

const holdMatrix = (e: ReturnType<typeof evalFigure3D>, hold: Hold3D): THREE.Matrix4 => {
  const hand = hold.hand ?? 'near';
  const yawQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), (e.yaw * Math.PI) / 180);
  let pos: THREE.Vector3;
  let q = yawQ;
  if (hand === 'both') {
    const a = new THREE.Vector3().setFromMatrixPosition(e.solve.handR);
    const b = new THREE.Vector3().setFromMatrixPosition(e.solve.handL);
    pos = a.add(b).multiplyScalar(0.5);
  } else {
    const m = hand === 'far' || hand === 'left' ? e.solve.handL : e.solve.handR;
    const sc = new THREE.Vector3();
    const hq = new THREE.Quaternion();
    pos = new THREE.Vector3();
    m.decompose(pos, hq, sc);
    if (hold.follow) q = hq;
  }
  const out = new THREE.Matrix4().compose(pos, q, new THREE.Vector3(1, 1, 1));
  if (hold.offset) out.multiply(new THREE.Matrix4().makeTranslation(...hold.offset));
  return out;
};

export const Figure3D: React.FC<Figure3DProps> = (props) => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const st = useStage3D();
  const {x, z, height = FIGURE3D_HEIGHT, color, build = 'average', hold, start, opacity = 1, contact = true, seed = 'figure'} = props;

  useEffect(() => {
    if (!finite(x, z)) logOnce('error', 'Figure3D', 'x and z must be finite numbers; figure not drawn', {x, z, figure: seed});
    if (!(height > 0)) logOnce('error', 'Figure3D', 'height must be positive; using 1.8', {height, figure: seed});
    if (!BUILDS3D[build]) logOnce('warn', 'Figure3D', 'unknown build; using average', {build, figure: seed});
    if (props.hair && !['none', 'short', 'bun', 'ponytail', 'long'].includes(props.hair)) logOnce('warn', 'Figure3D', 'unknown hair; using short', {hair: props.hair, figure: seed});
    if (hold?.hand && !['near', 'far', 'both', 'right', 'left'].includes(hold.hand)) logOnce('warn', 'Figure3D', 'unknown hold hand; using near', {hand: hold.hand, figure: seed});
  }, [x, z, height, build, props.hair, hold?.hand, seed]);

  if (!finite(x, z)) return null;
  const spec = specOf({...props, height: height > 0 ? height : FIGURE3D_HEIGHT, build: BUILDS3D[build] ? build : 'average'});
  const e = evalFigure3D(spec, frame, fps);
  const fade = start === undefined ? 1 : prog(frame, start, Math.round(S.motion.durations.short * fps), EASE.enter);
  const alpha = fade * opacity;
  if (alpha <= 0) return null;
  return (
    <>
      <FigureBatch figures={[{solve: e.solve, color: color ?? st.palette.figure, alpha, x: e.x, z: e.z, height: e.height}]} capacity={1} contact={contact} castShadow={st.shadows} fog={st.fog} />
      {hold ? (
        <group matrixAutoUpdate={false} matrix={holdMatrix(e, hold)}>
          {hold.node}
        </group>
      ) : null}
    </>
  );
};
