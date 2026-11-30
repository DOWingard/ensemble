// Sphere geometry for the orthographic globe: lat/lon vectors, the view rotation, projection,
// great circles, and clipping of land polygons to the visible hemisphere. Pure functions.
//
// View coordinates: X east (screen right), Y north (screen up), Z toward the viewer. A point is on
// the visible hemisphere when Z > 0. Screen projection of a unit-sphere point is (cx + r·X, cy − r·Y).
import {log} from './log';

export type V3 = [number, number, number];
export type LatLon = {lat: number; lon: number};
export type Pt = [number, number];

const RAD = Math.PI / 180;
const TAU = 2 * Math.PI;

/** Unit vector of a lat/lon in degrees (x toward lon 0 on the equator, z toward the north pole). */
export const toVec = (lat: number, lon: number): V3 => {
  const p = lat * RAD, l = lon * RAD;
  return [Math.cos(p) * Math.cos(l), Math.cos(p) * Math.sin(l), Math.sin(p)];
};

export const toLatLon = ([x, y, z]: V3): LatLon => ({lat: Math.asin(Math.max(-1, Math.min(1, z))) / RAD, lon: Math.atan2(y, x) / RAD});

/** The rotation that puts (lat, lon) at the centre of the disc, north up. */
export type View = {lon: number; lat: number; rotate: (v: V3) => V3};

export const makeView = (lon: number, lat: number): View => {
  const cl = Math.cos(-lon * RAD), sl = Math.sin(-lon * RAD);
  const cp = Math.cos(lat * RAD), sp = Math.sin(lat * RAD);
  return {
    lon,
    lat,
    rotate: ([x, y, z]) => {
      const x1 = x * cl - y * sl;
      const y1 = x * sl + y * cl;
      return [y1, -x1 * sp + z * cp, x1 * cp + z * sp];
    },
  };
};

/** Angle between two locations, radians. */
export const angularDistance = (a: LatLon, b: LatLon) => {
  const u = toVec(a.lat, a.lon), v = toVec(b.lat, b.lon);
  const c: V3 = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  return Math.atan2(Math.hypot(c[0], c[1], c[2]), u[0] * v[0] + u[1] * v[1] + u[2] * v[2]);
};

/** Spherical linear interpolation between unit vectors (t ∈ [0, 1]). */
export const slerp = (a: V3, b: V3, t: number): V3 => {
  const d = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
  const w = Math.acos(d);
  if (w < 1e-9) return a;
  const s = Math.sin(w), f0 = Math.sin((1 - t) * w) / s, f1 = Math.sin(t * w) / s;
  return [a[0] * f0 + b[0] * f1, a[1] * f0 + b[1] * f1, a[2] * f0 + b[2] * f1];
};

/** n + 1 points along the great circle from a to b. */
export const greatCircle = (a: LatLon, b: LatLon, n = 64): LatLon[] => {
  const u = toVec(a.lat, a.lon), v = toVec(b.lat, b.lon);
  return Array.from({length: n + 1}, (_, i) => toLatLon(slerp(u, v, i / n)));
};

export type Projected = {x: number; y: number; z: number; visible: boolean};

/**
 * Orthographic projection of a location onto a disc of radius r centred at (cx, cy), `alt` above the
 * surface as a fraction of r. Visible when in front of the globe or outside its silhouette.
 */
export const orthoProject = (view: View, lat: number, lon: number, cx: number, cy: number, r: number, alt = 0): Projected => {
  const [X, Y, Z] = view.rotate(toVec(lat, lon));
  const k = 1 + alt;
  const x = X * k, y = Y * k;
  return {x: cx + r * x, y: cy - r * y, z: Z, visible: Z > 0 || x * x + y * y > 1};
};

// ---- clipping to the visible hemisphere ----

const crossing = (a: V3, b: V3): Pt => {
  const t = a[2] / (a[2] - b[2]);
  const x = a[0] + t * (b[0] - a[0]), y = a[1] + t * (b[1] - a[1]);
  const n = Math.hypot(x, y) || 1;
  return [x / n, y / n];
};
const ccw = (from: number, to: number) => (((to - from) % TAU) + TAU) % TAU;
const ARC_STEP = 3 * RAD;
const arc = (from: number, delta: number, out: Pt[]) => {
  const n = Math.ceil(delta / ARC_STEP);
  for (let i = 1; i < n; i++) {
    const a = from + (delta * i) / n;
    out.push([Math.cos(a), Math.sin(a)]);
  }
};

