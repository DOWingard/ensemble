// Orthographic globe for the graphic register: a flat, matte sphere with baked land shapes, points
// by lat/lon and great-circle arcs that draw on. Pure SVG in world px, so it works inside <Camera>.
import React, {createContext, useContext} from 'react';
import {useCurrentFrame} from 'remotion';
import {EASE, F, W, prog, ramp, useUnits} from '../style';
import {useLook} from './look';
import {LAND} from '../lib/land';
import {clipPolygon, clipPolyline, landVectors, loopsToPath, makeView, orthoProject, slerp, toVec, type LatLon, type Projected, type V3, type View} from '../lib/geo';
import {log} from '../lib/log';

export {angularDistance, greatCircle, orthoProject, toVec, type LatLon} from '../lib/geo';

/** Major cities, mostly startup hubs. Coordinates in degrees. */
export const CITIES = {
  'San Francisco': {lat: 37.77, lon: -122.42},
  'Los Angeles': {lat: 34.05, lon: -118.24},
  Seattle: {lat: 47.61, lon: -122.33},
  Austin: {lat: 30.27, lon: -97.74},
  'New York': {lat: 40.71, lon: -74.01},
  Boston: {lat: 42.36, lon: -71.06},
  Toronto: {lat: 43.65, lon: -79.38},
  'Mexico City': {lat: 19.43, lon: -99.13},
  Bogotá: {lat: 4.71, lon: -74.07},
  'São Paulo': {lat: -23.55, lon: -46.63},
  'Buenos Aires': {lat: -34.6, lon: -58.38},
  Santiago: {lat: -33.45, lon: -70.67},
  London: {lat: 51.51, lon: -0.13},
  Paris: {lat: 48.86, lon: 2.35},
  Berlin: {lat: 52.52, lon: 13.4},
  Amsterdam: {lat: 52.37, lon: 4.9},
  Stockholm: {lat: 59.33, lon: 18.07},
  Lisbon: {lat: 38.72, lon: -9.14},
  Madrid: {lat: 40.42, lon: -3.7},
  Zurich: {lat: 47.38, lon: 8.54},
  Istanbul: {lat: 41.01, lon: 28.98},
  'Tel Aviv': {lat: 32.09, lon: 34.78},
  Dubai: {lat: 25.2, lon: 55.27},
  Cairo: {lat: 30.04, lon: 31.24},
  Lagos: {lat: 6.52, lon: 3.38},
  Nairobi: {lat: -1.29, lon: 36.82},
  'Cape Town': {lat: -33.92, lon: 18.42},
  Mumbai: {lat: 19.08, lon: 72.88},
  Bangalore: {lat: 12.97, lon: 77.59},
  Singapore: {lat: 1.35, lon: 103.82},
  Jakarta: {lat: -6.21, lon: 106.85},
  'Hong Kong': {lat: 22.32, lon: 114.17},
  Shenzhen: {lat: 22.54, lon: 114.06},
  Shanghai: {lat: 31.23, lon: 121.47},
  Beijing: {lat: 39.9, lon: 116.41},
  Seoul: {lat: 37.57, lon: 126.98},
  Tokyo: {lat: 35.68, lon: 139.69},
  Sydney: {lat: -33.87, lon: 151.21},
  Melbourne: {lat: -37.81, lon: 144.96},
  Auckland: {lat: -36.85, lon: 174.76},
} satisfies Record<string, LatLon>;

export type CityName = keyof typeof CITIES;
/** A location: {lat, lon} in degrees, or the name of a city in CITIES. */
export type Place = LatLon | CityName;

const placeLatLon = (p: Place, who: string): LatLon | null => {
  const ll = typeof p === 'string' ? (CITIES as Record<string, LatLon>)[p] : p;
  if (!ll) {
    log('error', who, 'unknown city name; known names are the keys of CITIES', {name: p});
    return null;
  }
  if (!Number.isFinite(ll.lat) || !Number.isFinite(ll.lon)) {
    log('error', who, 'location has a non-numeric lat/lon', {place: p});
    return null;
  }
  return ll;
};

