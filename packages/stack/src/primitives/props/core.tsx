// Shared machinery of the prop library. Props are authored in nominal units (their default size,
// anchor at the origin, y down) and drawn through <Sh>, which maps each path into world px. Only
// coordinates scale with `size`; stroke weights stay at the style's line weights, so a small prop
// and a large one share one printed line.
import React, {createContext, useContext} from 'react';
import {useCurrentFrame} from 'remotion';
import {C, EASE, W, prog, ramp, useUnits} from '../../style';
import {useLook} from '../look';
import {log} from '../../lib/log';

export type Weight = 'bold' | 'base' | 'thin' | 'hair';

/** Props every prop accepts. Lengths are world px (inside <Svg> or <Camera>). */
export type PropBase = {
  /** Anchor x: bottom-centre for ground-standing props, centre for handheld items. */
  x: number;
  /** Anchor y: the ground line for ground-standing props, the centre for handheld items. */
  y: number;
  /** Overall height in px; defaults to the prop's natural size next to a 320 px figure. */
  size?: number;
  /** Outline colour (default: the look's ink). */
  ink?: string;
  /** Flat fill colour (default: the look's fill). */
  fill?: string;
  /** Colour of the one meaningful highlight (e.g. F.orange.primary). Never applied unless passed. */
  accent?: string;
  /** Entrance frame: outlines draw on over `medium`, then fills fade in over `short`. Omit to show it drawn. */
  start?: number;
  opacity?: number;
};

type PaintCtx = {
  k: number;
  x: number;
  y: number;
  flip: 1 | -1;
  sy: number;
  ink: string;
  fill: string;
  accent?: string;
  /** Flat tone between fill (t = 0) and ink (t = 1), for secondary fills that stay in the look. */
  tone: (t: number) => string;
  /** Lit glass (windows, screens, lamps): lighter than the prop in either look. */
  bright: string;
  /** Unlit glass: darker than the prop in either look. */
  dim: string;
  /** True when the ink is lighter than the fill (light line art on a dark canvas). */
  inkIsLight: boolean;
  draw: number;
  fade: number;
  animated: boolean;
  small: boolean;
  px: (v: number) => number;
};

const Ctx = createContext<PaintCtx | null>(null);

export const usePaint = () => {
  const c = useContext(Ctx);
  if (!c) throw new Error('prop shapes must be rendered inside a PropFrame');
  return c;
};

const warned = new Set<string>();
/** Logs a prop input problem once per distinct message (renders run per frame). */
export const warnOnce = (prop: string, message: string, extra: Record<string, unknown> = {}) => {
  const key = `${prop}|${message}|${JSON.stringify(extra)}`;
  if (warned.has(key)) return;
  warned.add(key);
  log('warn', `props.${prop}`, message, extra);
};

/** Validated size: positive and finite, else the default (logged). */
export const sizeOf = (prop: string, size: number | undefined, nominal: number) => {
  if (size === undefined) return nominal;
  if (!(size > 0) || !Number.isFinite(size)) {
    warnOnce(prop, 'size must be a positive number; using the default', {size, default: nominal});
    return nominal;
  }
  return size;
};

/** Picks a value from a closed set, logging and falling back on anything else. */
export const oneOf = <T extends string>(prop: string, option: string, value: string | undefined, allowed: readonly T[], fallback: T): T => {
  if (value === undefined) return fallback;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  warnOnce(prop, `unknown ${option}; using ${fallback}`, {value, allowed});
  return fallback;
};

/**
 * Establishes the coordinate mapping and entrance state for one prop. `nominal` is the height the
 * prop is authored at; `flip` mirrors it about its anchor; `rotate` turns it about its anchor (deg).
 */
