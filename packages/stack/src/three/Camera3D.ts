// Keyframed perspective camera for 3D graphic-register scenes. A key names where the camera is,
// what it looks at and its vertical field of view on a frame; between keys it eases with the
// channel camera curve. Everything is pure, so a scene can project 3D points to screen pixels for
// SVG labels, and the next scene can start exactly where this one ends.
import {S} from '../style';
import {DEG, finite, logOnce, type V3} from './look3d';

const CAM = S.registers.graphic.camera;

export type Camera3DPose = {pos: V3; target: V3; fov: number};

export type Camera3DKey = {
  /** The camera is at this pose on this frame. */
  frame: number;
  /** Camera position (metres). */
  pos: V3;
  /** Point the camera looks at (metres). */
  target: V3;
  /** Vertical field of view in degrees (default 40). */
  fov?: number;
  /** Easing of the move arriving at this key (default 'camera': the channel camera curve). */
  ease?: 'camera' | 'standard' | 'linear';
};

export const DEFAULT_FOV = 40;

/** Cubic Bézier easing with CSS semantics: solves x(t) = u by Newton steps, bisection fallback. */
export const cubicBezier = (x1: number, y1: number, x2: number, y2: number) => {
  const bx = (t: number) => ((1 - 3 * x2 + 3 * x1) * t + (3 * x2 - 6 * x1)) * t * t + 3 * x1 * t;
  const by = (t: number) => ((1 - 3 * y2 + 3 * y1) * t + (3 * y2 - 6 * y1)) * t * t + 3 * y1 * t;
  const dx = (t: number) => 3 * (1 - 3 * x2 + 3 * x1) * t * t + 2 * (3 * x2 - 6 * x1) * t + 3 * x1;
  return (u: number) => {
    if (u <= 0) return 0;
    if (u >= 1) return 1;
    let t = u;
    for (let i = 0; i < 8; i++) {
      const e = bx(t) - u;
      if (Math.abs(e) < 1e-7) return by(t);
      const d = dx(t);
      if (Math.abs(d) < 1e-6) break;
      t -= e / d;
    }
    let lo = 0;
    let hi = 1;
    t = u;
    for (let i = 0; i < 40; i++) {
      const e = bx(t) - u;
      if (Math.abs(e) < 1e-7) break;
      if (e > 0) hi = t;
      else lo = t;
      t = (lo + hi) / 2;
    }
    return by(t);
  };
};

const [c1, c2, c3, c4] = CAM.easing;
const [s1, s2, s3, s4] = S.motion.easing.standard;
export const EASES3D = {camera: cubicBezier(c1, c2, c3, c4), standard: cubicBezier(s1, s2, s3, s4), linear: (t: number) => t};

const REST: Camera3DPose = {pos: [0, 1.6, 9], target: [0, 1, 0], fov: DEFAULT_FOV};

const poseOf = (k: Camera3DKey): Camera3DPose => ({pos: k.pos, target: k.target, fov: k.fov ?? DEFAULT_FOV});

const validKey = (k: Camera3DKey) => finite(k.frame, ...k.pos, ...k.target) && (k.fov === undefined || (finite(k.fov) && k.fov > 1 && k.fov < 170));

/**
 * Camera pose at `frame`: holds the first key before it and the last after it; between keys the
 * position and the target ease independently along straight lines and the field of view eases
 * through tan(fov/2), so a zoom feels uniform.
 */
export const camera3DAt = (keys: Camera3DKey[], frame: number): Camera3DPose => {
  const k = keys.filter((q) => {
    if (validKey(q)) return true;
    logOnce('error', 'Camera3D', 'camera key has a non-finite value or fov outside 1..170; ignored', {key: q});
    return false;
  });
  if (!k.length) {
    logOnce('warn', 'Camera3D', 'no usable camera keys; using the rest pose', {rest: REST});
    return REST;
  }
  k.sort((a, b) => a.frame - b.frame);
  if (frame <= k[0].frame) return poseOf(k[0]);
  const last = k[k.length - 1];
  if (frame >= last.frame) return poseOf(last);
  let i = 0;
  while (k[i + 1].frame <= frame) i++;
  const a = poseOf(k[i]);
  const b = poseOf(k[i + 1]);
  const span = k[i + 1].frame - k[i].frame;
  const ease = EASES3D[k[i + 1].ease ?? 'camera'] ?? EASES3D.camera;
  const t = span > 0 ? ease((frame - k[i].frame) / span) : 1;
  const lerp = (p: V3, q: V3): V3 => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, p[2] + (q[2] - p[2]) * t];
  const ta = Math.tan((a.fov * DEG) / 2);
  const tb = Math.tan((b.fov * DEG) / 2);
  const fov = (2 * Math.atan(ta * (tb / ta) ** t)) / DEG;
  return {pos: lerp(a.pos, b.pos), target: lerp(a.target, b.target), fov};
};

