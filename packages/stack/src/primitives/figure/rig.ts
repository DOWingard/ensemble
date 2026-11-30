// Silhouette figure rig: proportions, forward kinematics, two-bone leg IK, the procedural walk and
// the outline shapes. Pure functions. All lengths are fractions of the standing height H in a
// y-up frame whose x axis points the way the figure faces; the figure is mirrored only when drawn.

export type V = {x: number; y: number};
const v = (x: number, y: number): V => ({x, y});
const add = (a: V, b: V): V => ({x: a.x + b.x, y: a.y + b.y});
const sub = (a: V, b: V): V => ({x: a.x - b.x, y: a.y - b.y});
const mul = (a: V, k: number): V => ({x: a.x * k, y: a.y * k});
const len = (a: V) => Math.hypot(a.x, a.y);
const RAD = Math.PI / 180;
/** Unit vector of a limb hanging at angle a (rad) from straight down, positive = forward. */
const down = (a: number): V => v(Math.sin(a), -Math.cos(a));
/** Up axis of a torso part tilted forward by a (rad). */
const up = (a: number): V => v(Math.sin(a), Math.cos(a));
/** Forward axis of a torso part tilted forward by a (rad). */
const fwd = (a: number): V => v(Math.cos(a), -Math.sin(a));
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const smooth = (t: number) => {
  const u = clamp(t, 0, 1);
  return u * u * (3 - 2 * u);
};

// ---------------------------------------------------------------- types

export type Build = 'slim' | 'average' | 'broad' | 'heavy';
export type Hair = 'none' | 'short' | 'bun' | 'ponytail' | 'long' | 'curly';
export type HandShape = 'relaxed' | 'open' | 'fist' | 'point';
/** Arm: [shoulder (deg from straight down, + forward), elbow flex (deg), wrist (deg)].
 *  Leg: [hip (deg from straight down, + forward), knee flex (deg), ankle (deg, + toes up)]. */
export type Limb = [number, number, number];

export type Pose = {
  /** 0 = profile, 1 = facing the viewer. */
  turn: number;
  /** Pelvis tilt, deg, + forward. */
  lean: number;
  /** Chest bend relative to the pelvis, deg, + forward. */
  chest: number;
  /** Head tilt in world space, deg, + nodding down. */
  head: number;
  /** 0…1 shoulders raised. */
  shrug: number;
  armN: Limb;
  armF: Limb;
  legN: Limb;
  legF: Limb;
  handN: HandShape;
  handF: HandShape;
  /** Raise off the ground (fraction of H). */
  lift: number;
  /** Horizontal shift of the hips (fraction of H), e.g. weight shift. */
  dx: number;
};

// ---------------------------------------------------------------- proportions

/** Segment lengths (fractions of H). Hip joints stand at ankle + shin + thigh = 0.493 H. */
export const BONES = {
  ankleH: 0.04,
  shin: 0.207,
  thigh: 0.224,
  pelvis: 0.07,
  chest: 0.202,
  neck: 0.012,
  upperArm: 0.153,
  foreArm: 0.138,
  heel: 0.034,
  toe: 0.1,
};

type BuildDims = {
  sh: number; // shoulder half-width (front view)
  shD: number; // shoulder half-depth (profile)
  chestW: number; // chest half-width (front view)
  chestD: number; // chest half-depth (profile)
  waist: number;
  waistD: number;
  hip: number;
  hipD: number;
  arm: [number, number, number]; // radii at shoulder, elbow, wrist
  leg: [number, number, number]; // radii at hip, knee, ankle
  neck: number;
  head: number; // head size factor
};

