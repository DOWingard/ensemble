// Parametric silhouette character. A rig (rig.ts) posed from a pose library (poses.ts): pose cues
// blend on frame cues with successive breaking of joints (body first, hands last) and optional
// anticipation, moves walk the figure along paths with planted feet, facing changes turn through
// the frontal view, and living figures breathe and sway slightly (registers.graphic.ambient).
import React, {useEffect, useId} from 'react';
import {random, useCurrentFrame, useVideoConfig} from 'remotion';
import {EASE, S, prog, ramp} from '../style';
import {log} from '../lib/log';
import {useLook} from './look';
import {BUILDS, handOutline, lerpPose, outlines, solve, walkPose, type Build, type Hair, type HandShape, type Limb, type Pose, type V} from './figure/rig';
import {LOOPS, POSES, TURN_NEUTRAL, type PoseName} from './figure/poses';

export {POSES, type PoseName, type Pose, type Build, type Hair, type HandShape, type Limb};

const G = S.registers.graphic;
const FIG = G.figure;

export type Pt = [number, number];

export type PoseCue = {
  /** Frame at which the change starts. */
  at: number;
  pose: PoseName | Partial<Pose>;
  /** Transition length in frames (default registers.graphic.figure.poseTransition). */
  len?: number;
  facing?: 1 | -1;
  /** 'anticipate' dips slightly against the move first (no overshoot). */
  ease?: 'standard' | 'anticipate';
  /** Aim the gesturing arm (gesture, point, reach, offer) at a world point; also faces it. */
  toward?: Pt;
};

export type MoveCue = {
  /** Frame at which walking starts. A move that would start before the previous one ends waits for it. */
  at: number;
  to: Pt;
  /** Intermediate points of the path. */
  via?: Pt[];
  /** Duration in frames (default: distance at registers.graphic.figure.walkSpeed, plus easing). */
  len?: number;
};

export type Hold = {
  /** SVG drawn around (0, 0) = the grip point. */
  node: React.ReactNode;
  hand?: 'near' | 'far' | 'both';
  /** 'between' (default) draws it under the near arm, so the hand closes over it; 'front' on top. */
  layer?: 'between' | 'front';
  /** Rotate with the forearm instead of staying upright. */
  follow?: boolean;
};

export type FigureProps = {
  /** Ground point between the feet, world px. */
  x: number;
  y: number;
  /** Standing height in px (default registers.graphic.figure.height). */
  height?: number;
  color?: string;
  /** Far-limb colour (default: color mixed toward the look's background). */
  farColor?: string;
  /** Colour of the separation gaps (default: the look's background). */
  gapColor?: string;
  facing?: 1 | -1;
  build?: Build;
  hair?: Hair;
  coat?: boolean | string;
  bag?: 'shoulder' | 'backpack';
  hold?: Hold;
  poses?: PoseCue[];
  moves?: MoveCue[];
  /** Breathing and sway (default true). */
  idle?: boolean;
  /** Seed for idle phase; give every figure in a scene its own. */
  seed?: string;
  /** Depth scaling: height × (1 + k·(y − y0)/100), for figures that walk toward or away from camera. */
  perspective?: {y0: number; k: number};
  /** Entrance: fades in over `short` from this frame. */
  start?: number;
  opacity?: number;
};

// ------------------------------------------------------------------ easing

/** Cubic Bézier easing (CSS semantics); y control points may leave [0, 1]. */
const cubic = (x1: number, y1: number, x2: number, y2: number) => (x: number) => {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  let t = x;
  for (let i = 0; i < 8; i++) {
    const m = 1 - t;
    const bx = 3 * m * m * t * x1 + 3 * m * t * t * x2 + t * t * t - x;
    const dx = 3 * m * m * x1 + 6 * m * t * (x2 - x1) + 3 * t * t * (1 - x2);
    if (Math.abs(bx) < 1e-5 || dx === 0) break;
    t = Math.min(1, Math.max(0, t - bx / dx));
  }
  const m = 1 - t;
  return 3 * m * m * t * y1 + 3 * m * t * t * y2 + t * t * t;
};
const ANTICIPATE = cubic(0.5, -FIG.anticipation * 1.6, 0.32, 1);
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const smooth = (x: number) => {
  const u = clamp01(x);
  return u * u * (3 - 2 * u);
};

