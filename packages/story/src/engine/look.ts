// The look of story scenes. Nothing here is a constant: every value comes from the `story` group of
// the channel's style file, validated once and frozen. Art code never hard-codes these values; it
// calls the pen, and the pen reads the look at call time, so a different style changes every card.

import {log} from './log';

export type Hex = string;

export interface Look {
  /** What the world is made of, in words. Read by the agents that write art and scenes; the engine draws nothing from it. */
  medium: string;
  /** The colours every piece of art is drawn from, light to dark. */
  swatches: Hex[];
  /** Clear colour behind every card. */
  backdrop: Hex;
  /** Default distance fog, metres. */
  fog: {color: Hex; near: number; far: number};
  /** Surface texture strength of the material (0…1, 0 = none) and the two texture tile sizes in cm. */
  grain: {amount: number; fine: number; coarse: number};
  /** Contact shadow of a piece on the card beneath it; lengths in cm, direction a unit vector (x right, y down). */
  shadow: {color: Hex; alpha: number; blur: number; reach: number; lift: number; direction: [number, number]};
  /** Card-on-card shadow in the world: direction light travels (world space, y up), shadow tint, PCF radius. */
  sun: {direction: [number, number, number]; tint: Hex; radius: number};
  /** Darker rim at a piece's outline. */
  rim: {color: Hex; width: number; alpha: number};
  /** How far outlines stray from the exact shape, cm (0 = exact). */
  edge: {wobble: number};
  /** End points of shade(colour, k) for k in -1…1. */
  shade: {dark: Hex; light: Hex};
  /** Drawings per second for held animation. */
  exposure: {rate: number};
  /** Per-exposure drift of rig parts: position (cm) and rotation (degrees). */
  jitter: {position: number; rotation: number};
  /** Default line and text colour. */
  ink: Hex;
  face: {ink: Hex; white: Hex; mouth: Hex; teeth: Hex; tongue: Hex; blush: Hex};
}

export interface LookProblem {
  /** Dotted path of the offending key, e.g. `story.shadow.alpha`. */
  path: string;
  message: string;
}

export const NO_STORY_GROUP = 'The style has no "story" group. Story scenes need a style whose channel type allows the story stack.';

const HEX = /^#[0-9a-fA-F]{6}$/;

type Check = (v: unknown) => string | null;
const num =
  (lo = -Infinity, hi = Infinity, loOpen = false): Check =>
  (v) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return 'must be a number';
    if (loOpen ? v <= lo : v < lo) return loOpen ? `must be greater than ${lo}` : `must be at least ${lo}`;
    if (v > hi) return `must be at most ${hi}`;
    return null;
  };
const hex: Check = (v) => (typeof v === 'string' && HEX.test(v) ? null : 'must be a colour written #rrggbb');
const vec =
  (n: number): Check =>
  (v) => {
    if (!Array.isArray(v) || v.length !== n || v.some((x) => typeof x !== 'number' || !Number.isFinite(x))) return `must be a list of ${n} numbers`;
    if (Math.hypot(...v) < 1e-9) return 'must not be the zero vector';
    return null;
  };

