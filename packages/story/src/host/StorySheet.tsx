// An asset sheet: rigs and pieces of art laid out in a grid on one 2D canvas, each with its name
// under it. It is how an asset is looked at by itself (its rest pose, its named poses, its nine
// mouth shapes) without building a set around it. Everything is drawn on the CPU; no WebGL is
// involved, so a sheet costs a fraction of a staged scene.
//
// Rigs are drawn at the tick of the current frame, so stills taken at different frames show the
// boil of the parts.

import React, {useLayoutEffect, useRef, useState} from 'react';
import {AbsoluteFill, cancelRender, continueRender, delayRender, getRemotionEnvironment, useCurrentFrame, useVideoConfig} from 'remotion';
import {tickAt} from '../clock';
import {bakeArt, bakeRig} from '../engine/bake';
import {ctx2d} from '../engine/canvas';
import {log, warnOnce} from '../engine/log';
import {fontFor, look, lookId} from '../engine/look';
import type {Art, Asset, Rig, Tick} from '../engine/types';
import {VISEMES} from '../kit/face';
import {FONT_TIMEOUT_MS, identityOf, mountEnv, scenePhase, type SceneClock} from './mount';

/** 'art': every asset once (rigs at rest). 'poses': per rig its rest pose and each named pose. 'visemes': per rig its nine mouth shapes. */
export type SheetMode = 'art' | 'poses' | 'visemes';

export type StorySheetProps = {
  /** Rigs of any parameter shape sit on one sheet. */
  rigs?: Rig<any>[];
  arts?: Art[];
  mode?: SheetMode;
  /** What the studio runtime hands the scene about its beat. */
  scene: SceneClock;
};

/** One drawing of the sheet. */
export type SheetCell = {
  /** The text under the drawing. */
  label: string;
  asset: Asset;
  /** The parameters a rig is drawn with; null for art. */
  params: Record<string, unknown> | null;
};

/** Empty margin around a drawing, as a fraction of its cell. */
export const SHEET_PAD = 0.06;
/** Largest side of one drawing, px. */
const CELL_MAX_PX = 4096;

const copyParams = (p: object): Record<string, unknown> => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, Array.isArray(v) ? v.slice() : v]));

/** The drawings a sheet shows, in reading order: the art first, then each rig as the mode asks. */
export function sheetCells(rigs: Rig<any>[], arts: Art[], mode: SheetMode): SheetCell[] {
  const cells: SheetCell[] = arts.map((a) => ({label: a.id, asset: a, params: null}));
  for (const r of rigs) {
    const rest = copyParams(r.params);
    if (mode === 'poses') {
      cells.push({label: `${r.id} · rest`, asset: r, params: rest});
      for (const [name, pose] of Object.entries(r.poses ?? {})) cells.push({label: `${r.id} · ${name}`, asset: r, params: {...copyParams(r.params), ...copyParams(pose as object)}});
    } else if (mode === 'visemes' && 'mouth' in rest) {
      for (const v of VISEMES) cells.push({label: `${r.id} · ${v}`, asset: r, params: {...copyParams(r.params), mouth: v}});
    } else {
      // A rig without a mouth has no shapes to show; it appears once, at rest.
      cells.push({label: r.id, asset: r, params: rest});
    }
  }
  return cells;
}

/** The grid of `n` equal cells on a `width` × `height` sheet: columns chosen so cells keep roughly the sheet's proportions. */
export function sheetGrid(n: number, width: number, height: number): {cols: number; rows: number; cellW: number; cellH: number} {
  const count = Math.max(1, n);
  const cols = Math.min(count, Math.max(1, Math.ceil(Math.sqrt((count * width) / height))));
  const rows = Math.ceil(count / cols);
  return {cols, rows, cellW: width / cols, cellH: height / rows};
}

/** Scale (px per cm) and offset that centre a `w` × `h` cm drawing in a box, leaving the padding free. */
export function fitDrawing(w: number, h: number, boxW: number, boxH: number): {ppc: number; x: number; y: number} {
  const free = 1 - 2 * SHEET_PAD;
  const ppc = Math.max(1e-6, Math.min((boxW * free) / w, (boxH * free) / h));
  return {ppc, x: (boxW - w * ppc) / 2, y: (boxH - h * ppc) / 2};
}

/** Height of the label strip under a drawing, px. */
export function labelHeight(cellH: number): number {
  return Math.round(Math.max(14, Math.min(44, cellH * 0.1)));
}

