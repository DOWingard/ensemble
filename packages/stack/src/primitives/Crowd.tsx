// A crowd of silhouette figures with seeded variation (height, build, hair, coat, bag) and
// behaviours scheduled on frame cues: mill about, gather toward a point, disperse, turn to face,
// or strike a pose together. Figures are depth-sorted every frame so nearer ones overlap farther.
import React, {useMemo} from 'react';
import {random, useCurrentFrame, useVideoConfig} from 'remotion';
import {S, ramp} from '../style';
import {log} from '../lib/log';
import {useLook} from './look';
import {Figure, figurePosition, type Build, type Hair, type MoveCue, type PoseCue, type PoseName, type Pt} from './Figure';

const FIG = S.registers.graphic.figure;

export type CrowdBehavior =
  | {at: number; type: 'mill'; radius?: number}
  | {at: number; type: 'gather'; to: Pt; radius?: number; stagger?: number}
  | {at: number; type: 'disperse'; from: Pt; distance?: number; stagger?: number}
  | {at: number; type: 'face'; to: Pt; stagger?: number}
  | {at: number; type: 'pose'; pose: PoseName; share?: number; stagger?: number; len?: number};

export type CrowdProps = {
  count: number;
  /** Ground rectangle the figures start in (world px); y spans depth (larger y = nearer). */
  area: {x: number; y: number; w: number; h: number};
  behaviors?: CrowdBehavior[];
  seed?: string;
  /** Typical standing height in px at the front edge of the area (default style figure height). */
  height?: number;
  /** Height change per 100 px of depth (default 0.08: 8 % smaller per 100 px further back). */
  perspective?: number;
  /** Fill colour (default look figure colour); farther figures mix slightly toward the background. */
  color?: string;
  /** Override individual figures, e.g. {3: {color: F.orange.primary}} for the one that matters. */
  overrides?: Record<number, {color?: string; hair?: Hair; build?: Build; coat?: boolean; height?: number}>;
  /** Figures starting before this frame are shown; fades the crowd in from `start` if given. */
  start?: number;
};

type Person = {
  i: number;
  x: number;
  y: number;
  height: number;
  build: Build;
  hair: Hair;
  coat: boolean;
  bag?: 'shoulder' | 'backpack';
  facing: 1 | -1;
  moves: MoveCue[];
  poses: PoseCue[];
};

const BUILDS: Build[] = ['average', 'average', 'slim', 'slim', 'broad', 'heavy'];
const HAIRS: Hair[] = ['short', 'short', 'bun', 'ponytail', 'long', 'curly', 'none'];

