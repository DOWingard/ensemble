// SVG path geometry without the DOM: parse a path string (all commands, absolute and relative),
// flatten curves and arcs to polylines, measure arc length and resample evenly. Pure functions,
// so morphs and particle streams stay deterministic in preview and render alike.
import {log} from './log';

export type Pt = [number, number];
export type Subpath = {pts: Pt[]; closed: boolean};
export type Polyline = {pts: Pt[]; cum: number[]; length: number; closed: boolean};

const TOKEN = /[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g;
const ARITY: Record<string, number> = {M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0};

const steps = (approxLen: number) => Math.min(64, Math.max(4, Math.ceil(approxLen / 6)));
const dist = (a: Pt, b: Pt) => Math.hypot(b[0] - a[0], b[1] - a[1]);

const cubic = (out: Pt[], p0: Pt, p1: Pt, p2: Pt, p3: Pt) => {
  const n = steps(dist(p0, p1) + dist(p1, p2) + dist(p2, p3));
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const m = 1 - t;
    out.push([
      m * m * m * p0[0] + 3 * m * m * t * p1[0] + 3 * m * t * t * p2[0] + t * t * t * p3[0],
      m * m * m * p0[1] + 3 * m * m * t * p1[1] + 3 * m * t * t * p2[1] + t * t * t * p3[1],
    ]);
  }
};

const quad = (out: Pt[], p0: Pt, p1: Pt, p2: Pt) => {
  const n = steps(dist(p0, p1) + dist(p1, p2));
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const m = 1 - t;
    out.push([m * m * p0[0] + 2 * m * t * p1[0] + t * t * p2[0], m * m * p0[1] + 2 * m * t * p1[1] + t * t * p2[1]]);
  }
};

/** Elliptical arc by the endpoint-to-centre conversion of the SVG specification. */
const arc = (out: Pt[], p0: Pt, rx0: number, ry0: number, phiDeg: number, large: boolean, sweep: boolean, p1: Pt) => {
  let rx = Math.abs(rx0);
  let ry = Math.abs(ry0);
  if (!rx || !ry || (p0[0] === p1[0] && p0[1] === p1[1])) {
    out.push(p1);
    return;
  }
  const phi = (phiDeg * Math.PI) / 180;
  const cp = Math.cos(phi);
  const sp = Math.sin(phi);
  const dx = (p0[0] - p1[0]) / 2;
  const dy = (p0[1] - p1[1]) / 2;
  const x1 = cp * dx + sp * dy;
  const y1 = -sp * dx + cp * dy;
  const lam = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
  if (lam > 1) {
    rx *= Math.sqrt(lam);
    ry *= Math.sqrt(lam);
  }
  const num = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1;
  const den = rx * rx * y1 * y1 + ry * ry * x1 * x1;
  const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, num / den));
  const cx1 = (k * rx * y1) / ry;
  const cy1 = (-k * ry * x1) / rx;
  const cx = cp * cx1 - sp * cy1 + (p0[0] + p1[0]) / 2;
  const cy = sp * cx1 + cp * cy1 + (p0[1] + p1[1]) / 2;
  const ang = (ux: number, uy: number, vx: number, vy: number) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const t1 = ang(1, 0, (x1 - cx1) / rx, (y1 - cy1) / ry);
  let dt = ang((x1 - cx1) / rx, (y1 - cy1) / ry, (-x1 - cx1) / rx, (-y1 - cy1) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  if (sweep && dt < 0) dt += 2 * Math.PI;
  const n = steps(Math.abs(dt) * Math.max(rx, ry));
  for (let i = 1; i <= n; i++) {
    const t = t1 + (dt * i) / n;
    const x = rx * Math.cos(t);
    const y = ry * Math.sin(t);
    out.push([cp * x - sp * y + cx, sp * x + cp * y + cy]);
  }
};

const cache = new Map<string, Subpath[]>();

