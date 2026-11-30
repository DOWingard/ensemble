// Smooth, faceless body-part geometry for the 3D figure, in units of the figure's height. Limbs
// are tapered capsules (two spheres joined by their common tangent cone), so neighbouring parts
// meet in rounded joints; the torso halves are lathed from hand-drawn profiles and flattened
// front to back. Every part hangs from its joint at the origin along −y (feet point along +z).
import * as THREE from 'three';
import {mergeGeometries} from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import {BONE, type PartId} from './rig';

export type Detail = 'high' | 'low';

const SEG: Record<Detail, {radial: number; cap: number; lathe: number}> = {
  high: {radial: 20, cap: 6, lathe: 40},
  low: {radial: 10, cap: 3, lathe: 16},
};

/** Capsule from radius r1 at the origin to radius r2 at y = −len, smooth along the tangent cone. */
export const taper = (r1: number, r2: number, len: number, detail: Detail = 'high') => {
  const {radial, cap} = SEG[detail];
  const beta = -Math.asin(Math.max(-0.99, Math.min(0.99, (r1 - r2) / len)));
  const pts: THREE.Vector2[] = [];
  const nb = cap + 1;
  for (let i = 0; i <= nb; i++) {
    const a = -Math.PI / 2 + ((beta + Math.PI / 2) * i) / nb;
    pts.push(new THREE.Vector2(Math.max(1e-5, r2 * Math.cos(a)), -len + r2 * Math.sin(a)));
  }
  for (let i = 1; i <= nb; i++) {
    const a = beta + ((Math.PI / 2 - beta) * i) / nb;
    pts.push(new THREE.Vector2(Math.max(1e-5, r1 * Math.cos(a)), r1 * Math.sin(a)));
  }
  return new THREE.LatheGeometry(pts, radial);
};

/** Lathe through a smooth curve of [radius, y] control points (bottom pole to top pole). */
const lathe = (profile: [number, number][], detail: Detail) => {
  const curve = new THREE.SplineCurve(profile.map(([r, y]) => new THREE.Vector2(r, y)));
  const pts = curve.getPoints(detail === 'high' ? 40 : 18).map((v) => new THREE.Vector2(Math.max(1e-5, v.x), v.y));
  pts[0].x = 1e-5;
  pts[pts.length - 1].x = 1e-5;
  return new THREE.LatheGeometry(pts, SEG[detail].lathe);
};

/** `fine` multiplies the segment count (heads: the hair line crosses the head surface). */
const ellipsoid = (rx: number, ry: number, rz: number, detail: Detail, fine = 1) => {
  const s = SEG[detail];
  const n = Math.round(s.radial * fine);
  return new THREE.SphereGeometry(1, n, Math.max(6, Math.round(n * 0.7))).scale(rx, ry, rz);
};

const merge = (gs: THREE.BufferGeometry[]) => {
  const ok = gs.map((g) => (g.index ? g.toNonIndexed() : g));
  ok.forEach((g) => {
    if (!g.getAttribute('uv')) g.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array((g.getAttribute('position').count * 2)), 2));
  });
  const m = mergeGeometries(ok, false);
  if (!m) throw new Error('figure geometry merge failed');
  return m;
};

const BUILDERS: Record<PartId, (d: Detail) => THREE.BufferGeometry> = {
  // Origin at the hip-joint line; the top overlaps the chest so a bent waist stays closed.
  pelvis: (d) =>
    lathe(
      [
        [0, -0.06],
        [0.056, -0.054],
        [0.09, -0.028],
        [0.1, 0.004],
        [0.088, 0.042],
        [0.07, 0.074],
        [0.05, 0.1],
        [0, 0.112],
      ],
      d,
    ).scale(1, 1, 0.68),
  // Origin at the waist joint; shoulders at y ≈ BONE.shY.
  chest: (d) =>
    lathe(
      [
        [0, -0.06],
        [0.056, -0.052],
        [0.08, -0.016],
        [0.08, 0.04],
        [0.094, 0.11],
        [0.112, 0.162],
        [0.11, 0.192],
        [0.08, 0.214],
        [0.034, 0.226],
        [0, 0.228],
      ],
      d,
    ).scale(1, 1, 0.64),
  neck: (d) => taper(0.026, 0.024, BONE.neckLen + 0.02, d).rotateX(Math.PI).translate(0, -0.012, -0.004),
  head: (d) => ellipsoid(0.058, 0.07, 0.064, d, 2),
  upper: (d) => taper(0.034, 0.028, BONE.upper, d),
  fore: (d) => taper(0.028, 0.021, BONE.fore, d),
  thigh: (d) => taper(0.054, 0.039, BONE.thigh, d),
  shin: (d) => taper(0.039, 0.025, BONE.shin, d),
  // Heel behind and toes ahead of the ankle; sole at −BONE.ankleH.
  foot: (d) => taper(0.025, 0.023, 0.112, d).rotateX(-Math.PI / 2).scale(1, 0.78, 1).translate(0, -BONE.ankleH + 0.0195, -0.026),
  'hand-relaxed': (d) => ellipsoid(0.015, 0.04, 0.026, d).translate(0, -0.036, 0.002),
  'hand-open': (d) => ellipsoid(0.012, 0.048, 0.028, d).translate(0, -0.044, 0),
  'hand-fist': (d) => ellipsoid(0.024, 0.028, 0.027, d).translate(0, -0.026, 0.002),
  'hand-point': (d) => merge([ellipsoid(0.023, 0.027, 0.026, d).translate(0, -0.025, 0), taper(0.0085, 0.0075, 0.042, d).translate(0, -0.03, 0.014)]),
  // Hair sits on the head frame (origin at the head centre); same colour, it only changes the outline.
  'hair-short': (d) => ellipsoid(0.062, 0.067, 0.064, d, 2).translate(0, 0.013, -0.014),
  'hair-bun': (d) => ellipsoid(0.028, 0.026, 0.028, d).translate(0, 0.05, -0.05),
  'hair-ponytail': (d) => taper(0.02, 0.012, 0.11, d).rotateX(0.35).translate(0, 0.03, -0.062),
  'hair-long': (d) => taper(0.05, 0.044, 0.11, d).scale(1.16, 1, 0.55).translate(0, 0.0, -0.03),
};

const CACHE = new Map<string, THREE.BufferGeometry>();

/** Shared geometry for a body part (built once per detail level). */
export const partGeometry = (part: PartId, detail: Detail = 'high') => {
  const k = `${part}|${detail}`;
  let g = CACHE.get(k);
  if (!g) {
    g = BUILDERS[part](detail);
    g.computeBoundingSphere();
    CACHE.set(k, g);
  }
  return g;
};

export const PART_IDS = Object.keys(BUILDERS) as PartId[];