/** Pure plan of every figure's look, moves and pose cues (exported for tests and tooling). */
export const planCrowd = (p: CrowdProps, fps: number): Person[] => {
  const seed = p.seed ?? 'crowd';
  const r = (i: number, k: string) => random(`${seed}-${i}-${k}`);
  const H = p.height ?? FIG.height;
  const {area} = p;
  const front = area.y + area.h;
  const people: Person[] = Array.from({length: p.count}, (_, i) => {
    // Stratified along x so figures spread evenly instead of clumping.
    const x = area.x + ((i + 0.15 + 0.7 * r(i, 'x')) / p.count) * area.w;
    const y = area.y + r(i, 'y') * area.h;
    const o = p.overrides?.[i] ?? {};
    const bagRoll = r(i, 'bag');
    return {
      i,
      x,
      y,
      height: o.height ?? H * (0.9 + 0.18 * r(i, 'h')),
      build: o.build ?? BUILDS[Math.floor(r(i, 'b') * BUILDS.length)],
      hair: o.hair ?? HAIRS[Math.floor(r(i, 'hair') * HAIRS.length)],
      coat: o.coat ?? r(i, 'coat') < 0.3,
      bag: bagRoll < 0.12 ? 'shoulder' : bagRoll < 0.2 ? 'backpack' : undefined,
      facing: r(i, 'f') < 0.5 ? 1 : -1,
      moves: [],
      poses: [{at: 0, pose: 'stand'}],
    };
  });

  const behaviors = [...(p.behaviors ?? [])].sort((a, b) => a.at - b.at);
  // Where each person is and when they are next free, as behaviours are scheduled in order.
  const pos = people.map((q) => [q.x, q.y] as Pt);
  const free = people.map(() => 0);
  // Same nominal speed Figure walks at (its moves are timed from the unscaled height).
  const speed = (q: Person) => FIG.walkSpeed * q.height;
  const walk = (q: Person, at: number, to: Pt) => {
    const from = pos[q.i];
    const d = Math.hypot(to[0] - from[0], to[1] - from[1]);
    if (d < 4) return at;
    const start = Math.max(at, free[q.i]);
    const len = Math.round((d / speed(q)) * fps + 0.45 * fps);
    q.moves.push({at: start, to});
    pos[q.i] = to;
    free[q.i] = start + len;
    return start + len;
  };

  behaviors.forEach((b, bi) => {
    const until = behaviors[bi + 1]?.at ?? Infinity;
    if (b.type === 'mill') {
      const radius = b.radius ?? 0.9 * H;
      for (const q of people) {
        const home: Pt = pos[q.i];
        let t = Math.max(free[q.i], b.at + Math.round(r(q.i, `m${bi}-0`) * 2.5 * fps));
        for (let n = 1; n < 40 && t < until; n++) {
          if (r(q.i, `m${bi}-${n}-go`) < 0.5) {
            const ang = r(q.i, `m${bi}-${n}-a`) * 2 * Math.PI;
            const dist = (0.3 + 0.7 * r(q.i, `m${bi}-${n}-d`)) * radius;
            const to: Pt = [home[0] + Math.cos(ang) * dist, home[1] + Math.sin(ang) * dist * 0.25];
            const from = pos[q.i];
            const len = (Math.hypot(to[0] - from[0], to[1] - from[1]) / speed(q)) * fps + 0.45 * fps;
            if (t + len >= until - 0.3 * fps) break;
            t = walk(q, t, to);
          } else if (r(q.i, `m${bi}-${n}-turn`) < 0.35) {
            q.poses.push({at: t, pose: 'stand', facing: r(q.i, `m${bi}-${n}-fs`) < 0.5 ? 1 : -1});
          }
          t += Math.round((1.4 + 2.6 * r(q.i, `m${bi}-${n}-w`)) * fps);
        }
      }
    } else if (b.type === 'gather') {
      const radius = b.radius ?? 1.4 * H;
      const stagger = b.stagger ?? Math.round(0.12 * fps);
      // Slots in a shallow arc around the target; assigned in x order so paths do not cross.
      const order = [...people].sort((a, c) => pos[a.i][0] - pos[c.i][0]);
      const n = order.length;
      order.forEach((q, j) => {
        const u = n === 1 ? 0.5 : j / (n - 1);
        const ang = Math.PI * (0.12 + 0.76 * u);
        const ring = 0.55 + 0.45 * r(q.i, `g${bi}-ring`);
        const slot: Pt = [b.to[0] - Math.cos(ang) * radius * ring, b.to[1] + Math.sin(ang) * radius * 0.22 * ring + (r(q.i, `g${bi}-dy`) - 0.5) * 10];
        const begin = b.at + Math.round(r(q.i, `g${bi}-s`) * 6) * stagger;
        const arrive = walk(q, begin, slot);
        q.poses.push({at: arrive, pose: 'stand', facing: b.to[0] >= slot[0] ? 1 : -1});
      });
    } else if (b.type === 'disperse') {
      const distance = b.distance ?? 3 * H;
      const stagger = b.stagger ?? Math.round(0.1 * fps);
      for (const q of people) {
        const [x, y] = pos[q.i];
        const dx = x - b.from[0] || (r(q.i, `d${bi}`) - 0.5);
        const dirX = Math.sign(dx);
        const to: Pt = [x + dirX * distance * (0.7 + 0.6 * r(q.i, `d${bi}-k`)), y + (r(q.i, `d${bi}-y`) - 0.5) * 40];
        walk(q, b.at + Math.round(r(q.i, `d${bi}-s`) * 6) * stagger, to);
      }
    } else if (b.type === 'face') {
      const stagger = b.stagger ?? Math.round(0.08 * fps);
      for (const q of people) {
        const at = Math.max(b.at + Math.round(r(q.i, `f${bi}`) * 6) * stagger, free[q.i]);
        q.poses.push({at, pose: 'stand', facing: b.to[0] >= pos[q.i][0] ? 1 : -1});
      }
    } else if (b.type === 'pose') {
      const share = b.share ?? 1;
      const stagger = b.stagger ?? Math.round(0.08 * fps);
      for (const q of people) {
        if (r(q.i, `p${bi}-share`) >= share) continue;
        const at = Math.max(b.at + Math.round(r(q.i, `p${bi}`) * 6) * stagger, free[q.i]);
        q.poses.push({at, pose: b.pose, len: b.len, ease: 'anticipate'});
      }
    }
  });
  for (const q of people) q.poses.sort((a, c) => a.at - c.at);
  return people;
};

export const Crowd: React.FC<CrowdProps> = (props) => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const look = useLook();
  const {count, area, seed = 'crowd', perspective = 0.08, color, overrides, start} = props;
  if (!(count > 0) || !(area.w > 0)) log('warn', 'Crowd', 'empty crowd: count and area width must be positive', {count, area, seed});
  // Parents re-create the props object every frame; key the plan on its content instead.
  const key = JSON.stringify({...props, fps});
  const people = useMemo(() => planCrowd(props, fps), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const front = area.y + area.h;
  const base = color ?? look.figure;
  const placed = people
    .map((q) => ({q, at: figurePosition(q.x, q.y, q.moves, frame, fps, q.height, `${seed}-${q.i}`)}))
    .sort((a, b) => a.at.y - b.at.y);
  return (
    <g>
      {placed.map(({q}) => {
        const depth = Math.min(1, Math.max(0, (front - q.y) / Math.max(1, area.h)));
        const fill = overrides?.[q.i]?.color ?? ramp([base, look.bg], 0.04 + 0.16 * depth);
        return (
          <Figure
            key={q.i}
            x={q.x}
            y={q.y}
            height={q.height}
            perspective={{y0: front, k: perspective}}
            color={fill}
            build={q.build}
            hair={q.hair}
            coat={q.coat}
            bag={q.bag}
            facing={q.facing}
            moves={q.moves}
            poses={q.poses}
            seed={`${seed}-${q.i}`}
            start={start}
          />
        );
      })}
    </g>
  );
};
