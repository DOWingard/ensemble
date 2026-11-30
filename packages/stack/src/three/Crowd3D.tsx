// A crowd of 3D silhouette figures with seeded variety (height, build, hair, a slight tone shift so
// overlapping people stay separable) and behaviours scheduled on frame cues: mill about, gather
// around a point, walk somewhere together, disperse, turn to face, strike a pose. All figures are
// drawn through one instanced batch, so ~60 people cost a handful of draw calls.
import React, {useEffect, useMemo} from 'react';
import {random, useCurrentFrame, useVideoConfig} from 'remotion';
import {EASE, S, prog, ramp} from '../style';
import {finite, logOnce} from './look3d';
import {useStage3D} from './lib/stage';
import {FigureBatch, type BatchFigure} from './figure3d/Batch';
import {evalFigure3D, FIGURE3D_HEIGHT, type MoveCue3D, type PoseCue3D, type XZ} from './figure3d/motion';
import {type Build3D, type Hair3D, type PoseName3D} from './figure3d/rig';
import type {Rect3D} from './sets';

const FIG = S.registers.graphic.figure;

export type CrowdBehavior3D =
  | {at: number; type: 'mill'; radius?: number}
  | {at: number; type: 'gather'; to: XZ; radius?: number; side?: 'front' | 'back' | 'ring'; stagger?: number}
  | {at: number; type: 'walk'; to: XZ; spread?: number; stagger?: number; gait?: 'walk' | 'run'}
  | {at: number; type: 'disperse'; from?: XZ; distance?: number; stagger?: number}
  | {at: number; type: 'face'; to: XZ; stagger?: number}
  | {at: number; type: 'pose'; pose: PoseName3D; share?: number; stagger?: number; len?: number};

export type Crowd3DProps = {
  count: number;
  /** Ground rectangle the people start in: centre (x, z), extents w (along x) and d (along z). */
  area: Rect3D;
  behaviors?: CrowdBehavior3D[];
  seed?: string;
  /** Typical standing height (default 1.8); people vary 0.92–1.06×. */
  height?: number;
  /** Fill colour (default the look's figure colour); each person shifts up to 9 % toward the background. */
  color?: string;
  /** Restyle person i, e.g. {3: {color: F.orange.primary}} for the one who matters. */
  overrides?: Record<number, {color?: string; hair?: Hair3D; build?: Build3D; height?: number}>;
  /** Fades the crowd in from this frame. */
  start?: number;
  /** Starting facing for everyone (yaw degrees); default: seeded, roughly toward the camera. */
  facing?: number;
  /** Body detail: 'low' halves the vertex count (default 'low' above 24 people). */
  detail?: 'high' | 'low';
};

type Person = {i: number; x: number; z: number; height: number; build: Build3D; hair: Hair3D; facing: number; color?: string; moves: MoveCue3D[]; poses: PoseCue3D[]};

const BUILDS: Build3D[] = ['average', 'average', 'slim', 'slim', 'broad', 'heavy'];
const HAIRS: Hair3D[] = ['short', 'short', 'short', 'bun', 'ponytail', 'long', 'none'];

const yawTo = (from: XZ, to: XZ) => (Math.atan2(to[0] - from[0], to[1] - from[1]) * 180) / Math.PI;

