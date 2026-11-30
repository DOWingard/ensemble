// Generic props for 3D graphic scenes in the channel's matte style: flat-shaded matte fills in the
// look's prop tone with crisp ink outline edges, true-to-life sizes in metres, standing on the
// ground at (x, z) and facing +z (toward the default camera) unless rotated. Hand-held items
// (laptop, phone, coin) can be passed to a figure's `hold` at x = z = 0.
import React, {useEffect, useMemo} from 'react';
import * as THREE from 'three';
import {useCurrentFrame, useVideoConfig} from 'remotion';
import {ramp} from '../style';
import {DEG, finite, logOnce, matte} from './look3d';
import {useStage3D} from './lib/stage';
import {Edges} from './sets';
import {figure3DSeatHeight} from './figure3d/motion';

export type Prop3DProps = {
  x: number;
  z: number;
  /** Height of the base above the ground (default 0; e.g. a desk top for a laptop). */
  y?: number;
  /** Uniform scale (default 1 = real size). */
  scale?: number;
  /** Main fill colour (default the look's prop tone). */
  color?: string;
  /** Yaw in degrees (0 = front faces +z). */
  rotation?: number;
};

type PartProps = {
  geo: THREE.BufferGeometry;
  color: string;
  position?: [number, number, number];
  rotation?: [number, number, number];
  scale?: [number, number, number];
  edges?: boolean | string;
  emissive?: string;
  emissiveIntensity?: number;
  flat?: boolean;
};

const flatMats = new Map<string, THREE.MeshLambertMaterial>();
const flatMatte = (color: string) => {
  let m = flatMats.get(color);
  if (!m) {
    m = new THREE.MeshLambertMaterial({color, flatShading: true});
    flatMats.set(color, m);
  }
  return m;
};

/** One matte mesh of a prop, optionally outlined (edges = true for the ink colour, or a colour). */
const Part: React.FC<PartProps> = ({geo, color, position, rotation, scale, edges = true, emissive, emissiveIntensity, flat}) => {
  const mat = flat ? flatMatte(color) : matte(color, {offset: !!edges, emissive, emissiveIntensity});
  return (
    <mesh geometry={geo} material={mat} position={position} rotation={rotation} scale={scale} castShadow receiveShadow>
      {edges ? <Edges color={typeof edges === 'string' ? edges : undefined} /> : null}
    </mesh>
  );
};

/** Root group of a prop: validates the anchor, positions, rotates and scales it. */
const PropRoot: React.FC<Prop3DProps & {name: string; children: React.ReactNode}> = ({name, x, z, y = 0, scale = 1, rotation = 0, children}) => {
  const ok = finite(x, y, z, scale, rotation) && scale > 0;
  useEffect(() => {
    if (!ok) logOnce('warn', name, 'needs finite x, y, z, rotation and a positive scale; not drawn', {x, y, z, scale, rotation});
  }, [ok, name, x, y, z, scale, rotation]);
  if (!ok) return null;
  return (
    <group position={[x, y, z]} rotation={[0, rotation * DEG, 0]} scale={scale}>
      {children}
    </group>
  );
};

// Shared unit geometries (scaled per use).
const BOX = new THREE.BoxGeometry(1, 1, 1);
const CYL = new THREE.CylinderGeometry(1, 1, 1, 24);
const CYL_LO = new THREE.CylinderGeometry(1, 1, 1, 12);

const useP = () => useStage3D().palette;
/** A tone between the prop fill and the ink (secondary fills: glass, cushions, screens). */
const tone = (fill: string, ink: string, t: number) => ramp([fill, ink], t);

// ------------------------------------------------------------------ Tree3D

export type Tree3DProps = Prop3DProps & {
  kind?: 'round' | 'pine' | 'tall';
  /** Height in metres (default 5). */
  size?: number;
};

