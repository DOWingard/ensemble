import React from 'react';
import {shade} from '../style';

type V3 = [number, number, number];

/**
 * Textbook-figure 3D surface z = fn(u, v): matte flat shading from a fixed upper-left key
 * light, crisp quad outlines, painter's-algorithm depth sort. Orthographic projection;
 * the object rotates (yaw) while the camera stays locked.
 */
export const Surface3D: React.FC<{
  fn: (u: number, v: number) => number;
  nu: number;
  nv: number;
  color: (z: number) => string;
  /** Maps model coords (u, v ∈ [0,1], z) to world units before rotation. */
  scale: V3;
  yaw: number;
  pitch: number;
  cx: number;
  cy: number;
  outline: string;
  outlineWidth: number;
  reveal: number;
}> = ({fn, nu, nv, color, scale, yaw, pitch, cx, cy, outline, outlineWidth, reveal}) => {
  const [sxS, syS, szS] = scale;
  const cyw = Math.cos(yaw), syw = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  // world: x right, y depth, z up → rotate about z (yaw), then tilt about x (pitch).
  const project = ([x, y, z]: V3) => {
    const xr = x * cyw - y * syw;
    const yr = x * syw + y * cyw;
    const zr = z * cp - yr * sp;
    const depth = yr * cp + z * sp;
    return {X: cx + xr, Y: cy - zr, depth};
  };
  const world = (u: number, v: number): V3 => [(u - 0.5) * sxS, (v - 0.5) * syS, fn(u, v) * szS];
  // Key light from upper-left-front (unit vector in camera space).
  const light = (() => {
    const l = [-0.5, -0.45, 0.75];
    const n = Math.hypot(...l);
    return l.map((c) => c / n);
  })();
  const quads: {pts: string; depth: number; fill: string}[] = [];
  const uMax = Math.max(1, Math.round(nu * reveal));
  for (let i = 0; i < uMax; i++) {
    for (let j = 0; j < nv; j++) {
      const c = [world(i / nu, j / nv), world((i + 1) / nu, j / nv), world((i + 1) / nu, (j + 1) / nv), world(i / nu, (j + 1) / nv)];
      const pr = c.map(project);
      // Face normal in world space, rotated like the geometry for lighting.
      const a = c[1].map((v, k) => v - c[0][k]);
      const b = c[3].map((v, k) => v - c[0][k]);
      let n = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
      const nl = Math.hypot(...n);
      n = n.map((v) => v / nl);
      const nr = [n[0] * cyw - n[1] * syw, (n[0] * syw + n[1] * cyw) * cp + n[2] * sp, n[2] * cp - (n[0] * syw + n[1] * cyw) * sp];
      const lam = Math.max(0, nr[0] * light[0] + nr[1] * light[1] + nr[2] * light[2]);
      const zMid = fn((i + 0.5) / nu, (j + 0.5) / nv);
      quads.push({
        pts: pr.map((q) => `${q.X.toFixed(1)},${q.Y.toFixed(1)}`).join(' '),
        depth: pr.reduce((s, q) => s + q.depth, 0) / 4,
        // Matte: ambient floor + diffuse; no specular, no cast shadows.
        fill: shade(color(zMid), 0.62 + 0.38 * lam),
      });
    }
  }
  quads.sort((p, q) => p.depth - q.depth);
  return (
    <g strokeLinejoin="round">
      {quads.map((q, i) => (
        <polygon key={i} points={q.pts} fill={q.fill} stroke={outline} strokeWidth={outlineWidth} />
      ))}
    </g>
  );
};

export const project3D = (p: [number, number, number], yaw: number, pitch: number, cx: number, cy: number) => {
  const xr = p[0] * Math.cos(yaw) - p[1] * Math.sin(yaw);
  const yr = p[0] * Math.sin(yaw) + p[1] * Math.cos(yaw);
  return {X: cx + xr, Y: cy - (p[2] * Math.cos(pitch) - yr * Math.sin(pitch))};
};