// Successive breaking of joints: windows (fractions of the transition) per joint group.
const WINDOWS = {core: [0, 0.82], head: [0.08, 0.94], upper: [0.04, 0.9], lower: [0.14, 1]} as const;

// ------------------------------------------------------------------ pose timeline

const resolvePose = (p: PoseName | Partial<Pose>, ctx: string): Pose => {
  if (typeof p === 'string') {
    const hit = POSES[p];
    if (!hit) {
      log('warn', 'Figure', 'unknown pose name; using stand', {pose: p, figure: ctx, known: Object.keys(POSES)});
      return POSES.stand;
    }
    return hit;
  }
  return {...POSES.stand, ...p};
};

const blendGrouped = (a: Pose, b: Pose, u: number, ease: (x: number) => number): Pose => {
  const w = (k: keyof typeof WINDOWS) => {
    const [s, e] = WINDOWS[k];
    return ease(clamp01((u - s) / (e - s)));
  };
  const core = lerpPose(a, b, w('core'));
  const up = w('upper');
  const lo = w('lower');
  const l = (x: number, y: number, t: number) => x + (y - x) * t;
  const arm = (x: Limb, y: Limb): Limb => [l(x[0], y[0], up), l(x[1], y[1], lo), l(x[2], y[2], lo)];
  return {
    ...core,
    head: l(a.head, b.head, w('head')),
    shrug: l(a.shrug, b.shrug, up),
    armN: arm(a.armN, b.armN),
    armF: arm(a.armF, b.armF),
    handN: lo < 0.5 ? a.handN : b.handN,
    handF: lo < 0.5 ? a.handF : b.handF,
  };
};

type PoseEval = {pose: Pose; name: PoseName | 'custom'; since: number; weight: number; walkInPlace: number};

const evalPoses = (cues: PoseCue[], frame: number, fps: number, aim: (c: PoseCue, p: Pose) => Pose, ctx: string): PoseEval => {
  const sorted = [...cues].sort((p, q) => p.at - q.at);
  const defLen = Math.round(FIG.poseTransition * fps);
  const nameOf = (c: PoseCue) => (typeof c.pose === 'string' ? c.pose : 'custom');
  if (!sorted.length || frame < sorted[0].at) {
    const first = sorted[0];
    return {pose: first ? aim(first, resolvePose(first.pose, ctx)) : POSES.stand, name: first ? nameOf(first) : 'stand', since: 0, weight: 1, walkInPlace: first && nameOf(first) === 'walk' ? 1 : 0};
  }
  let from = aim(sorted[0], resolvePose(sorted[0].pose, ctx));
  let walkFrom = nameOf(sorted[0]) === 'walk' ? 1 : 0;
  let i = 0;
  for (let k = 1; k < sorted.length && sorted[k].at <= frame; k++) {
    // State at the moment cue k starts becomes its starting pose.
    const prev = sorted[k - 1];
    const plen = prev === sorted[0] ? 1 : Math.max(1, prev.len ?? defLen);
    const target = aim(prev, resolvePose(prev.pose, ctx));
    const u = clamp01((sorted[k].at - prev.at) / plen);
    const ease = prev.ease === 'anticipate' ? ANTICIPATE : EASE.standard;
    from = k === 1 ? target : blendGrouped(from, target, u, ease);
    walkFrom = k === 1 ? walkFrom : walkFrom + ((nameOf(prev) === 'walk' ? 1 : 0) - walkFrom) * smooth(u);
    i = k;
  }
  const cur = sorted[i];
  const target = aim(cur, resolvePose(cur.pose, ctx));
  if (i === 0) return {pose: target, name: nameOf(cur), since: cur.at, weight: 1, walkInPlace: nameOf(cur) === 'walk' ? 1 : 0};
  const len = Math.max(1, cur.len ?? defLen);
  const u = clamp01((frame - cur.at) / len);
  const ease = cur.ease === 'anticipate' ? ANTICIPATE : EASE.standard;
  const wip = walkFrom + ((nameOf(cur) === 'walk' ? 1 : 0) - walkFrom) * smooth(u);
  return {pose: blendGrouped(from, target, u, ease), name: nameOf(cur), since: cur.at, weight: smooth(u), walkInPlace: wip};
};

