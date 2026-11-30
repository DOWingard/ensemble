// The static and destructible world for the fight: a seeded city grid, two landmark towers cut into
// debris chunks, and every particle the destruction spawns, all precomputed from the choreography.
import * as THREE from 'three';
import {type FacadeBox} from '../../three/lib/facade';
import {type ChunkSpec, type SolvedChunk, gridChunks, landings, solveChunks} from '../../three/lib/debris';
import {type Particle} from '../../three/lib/Billboards';
import {type Rng, mulberry32, range, unitVector} from '../../three/lib/rng';
import {type V3, add, cross, dot, len, mul, norm, sub} from '../../three/lib/timeline';
import {SIGHTLINES} from './shots';
import {CLASH_AT, COLLIDE_AT, T_BEAM_OFF, T_BEAM_ON, T_BREAK, T_CLASH, T_COLLIDE, T_ENTRY, T_EXIT, T_PUNCH, T_TOPPLE, TOWER_A, TOWER_B, heroPos} from './choreo';

export const LOT = 20;
const ACTION: [number, number] = [10, 15];

type Building = {x: number; z: number; w: number; d: number; h: number; seed: number};

/** Lower any building that would block a camera's view along one of these segments. */
const clearSightlines = (b: Building, lines: [V3, V3][]) => {
  let h = b.h;
  for (const [a, c] of lines) {
    const ab: V3 = [c[0] - a[0], 0, c[2] - a[2]];
    const ap: V3 = [b.x - a[0], 0, b.z - a[2]];
    const k = Math.max(0, Math.min(1, dot(ap, ab) / dot(ab, ab)));
    const d = Math.hypot(ap[0] - ab[0] * k, ap[2] - ab[2] * k) - Math.max(b.w, b.d) / 2;
    if (d < 14) h = Math.min(h, Math.max(6, a[1] + (c[1] - a[1]) * k - 8));
  }
  return h;
};

const buildCity = (r: Rng) => {
  const out: Building[] = [];
  const N = 20;
  for (let i = -N; i <= N; i++)
    for (let j = -N; j <= N; j++) {
      if ((i === 0 && j === 0) || (i === 1 && j === 3)) continue; // landmark lots
      const cx = i * LOT;
      const cz = j * LOT;
      const dist = Math.hypot(cx - ACTION[0], cz - ACTION[1]);
      if (r() < 0.06) continue; // plaza
      const split = r() < 0.3;
      const parts = split ? 2 : 1;
      for (let k = 0; k < parts; k++) {
        const w = split ? range(r, 5, 6.2) : range(r, 9, 13);
        const d = range(r, 9, 13);
        const ox = split ? (k === 0 ? -3.3 : 3.3) : range(r, -0.8, 0.8);
        let h: number;
        if (dist < 95) h = range(r, 9, 34);
        else if (dist < 220) h = r() < 0.14 ? range(r, 70, 125) : range(r, 14, 26) + 45 * Math.pow(r(), 1.6);
        else h = r() < 0.1 ? range(r, 80, 150) : range(r, 18, 40) + 60 * Math.pow(r(), 1.4);
        const b = {x: cx + ox, z: cz + range(r, -0.6, 0.6), w, d, h, seed: r()};
        out.push({...b, h: clearSightlines(b, SIGHTLINES)});
      }
    }
  // Distant skyline ring, fogged into silhouettes.
  for (let k = 0; k < 220; k++) {
    const a = r() * Math.PI * 2;
    const rad = range(r, 470, 720);
    const s = range(r, 16, 34);
    out.push({x: Math.cos(a) * rad, z: Math.sin(a) * rad, w: s, d: s, h: range(r, 40, 190), seed: r()});
  }
  return out;
};

/** Height of the roof (or ground) under (x, z), used for where debris lands. */
const makeSurface = (city: Building[]) => {
  const byLot = new Map<string, Building[]>();
  for (const b of city) {
    const key = `${Math.round(b.x / LOT)},${Math.round(b.z / LOT)}`;
    byLot.set(key, [...(byLot.get(key) ?? []), b]);
  }
  return (x: number, z: number) => {
    const list = byLot.get(`${Math.round(x / LOT)},${Math.round(z / LOT)}`) ?? [];
    const inside = (b: {x: number; z: number; w: number; d: number}) => Math.abs(x - b.x) < b.w / 2 && Math.abs(z - b.z) < b.d / 2;
    if (inside(TOWER_A)) return 30;
    if (inside(TOWER_B)) return 56;
    return Math.max(0, ...list.filter(inside).map((b) => b.h));
  };
};

