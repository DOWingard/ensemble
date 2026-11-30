// Shapes are closed (or open) polylines in card coordinates: centimetres, x right, y down. Curves
// are sampled densely enough to look smooth; the pen adds the look's edge wobble (an irregular
// outline) when a shape is filled as a piece. Shapes are immutable: transforms return a new shape, so a shape built
// once at module level can be reused every frame.

import {hash, noise1, rng} from './rand';
import {ctx2d} from './canvas';

export type Pt = [number, number];

const RAD = Math.PI / 180;
const probe: {ctx: CanvasRenderingContext2D | null} = {ctx: null};
function probeCtx(): CanvasRenderingContext2D {
  if (!probe.ctx) probe.ctx = ctx2d(document.createElement('canvas'));
  return probe.ctx;
}

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
}

const scatterCache = new Map<string, Pt[]>();

export class Shape {
  private paths = new Map<number, Path2D>();
  private box?: Box;

  constructor(
    readonly contours: Pt[][],
    readonly closed = true,
  ) {}

  /** Path for drawing. `wobble` > 0 makes the outline irregular (cm), stable for a given geometry. */
  path(wobble = 0): Path2D {
    const key = Math.round(wobble * 1000);
    const hit = this.paths.get(key);
    if (hit) return hit;
    const b = this.bbox();
    const amp = Math.min(wobble, 0.035 * Math.min(b.w, b.h));
    const p = new Path2D();
    this.contours.forEach((c, ci) => {
      const pts = amp > 0 && c.length > 2 ? wobbled(c, amp, hash(`${ci}:${c.length}:${c[0][0].toFixed(2)}:${c[0][1].toFixed(2)}`), this.closed) : c;
      pts.forEach(([x, y], i) => (i ? p.lineTo(x, y) : p.moveTo(x, y)));
      if (this.closed) p.closePath();
    });
    this.paths.set(key, p);
    return p;
  }

