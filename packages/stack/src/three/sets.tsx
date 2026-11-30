// Set pieces for 3D graphic scenes: the ground, buildings with procedural window facades, a whole
// seeded city block grid in one instanced draw, matte boxes, and crisp outline edges for any mesh
// (the channel's 3D look is matte shading with crisp outlines). Units are metres, y up.
import React, {useLayoutEffect, useMemo, useRef} from 'react';
import * as THREE from 'three';
import {ramp, S} from '../style';
import {makeFacadeGeometry, makeFacadeMaterial, makeFacadeUniforms, type FacadeBox, type FacadeUniforms} from './lib/facade';
import {edgeLines, lineMaterial, LineSegments2, pushBoxEdges, segmentLines} from './lib/lines';
import {mulberry32, range} from './lib/rng';
import {DEG, finite, logOnce, matte, type Palette3D} from './look3d';
import {useStage3D} from './lib/stage';

export type Rect3D = {x: number; z: number; w: number; d: number};

/** Default outline width in px for the canvas height (the style's thin line). */
export const edgeWidth = (height: number) => (S.line.weights.thin * height) / 1080;

/** Outline colour for set pieces: the ink pulled toward the background (sets sit behind props). */
export const setInk = (p: Palette3D) => ramp([p.ink, p.bg], 0.5);

export const hashSeed = (seed: string | number) => {
  if (typeof seed === 'number') return seed | 0;
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return h | 0;
};

// ------------------------------------------------------------------ Edges

export type EdgesProps = {
  /** Geometry to outline; omitted = the parent mesh's geometry. */
  geometry?: THREE.BufferGeometry;
  color?: string;
  /** Line width in px (default: the style's thin line). */
  width?: number;
  /** Faces meeting at more than this angle (degrees) get an edge (default 30). */
  threshold?: number;
  opacity?: number;
};

/**
 * Crisp outline edges. Place inside a <mesh> (outlines the mesh's geometry and follows its
 * transform) or pass `geometry`. Give the mesh `matte(color, {offset: true})` (or any material
 * with polygonOffset) so the lines never flicker against its faces.
 */
export const Edges: React.FC<EdgesProps> = ({geometry, color, width, threshold = 30, opacity = 1}) => {
  const st = useStage3D();
  const mat = lineMaterial(color ?? st.palette.ink, width ?? edgeWidth(st.height), [st.width, st.height], opacity);
  const lines = useMemo(() => new LineSegments2(undefined, mat), []); // eslint-disable-line react-hooks/exhaustive-deps
  const built = useRef<THREE.BufferGeometry | null>(null);
  useLayoutEffect(() => {
    lines.material = mat;
    const src = geometry ?? ((lines.parent as THREE.Mesh | null)?.geometry as THREE.BufferGeometry | undefined);
    if (!src) {
      logOnce('warn', 'Edges', 'no geometry: pass `geometry` or place <Edges> inside a mesh');
      return;
    }
    if (built.current !== src) {
      lines.geometry.dispose();
      lines.geometry = edgeLines(src, threshold);
      built.current = src;
    }
  });
  useLayoutEffect(() => () => lines.geometry.dispose(), [lines]);
  return <primitive object={lines} />;
};

// ------------------------------------------------------------------ Ground3D

export type Ground3DProps = {
  color?: string;
  /** Diameter in metres (default 160); it fades into the background from 0.1·size to 0.48·size away from the camera. */
  size?: number;
  /** Height of the plane (default 0). */
  y?: number;
};

