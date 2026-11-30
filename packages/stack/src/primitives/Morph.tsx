// Shape-to-shape morph for any SVG paths. Both shapes are resampled by arc length to the same point
// count, contours are paired by size, and each pair is aligned (winding and start point) to the
// rotation that minimises travel, so the in-between shapes stay clean instead of folding over.
import React from 'react';
import {useCurrentFrame} from 'remotion';
import {EASE, W, prog, ramp, useUnits} from '../style';
import {log} from '../lib/log';
import {centroid, parsePath, pointsToPath, resample, signedArea, toPolyline, type Pt} from '../lib/path';
import {useLook} from './look';

type Contour = {pts: Pt[]; closed: boolean; size: number; hole: boolean};
type Pair = {a: Pt[]; b: Pt[]; closed: boolean};

const contours = (d: string, n: number): Contour[] =>
  parsePath(d).map((s) => {
    const pl = toPolyline(s.pts, s.closed);
    const pts = resample(pl, n);
    return {pts, closed: s.closed, size: s.closed ? Math.abs(signedArea(pts)) : pl.length ** 2 / 8, hole: false};
  });

/** Rotate b's start index (closed contours) to the offset that minimises Σ|aᵢ − bᵢ|² about the centroids. */
const align = (a: Pt[], b: Pt[], closed: boolean): Pt[] => {
  if (!closed) {
    const fwd = a.reduce((s, p, i) => s + (p[0] - b[i][0]) ** 2 + (p[1] - b[i][1]) ** 2, 0);
    const rb = [...b].reverse();
    const rev = a.reduce((s, p, i) => s + (p[0] - rb[i][0]) ** 2 + (p[1] - rb[i][1]) ** 2, 0);
    return rev < fwd ? rb : b;
  }
  const bb = Math.sign(signedArea(b)) === Math.sign(signedArea(a)) ? b : [...b].reverse();
  const ca = centroid(a);
  const cb = centroid(bb);
  const n = a.length;
  let best = 0;
  let bestCost = Infinity;
  for (let s = 0; s < n; s++) {
    let cost = 0;
    for (let i = 0; i < n && cost < bestCost; i++) {
      const q = bb[(i + s) % n];
      cost += (a[i][0] - ca[0] - (q[0] - cb[0])) ** 2 + (a[i][1] - ca[1] - (q[1] - cb[1])) ** 2;
    }
    if (cost < bestCost) {
      bestCost = cost;
      best = s;
    }
  }
  return a.map((_, i) => bb[(i + best) % n]);
};

const pairCache = new Map<string, Pair[]>();

/** Contour pairs for morphing `from` into `to`; unmatched contours grow out of / shrink into the other shape's largest contour. */
export const prepareMorph = (from: string, to: string, samples = 160): Pair[] => {
  const key = `${samples}|${from}|${to}`;
  const hit = pairCache.get(key);
  if (hit) return hit;
  const ca = contours(from, samples);
  const cb = contours(to, samples);
  // Paths may be drawn with either winding: the largest contour's sign means solid, the opposite a hole.
  const solidSign = Math.sign(signedArea([...ca, ...cb].sort((p, q) => q.size - p.size)[0]?.pts ?? [])) || 1;
  const fix = (cs: Contour[]) => cs.map((c) => ({...c, hole: c.closed && Math.sign(signedArea(c.pts)) === -solidSign}));
  const A = fix(ca).sort((p, q) => q.size - p.size);
  const B = fix(cb).sort((p, q) => q.size - p.size);
  if (!A.length || !B.length) {
    log('warn', 'Morph', 'a morph shape has no contours', {from: from.slice(0, 80), to: to.slice(0, 80)});
    return [];
  }
  if (A.length !== B.length) log('debug', 'Morph', 'contour counts differ; extras split from or merge into the main contour', {from: A.length, to: B.length});
  const pairs: Pair[] = [];
  // Solids pair with solids and holes with holes, largest first, so a hole never turns into a solid.
  for (const hole of [false, true]) {
    const As = A.filter((c) => c.hole === hole);
    const Bs = B.filter((c) => c.hole === hole);
    for (let i = 0; i < Math.max(As.length, Bs.length); i++) {
      const a = As[i];
      const b = Bs[i];
      if (a && b) pairs.push({a: a.pts, b: align(a.pts, b.pts, a.closed && b.closed), closed: a.closed || b.closed});
      // Unmatched contours split off from / merge into the main body of the other shape.
      else if (a) pairs.push({a: a.pts, b: a.pts.map(() => centroid(B[0].pts)), closed: a.closed});
      else if (b) pairs.push({a: b.pts.map(() => centroid(A[0].pts)), b: b.pts, closed: b.closed});
    }
  }
  if (pairCache.size > 200) pairCache.clear();
  pairCache.set(key, pairs);
  return pairs;
};

/** The in-between path at t ∈ [0, 1]. Pure: same inputs, same path. */
export const morphPath = (from: string, to: string, t: number, samples = 160): string => {
  const u = Math.min(1, Math.max(0, t));
  return prepareMorph(from, to, samples)
    .map(({a, b, closed}) => pointsToPath(a.map((p, i) => [p[0] + (b[i][0] - p[0]) * u, p[1] + (b[i][1] - p[1]) * u]), closed))
    .join(' ');
};