type Frag = {pts: Pt[]; entry: number; exit: number; used: boolean};

/**
 * Clips one polygon (outer ring + holes, rotated into view coordinates) to the visible hemisphere.
 * Rings follow the convention "inside on the left, seen from outside", so a visible fragment that
 * leaves the hemisphere continues counter-clockwise along the horizon to the next entry point.
 * Returns closed loops in unit-disc coordinates (x right, y up).
 */
export const clipPolygon = (rings: V3[][]): Pt[][] => {
  const loops: Pt[][] = [];
  const frags: Frag[] = [];
  for (const ring of rings) {
    const n = ring.length;
    if (n < 3) continue;
    let start = -1;
    let anyVis = false, anyHid = false;
    for (let i = 0; i < n; i++) {
      const v = ring[i][2] > 0;
      if (v) anyVis = true;
      else anyHid = true;
      if (start < 0 && !v && ring[(i + 1) % n][2] > 0) start = i;
    }
    if (!anyHid) {
      loops.push(ring.map((p) => [p[0], p[1]]));
      continue;
    }
    if (!anyVis || start < 0) continue;
    let cur: Frag | null = null;
    for (let j = 0; j < n; j++) {
      const a = ring[(start + j) % n], b = ring[(start + j + 1) % n];
      const va = a[2] > 0, vb = b[2] > 0;
      if (!va && vb) {
        const c = crossing(a, b);
        cur = {pts: [c, [b[0], b[1]]], entry: Math.atan2(c[1], c[0]), exit: 0, used: false};
      } else if (va && vb) {
        cur?.pts.push([b[0], b[1]]);
      } else if (va && !vb && cur) {
        const c = crossing(a, b);
        cur.pts.push(c);
        cur.exit = Math.atan2(c[1], c[0]);
        frags.push(cur);
        cur = null;
      }
    }
  }
  for (const first of frags) {
    if (first.used) continue;
    const loop: Pt[] = [];
    let g = first;
    for (let guard = 0; guard <= frags.length; guard++) {
      g.used = true;
      loop.push(...g.pts);
      let best: Frag | null = null;
      let bestD = Infinity;
      for (const h of frags) {
        if (h.used && h !== first) continue;
        const d = ccw(g.exit, h.entry);
        if (d < bestD) (bestD = d), (best = h);
      }
      if (!best) {
        log('warn', 'geo', 'horizon rejoin found no entry point; loop left open', {fragments: frags.length});
        break;
      }
      arc(g.exit, bestD, loop);
      if (best === first) break;
      g = best;
    }
    loops.push(loop);
  }
  return loops;
};

/** Visible runs of an open polyline (view coordinates), each in unit-disc coordinates. */
export const clipPolyline = (line: V3[]): Pt[][] => {
  const runs: Pt[][] = [];
  let cur: Pt[] | null = null;
  for (let i = 0; i < line.length; i++) {
    const p = line[i];
    const v = p[2] > 0;
    if (v) {
      if (!cur) {
        cur = [];
        if (i > 0) cur.push(crossing(line[i - 1], p));
        runs.push(cur);
      }
      cur.push([p[0], p[1]]);
    } else if (cur) {
      cur.push(crossing(line[i - 1], p));
      cur = null;
    }
  }
  return runs;
};

/** Parses baked land (polygons → rings → flat lon/lat) into unit vectors once. */
export const landVectors = (land: number[][][]): V3[][][] =>
  land.map((poly) =>
    poly.map((flat) => {
      if (flat.length < 6 || flat.length % 2) log('warn', 'geo', 'malformed land ring', {values: flat.length});
      const ring: V3[] = [];
      for (let i = 0; i + 1 < flat.length; i += 2) ring.push(toVec(flat[i + 1], flat[i]));
      return ring;
    }),
  );

/** Loops in unit-disc coordinates → an SVG path on a disc of radius r at (cx, cy). */
export const loopsToPath = (loops: Pt[][], cx: number, cy: number, r: number, close = true) =>
  loops
    .filter((l) => l.length > 1)
    .map((l) => l.map(([x, y], i) => `${i ? 'L' : 'M'}${(cx + r * x).toFixed(1)},${(cy - r * y).toFixed(1)}`).join('') + (close ? 'Z' : ''))
    .join('');