/** A matte ground disc under the camera target; it follows the camera, so it never ends on screen. */
export const Ground3D: React.FC<Ground3DProps> = ({color, size = 160, y = 0}) => {
  const st = useStage3D();
  if (!(size > 0)) logOnce('warn', 'Ground3D', 'size must be positive; using 160', {size});
  const R = (size > 0 ? size : 160) / 2;
  const geo = useMemo(() => new THREE.CircleGeometry(1, 96).rotateX(-Math.PI / 2), []);
  const uniforms = useMemo(() => ({uFade: {value: new THREE.Color()}, uCenter: {value: new THREE.Vector2()}, uR: {value: new THREE.Vector2()}}), []);
  const mat = useMemo(() => {
    const m = new THREE.MeshLambertMaterial({color: color ?? st.palette.ground});
    m.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, uniforms);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec2 vGroundXZ;')
        .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvGroundXZ = (modelMatrix * vec4(transformed, 1.0)).xz;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform vec3 uFade;\nuniform vec2 uCenter;\nuniform vec2 uR;\nvarying vec2 vGroundXZ;')
        .replace('#include <fog_fragment>', '#include <fog_fragment>\ngl_FragColor.rgb = mix(gl_FragColor.rgb, uFade, smoothstep(uR.x, uR.y, length(vGroundXZ - uCenter)));');
    };
    m.customProgramCacheKey = () => 'ground3d-v1';
    return m;
  }, [color, st.palette.ground, uniforms]);
  const cx = st.pose.target[0];
  const cz = st.pose.target[2];
  useLayoutEffect(() => {
    uniforms.uFade.value.copy(st.fadeColor);
    // Fade by distance from the camera's ground point, so the horizon is a soft gradient, not a line.
    uniforms.uCenter.value.set(st.pose.pos[0], st.pose.pos[2]);
    uniforms.uR.value.set(R * 0.2, R * 0.95);
  });
  return <mesh geometry={geo} material={mat} position={[cx, y, cz]} scale={[R, 1, R]} receiveShadow renderOrder={-1} />;
};

// ------------------------------------------------------------------ Box3D

export type Box3DProps = {
  x: number;
  /** Bottom of the box (default 0: standing on the ground). */
  y?: number;
  z: number;
  w: number;
  h: number;
  d: number;
  color?: string;
  /** Crisp outline edges (default true). */
  edges?: boolean;
  /** Edge colour (default the look's ink). */
  edgeColor?: string;
  /** Yaw in degrees. */
  rotation?: number;
};

const UNIT_BOX = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);

/** A matte box standing on y (its bottom face), optionally outlined. */
export const Box3D: React.FC<Box3DProps> = ({x, y = 0, z, w, h, d, color, edges = true, edgeColor, rotation = 0}) => {
  const st = useStage3D();
  if (!finite(x, y, z, w, h, d) || w <= 0 || h <= 0 || d <= 0) {
    logOnce('warn', 'Box3D', 'needs finite x, y, z and positive w, h, d; not drawn', {x, y, z, w, h, d});
    return null;
  }
  return (
    <group position={[x, y, z]} rotation={[0, rotation * DEG, 0]}>
      <mesh geometry={UNIT_BOX} material={matte(color ?? st.palette.prop, {offset: edges})} scale={[w, h, d]} castShadow receiveShadow>
        {edges ? <Edges color={edgeColor} /> : null}
      </mesh>
    </group>
  );
};

// ------------------------------------------------------------------ facade helpers

const applyFacadeLook = (u: FacadeUniforms, p: Palette3D, lit: boolean, windows: boolean) => {
  u.uGlass.value.set(p.glass);
  u.uConcrete.value.set(p.set);
  // Lit windows: dim warm light (the warm tint toward the set tone), a minority of them.
  u.uWarmA.value.set(ramp([p.warm, p.set], 0.35));
  u.uWarmB.value.set(p.warm);
  u.uCoolFrac.value = 0;
  u.uLitFrac.value = lit ? 0.2 : 0;
  u.uWinGlow.value = lit ? 0.42 : 0;
  u.uWinSize.value.set(2.4, 3.3);
  if (!windows) u.uWinSize.value.set(1e6, 1e6);
};

const useFacade = (p: Palette3D, color: string | undefined, lit: boolean, windows: boolean) => {
  const uniforms = useMemo(() => makeFacadeUniforms(), []);
  const material = useMemo(() => makeFacadeMaterial(uniforms, {color: color ?? p.set, roughness: 1, metalness: 0, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1}), [uniforms, color, p.set]);
  useLayoutEffect(() => applyFacadeLook(uniforms, p, lit, windows));
  return material;
};

const facadeMesh = (boxes: FacadeBox[], material: THREE.Material) => {
  const m = new THREE.InstancedMesh(makeFacadeGeometry(boxes), material, Math.max(1, boxes.length));
  const M = new THREE.Matrix4();
  boxes.forEach((b, i) => m.setMatrixAt(i, M.compose(new THREE.Vector3(...b.rest), new THREE.Quaternion(), new THREE.Vector3(...b.size))));
  m.count = boxes.length;
  m.castShadow = true;
  m.receiveShadow = true;
  m.computeBoundingSphere();
  return m;
};

