// Checks on a style that the format's schema cannot express: whether its colours can be read.
import type {StyleProblem} from 'channel-stack/style/index.mjs';

const HEX = /^#[0-9a-fA-F]{6}$/;

const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/** WCAG contrast ratio of two #RRGGBB colours, 1 to 21. */
export const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

type Style = Record<string, any>;
export const TEXT_MIN = 4.5;
const MARK_MIN = 3;

const toHex = (rgb: number[]): string => `#${rgb.map((c) => Math.round(c).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
const channels = (hex: string): number[] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/**
 * The shade of `fg` nearest to it (mixed toward black, or toward white) that reaches `min` against
 * every colour in `bgs`; null when neither direction gets there. Toward black is tried first when
 * the backgrounds are lighter than `fg`.
 */
export const passingShade = (fg: string, bgs: string[], min: number): string | null => {
  const worst = (hex: string) => Math.min(...bgs.map((b) => contrast(hex, b)));
  const lighterBgs = bgs.reduce((s, b) => s + luminance(b), 0) / bgs.length > luminance(fg);
  const from = channels(fg);
  for (const target of lighterBgs ? [0, 255] : [255, 0]) {
    const mix = (t: number) => toHex(from.map((c) => c + (target - c) * t));
    if (worst(mix(1)) < min) continue;
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 20; i++) {
      const mid = (lo + hi) / 2;
      if (worst(mix(mid)) >= min) hi = mid;
      else lo = mid;
    }
    return mix(hi);
  }
  return null;
};

/** Every legibility pairing of a style: the colour that must read, what it stands on, and how much
 * contrast it needs. Colours that are not #RRGGBB are skipped (the schema reports them). */
type Pairing = {path: string; fg: string; grounds: {path: string; bg: string}[]; min: number};
const pairings = (style: Style): Pairing[] => {
  const n = style.color?.neutrals ?? {};
  const out: Pairing[] = [];
  const add = (path: string, fg: unknown, grounds: [string, unknown][], min: number) => {
    if (typeof fg !== 'string' || !HEX.test(fg)) return;
    const valid = grounds.filter((g): g is [string, string] => typeof g[1] === 'string' && HEX.test(g[1])).map(([p, bg]) => ({path: p, bg}));
    if (valid.length) out.push({path, fg, grounds: valid, min});
  };
  for (const key of ['text', 'textSecondary']) {
    add(`color.neutrals.${key}`, n[key], [['color.neutrals.canvas', n.canvas], ['color.neutrals.panel', n.panel]], TEXT_MIN);
  }
  for (const [name, family] of Object.entries((style.color?.families ?? {}) as Record<string, Record<string, unknown>>)) {
    for (const shade of ['primary', 'tint']) add(`color.families.${name}.${shade}`, family[shade], [['color.neutrals.canvas', n.canvas]], MARK_MIN);
  }
  const looks = style.registers?.graphic?.looks ?? {};
  for (const [name, look] of Object.entries(looks as Record<string, Record<string, unknown>>)) {
    const ground: [string, unknown] = look.backdrop ? [`registers.graphic.looks.${name}.backdrop`, look.backdrop] : ['color.neutrals.canvas', n.canvas];
    add(`registers.graphic.looks.${name}.figure`, look.figure, [ground], MARK_MIN);
  }
  return out;
};

export type ShadeRepair = {path: string; from: string; to: string; min: number};

/**
 * Moves every failing foreground that is not in `fixed` to its nearest passing shade, in place.
 * Contrast is arithmetic, so it is enforced here rather than left to an agent that estimates it:
 * the hue the agent chose survives, only its lightness moves, and only as far as needed.
 */
export const repairLegibility = (style: Style, fixed: Set<string>): ShadeRepair[] => {
  const repairs: ShadeRepair[] = [];
  for (const p of pairings(style)) {
    if (fixed.has(p.path)) continue;
    const bgs = p.grounds.map((g) => g.bg);
    if (Math.min(...bgs.map((b) => contrast(p.fg, b))) >= p.min) continue;
    const to = passingShade(p.fg, bgs, p.min);
    if (!to) continue;
    const keys = p.path.split('.');
    let node: any = style;
    for (const k of keys.slice(0, -1)) node = node[k];
    node[keys.at(-1) as string] = to;
    repairs.push({path: p.path, from: p.fg, to, min: p.min});
  }
  return repairs;
};

/**
 * Legibility problems of a style: text against the canvas and the panel, the families' primaries
 * and tints as marks against the canvas, and the figures of the graphic looks against what they
 * stand in front of. Colours that are not #RRGGBB are left to the schema.
 */
export const lookProblems = (style: Style): StyleProblem[] => {
  const problems: StyleProblem[] = [];
  for (const p of pairings(style)) {
    for (const g of p.grounds) {
      const ratio = contrast(p.fg, g.bg);
      if (ratio < p.min) problems.push({path: p.path, message: `has a contrast of ${ratio.toFixed(2)}:1 against ${g.path} (${g.bg}); at least ${p.min}:1 is needed`});
    }
  }
  return problems;
};
