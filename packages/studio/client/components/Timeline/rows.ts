// The seam between the arrangement view and its audio rows. The timeline owns the time axis
// (zoom, scroll, ruler, scenes channel, playhead); the audio rows are drawn by a component of their
// own that gets the geometry, paints its canvases when the timeline asks, and reuses the timeline's
// scrubbing. Any number of rows fit: the grid adds a row per head + track pair.
import type {PointerEvent, ReactNode} from 'react';
import {clog} from '../../log';
import {FADE_MAX} from '../../../shared/audioMix';

export type TimelineGeometry = {
  pxPerSec: number;
  /** Left padding of every track, px. */
  pad: number;
  /** Width of the row heads, px. */
  headW: number;
  fps: number;
  totalFrames: number;
  /** Seconds the time axis spans (the longer of the video and the voiceover). */
  duration: number;
  /** Seconds of the video. */
  videoDur: number;
  selectedRange: {start: number; end: number} | null;
};

/** Paints a row's canvases. `x0` is the scroll offset, `width` the visible track width, px. */
export type RowPainter = (g: TimelineGeometry, view: {x0: number; width: number}) => void;

export type ScrubHandlers = {
  onPointerDown(e: PointerEvent<HTMLDivElement>): void;
  onPointerMove(e: PointerEvent<HTMLDivElement>): void;
  onPointerUp(e: PointerEvent<HTMLDivElement>): void;
  onPointerCancel(e: PointerEvent<HTMLDivElement>): void;
};

export type TimelineRowsProps = {
  /** Changes on zoom, resize and selection. */
  geometry: TimelineGeometry;
  /** The timeline calls every painter on each redraw (scroll, zoom, resize, selection). */
  registerPainter(paint: RowPainter): () => void;
  /** Asks for a redraw on the next frame (the rows' own data changed). */
  requestRedraw(): void;
  /** Click or drag on a track to seek, as on the ruler. */
  scrub: ScrubHandlers;
  /** Timeline seconds under a pointer position. */
  timeAtClientX(clientX: number): number;
  /** Drawn over the voiceover track (the act bands while the designs are reviewed). */
  voiceOverlay: ReactNode;
  /** No project is open. */
  disabled: boolean;
};

/** Fade fader position (0 … 1) ↔ seconds, in 0.1 s steps. */
export const fadePos = (s: number) => s / FADE_MAX;
export const fadeSec = (p: number) => Math.round(p * FADE_MAX * 10) / 10;

export type PainterSet = {
  add(paint: RowPainter): () => void;
  paint(g: TimelineGeometry, view: {x0: number; width: number}): void;
  readonly size: number;
};

/** The painters of the timeline, called in the order they were added. One that throws is logged
 * once and does not stop the others. */
export const createPainterSet = (): PainterSet => {
  const painters = new Set<RowPainter>();
  const failed = new WeakSet<RowPainter>();
  return {
    add(paint) {
      painters.add(paint);
      return () => {
        painters.delete(paint);
      };
    },
    paint(g, view) {
      for (const p of painters) {
        try {
          p(g, view);
        } catch (err) {
          if (failed.has(p)) continue;
          failed.add(p);
          clog('error', 'timeline', 'row painter failed; its rows stay as they were', {painters: painters.size, x0: view.x0, width: view.width}, err);
        }
      }
    },
    get size() {
      return painters.size;
    },
  };
};