const GENERIC_FAMILIES = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui']);
const familyCss = (family: string) => (/[,'"]/.test(family) || GENERIC_FAMILIES.has(family) ? family : `"${family}", sans-serif`);

function drawSheet(canvas: HTMLCanvasElement, scratch: HTMLCanvasElement, cells: SheetCell[], tick: Tick): void {
  const L = look();
  const ctx = ctx2d(canvas);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = L.swatches[0];
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (!cells.length) return;
  const g = sheetGrid(cells.length, canvas.width, canvas.height);
  const strip = labelHeight(g.cellH);
  const face = fontFor('label');
  cells.forEach((cell, i) => {
    const x0 = (i % g.cols) * g.cellW;
    const y0 = Math.floor(i / g.cols) * g.cellH;
    const fit = fitDrawing(cell.asset.w, cell.asset.h, g.cellW, g.cellH - strip);
    const baked =
      cell.asset.kind === 'art'
        ? bakeArt(cell.asset, fit.ppc, CELL_MAX_PX, scratch)
        : bakeRig(cell.asset, cell.params ?? cell.asset.params, tick, fit.ppc, {maxPx: CELL_MAX_PX, canvas: scratch});
    ctx.drawImage(baked.canvas, Math.round(x0 + (g.cellW - baked.canvas.width) / 2), Math.round(y0 + (g.cellH - strip - baked.canvas.height) / 2));
    ctx.font = `${face.weight} ${Math.round(strip * 0.6)}px ${familyCss(face.family)}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = L.ink;
    ctx.fillText(cell.label, x0 + g.cellW / 2, y0 + g.cellH - strip / 2, g.cellW * (1 - SHEET_PAD));
  });
}

const asError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));

/** Stop the render with this error. The renderer's own call throws after recording it. */
function cancel(error: Error): void {
  try {
    cancelRender(error);
  } catch {
    // Recorded; the caller decides what happens on the page.
  }
}

export const StorySheet: React.FC<StorySheetProps> = ({rigs, arts, mode = 'art', scene}) => {
  const frame = useCurrentFrame();
  const {width, height, fps, durationInFrames} = useVideoConfig();
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const scratchRef = useRef<HTMLCanvasElement | null>(null);

  const rendering = getRemotionEnvironment().isRendering;
  // Reading the look first makes a style without a usable story group fail here, in render.
  const L = look();
  const rate = L.exposure.rate;
  const held = tickAt(frame, {fps, frames: durationInFrames, phase: scenePhase(scene, fps, rate), rate});
  // Drawing code sees the exposure, not the frame: every frame of one exposure draws the same sheet.
  const tick: Tick = {t: held.t, now: held.t, frame: Math.round(held.t * fps), hold: held.hold, fps};
  const cells = sheetCells(rigs ?? [], arts ?? [], mode);
  if (!cells.length) warnOnce(`empty-sheet:${scene.id}`, 'sheet', 'sheet has nothing to show; pass rigs or arts', {sceneId: scene.id});
  // Everything the picture depends on: a hot-reloaded asset is a new object and redraws.
  const signature = [width, height, lookId(), tick.hold, ...cells.map((c) => `${identityOf(c.asset)}:${c.label}`)].join('|');

  const draw = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    drawSheet(canvas, (scratchRef.current ??= mountEnv().createCanvas()), cells, tick);
  };
  const drawRef = useRef(draw);
  drawRef.current = draw;
  const sceneId = scene.id;

  const failed = (e: unknown, what: string) => {
    const err = asError(e);
    log('error', 'sheet', what, {sceneId, frame}, err);
    setError(err);
    if (rendering) cancel(err);
  };
  const failedRef = useRef(failed);
  failedRef.current = failed;

  // Labels are canvas text: wait for the style's fonts once, with the renderer held, and put the
  // first drawing on the canvas before letting it go.
  useLayoutEffect(() => {
    let stale = false;
    const handle = delayRender(`story sheet ${sceneId}`);
    let waitFor: Promise<void>;
    try {
      waitFor = mountEnv().fontsReady(sceneId, FONT_TIMEOUT_MS);
    } catch (e) {
      waitFor = Promise.reject(e);
    }
    waitFor.then(
      () => {
        if (!stale) {
          try {
            drawRef.current();
            setReady(true);
          } catch (e) {
            failedRef.current(e, 'sheet could not be drawn');
            // A cancelled render keeps its handle; the player goes on to show the error.
            if (rendering) return;
          }
        }
        continueRender(handle);
      },
      (e) => {
        if (!stale) failedRef.current(e, 'sheet fonts not ready');
        if (stale || !rendering) continueRender(handle);
      },
    );
    return () => {
      stale = true;
    };
  }, [sceneId, rendering]);

  useLayoutEffect(() => {
    if (!ready) return;
    try {
      drawRef.current();
    } catch (e) {
      failedRef.current(e, 'sheet could not be drawn');
    }
  }, [ready, signature]);

  // Thrown from render so the scene's own error path shows it.
  if (error) throw error;

  return (
    <AbsoluteFill style={{backgroundColor: L.swatches[0]}}>
      <canvas ref={canvasRef} width={width} height={height} style={{width: '100%', height: '100%', display: 'block'}} />
    </AbsoluteFill>
  );
};