const segDist = (p: V3, a: V3, b: V3) => {
  const ab = sub(b, a);
  const s = Math.max(0, Math.min(1, dot(sub(p, a), ab) / dot(ab, ab)));
  return {d: len(sub(p, add(a, mul(ab, s)))), s};
};

// ---------------------------------------------------------------------------------- beam geometry

export const beamOrigin = (t: number): V3 => add(heroPos('tide', t), [0, 0.15, 0.85]);
/** Beam direction: aimed where Ember was, then dragged across Tower B as Tide tracks the dodge. */
export const beamDir = (t: number): V3 => {
  const aim = norm(sub(heroPos('ember', T_BEAM_ON), beamOrigin(T_BEAM_ON)));
  const k = Math.max(0, Math.min(1, (t - T_BEAM_ON - 0.12) / (T_BEAM_OFF - T_BEAM_ON - 0.12)));
  const yaw = -0.17 * k * k * (3 - 2 * k);
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  return norm([aim[0] * c + aim[2] * s, aim[1], -aim[0] * s + aim[2] * c]);
};
export const BEAM_SPEED = 420;
const towerBFace = TOWER_B.z - TOWER_B.d / 2;
/** Where the beam front is at time t and whether it is striking Tower B (and where). */
export const beamState = (t: number) => {
  const o = beamOrigin(t);
  const d = beamDir(t);
  const reach = Math.max(0, (t - T_BEAM_ON) * BEAM_SPEED);
  const tFace = (towerBFace - o[2]) / d[2];
  const hit = add(o, mul(d, tFace));
  const onTower = Math.abs(hit[0] - TOWER_B.x) < TOWER_B.w / 2 && hit[1] < TOWER_B.h && reach >= tFace;
  return {o, d, length: onTower ? tFace : Math.min(reach, 420), hit: onTower ? hit : null};
};
/** First moment the beam front meets Tower B, and the cut height there. */
const beamHitStart = () => {
  for (let t = T_BEAM_ON; t < T_BEAM_OFF; t += 1 / 240) {
    const s = beamState(t);
    if (s.hit) return {t, y: s.hit[1]};
  }
  console.error(JSON.stringify({level: 'error', context: 'fight-world', message: 'beam never reaches Tower B; slice disabled'}));
  return {t: T_BEAM_OFF, y: TOWER_B.h + 1};
};

// ---------------------------------------------------------------------------------- build

export type FightWorld = {
  city: FacadeBox[];
  chunks: SolvedChunk[];
  chunkBoxes: FacadeBox[];
  shards: SolvedChunk[];
  smoke: Particle[];
  sparks: Particle[];
  cutY: number;
};

const ORANGE: V3 = [1.0, 0.45, 0.1];
const CYAN: V3 = [0.2, 0.75, 1.0];
const WHITE: V3 = [1, 0.92, 0.8];
const DUST: V3 = [0.3, 0.26, 0.26];

const burst = (out: Particle[], r: Rng, n: number, t0: number, at: V3, o: {speed: [number, number]; color: V3; life: [number, number]; size: [number, number]; grow?: number; drag?: number; acc?: V3; bias?: V3; alpha?: number; spread?: number; jitterT?: number}) => {
  for (let i = 0; i < n; i++) {
    const dir = norm(add(unitVector(r), o.bias ?? [0, 0, 0]));
    const s0 = range(r, o.size[0], o.size[1]);
    out.push({
      t0: t0 + range(r, 0, o.jitterT ?? 0),
      life: range(r, o.life[0], o.life[1]),
      p0: add(at, mul(unitVector(r), range(r, 0, o.spread ?? 0))),
      v0: mul(dir, range(r, o.speed[0], o.speed[1])),
      drag: o.drag ?? 0,
      acc: o.acc ?? [0, 0, 0],
      s0,
      s1: s0 * (o.grow ?? 1),
      color: o.color,
      alpha: o.alpha ?? 1,
      seed: r(),
    });
  }
};