const AVERAGE: BuildDims = {
  sh: 0.124,
  shD: 0.054,
  chestW: 0.11,
  chestD: 0.07,
  waist: 0.084,
  waistD: 0.06,
  hip: 0.09,
  hipD: 0.058,
  arm: [0.032, 0.025, 0.019],
  leg: [0.055, 0.036, 0.024],
  neck: 0.035,
  head: 1,
};
const scaled = (k: Partial<Record<keyof BuildDims, number>>): BuildDims => {
  const out = {...AVERAGE};
  for (const [key, f] of Object.entries(k) as [keyof BuildDims, number][]) {
    const base = AVERAGE[key];
    (out as Record<string, unknown>)[key] = Array.isArray(base) ? base.map((r) => r * f) : (base as number) * f;
  }
  return out;
};
export const BUILDS: Record<Build, BuildDims> = {
  average: AVERAGE,
  slim: scaled({sh: 0.9, shD: 0.9, chestW: 0.88, chestD: 0.86, waist: 0.84, waistD: 0.84, hip: 0.92, hipD: 0.9, arm: 0.84, leg: 0.84, neck: 0.88, head: 0.97}),
  broad: scaled({sh: 1.16, shD: 1.12, chestW: 1.16, chestD: 1.14, waist: 1.04, waistD: 1.04, hip: 0.98, arm: 1.16, leg: 1.08, neck: 1.18}),
  heavy: scaled({sh: 1.08, shD: 1.2, chestW: 1.22, chestD: 1.32, waist: 1.42, waistD: 1.62, hip: 1.26, hipD: 1.36, arm: 1.2, leg: 1.2, neck: 1.22, head: 1.02}),
};

// ---------------------------------------------------------------- forward kinematics

export type Skeleton = {
  st: number; // sin(turn·90°)
  ct: number; // cos(turn·90°)
  hip: V;
  waist: V;
  pelvisA: number;
  chestA: number;
  neckBase: V;
  headPivot: V;
  headA: number;
  sh: {n: V; f: V};
  el: {n: V; f: V};
  wr: {n: V; f: V};
  handA: {n: number; f: number};
  hipJ: {n: V; f: V};
  knee: {n: V; f: V};
  ankle: {n: V; f: V};
  footA: {n: number; f: number};
  b: BuildDims;
};

/** Projected half-width of an elliptical cross-section (front half-width w, profile half-depth d). */
const pw = (w: number, d: number, st: number, ct: number) => Math.sqrt((w * st) ** 2 + (d * ct) ** 2);

/** Lateral offset of the near (−) / far (+) shoulder and hip joints, seen from the side the figure faces. */
const shoulderOffset = (b: BuildDims, st: number) => (b.sh - b.arm[0] * 1.3) * st;
const hipOffset = (b: BuildDims, st: number) => b.hip * 0.44 * st;

const soles = (ankle: V, footA: number) => {
  const f = v(Math.cos(footA), Math.sin(footA));
  const n = v(Math.sin(footA), -Math.cos(footA));
  return {
    heel: add(add(ankle, mul(f, -BONES.heel)), mul(n, BONES.ankleH)),
    toe: add(add(ankle, mul(f, BONES.toe)), mul(n, BONES.ankleH)),
  };
};

export const solve = (p: Pose, b: BuildDims): Skeleton => {
  const th = clamp(p.turn, -1, 1) * 90 * RAD;
  const st = Math.sin(th);
  const ct = Math.cos(th);
  const pelvisA = p.lean * RAD;
  const chestA = (p.lean + p.chest) * RAD;
  const headA = p.head * RAD;

  const build = (hip: V): Skeleton => {
    const waist = add(hip, mul(up(pelvisA), BONES.pelvis));
    const top = add(waist, mul(up(chestA), BONES.chest));
    const neckBase = add(top, mul(up(chestA), 0.01));
    const neckA = (chestA + headA) / 2;
    const headPivot = add(neckBase, mul(up(neckA), BONES.neck));
    const so = shoulderOffset(b, st);
    const shY = add(waist, mul(up(chestA), BONES.chest - 0.042 + 0.03 * clamp(p.shrug, -0.5, 1.2)));
    const sh = {n: add(shY, mul(fwd(chestA), -so)), f: add(shY, mul(fwd(chestA), so))};
    const arm = (s: V, l: Limb) => {
      const a1 = l[0] * RAD;
      const a2 = a1 + l[1] * RAD;
      const el = add(s, mul(down(a1), BONES.upperArm));
      const wr = add(el, mul(down(a2), BONES.foreArm));
      return {el, wr, hand: a2 + l[2] * RAD};
    };
    const an = arm(sh.n, p.armN);
    const af = arm(sh.f, p.armF);
    const ho = hipOffset(b, st);
    const hipJ = {n: add(hip, mul(fwd(pelvisA), -ho)), f: add(hip, mul(fwd(pelvisA), ho))};
    const leg = (h: V, l: Limb) => {
      const b1 = l[0] * RAD;
      const b2 = b1 - l[1] * RAD;
      const knee = add(h, mul(down(b1), BONES.thigh));
      const ankle = add(knee, mul(down(b2), BONES.shin));
      return {knee, ankle, foot: b2 + l[2] * RAD};
    };
    const ln = leg(hipJ.n, p.legN);
    const lf = leg(hipJ.f, p.legF);
    return {
      st,
      ct,
      hip,
      waist,
      pelvisA,
      chestA,
      neckBase,
      headPivot,
      headA,
      sh,
      el: {n: an.el, f: af.el},
      wr: {n: an.wr, f: af.wr},
      handA: {n: an.hand, f: af.hand},
      hipJ,
      knee: {n: ln.knee, f: lf.knee},
      ankle: {n: ln.ankle, f: lf.ankle},
      footA: {n: ln.foot, f: lf.foot},
      b,
    };
  };

  // Ground contact: put the lowest sole point on y = 0, then apply the lift.
  const probe = build(v(p.dx, 0));
  const ys = [soles(probe.ankle.n, probe.footA.n), soles(probe.ankle.f, probe.footA.f)].flatMap((s) => [s.heel.y, s.toe.y]);
  return build(v(p.dx, -Math.min(...ys) + p.lift));
};