export const Tree3D: React.FC<Tree3DProps> = ({kind = 'round', size = 5, ...p}) => {
  const pal = useP();
  const fill = p.color ?? pal.prop;
  const trunk = tone(pal.set, pal.bg, 0.2);
  const crown = useMemo(() => {
    if (kind === 'pine') return null;
    return new THREE.IcosahedronGeometry(1, 1);
  }, [kind]);
  if (!['round', 'pine', 'tall'].includes(kind)) logOnce('warn', 'Tree3D', 'unknown kind; using round', {kind});
  const h = size;
  return (
    <PropRoot name="Tree3D" {...p}>
      <Part geo={CYL_LO} color={trunk} position={[0, h * 0.22, 0]} scale={[h * 0.028, h * 0.44, h * 0.028]} edges={false} />
      {kind === 'pine' ? (
        [0, 1, 2].map((i) => {
          const r = h * (0.27 - i * 0.06);
          const ch = h * (0.36 - i * 0.04);
          return <Part key={i} geo={CONE} color={fill} position={[0, h * (0.3 + i * 0.2) + ch / 2, 0]} scale={[r, ch, r]} edges={false} flat />;
        })
      ) : (
        <Part geo={crown!} color={fill} position={[0, kind === 'tall' ? h * 0.62 : h * 0.64, 0]} scale={kind === 'tall' ? [h * 0.19, h * 0.36, h * 0.19] : [h * 0.3, h * 0.28, h * 0.3]} edges={false} flat />
      )}
    </PropRoot>
  );
};
const CONE = new THREE.ConeGeometry(1, 1, 9);

// ------------------------------------------------------------------ StreetLamp3D

export type StreetLamp3DProps = Prop3DProps & {
  /** Height in metres (default 4.5). */
  size?: number;
  /** Lamp head glows warm. */
  lit?: boolean;
};

export const StreetLamp3D: React.FC<StreetLamp3DProps> = ({size = 4.5, lit = false, ...p}) => {
  const pal = useP();
  const fill = p.color ?? pal.prop;
  const h = size;
  return (
    <PropRoot name="StreetLamp3D" {...p}>
      <Part geo={CYL} color={fill} position={[0, 0.12, 0]} scale={[0.13, 0.24, 0.13]} />
      <Part geo={CYL_LO} color={fill} position={[0, h / 2, 0]} scale={[0.055, h, 0.055]} />
      <Part geo={BOX} color={fill} position={[0, h - 0.04, 0.32]} scale={[0.06, 0.06, 0.7]} />
      <Part geo={BOX} color={lit ? pal.warm : fill} position={[0, h - 0.12, 0.68]} scale={[0.3, 0.12, 0.42]} emissive={lit ? pal.warm : undefined} emissiveIntensity={lit ? 0.9 : 0} />
    </PropRoot>
  );
};

// ------------------------------------------------------------------ Desk3D

export type Desk3DProps = Prop3DProps & {
  width?: number;
  depth?: number;
  /** Top surface height (default 0.75 m). */
  height?: number;
  /** Drawer pedestal side; the other side stays open for a seated figure's knees. */
  pedestal?: 'left' | 'right' | 'none';
};

export const DESK3D_HEIGHT = 0.75;

