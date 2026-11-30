// Deterministic randomness. Nothing in the engine, a scene or its art may call Math.random: every
// frame must be a pure function of its inputs so that stills and renders repeat exactly.

/** 32-bit hash of a string or number. */
export function hash(v: string | number): number {
  const s = typeof v === 'number' ? `#${v}` : v;
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 15;
  h = Math.imul(h, 2246822507);
  h ^= h >>> 13;
  return h >>> 0;
}

/** Seeded generator returning floats in [0, 1). */
export function rng(seed: string | number): () => number {
  let a = hash(seed) || 1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One float in [0, 1) for a key; handy for per-item variation. */
export function rand(key: string | number): number {
  return hash(key) / 4294967296;
}

/** Float in [lo, hi) for a key. */
export function randRange(key: string | number, lo: number, hi: number): number {
  return lo + rand(key) * (hi - lo);
}

const fade = (t: number) => t * t * (3 - 2 * t);
const lattice = (i: number, seed: number) => (Math.imul(i ^ seed, 2654435761) >>> 0) / 4294967296;

/** Smooth 1D value noise in [-1, 1]. */
export function noise1(x: number, seed: string | number = 0): number {
  const s = typeof seed === 'number' ? seed | 0 : hash(seed);
  const i = Math.floor(x);
  const f = fade(x - i);
  const a = lattice(i, s);
  const b = lattice(i + 1, s);
  return (a + (b - a) * f) * 2 - 1;
}

/** Smooth 2D value noise in [-1, 1]. */
export function noise2(x: number, y: number, seed: string | number = 0): number {
  const s = typeof seed === 'number' ? seed | 0 : hash(seed);
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = fade(x - ix);
  const fy = fade(y - iy);
  const l = (i: number, j: number) => lattice(Math.imul(i, 73856093) ^ Math.imul(j, 19349663), s);
  const a = l(ix, iy);
  const b = l(ix + 1, iy);
  const c = l(ix, iy + 1);
  const d = l(ix + 1, iy + 1);
  return (a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy) * 2 - 1;
}

/** Fractal noise: `octaves` layers of noise2, each at twice the frequency and half the amplitude. */
export function fbm2(x: number, y: number, seed: string | number = 0, octaves = 4): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  const s = typeof seed === 'number' ? seed | 0 : hash(seed);
  for (let o = 0; o < octaves; o++) {
    sum += amp * noise2(x, y, s + o * 1013);
    norm += amp;
    x *= 2;
    y *= 2;
    amp *= 0.5;
  }
  return sum / norm;
}