// Parsed once per bundle: land rings and graticule lines as unit vectors.
const LAND_V = landVectors(LAND);
const graticuleLines = (step: number): V3[][] => {
  const lines: V3[][] = [];
  for (let lon = -180; lon < 180; lon += step) lines.push(Array.from({length: 61}, (_, i) => toVec(-90 + i * 3, lon)));
  for (let lat = -90 + step; lat < 90; lat += step) lines.push(Array.from({length: 121}, (_, i) => toVec(lat, -180 + i * 3)));
  return lines;
};
const GRATICULES = new Map<number, V3[][]>();

/** A turn of the globe: starting at `frame`, the globe turns to centre (lon, lat) over `len` frames. */
export type GlobeView = {frame: number; lon: number; lat: number; len?: number};

/**
 * The view centre at a frame. `spin` (deg/s) turns the Earth in its real direction (the view centre
 * drifts west) until the first view turn starts; each turn eases from wherever the globe is to its
 * target by the shortest way round.
 */
export const globeViewAt = (frame: number, fps: number, lon: number, lat: number, spin = 0, views: GlobeView[] = [], defaultLen = Math.round(1.6 * fps)) => {
  const sorted = [...views].sort((a, b) => a.frame - b.frame);
  const stopSpin = sorted.length ? sorted[0].frame : Infinity;
  let pose = (t: number) => ({lon: lon - (spin * Math.min(t, stopSpin)) / fps, lat});
  for (const v of sorted) {
    const prev = pose;
    const from = prev(v.frame);
    const len = Math.max(1, v.len ?? defaultLen);
    const dLon = ((((v.lon - from.lon + 180) % 360) + 360) % 360) - 180;
    pose = (t: number) => {
      if (t < v.frame) return prev(t);
      const e = prog(t, v.frame, len, EASE.standard);
      return {lon: from.lon + dLon * e, lat: from.lat + (v.lat - from.lat) * e};
    };
  }
  return pose(frame);
};

type GlobeCtx = {
  view: View;
  cx: number;
  cy: number;
  r: number;
  project: (lat: number, lon: number, alt?: number) => Projected;
  /** Sphere colours, for marks that sit on it (knockout casings use the ocean colour). */
  colors: {ocean: string; land: string; mark: string};
};
const Ctx = createContext<GlobeCtx | null>(null);

/** The enclosing Globe's projection (for placing labels or custom marks), or null outside a Globe. */
export const useGlobe = () => useContext(Ctx);

type GlobeProps = {
  cx: number;
  cy: number;
  r: number;
  /** View centre in degrees. */
  lon: number;
  lat: number;
  /** Earth rotation in deg/s (positive = real direction); stops when the first `views` turn starts. */
  spin?: number;
  views?: GlobeView[];
  /** Entrance frame: outline draws on over medium, then ocean and land fade in over short. Omit = drawn. */
  start?: number;
  /** Latitude/longitude grid: true = every 30°, or a step in degrees. */
  graticule?: boolean | number;
  ocean?: string;
  land?: string;
  ink?: string;
  children?: React.ReactNode;
};