  bbox(): Box {
    if (this.box) return this.box;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const c of this.contours)
      for (const [x, y] of c) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    this.box = {x0, y0, x1, y1, w: x1 - x0, h: y1 - y0, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2};
    return this.box;
  }

  private map(f: (p: Pt) => Pt): Shape {
    return new Shape(
      this.contours.map((c) => c.map(f)),
      this.closed,
    );
  }

  move(dx: number, dy: number): Shape {
    return this.map(([x, y]) => [x + dx, y + dy]);
  }

  scale(sx: number, sy = sx, cx = 0, cy = 0): Shape {
    return this.map(([x, y]) => [cx + (x - cx) * sx, cy + (y - cy) * sy]);
  }

  /** Rotate by degrees (clockwise on screen, since y points down) about (cx, cy). */
  rot(deg: number, cx = 0, cy = 0): Shape {
    const c = Math.cos(deg * RAD);
    const s = Math.sin(deg * RAD);
    return this.map(([x, y]) => [cx + (x - cx) * c - (y - cy) * s, cy + (x - cx) * s + (y - cy) * c]);
  }

  flipX(cx = 0): Shape {
    return this.map(([x, y]) => [2 * cx - x, y]);
  }

  /** Displace every point along its normal by smooth noise: lumpy, organic outlines. */
  wobble(amp: number, wavelength: number, seed: string | number = 1): Shape {
    return new Shape(
      this.contours.map((c, i) => wobbled(c, amp, hash(`${seed}:${i}`), this.closed, wavelength)),
      this.closed,
    );
  }

  /** Both shapes as one. With the even-odd fill rule a contour inside another cuts a hole. */
  plus(...others: Shape[]): Shape {
    return new Shape([...this.contours, ...others.flatMap((o) => o.contours)], this.closed);
  }

  contains(x: number, y: number): boolean {
    return probeCtx().isPointInPath(this.path(0), x, y, 'evenodd');
  }

  /** Points spread evenly inside the shape, about `spacing` apart, kept `margin` away from the edge. */
  scatter(spacing: number, seed: string | number = 1, margin = 0): Pt[] {
    const b = this.bbox();
    // Rigs rebuild their shapes every exposure; identical geometry reuses the earlier result.
    const c0 = this.contours[0] ?? [];
    const key = `${this.contours.length}:${c0.length}:${b.x0.toFixed(3)}:${b.y0.toFixed(3)}:${b.w.toFixed(3)}:${b.h.toFixed(3)}:${c0[Math.floor(c0.length / 3)]?.join(',')}:${spacing}:${seed}:${margin}`;
    const hit = scatterCache.get(key);
    if (hit) return hit;
    const pts = this.scatterUncached(b, spacing, seed, margin);
    if (scatterCache.size > 4000) scatterCache.clear();
    scatterCache.set(key, pts);
    return pts;
  }

  private scatterUncached(b: Box, spacing: number, seed: string | number, margin: number): Pt[] {
    const r = rng(seed);
    const out: Pt[] = [];
    const dy = spacing * 0.866;
    let row = 0;
    for (let y = b.y0; y <= b.y1; y += dy, row++) {
      for (let x = b.x0 + (row % 2 ? spacing / 2 : 0); x <= b.x1; x += spacing) {
        const px = x + (r() - 0.5) * spacing * 0.7;
        const py = y + (r() - 0.5) * spacing * 0.7;
        if (!this.contains(px, py)) continue;
        if (margin > 0 && !(this.contains(px + margin, py) && this.contains(px - margin, py) && this.contains(px, py + margin) && this.contains(px, py - margin))) continue;
        out.push([px, py]);
      }
    }
    return out;
  }

  /** Point and unit tangent at fraction u (0…1) along the first contour. */
  at(u: number): {p: Pt; tan: Pt} {
    const c = this.contours[0];
    const pts = this.closed ? [...c, c[0]] : c;
    const lens = [0];
    for (let i = 1; i < pts.length; i++) lens.push(lens[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    const target = Math.max(0, Math.min(1, u)) * lens[lens.length - 1];
    let i = 1;
    while (i < pts.length - 1 && lens[i] < target) i++;
    const seg = lens[i] - lens[i - 1] || 1;
    const f = (target - lens[i - 1]) / seg;
    const dx = pts[i][0] - pts[i - 1][0];
    const dy = pts[i][1] - pts[i - 1][1];
    const d = Math.hypot(dx, dy) || 1;
    return {p: [pts[i - 1][0] + dx * f, pts[i - 1][1] + dy * f], tan: [dx / d, dy / d]};
  }
}

function wobbled(c: Pt[], amp: number, seed: number, closed: boolean, wavelength = 6): Pt[] {
  const n = c.length;
  let s = 0;
  const out: Pt[] = [];
  for (let i = 0; i < n; i++) {
    const a = c[(i - 1 + n) % n];
    const b = c[(i + 1) % n];
    const p = c[i];
    let tx = b[0] - a[0];
    let ty = b[1] - a[1];
    if (!closed && i === 0) {
      tx = b[0] - p[0];
      ty = b[1] - p[1];
    } else if (!closed && i === n - 1) {
      tx = p[0] - a[0];
      ty = p[1] - a[1];
    }
    const d = Math.hypot(tx, ty) || 1;
    if (i > 0) s += Math.hypot(p[0] - c[i - 1][0], p[1] - c[i - 1][1]);
    const k = amp * (noise1(s / wavelength, seed) + 0.35 * noise1(s / (wavelength * 0.23), seed + 7));
    out.push([p[0] - (ty / d) * k, p[1] + (tx / d) * k]);
  }
  return out;
}

const segs = (len: number, step = 0.6) => Math.max(10, Math.min(260, Math.ceil(len / step)));

function catmull(pts: Pt[], closed: boolean, tension: number, step = 0.6): Pt[] {
  const n = pts.length;
  if (n < 3) return pts.slice();
  const out: Pt[] = [];
  const get = (i: number): Pt => (closed ? pts[((i % n) + n) % n] : pts[Math.max(0, Math.min(n - 1, i))]);
  const last = closed ? n : n - 1;
  for (let i = 0; i < last; i++) {
    const p0 = get(i - 1);
    const p1 = get(i);
    const p2 = get(i + 1);
    const p3 = get(i + 2);
    const k = Math.max(3, Math.min(48, Math.ceil(Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) / step)));
    for (let j = 0; j < k; j++) {
      const t = j / k;
      const t2 = t * t;
      const t3 = t2 * t;
      const m1x = (p2[0] - p0[0]) * tension;
      const m1y = (p2[1] - p0[1]) * tension;
      const m2x = (p3[0] - p1[0]) * tension;
      const m2y = (p3[1] - p1[1]) * tension;
      const h1 = 2 * t3 - 3 * t2 + 1;
      const h2 = t3 - 2 * t2 + t;
      const h3 = -2 * t3 + 3 * t2;
      const h4 = t3 - t2;
      out.push([h1 * p1[0] + h2 * m1x + h3 * p2[0] + h4 * m2x, h1 * p1[1] + h2 * m1y + h3 * p2[1] + h4 * m2y]);
    }
  }
  if (!closed) out.push(pts[n - 1]);
  return out;
}

