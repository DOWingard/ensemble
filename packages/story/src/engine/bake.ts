// Turns art into pixels. A static Art is drawn once; a Rig is redrawn into the same canvas every
// exposure. Resolution is always handed in by the caller (the world derives it from how large the
// card gets on screen), never chosen by the art.

import {log} from './log';
import {Pen} from './pen';
import type {Art, Rig, Tick} from './types';
import {ctx2d} from './canvas';

export const DEFAULT_ANCHOR: [number, number] = [0.5, 1];

export interface Baked {
  canvas: HTMLCanvasElement;
  /** Pixels per centimetre actually used (may be lower than asked if the size cap was hit). */
  ppc: number;
}

function prepare(w: number, h: number, ppc: number, maxPx: number, canvas?: HTMLCanvasElement): {canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; ppc: number} {
  const k = Math.min(ppc, maxPx / w, maxPx / h);
  const pw = Math.max(2, Math.ceil(w * k));
  const ph = Math.max(2, Math.ceil(h * k));
  const c = canvas ?? document.createElement('canvas');
  if (c.width !== pw || c.height !== ph) {
    c.width = pw;
    c.height = ph;
  }
  const ctx = ctx2d(c);
  if (!ctx) {
    log('error', 'bake', 'no 2d context', {pw, ph});
    throw new Error(`cannot get a 2d context for a ${pw}x${ph} canvas`);
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, pw, ph);
  return {canvas: c, ctx, ppc: k};
}

export function bakeArt(art: Art, ppc: number, maxPx = 4096, canvas?: HTMLCanvasElement, flip = false): Baked {
  const p = prepare(art.w, art.h, ppc, maxPx, canvas);
  const [ax, ay] = art.anchor ?? DEFAULT_ANCHOR;
  p.ctx.setTransform(flip ? -p.ppc : p.ppc, 0, 0, p.ppc, (flip ? 1 - ax : ax) * art.w * p.ppc, ay * art.h * p.ppc);
  try {
    art.draw(new Pen(p.ctx, p.ppc, {seed: art.id, flipped: flip}));
  } catch (e) {
    log('error', 'bake', 'art draw failed', {art: art.id, ppc: p.ppc}, e);
    throw e;
  }
  return {canvas: p.canvas, ppc: p.ppc};
}

/** `flip` mirrors the puppet left-right; its shadows keep falling the same way. */
export function bakeRig<P extends object>(rig: Rig<P>, params: P, tick: Tick, ppc: number, o: {maxPx?: number; canvas?: HTMLCanvasElement; flip?: boolean; seed?: string} = {}): Baked {
  const p = prepare(rig.w, rig.h, ppc, o.maxPx ?? 3072, o.canvas);
  const [ax, ay] = rig.anchor ?? DEFAULT_ANCHOR;
  const axf = o.flip ? 1 - ax : ax;
  p.ctx.setTransform(o.flip ? -p.ppc : p.ppc, 0, 0, p.ppc, axf * rig.w * p.ppc, ay * rig.h * p.ppc);
  try {
    rig.draw(new Pen(p.ctx, p.ppc, {tick, seed: o.seed ?? rig.id, flipped: !!o.flip}), params, tick);
  } catch (e) {
    log('error', 'bake', 'rig draw failed', {rig: rig.id, frame: tick.frame, ppc: p.ppc}, e);
    throw e;
  }
  return {canvas: p.canvas, ppc: p.ppc};
}