// ---------------------------------------------------------------- inverse kinematics

/** Two-bone leg IK: hip and knee angles (deg, in Limb convention) that put the ankle at `target`. */
export const legIK = (hip: V, target: V): [number, number] => {
  const l1 = BONES.thigh;
  const l2 = BONES.shin;
  const d = clamp(len(sub(target, hip)), Math.abs(l1 - l2) + 1e-4, (l1 + l2) * 0.9995);
  const alpha = Math.atan2(target.x - hip.x, hip.y - target.y);
  const beta = Math.acos(clamp((l1 * l1 + d * d - l2 * l2) / (2 * l1 * d), -1, 1));
  const gamma = Math.acos(clamp((l1 * l1 + l2 * l2 - d * d) / (2 * l1 * l2), -1, 1));
  return [(alpha + beta) / RAD, (Math.PI - gamma) / RAD];
};

// ---------------------------------------------------------------- procedural walk

const STANCE = 0.6;

type FootState = {ankle: V; footA: number; stance: boolean};

/** Foot at gait phase φ ∈ [0, 1): stance from heel strike (φ = 0) to toe-off, then swing. R = half
 *  the distance the planted foot travels relative to the hips. Ground coordinates relative to the hips. */
const footAt = (phi: number, R: number, amp: number): FootState => {
  const h = BONES.ankleH;
  if (phi < STANCE) {
    const u = phi / STANCE;
    const x = R * (1 - 2 * u);
    if (u < 0.14) {
      // Heel strike: the foot rolls flat around the heel.
      const a = 12 * amp * (1 - smooth(u / 0.14)) * RAD;
      const f = v(Math.cos(a), Math.sin(a));
      const n = v(Math.sin(a), -Math.cos(a));
      return {ankle: sub(add(v(x - BONES.heel, 0), mul(f, BONES.heel)), mul(n, h)), footA: a, stance: true};
    }
    if (u > 0.66) {
      // Heel rise: the foot rolls onto its toes before push-off.
      const a = -32 * amp * smooth((u - 0.66) / 0.34) * RAD;
      const f = v(Math.cos(a), Math.sin(a));
      const n = v(Math.sin(a), -Math.cos(a));
      return {ankle: sub(sub(v(x + BONES.toe, 0), mul(f, BONES.toe)), mul(n, h)), footA: a, stance: true};
    }
    return {ankle: v(x, h), footA: 0, stance: true};
  }
  const u = (phi - STANCE) / (1 - STANCE);
  const x = -R + 2 * R * smooth(u);
  const lift = 0.055 * amp * Math.sin(Math.PI * u) ** 0.9;
  const a = (-32 + 44 * smooth(u * 1.25)) * amp * RAD;
  return {ankle: v(x, h + lift), footA: a, stance: false};
};

/**
 * Walk pose at cycle position `cyc` (cycles, one cycle = two steps), with `amp` ∈ [0, 1] scaling the
 * stride (short steps when walking slowly) and `stepLength` the nominal step as a fraction of H.
 * Legs come from IK on planted feet, so feet do not slide when the hips advance one cycle per
 * 2·stepLength·(0.35 + 0.65·amp) of travel.
 */