/** Every key of the group with its check. Order is the order problems are reported in. */
const SPEC: Record<string, Record<string, Check> | Check> = {
  medium: (v) => (typeof v === 'string' ? null : 'must be a string'),
  swatches: (v) => {
    if (!Array.isArray(v)) return 'must be a list of colours';
    if (v.length < 6 || v.length > 24) return `must hold 6 to 24 colours (has ${v.length})`;
    const bad = v.findIndex((c) => hex(c) !== null);
    return bad >= 0 ? `entry ${bad} must be a colour written #rrggbb` : null;
  },
  backdrop: hex,
  fog: {color: hex, near: num(0), far: num(0)},
  grain: {amount: num(0, 1), fine: num(0, Infinity, true), coarse: num(0, Infinity, true)},
  shadow: {color: hex, alpha: num(0, 1), blur: num(0), reach: num(0), lift: num(0), direction: vec(2)},
  sun: {direction: vec(3), tint: hex, radius: num(0, 8)},
  rim: {color: hex, width: num(0), alpha: num(0, 1)},
  edge: {wobble: num(0)},
  shade: {dark: hex, light: hex},
  exposure: {rate: num(6, 30)},
  jitter: {position: num(0), rotation: num(0)},
  ink: hex,
  face: {ink: hex, white: hex, mouth: hex, teeth: hex, tongue: hex, blush: hex},
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Everything wrong with the `story` group of a style, as paths and messages; empty when the group
 * is valid. Pure and DOM-free, so a style validator can run it before a style is adopted.
 */
export function lookProblems(style: unknown): LookProblem[] {
  const group = isObj(style) ? style.story : undefined;
  if (group === undefined) return [{path: 'story', message: NO_STORY_GROUP}];
  if (!isObj(group)) return [{path: 'story', message: 'must be an object'}];
  const out: LookProblem[] = [];
  for (const [key, spec] of Object.entries(SPEC)) {
    const path = `story.${key}`;
    const v = group[key];
    if (typeof spec === 'function') {
      if (v === undefined) out.push({path, message: 'is missing'});
      else {
        const m = spec(v);
        if (m) out.push({path, message: m});
      }
      continue;
    }
    if (v === undefined) {
      out.push({path, message: 'is missing'});
      continue;
    }
    if (!isObj(v)) {
      out.push({path, message: 'must be an object'});
      continue;
    }
    for (const [sub, check] of Object.entries(spec)) {
      const sv = v[sub];
      if (sv === undefined) out.push({path: `${path}.${sub}`, message: 'is missing'});
      else {
        const m = check(sv);
        if (m) out.push({path: `${path}.${sub}`, message: m});
      }
    }
  }
  const fog = group.fog;
  if (isObj(fog) && typeof fog.near === 'number' && typeof fog.far === 'number' && fog.far <= fog.near) out.push({path: 'story.fog.far', message: 'must be greater than story.fog.near'});
  return out;
}

function deepFreeze<T>(o: T): T {
  if (typeof o === 'object' && o !== null) {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

/** Validate the style's `story` group and return it as a frozen look, shadow direction normalised. Throws on any problem. */
export function lookFrom(style: {story?: unknown}): Look {
  const problems = lookProblems(style);
  if (problems.length) {
    for (const p of problems) log('error', 'look', 'story look is not valid', {path: p.path, problem: p.message});
    if (problems.length === 1 && problems[0].message === NO_STORY_GROUP) throw new Error(NO_STORY_GROUP);
    const list = problems.map((p) => `${p.path} ${p.message}`).join('; ');
    throw new Error(`The style's "story" group is not valid: ${list}.`);
  }
  // Copied key by key: the caller's style object stays untouched and unknown keys are dropped.
  const g = style.story as Look;
  const [dx, dy] = g.shadow.direction;
  const len = Math.hypot(dx, dy);
  const out: Look = {
    medium: g.medium,
    swatches: [...g.swatches],
    backdrop: g.backdrop,
    fog: {color: g.fog.color, near: g.fog.near, far: g.fog.far},
    grain: {amount: g.grain.amount, fine: g.grain.fine, coarse: g.grain.coarse},
    shadow: {color: g.shadow.color, alpha: g.shadow.alpha, blur: g.shadow.blur, reach: g.shadow.reach, lift: g.shadow.lift, direction: [dx / len, dy / len]},
    sun: {direction: [...g.sun.direction] as [number, number, number], tint: g.sun.tint, radius: g.sun.radius},
    rim: {color: g.rim.color, width: g.rim.width, alpha: g.rim.alpha},
    edge: {wobble: g.edge.wobble},
    shade: {dark: g.shade.dark, light: g.shade.light},
    exposure: {rate: g.exposure.rate},
    jitter: {position: g.jitter.position, rotation: g.jitter.rotation},
    ink: g.ink,
    face: {ink: g.face.ink, white: g.face.white, mouth: g.face.mouth, teeth: g.face.teeth, tongue: g.face.tongue, blush: g.face.blush},
  };
  return deepFreeze(out);
}

let current: Look | null = null;
let source: (() => Look) | null = null;
let id = 0;

/** Use this look from now on. */
export function setLook(l: Look): void {
  current = l;
  source = null;
  id++;
}

/**
 * Register how to build the look without building it yet. The first `look()` call builds it, so an
 * invalid style fails where a scene first draws (inside React render, where the scene's error path
 * catches it) rather than while modules load, which would take every scene of a bundle down.
 */
export function setLookSource(make: () => Look): void {
  current = null;
  source = make;
  id++;
}

/** The current look; throws when none was set or the registered style is not valid. */
export function look(): Look {
  if (current) return current;
  if (source) {
    current = source();
    return current;
  }
  log('error', 'look', 'story look read before a style was set', {path: 'story'});
  throw new Error(NO_STORY_GROUP);
}

/** Counts look changes; caches whose content depends on the look key on it. */
export function lookId(): number {
  return id;
}

/** A typography role as canvas text needs it. */
export interface FontFace {
  /** CSS font family as the page loaded it. */
  family: string;
  weight: number;
}

const FALLBACK_FONT: FontFace = {family: 'sans-serif', weight: 600};
let fonts: Record<string, FontFace> = {};
let warned = new Set<string>();

/** The families and weights of the style's typography roles, keyed by role name. */
export function setFonts(map: Record<string, FontFace>): void {
  fonts = {...map};
  warned = new Set();
}

/** Font of a typography role; falls back to the `label` role, then to the generic sans-serif face. */
export function fontFor(role: string): FontFace {
  const f = fonts[role] ?? fonts.label;
  if (f && fonts[role]) return f;
  if (!warned.has(role)) {
    warned.add(role);
    log('warn', 'look', 'unknown typography role; using a fallback font', {role, known: Object.keys(fonts), fallback: f ? 'label' : FALLBACK_FONT.family});
  }
  return f ?? FALLBACK_FONT;
}
