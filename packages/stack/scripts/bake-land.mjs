// Bakes a low-poly land outline for the Globe primitive into src/lib/land.ts.
// Usage: node scripts/bake-land.mjs <land-topojson> [outFile=src/lib/land.ts] [toleranceDeg=0.3] [minAreaKm2=9000]
//   <land-topojson> is a world-atlas land file (e.g. land-110m.json from the `world-atlas` npm package,
//   Natural Earth data, public domain). The package is not a dependency: point the script at any copy.
// Steps: decode the TopoJSON arcs, drop islands below minAreaKm2, simplify each ring
// (Douglas–Peucker on the unit sphere), orient rings so the land lies to the left when walking a
// ring as seen from outside the sphere (holes the other way), densify so no edge spans more than
// 2.5° (straight chords then stay close to great circles), and round to 0.1°.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const log = (level, message, extra = {}, error) => {
  const entry = {timestamp: new Date().toISOString(), level, context: 'bake-land', message, ...extra};
  if (error) Object.assign(entry, {error: error.message ?? String(error), stack: error.stack});
  (level === 'error' ? console.error : console.log)(JSON.stringify(entry));
};

const [src, outArg, tolArg, areaArg] = process.argv.slice(2);
if (!src) {
  log('error', 'usage: node scripts/bake-land.mjs <land-topojson> [outFile] [toleranceDeg] [minAreaKm2]');
  process.exit(2);
}
const outFile = path.resolve(outArg ?? path.join(root, 'src/lib/land.ts'));
const TOL = (Number(tolArg ?? 0.3) * Math.PI) / 180;
const MIN_AREA = Number(areaArg ?? 9000);
const MAX_EDGE = (2.5 * Math.PI) / 180;
const EARTH_R = 6371;

const R = Math.PI / 180;
const vec = ([lon, lat]) => [Math.cos(lat * R) * Math.cos(lon * R), Math.cos(lat * R) * Math.sin(lon * R), Math.sin(lat * R)];
const lonlat = ([x, y, z]) => [Math.atan2(y, x) / R, Math.asin(Math.max(-1, Math.min(1, z))) / R];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => {
  const n = Math.hypot(a[0], a[1], a[2]);
  return [a[0] / n, a[1] / n, a[2] / n];
};
const angle = (a, b) => Math.atan2(Math.hypot(...cross(a, b)), dot(a, b));

/** Area to the left of a closed ring (unit vectors, last ≠ first), in steradians, in [0, 4π). */
const leftArea = (v) => {
  const ref = [0, 0, 1];
  let s = 0;
  for (let i = 0; i < v.length; i++) {
    const b = v[i], c = v[(i + 1) % v.length];
    s += 2 * Math.atan2(dot(ref, cross(b, c)), 1 + dot(ref, b) + dot(b, c) + dot(c, ref));
  }
  return ((s % (4 * Math.PI)) + 4 * Math.PI) % (4 * Math.PI);
};

/** Douglas–Peucker on the sphere: distance of p from the great circle through a and b. */
const simplify = (pts, tol) => {
  if (pts.length < 4) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop();
    const n = cross(pts[i], pts[j]);
    const nl = Math.hypot(...n);
    let best = -1, bestD = 0;
    for (let k = i + 1; k < j; k++) {
      const d = nl < 1e-12 ? angle(pts[i], pts[k]) : Math.abs(Math.asin(Math.max(-1, Math.min(1, dot(pts[k], n) / nl))));
      if (d > bestD) (bestD = d), (best = k);
    }
    if (best >= 0 && bestD > tol) {
      keep[best] = 1;
      stack.push([i, best], [best, j]);
    }
  }
  return pts.filter((_, k) => keep[k]);
};

/** Simplify a closed ring: split at the point farthest from the first so both halves are open polylines. */
const simplifyRing = (ring, tol) => {
  let far = 0, farD = 0;
  ring.forEach((p, k) => {
    const d = angle(ring[0], p);
    if (d > farD) (farD = d), (far = k);
  });
  const a = simplify(ring.slice(0, far + 1), tol);
  const b = simplify([...ring.slice(far), ring[0]], tol);
  return [...a, ...b.slice(1, -1)];
};

const densify = (ring) => {
  const out = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    out.push(a);
    const w = angle(a, b);
    const n = Math.ceil(w / MAX_EDGE);
    for (let k = 1; k < n; k++) {
      const t = k / n;
      const s = Math.sin(w);
      const f0 = Math.sin((1 - t) * w) / s, f1 = Math.sin(t * w) / s;
      out.push(norm([a[0] * f0 + b[0] * f1, a[1] * f0 + b[1] * f1, a[2] * f0 + b[2] * f1]));
    }
  }
  return out;
};