/** Simple closed shapes as path strings, for morph targets. */
export const shapes = {
  circle: (cx: number, cy: number, r: number) => `M${cx + r},${cy} A${r},${r} 0 1 1 ${cx - r},${cy} A${r},${r} 0 1 1 ${cx + r},${cy} Z`,
  rect: (x: number, y: number, w: number, h: number, r = 0) => {
    const k = Math.min(r, w / 2, h / 2);
    return k
      ? `M${x + k},${y} H${x + w - k} A${k},${k} 0 0 1 ${x + w},${y + k} V${y + h - k} A${k},${k} 0 0 1 ${x + w - k},${y + h} H${x + k} A${k},${k} 0 0 1 ${x},${y + h - k} V${y + k} A${k},${k} 0 0 1 ${x + k},${y} Z`
      : `M${x},${y} H${x + w} V${y + h} H${x} Z`;
  },
  /** Regular polygon with `n` corners, the first pointing up (rotated by `rot` degrees). */
  polygon: (cx: number, cy: number, r: number, n: number, rot = 0) =>
    Array.from({length: n}, (_, i) => {
      const a = ((rot - 90 + (360 * i) / n) * Math.PI) / 180;
      return `${i ? 'L' : 'M'}${(cx + r * Math.cos(a)).toFixed(1)},${(cy + r * Math.sin(a)).toFixed(1)}`;
    }).join('') + 'Z',
  star: (cx: number, cy: number, r: number, inner: number, n = 5) =>
    Array.from({length: 2 * n}, (_, i) => {
      const a = ((-90 + (180 * i) / n) * Math.PI) / 180;
      const rr = i % 2 ? inner : r;
      return `${i ? 'L' : 'M'}${(cx + rr * Math.cos(a)).toFixed(1)},${(cy + rr * Math.sin(a)).toFixed(1)}`;
    }).join('') + 'Z',
  /** Upward arrow in a w×h box with its top-left at (x, y). */
  arrowUp: (x: number, y: number, w: number, h: number) => {
    const s = w * 0.36;
    const head = h * 0.42;
    return `M${x + w / 2},${y} L${x + w},${y + head} H${x + w / 2 + s / 2} V${y + h} H${x + w / 2 - s / 2} V${y + head} H${x} Z`;
  },
  /**
   * Bar chart standing on a baseline at y, `values` in [0, 1] of height h. The bars are joined by a
   * thin plinth into one contour, so a single shape can morph into the chart without splitting.
   */
  bars: (x: number, y: number, w: number, h: number, values: number[], gap = 0.3, plinth = 10) => {
    const bw = w / (values.length + (values.length - 1) * gap);
    let d = `M${x},${y}`;
    values.forEach((v, i) => {
      const x0 = x + i * bw * (1 + gap);
      d += ` V${y - Math.max(v * h, plinth)} H${x0 + bw} V${y - plinth}`;
      if (i < values.length - 1) d += ` H${x0 + bw * (1 + gap)}`;
    });
    return `${d.replace(/ V[-\d.]+$/, '')} V${y} Z`;
  },
};

export type MorphKey = {
  /** Frame the morph into this shape begins (the first key's shape is shown from the start). */
  at: number;
  d: string;
  fill?: string;
};

export const Morph: React.FC<{
  keys: MorphKey[];
  /** Morph length in frames (default the style's medium duration). */
  len?: number;
  fill?: string;
  /** Outline colour; omit for a flat filled shape. */
  stroke?: string;
  strokeWidth?: keyof typeof W;
  samples?: number;
  /** Entrance frame: the first shape fades in over the style's short duration. */
  start?: number;
  opacity?: number;
}> = ({keys, len, fill, stroke, strokeWidth = 'base', samples = 160, start, opacity = 1}) => {
  const frame = useCurrentFrame();
  const {px, dur} = useUnits();
  const look = useLook();
  if (!keys.length) {
    log('warn', 'Morph', 'Morph needs at least one key');
    return null;
  }
  const L = len ?? dur('medium');
  const ks = [...keys].sort((a, b) => a.at - b.at);
  let i = 0;
  while (i + 1 < ks.length && frame >= ks[i + 1].at) i++;
  // cur is the latest key whose morph has begun; prev is the shape it is morphing away from.
  const cur = ks[i];
  const prev = i > 0 ? ks[i - 1] : null;
  const t = prev ? prog(frame, cur.at, L, EASE.standard) : 1;
  const base = fill ?? look.figure;
  const d = prev && t < 1 ? morphPath(prev.d, cur.d, t, samples) : cur.d;
  const c = prev && t < 1 ? ramp([prev.fill ?? base, cur.fill ?? base], t) : cur.fill ?? base;
  const fade = start === undefined ? 1 : prog(frame, start, dur('short'), EASE.enter);
  if (fade <= 0) return null;
  return (
    <path
      d={d}
      fill={stroke && !fill && !cur.fill ? 'none' : c}
      stroke={stroke}
      strokeWidth={stroke ? px(W[strokeWidth]) : undefined}
      strokeLinejoin="round"
      fillRule="nonzero"
      opacity={fade * opacity}
    />
  );
};