export const buildFightWorld = (): FightWorld => {
  const t0 = performance.now();
  const r = mulberry32(7);
  const cityB = buildCity(r);
  const surfaceAt = makeSurface(cityB);
  const city: FacadeBox[] = cityB.map((b) => ({rest: [b.x, b.h / 2, b.z], size: [b.w, b.h, b.d], seed: b.seed}));
  const smoke: Particle[] = [];
  const sparks: Particle[] = [];
  const specs: ChunkSpec[] = [];
  const boxes: FacadeBox[] = [];
  const shardSpecs: ChunkSpec[] = [];

  // Tower A: Tide is driven through it along entry → exit.
  const entry = heroPos('tide', T_ENTRY);
  const exit = heroPos('tide', T_EXIT);
  const travel = norm(sub(exit, entry));
  const seedA = 0.37;
  for (const c of gridChunks([TOWER_A.x, 0, TOWER_A.z], [TOWER_A.w, TOWER_A.h, TOWER_A.d], [4, 20, 4])) {
    const {d, s} = segDist(c.rest, entry, exit);
    const R = 5.6;
    let release: ChunkSpec['release'];
    if (d < R + r() * 1.2) {
      const fall = 1 - d / (R + 1.2);
      const radial = norm(sub(c.rest, add(entry, mul(sub(exit, entry), s))));
      const v = add(add(mul(travel, 22 + 34 * fall), mul(radial, 7 + 6 * r())), mul(unitVector(r), 4));
      if (c.rest[2] > TOWER_A.d / 2 - 3.3) v[2] += 6; // front spall blows back out toward the attacker
      release = {t: T_ENTRY + s * (T_EXIT - T_ENTRY) + r() * 0.02, v, w: mul(unitVector(r), range(r, 2, 7))};
    }
    specs.push({rest: c.rest, size: c.size, release});
    boxes.push({rest: c.rest, size: c.size, seed: seedA, extP: c.extP, extN: c.extN});
  }
  for (const [tt, at, dir] of [[T_ENTRY, entry, mul(travel, -1)], [T_EXIT, exit, travel]] as const) {
    for (let i = 0; i < 110; i++) {
      const v = add(mul(dir, range(r, 12, 40)), mul(unitVector(r), range(r, 4, 14)));
      shardSpecs.push({rest: add(at, mul(unitVector(r), range(r, 0.5, 4))), size: [range(r, 0.25, 0.7), range(r, 0.04, 0.08), range(r, 0.25, 0.6)], release: {t: tt + r() * 0.05, v, w: mul(unitVector(r), range(r, 6, 18))}});
    }
    burst(smoke, r, 28, tt, at, {speed: [3, 14], color: DUST, life: [2.6, 4.2], size: [2.5, 4.5], grow: 3.2, drag: 1.4, acc: [0, 1.2, 0], bias: mul(dir, 1.1), spread: 3, alpha: 0.85, jitterT: 0.15});
    burst(sparks, r, 70, tt, at, {speed: [10, 38], color: mul(CYAN, 5), life: [0.4, 1.1], size: [0.12, 0.26], drag: 1.2, acc: [0, -14, 0], bias: mul(dir, 0.8), spread: 1.2});
    burst(sparks, r, 4, tt, at, {speed: [0, 1], color: mul(WHITE, 4), life: [0.25, 0.35], size: [9, 12], grow: 1.6, spread: 0.5});
  }

  // Tower B: the beam vaporises one storey and the floors above topple the way the beam swept (−x).
  const hitStart = beamHitStart();
  const nY = 20;
  const storey = TOWER_B.h / nY;
  const cutLayer = Math.floor(hitStart.y / storey);
  const cutY = (cutLayer + 1) * storey;
  const pivot = new THREE.Vector3(TOWER_B.x - TOWER_B.w / 2, cutY, TOWER_B.z);
  const topple = {
    at: (t: number) => {
      const tau = Math.max(0, t - T_TOPPLE);
      const theta = 0.5 * 2.0 * tau * tau;
      return {pos: new THREE.Vector3(-0.6 * tau * tau, -0.5 * 7 * tau * tau, 0), quat: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), theta), pivot};
    },
    breakAt: T_BREAK,
  };
  const seedB = 0.71;
  const sweepT = (x: number) => {
    // Beam sweeps from +x to −x across the face; a chunk is cut when the beam passes its x.
    for (let t = hitStart.t; t < T_BEAM_OFF; t += 1 / 240) {
      const s = beamState(t);
      if (s.hit && s.hit[0] <= x) return t;
    }
    return T_BEAM_OFF;
  };
  for (const c of gridChunks([TOWER_B.x, 0, TOWER_B.z], [TOWER_B.w, TOWER_B.h, TOWER_B.d], [4, nY, 4])) {
    const layer = c.idx[1];
    let spec: ChunkSpec = {rest: c.rest, size: c.size};
    if (layer === cutLayer) {
      const tc = sweepT(c.rest[0]) + c.idx[2] * 0.02;
      spec.release = {t: tc, v: add([range(r, -6, 6), range(r, 2, 9), range(r, 14, 30)], mul(unitVector(r), 3)), w: mul(unitVector(r), range(r, 3, 9))};
      burst(sparks, r, 10, tc, [c.rest[0], c.rest[1], towerBFace], {speed: [8, 30], color: mul(CYAN, 6), life: [0.3, 0.9], size: [0.12, 0.25], drag: 1, acc: [0, -14, 0], bias: [0, 0.3, -0.9]});
      burst(smoke, r, 3, tc, c.rest, {speed: [1, 5], color: DUST, life: [2.5, 3.8], size: [1.8, 2.6], grow: 2.4, drag: 1.2, acc: [0, 1, 0], alpha: 0.3});
    } else if (layer > cutLayer) {
      spec = {rest: c.rest, size: c.size, group: topple, kick: mul(unitVector(r), 2.5), release: {t: T_BREAK, v: [0, 0, 0], w: mul(unitVector(r), range(r, 0.5, 2.5))}};
    }
    specs.push(spec);
    boxes.push({rest: c.rest, size: c.size, seed: seedB, extP: c.extP, extN: c.extN});
  }

  const chunks = solveChunks(specs, surfaceAt);
  const shards = solveChunks(shardSpecs, surfaceAt);

  // Dust where heavy debris lands.
  for (const l of landings(chunks)) {
    if (l.t > 12) continue;
    burst(smoke, r, l.size > 3 ? 3 : 1, l.t, add(l.p, [0, 0.5, 0]), {speed: [2, 9], color: DUST, life: [3, 5], size: [l.size * 0.9, l.size * 1.4], grow: 3.4, drag: 1.1, acc: [0, 1.4, 0], bias: [0, 0.6, 0], alpha: 0.8});
  }

  // Mid-air impacts.
  const punchAt = add(heroPos('ember', T_PUNCH), [0, 0.3, -0.7]);
  for (const [tt, at, cols, scale] of [
    [T_COLLIDE, COLLIDE_AT, [ORANGE, CYAN], 1],
    [T_PUNCH, punchAt, [ORANGE, WHITE], 0.7],
    [T_CLASH, CLASH_AT, [ORANGE, CYAN], 1.8],
  ] as const) {
    burst(sparks, r, 6, tt, at, {speed: [0, 0.5], color: mul(WHITE, 6), life: [0.3, 0.5], size: [10 * scale, 14 * scale], grow: 2.2});
    for (const col of cols) burst(sparks, r, Math.round(90 * scale), tt, at, {speed: [15, 60], color: mul(col, 6), life: [0.4, 1.3], size: [0.14, 0.3], drag: 1.6, acc: [0, -9, 0], spread: 0.4});
    burst(smoke, r, Math.round(10 * scale), tt, at, {speed: [4, 12], color: [0.36, 0.32, 0.36], life: [1.6, 2.6], size: [1.5, 2.6], grow: 3, drag: 2, acc: [0, 0.6, 0], alpha: 0.35});
  }

  const shardBoxes = shardSpecs.length;
  console.log(JSON.stringify({timestamp: new Date().toISOString(), level: 'info', context: 'fight-world', message: 'world built', buildings: city.length, chunks: chunks.length, shards: shardBoxes, smoke: smoke.length, sparks: sparks.length, cutY, ms: Math.round(performance.now() - t0)}));
  return {city, chunks, chunkBoxes: boxes, shards, smoke, sparks, cutY};
};

/** Unit normal of the plane two heroes collide across (for orienting shock rings). */
export const collisionNormal = (a: V3, b: V3): V3 => norm(sub(a, b));
export const perpendicular = (n: V3): V3 => norm(cross(n, Math.abs(n[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0]));
