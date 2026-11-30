// Pure, frame-addressable animation helpers for 3D scenes. Remotion may render any frame in any
// order and in parallel tabs, so every value here is a function of time alone, never of state.

export type V3 = [number, number, number];

export const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const mul = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
export const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
export const norm = (a: V3): V3 => {
  const l = len(a);
  return l < 1e-9 ? [0, 0, 0] : mul(a, 1 / l);
};
export const lerp3 = (a: V3, b: V3, k: number): V3 => add(a, mul(sub(b, a), k));
export const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
export const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
export const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};
export const easeInOut = (t: number) => smoothstep(0, 1, t);
export const easeOutCubic = (t: number) => 1 - Math.pow(1 - clamp01(t), 3);
export const easeInCubic = (t: number) => Math.pow(clamp01(t), 3);

/** A keyed position. `corner` breaks tangent continuity there, for hits and rebounds. */
export type PathKey = {t: number; p: V3; corner?: boolean};

const slope = (a: PathKey, b: PathKey): V3 => mul(sub(b.p, a.p), 1 / (b.t - a.t || 1));

const tangent = (keys: PathKey[], i: number, side: 'in' | 'out'): V3 => {
  const k = keys[i];
  const prev = keys[i - 1];
  const next = keys[i + 1];
  if (prev && next && !k.corner) return mul(sub(next.p, prev.p), 1 / (next.t - prev.t));
  if (side === 'in' && prev) return slope(prev, k);
  if (side === 'out' && next) return slope(k, next);
  return prev ? slope(prev, k) : next ? slope(k, next) : [0, 0, 0];
};

/** Cubic Hermite through time-stamped keys; linear extrapolation beyond the ends. */
export const pathAt = (keys: PathKey[], t: number): V3 => {
  const n = keys.length;
  if (t <= keys[0].t) return add(keys[0].p, mul(tangent(keys, 0, 'out'), t - keys[0].t));
  if (t >= keys[n - 1].t) return add(keys[n - 1].p, mul(tangent(keys, n - 1, 'in'), t - keys[n - 1].t));
  let i = 0;
  while (keys[i + 1].t < t) i++;
  const a = keys[i];
  const b = keys[i + 1];
  const dt = b.t - a.t;
  const s = (t - a.t) / dt;
  const s2 = s * s;
  const s3 = s2 * s;
  const h00 = 2 * s3 - 3 * s2 + 1;
  const h10 = s3 - 2 * s2 + s;
  const h01 = -2 * s3 + 3 * s2;
  const h11 = s3 - s2;
  const ma = tangent(keys, i, 'out');
  const mb = tangent(keys, i + 1, 'in');
  return [0, 1, 2].map((c) => h00 * a.p[c] + h10 * dt * ma[c] + h01 * b.p[c] + h11 * dt * mb[c]) as V3;
};

export const velocityAt = (keys: PathKey[], t: number, h = 1 / 480): V3 => mul(sub(pathAt(keys, t + h), pathAt(keys, t - h)), 1 / (2 * h));

/** Scalar keys [t, value], smoothstepped between neighbours and held at the ends. */
export const scalarAt = (keys: [number, number][], t: number): number => {
  if (t <= keys[0][0]) return keys[0][1];
  for (let i = 0; i < keys.length - 1; i++) {
    const [t0, v0] = keys[i];
    const [t1, v1] = keys[i + 1];
    if (t <= t1) return lerp(v0, v1, smoothstep(t0, t1, t));
  }
  return keys[keys.length - 1][1];
};

/** A decaying pulse that starts at t0: 0 before, 1 at t0, e^(-(t-t0)/tau) after. */
export const pulse = (t: number, t0: number, tau: number) => (t < t0 ? 0 : Math.exp(-(t - t0) / tau));

/** Bell-shaped window: rises over `rise`, holds until t1, falls over `fall`. */
export const windowed = (t: number, t0: number, t1: number, rise: number, fall: number) => smoothstep(t0 - rise, t0, t) * (1 - smoothstep(t1, t1 + fall, t));
