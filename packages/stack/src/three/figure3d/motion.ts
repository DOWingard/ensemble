// Time behaviour of the 3D figure, all pure functions of (props, frame): pose cues blending with
// successive breaking of joints and optional anticipation, walks along paths with a gait whose
// stance foot stays planted (foot targets + two-bone IK), facing that follows the path or turns
// on cue, loops on held poses, and idle breathing for living figures.
import {random} from 'remotion';
import {S} from '../../style';
import {DEG, logOnce, type V3} from '../look3d';
import {BONE, HIP_H, IN_PLACE, LOOPS3D, POSES3D, lerpPose3D, solveFigure, type Arm3, type Build3D, type FigureSolve, type Hair3D, type Leg3, type Pose3D, type PoseName3D} from './rig';

const G = S.registers.graphic;
const FIG = G.figure;

export type XZ = [number, number];

export type PoseCue3D = {
  /** Frame at which the change starts. */
  at: number;
  pose: PoseName3D | Partial<Pose3D>;
  /** Transition length in frames (default registers.graphic.figure.poseTransition = 36 at 60 fps). */
  len?: number;
  /** Turn to this yaw (degrees; 0 faces +z toward the default camera, 90 faces +x) over the transition. */
  facing?: number;
  /** 'anticipate' dips slightly against the move first (no overshoot). */
  ease?: 'standard' | 'anticipate';
  /** Face a world point [x, y, z] (or [x, z]); gesture, point, reach and offer aim the right arm at it. */
  toward?: V3 | XZ;
};

export type MoveCue3D = {
  /** Frame at which walking starts; a move that would start before the previous one ends waits for it. */
  at: number;
  to: XZ;
  /** Intermediate points of the path. */
  via?: XZ[];
  /** Duration in frames (default: path length at the gait's speed plus easing in and out). */
  len?: number;
  /** 'run' moves 2.4× faster with a running gait (default 'walk'). */
  gait?: 'walk' | 'run';
};

export type FigureSpec = {
  x: number;
  z: number;
  height?: number;
  facing?: number;
  build?: Build3D;
  hair?: Hair3D;
  poses?: PoseCue3D[];
  moves?: MoveCue3D[];
  idle?: boolean;
  seed?: string;
};

export const FIGURE3D_HEIGHT = 1.8;
const RUN_SPEED = 2.4;

// ------------------------------------------------------------------ easing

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
const [e1, e2, e3, e4] = S.motion.easing.standard;
const STANDARD = cubic(e1, e2, e3, e4);
const ANTICIPATE = cubic(0.5, -FIG.anticipation * 1.6, 0.32, 1);
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const smooth = (x: number) => {
  const u = clamp01(x);
  return u * u * (3 - 2 * u);
};
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
/** Shortest-way angle interpolation in degrees. */
export const lerpAngle = (a: number, b: number, t: number) => {
  const d = ((((b - a) % 360) + 540) % 360) - 180;
  return a + d * t;
};

// ------------------------------------------------------------------ pose cues

const WINDOWS = {core: [0, 0.82], head: [0.08, 0.94], upper: [0.04, 0.9], lower: [0.14, 1]} as const;

const resolvePose = (p: PoseName3D | Partial<Pose3D>, ctx: string): Pose3D => {
  if (typeof p === 'string') {
    const hit = POSES3D[p];
    if (!hit) {
      logOnce('warn', 'Figure3D', 'unknown pose name; using stand', {pose: p, figure: ctx, known: Object.keys(POSES3D)});
      return POSES3D.stand;
    }
    return hit;
  }
  return {...POSES3D.stand, ...p};
};