// ------------------------------------------------------------------ moves

type Seg = {f0: number; f1: number; pts: Pt[]; cum: number[]; D: number; tr: number};

const buildSegs = (x: number, y: number, moves: MoveCue[], fps: number, H: number, ctx: string): Seg[] => {
  const segs: Seg[] = [];
  let pos: Pt = [x, y];
  let free = -Infinity;
  for (const m of [...moves].sort((p, q) => p.at - q.at)) {
    const pts: Pt[] = [pos, ...(m.via ?? []), m.to];
    const cum = [0];
    for (let k = 1; k < pts.length; k++) cum.push(cum[k - 1] + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]));
    const D = cum[cum.length - 1];
    if (!(D > 0.5) || !Number.isFinite(D)) {
      if (!Number.isFinite(D)) log('warn', 'Figure', 'move has a non-finite target; ignored', {figure: ctx, move: m});
      continue;
    }
    const f0 = Math.max(m.at, free);
    if (f0 > m.at) log('debug', 'Figure', 'move starts before the previous one ends; delayed', {figure: ctx, at: m.at, startsAt: f0});
    const natural = (D / (FIG.walkSpeed * H)) * fps;
    const tr0 = Math.round(0.45 * fps);
    const len = Math.max(4, Math.round(m.len ?? natural + tr0));
    const tr = Math.min(tr0, len / 3);
    segs.push({f0, f1: f0 + len, pts, cum, D, tr});
    pos = m.to;
    free = f0 + len;
  }
  return segs;
};

/** Distance travelled and speed (px/frame) at local time t of a trapezoidal-velocity segment. */
const travel = (s: Seg, t: number) => {
  const T = s.f1 - s.f0;
  const vmax = s.D / (T - s.tr);
  if (t <= 0) return {d: 0, v: 0};
  if (t >= T) return {d: s.D, v: 0};
  if (t < s.tr) return {d: (0.5 * vmax * t * t) / s.tr, v: (vmax * t) / s.tr};
  if (t > T - s.tr) {
    const r = T - t;
    return {d: s.D - (0.5 * vmax * r * r) / s.tr, v: (vmax * r) / s.tr};
  }
  return {d: vmax * (t - s.tr / 2), v: vmax};
};

const along = (s: Seg, d: number): {p: Pt; dir: number} => {
  let k = 1;
  while (k < s.cum.length - 1 && s.cum[k] < d) k++;
  const a = s.pts[k - 1];
  const b = s.pts[k];
  const segLen = s.cum[k] - s.cum[k - 1] || 1;
  const u = Math.min(1, Math.max(0, (d - s.cum[k - 1]) / segLen));
  return {p: [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u], dir: Math.sign(b[0] - a[0])};
};

const strideFactor = (v: number, vNom: number) => 0.35 + 0.65 * Math.min(1, (v / vNom) ** 0.6);

export type FigureMotion = {x: number; y: number; walk: number; cyc: number; amp: number; dir: number};

/** Where a figure stands at `frame` given its start point and moves (pure; used by Crowd for depth sorting). */
export const figurePosition = (x: number, y: number, moves: MoveCue[] | undefined, frame: number, fps: number, height = FIG.height, ctx = 'figure'): FigureMotion => {
  const segs = buildSegs(x, y, moves ?? [], fps, height, ctx);
  const vNom = (FIG.walkSpeed * height) / fps; // px per frame
  for (const s of segs) {
    if (frame < s.f0) break;
    if (frame < s.f1) {
      const t = frame - s.f0;
      const {d, v} = travel(s, t);
      const {p, dir} = along(s, d);
      // Gait cycles completed so far: one cycle per two (speed-dependent) steps.
      let cyc = 0;
      for (let k = 0; k < t; k++) {
        const vk = travel(s, k + 0.5).v;
        cyc += vk / (2 * FIG.stepLength * strideFactor(vk, vNom) * height);
      }
      const walk = smooth(v / (0.3 * vNom));
      return {x: p[0], y: p[1], walk, cyc, amp: Math.min(1, (v / vNom) ** 0.6), dir};
    }
  }
  const last = [...segs].reverse().find((s) => frame >= s.f1);
  const end = last ? last.pts[last.pts.length - 1] : ([x, y] as Pt);
  return {x: end[0], y: end[1], walk: 0, cyc: 0, amp: 0, dir: 0};
};