/** A desk whose user sits on its +z side (the modesty panel is at the back, −z): rotation = the seated figure's facing + 180. */
export const Desk3D: React.FC<Desk3DProps> = ({width = 1.4, depth = 0.7, height = DESK3D_HEIGHT, pedestal = 'right', ...p}) => {
  const pal = useP();
  const fill = p.color ?? pal.prop;
  const leg = 0.05;
  const legs: [number, number][] = [
    [-1, -1],
    [1, -1],
    [-1, 1],
    [1, 1],
  ];
  const ps = pedestal === 'left' ? -1 : 1;
  return (
    <PropRoot name="Desk3D" {...p}>
      <Part geo={BOX} color={fill} position={[0, height - 0.02, 0]} scale={[width, 0.04, depth]} />
      {legs.map(([sx, sz], i) => (pedestal !== 'none' && sx === ps ? null : <Part key={i} geo={BOX} color={fill} position={[sx * (width / 2 - leg), (height - 0.04) / 2, sz * (depth / 2 - leg)]} scale={[leg, height - 0.04, leg]} />))}
      {pedestal !== 'none' ? <Part geo={BOX} color={tone(fill, pal.ink, 0.08)} position={[ps * (width / 2 - 0.22), (height - 0.04) / 2, 0]} scale={[0.42, height - 0.04, depth - 0.04]} /> : null}
      <Part geo={BOX} color={fill} position={[0, height * 0.55, -depth / 2 + 0.03]} scale={[width - 0.1, height * 0.5, 0.02]} />
    </PropRoot>
  );
};

// ------------------------------------------------------------------ Chair3D

export type Chair3DProps = Prop3DProps & {
  kind?: 'office' | 'simple';
  /** Seat height (default: what a 1.8 m figure in the sit pose sits on). */
  seat?: number;
};

/**
 * A chair facing +z. Put it at a sitting figure's x, z with the same facing (rotation = facing):
 * the seat sits under the pelvis.
 */
export const Chair3D: React.FC<Chair3DProps> = ({kind = 'office', seat, ...p}) => {
  const pal = useP();
  const fill = p.color ?? pal.prop;
  const sh = seat ?? figure3DSeatHeight();
  const cushion = tone(fill, pal.ink, 0.06);
  const zc = -0.06;
  return (
    <PropRoot name="Chair3D" {...p}>
      <Part geo={BOX} color={cushion} position={[0, sh - 0.04, zc]} scale={[0.46, 0.08, 0.44]} />
      <Part geo={BOX} color={cushion} position={[0, sh + 0.3, zc - 0.22]} scale={[0.44, 0.52, 0.06]} />
      {kind === 'office' ? (
        <>
          <Part geo={CYL_LO} color={fill} position={[0, (sh - 0.08) / 2 + 0.05, zc]} scale={[0.03, sh - 0.12, 0.03]} />
          {[0, 1, 2, 3, 4].map((i) => {
            const a = (i / 5) * Math.PI * 2;
            return <Part key={i} geo={BOX} color={fill} position={[Math.sin(a) * 0.16, 0.05, zc + Math.cos(a) * 0.16]} rotation={[0, a, 0]} scale={[0.04, 0.04, 0.32]} />;
          })}
          <Part geo={BOX} color={fill} position={[0, sh + 0.06, zc - 0.22]} scale={[0.05, 0.16, 0.04]} />
        </>
      ) : (
        <>
          {[
            [-1, -1],
            [1, -1],
            [-1, 1],
            [1, 1],
          ].map(([sx, sz], i) => (
            <Part key={i} geo={BOX} color={fill} position={[sx * 0.2, (sh - 0.08) / 2, zc + sz * 0.19]} scale={[0.04, sh - 0.08, 0.04]} />
          ))}
        </>
      )}
    </PropRoot>
  );
};

// ------------------------------------------------------------------ Laptop3D

export type Laptop3DProps = Prop3DProps & {
  /** Lid opening 0 (closed) … 1 (open, ~105°). */
  open?: number;
  /** Screen glows (light figure tone). */
  lit?: boolean;
};