export const Globe: React.FC<GlobeProps> = ({cx, cy, r, lon, lat, spin = 0, views, start, graticule = false, ocean, land, ink, children}) => {
  const frame = useCurrentFrame();
  const {px, dur, fps} = useUnits();
  const look = useLook();
  if (!(r > 0) || !Number.isFinite(lon) || !Number.isFinite(lat)) {
    log('error', 'Globe', 'invalid globe geometry', {cx, cy, r, lon, lat});
    return null;
  }
  // The globe is a solid object: on the bare canvas it sits one tone above the canvas with light
  // land; on a lit backdrop panel it is a dark object like the figures, so hero-orange arcs keep
  // their contrast in both looks.
  const onPanel = look.backdrop !== null;
  const mark = onPanel ? look.bg : look.figure;
  const oceanC = ocean ?? (onPanel ? ramp([look.figure, look.bg], 0.1) : look.depth.bg);
  const landC = land ?? ramp([oceanC, mark], 0.45);
  const inkC = ink ?? (onPanel ? look.figure : look.ink);
  const gridC = ramp([oceanC, mark], 0.14);

  const v = globeViewAt(frame, fps, lon, lat, spin, views, dur('long'));
  const view = makeView(v.lon, v.lat);
  const draw = start === undefined ? 1 : prog(frame, start, dur('medium'));
  const fill = start === undefined ? 1 : prog(frame, start + dur('medium'), dur('short'), EASE.enter);

  const landD = fill > 0 ? LAND_V.map((poly) => loopsToPath(clipPolygon(poly.map((ring) => ring.map(view.rotate))), cx, cy, r)).join('') : '';
  let gridD = '';
  if (graticule && fill > 0) {
    const step = graticule === true ? 30 : graticule;
    if (!GRATICULES.has(step)) GRATICULES.set(step, graticuleLines(step));
    gridD = GRATICULES.get(step)!.map((line) => loopsToPath(clipPolyline(line.map(view.rotate)), cx, cy, r, false)).join('');
  }
  const ctx: GlobeCtx = {view, cx, cy, r, project: (la, lo, alt = 0) => orthoProject(view, la, lo, cx, cy, r, alt), colors: {ocean: oceanC, land: landC, mark}};
  return (
    <g>
      <circle cx={cx} cy={cy} r={r} fill={oceanC} opacity={fill} />
      {gridD && <path d={gridD} fill="none" stroke={gridC} strokeWidth={px(W.hair)} strokeLinecap="round" opacity={fill} />}
      {landD && <path d={landD} fill={landC} fillRule="nonzero" opacity={fill} />}
      <circle
        cx={cx}
        cy={cy}
        r={r}
        fill="none"
        stroke={inkC}
        strokeWidth={px(W.base)}
        pathLength={1}
        strokeDasharray={1}
        strokeDashoffset={1 - draw}
        transform={`rotate(-90 ${cx} ${cy})`}
      />
      <Ctx.Provider value={ctx}>{children}</Ctx.Provider>
    </g>
  );
};

const useGlobeOrLog = (who: string) => {
  const g = useContext(Ctx);
  if (!g) log('error', who, 'must be rendered inside a <Globe>');
  return g;
};

/** Opacity for a mark on the sphere: gone on the far side, fading out as it nears the limb. */
const limbFade = (z: number) => Math.max(0, Math.min(1, z / 0.12));

/** A dot at a location; hidden on the far side, fading near the limb. */
export const GlobePoint: React.FC<{lat: number; lon: number; start?: number; r?: number; color?: string}> = ({lat, lon, start, r, color}) => {
  const frame = useCurrentFrame();
  const {px, dur} = useUnits();
  const g = useGlobeOrLog('GlobePoint');
  if (!g || !placeLatLon({lat, lon}, 'GlobePoint')) return null;
  const p = g.project(lat, lon);
  const k = start === undefined ? 1 : prog(frame, start, dur('short'), EASE.enter);
  const o = limbFade(p.z) * k;
  if (o <= 0) return null;
  // The knockout ring in the ocean colour keeps the dot legible over land.
  return <circle cx={p.x} cy={p.y} r={(r ?? px(7)) * (0.5 + 0.5 * k)} fill={color ?? g.colors.mark} stroke={g.colors.ocean} strokeWidth={px(W.thin) * 2} paintOrder="stroke" opacity={o} />;
};

type ArcStyle = {
  /** Draw-on length in frames (default dur('long')). */
  len?: number;
  /** Peak height above the surface as a fraction of r, reached by arcs of 90° or more; shorter arcs rise less. */
  lift?: number;
  color?: string;
  /** Stroke width in style px (default W.bold). */
  width?: number;
  /** Dots at the origin and on arrival (default true). */
  dots?: boolean;
};

/**
 * Great-circle arc that draws on from `from` to `to`, lifted off the surface, hidden where it passes
 * behind the globe. A small head dot travels with the drawing end; the endpoint dot fades in on arrival.
 */