export const walkPose = (cyc: number, amp: number, stepLength: number, b: BuildDims, base: Pose): Pose => {
  const frac = (x: number) => x - Math.floor(x);
  const phiN = frac(cyc);
  const phiF = frac(cyc + 0.5);
  const step = stepLength * (0.35 + 0.65 * amp);
  const R = STANCE * step;
  const turn = 0.12;
  const st = Math.sin(turn * 90 * RAD);
  const lean = 3 + 2 * amp;
  const fN = footAt(phiN, R, amp);
  const fF = footAt(phiF, R, amp);
  const ho = hipOffset(b, st);
  const hipFor = (side: number) => mul(fwd(lean * RAD), side * ho);
  const hjN = hipFor(-1);
  const hjF = hipFor(1);
  // Highest hips that still let every planted foot reach the ground.
  const reach = (BONES.thigh + BONES.shin) * 0.995;
  let hipY = BONES.ankleH + (BONES.thigh + BONES.shin) * 0.992;
  for (const [f, hj] of [
    [fN, hjN],
    [fF, hjF],
  ] as const) {
    const dx = f.ankle.x - hj.x;
    const room = reach * reach - dx * dx;
    if (f.stance && room > 0) hipY = Math.min(hipY, f.ankle.y - hj.y + Math.sqrt(room));
  }
  const legOf = (f: FootState, hj: V): Limb => {
    const hipW = v(hj.x, hj.y + hipY);
    const [h, k] = legIK(hipW, f.ankle);
    const shin = (h - k) * RAD;
    return [h, k, (f.footA - shin) / RAD];
  };
  const swing = 24 * amp;
  return {
    ...base,
    turn,
    lean,
    chest: base.chest - 1,
    head: -2,
    shrug: base.shrug,
    legN: legOf(fN, hjN),
    legF: legOf(fF, hjF),
    armN: [-swing * Math.cos(2 * Math.PI * phiN) - 2, 14 + 16 * amp * Math.max(0, Math.cos(2 * Math.PI * phiF)), 6],
    armF: [-swing * Math.cos(2 * Math.PI * phiF) - 2, 14 + 16 * amp * Math.max(0, Math.cos(2 * Math.PI * phiN)), 6],
    lift: 0,
    dx: 0,
  };
};

// ---------------------------------------------------------------- outlines

export type Shapes = {
  farArm: string;
  farLeg: string;
  body: string; // torso, neck, head
  hair: string;
  hairBack: string;
  nearLeg: string;
  nearArm: string;
  coat: string;
  bag: string;
  bagStrap: string;
  backpack: string;
  /** Joint centres (screen px) where the separation gap must not cut the silhouette. */
  joints: {shoulder: [number, number]; hip: [number, number]; rShoulder: number; rHip: number};
  hands: {n: [number, number]; f: [number, number]};
  headTop: [number, number];
};

export type Accessories = {coat?: boolean; bag?: 'shoulder' | 'backpack' | null};

type ToScreen = (p: V) => [number, number];
type Pts = [number, number][];

const fmt = (n: number) => (Math.round(n * 10) / 10).toString();
/** Closed polygon with one fixed winding, so overlapping parts of a silhouette union under the
 *  nonzero fill rule instead of cancelling each other out. */
const poly = (pts: Pts) => {
  if (pts.length < 3) return '';
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    area += x1 * y2 - x2 * y1;
  }
  const q = area < 0 ? [...pts].reverse() : pts;
  return `M${q.map(([x, y]) => `${fmt(x)},${fmt(y)}`).join('L')}Z`;
};