/** Parse an SVG path into flattened subpaths. Invalid input is logged and yields []. */
export const parsePath = (d: string): Subpath[] => {
  const hit = cache.get(d);
  if (hit) return hit;
  const tokens = d.match(TOKEN) ?? [];
  const subs: Subpath[] = [];
  let cur: Subpath | null = null;
  let pos: Pt = [0, 0];
  let start: Pt = [0, 0];
  let lastCtrl: Pt | null = null;
  let lastCmd = '';
  let i = 0;
  let cmd = '';
  const num = () => {
    const t = tokens[i++];
    const v = Number(t);
    if (t === undefined || Number.isNaN(v)) throw new Error(`expected a number at token ${i - 1}`);
    return v;
  };
  try {
    while (i < tokens.length) {
      if (/^[A-Za-z]$/.test(tokens[i])) cmd = tokens[i++];
      else if (!cmd) throw new Error('path must start with a command');
      const C = cmd.toUpperCase();
      const rel = cmd !== C;
      const ox = rel ? pos[0] : 0;
      const oy = rel ? pos[1] : 0;
      if (C === 'Z') {
        if (cur) {
          cur.closed = true;
          pos = start;
        }
        lastCtrl = null;
        lastCmd = 'Z';
        cmd = '';
        continue;
      }
      if (!(C in ARITY)) throw new Error(`unknown command ${cmd}`);
      if (C === 'M') {
        pos = [ox + num(), oy + num()];
        start = pos;
        cur = {pts: [pos], closed: false};
        subs.push(cur);
        cmd = rel ? 'l' : 'L'; // further pairs are implicit line-tos
        lastCtrl = null;
        lastCmd = 'M';
        continue;
      }
      if (!cur) {
        cur = {pts: [pos], closed: false};
        subs.push(cur);
      }
      const out = cur.pts;
      if (C === 'L') {
        pos = [ox + num(), oy + num()];
        out.push(pos);
        lastCtrl = null;
      } else if (C === 'H') {
        pos = [ox + num(), pos[1]];
        out.push(pos);
        lastCtrl = null;
      } else if (C === 'V') {
        pos = [pos[0], oy + num()];
        out.push(pos);
        lastCtrl = null;
      } else if (C === 'C' || C === 'S') {
        let c1: Pt;
        if (C === 'C') c1 = [ox + num(), oy + num()];
        else c1 = lastCtrl && (lastCmd === 'C' || lastCmd === 'S') ? [2 * pos[0] - lastCtrl[0], 2 * pos[1] - lastCtrl[1]] : pos;
        const c2: Pt = [ox + num(), oy + num()];
        const p: Pt = [ox + num(), oy + num()];
        cubic(out, pos, c1, c2, p);
        lastCtrl = c2;
        pos = p;
      } else if (C === 'Q' || C === 'T') {
        let c: Pt;
        if (C === 'Q') c = [ox + num(), oy + num()];
        else c = lastCtrl && (lastCmd === 'Q' || lastCmd === 'T') ? [2 * pos[0] - lastCtrl[0], 2 * pos[1] - lastCtrl[1]] : pos;
        const p: Pt = [ox + num(), oy + num()];
        quad(out, pos, c, p);
        lastCtrl = c;
        pos = p;
      } else if (C === 'A') {
        const rx = num();
        const ry = num();
        const rot = num();
        const large = num() !== 0;
        const sweep = num() !== 0;
        const p: Pt = [ox + num(), oy + num()];
        arc(out, pos, rx, ry, rot, large, sweep, p);
        lastCtrl = null;
        pos = p;
      }
      lastCmd = C;
    }
  } catch (e) {
    log('error', 'path', 'could not parse SVG path', {d: d.slice(0, 120)}, e);
    return [];
  }
  const result = subs.filter((s) => s.pts.length > 1);
  if (!result.length) log('warn', 'path', 'path has no drawable segments', {d: d.slice(0, 120)});
  if (cache.size > 500) cache.clear();
  cache.set(d, result);
  return result;
};

/** Polyline with cumulative arc length (closed ones include the closing segment). */
export const toPolyline = (pts: Pt[], closed = false): Polyline => {
  const p = closed && pts.length > 1 && dist(pts[0], pts[pts.length - 1]) > 1e-6 ? [...pts, pts[0]] : pts;
  const cum = [0];
  for (let k = 1; k < p.length; k++) cum.push(cum[k - 1] + dist(p[k - 1], p[k]));
  return {pts: p, cum, length: cum[cum.length - 1] ?? 0, closed};
};

/** Point and tangent angle (radians) at arc length s along a polyline (clamped). */
export const pointAt = (pl: Polyline, s: number): {p: Pt; angle: number} => {
  const {pts, cum} = pl;
  if (pts.length < 2) return {p: pts[0] ?? [0, 0], angle: 0};
  const t = Math.min(pl.length, Math.max(0, s));
  let lo = 0;
  let hi = cum.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= t) lo = mid;
    else hi = mid;
  }
  const a = pts[lo];
  const b = pts[hi];
  const seg = cum[hi] - cum[lo] || 1;
  const u = (t - cum[lo]) / seg;
  return {p: [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u], angle: Math.atan2(b[1] - a[1], b[0] - a[0])};
};

/** n points evenly spaced by arc length (closed: the last point does not repeat the first). */
export const resample = (pl: Polyline, n: number): Pt[] => {
  const count = Math.max(2, Math.round(n));
  const div = pl.closed ? count : count - 1;
  return Array.from({length: count}, (_, i) => pointAt(pl, (pl.length * i) / div).p);
};

/** Signed area (shoelace; positive = clockwise on screen, where y points down). */
export const signedArea = (pts: Pt[]) => {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    a += x1 * y2 - x2 * y1;
  }
  return a / 2;
};

export const centroid = (pts: Pt[]): Pt => {
  const n = pts.length || 1;
  return [pts.reduce((s, p) => s + p[0], 0) / n, pts.reduce((s, p) => s + p[1], 0) / n];
};

/** Path string from points. */
export const pointsToPath = (pts: Pt[], closed: boolean) =>
  pts.length ? `M${pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join('L')}${closed ? 'Z' : ''}` : '';

/** A path given as an SVG string or as a list of points, as one polyline (first subpath). */
export const asPolyline = (path: string | Pt[], ctx: string): Polyline | null => {
  if (Array.isArray(path)) {
    if (path.length < 2) {
      log('warn', ctx, 'path needs at least two points', {points: path.length});
      return null;
    }
    return toPolyline(path, false);
  }
  const subs = parsePath(path);
  if (!subs.length) return null;
  if (subs.length > 1) log('debug', ctx, 'path has several subpaths; using the first', {count: subs.length});
  return toPolyline(subs[0].pts, subs[0].closed);
};