export const PropFrame: React.FC<{
  name: string;
  p: PropBase;
  nominal: number;
  /** Height the size refers to, when it differs from the authored height (e.g. variable-count stacks). */
  size?: number;
  flip?: 1 | -1;
  rotate?: number;
  squash?: number;
  /** Shift of the anchor in nominal units, e.g. to anchor a box at its centre instead of its base. */
  shift?: [number, number];
  children: React.ReactNode;
}> = ({name, p, nominal, size: sizeOverride, flip = 1, rotate = 0, squash = 1, shift = [0, 0], children}) => {
  const frame = useCurrentFrame();
  const {px, dur} = useUnits();
  const look = useLook();
  const size = sizeOverride ?? sizeOf(name, p.size, nominal);
  const animated = p.start !== undefined;
  const draw = animated ? prog(frame, p.start as number, dur('medium')) : 1;
  if (draw <= 0) return null;
  const fade = animated ? prog(frame, (p.start as number) + dur('medium') - dur('micro'), dur('short'), EASE.enter) : 1;
  const k = size / nominal;
  const ink = p.ink ?? look.ink;
  const fill = p.fill ?? look.fill;
  const tone = (t: number) => ramp([fill, ink], t);
  // Light-on-dark props brighten toward their ink; dark-on-light props toward the text white.
  const inkIsLight = luminance(ink) > luminance(fill);
  const value: PaintCtx = {
    k,
    x: p.x + flip * k * shift[0],
    y: p.y + k * shift[1],
    flip,
    sy: squash,
    ink,
    fill,
    accent: p.accent,
    tone,
    bright: inkIsLight ? tone(0.62) : ramp([fill, C.text], 1),
    dim: inkIsLight ? tone(0.05) : tone(0.22),
    inkIsLight,
    draw,
    fade,
    animated,
    small: size < 70,
    px,
  };
  return (
    <Ctx.Provider value={value}>
      <g opacity={p.opacity ?? 1} transform={rotate ? `rotate(${rotate} ${p.x} ${p.y})` : undefined}>
        {children}
      </g>
    </Ctx.Provider>
  );
};

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

// ---------- nominal path → world path ----------
const TOKEN = /[MLHVCSQTAZ]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi;
const fmt = (v: number) => (Math.round(v * 100) / 100).toString();

/** Maps an absolute-command path authored in nominal units into world px (scale, mirror, anchor). */
export const mapPath = (d: string, c: Pick<PaintCtx, 'k' | 'x' | 'y' | 'flip' | 'sy'>) => {
  const t = d.match(TOKEN) ?? [];
  const X = (v: number) => fmt(c.x + c.flip * c.k * v);
  const Y = (v: number) => fmt(c.y + c.sy * c.k * v);
  const out: string[] = [];
  let i = 0;
  let cmd = '';
  const n = () => parseFloat(t[i++]);
  while (i < t.length) {
    if (/^[A-Za-z]$/.test(t[i])) {
      cmd = t[i++];
      if (cmd !== cmd.toUpperCase()) {
        warnOnce('path', 'relative path commands are not supported in prop paths', {cmd});
        return '';
      }
      out.push(cmd);
      if (cmd === 'Z') continue;
    } else if (cmd === 'Z' || cmd === '') {
      i++;
      continue;
    }
    switch (cmd) {
      case 'M':
      case 'L':
      case 'T':
        out.push(X(n()), Y(n()));
        break;
      case 'H':
        out.push(X(n()));
        break;
      case 'V':
        out.push(Y(n()));
        break;
      case 'C':
        out.push(X(n()), Y(n()), X(n()), Y(n()), X(n()), Y(n()));
        break;
      case 'S':
      case 'Q':
        out.push(X(n()), Y(n()), X(n()), Y(n()));
        break;
      case 'A': {
        const rx = n(), ry = n(), rot = n(), large = n(), sweep = n();
        const mirrored = c.flip * Math.sign(c.sy) < 0;
        out.push(fmt(rx * c.k), fmt(ry * c.k * Math.abs(c.sy)), fmt(rot * c.flip), String(large), String(mirrored ? 1 - sweep : sweep), X(n()), Y(n()));
        break;
      }
      default:
        i++;
    }
  }
  return out.join(' ');
};