/** Tapered capsule from a (radius ra) to b (radius rb), sampled as a polygon. */
const capsule = (a: V, ra: number, b: V, rb: number, T: ToScreen, Hpx: number): Pts => {
  const d = len(sub(b, a));
  const segs = (r: number) => clamp(Math.round((r * Hpx) / 1.5), 6, 30);
  if (d < Math.abs(ra - rb) + 1e-6) {
    const c = ra > rb ? a : b;
    const r = Math.max(ra, rb);
    const n = segs(r) * 2;
    return Array.from({length: n}, (_, i) => T(add(c, mul(v(Math.cos((2 * Math.PI * i) / n), Math.sin((2 * Math.PI * i) / n)), r))));
  }
  const u = mul(sub(b, a), 1 / d);
  const s = (ra - rb) / d;
  const base = Math.atan2(u.y, u.x);
  const psi = Math.atan2(Math.sqrt(Math.max(0, 1 - s * s)), s); // angle between u and the tangent normal
  const pts: Pts = [];
  // Arc around b through +u, then around a through −u; the tangent lines join them.
  const nb = segs(rb);
  for (let i = 0; i <= nb; i++) {
    const t = base + psi - (2 * psi * i) / nb;
    pts.push(T(add(b, mul(v(Math.cos(t), Math.sin(t)), rb))));
  }
  const na = segs(ra);
  for (let i = 0; i <= na; i++) {
    const t = base - psi - ((2 * Math.PI - 2 * psi) * i) / na;
    pts.push(T(add(a, mul(v(Math.cos(t), Math.sin(t)), ra))));
  }
  return pts;
};

/** Ellipse (rx along axis angle `axisA`, radians in the y-up frame), optionally scalloped. */
const ellipse = (c: V, rx: number, ry: number, axisA: number, T: ToScreen, Hpx: number, scallop?: {n: number; k: number}): Pts => {
  const n = clamp(Math.round((Math.max(rx, ry) * Hpx) / 1.1), 16, 96) * (scallop ? 2 : 1);
  const ca = Math.cos(axisA);
  const sa = Math.sin(axisA);
  return Array.from({length: n}, (_, i) => {
    const t = (2 * Math.PI * i) / n;
    const m = scallop ? 1 + scallop.k * Math.abs(Math.cos((scallop.n * t) / 2)) : 1;
    const x = rx * m * Math.cos(t);
    const y = ry * m * Math.sin(t);
    return T(v(c.x + x * ca - y * sa, c.y + x * sa + y * ca));
  });
};

/** Uniform Catmull–Rom curve through points (closed or open), `n` samples per span. */
const spline = (pts: V[], closed: boolean, n: number): V[] => {
  const N = pts.length;
  const at = (i: number) => (closed ? pts[((i % N) + N) % N] : pts[clamp(i, 0, N - 1)]);
  const out: V[] = [];
  const spans = closed ? N : N - 1;
  for (let i = 0; i < spans; i++) {
    const p0 = at(i - 1);
    const p1 = at(i);
    const p2 = at(i + 1);
    const p3 = at(i + 2);
    for (let k = 0; k < n; k++) {
      const t = k / n;
      const t2 = t * t;
      const t3 = t2 * t;
      const c = (a: number, b: number, cc: number, d: number) => 0.5 * (2 * b + (-a + cc) * t + (2 * a - 5 * b + 4 * cc - d) * t2 + (-a + 3 * b - 3 * cc + d) * t3);
      out.push(v(c(p0.x, p1.x, p2.x, p3.x), c(p0.y, p1.y, p2.y, p3.y)));
    }
  }
  if (!closed) out.push(pts[N - 1]);
  return out;
};

const handShape = (wr: V, a: number, shape: HandShape, b: BuildDims, T: ToScreen, Hpx: number): Pts[] => {
  const dir = down(a);
  const k = b.arm[2] / AVERAGE.arm[2];
  const along = (d: number) => add(wr, mul(dir, d * k));
  const ang = Math.atan2(dir.y, dir.x);
  switch (shape) {
    case 'fist':
      return [ellipse(along(0.026), 0.029 * k, 0.026 * k, ang, T, Hpx)];
    case 'point':
      return [ellipse(along(0.026), 0.029 * k, 0.026 * k, ang, T, Hpx), capsule(along(0.03), 0.0105 * k, along(0.096), 0.009 * k, T, Hpx)];
    case 'open':
      return [ellipse(along(0.042), 0.047 * k, 0.024 * k, ang, T, Hpx)];
    default:
      return [ellipse(along(0.034), 0.04 * k, 0.025 * k, ang, T, Hpx)];
  }
};