const t0 = performance.now();
try {
  const topo = JSON.parse(fs.readFileSync(path.resolve(src), 'utf8'));
  const obj = topo.objects?.land;
  if (!obj || !topo.transform) throw new Error('expected a quantized TopoJSON with objects.land (world-atlas land-*.json)');
  const [sx, sy] = topo.transform.scale;
  const [tx, ty] = topo.transform.translate;
  const arcs = topo.arcs.map((a) => {
    let x = 0, y = 0;
    return a.map(([dx, dy]) => ((x += dx), (y += dy), [x * sx + tx, y * sy + ty]));
  });
  const decodeRing = (ids) => {
    const out = [];
    ids.forEach((i, k) => {
      const a = i < 0 ? arcs[~i].slice().reverse() : arcs[i];
      out.push(...(k ? a.slice(1) : a));
    });
    return out;
  };
  const geoms = obj.type === 'GeometryCollection' ? obj.geometries : [obj];
  const polygons = geoms.flatMap((g) => (g.type === 'MultiPolygon' ? g.arcs : g.type === 'Polygon' ? [g.arcs] : []));
  log('info', 'decoded', {polygons: polygons.length, points: arcs.reduce((n, a) => n + a.length, 0)});

  let dropped = 0, inPts = 0, outPts = 0;
  const baked = [];
  for (const poly of polygons) {
    const rings = poly.map((ids) => {
      const ll = decodeRing(ids);
      const v = ll.map(vec);
      if (v.length > 1 && angle(v[0], v[v.length - 1]) < 1e-9) v.pop();
      return v;
    });
    if (!rings.length || rings[0].length < 3) {
      log('warn', 'empty or degenerate polygon skipped', {rings: rings.length});
      continue;
    }
    const outerLeft = leftArea(rings[0]);
    const areaKm2 = Math.min(outerLeft, 4 * Math.PI - outerLeft) * EARTH_R * EARTH_R;
    inPts += rings.reduce((n, r) => n + r.length, 0);
    if (areaKm2 < MIN_AREA) {
      dropped++;
      continue;
    }
    const out = [];
    rings.forEach((ring, k) => {
      // Thin islands can collapse at the full tolerance; retry finer before giving up.
      let r = simplifyRing(ring, TOL);
      for (let k2 = 0; r.length < 4 && k2 < 3; k2++) r = simplifyRing(ring, TOL / 2 ** (k2 + 1));
      if (r.length < 3) {
        log('warn', 'ring collapsed during simplification; skipped', {hole: k > 0, areaKm2: Math.round(areaKm2)});
        return;
      }
      // Outer rings: land (the smaller side) on the left. Holes: the larger side on the left.
      const small = leftArea(r) < 2 * Math.PI;
      if (small !== (k === 0)) r = r.slice().reverse();
      r = densify(r);
      const flat = [];
      let prev = '';
      for (const p of r) {
        const [lon, lat] = lonlat(p).map((d) => Math.round(d * 10) / 10);
        const key = `${lon},${lat}`;
        if (key === prev) continue;
        prev = key;
        flat.push(lon === -0 ? 0 : lon, lat === -0 ? 0 : lat);
      }
      outPts += flat.length / 2;
      out.push(flat);
    });
    if (out.length) baked.push({areaKm2, rings: out});
  }
  baked.sort((a, b) => b.areaKm2 - a.areaKm2);

  const body = baked.map((p) => `  [${p.rings.map((r) => `[${r.join(',')}]`).join(',')}],`).join('\n');
  const ts = `// Generated by scripts/bake-land.mjs from Natural Earth land (public domain). Do not edit by hand.
// Polygons → rings → flat [lon, lat, lon, lat, …] in degrees. Land lies to the left of each outer
// ring as seen from outside the sphere; holes run the other way. Edges span at most 2.5°.
export const LAND: number[][][] = [
${body}
];
`;
  fs.writeFileSync(outFile, ts);
  log('info', 'land baked', {
    outFile,
    polygons: baked.length,
    dropped,
    pointsIn: inPts,
    pointsOut: outPts,
    bytes: Buffer.byteLength(ts),
    toleranceDeg: TOL / R,
    minAreaKm2: MIN_AREA,
    ms: Math.round(performance.now() - t0),
  });
} catch (error) {
  log('error', 'bake failed', {src}, error);
  process.exit(1);
}