/** A laptop, base on (x, y, z), screen at the back edge facing +z (toward the user in front). */
export const Laptop3D: React.FC<Laptop3DProps> = ({open = 1, lit = false, ...p}) => {
  const pal = useP();
  const fill = p.color ?? pal.prop;
  const o = Math.min(1, Math.max(0, open));
  const W = 0.34;
  const D = 0.23;
  const angle = -(105 * o) * DEG;
  return (
    <PropRoot name="Laptop3D" {...p}>
      <Part geo={BOX} color={fill} position={[0, 0.009, 0]} scale={[W, 0.018, D]} />
      <group position={[0, 0.018, -D / 2]} rotation={[angle, 0, 0]}>
        <Part geo={BOX} color={fill} position={[0, 0.006, D / 2]} scale={[W, 0.012, D]} />
        <Part geo={BOX} color={lit ? pal.figure : tone(fill, pal.bg, 0.5)} position={[0, -0.001, D / 2]} scale={[W - 0.03, 0.002, D - 0.03]} edges={false} emissive={lit ? pal.figure : undefined} emissiveIntensity={lit ? 0.35 : 0} />
      </group>
    </PropRoot>
  );
};

// ------------------------------------------------------------------ Phone3D

export type Phone3DProps = Prop3DProps & {lit?: boolean};

/** A phone lying flat, centred on (x, y, z); held in a hand it reads as a light slab. */
export const Phone3D: React.FC<Phone3DProps> = ({lit = true, ...p}) => {
  const pal = useP();
  const fill = p.color ?? pal.prop;
  return (
    <PropRoot name="Phone3D" {...p}>
      <Part geo={BOX} color={fill} position={[0, 0, 0]} scale={[0.075, 0.009, 0.15]} />
      <Part geo={BOX} color={lit ? pal.figure : tone(fill, pal.bg, 0.5)} position={[0, 0.0048, 0]} scale={[0.064, 0.001, 0.134]} edges={false} emissive={lit ? pal.figure : undefined} emissiveIntensity={lit ? 0.3 : 0} />
    </PropRoot>
  );
};

// ------------------------------------------------------------------ Coin3D

export type Coin3DProps = Prop3DProps & {
  /** Diameter in metres (default 0.36: story scale, readable next to a figure). */
  size?: number;
  /** Spin about the vertical axis in degrees per second. */
  spin?: number;
  /** Lying flat instead of standing on its edge. */
  flat?: boolean;
};

/** A coin standing on its edge at (x, y, z) (bottom of the rim on y), or lying flat. */
export const Coin3D: React.FC<Coin3DProps> = ({size = 0.36, spin = 0, flat = false, ...p}) => {
  const pal = useP();
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const fill = p.color ?? pal.prop;
  const r = size / 2;
  const t = size * 0.09;
  const yaw = (spin * frame) / fps;
  return (
    <PropRoot name="Coin3D" {...p}>
      <group position={[0, flat ? t / 2 : r, 0]} rotation={[flat ? 0 : Math.PI / 2, yaw * DEG, 0]}>
        <Part geo={CYL} color={fill} scale={[r, t, r]} />
        <Part geo={CYL} color={tone(fill, pal.ink, 0.12)} position={[0, t * 0.52, 0]} scale={[r * 0.72, t * 0.06, r * 0.72]} />
        <Part geo={CYL} color={tone(fill, pal.ink, 0.12)} position={[0, -t * 0.52, 0]} scale={[r * 0.72, t * 0.06, r * 0.72]} />
      </group>
    </PropRoot>
  );
};

// ------------------------------------------------------------------ Door3D

export type Door3DProps = Prop3DProps & {
  /** 0 closed … 1 open (swings toward +z, hinge on the left). */
  open?: number;
  width?: number;
  height?: number;
};

