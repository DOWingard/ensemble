// Runtime view of the channel style file. Everything visual in a scene should come from here.
import {Easing, interpolate, useVideoConfig} from 'remotion';
// Font files live in the repository (src/fonts): a render never fetches one from the network.
import {loadFont as loadNewsreader} from '../fonts/Newsreader';
import {loadFont as loadManrope} from '../fonts/Manrope';
import {loadFont as loadCaveat} from '../fonts/Caveat';
import {loadFont as loadAnton} from '../fonts/Anton';
import {loadFont as loadBebasNeue} from '../fonts/BebasNeue';
import {loadFont as loadArchivoBlack} from '../fonts/ArchivoBlack';
import {loadFont as loadOswald} from '../fonts/Oswald';
import style from 'channel-style';
import {log} from '../lib/log';

export const S = style;
export const C = style.color.neutrals;
export const F = style.color.families;

// Fonts are selected by name in the style file. Every family the stack carries has a loader; a
// family is loaded only when a role names it.
const LOADERS: Record<string, (weights: string[]) => string> = {
  Newsreader: (w) => loadNewsreader('normal', {weights: w, subsets: ['latin']}).fontFamily,
  Manrope: (w) => loadManrope('normal', {weights: w, subsets: ['latin']}).fontFamily,
  Caveat: (w) => loadCaveat('normal', {weights: w, subsets: ['latin']}).fontFamily,
  Anton: (w) => loadAnton('normal', {weights: w, subsets: ['latin']}).fontFamily,
  BebasNeue: (w) => loadBebasNeue('normal', {weights: w, subsets: ['latin']}).fontFamily,
  ArchivoBlack: (w) => loadArchivoBlack('normal', {weights: w, subsets: ['latin']}).fontFamily,
  Oswald: (w) => loadOswald('normal', {weights: w, subsets: ['latin']}).fontFamily,
};
type Role = keyof typeof style.typography.roles;
const roleFamily = (role: Role): string => {
  const r = style.typography.roles[role];
  const loader = LOADERS[r.family];
  if (!loader) {
    log('error', 'style', 'no font loader for family named in style file', {role, family: r.family});
    throw new Error(`The style names the font family "${r.family}" for ${role} text, which the stack does not carry (it carries ${Object.keys(LOADERS).join(', ')})`);
  }
  const weights = [String(r.weight), ...('emphasisWeight' in r ? [String(r.emphasisWeight)] : [])];
  return loader(weights);
};
export const FONT: Record<Role, string> = {
  display: roleFamily('display'),
  body: roleFamily('body'),
  label: roleFamily('label'),
  annotation: roleFamily('annotation'),
};

const bez = (b: number[]) => Easing.bezier(b[0], b[1], b[2], b[3]);
export const EASE = {
  standard: bez(style.motion.easing.standard),
  enter: bez(style.motion.easing.enter),
  exit: bez(style.motion.easing.exit),
};

export type Dur = keyof typeof style.motion.durations;
export const W = style.line.weights;

/** Lengths in the style file are px at a 1080-px short side; times are seconds. */
export const useUnits = () => {
  const {width, height, fps} = useVideoConfig();
  const k = Math.min(width, height) / 1080;
  return {
    px: (v: number) => v * k,
    f: (seconds: number) => Math.round(seconds * fps),
    dur: (d: Dur) => Math.round(style.motion.durations[d] * fps),
    fps,
  };
};

/** 0→1 progress of an animation starting at `start` frames lasting `len` frames. A length that
 * rounds to no frames (a style may set a duration to zero) is a step at `start`. */
export const prog = (frame: number, start: number, len: number, ease = EASE.standard) =>
  len > 0 ? interpolate(frame, [start, start + len], [0, 1], {extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: ease}) : frame >= start ? 1 : 0;

// ---- colour: OKLab interpolation (style.color.interpolation = "oklab") ----
const toLin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toSrgb = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const hexToOklab = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => toLin(parseInt(hex.slice(i, i + 2), 16) / 255));
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
};
const oklabToHex = ([L, a, b]: number[]) => {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const rgb = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
  return '#' + rgb.map((c) => Math.round(Math.min(1, Math.max(0, toSrgb(c))) * 255).toString(16).padStart(2, '0')).join('');
};
/** Sample a multi-stop ramp at t ∈ [0, 1] in OKLab. */
export const ramp = (stops: string[], t: number) => {
  const x = Math.min(1, Math.max(0, t)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const [p, q] = [hexToOklab(stops[i]), hexToOklab(stops[i + 1])];
  const u = x - i;
  return oklabToHex(p.map((v, j) => v + (q[j] - v) * u));
};
/** Multiply a colour's lightness (used for matte 3D shading). */
export const shade = (hex: string, k: number) => {
  const [L, a, b] = hexToOklab(hex);
  return oklabToHex([L * k, a * k, b * k]);
};