export const MapArc: React.FC<{from: Place; to: Place; start: number} & ArcStyle> = ({from, to, start, len, lift = 0.25, color, width = W.bold, dots = true}) => {
  const frame = useCurrentFrame();
  const {px, dur} = useUnits();
  const g = useGlobeOrLog('MapArc');
  const a = placeLatLon(from, 'MapArc');
  const b = placeLatLon(to, 'MapArc');
  if (!g || !a || !b) return null;
  const L = len ?? dur('long');
  const c = color ?? F.orange.primary;
  const q = prog(frame, start, L, EASE.standard);
  const u = toVec(a.lat, a.lon), w = toVec(b.lat, b.lon);
  const omega = Math.acos(Math.max(-1, Math.min(1, u[0] * w[0] + u[1] * w[1] + u[2] * w[2])));
  const peak = lift * Math.min(1, omega / (Math.PI / 2));
  // Screen position and visibility of the arc at parameter t.
  const at = (t: number) => {
    const s = g.view.rotate(slerp(u, w, t));
    const k = 1 + peak * Math.sin(Math.PI * t);
    const x = s[0] * k, y = s[1] * k;
    return {x: g.cx + g.r * x, y: g.cy - g.r * y, vis: s[2] > 0 || x * x + y * y > 1};
  };
  const runs: string[] = [];
  if (q > 0) {
    const n = Math.max(2, Math.ceil(Math.max(24, (omega * 180) / Math.PI / 1.5) * q));
    let run = '';
    let prevT = 0, prev = at(0);
    if (prev.vis) run = `M${prev.x.toFixed(1)},${prev.y.toFixed(1)}`;
    for (let i = 1; i <= n; i++) {
      const t = (q * i) / n;
      const cur = at(t);
      if (cur.vis !== prev.vis) {
        // Bisect for where the arc meets the globe's silhouette, so runs end exactly on the limb.
        let lo = prevT, hi = t;
        for (let k = 0; k < 12; k++) {
          const mid = (lo + hi) / 2;
          if (at(mid).vis === prev.vis) lo = mid;
          else hi = mid;
        }
        const edge = at(prev.vis ? lo : hi);
        if (prev.vis) {
          runs.push(`${run}L${edge.x.toFixed(1)},${edge.y.toFixed(1)}`);
          run = '';
        } else run = `M${edge.x.toFixed(1)},${edge.y.toFixed(1)}`;
      }
      if (cur.vis) run += `L${cur.x.toFixed(1)},${cur.y.toFixed(1)}`;
      prev = cur;
      prevT = t;
    }
    if (run) runs.push(run);
  }
  const head = q > 0 && q < 1 ? at(q) : null;
  const pa = g.project(a.lat, a.lon), pb = g.project(b.lat, b.lon);
  const originIn = prog(frame, start - dur('micro'), dur('micro'), EASE.enter);
  const arrive = prog(frame, start + L - dur('micro'), dur('short'), EASE.enter);
  const dotR = px(width) * 1.3;
  // Knockout casing in the ocean colour: separates the arc from land and from crossing arcs.
  const casing = {stroke: g.colors.ocean, strokeWidth: px(W.thin) * 2, paintOrder: 'stroke' as const};
  const d = runs.join('');
  return (
    <g>
      {d && <path d={d} fill="none" stroke={g.colors.ocean} strokeWidth={px(width) + casing.strokeWidth} strokeLinecap="round" strokeLinejoin="round" />}
      {d && <path d={d} fill="none" stroke={c} strokeWidth={px(width)} strokeLinecap="round" strokeLinejoin="round" />}
      {head?.vis && <circle cx={head.x} cy={head.y} r={dotR} fill={c} {...casing} />}
      {dots && originIn > 0 && limbFade(pa.z) > 0 && <circle cx={pa.x} cy={pa.y} r={dotR} fill={c} opacity={originIn * limbFade(pa.z)} {...casing} />}
      {dots && arrive > 0 && limbFade(pb.z) > 0 && <circle cx={pb.x} cy={pb.y} r={dotR * (0.6 + 0.4 * arrive)} fill={c} opacity={arrive * limbFade(pb.z)} {...casing} />}
    </g>
  );
};

/** Arcs fanning out from one location to many, `stagger` frames apart (default 8). */
export const ArcFan: React.FC<{from: Place; to: Place[]; start: number; stagger?: number} & ArcStyle> = ({from, to, start, stagger = 8, ...style}) => {
  if (!to.length) log('warn', 'ArcFan', 'no destinations given', {from});
  return (
    <g>
      {to.map((dest, i) => (
        <MapArc key={i} from={from} to={dest} start={start + i * stagger} {...style} />
      ))}
    </g>
  );
};
