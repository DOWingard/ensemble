// Screen-space fat lines (three's LineSegments2) for crisp outline edges and globe linework. WebGL
// ignores lineWidth on plain lines, so constant-pixel-width strokes need these instanced quads.
import * as THREE from 'three';
import {LineMaterial} from 'three/examples/jsm/lines/LineMaterial.js';
import {LineSegments2} from 'three/examples/jsm/lines/LineSegments2.js';
import {LineSegmentsGeometry} from 'three/examples/jsm/lines/LineSegmentsGeometry.js';

export {LineMaterial, LineSegments2, LineSegmentsGeometry};

const CACHE = new Map<string, LineMaterial>();

/**
 * Shared line material: `width` in px, untone-mapped so the ink colour is the token colour, fogged
 * like everything else. `resolution` must be the canvas size in px.
 */
export const lineMaterial = (color: string, width: number, resolution: [number, number], opacity = 1): LineMaterial => {
  const key = `${color}|${width}|${opacity}|${resolution[0]}x${resolution[1]}`;
  let m = CACHE.get(key);
  if (!m) {
    m = new LineMaterial({color, linewidth: width, worldUnits: false, fog: true, toneMapped: false, transparent: opacity < 1, opacity, depthWrite: opacity >= 1});
    m.resolution.set(resolution[0], resolution[1]);
    CACHE.set(key, m);
  }
  return m;
};

/** Fat-line geometry of a mesh geometry's feature edges (faces meeting at more than `threshold` degrees). */
export const edgeLines = (geometry: THREE.BufferGeometry, threshold = 30): LineSegmentsGeometry => {
  const e = new THREE.EdgesGeometry(geometry, threshold);
  const g = new LineSegmentsGeometry().fromEdgesGeometry(e);
  e.dispose();
  return g;
};

/** Fat-line geometry from a flat list of segment endpoints [x0,y0,z0, x1,y1,z1, …]. */
export const segmentLines = (positions: number[] | Float32Array): LineSegmentsGeometry => new LineSegmentsGeometry().setPositions(positions);

/** Box edges (12 segments) for an axis-aligned box given its centre and size, appended to `out`. */
export const pushBoxEdges = (out: number[], c: [number, number, number], s: [number, number, number]) => {
  const [hx, hy, hz] = [s[0] / 2, s[1] / 2, s[2] / 2];
  const p = (i: number, j: number, k: number) => [c[0] + i * hx, c[1] + j * hy, c[2] + k * hz];
  const corners = [-1, 1];
  for (const j of corners) for (const k of corners) out.push(...p(-1, j, k), ...p(1, j, k));
  for (const i of corners) for (const k of corners) out.push(...p(i, -1, k), ...p(i, 1, k));
  for (const i of corners) for (const j of corners) out.push(...p(i, j, -1), ...p(i, j, 1));
};