/** Pure plan of every person's look, moves and pose cues (same seed, same crowd). */
export const planCrowd3D = (p: Crowd3DProps, fps: number): Person[] => {
  const seed = p.seed ?? 'crowd3d';
  const r = (i: number, k: string) => random(`${seed}-${i}-${k}`);
  const H = p.height ?? FIGURE3D_HEIGHT;
  const {area} = p;
  const n = Math.max(0, Math.floor(p.count));
  // Jittered grid: rows along z, columns along x, so people spread evenly instead of clumping.
  const cols = Math.max(1, Math.round(Math.sqrt((n * area.w) / Math.max(0.01, area.d))));
  const rows = Math.max(1, Math.ceil(n / cols));
  const people: Person[] = Array.from({length: n}, (_, i) => {
    const c = i % cols;
    const rw = Math.floor(i / cols);
    const x = area.x - area.w / 2 + ((c + 0.2 + 0.6 * r(i, 'x')) / cols) * area.w;
    const z = area.z - area.d / 2 + ((rw + 0.2 + 0.6 * r(i, 'z')) / rows) * area.d;
    const o = p.overrides?.[i] ?? {};
    return {
      i,
      x,
      z,
      height: o.height ?? H * (0.92 + 0.14 * r(i, 'h')),
      build: o.build ?? BUILDS[Math.floor(r(i, 'b') * BUILDS.length)],
      hair: o.hair ?? HAIRS[Math.floor(r(i, 'hair') * HAIRS.length)],
      facing: p.facing ?? (r(i, 'f') - 0.5) * 160,
      color: o.color,
      moves: [],
      poses: [{at: 0, pose: 'stand'}],
    };
  });

  const behaviors = [...(p.behaviors ?? [])].sort((a, b) => a.at - b.at);
  const pos = people.map((q) => [q.x, q.z] as XZ);
  const free = people.map(() => 0);
  const speed = (q: Person, run = false) => FIG.walkSpeed * q.height * (run ? 2.4 : 1);
  const walk = (q: Person, at: number, to: XZ, run = false) => {
    const from = pos[q.i];
    const d = Math.hypot(to[0] - from[0], to[1] - from[1]);
    if (d < 0.05) return Math.max(at, free[q.i]);
    const start = Math.max(at, free[q.i]);
    const len = Math.round((d / speed(q, run)) * fps + 0.45 * fps);
    q.moves.push({at: start, to, gait: run ? 'run' : 'walk'});
    pos[q.i] = to;
    free[q.i] = start + len;
    return start + len;
  };
  const centre = (): XZ => {
    const sx = pos.reduce((a, v) => a + v[0], 0) / Math.max(1, pos.length);
    const sz = pos.reduce((a, v) => a + v[1], 0) / Math.max(1, pos.length);
    return [sx, sz];
  };

  behaviors.forEach((b, bi) => {
    const until = behaviors[bi + 1]?.at ?? Infinity;
    if (b.type === 'mill') {
      const radius = b.radius ?? 0.9 * H;
      for (const q of people) {
        const home: XZ = pos[q.i];
        let t = Math.max(free[q.i], b.at + Math.round(r(q.i, `m${bi}-0`) * 2.5 * fps));
        for (let k = 1; k < 40 && t < until; k++) {
          if (r(q.i, `m${bi}-${k}-go`) < 0.5) {
            const ang = r(q.i, `m${bi}-${k}-a`) * 2 * Math.PI;
            const dist = (0.3 + 0.7 * r(q.i, `m${bi}-${k}-d`)) * radius;
            const to: XZ = [home[0] + Math.cos(ang) * dist, home[1] + Math.sin(ang) * dist * 0.6];
            const from = pos[q.i];
            const len = (Math.hypot(to[0] - from[0], to[1] - from[1]) / speed(q)) * fps + 0.45 * fps;
            if (t + len >= until - 0.3 * fps) break;
            t = walk(q, t, to);
          } else if (r(q.i, `m${bi}-${k}-turn`) < 0.4) {
            q.poses.push({at: t, pose: 'stand', facing: (r(q.i, `m${bi}-${k}-fs`) - 0.5) * 300});
          }
          t += Math.round((1.4 + 2.6 * r(q.i, `m${bi}-${k}-w`)) * fps);
        }
      }
    } else if (b.type === 'gather') {
      const radius = b.radius ?? 1.4 * H;
      const stagger = b.stagger ?? Math.round(0.12 * fps);
      const side = b.side ?? 'front';
      const ring = side === 'ring';
      // Slots: a shallow arc on the camera side of the point (+z, 'front': the crowd watches what
      // the camera sees past them), on the far side ('back': facing the camera), or a full ring.
      // Assigned in angular order so paths do not cross.
      const ang = (q: Person) => Math.atan2(pos[q.i][1] - b.to[1], pos[q.i][0] - b.to[0]);
      const order = [...people].sort((a, c) => ang(a) - ang(c));
      const m = order.length;
      order.forEach((q, j) => {
        const u = m === 1 ? 0.5 : j / (ring ? m : m - 1);
        const a = ring ? u * 2 * Math.PI + Math.PI / 2 : side === 'back' ? Math.PI * (1.88 - 0.76 * u) : Math.PI * (0.12 + 0.76 * u);
        const k = 0.8 + 0.4 * r(q.i, `g${bi}-ring`);
        const depth = ring ? 1 : 0.55;
        const slot: XZ = [b.to[0] + Math.cos(a) * radius * k, b.to[1] + Math.sin(a) * radius * k * depth];
        const begin = b.at + Math.round(r(q.i, `g${bi}-s`) * 6) * stagger;
        const arrive = walk(q, begin, slot);
        q.poses.push({at: arrive, pose: 'stand', facing: yawTo(slot, b.to), len: Math.round(0.5 * fps)});
      });
    } else if (b.type === 'walk') {
      const stagger = b.stagger ?? Math.round(0.1 * fps);
      const c = centre();
      const spread = b.spread ?? 0.6;
      for (const q of people) {
        const to: XZ = [b.to[0] + (pos[q.i][0] - c[0]) * spread, b.to[1] + (pos[q.i][1] - c[1]) * spread];
        walk(q, b.at + Math.round(r(q.i, `w${bi}-s`) * 6) * stagger, to, b.gait === 'run');
      }
    } else if (b.type === 'disperse') {
      const distance = b.distance ?? 3 * H;
      const stagger = b.stagger ?? Math.round(0.1 * fps);
      const from = b.from ?? centre();
      for (const q of people) {
        const [x, z] = pos[q.i];
        let dx = x - from[0];
        let dz = z - from[1];
        const l = Math.hypot(dx, dz);
        if (l < 0.05) {
          const a = r(q.i, `d${bi}-a`) * 2 * Math.PI;
          dx = Math.cos(a);
          dz = Math.sin(a);
        } else {
          dx /= l;
          dz /= l;
        }
        const k = distance * (0.7 + 0.6 * r(q.i, `d${bi}-k`));
        walk(q, b.at + Math.round(r(q.i, `d${bi}-s`) * 6) * stagger, [x + dx * k, z + dz * k]);
      }
    } else if (b.type === 'face') {
      const stagger = b.stagger ?? Math.round(0.08 * fps);
      for (const q of people) {
        const at = Math.max(b.at + Math.round(r(q.i, `f${bi}`) * 6) * stagger, free[q.i]);
        q.poses.push({at, pose: 'stand', facing: yawTo(pos[q.i], b.to)});
      }
    } else if (b.type === 'pose') {
      const share = b.share ?? 1;
      const stagger = b.stagger ?? Math.round(0.08 * fps);
      for (const q of people) {
        if (r(q.i, `p${bi}-share`) >= share) continue;
        const at = Math.max(b.at + Math.round(r(q.i, `p${bi}`) * 6) * stagger, free[q.i]);
        q.poses.push({at, pose: b.pose, len: b.len, ease: 'anticipate'});
      }
    } else {
      logOnce('warn', 'Crowd3D', 'unknown behaviour type; ignored', {behavior: b});
    }
  });
  for (const q of people) q.poses.sort((a, c) => a.at - c.at);
  return people;
};