// ------------------------------------------------------------------ Building3D

export type Building3DProps = {
  /** Footprint centre. */
  x: number;
  z: number;
  w: number;
  d: number;
  h: number;
  /** Some windows lit warm (default false: dark glass). */
  lit?: boolean;
  color?: string;
  /** Window grid on the walls (default true). */
  windows?: boolean;
  edges?: boolean;
  /** Varies which windows are lit. */
  seed?: number;
};

/** One building: a box with a procedural window facade, standing on the ground. */
export const Building3D: React.FC<Building3DProps> = ({x, z, w, d, h, lit = false, color, windows = true, edges = true, seed = 0.5}) => {
  const st = useStage3D();
  const ok = finite(x, z, w, d, h) && w > 0 && d > 0 && h > 0;
  if (!ok) logOnce('warn', 'Building3D', 'needs finite x, z and positive w, d, h; not drawn', {x, z, w, d, h});
  const material = useFacade(st.palette, color, lit, windows);
  const mesh = useMemo(() => (ok ? facadeMesh([{rest: [x, h / 2, z], size: [w, h, d], seed}], material) : null), [ok, x, z, w, d, h, seed, material]);
  const lines = useMemo(() => {
    if (!ok || !edges) return null;
    const pos: number[] = [];
    pushBoxEdges(pos, [x, h / 2, z], [w, h, d]);
    return new LineSegments2(segmentLines(pos), lineMaterial(setInk(st.palette), edgeWidth(st.height), [st.width, st.height]));
  }, [ok, edges, x, z, w, d, h, st.palette, st.width, st.height]);
  useLayoutEffect(() => () => {
    mesh?.geometry.dispose();
    lines?.geometry.dispose();
  }, [mesh, lines]);
  if (!mesh) return null;
  return (
    <>
      <primitive object={mesh} />
      {lines ? <primitive object={lines} /> : null}
    </>
  );
};

// ------------------------------------------------------------------ City3D

export type City3DProps = {
  /** Ground rectangle filled with blocks (centre x, z; extents w along x, d along z). */
  area: Rect3D;
  seed?: string | number;
  /** Building height range in metres (heights skew low; a few reach the top). */
  heights: [number, number];
  /** City block size in metres (default 22). */
  block?: number;
  /** Street width between blocks (default 10). */
  street?: number;
  /** Rectangles kept empty (the street the action happens on, a plaza); lots crossing them are cut back or dropped. */
  clear?: Rect3D[];
  lit?: boolean;
  color?: string;
  windows?: boolean;
  edges?: boolean;
};

export type CityBuilding = {x: number; z: number; w: number; d: number; h: number; seed: number};

const overlaps = (a: Rect3D, b: Rect3D) => Math.abs(a.x - b.x) * 2 < a.w + b.w && Math.abs(a.z - b.z) * 2 < a.d + b.d;

/**
 * Cuts a lot back so it stays clear of every rectangle (keeping the largest remaining piece with
 * a 0.5 m margin); null when less than 4 m or 40 % of either side would remain.
 */
const trimToClear = (lot: Rect3D, clear: Rect3D[]): Rect3D | null => {
  let cur = lot;
  for (const c of clear) {
    if (!overlaps(cur, c)) continue;
    const m = 0.5;
    const L = {x0: cur.x - cur.w / 2, x1: cur.x + cur.w / 2, z0: cur.z - cur.d / 2, z1: cur.z + cur.d / 2};
    const C = {x0: c.x - c.w / 2 - m, x1: c.x + c.w / 2 + m, z0: c.z - c.d / 2 - m, z1: c.z + c.d / 2 + m};
    const pieces = [
      {x0: L.x0, x1: Math.min(L.x1, C.x0), z0: L.z0, z1: L.z1},
      {x0: Math.max(L.x0, C.x1), x1: L.x1, z0: L.z0, z1: L.z1},
      {x0: L.x0, x1: L.x1, z0: L.z0, z1: Math.min(L.z1, C.z0)},
      {x0: L.x0, x1: L.x1, z0: Math.max(L.z0, C.z1), z1: L.z1},
    ].filter((q) => q.x1 - q.x0 >= Math.max(4, 0.4 * cur.w) && q.z1 - q.z0 >= Math.max(4, 0.4 * cur.d));
    if (!pieces.length) return null;
    const best = pieces.reduce((a, q) => ((q.x1 - q.x0) * (q.z1 - q.z0) > (a.x1 - a.x0) * (a.z1 - a.z0) ? q : a));
    cur = {x: (best.x0 + best.x1) / 2, z: (best.z0 + best.z1) / 2, w: best.x1 - best.x0, d: best.z1 - best.z0};
  }
  return cur;
};