export const Door3D: React.FC<Door3DProps> = ({open = 0, width = 0.95, height = 2.1, ...p}) => {
  const pal = useP();
  const fill = p.color ?? pal.prop;
  const f = 0.08;
  const o = Math.min(1, Math.max(0, open));
  return (
    <PropRoot name="Door3D" {...p}>
      <Part geo={BOX} color={fill} position={[-width / 2 - f / 2, (height + f) / 2, 0]} scale={[f, height + f, 0.14]} />
      <Part geo={BOX} color={fill} position={[width / 2 + f / 2, (height + f) / 2, 0]} scale={[f, height + f, 0.14]} />
      <Part geo={BOX} color={fill} position={[0, height + f / 2, 0]} scale={[width + 2 * f, f, 0.14]} />
      <group position={[-width / 2, 0, 0.02]} rotation={[0, -o * 100 * DEG, 0]}>
        <Part geo={BOX} color={tone(fill, pal.ink, 0.08)} position={[width / 2, height / 2, 0]} scale={[width - 0.01, height - 0.01, 0.045]} />
        <Part geo={BOX} color={tone(fill, pal.ink, 0.08)} position={[width / 2, height * 0.7, 0.026]} scale={[width * 0.6, height * 0.3, 0.008]} />
        <Part geo={BOX} color={tone(fill, pal.ink, 0.08)} position={[width / 2, height * 0.3, 0.026]} scale={[width * 0.6, height * 0.34, 0.008]} />
        <Part geo={CYL_LO} color={pal.ink} position={[width - 0.1, height * 0.48, 0.05]} rotation={[Math.PI / 2, 0, 0]} scale={[0.03, 0.05, 0.03]} edges={false} />
      </group>
    </PropRoot>
  );
};

// ------------------------------------------------------------------ Storefront3D

export type Storefront3DProps = Prop3DProps & {
  /** Facade width (default 6 m), height (4.2 m) and building depth behind the facade (4 m). */
  width?: number;
  height?: number;
  depth?: number;
  awning?: 'striped' | 'plain' | 'none';
  /** Awning stripes and sign accent (e.g. the hero orange for the shop the story is about). */
  accent?: string;
  /** Shop window lit warm. */
  lit?: boolean;
  doorSide?: 'left' | 'right';
};

/**
 * A small shop: (x, z) is the bottom centre of its street facade, which faces +z; the building
 * extends `depth` behind it. Door 2.2 m tall.
 */
export const Storefront3D: React.FC<Storefront3DProps> = ({width = 6, height = 4.2, depth = 4, awning = 'striped', accent, lit = false, doorSide = 'right', ...p}) => {
  const pal = useP();
  const fill = p.color ?? pal.prop;
  const glass = lit ? ramp([pal.warm, pal.set], 0.25) : tone(pal.glass, pal.ink, 0.1);
  const dx = doorSide === 'left' ? -1 : 1;
  const doorW = 1.0;
  const doorX = dx * (width / 2 - 0.5 - doorW / 2);
  const winW = width - doorW - 1.6;
  const winX = -dx * (width / 2 - 0.5 - winW / 2);
  const stripe = accent ?? tone(fill, pal.ink, 0.35);
  const awnY = 2.75;
  const awnD = 1.2;
  const nStripes = Math.max(3, Math.round(width / 0.6));
  return (
    <PropRoot name="Storefront3D" {...p}>
      <Part geo={BOX} color={fill} position={[0, height / 2, -depth / 2]} scale={[width, height, depth]} />
      <Part geo={BOX} color={glass} position={[winX, 1.45, 0.01]} scale={[winW, 1.6, 0.04]} emissive={lit ? pal.warm : undefined} emissiveIntensity={lit ? 0.3 : 0} />
      <Part geo={BOX} color={fill} position={[winX, 0.6, 0.06]} scale={[winW + 0.12, 0.08, 0.14]} />
      <Part geo={BOX} color={tone(fill, pal.bg, 0.45)} position={[doorX, 1.1, 0.01]} scale={[doorW, 2.2, 0.04]} />
      <Part geo={BOX} color={accent ?? tone(fill, pal.ink, 0.2)} position={[0, height - 0.55, 0.05]} scale={[width * 0.62, 0.55, 0.1]} />
      {awning !== 'none' ? (
        <group position={[0, awnY, 0]} rotation={[0.32, 0, 0]}>
          {awning === 'striped' ? (
            Array.from({length: nStripes}, (_, i) => (
              <Part key={i} geo={BOX} color={i % 2 ? fill : stripe} position={[-width / 2 + (i + 0.5) * (width / nStripes), 0, awnD / 2]} scale={[width / nStripes, 0.05, awnD]} edges={i % 2 === 0} />
            ))
          ) : (
            <Part geo={BOX} color={stripe} position={[0, 0, awnD / 2]} scale={[width, 0.05, awnD]} />
          )}
        </group>
      ) : null}
    </PropRoot>
  );
};

