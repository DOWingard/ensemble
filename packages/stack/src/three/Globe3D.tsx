// A matte 3D Earth for graphic scenes: a sphere in the look's prop tone with coastlines and a thin
// graticule in ink, city points that pop in, and great-circle arcs that lift off the surface and
// draw on over a set number of frames. The far side is hidden by the sphere itself.
import React, {useEffect, useLayoutEffect, useMemo} from 'react';
import * as THREE from 'three';
import {useCurrentFrame, useVideoConfig} from 'remotion';
import {EASE, S, prog, ramp} from '../style';
import {LAND} from '../lib/land';
import {CITIES, type CityName} from '../primitives/Globe';
import {DEG, finite, logOnce, matte, type V3} from './look3d';
import {useStage3D} from './lib/stage';
import {lineMaterial, LineSegments2, segmentLines} from './lib/lines';

export type LatLon3D = [number, number] | CityName;

export type Globe3DPoint = {lat: number; lon: number; color?: string; start?: number; size?: number} | {city: CityName; color?: string; start?: number; size?: number};

export type Globe3DArc = {
  from: LatLon3D;
  to: LatLon3D;
  /** Frame the arc starts drawing. */
  at: number;
  /** Frames to draw (default 96). */
  len?: number;
  color?: string;
  /** Peak height above the surface as a fraction of the radius (default 0.25 for ≥ 90°, less for short arcs). */
  lift?: number;
};

export type Globe3DProps = {
  radius: number;
  /** Centre (default [0, 0, 0]). */
  position?: V3;
  /** Longitude facing +z (the default camera), degrees. */
  rotation?: number;
  /** Latitude facing +z, degrees (default 20: a little of the north shows). */
  tilt?: number;
  /** Turn rate in degrees per second (the Earth's own direction), added to rotation. */
  spin?: number;
  /** Graticule lines: true (every 30°), a step in degrees, or false. */
  graticule?: boolean | number;
  /** Coastline outlines (default true). */
  land?: boolean;
  /** Sphere fill (default the look's prop tone). */
  color?: string;
  points?: Globe3DPoint[];
  arcs?: Globe3DArc[];
};

/** Unit vector for a latitude/longitude: lon 0 on +z, lon 90 on +x, north up. */
export const latLonToVec3 = (lat: number, lon: number): V3 => [Math.cos(lat * DEG) * Math.sin(lon * DEG), Math.sin(lat * DEG), Math.cos(lat * DEG) * Math.cos(lon * DEG)];

const resolve = (p: LatLon3D): [number, number] | null => {
  if (typeof p === 'string') {
    const c = CITIES[p];
    if (!c) {
      logOnce('warn', 'Globe3D', 'unknown city name; skipped', {city: p});
      return null;
    }
    return [c.lat, c.lon];
  }
  return finite(p?.[0], p?.[1]) ? p : null;
};