// ------------------------------------------------------------------ component

export const Figure: React.FC<FigureProps> = (props) => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const look = useLook();
  const rid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const {
    x: x0,
    y: y0,
    height = FIG.height,
    color = look.figure,
    build = 'average',
    hair = 'short',
    coat,
    bag,
    hold,
    poses = [],
    moves,
    idle = true,
    seed = 'figure',
    perspective,
    start,
    opacity = 1,
  } = props;
  const bg = look.bg;
  const ctx = `${seed}`;
  const b = BUILDS[build] ?? BUILDS.average;

  useEffect(() => {
    if (!BUILDS[build]) log('warn', 'Figure', 'unknown build; using average', {build, figure: ctx});
    if (!(height > 0)) log('error', 'Figure', 'height must be positive', {height, figure: ctx});
  }, [build, height, ctx]);

  // ---- position and walking
  const mo = figurePosition(x0, y0, moves, frame, fps, height, ctx);
  const H = height * (perspective ? 1 + (perspective.k * (mo.y - perspective.y0)) / 100 : 1);

  // ---- facing: explicit cue facings, gesture targets and walking directions, in time order
  const events: {at: number; facing: 1 | -1}[] = [];
  const segs = buildSegs(x0, y0, moves ?? [], fps, height, ctx);
  for (const s of segs) {
    const dx = s.pts[s.pts.length - 1][0] - s.pts[0][0];
    if (Math.abs(dx) > 2) events.push({at: s.f0, facing: dx > 0 ? 1 : -1});
  }
  for (const c of poses) {
    if (c.facing) events.push({at: c.at, facing: c.facing});
    else if (c.toward) {
      const here = figurePosition(x0, y0, moves, c.at, fps, height, ctx);
      if (Math.abs(c.toward[0] - here.x) > 4) events.push({at: c.at, facing: c.toward[0] > here.x ? 1 : -1});
    }
  }
  events.sort((p, q) => p.at - q.at);
  let facing: 1 | -1 = props.facing ?? 1;
  let boost = 0;
  const T = Math.round(0.22 * fps);
  {
    let cur: 1 | -1 = props.facing ?? 1;
    for (const e of events) {
      if (e.facing !== cur) {
        boost = Math.max(boost, 1 - smooth(Math.abs(frame - e.at) / T));
        if (frame >= e.at) cur = e.facing;
      }
    }
    facing = cur;
  }

  // ---- pose
  const shoulderWorld = (at: number): Pt => {
    const here = figurePosition(x0, y0, moves, at, fps, height, ctx);
    return [here.x, here.y - 0.765 * H];
  };
  const aim = (c: PoseCue, p: Pose): Pose => {
    if (!c.toward) return p;
    const s = shoulderWorld(c.at);
    const f = c.toward[0] >= s[0] ? 1 : -1;
    const ang = (Math.atan2(f * (c.toward[0] - s[0]), c.toward[1] - s[1]) * 180) / Math.PI;
    const a = Math.min(172, Math.max(12, ang));
    return {...p, armN: [a, Math.min(p.armN[1], 14), p.armN[2]]};
  };
  const pe = evalPoses(poses, frame, fps, aim, ctx);
  let pose = pe.pose;

  // Loops (wave, type, …) ride on the held pose.
  const loop = pe.name !== 'custom' ? LOOPS[pe.name] : undefined;
  if (loop) {
    const d = loop((frame - pe.since) / fps);
    const w = pe.weight;
    const addL = (l: Limb, dl?: Limb): Limb => (dl ? [l[0] + dl[0] * w, l[1] + dl[1] * w, l[2] + dl[2] * w] : l);
    pose = {...pose, armN: addL(pose.armN, d.armN), armF: addL(pose.armF, d.armF), head: pose.head + (d.head ?? 0) * w, chest: pose.chest + (d.chest ?? 0) * w};
  }

  // Walking drives the legs (and the arms, unless the pose holds them).
  const inPlace = pe.walkInPlace;
  const walkW = Math.max(mo.walk, inPlace);
  if (walkW > 0.001) {
    const cyc = mo.walk >= inPlace ? mo.cyc : ((frame - pe.since) / fps) * (FIG.walkSpeed / (2 * FIG.stepLength));
    const amp = mo.walk >= inPlace ? mo.amp : 1;
    const wp = walkPose(cyc, amp, FIG.stepLength, b, pose);
    const armsFree = pe.name === 'stand' || pe.name === 'walk';
    const mixed = lerpPose(pose, wp, walkW);
    // Held poses (push, carry, phone…) keep their upper body while the legs walk.
    pose = armsFree ? mixed : {...mixed, armN: pose.armN, armF: pose.armF, handN: pose.handN, handF: pose.handF, lean: pose.lean, chest: pose.chest, head: pose.head};
  }

  // Idle: breathing (shoulders, chest) and a slow weight sway, for living figures only.
  if (idle) {
    const amp = (G.ambient.amplitude / FIG.height) * (1 - walkW);
    const per = G.ambient.period;
    const ph = random(`${seed}-idle`) * 2 * Math.PI;
    const t = frame / fps;
    const br = Math.sin((2 * Math.PI * t) / per + ph);
    const sw = Math.sin((2 * Math.PI * t) / (per * 1.9) + ph * 1.7);
    pose = {
      ...pose,
      shrug: pose.shrug + 18 * amp * (0.5 + 0.5 * br),
      chest: pose.chest - 90 * amp * br,
      head: pose.head + 45 * amp * sw,
      dx: pose.dx + 0.5 * amp * sw,
    };
  }

  // Turnarounds pass through a symmetric frontal pose so the mirror flip cannot be seen.
  if (boost > 0) {
    const sgn = pose.turn < 0 ? -1 : 1;
    const neutral = lerpPose(pose, {...TURN_NEUTRAL, turn: sgn}, smooth(boost));
    pose = {...neutral, turn: pose.turn + (sgn - pose.turn) * boost};
  }

  // ---- geometry
  const sk = solve(pose, b);
  const X = mo.x;
  const Y = mo.y;
  const toScreen = (p: V): [number, number] => [X + facing * p.x * H, Y - p.y * H];
  const sh = outlines(sk, hair, {coat: !!coat, bag}, toScreen, H);
  const handN = handOutline(sk, 'n', pose.handN, toScreen, H);
  const handF = handOutline(sk, 'f', pose.handF, toScreen, H);
  // Far limbs read as further away; the shading fades out toward the frontal view.
  const farMix = FIG.farMix * (1 - smooth((Math.abs(pose.turn) - 0.7) / 0.3));
  // Inner detail only where it explains an action: a standing or idle figure is one clean solid
  // shape. An arm gets its separation line when it is lifted forward across the body (forearm past
  // ~40°), the far limbs are shaded only when they swing clear of the near ones (stride, arm swing).
  // Arms raised overhead (root past ~140°) clear the torso and need no line either.
  const across = (l: Limb) => smooth((Math.max(l[0], l[0] + l[1]) - 40) / 25) * (1 - smooth((l[0] - 140) / 25));
  const armsHeld = !(pe.name === 'stand' || pe.name === 'walk');
  // Heading for a pose without the line (e.g. raising arms to cheer): drop it early in the
  // transition instead of flashing it while the arm sweeps past the torso.
  const target = pe.name !== 'custom' ? POSES[pe.name as PoseName] : null;
  const settle = target ? Math.max(across(target.armN), 1 - smooth(pe.weight * 4)) : 1;
  const wArmN = across(pose.armN) * settle * (armsHeld ? 1 : 1 - walkW);
  const wArmF = Math.max(across(pose.armF), smooth((Math.abs(pose.armN[0] - pose.armF[0]) - 20) / 20));
  const wLeg = smooth((Math.abs(pose.legN[0] - pose.legF[0]) - 12) / 16);
  const farArm = props.farColor ?? mixHex(color, bg, farMix * wArmF);
  const farLeg = props.farColor ?? mixHex(color, bg, farMix * wLeg);
  const far = props.farColor ?? mixHex(color, bg, farMix);
  // Separation lines read as a fold in the silhouette rather than a cut through it.
  const gapC = props.gapColor ?? mixHex(bg, color, FIG.gapTone);
  // Gap width grows slower than the figure so close-ups keep a fine separation line.
  const gap = FIG.gap * Math.sqrt(H / FIG.height);
  const coatColor = typeof coat === 'string' ? coat : color;

  const fade = start === undefined ? 1 : prog(frame, start, Math.round(S.motion.durations.short * fps), EASE.enter);
  if (fade <= 0 || opacity <= 0) return null;

  const holdNode = (() => {
    if (!hold) return null;
    const hn = sh.hands.n;
    const hf = sh.hands.f;
    const p = hold.hand === 'far' ? hf : hold.hand === 'both' ? ([(hn[0] + hf[0]) / 2, (hn[1] + hf[1]) / 2] as const) : hn;
    const ang = hold.follow ? (facing * (hold.hand === 'far' ? sk.handA.f : sk.handA.n) * 180) / Math.PI : 0;
    return (
      <g transform={`translate(${p[0].toFixed(1)} ${p[1].toFixed(1)}) rotate(${ang.toFixed(2)}) scale(${facing} 1)`}>{hold.node}</g>
    );
  })();

  const maskId = `fig-gap-${rid}`;
  // Mask luminance, not visible colour: white keeps the separation gap, black removes it.
  const under = sh.body + sh.coat + sh.farArm + handF;
  return (
    <g opacity={fade * opacity}>
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse" x={X - 2 * H} y={Y - 2 * H} width={4 * H} height={3 * H}>
          <path d={under} fill="white" />
          <circle cx={sh.joints.shoulder[0]} cy={sh.joints.shoulder[1]} r={sh.joints.rShoulder} fill="black" />
        </mask>
        <mask id={`${maskId}-leg`} maskUnits="userSpaceOnUse" x={X - 2 * H} y={Y - 2 * H} width={4 * H} height={3 * H}>
          <path d={sh.farLeg} fill="white" />
          <circle cx={sh.joints.hip[0]} cy={sh.joints.hip[1]} r={sh.joints.rHip} fill="black" />
        </mask>
      </defs>
      <path d={sh.hairBack} fill={color} />
      <path d={sh.farArm + handF} fill={farArm} />
      <path d={sh.farLeg} fill={farLeg} />
      {sh.backpack && <path d={sh.backpack} fill={color} />}
      <path d={sh.body + sh.hair} fill={color} />
      {sh.coat && <path d={sh.coat} fill={coatColor} />}
      {sh.bagStrap && <path d={sh.bagStrap} fill={far} />}
      {wLeg > 0.01 && <path d={sh.nearLeg} fill="none" stroke={gapC} strokeWidth={gap * 2} strokeLinejoin="round" mask={`url(#${maskId}-leg)`} opacity={wLeg} />}
      <path d={sh.nearLeg} fill={color} />
      {sh.bag && <path d={sh.bag} fill={color} stroke={gapC} strokeWidth={gap} strokeLinejoin="round" paintOrder="stroke" />}
      {hold?.layer !== 'front' && holdNode}
      {wArmN > 0.01 && <path d={sh.nearArm} fill="none" stroke={gapC} strokeWidth={gap * 2} strokeLinejoin="round" mask={`url(#${maskId})`} opacity={wArmN} />}
      <path d={sh.nearArm + handN} fill={color} />
      {hold?.layer === 'front' && holdNode}
    </g>
  );
};

const mixHex = (a: string, b: string, t: number) => ramp([a, b], t);

/** Seat height (px above ground) for a figure of height H in the 'sit' and 'type' poses. */
export const seatHeight = (H = FIG.height) => {
  const sk = solve(POSES.sit, BUILDS.average);
  return (sk.hip.y - 0.055) * H;
};
