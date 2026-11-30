// Colours for the showcase, chosen from the style's swatches by what each is like, not by where it
// sits in the list. A style may carry any swatches in any order, so "the fifth swatch" could be a
// loud orange in one style and a grey in the next; the showcase asks for the palest sheet, a quiet
// earth, a wood, a skin, and the strong colours nearest a hue, and gets the closest the style has.
// A role the swatches cannot fill is mixed from those they can.

import {mix, rgb} from '../engine/color';
import {look, lookId} from '../engine/look';

/** A swatch with how light it is (0…1), how strong (0 grey … about 0.3) and its hue in degrees
 * (about 30 red, 70 orange, 100 yellow, 145 green, 195 teal, 255 blue, 310 purple, 0 pink). */
export type Measured = {hex: string; l: number; c: number; h: number};

const lin = (v: number) => {
  const x = v / 255;
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
};

/** Lightness, strength and hue of a colour, in the OKLab space (where equal steps look equal). */
export const measure = (hex: string): Measured => {
  const [r, g, b] = rgb(hex).map(lin);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return {hex, l: L, c: Math.hypot(A, B), h: ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360};
};

const hueGap = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
const warm = (m: Measured) => hueGap(m.h, 70) <= 55;

export type Roles = {
  /** The palest sheet: paper, lit windows, cloth. */
  paper: string;
  /** The darkest: boots, hair, iron. */
  dark: string;
  /** A quiet light earth for the ground. */
  ground: string;
  /** A mid brown for wood and leather. */
  wood: string;
  /** A light warm sheet for skin. */
  skin: string;
  /** A pale quiet tone for stone and plaster. */
  stone: string;
  /** The strong colours of the style, the strongest first, no two of nearly the same hue. */
  accents: string[];
  /** The strong colour nearest a hue (degrees, as in `Measured`). */
  near(hue: number): string;
  /** A colour as it looks far away: moved toward the style's haze. */
  far(color: string, amount: number): string;
};

/** Below this strength a swatch reads as a neutral, not as a colour. */
const STRONG = 0.07;

const closest = (list: Measured[], score: (m: Measured) => number): Measured | null => {
  let best: Measured | null = null;
  let bestScore = Infinity;
  for (const m of list) {
    const s = score(m);
    if (s < bestScore) [best, bestScore] = [m, s];
  }
  return best;
};

/** The roles a list of swatches fills. Pure: the same swatches give the same roles. */
export const rolesOf = (swatches: readonly string[], haze: string): Roles => {
  const all = swatches.map(measure);
  const byLight = [...all].sort((a, b) => b.l - a.l);
  const paper = byLight[0].hex;
  const dark = byLight[byLight.length - 1].hex;
  const taken = new Set([paper, dark]);
  const free = (m: Measured) => !taken.has(m.hex);
  const take = (m: Measured | null, fallback: string) => {
    if (m) taken.add(m.hex);
    return m?.hex ?? fallback;
  };

  // The ground first: it covers the most of a picture, so it gets the quietest light earth.
  const ground = take(closest(all.filter((m) => free(m) && m.l > 0.62 && m.l < 0.9 && m.c < 0.09), (m) => m.c + (warm(m) ? 0 : 0.05) + Math.abs(m.l - 0.8) * 0.2), mix(paper, dark, 0.22));
  const wood = take(closest(all.filter((m) => free(m) && m.l > 0.4 && m.l < 0.74 && warm(m) && m.c > 0.03 && m.c < 0.13), (m) => Math.abs(m.l - 0.6) + hueGap(m.h, 65) / 400), mix(ground, dark, 0.4));
  const skin = take(closest(all.filter((m) => free(m) && m.l > 0.74 && m.l < 0.93 && warm(m) && m.c > 0.02 && m.c < 0.1), (m) => Math.abs(m.l - 0.85) + Math.abs(m.c - 0.06)), mix(paper, wood, 0.3));
  const stone = take(closest(all.filter((m) => free(m) && m.l > 0.7 && m.c < 0.07), (m) => m.c + Math.abs(m.l - 0.86) * 0.3), mix(paper, ground, 0.5));

  // Strong colours, the strongest first; one of nearly the same hue as one already taken is left out.
  const strong = all.filter((m) => m.c >= STRONG && m.l > 0.36 && m.l < 0.88 && m.hex !== wood && m.hex !== skin && m.hex !== ground).sort((a, b) => b.c - a.c);
  const picked: Measured[] = [];
  for (const m of strong) if (picked.every((p) => hueGap(p.h, m.h) >= 28 || Math.abs(p.l - m.l) >= 0.16)) picked.push(m);
  // A style of neutrals only still gets something to tell an awning from a wall.
  const accents = picked.length ? picked : [measure(mix(wood, dark, 0.3)), measure(mix(paper, wood, 0.5))];

  return {
    paper,
    dark,
    ground,
    wood,
    skin,
    stone,
    accents: accents.map((m) => m.hex),
    near: (hue) => (closest(accents, (m) => hueGap(m.h, hue) - m.c * 40) as Measured).hex,
    far: (color, amount) => mix(color, haze, Math.max(0, Math.min(1, amount))),
  };
};

let cached: {id: number; roles: Roles} | null = null;

/** The roles of the style that is loaded, worked out once per style. */
export const roles = (): Roles => {
  const id = lookId();
  if (cached?.id !== id) cached = {id, roles: rolesOf(look().swatches, look().fog.color)};
  return cached.roles;
};