/** Shoe: flat sole from heel to a rounded toe cap, rising to the ankle. */
const foot = (ankle: V, a: number, legR: number, ct: number, T: ToScreen): Pts => {
  const f = v(Math.cos(a), Math.sin(a));
  const n = v(-Math.sin(a), Math.cos(a)); // up, perpendicular to the sole
  const at = (p: V) => add(ankle, add(mul(f, p.x), mul(n, p.y)));
  const h = BONES.ankleH;
  // Seen from the front a shoe is foreshortened to a rounded toe cap.
  const fs = 0.42 + 0.58 * ct;
  const toe = BONES.toe * fs;
  const heel = BONES.heel * fs;
  const pts = spline(
    [
      v(-heel * 0.85, -h),
      v(toe * 0.55, -h),
      v(toe * 0.98, -h + 0.008),
      v(toe * 0.9, -h + 0.03),
      v(toe * 0.45, -h + 0.04),
      v(legR * 1.1, -0.004),
      v(legR * 0.6, 0.016),
      v(-legR * 0.9, 0.012),
      v(-heel * 1.08, -h + 0.02),
    ],
    true,
    5,
  );
  return pts.map((p) => T(at(p)));
};

const mid = (a: V, b: V) => mul(add(a, b), 0.5);

export const outlines = (sk: Skeleton, hair: Hair, acc: Accessories, T: ToScreen, Hpx: number): Shapes => {
  const {st, ct, b} = sk;
  const act = Math.abs(st);
  const cap = (a: V, ra: number, bb: V, rb: number) => capsule(a, ra, bb, rb, T, Hpx);
  const C = (p: V) => add(sk.waist, add(mul(fwd(sk.chestA), p.x), mul(up(sk.chestA), p.y)));
  const P = (p: V) => add(sk.hip, add(mul(fwd(sk.pelvisA), p.x), mul(up(sk.pelvisA), p.y)));

  // ---- torso: one smooth outline from the seat round the shoulders, in the pelvis and chest frames
  const L = BONES.chest;
  const pl = BONES.pelvis;
  const sw = pw(b.sh, b.shD, st, ct);
  const cw = pw(b.chestW, b.chestD, st, ct);
  const ww = pw(b.waist, b.waistD, st, ct);
  const hw = pw(b.hip, b.hipD, st, ct);
  const oc = 0.01 * ct; // chest forward in profile
  const os = -0.006 * ct; // shoulders back in profile
  const ob = -0.005 * ct; // seat back in profile
  const r = Math.min(0.05, sw * 0.75);
  const topF = sw + os - r * 0.85;
  const topB = -sw + os + r * 0.85;
  const nkF = Math.min(b.neck * 1.3 + 0.006 * ct, topF - 0.004);
  const nkB = Math.max(-b.neck * 1.3 + 0.004 * ct, topB + 0.004);
  const waistF = mid(C(v(ww, 0)), P(v(ww, pl)));
  const waistB = mid(C(v(-ww, 0)), P(v(-ww, pl)));
  const torsoPts: V[] = [
    P(v(-hw + ob, 0.006)),
    P(v(-hw * 0.6 + ob, -0.046)),
    P(v(0, -0.058)),
    P(v(hw * 0.6, -0.046)),
    P(v(hw, 0.006)),
    waistF,
    C(v(ww + 0.004 + 0.004 * ct, 0.22 * L)),
    C(v(cw + oc, 0.58 * L)),
    C(v(sw + os, L - r)),
    C(v(topF, L + 0.002)),
    C(v(nkF, L + 0.014)),
    C(v(nkB, L + 0.014)),
    C(v(topB, L + 0.002)),
    C(v(-sw + os, L - r)),
    C(v(-cw + oc * 0.2, 0.52 * L)),
    C(v(-ww - 0.002 + 0.008 * ct, 0.18 * L)),
    waistB,
  ];
  const torso = spline(torsoPts, true, 6).map(T);

  // ---- head and neck
  const hs = b.head;
  const H = (p: V) => add(sk.headPivot, add(mul(fwd(sk.headA), p.x * hs), mul(up(sk.headA), p.y * hs)));
  const tilt = -sk.headA;
  const crRx = pw(0.075, 0.078, st, ct) * hs;
  // Profile outline (back of the skull → crown → brow → chin) and frontal outline (temple → crown
  // → temple → jaw), matched point for point and blended by the turn.
  // The neck meets the skull behind its centre, so in profile the face overhangs it: that
  // overhang (and no notch at the nape) is what makes a featureless head read as facing forward.
  const PROFILE = [v(-0.046, 0.014), v(-0.07, 0.072), v(-0.058, 0.15), v(0.004, 0.186), v(0.064, 0.16), v(0.084, 0.1), v(0.074, 0.046), v(0.04, 0.012), v(0.004, 0.006)];
  const FRONTAL = [v(-0.05, 0.03), v(-0.075, 0.08), v(-0.064, 0.152), v(0, 0.188), v(0.064, 0.152), v(0.075, 0.08), v(0.05, 0.03), v(0.018, 0.004), v(-0.018, 0.004)];
  const head = spline(
    PROFILE.map((p, i) => H(v(p.x + (FRONTAL[i].x - p.x) * act, p.y + (FRONTAL[i].y - p.y) * act))),
    true,
    7,
  ).map(T);
  const neck = cap(sk.neckBase, b.neck, H(v(-0.016 * ct, 0.03)), b.neck * 0.94);

  // ---- hair
  const front: Pts[] = [];
  const back: Pts[] = [];
  const capHair = () => ellipse(H(v(-0.016 * ct, 0.112)), crRx + 0.008 * hs, 0.08 * hs, tilt + 0.2 * ct, T, Hpx);
  if (hair === 'short' || hair === 'bun' || hair === 'ponytail') front.push(capHair());
  if (hair === 'bun') front.push(ellipse(H(v(-0.062 * ct, 0.176 + 0.012 * act)), 0.036 * hs, 0.033 * hs, tilt, T, Hpx));
  if (hair === 'ponytail') back.push(capsule(H(v(-0.08 * ct, 0.13)), 0.032 * hs, H(v(-0.112 * ct, 0.02)), 0.015 * hs, T, Hpx));
  if (hair === 'long') {
    front.push(capHair());
    if (ct > 0.15) back.push(capsule(H(v(-0.044 * ct, 0.1)), 0.062 * hs, H(v(-0.058 * ct, -0.012)), 0.03 * hs, T, Hpx));
    if (act > 0.25) {
      for (const sgn of [-1, 1]) back.push(capsule(H(v(sgn * 0.06 * act, 0.09)), 0.032 * hs, H(v(sgn * 0.07 * act, -0.012)), 0.022 * hs, T, Hpx));
    }
  }
  if (hair === 'curly') front.push(ellipse(H(v(-0.01 * ct, 0.11)), crRx + 0.02 * hs, 0.09 * hs, tilt, T, Hpx, {n: 13, k: 0.06}));

  // ---- limbs
  // Muscle mass sits off the bone axis in profile (calf behind the shin, thigh in front), so the
  // silhouette reads as a leg rather than a tube; it centres as the figure turns to the viewer.
  const bulge = (a: V, bb: V, t: number, side: number, r: number, stretch: number): Pts => {
    const d = sub(bb, a);
    const l = len(d) || 1e-6;
    const u = mul(d, 1 / l);
    const nrm = v(-u.y, u.x); // left of the bone direction
    const c = add(add(a, mul(d, t)), mul(nrm, side * r * 0.2 * ct));
    return ellipse(c, l * stretch, r, Math.atan2(u.y, u.x), T, Hpx);
  };
  // For a bone pointing down, "forward" (+x) is to its left in the y-up frame.
  const arm = (s: V, e: V, w: V) => [cap(s, b.arm[0], e, b.arm[1]), cap(e, b.arm[1], w, b.arm[2])];
  const leg = (h: V, k: V, a: V, fa: number) => [cap(h, b.leg[0], k, b.leg[1]), cap(k, b.leg[1], a, b.leg[2]), bulge(k, a, 0.34, -1, b.leg[1] * 0.98, 0.3), foot(a, fa, b.leg[2], ct, T)];

  // ---- coat: the torso continued down over the thighs, hem following the legs
  let coat = '';
  if (acc.coat) {
    const along = (h: V, k: V, t: number) => add(h, mul(sub(k, h), t));
    const tN = along(sk.hipJ.n, sk.knee.n, 0.6);
    const tF = along(sk.hipJ.f, sk.knee.f, 0.6);
    const [hb, hf] = tN.x < tF.x ? [tN, tF] : [tF, tN];
    const flare = b.leg[0] + 0.024;
    const out = 0.012;
    const coatPts: V[] = [
      C(v(-sw + os - 0.004, L - r)),
      C(v(-cw + oc * 0.2 - out, 0.5 * L)),
      add(waistB, v(-out, 0)),
      add(hb, v(-flare, -0.004)),
      add(hf, v(flare, -0.004)),
      add(waistF, v(out, 0)),
      C(v(cw + oc + out * 0.6, 0.56 * L)),
      C(v(sw + os + 0.004, L - r)),
      C(v(topF + 0.004, L + 0.008)),
      C(v(nkF, L + 0.02)),
      C(v(nkB - 0.008 * ct, L + 0.034)),
      C(v(topB - 0.004, L + 0.008)),
    ];
    coat = poly(spline(coatPts, true, 5).map(T));
  }

  // ---- bags
  let bag = '';
  let bagStrap = '';
  let backpack = '';
  if (acc.bag === 'shoulder') {
    const c = add(P(v(-0.03 * ct, -0.01)), v(0, 0));
    const w = 0.042;
    const h = 0.03;
    bag = poly(spline([v(c.x - w, c.y + h), v(c.x + w, c.y + h), v(c.x + w * 1.04, c.y - h * 0.4), v(c.x + w * 0.9, c.y - h), v(c.x - w * 0.9, c.y - h), v(c.x - w * 1.04, c.y - h * 0.4)], true, 4).map(T));
    bagStrap = poly(cap(add(sk.sh.f, v(0, 0.012)), 0.0065, v(c.x + w * 0.6, c.y + h), 0.0065));
  } else if (acc.bag === 'backpack') {
    // A pack on the back: in profile it adds a hump to the silhouette, from the front it hides.
    const top = C(v(-cw * 0.55 - 0.026 * ct, 0.86 * L));
    const bot = C(v(-cw * 0.55 - 0.03 * ct, 0.3 * L));
    backpack = poly(capsule(top, 0.05 * (0.4 + 0.6 * ct), bot, 0.056 * (0.4 + 0.6 * ct), T, Hpx));
  }

  const handC = (s: 'n' | 'f') => T(add(sk.wr[s], mul(down(sk.handA[s]), 0.034)));
  return {
    farArm: arm(sk.sh.f, sk.el.f, sk.wr.f).map(poly).join(''),
    farLeg: leg(sk.hipJ.f, sk.knee.f, sk.ankle.f, sk.footA.f).map(poly).join(''),
    body: [torso, neck, head].map(poly).join(''),
    hair: front.map(poly).join(''),
    hairBack: back.map(poly).join(''),
    nearLeg: leg(sk.hipJ.n, sk.knee.n, sk.ankle.n, sk.footA.n).map(poly).join(''),
    nearArm: arm(sk.sh.n, sk.el.n, sk.wr.n).map(poly).join(''),
    coat,
    bag,
    bagStrap,
    backpack,
    joints: {shoulder: T(sk.sh.n), hip: T(sk.hipJ.n), rShoulder: b.arm[0] * 1.7 * Hpx, rHip: b.leg[0] * 1.35 * Hpx},
    hands: {n: handC('n'), f: handC('f')},
    headTop: T(H(v(0, 0.18))),
  };
};

/** Hand outlines (separate so the hand shape can switch without re-deriving the arm). */
export const handOutline = (sk: Skeleton, side: 'n' | 'f', shape: HandShape, T: ToScreen, Hpx: number) =>
  handShape(sk.wr[side], sk.handA[side], shape, sk.b, T, Hpx).map(poly).join('');

export const lerpPose = (a: Pose, b: Pose, t: number): Pose => {
  const l = (x: number, y: number) => x + (y - x) * t;
  const ll = (x: Limb, y: Limb): Limb => [l(x[0], y[0]), l(x[1], y[1]), l(x[2], y[2])];
  return {
    turn: l(a.turn, b.turn),
    lean: l(a.lean, b.lean),
    chest: l(a.chest, b.chest),
    head: l(a.head, b.head),
    shrug: l(a.shrug, b.shrug),
    armN: ll(a.armN, b.armN),
    armF: ll(a.armF, b.armF),
    legN: ll(a.legN, b.legN),
    legF: ll(a.legF, b.legF),
    handN: t < 0.5 ? a.handN : b.handN,
    handF: t < 0.5 ? a.handF : b.handF,
    lift: l(a.lift, b.lift),
    dx: l(a.dx, b.dx),
  };
};
