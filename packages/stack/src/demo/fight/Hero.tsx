// A flier: capsule-built body driven by the rig, an energy trail along its recent path, an
// optional cape that streams with velocity, and its own coloured light.
import React, {useLayoutEffect, useMemo} from 'react';
import * as THREE from 'three';
import {type V3, add, clamp01, cross, len, lerp3, mul, norm, smoothstep, sub} from '../../three/lib/timeline';
import {type Instance} from '../../three/lib/Billboards';
import {type HeroId, glow, heroPos} from './choreo';
import {type Part, type Rig} from './rig';

export const HERO_LOOK: Record<HeroId, {suit: string; accent: string; accentHdr: V3; cape?: string}> = {
  ember: {suit: '#2a1714', accent: '#ff7a1f', accentHdr: [1.0, 0.42, 0.08], cape: '#8a1d12'},
  tide: {suit: '#121a2c', accent: '#38d6ff', accentHdr: [0.15, 0.75, 1.0]},
};

const capsule = (r: number, l: number, sx = 1, sz = 1) => new THREE.CapsuleGeometry(r, l, 6, 14).scale(sx, 1, sz);
const GEOMETRY: Record<Part, () => THREE.BufferGeometry> = {
  torso: () => capsule(0.17, 0.3, 1.12, 0.78),
  pelvis: () => capsule(0.14, 0.08, 1.05, 0.8),
  head: () => new THREE.SphereGeometry(0.115, 20, 14),
  visor: () => new THREE.BoxGeometry(0.17, 0.035, 0.06).translate(0, 0.01, 0.085),
  crest: () => new THREE.ConeGeometry(0.045, 0.24, 10).rotateX(-0.75).translate(0, 0.03, -0.06),
  emblem: () => new THREE.OctahedronGeometry(0.065).scale(1, 1.25, 0.4),
  upper: () => capsule(0.062, 0.2),
  fore: () => capsule(0.055, 0.18),
  fist: () => new THREE.SphereGeometry(0.075, 14, 10),
  thigh: () => capsule(0.085, 0.28),
  shin: () => capsule(0.068, 0.3),
  boot: () => capsule(0.066, 0.1).rotateX(Math.PI / 2),
};
const ACCENT_PARTS = new Set<Part>(['visor', 'emblem', 'fist']);

const TRAIL_N = 40;
const TRAIL_DT = 0.011;
const TRAIL_RING = 8;

const useTrail = () =>
  useMemo(() => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(TRAIL_N * TRAIL_RING * 3), 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(TRAIL_N * TRAIL_RING * 3), 3).setUsage(THREE.DynamicDrawUsage));
    const idx: number[] = [];
    for (let k = 0; k < TRAIL_N - 1; k++)
      for (let j = 0; j < TRAIL_RING; j++) {
        const a = k * TRAIL_RING + j;
        const b = k * TRAIL_RING + ((j + 1) % TRAIL_RING);
        idx.push(a, a + TRAIL_RING, b, b, a + TRAIL_RING, b + TRAIL_RING);
      }
    g.setIndex(idx);
    const m = new THREE.MeshBasicMaterial({vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false});
    return {g, m};
  }, []);

