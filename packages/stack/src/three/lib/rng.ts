// Seeded randomness. Every parallel render tab must build the identical world, so scenes never
// call Math.random(); they derive all variation from a seed.

export type Rng = () => number;

export const mulberry32 = (seed: number): Rng => {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

export const range = (r: Rng, a: number, b: number) => a + (b - a) * r();

/** Uniform direction on the unit sphere. */
export const unitVector = (r: Rng): [number, number, number] => {
  const z = 2 * r() - 1;
  const a = 2 * Math.PI * r();
  const s = Math.sqrt(1 - z * z);
  return [s * Math.cos(a), z, s * Math.sin(a)];
};
