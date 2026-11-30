// The asset contract. Everything a story scene draws is one of these.
//
// Units: art is drawn in CENTIMETRES with x right and y DOWN, origin at the card's anchor.
// World placement (sets, scenes) is in METRES with y up and z toward the viewer; 1 cm of art is
// 0.01 m in the world.

import type {Pen} from './pen';

/** Mouth shapes (the common lip-sync letters): X rest, A closed, B teeth, C open, D wide, E round, F pucker, G teeth on lip, H tongue up. */
export type Viseme = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H' | 'X';

/** Time handed to drawing code. */
export interface Tick {
  /** Held local time, seconds: the time of the current exposure. Rigs animate on this. */
  t: number;
  /** Exact local time of the frame, seconds. */
  now: number;
  /** Scene-local frame. */
  frame: number;
  /** Exposure index (integer) on the scene's exposure grid. Boil and redraw keys use it. */
  hold: number;
  fps: number;
}

/** The tick for drawing outside a scene (asset sheets). */
export const STILL_TICK: Tick = {t: 0, now: 0, frame: 0, hold: 0, fps: 60};

/**
 * A static piece of art: a prop, a wall, a sign. Drawn once and reused.
 * The card spans x from -anchor[0]*w to (1-anchor[0])*w and y from -anchor[1]*h to (1-anchor[1])*h.
 * The default anchor [0.5, 1] puts the origin at the bottom centre, so art sits above y = 0.
 */
export interface Art {
  kind: 'art';
  id: string;
  /** Card size, cm. Anything drawn outside it is cut off. */
  w: number;
  h: number;
  anchor?: [number, number];
  /** What this is, in a few words; shown on contact sheets and asset lists. */
  desc: string;
  draw(g: Pen): void;
}

/** Parameters every character rig understands; the stage drives them automatically. */
export interface BaseParams {
  /** Mouth shape for lip sync. X is the rest mouth. */
  mouth: Viseme;
  /** 0 = eyes open, 1 = closed. */
  blink: number;
  /** Where the eyes point, each -1…1 (x right, y down). */
  look: [number, number];
}

/**
 * A puppet redrawn every exposure from its parameters. Character rigs include BaseParams; effect
 * rigs (a portal, a flag) may use any parameters.
 */
export interface Rig<P extends object = BaseParams> {
  kind: 'rig';
  id: string;
  w: number;
  h: number;
  anchor?: [number, number];
  /** What this is, in a few words; shown on contact sheets and asset lists. */
  desc: string;
  /** Rest values of every parameter. Numbers and number arrays tween; strings and booleans switch. */
  params: P;
  /** Named partial parameter sets, e.g. {wave: {armR: [140, 30]}}. */
  poses?: Record<string, Partial<P>>;
  draw(g: Pen, p: P, tick: Tick): void;
}

export type Asset = Art | Rig<any>;

export function defineArt(a: Omit<Art, 'kind'>): Art {
  return {kind: 'art', ...a};
}

export function defineRig<P extends object>(r: Omit<Rig<P>, 'kind'>): Rig<P> {
  return {kind: 'rig', ...r};
}

export type Vec3 = [number, number, number];

/** Where a card stands, metres and degrees. yaw turns about the vertical axis, pitch -90 lays a card flat on the ground face up. */
export interface Place {
  x: number;
  y?: number;
  z: number;
  yaw?: number;
  pitch?: number;
  roll?: number;
  scale?: number;
}

export interface CardOpts extends Place {
  name?: string;
  /** Shadow role (default 'both'). */
  shadow?: 'both' | 'cast' | 'receive' | 'none';
  /** false = ignores fog (sky, far backdrops that carry their own colour). */
  fog?: boolean;
  /** true = translucent card blended over what is behind it (ghosts, glows, glass). Casts no shadow. */
  blend?: boolean;
  opacity?: number;
  /** Multiply the card's colours, e.g. to grade a far row. */
  tint?: string;
  /** Largest texture side for this card, px (default 4096). */
  maxPx?: number;
  /** Mirror left-right. */
  flip?: boolean;
}

export interface Cam {
  pos: Vec3;
  look: Vec3;
  /** Vertical field of view, degrees. */
  fov: number;
  roll?: number;
}

/** The part of a world card the stage drives. */
export interface CardLike {
  readonly name: string;
  readonly source: Asset;
  readonly opts: CardOpts;
  visible: boolean;
  /** Mirror the drawing left-right (an actor facing left). */
  flip: boolean;
  /** For rigs: the parameters to draw with; replaced by the stage every frame. */
  params: Record<string, unknown> | null;
  /** Opacity of a blended card. */
  opacity: number;
  place(p: Place): void;
}

/**
 * The part of the world the stage calls. The WebGL world implements it; tests hand the stage a
 * fake so direction, timing and frame purity can be checked without a GPU.
 */
export interface WorldLike {
  /** Counts card uploads; a frame drawn after a new upload cannot reuse the previous pixels. */
  readonly generation: number;
  add(source: Asset, opts: CardOpts): CardLike;
  /** Fix every static card's texture density from the cameras the scene will use. Draws nothing. */
  prepare(cams: Iterable<Cam>): void;
  /**
   * Draw the static cards this frame needs and has not drawn yet, for at most `budgetMs` of work.
   * Returns false while cards remain to be drawn.
   */
  ensure(cam: Cam, tick: Tick, budgetMs: number, o?: {shadowSpan?: number}): boolean;
  /** Static cards the last `ensure` call needed, and how many of them are drawn. */
  progress(): {done: number; total: number};
  render(cam: Cam, tick: Tick, o?: {shadowSpan?: number}): void;
  dispose(): void;
}