const writeTrail = (g: THREE.BufferGeometry, id: HeroId, t: number, color: V3, level: number) => {
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const col = g.getAttribute('color') as THREE.BufferAttribute;
  const pts: V3[] = Array.from({length: TRAIL_N}, (_, k) => heroPos(id, t - k * TRAIL_DT));
  for (let k = 0; k < TRAIL_N; k++) {
    const p = pts[k];
    const tan = norm(sub(pts[Math.max(0, k - 1)], pts[Math.min(TRAIL_N - 1, k + 1)]));
    const ref: V3 = Math.abs(tan[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0];
    const n1 = norm(cross(tan, ref));
    const n2 = cross(tan, n1);
    const u = k / (TRAIL_N - 1);
    // Segment speed gates the trail so hovering heroes leave nothing behind.
    const segSpeed = k < TRAIL_N - 1 ? len(sub(pts[k], pts[k + 1])) / TRAIL_DT : 0;
    const gate = smoothstep(6, 22, segSpeed);
    const r = 0.12 * Math.pow(1 - u, 0.8) * (0.4 + 0.6 * gate);
    const bright = level * gate * Math.pow(1 - u, 2.2);
    for (let j = 0; j < TRAIL_RING; j++) {
      const a = (j / TRAIL_RING) * Math.PI * 2;
      const o = add(mul(n1, Math.cos(a) * r), mul(n2, Math.sin(a) * r));
      pos.setXYZ(k * TRAIL_RING + j, p[0] + o[0], p[1] + o[1], p[2] + o[2]);
      col.setXYZ(k * TRAIL_RING + j, color[0] * bright, color[1] * bright, color[2] * bright);
    }
  }
  pos.needsUpdate = true;
  col.needsUpdate = true;
  g.computeBoundingSphere();
};

const CAPE_U = 8;
const CAPE_V = 14;
const writeCape = (g: THREE.BufferGeometry, rig: Rig, t: number) => {
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const toWorld = (x: number, y: number, z: number): V3 => {
    const v = new THREE.Vector3(x, y, z).applyMatrix4(rig.root);
    return [v.x, v.y, v.z];
  };
  const aL = toWorld(0.19, 0.24, -0.19);
  const aR = toWorld(-0.19, 0.24, -0.19);
  const across = norm(sub(aL, aR));
  const hang = norm(add(mul(rig.up, -1), mul(rig.front, -0.35)));
  const flow = norm(add(add(mul(rig.vel, -0.07), [0, -0.8, 0]), mul(rig.front, -0.25)));
  const L = 1.25;
  const speedK = clamp01(rig.speed / 30);
  for (let i = 0; i <= CAPE_U; i++) {
    const u = i / CAPE_U;
    let p = lerp3(aR, aL, u);
    for (let j = 0; j <= CAPE_V; j++) {
      const v = j / CAPE_V;
      if (j > 0) {
        const dir = norm(lerp3(hang, flow, smoothstep(0, 0.45, v)));
        const n = norm(cross(across, dir));
        const wave = (0.05 + 0.13 * speedK) * Math.sin(7 * v - 13 * t + u * 1.6) * v;
        const flutter = 0.03 * v * Math.sin(5 * v - 9 * t + 1.3);
        p = add(p, add(mul(dir, L / CAPE_V), add(mul(n, wave / CAPE_V * 6), mul(across, flutter / CAPE_V))));
      }
      const spread = (u - 0.5) * 0.24 * v;
      const q = add(p, mul(across, spread));
      pos.setXYZ(j * (CAPE_U + 1) + i, q[0], q[1], q[2]);
    }
  }
  pos.needsUpdate = true;
  g.computeVertexNormals();
  g.computeBoundingSphere();
};

export const heroGlows = (id: HeroId, rig: Rig, t: number): Instance[] => {
  const c = HERO_LOOK[id].accentHdr;
  const lv = glow(id, t);
  const out: Instance[] = [{p: rig.pos, size: 1.6 + 0.5 * lv, color: mul(c, 0.5 * lv), alpha: 1, v: [0, 0, 0], seed: 0}];
  if (lv > 1.4) {
    const k = smoothstep(1.4, 3.2, lv);
    for (const f of [rig.fistR, rig.fistL]) out.push({p: f, size: 0.55 + 0.6 * k, color: mul(c, 3 * k), alpha: 1, v: [0, 0, 0], seed: 1});
  }
  return out;
};

type Props = {id: HeroId; rig: Rig; t: number};

export const Hero: React.FC<Props> = ({id, rig, t}) => {
  const look = HERO_LOOK[id];
  const lv = glow(id, t);
  const geos = useMemo(() => Object.fromEntries(Object.entries(GEOMETRY).map(([k, f]) => [k, f()])) as Record<Part, THREE.BufferGeometry>, []);
  const mats = useMemo(
    () => ({
      suit: new THREE.MeshStandardMaterial({color: look.suit, roughness: 0.38, metalness: 0.55}),
      accent: new THREE.MeshStandardMaterial({color: look.accent, emissive: look.accent, emissiveIntensity: 3, roughness: 0.3}),
      cape: new THREE.MeshStandardMaterial({color: look.cape ?? '#000', roughness: 0.7, side: THREE.DoubleSide}),
    }),
    [look],
  );
  const trail = useTrail();
  const cape = useMemo(() => (look.cape ? new THREE.PlaneGeometry(1, 1, CAPE_U, CAPE_V) : null), [look]);

  useLayoutEffect(() => {
    mats.accent.emissiveIntensity = 2.5 * lv;
    writeTrail(trail.g, id, t, look.accentHdr.map((x) => x * 1.6) as V3, 1);
    if (cape) writeCape(cape, rig, t);
  });

  return (
    <group>
      {rig.parts.map(({part, m}, i) => (
        <mesh key={i} geometry={geos[part]} material={ACCENT_PARTS.has(part) ? mats.accent : mats.suit} matrixAutoUpdate={false} matrix={m} castShadow />
      ))}
      {cape ? <mesh geometry={cape} material={mats.cape} castShadow frustumCulled={false} /> : null}
      <mesh geometry={trail.g} material={trail.m} frustumCulled={false} renderOrder={4} />
      <pointLight position={rig.pos} color={look.accent} intensity={140 * lv} distance={0} decay={2} />
    </group>
  );
};