const slerp = (a: V3, b: V3, t: number): V3 => {
  const d = Math.min(1, Math.max(-1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
  const w = Math.acos(d);
  if (w < 1e-6) return a;
  const s = Math.sin(w);
  const ka = Math.sin((1 - t) * w) / s;
  const kb = Math.sin(t * w) / s;
  return [a[0] * ka + b[0] * kb, a[1] * ka + b[1] * kb, a[2] * ka + b[2] * kb];
};

const ARC_SEGS = 96;
const SPHERE = new THREE.SphereGeometry(1, 96, 64);
const DOT = new THREE.SphereGeometry(1, 16, 12);

const GlobeArc: React.FC<{arc: Globe3DArc; r: number; widthPx: number; res: [number, number]; defColor: string}> = ({arc, r, widthPx, res, defColor}) => {
  const frame = useCurrentFrame();
  const a = resolve(arc.from);
  const b = resolve(arc.to);
  const len = Math.max(1, arc.len ?? 96);
  const color = arc.color ?? defColor;
  const {pts, lines} = useMemo(() => {
    if (!a || !b) return {pts: [] as V3[], lines: null};
    const va = latLonToVec3(a[0], a[1]);
    const vb = latLonToVec3(b[0], b[1]);
    const ang = Math.acos(Math.min(1, Math.max(-1, va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2])));
    const lift = arc.lift ?? 0.25 * Math.min(1, ang / (Math.PI / 2));
    const pts: V3[] = [];
    for (let i = 0; i <= ARC_SEGS; i++) {
      const u = i / ARC_SEGS;
      const v = slerp(va, vb, u);
      const h = r * (1.004 + lift * Math.sin(Math.PI * u));
      pts.push([v[0] * h, v[1] * h, v[2] * h]);
    }
    const pos: number[] = [];
    for (let i = 0; i < ARC_SEGS; i++) pos.push(...pts[i], ...pts[i + 1]);
    return {pts, lines: new LineSegments2(segmentLines(pos), lineMaterial(color, widthPx, res))};
  }, [a?.[0], a?.[1], b?.[0], b?.[1], arc.lift, r, color, widthPx, res[0], res[1]]); // eslint-disable-line react-hooks/exhaustive-deps
  const p = prog(frame, arc.at, len, EASE.standard);
  useLayoutEffect(() => {
    if (lines) (lines.geometry as THREE.InstancedBufferGeometry).instanceCount = Math.round(p * ARC_SEGS);
  });
  useLayoutEffect(() => () => lines?.geometry.dispose(), [lines]);
  if (!lines || p <= 0) return null;
  const head = pts[Math.round(p * ARC_SEGS)];
  const dotR = r * 0.014;
  return (
    <>
      <primitive object={lines} />
      <mesh geometry={DOT} material={matte(color)} position={pts[0]} scale={dotR} />
      <mesh geometry={DOT} material={matte(color)} position={head} scale={dotR * (p < 1 ? 0.8 : 1)} />
    </>
  );
};

export const Globe3D: React.FC<Globe3DProps> = ({radius, position = [0, 0, 0], rotation = 0, tilt = 20, spin = 0, graticule = true, land = true, color, points = [], arcs = []}) => {
  const st = useStage3D();
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const ok = finite(radius, rotation, tilt, spin, ...position) && radius > 0;
  useEffect(() => {
    if (!ok) logOnce('warn', 'Globe3D', 'needs a positive radius and finite position, rotation, tilt and spin; not drawn', {radius, position, rotation, tilt, spin});
  }, [ok, radius, position, rotation, tilt, spin]);
  const pal = st.palette;
  const fill = color ?? pal.prop;
  const res: [number, number] = [st.width, st.height];
  const thin = (S.line.weights.hair * st.height) / 1080;
  const coast = (S.line.weights.thin * st.height) / 1080;
  const bold = (S.line.weights.bold * st.height) / 1080;
  const step = graticule === true ? 30 : typeof graticule === 'number' && graticule > 0 ? graticule : 0;

  const grid = useMemo(() => {
    if (!ok || !step) return null;
    const pos: number[] = [];
    const R = radius * 1.0015;
    const push = (lat0: number, lon0: number, lat1: number, lon1: number) => {
      const a = latLonToVec3(lat0, lon0);
      const b = latLonToVec3(lat1, lon1);
      pos.push(a[0] * R, a[1] * R, a[2] * R, b[0] * R, b[1] * R, b[2] * R);
    };
    for (let lat = -90 + step; lat < 90; lat += step) for (let lon = 0; lon < 360; lon += 3) push(lat, lon, lat, lon + 3);
    for (let lon = 0; lon < 360; lon += step) for (let lat = -90; lat < 90; lat += 3) push(lat, lon, lat + 3, lon);
    return new LineSegments2(segmentLines(pos), lineMaterial(ramp([pal.ink, fill], 0.55), thin, res));
  }, [ok, step, radius, pal.ink, fill, thin, res[0], res[1]]); // eslint-disable-line react-hooks/exhaustive-deps

  const coastLines = useMemo(() => {
    if (!ok || !land) return null;
    const pos: number[] = [];
    const R = radius * 1.002;
    for (const poly of LAND)
      for (const ring of poly) {
        for (let i = 0; i + 3 < ring.length; i += 2) {
          const a = latLonToVec3(ring[i + 1], ring[i]);
          const b = latLonToVec3(ring[i + 3], ring[i + 2]);
          pos.push(a[0] * R, a[1] * R, a[2] * R, b[0] * R, b[1] * R, b[2] * R);
        }
      }
    return new LineSegments2(segmentLines(pos), lineMaterial(pal.ink, coast, res));
  }, [ok, land, radius, pal.ink, coast, res[0], res[1]]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => () => {
    grid?.geometry.dispose();
    coastLines?.geometry.dispose();
  }, [grid, coastLines]);

  if (!ok) return null;
  const lon0 = rotation + (spin * frame) / fps;
  const popLen = Math.round(S.motion.durations.short * fps);
  return (
    <group position={position} rotation={[tilt * DEG, 0, 0]}>
      <group rotation={[0, -lon0 * DEG, 0]}>
        <mesh geometry={SPHERE} material={matte(fill, {offset: true})} scale={radius} />
        {grid ? <primitive object={grid} /> : null}
        {coastLines ? <primitive object={coastLines} /> : null}
        {points.map((q, i) => {
          const ll = 'city' in q ? resolve(q.city) : resolve([q.lat, q.lon]);
          if (!ll) return null;
          const k = q.start === undefined ? 1 : prog(frame, q.start, popLen, EASE.enter);
          if (k <= 0) return null;
          const v = latLonToVec3(ll[0], ll[1]);
          const s = radius * (q.size ?? 0.022) * k;
          return <mesh key={i} geometry={DOT} material={matte(q.color ?? pal.accent)} position={[v[0] * radius, v[1] * radius, v[2] * radius]} scale={s} />;
        })}
        {arcs.map((a, i) => (
          <GlobeArc key={i} arc={a} r={radius} widthPx={bold} res={res} defColor={pal.accent} />
        ))}
      </group>
    </group>
  );
};
