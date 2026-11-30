// Every 2D canvas in the stack goes through here. Chrome's accelerated 2D canvas (on SwiftShader in
// headless renders) can silently drop earlier paint when many large canvases are alive; CPU-backed
// canvases are deterministic, so `willReadFrequently` forces the software rasteriser.
import {log} from './log';

export type Ctx2D = CanvasRenderingContext2D;

export function ctx2d(c: HTMLCanvasElement): Ctx2D {
  const ctx = c.getContext('2d', {willReadFrequently: true});
  if (!ctx) {
    log('error', 'canvas', 'could not create a 2D context', {w: c.width, h: c.height});
    throw new Error(`2D context unavailable for a ${c.width}x${c.height} canvas`);
  }
  return ctx;
}
