// Shared test fixtures: a neutral story look and a fake world that records what the stage hands it,
// so the engine can be tested in Node with no DOM and no GPU.
import {lookFrom, setLook, type Look} from '../src/engine/look';
import type {Asset, Cam, CardLike, CardOpts, Place, Tick, WorldLike} from '../src/engine/types';

/** A `story` style group with neutral greys and off-whites (no channel's palette). */
export const NEUTRAL_STORY = {
  medium: 'plain flat cards',
  exposure: {rate: 12},
  shadow: {color: '#14161a', alpha: 0.4, blur: 1.5, reach: 1.0, lift: 0.35, direction: [0.5, 0.866]},
  sun: {direction: [0.42, -0.78, -0.46], tint: '#8c9099', radius: 3.5},
  grain: {amount: 0.5, fine: 9, coarse: 70},
  rim: {color: '#1f2228', width: 0.09, alpha: 0.16},
  edge: {wobble: 0.05},
  jitter: {position: 0.035, rotation: 0.22},
  shade: {dark: '#14161a', light: '#f7f4ee'},
  fog: {color: '#c9ccd2', near: 22, far: 120},
  backdrop: '#1f2228',
  ink: '#222222',
  face: {ink: '#1f2228', white: '#f7f4ee', mouth: '#4a3a3a', teeth: '#f7f4ee', tongue: '#c9837f', blush: '#d9a39b'},
  swatches: ['#f7f4ee', '#e6e1d8', '#cfc9bf', '#b4bac4', '#8c9099', '#6b707a', '#4a4f58', '#363a43', '#2a2d33', '#1f2228'],
};

/** A deep copy of the neutral style group wrapped as a style object. */
export const neutralStyle = (): {story: Record<string, unknown>} => ({story: structuredClone(NEUTRAL_STORY)});

export const NEUTRAL_LOOK: Look = lookFrom(neutralStyle());

export const useNeutralLook = (): Look => {
  setLook(NEUTRAL_LOOK);
  return NEUTRAL_LOOK;
};

/** Run `fn` with console output swallowed (the engine logs JSON lines on purpose in error paths). */
export const quiet = <T>(fn: () => T): T => {
  const saved = {log: console.log, warn: console.warn, error: console.error};
  console.log = console.warn = console.error = () => {};
  try {
    return fn();
  } finally {
    Object.assign(console, saved);
  }
};

export class FakeCard implements CardLike {
  visible = true;
  flip: boolean;
  params: Record<string, unknown> | null = null;
  opacity: number;
  placed: Required<Place> = {x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0, scale: 1};

  constructor(
    readonly name: string,
    readonly source: Asset,
    readonly opts: CardOpts,
  ) {
    this.flip = opts.flip ?? false;
    this.opacity = opts.opacity ?? 1;
    this.place(opts);
  }

  place(p: Place): void {
    this.placed = {x: p.x, y: p.y ?? 0, z: p.z, yaw: p.yaw ?? 0, pitch: p.pitch ?? 0, roll: p.roll ?? 0, scale: p.scale ?? 1};
  }
}

/** What a render saw: the camera, the tick and every card's state, as one comparable string. */
export type Snapshot = string;

export class FakeWorld implements WorldLike {
  generation = 0;
  readonly cards: FakeCard[] = [];
  readonly renders: {cam: Cam; tick: Tick; snapshot: Snapshot}[] = [];
  prepared: Cam[] = [];
  /** How many more `ensure` calls report unfinished work. */
  pendingEnsures = 0;
  ensures = 0;
  disposed = false;
  /** What the canvas currently shows: the snapshot of the last render. */
  shown: Snapshot | null = null;

  add(source: Asset, opts: CardOpts): FakeCard {
    const card = new FakeCard(opts.name ?? source.id, source, opts);
    this.cards.push(card);
    return card;
  }

  prepare(cams: Iterable<Cam>): void {
    this.prepared = [...cams].map((c) => structuredClone(c));
  }

  ensure(_cam: Cam, _tick: Tick, _budgetMs: number): boolean {
    this.ensures++;
    if (this.pendingEnsures > 0) {
      this.pendingEnsures--;
      if (this.pendingEnsures === 0) this.generation++;
      return this.pendingEnsures === 0;
    }
    return true;
  }

  progress(): {done: number; total: number} {
    return {done: this.pendingEnsures > 0 ? 0 : 1, total: 1};
  }

  snapshot(cam: Cam, tick: Tick): Snapshot {
    return JSON.stringify({cam, tick, cards: this.cards.map((c) => ({n: c.name, v: c.visible, f: c.flip, o: c.opacity, p: c.placed, params: c.params}))});
  }

  render(cam: Cam, tick: Tick): void {
    const snapshot = this.snapshot(cam, tick);
    this.renders.push({cam: structuredClone(cam), tick: {...tick}, snapshot});
    this.shown = snapshot;
  }

  dispose(): void {
    this.disposed = true;
  }
}