const blendGrouped = (a: Pose3D, b: Pose3D, u: number, ease: (x: number) => number): Pose3D => {
  const w = (k: keyof typeof WINDOWS) => {
    const [s, e] = WINDOWS[k];
    return ease(clamp01((u - s) / (e - s)));
  };
  const core = lerpPose3D(a, b, w('core'));
  const up = w('upper');
  const lo = w('lower');
  const arm = (x: Arm3, y: Arm3): Arm3 => [lerp(x[0], y[0], up), lerp(x[1], y[1], up), lerp(x[2], y[2], lo), lerp(x[3], y[3], lo)];
  return {
    ...core,
    head: lerp(a.head, b.head, w('head')),
    headTurn: lerp(a.headTurn, b.headTurn, w('head')),
    shrug: lerp(a.shrug, b.shrug, up),
    armR: arm(a.armR, b.armR),
    armL: arm(a.armL, b.armL),
    handR: lo < 0.5 ? a.handR : b.handR,
    handL: lo < 0.5 ? a.handL : b.handL,
  };
};

type PoseEval = {pose: Pose3D; name: PoseName3D | 'custom'; since: number; weight: number; inPlace: {walk: number; run: number}};

const nameOf = (c: PoseCue3D) => (typeof c.pose === 'string' ? c.pose : 'custom');
const placeW = (c: PoseCue3D) => ({walk: IN_PLACE[nameOf(c) as PoseName3D] === 'walk' ? 1 : 0, run: IN_PLACE[nameOf(c) as PoseName3D] === 'run' ? 1 : 0});

const evalPoses = (cues: PoseCue3D[], frame: number, fps: number, aim: (c: PoseCue3D, p: Pose3D) => Pose3D, ctx: string): PoseEval => {
  const sorted = [...cues].sort((p, q) => p.at - q.at);
  const defLen = Math.round(FIG.poseTransition * fps);
  if (!sorted.length || frame < sorted[0].at) {
    const first = sorted[0];
    return {pose: first ? aim(first, resolvePose(first.pose, ctx)) : POSES3D.stand, name: first ? nameOf(first) : 'stand', since: 0, weight: 1, inPlace: first ? placeW(first) : {walk: 0, run: 0}};
  }
  let from = aim(sorted[0], resolvePose(sorted[0].pose, ctx));
  let ipFrom = placeW(sorted[0]);
  let i = 0;
  for (let k = 1; k < sorted.length && sorted[k].at <= frame; k++) {
    const prev = sorted[k - 1];
    const plen = prev === sorted[0] ? 1 : Math.max(1, prev.len ?? defLen);
    const target = aim(prev, resolvePose(prev.pose, ctx));
    const u = clamp01((sorted[k].at - prev.at) / plen);
    const ease = prev.ease === 'anticipate' ? ANTICIPATE : STANDARD;
    from = k === 1 ? target : blendGrouped(from, target, u, ease);
    const pw = placeW(prev);
    ipFrom = k === 1 ? ipFrom : {walk: lerp(ipFrom.walk, pw.walk, smooth(u)), run: lerp(ipFrom.run, pw.run, smooth(u))};
    i = k;
  }
  const cur = sorted[i];
  const target = aim(cur, resolvePose(cur.pose, ctx));
  if (i === 0) return {pose: target, name: nameOf(cur), since: cur.at, weight: 1, inPlace: placeW(cur)};
  const len = Math.max(1, cur.len ?? defLen);
  const u = clamp01((frame - cur.at) / len);
  const ease = cur.ease === 'anticipate' ? ANTICIPATE : STANDARD;
  const cw = placeW(cur);
  return {pose: blendGrouped(from, target, u, ease), name: nameOf(cur), since: cur.at, weight: smooth(u), inPlace: {walk: lerp(ipFrom.walk, cw.walk, smooth(u)), run: lerp(ipFrom.run, cw.run, smooth(u))}};
};

// ------------------------------------------------------------------ moves

type Seg = {f0: number; f1: number; pts: XZ[]; cum: number[]; D: number; tr: number; run: boolean};

const segCache = new Map<string, Seg[]>();