/** The buildings City3D draws for these props (pure; use it to place things between buildings). */
export const cityLayout = ({area, seed = 'city', heights, block = 22, street = 10, clear = []}: City3DProps): CityBuilding[] => {
  const r = mulberry32(hashSeed(seed));
  const pitch = block + street;
  const out: CityBuilding[] = [];
  const x0 = area.x - area.w / 2;
  const z0 = area.z - area.d / 2;
  const nx = Math.max(1, Math.floor((area.w + street) / pitch));
  const nz = Math.max(1, Math.floor((area.d + street) / pitch));
  const offX = (area.w - (nx * pitch - street)) / 2;
  const offZ = (area.d - (nz * pitch - street)) / 2;
  const [hMin, hMax] = heights;
  for (let i = 0; i < nx; i++)
    for (let j = 0; j < nz; j++) {
      const bx = x0 + offX + i * pitch;
      const bz = z0 + offZ + j * pitch;
      const sx = r() < 0.55 ? 2 : 1;
      const sz = r() < 0.45 ? 2 : 1;
      const gap = 1.2;
      for (let a = 0; a < sx; a++)
        for (let b = 0; b < sz; b++) {
          const lw = block / sx;
          const ld = block / sz;
          const w = lw - gap - range(r, 0, 0.18) * lw;
          const d = ld - gap - range(r, 0, 0.18) * ld;
          const x = bx + (a + 0.5) * lw;
          const z = bz + (b + 0.5) * ld;
          const h = hMin + (hMax - hMin) * Math.pow(r(), 1.7);
          const s = r();
          const lot = trimToClear({x, z, w, d}, clear);
          if (!lot) continue;
          out.push({...lot, h, seed: s});
        }
    }
  return out;
};

/** A seeded grid of city blocks in one instanced draw, with streets between blocks. */
export const City3D: React.FC<City3DProps> = (props) => {
  const st = useStage3D();
  const {area, heights, lit = false, color, windows = true, edges = true} = props;
  const ok = finite(area?.x, area?.z, area?.w, area?.d, heights?.[0], heights?.[1]) && area.w > 0 && area.d > 0 && heights[1] >= heights[0] && heights[0] > 0;
  if (!ok) logOnce('warn', 'City3D', 'needs a finite area with positive w, d and heights [min, max] with 0 < min <= max; not drawn', {area, heights});
  const sig = JSON.stringify({area, seed: props.seed, heights, block: props.block, street: props.street, clear: props.clear});
  const layout = useMemo(() => (ok ? cityLayout(props) : []), [sig, ok]); // eslint-disable-line react-hooks/exhaustive-deps
  const material = useFacade(st.palette, color, lit, windows);
  const mesh = useMemo(() => (layout.length ? facadeMesh(layout.map((b) => ({rest: [b.x, b.h / 2, b.z], size: [b.w, b.h, b.d], seed: b.seed})), material) : null), [layout, material]);
  const lines = useMemo(() => {
    if (!edges || !layout.length) return null;
    const pos: number[] = [];
    for (const b of layout) pushBoxEdges(pos, [b.x, b.h / 2, b.z], [b.w, b.h, b.d]);
    return new LineSegments2(segmentLines(pos), lineMaterial(setInk(st.palette), edgeWidth(st.height), [st.width, st.height]));
  }, [layout, edges, st.palette, st.width, st.height]);
  useLayoutEffect(() => () => {
    mesh?.geometry.dispose();
    lines?.geometry.dispose();
  }, [mesh, lines]);
  if (ok && !layout.length) logOnce('warn', 'City3D', 'no buildings fit: the area is smaller than one block or fully cleared', {area, block: props.block, clear: props.clear});
  return (
    <>
      {mesh ? <primitive object={mesh} /> : null}
      {lines ? <primitive object={lines} /> : null}
    </>
  );
};