// ---------- nominal shape builders (all return absolute-command paths) ----------
type Radii = number | [number, number, number, number];
/** Rounded rectangle; (x, y) top-left; radii as one value or [tl, tr, br, bl]. */
export const rr = (x: number, y: number, w: number, h: number, r: Radii = 0) => {
  const [tl, tr, br, bl] = (typeof r === 'number' ? [r, r, r, r] : r).map((v) => Math.max(0, Math.min(v, w / 2, h / 2)));
  const arc = (rad: number, ex: number, ey: number) => (rad > 0 ? `A ${rad} ${rad} 0 0 1 ${ex} ${ey}` : `L ${ex} ${ey}`);
  return [
    `M ${x + tl} ${y} H ${x + w - tr}`,
    arc(tr, x + w, y + tr),
    `V ${y + h - br}`,
    arc(br, x + w - br, y + h),
    `H ${x + bl}`,
    arc(bl, x, y + h - bl),
    `V ${y + tl}`,
    arc(tl, x + tl, y),
    'Z',
  ].join(' ');
};
export const ell = (cx: number, cy: number, rx: number, ry: number) =>
  `M ${cx - rx} ${cy} A ${rx} ${ry} 0 1 1 ${cx + rx} ${cy} A ${rx} ${ry} 0 1 1 ${cx - rx} ${cy} Z`;
export const circ = (cx: number, cy: number, r: number) => ell(cx, cy, r, r);
export const line = (x1: number, y1: number, x2: number, y2: number) => `M ${x1} ${y1} L ${x2} ${y2}`;
export const poly = (pts: [number, number][], close = true) => pts.map(([px, py], i) => `${i ? 'L' : 'M'} ${px} ${py}`).join(' ') + (close ? ' Z' : '');

/** Polygon with rounded corners (quadratic fillets of radius r), for faceted outlines. */
export const roundPoly = (pts: [number, number][], r: number) => {
  const n = pts.length;
  const seg: string[] = [];
  for (let i = 0; i < n; i++) {
    const [px0, py0] = pts[(i - 1 + n) % n];
    const [px1, py1] = pts[i];
    const [px2, py2] = pts[(i + 1) % n];
    const d1 = Math.hypot(px0 - px1, py0 - py1), d2 = Math.hypot(px2 - px1, py2 - py1);
    const rr1 = Math.min(r, d1 / 2), rr2 = Math.min(r, d2 / 2);
    const a: [number, number] = [px1 + ((px0 - px1) / d1) * rr1, py1 + ((py0 - py1) / d1) * rr1];
    const b: [number, number] = [px1 + ((px2 - px1) / d2) * rr2, py1 + ((py2 - py1) / d2) * rr2];
    seg.push(`${i ? 'L' : 'M'} ${a[0]} ${a[1]} Q ${px1} ${py1} ${b[0]} ${b[1]}`);
  }
  return seg.join(' ') + ' Z';
};

const DOWN: Record<Weight, Weight> = {bold: 'base', base: 'thin', thin: 'hair', hair: 'hair'};

/**
 * One shape of a prop: a nominal path filled and/or stroked. Strokes take the prop's ink at a style
 * weight (one step lighter on props under 70 px) and draw on during the entrance; fills fade in.
 */
export const Sh: React.FC<{
  d: string;
  fill?: string;
  stroke?: string;
  w?: Weight;
  fillOpacity?: number;
}> = ({d, fill = 'none', stroke, w = 'base', fillOpacity = 1}) => {
  const c = usePaint();
  const st = stroke ?? c.ink;
  const path = mapPath(d, c);
  if (!path) return null;
  const stroked = st !== 'none';
  return (
    <path
      d={path}
      fill={fill}
      fillOpacity={fill !== 'none' ? c.fade * fillOpacity : undefined}
      stroke={st}
      strokeWidth={stroked ? c.px(W[c.small ? DOWN[w] : w]) : undefined}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...(c.animated && stroked ? {pathLength: 1, strokeDasharray: 1, strokeDashoffset: 1 - c.draw} : {})}
    />
  );
};