export const buildSegs = (x: number, z: number, moves: MoveCue3D[], fps: number, H: number, ctx: string): Seg[] => {
  if (!moves.length) return [];
  const key = JSON.stringify([x, z, moves, fps, H]);
  const hit = segCache.get(key);
  if (hit) return hit;
  const segs: Seg[] = [];
  let pos: XZ = [x, z];
  let free = -Infinity;
  for (const m of [...moves].sort((p, q) => p.at - q.at)) {
    const pts: XZ[] = [pos, ...(m.via ?? []), m.to];
    if (pts.some((q) => !Number.isFinite(q?.[0]) || !Number.isFinite(q?.[1]))) {
      logOnce('warn', 'Figure3D', 'move has a non-finite point; ignored', {figure: ctx, move: m});
      continue;
    }
    const cum = [0];
    for (let k = 1; k < pts.length; k++) cum.push(cum[k - 1] + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]));
    const D = cum[cum.length - 1];
    if (!(D > 0.02)) continue;
    const f0 = Math.max(m.at, free);
    if (f0 > m.at) logOnce('debug', 'Figure3D', 'move starts before the previous one ends; delayed', {figure: ctx, at: m.at, startsAt: f0});
    const run = m.gait === 'run';
    const natural = (D / (FIG.walkSpeed * H * (run ? RUN_SPEED : 1))) * fps;
    const tr0 = Math.round(0.45 * fps);
    const len = Math.max(4, Math.round(m.len ?? natural + tr0));
    const tr = Math.min(tr0, len / 3);
    segs.push({f0, f1: f0 + len, pts, cum, D, tr, run});
    pos = m.to;
    free = f0 + len;
  }
  if (segCache.size > 2000) segCache.clear();
  segCache.set(key, segs);
  return segs;
};

/** Distance travelled and speed (m/frame) at local time t of a trapezoidal-velocity segment. */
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

const along = (s: Seg, d: number): XZ => {
  const dd = Math.min(s.D, Math.max(0, d));
  let k = 1;
  while (k < s.cum.length - 1 && s.cum[k] < dd) k++;
  const a = s.pts[k - 1];
  const b = s.pts[k];
  const segLen = s.cum[k] - s.cum[k - 1] || 1;
  const u = clamp01((dd - s.cum[k - 1]) / segLen);
  return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
};

/** Heading (yaw degrees) of the path at distance d, averaged over ±0.5 m so corners turn smoothly. */
const headingAt = (s: Seg, d: number) => {
  const a = along(s, d - 0.5);
  const b = along(s, d + 0.5);
  return Math.atan2(b[0] - a[0], b[1] - a[1]) / DEG;
};

const strideFactor = (v: number, vNom: number) => 0.35 + 0.65 * Math.min(1, (v / vNom) ** 0.6);
const STEP = FIG.stepLength; // one step, in heights

export type Figure3DMotion = {x: number; z: number; walking: number; cyc: number; amp: number; run: boolean; heading: number | null};

const motionAt = (segs: Seg[], x: number, z: number, frame: number, fps: number, H: number): Figure3DMotion => {
  for (const s of segs) {
    if (frame < s.f0) break;
    if (frame < s.f1) {
      const t = frame - s.f0;
      const {d, v} = travel(s, t);
      const p = along(s, d);
      const vNom = (FIG.walkSpeed * H * (s.run ? RUN_SPEED : 1)) / fps;
      const step = STEP * (s.run ? 1.7 : 1);
      // Gait cycles completed so far: one cycle per two (speed-dependent) steps.
      let cyc = 0;
      for (let k = 0; k < t; k++) {
        const vk = travel(s, k + 0.5).v;
        cyc += vk / (2 * step * strideFactor(vk, vNom) * H);
      }
      const frac = t - Math.floor(t);
      if (frac > 0) {
        const vk = travel(s, Math.floor(t) + frac / 2).v;
        cyc += (frac * vk) / (2 * step * strideFactor(vk, vNom) * H);
      }
      return {x: p[0], z: p[1], walking: smooth(v / (0.3 * vNom)), cyc, amp: Math.min(1, (v / vNom) ** 0.6), run: s.run, heading: headingAt(s, d)};
    }
  }
  const last = [...segs].reverse().find((s) => frame >= s.f1);
  const end = last ? last.pts[last.pts.length - 1] : ([x, z] as XZ);
  return {x: end[0], z: end[1], walking: 0, cyc: 0, amp: 0, run: false, heading: last ? headingAt(last, last.D) : null};
};