/** Logs moves shorter than the style minimum (they feel abrupt). Call once per key set. */
export const checkCamera3DKeys = (keys: Camera3DKey[], fps: number) => {
  const k = [...keys].sort((a, b) => a.frame - b.frame);
  for (let i = 1; i < k.length; i++) {
    const p = k[i - 1];
    const q = k[i];
    const moved = [0, 1, 2].some((c) => p.pos[c] !== q.pos[c] || p.target[c] !== q.target[c]) || (p.fov ?? DEFAULT_FOV) !== (q.fov ?? DEFAULT_FOV);
    const secs = (q.frame - p.frame) / fps;
    if (moved && secs < CAM.minMoveDuration) logOnce('warn', 'Camera3D', 'camera move shorter than the style minimum; it will feel abrupt', {from: p.frame, to: q.frame, seconds: secs, min: CAM.minMoveDuration});
  }
};

/** Camera basis (right, up, forward) for a pose; y is up. */
export const cameraBasis = (pose: Camera3DPose) => {
  const f = norm(sub(pose.target, pose.pos));
  let r = cross(f, [0, 1, 0]);
  if (Math.hypot(...r) < 1e-6) r = [1, 0, 0]; // looking straight up or down
  r = norm(r);
  const u = cross(r, f);
  return {right: r, up: u, forward: f};
};

/**
 * Screen pixel of a world point for a camera pose on a `width`×`height` canvas (matches the
 * Stage3D camera), or null when the point is behind the camera.
 */
export const worldToScreen3D = (pose: Camera3DPose, point: V3, width: number, height: number): [number, number] | null => {
  const {right, up, forward} = cameraBasis(pose);
  const d = sub(point, pose.pos);
  const z = dot(d, forward);
  if (z <= 0.1) return null;
  const k = 1 / Math.tan((pose.fov * DEG) / 2);
  const ndcX = (dot(d, right) * k) / (z * (width / height));
  const ndcY = (dot(d, up) * k) / z;
  return [(ndcX + 1) * 0.5 * width, (1 - ndcY) * 0.5 * height];
};

/** Distance from the camera along its view axis (depth) of a world point; negative = behind. */
export const cameraDepth3D = (pose: Camera3DPose, point: V3) => dot(sub(point, pose.pos), cameraBasis(pose).forward);

/**
 * A key orbiting `target`: `radius` metres away, at `azimuthDeg` around the vertical axis
 * (0 = on the +z side, looking toward −z; 90 = on the +x side) and `elevationDeg` above the
 * target's horizontal plane.
 */
export const orbitKey = (frame: number, target: V3, radius: number, azimuthDeg: number, elevationDeg: number, fov: number = DEFAULT_FOV): Camera3DKey => {
  if (!finite(frame, ...target, radius, azimuthDeg, elevationDeg, fov) || radius <= 0) logOnce('error', 'Camera3D', 'orbitKey needs finite numbers and a positive radius', {frame, target, radius, azimuthDeg, elevationDeg, fov});
  const az = azimuthDeg * DEG;
  const el = elevationDeg * DEG;
  return {
    frame,
    pos: [target[0] + radius * Math.sin(az) * Math.cos(el), target[1] + radius * Math.sin(el), target[2] + radius * Math.cos(az) * Math.cos(el)],
    target,
    fov,
  };
};

/**
 * Camera distance at which a subject `size` metres tall fills `share` of the frame height
 * (e.g. a 1.8 m figure at 0.5 of the frame) for a vertical fov.
 */
export const distanceForHeight = (size: number, share: number, fov: number = DEFAULT_FOV) => size / share / (2 * Math.tan((fov * DEG) / 2));

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