export const Crowd3D: React.FC<Crowd3DProps> = (props) => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const st = useStage3D();
  const {count, area, seed = 'crowd3d', color, start} = props;
  const ok = count > 0 && finite(area?.x, area?.z, area?.w, area?.d) && area.w > 0 && area.d > 0;
  useEffect(() => {
    if (!ok) logOnce('warn', 'Crowd3D', 'empty crowd: count and area extents must be positive and finite', {count, area, seed});
    if (count > 80) logOnce('warn', 'Crowd3D', 'large crowd: above ~80 people frame time grows noticeably', {count, seed});
  }, [ok, count, area, seed]);
  // Parents re-create the props object every frame; key the plan on its content instead.
  const key = JSON.stringify({...props, fps});
  const people = useMemo(() => (ok ? planCrowd3D(props, fps) : []), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const base = color ?? st.palette.figure;
  const fade = start === undefined ? 1 : prog(frame, start, Math.round(S.motion.durations.short * fps), EASE.enter);
  if (!people.length || fade <= 0) return null;
  const figures: BatchFigure[] = people.map((q) => {
    const e = evalFigure3D({x: q.x, z: q.z, height: q.height, facing: q.facing, build: q.build, hair: q.hair, poses: q.poses, moves: q.moves, seed: `${seed}-${q.i}`}, frame, fps);
    const tint = 0.09 * random(`${seed}-${q.i}-tone`);
    return {solve: e.solve, color: q.color ?? ramp([base, st.palette.bg], tint), alpha: fade, x: e.x, z: e.z, height: q.height};
  });
  const detail = props.detail ?? (people.length > 24 ? 'low' : 'high');
  return <FigureBatch figures={figures} capacity={people.length} detail={detail} castShadow={st.shadows} fog={st.fog} />;
};