/**
 * Where a figure stands at `frame` (pure): ground point, facing (yaw degrees, from its moves; the
 * last travel direction after a move, `initialFacing` before any) and whether it is walking (0..1).
 */
export const figure3DPosition = (x: number, z: number, moves: MoveCue3D[] | undefined, frame: number, fps: number, height = FIGURE3D_HEIGHT, initialFacing = 0) => {
  const segs = buildSegs(x, z, moves ?? [], fps, height, 'figure3DPosition');
  const m = motionAt(segs, x, z, frame, fps, height);
  return {x: m.x, z: m.z, facing: m.heading ?? initialFacing, walking: m.walking};
};

// ------------------------------------------------------------------ gait

const TURN_LEN = 0.35; // seconds to turn onto a new heading

/** Leg angles that put the ankle at (dz forward, dy) from the hip joint (two-bone IK in the sagittal plane). */
const ik = (dz: number, dy: number, out: number, footPitch: number): Leg3 => {
  const T = BONE.thigh;
  const Sh = BONE.shin;
  const dist = Math.min(T + Sh - 1e-4, Math.max(0.05, Math.hypot(dz, dy)));
  const toward = Math.atan2(dz, -dy) / DEG;
  const a = Math.acos(Math.min(1, Math.max(-1, (T * T + dist * dist - Sh * Sh) / (2 * T * dist)))) / DEG;
  const kneeInner = Math.acos(Math.min(1, Math.max(-1, (T * T + Sh * Sh - dist * dist) / (2 * T * Sh)))) / DEG;
  return [toward + a, out, 180 - kneeInner, footPitch];
};

/** Gait pose (legs from planted-foot targets, arm swing, lean) at cycle position `cyc`. */
export const gaitPose = (cyc: number, amp: number, run: boolean, base: Pose3D): {pose: Pose3D; hipY: number} => {
  const frac = (x: number) => x - Math.floor(x);
  const beta = run ? 0.36 : 0.62; // stance share of the cycle
  const step = STEP * (run ? 1.7 : 1) * (0.35 + 0.65 * amp);
  const R = beta * step; // half the ground distance a stance foot covers relative to the hips
  const liftH = run ? 0.085 : 0.045 * (0.5 + 0.5 * amp);
  const foot = (phi: number) => {
    if (phi < beta) {
      const u = phi / beta;
      // Heel rises toward toe-off at the end of stance.
      return {z: R - 2 * R * u, y: 0, stance: true, pitch: 22 * smooth((u - 0.72) / 0.28)};
    }
    const u = (phi - beta) / (1 - beta);
    const s = 0.5 - 0.5 * Math.cos(Math.PI * u);
    return {z: -R + 2 * R * s, y: liftH * Math.sin(Math.PI * u), stance: false, pitch: lerp(20, -12, smooth(u * 1.6)) + 10 * smooth((u - 0.7) / 0.3)};
  };
  const fR = foot(frac(cyc));
  const fL = foot(frac(cyc + 0.5));
  const legLen = BONE.thigh + BONE.shin;
  let hipY = BONE.ankleH + legLen * (run ? 0.965 : 0.985);
  for (const f of [fR, fL]) if (f.stance) hipY = Math.min(hipY, BONE.ankleH + Math.sqrt(Math.max(0, (legLen * 0.998) ** 2 - f.z * f.z)));
  const legR = ik(fR.z, fR.y + BONE.ankleH - hipY, 4, fR.pitch);
  const legL = ik(fL.z, fL.y + BONE.ankleH - hipY, 5, fL.pitch);
  const swing = Math.sin(2 * Math.PI * cyc);
  const armAmp = (run ? 34 : 16) * amp;
  const elbow = run ? 88 : 14 + 8 * amp;
  const lean = run ? 10 : 2 + 2 * amp;
  return {
    pose: {
      ...base,
      lean,
      chest: run ? 2 : -1,
      twist: (run ? 7 : 4) * amp * swing,
      legR,
      legL,
      armR: [armAmp * swing + (run ? 10 : 2), 8, 8, elbow - (run ? 0 : 6 * swing)],
      armL: [-armAmp * swing + (run ? 10 : 2), 8, 8, elbow + (run ? 0 : 6 * swing)],
      handR: run ? 'fist' : 'relaxed',
      handL: run ? 'fist' : 'relaxed',
      air: 0,
      // Grounding puts the lowest foot on the ground; in a run's flight phase neither foot is down.
      lift: Math.min(fR.y, fL.y),
    },
    hipY,
  };
};