/** Shape builders. All lengths in centimetres, angles in degrees, y down. */
export const S = {
  poly(pts: Pt[]): Shape {
    return new Shape([pts.map((p) => [p[0], p[1]] as Pt)]);
  },

  rect(x: number, y: number, w: number, h: number): Shape {
    return S.poly([
      [x, y],
      [x + w, y],
      [x + w, y + h],
      [x, y + h],
    ]);
  },

  /** Rounded rectangle; r is one radius or [topLeft, topRight, bottomRight, bottomLeft]. */
  rrect(x: number, y: number, w: number, h: number, r: number | [number, number, number, number]): Shape {
    const rr = (typeof r === 'number' ? [r, r, r, r] : r).map((v) => Math.max(0, Math.min(v, w / 2, h / 2)));
    const pts: Pt[] = [];
    const corner = (cx: number, cy: number, rad: number, a0: number) => {
      if (rad <= 0) {
        pts.push([cx, cy]);
        return;
      }
      const k = Math.max(4, Math.ceil((rad * Math.PI) / 2 / 0.5));
      for (let i = 0; i <= k; i++) {
        const a = (a0 + (90 * i) / k) * RAD;
        pts.push([cx + Math.cos(a) * rad, cy + Math.sin(a) * rad]);
      }
    };
    corner(x + rr[0], y + rr[0], rr[0], 180);
    corner(x + w - rr[1], y + rr[1], rr[1], 270);
    corner(x + w - rr[2], y + h - rr[2], rr[2], 0);
    corner(x + rr[3], y + h - rr[3], rr[3], 90);
    return new Shape([pts]);
  },

  circle(cx: number, cy: number, r: number): Shape {
    return S.ellipse(cx, cy, r, r);
  },

  ellipse(cx: number, cy: number, rx: number, ry: number, rotDeg = 0): Shape {
    const n = segs(Math.PI * (rx + ry));
    const pts: Pt[] = [];
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      pts.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]);
    }
    const s = new Shape([pts]);
    return rotDeg ? s.rot(rotDeg, cx, cy) : s;
  },

  /** Smooth closed outline through the given points (Catmull-Rom). The main tool for organic shapes. */
  smooth(pts: Pt[], tension = 0.5): Shape {
    return new Shape([catmull(pts, true, tension)]);
  },

  /** Open polyline, for pen lines. */
  line(pts: Pt[]): Shape {
    return new Shape([pts.map((p) => [p[0], p[1]] as Pt)], false);
  },

  /** Smooth open curve through the given points, for pen lines. */
  curve(pts: Pt[], tension = 0.5): Shape {
    return new Shape([catmull(pts, false, tension)], false);
  },

  /** Lumpy round blob: radius varies by ±amp (fraction) over `lumps` bumps. */
  blob(cx: number, cy: number, r: number, seed: string | number = 1, o: {lumps?: number; amp?: number; sx?: number; sy?: number} = {}): Shape {
    const lumps = o.lumps ?? 5;
    const amp = o.amp ?? 0.16;
    const n = segs(2 * Math.PI * r);
    const s = hash(seed);
    const pts: Pt[] = [];
    for (let i = 0; i < n; i++) {
      const u = i / n;
      const a = u * Math.PI * 2;
      // Blend two noise lookups so the outline closes without a seam.
      const w = u;
      const k = noise1(u * lumps, s) * (1 - w) + noise1((u - 1) * lumps, s) * w;
      const rad = r * (1 + amp * k);
      pts.push([cx + Math.cos(a) * rad * (o.sx ?? 1), cy + Math.sin(a) * rad * (o.sy ?? 1)]);
    }
    return new Shape([pts]);
  },

  /** A limb: a tapered capsule from (x1, y1) with radius r1 to (x2, y2) with radius r2. */
  capsule(x1: number, y1: number, x2: number, y2: number, r1: number, r2 = r1): Shape {
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const d = Math.hypot(x2 - x1, y2 - y1) || 1e-6;
    const off = Math.asin(Math.max(-1, Math.min(1, (r1 - r2) / d)));
    const pts: Pt[] = [];
    const arc = (cx: number, cy: number, r: number, a0: number, a1: number) => {
      const k = Math.max(5, Math.ceil((Math.abs(a1 - a0) * r) / 0.5));
      for (let i = 0; i <= k; i++) {
        const a = a0 + ((a1 - a0) * i) / k;
        pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
      }
    };
    arc(x1, y1, r1, ang + Math.PI / 2 + off, ang + (3 * Math.PI) / 2 - off);
    arc(x2, y2, r2, ang - Math.PI / 2 - off, ang + Math.PI / 2 + off);
    return new Shape([pts]);
  },

  /** Ring sector between radii r0 and r1 from angle a0 to a1 (degrees, 0 = +x, clockwise on screen). */
  sector(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number): Shape {
    const k = Math.max(6, Math.ceil((Math.abs(a1 - a0) * RAD * r1) / 0.5));
    const pts: Pt[] = [];
    for (let i = 0; i <= k; i++) {
      const a = (a0 + ((a1 - a0) * i) / k) * RAD;
      pts.push([cx + Math.cos(a) * r1, cy + Math.sin(a) * r1]);
    }
    if (r0 <= 0) pts.push([cx, cy]);
    else
      for (let i = k; i >= 0; i--) {
        const a = (a0 + ((a1 - a0) * i) / k) * RAD;
        pts.push([cx + Math.cos(a) * r0, cy + Math.sin(a) * r0]);
      }
    return new Shape([pts]);
  },

  star(cx: number, cy: number, rOuter: number, rInner: number, points: number, rotDeg = -90): Shape {
    const pts: Pt[] = [];
    for (let i = 0; i < points * 2; i++) {
      const a = rotDeg * RAD + (i * Math.PI) / points;
      const r = i % 2 ? rInner : rOuter;
      pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
    }
    return new Shape([pts]);
  },

  /**
   * A strip following a centre line: cords, tails, straps, tentacles. `width` is a number
   * or a function of u (0 at the start, 1 at the end). Set `smooth` to curve through the points.
   */
  ribbon(pts: Pt[], width: number | ((u: number) => number), o: {smooth?: boolean; round?: boolean} = {}): Shape {
    const line = o.smooth === false ? pts : catmull(pts, false, 0.5);
    const n = line.length;
    const lens = [0];
    for (let i = 1; i < n; i++) lens.push(lens[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]));
    const total = lens[n - 1] || 1;
    const left: Pt[] = [];
    const right: Pt[] = [];
    for (let i = 0; i < n; i++) {
      const a = line[Math.max(0, i - 1)];
      const b = line[Math.min(n - 1, i + 1)];
      const d = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      const nx = -(b[1] - a[1]) / d;
      const ny = (b[0] - a[0]) / d;
      const w = (typeof width === 'number' ? width : width(lens[i] / total)) / 2;
      left.push([line[i][0] + nx * w, line[i][1] + ny * w]);
      right.push([line[i][0] - nx * w, line[i][1] - ny * w]);
    }
    const out: Pt[] = [...left];
    if (o.round !== false) {
      const w = (typeof width === 'number' ? width : width(1)) / 2;
      const a = line[n - 2] ?? line[0];
      const e = line[n - 1];
      const ang = Math.atan2(e[1] - a[1], e[0] - a[0]);
      for (let i = 1; i < 6; i++) {
        const t = ang + Math.PI / 2 - (Math.PI * i) / 6;
        out.push([e[0] + Math.cos(t) * w, e[1] + Math.sin(t) * w]);
      }
    }
    out.push(...right.reverse());
    return new Shape([out]);
  },

  /** A shape from SVG path data (`d` attribute), sampled every `step` cm. One contour per subpath. */
  svg(d: string, step = 0.5): Shape {
    const ns = 'http://www.w3.org/2000/svg';
    const contours: Pt[][] = [];
    for (const sub of d.split(/(?=[Mm])/).filter((s) => s.trim())) {
      const el = document.createElementNS(ns, 'path');
      el.setAttribute('d', sub.trim().replace(/^m/, 'M'));
      const len = el.getTotalLength();
      const n = Math.max(4, Math.min(600, Math.ceil(len / step)));
      const pts: Pt[] = [];
      for (let i = 0; i < n; i++) {
        const p = el.getPointAtLength((i / n) * len);
        pts.push([p.x, p.y]);
      }
      contours.push(pts);
    }
    return new Shape(contours);
  },
};