// ------------------------------------------------------------------ Cart3D

export type Cart3DProps = Prop3DProps & {
  /** Goods piled in the basket. */
  full?: boolean;
};

/**
 * A shopping cart rolling toward +x with its handle on the −x side at 1.0 m (rotate to change
 * direction). A figure in the push pose stands 0.75 m behind the handle.
 */
export const Cart3D: React.FC<Cart3DProps> = ({full = false, ...p}) => {
  const pal = useP();
  const fill = p.color ?? pal.prop;
  const L = 0.9;
  const W = 0.55;
  const y0 = 0.42;
  const H = 0.45;
  const wall = 0.02;
  return (
    <PropRoot name="Cart3D" {...p}>
      <Part geo={BOX} color={fill} position={[0, y0, 0]} scale={[L, wall, W]} />
      <Part geo={BOX} color={fill} position={[0, y0 + H / 2, W / 2]} scale={[L, H, wall]} />
      <Part geo={BOX} color={fill} position={[0, y0 + H / 2, -W / 2]} scale={[L, H, wall]} />
      <Part geo={BOX} color={fill} position={[L / 2, y0 + H / 2, 0]} scale={[wall, H, W]} />
      <Part geo={BOX} color={fill} position={[-L / 2, y0 + H / 2, 0]} scale={[wall, H, W]} />
      {[-1, 1].map((sz) => (
        <Part key={sz} geo={BOX} color={fill} position={[-L / 2 - 0.12, y0 + H + 0.06, sz * (W / 2 - 0.01)]} rotation={[0, 0, -0.5]} scale={[0.3, 0.03, 0.03]} />
      ))}
      <Part geo={CYL_LO} color={pal.ink} position={[-L / 2 - 0.25, y0 + H + 0.13, 0]} rotation={[Math.PI / 2, 0, 0]} scale={[0.022, W + 0.04, 0.022]} edges={false} />
      <Part geo={BOX} color={fill} position={[0, y0 / 2 + 0.04, 0]} scale={[L * 0.8, 0.03, W * 0.8]} />
      {[
        [-1, -1],
        [1, -1],
        [-1, 1],
        [1, 1],
      ].map(([sx, sz], i) => (
        <React.Fragment key={i}>
          <Part geo={BOX} color={fill} position={[sx * (L / 2 - 0.06), (y0 + 0.07) / 2, sz * (W / 2 - 0.05)]} scale={[0.03, y0 - 0.07, 0.03]} />
          <Part geo={CYL_LO} color={tone(fill, pal.bg, 0.4)} position={[sx * (L / 2 - 0.06), 0.06, sz * (W / 2 - 0.05)]} rotation={[Math.PI / 2, 0, 0]} scale={[0.06, 0.04, 0.06]} />
        </React.Fragment>
      ))}
      {full ? (
        <>
          <Part geo={BOX} color={tone(fill, pal.ink, 0.3)} position={[-0.15, y0 + 0.3, -0.05]} rotation={[0, 0.3, 0]} scale={[0.34, 0.36, 0.3]} />
          <Part geo={BOX} color={tone(fill, pal.ink, 0.18)} position={[0.2, y0 + 0.26, 0.08]} rotation={[0, -0.2, 0]} scale={[0.3, 0.3, 0.28]} />
          <Part geo={CYL_LO} color={tone(fill, pal.ink, 0.42)} position={[0.12, y0 + 0.52, -0.1]} scale={[0.08, 0.26, 0.08]} />
        </>
      ) : null}
    </PropRoot>
  );
};