// ------------------------------------------------------------------ full evaluation

export type Figure3DEval = {solve: FigureSolve; x: number; z: number; yaw: number; walking: number; pose: Pose3D; height: number};

const isXZ = (p: V3 | XZ): p is XZ => p.length === 2;

/** Everything about a figure on `frame` (pure): pose, ground point, facing and world transforms. */
export const evalFigure3D = (spec: FigureSpec, frame: number, fps: number): Figure3DEval => {
  const H = spec.height ?? FIGURE3D_HEIGHT;
  const ctx = spec.seed ?? 'figure';
  const moves = spec.moves ?? [];
  const cues = spec.poses ?? [];
  const segs = buildSegs(spec.x, spec.z, moves, fps, H, ctx);
  const mo = motionAt(segs, spec.x, spec.z, frame, fps, H);

  // ---- facing: initial, then move headings and cue facings in time order
  type Ev = {at: number; len: number; target: (f: number) => number};
  const events: Ev[] = [];
  for (const s of segs) {
    events.push({
      at: s.f0,
      len: Math.round(TURN_LEN * fps),
      target: (f) => {
        const t = Math.min(f, s.f1) - s.f0;
        return headingAt(s, travel(s, t).d);
      },
    });
  }
  const groundAt = (f: number) => motionAt(segs, spec.x, spec.z, f, fps, H);
  for (const c of cues) {
    const len = Math.max(1, c.len ?? Math.round(FIG.poseTransition * fps));
    if (c.facing !== undefined && Number.isFinite(c.facing)) events.push({at: c.at, len, target: () => c.facing as number});
    else if (c.toward) {
      const tw = c.toward;
      const tx = tw[0];
      const tz = isXZ(tw) ? tw[1] : tw[2];
      const here = groundAt(c.at);
      if (Math.hypot(tx - here.x, tz - here.z) > 0.05) events.push({at: c.at, len, target: () => Math.atan2(tx - here.x, tz - here.z) / DEG});
    }
  }
  events.sort((a, b) => a.at - b.at);
  let yaw = spec.facing ?? 0;
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (frame < e.at) break;
    const end = i + 1 < events.length ? Math.min(frame, events[i + 1].at) : frame;
    const t = Math.min(end, frame);
    yaw = lerpAngle(yaw, e.target(t), STANDARD(clamp01((t - e.at) / e.len)));
  }

  // ---- pose
  const aim = (c: PoseCue3D, p: Pose3D): Pose3D => {
    if (!c.toward) return p;
    const nm = nameOf(c);
    if (!['gesture', 'point', 'reach', 'offer'].includes(nm)) return p;
    const tw = c.toward;
    const here = groundAt(c.at);
    const ty = isXZ(tw) ? 0.8 * H : tw[1];
    const tx = tw[0];
    const tz = isXZ(tw) ? tw[1] : tw[2];
    const horiz = Math.max(0.05, Math.hypot(tx - here.x, tz - here.z));
    const elev = Math.atan2(ty - 0.8 * H, horiz) / DEG;
    return {...p, armR: [Math.min(176, Math.max(20, 90 + elev)), p.armR[1], p.armR[2], Math.min(p.armR[3], 14)]};
  };
  const pe = evalPoses(cues, frame, fps, aim, ctx);
  let pose = pe.pose;

  const loop = pe.name !== 'custom' ? LOOPS3D[pe.name] : undefined;
  if (loop) {
    const d = loop((frame - pe.since) / fps);
    const w = pe.weight;
    const addA = (a: Arm3, da?: Arm3): Arm3 => (da ? (a.map((v, i) => v + da[i] * w) as Arm3) : a);
    pose = {...pose, armR: addA(pose.armR, d.armR), armL: addA(pose.armL, d.armL), head: pose.head + (d.head ?? 0) * w, lift: pose.lift + (d.lift ?? 0) * w, chest: pose.chest + (d.chest ?? 0) * w};
  }

  // ---- gait: real walking (moves) or in-place walk/run poses
  const inPlace = Math.max(pe.inPlace.walk, pe.inPlace.run);
  const walkW = Math.max(mo.walking, inPlace);
  if (walkW > 0.001) {
    const useMove = mo.walking >= inPlace;
    const run = useMove ? mo.run : pe.inPlace.run > pe.inPlace.walk;
    const ipStep = STEP * (run ? 1.7 : 1);
    const cyc = useMove ? mo.cyc : ((frame - pe.since) / fps) * ((FIG.walkSpeed * (run ? RUN_SPEED : 1)) / (2 * ipStep));
    const amp = useMove ? mo.amp : 1;
    const g = gaitPose(cyc, amp, run, pose);
    const armsFree = pe.name === 'stand' || pe.name === 'walk' || pe.name === 'run';
    const mixed = lerpPose3D(pose, g.pose, walkW);
    // Held poses (push, carry, phone…) keep their upper body while the legs walk.
    pose = armsFree ? mixed : {...mixed, armR: pose.armR, armL: pose.armL, handR: pose.handR, handL: pose.handL, lean: pose.lean, chest: pose.chest, head: pose.head, twist: lerp(pose.twist, mixed.twist, 0.3)};
  }

  // ---- idle: breathing and a slow weight shift, for living figures
  if (spec.idle !== false) {
    const amp = (G.ambient.amplitude / FIG.height) * (1 - walkW);
    const per = G.ambient.period;
    const ph = random(`${ctx}-idle`) * 2 * Math.PI;
    const t = frame / fps;
    const br = Math.sin((2 * Math.PI * t) / per + ph);
    const sw = Math.sin((2 * Math.PI * t) / (per * 1.9) + ph * 1.7);
    pose = {
      ...pose,
      shrug: pose.shrug + 22 * amp * (0.5 + 0.5 * br),
      chest: pose.chest - 110 * amp * br,
      head: pose.head + 60 * amp * sw,
      headTurn: pose.headTurn + 160 * amp * Math.sin((2 * Math.PI * t) / (per * 2.7) + ph * 0.6),
      dx: pose.dx + 0.6 * amp * sw,
    };
  }

  const solve = solveFigure({x: mo.x, z: mo.z, yaw, height: H, build: spec.build ?? 'average', hair: spec.hair ?? 'short', pose});
  return {solve, x: mo.x, z: mo.z, yaw, walking: walkW, pose, height: H};
};

/** Seat height (metres) that a figure of `height` sits on in the sit and type poses. */
export const figure3DSeatHeight = (height = FIGURE3D_HEIGHT) => {
  const s = solveFigure({x: 0, z: 0, yaw: 0, height, build: 'average', hair: 'none', pose: POSES3D.sit});
  return s.pelvis[1] - 0.072 * height;
};

export {HIP_H};
