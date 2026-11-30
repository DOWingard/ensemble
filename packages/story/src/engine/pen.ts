// The pen: the only way art gets onto a card. Every filled piece gets the material's surface
// texture, a darker rim at its outline, and a soft shadow on whatever already lies under it, so
// layering pieces is what creates depth. What the material is (paper, flat vector, paint) is the
// style's choice: the look's values decide how much of each effect shows, down to none at all. Shadows are composited only onto existing paint
// ('source-atop'), so a piece never throws a halo onto empty space; the shadow a whole card casts
// on other cards comes from the 3D light instead. Every look value (shadow, grain, rim, edge
// wobble, jitter, ink, fonts) is read from the style's look at call time.

import {alpha} from './color';
import {log, warnOnce} from './log';
import {fontFor, look, lookId} from './look';
import {hash, rand, rng} from './rand';
import {Shape, type Pt} from './shape';
import type {Art, Tick} from './types';
import {ctx2d} from './canvas';

type Ctx = CanvasRenderingContext2D;

export interface PieceOpts {
  /** Height above the piece underneath, cm; sets the size of the shadow. 0 = no shadow. */
  lift?: number;
  /** Surface texture multiplier (1 = the look's grain, 0 = none). */
  grain?: number;
  /** Draw the darker rim at the outline (default true). */
  edge?: boolean;
  /** Outline irregularity in cm (default: the look's edge wobble; 0 = exact). */
  wobble?: number;
}

export interface LineOpts {
  alpha?: number;
  dash?: number[];
  cap?: CanvasLineCap;
  /** Hand wobble in cm (default 0.03). */
  wobble?: number;
}

export interface TextOpts {
  /** Cap height-ish font size in cm. */
  size: number;
  /** Default: the look's ink. */
  color?: string;
  /** Typography role of the style whose family is used (default 'label'). */
  font?: string;
  /** Default: the role's weight. */
  weight?: number | string;
  align?: CanvasTextAlign;
  baseline?: CanvasTextBaseline;
  rot?: number;
  /** Letter spacing in cm. */
  spacing?: number;
  /** > 0 draws the letters as pieces lifted this many cm (shadow and texture). */
  lift?: number;
  italic?: boolean;
}

const FAR = 20000;
/** How far a wobbled outline can leave its shape, as a multiple of the wobble: the two octaves of
 * the outline noise add up to 1.35 at most. */
const WOBBLE_REACH = 1.5;
let grainFine: HTMLCanvasElement | null = null;
let grainCoarse: HTMLCanvasElement | null = null;
/** The look the grain tiles were made under; a new look rebuilds them. */
let grainLook = -1;
/** Generic CSS families, used unquoted. */
const GENERIC_FAMILIES = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui']);

/** CSS font-family value for a family name: quoted, with a generic fallback, unless it already is a list or a generic. */
function familyCss(family: string): string {
  return /[,'"]/.test(family) || GENERIC_FAMILIES.has(family) ? family : `"${family}", sans-serif`;
}

function grainTile(kind: 'fine' | 'coarse'): HTMLCanvasElement {
  const size = 256;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = ctx2d(c);
  const img = ctx.createImageData(size, size);
  const r = rng(`grain-${kind}`);
  if (kind === 'fine') {
    for (let i = 0; i < size * size; i++) {
      const v = 255 - Math.pow(r(), 2.2) * 60;
      img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v;
      img.data[i * 4 + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    // Fibres: short pale and dark hairs.
    for (let i = 0; i < 420; i++) {
      const x = r() * size;
      const y = r() * size;
      const a = r() * Math.PI;
      const l = 3 + r() * 12;
      ctx.strokeStyle = r() < 0.5 ? `rgba(255,255,255,${0.25 + r() * 0.35})` : `rgba(120,110,100,${0.18 + r() * 0.3})`;
      ctx.lineWidth = 0.6 + r() * 0.7;
      // Draw wrapped so the tile repeats without seams.
      for (const ox of [-size, 0, size])
        for (const oy of [-size, 0, size]) {
          ctx.beginPath();
          ctx.moveTo(x + ox, y + oy);
          ctx.lineTo(x + ox + Math.cos(a) * l, y + oy + Math.sin(a) * l);
          ctx.stroke();
        }
    }
  } else {
    // Low-frequency mottling: tileable value noise in three octaves, with no direction to it.
    const octave = (cells: number) => {
      const grid = Array.from({length: cells * cells}, () => r());
      const at = (i: number, j: number) => grid[(((j % cells) + cells) % cells) * cells + (((i % cells) + cells) % cells)];
      return (x: number, y: number) => {
        const fx = (x / size) * cells;
        const fy = (y / size) * cells;
        const ix = Math.floor(fx);
        const iy = Math.floor(fy);
        const ux = (fx - ix) * (fx - ix) * (3 - 2 * (fx - ix));
        const uy = (fy - iy) * (fy - iy) * (3 - 2 * (fy - iy));
        const a = at(ix, iy);
        const b = at(ix + 1, iy);
        const c2 = at(ix, iy + 1);
        const d = at(ix + 1, iy + 1);
        return a + (b - a) * ux + (c2 - a) * uy + (a - b - c2 + d) * ux * uy;
      };
    };
    const o1 = octave(5);
    const o2 = octave(11);
    const o3 = octave(23);
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const n = o1(x, y) * 0.55 + o2(x, y) * 0.3 + o3(x, y) * 0.15;
        const v = 255 - n * 34;
        const i = (y * size + x) * 4;
        img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
        img.data[i + 3] = 255;
      }
    ctx.putImageData(img, 0, 0);
  }
  return c;
}

/** A rectangle of whole canvas pixels. */
type PxRect = {x: number; y: number; w: number; h: number};

/** Canvas pixels added around a painted area: anti-aliasing reaches up to one pixel past an outline. */
const PAINT_PAD = 2;

/**
 * Where paint may have landed on a group's layer. A group is drawn on a layer as large as its card
 * and then laid onto the card twice, once as a blurred shadow. Both passes cost time in proportion
 * to the pixels they read, and a group (an arm, a hat) covers a small part of its card, so they
 * read only this area. It is never smaller than the paint: every drawing call adds the box of its
 * shape under the transform it is drawn with, grown by whatever the call adds around the shape,
 * and paint whose reach is not known makes the area the whole layer.
 */
class Painted {
  private x0 = Infinity;
  private y0 = Infinity;
  private x1 = -Infinity;
  private y1 = -Infinity;
  /** Paint of unknown reach landed: the area is the whole layer. */
  whole = false;

  /** Add an area given in canvas pixels. */
  add(x0: number, y0: number, x1: number, y1: number): void {
    if (!Number.isFinite(x0 + y0 + x1 + y1)) {
      this.whole = true;
      return;
    }
    if (x0 < this.x0) this.x0 = x0;
    if (y0 < this.y0) this.y0 = y0;
    if (x1 > this.x1) this.x1 = x1;
    if (y1 > this.y1) this.y1 = y1;
  }

  /** The area as whole pixels inside a `w` by `h` canvas; null when nothing was painted on it. */
  rect(w: number, h: number): PxRect | null {
    if (this.whole) return {x: 0, y: 0, w, h};
    const x0 = Math.max(0, Math.floor(this.x0) - PAINT_PAD);
    const y0 = Math.max(0, Math.floor(this.y0) - PAINT_PAD);
    const x1 = Math.min(w, Math.ceil(this.x1) + PAINT_PAD);
    const y1 = Math.min(h, Math.ceil(this.y1) + PAINT_PAD);
    return x1 > x0 && y1 > y0 ? {x: x0, y: y0, w: x1 - x0, h: y1 - y0} : null;
  }
}

const layerPool: HTMLCanvasElement[] = [];
/** What the last group left on a pooled layer: the only pixels the next group has to clear. */
const layerPaint = new WeakMap<HTMLCanvasElement, PxRect>();

/** A clear layer of the given size. */
function takeLayer(w: number, h: number): {layer: HTMLCanvasElement; ctx: Ctx} {
  const layer = layerPool.pop() ?? document.createElement('canvas');
  const left = layerPaint.get(layer);
  layerPaint.delete(layer);
  if (layer.width !== w || layer.height !== h) {
    // Sizing a canvas clears it.
    layer.width = w;
    layer.height = h;
    return {layer, ctx: ctx2d(layer)};
  }
  const ctx = ctx2d(layer);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (left) ctx.clearRect(left.x, left.y, left.w, left.h);
  else ctx.clearRect(0, 0, w, h);
  return {layer, ctx};
}

/** Return a layer to the pool; `painted` is where its paint is (null: none). */
function giveLayer(layer: HTMLCanvasElement, painted: PxRect | null): void {
  layerPaint.set(layer, painted ?? {x: 0, y: 0, w: 0, h: 0});
  layerPool.push(layer);
}

export class Pen {
  /** The canvas the pen draws on now: the card, or the layer of the group being drawn. */
  private cur: Ctx;
  /** Where paint has landed on the layer of the group being drawn; null outside a group. */
  private painted: Painted | null = null;
  /** Pixels per centimetre of the card being drawn. */
  readonly ppc: number;
  readonly tick: Tick | null;
  private readonly seed: string;
  /** The card is being drawn mirrored (a character facing left); lettering is un-mirrored. */
  readonly flipped: boolean;
  private readonly pxW: number;
  private readonly pxH: number;
  private partIndex = 0;
  private fine: CanvasPattern | null = null;
  private coarse: CanvasPattern | null = null;
  private patternLook = -1;

  constructor(ctx: Ctx, ppc: number, o: {tick?: Tick | null; seed?: string; flipped?: boolean} = {}) {
    this.cur = ctx;
    this.ppc = ppc;
    this.tick = o.tick ?? null;
    this.seed = o.seed ?? 'card';
    this.flipped = o.flipped ?? false;
    this.pxW = ctx.canvas.width;
    this.pxH = ctx.canvas.height;
  }


  /**
   * The canvas context itself, for drawing the pen has no call for. What is drawn through it is
   * not followed, so the group being drawn is laid down over its whole layer (slower, never wrong).
   */
  get ctx(): Ctx {
    if (this.painted) this.painted.whole = true;
    return this.cur;
  }

  /**
   * Note that paint may land in `box` (card centimetres, under the transform in force), grown by
   * `pad` centimetres on every side. A box without extent (a shape with no points) paints nothing.
   */
  private mark(box: {x0: number; y0: number; x1: number; y1: number}, pad = 0): void {
    const p = this.painted;
    if (!p || p.whole) return;
    if (box.x0 > box.x1 || box.y0 > box.y1) return;
    const m = this.cur.getTransform();
    const xs = [box.x0 - pad, box.x1 + pad];
    const ys = [box.y0 - pad, box.y1 + pad];
    for (const x of xs)
      for (const y of ys) {
        const px = m.a * x + m.c * y + m.e;
        const py = m.b * x + m.d * y + m.f;
        p.add(px, py, px, py);
      }
  }

  /** Held seconds into the scene (0 on asset sheets). */
  get t(): number {
    return this.tick?.t ?? 0;
  }

  // ------------------------------------------------------------------ pieces

  /** Lay down one piece of the material. This is the main drawing call. */
  piece(shape: Shape, color: string, o: PieceOpts = {}): this {
    const ctx = this.cur;
    const L = look();
    const wobble = o.wobble ?? L.edge.wobble;
    const path = shape.path(wobble);
    const lift = o.lift ?? L.shadow.lift;
    const box = shape.bbox();
    // The wobbled outline leaves the shape by at most 1.35 times the wobble. The shadow, the grain
    // and the rim stay on paint that is there or inside the outline.
    this.mark(box, Math.max(0, wobble) * WOBBLE_REACH);
    if (lift > 0) this.shadowOnto((c) => c.fill(path, 'evenodd'), lift);
    ctx.fillStyle = color;
    ctx.fill(path, 'evenodd');
    const big = Math.min(box.w, box.h) * this.ppc > 6;
    const grain = (o.grain ?? 1) * L.grain.amount;
    if (grain > 0 && big) this.grainOver((c) => c.fill(path, 'evenodd'), grain, hash(`${box.x0.toFixed(1)}:${box.y0.toFixed(1)}:${color}`));
    if (o.edge !== false && big) {
      ctx.save();
      ctx.clip(path, 'evenodd');
      ctx.lineWidth = L.rim.width * 2;
      ctx.strokeStyle = alpha(L.rim.color, L.rim.alpha);
      ctx.stroke(path);
      ctx.restore();
    }
    return this;
  }

  /**
   * Draw several pieces as one object that casts one shadow, e.g. a whole arm over a torso.
   * Pieces inside still shadow each other. `alpha` fades the whole group.
   */
  group(lift: number, fn: () => void, o: {alpha?: number} = {}): this {
    const main = this.cur;
    const outer = this.painted;
    const {layer, ctx: lctx} = takeLayer(this.pxW, this.pxH);
    lctx.setTransform(main.getTransform());
    const mine = new Painted();
    this.cur = lctx;
    this.painted = mine;
    try {
      fn();
    } catch (e) {
      log('error', 'pen', 'group draw failed', {seed: this.seed}, e);
      throw e;
    } finally {
      this.cur = main;
      this.painted = outer;
    }
    // Only the part of the layer that holds paint is laid down: the rest is empty, and reading it
    // (above all through the shadow's blur) is where the time of a large card would go. The paint
    // lands exactly as it would from the whole layer. The shadow can differ from a whole-layer blur
    // by one level of 255 in a few pixels of a card, because the blur rounds by the area it is given.
    const r = mine.rect(this.pxW, this.pxH);
    if (r) {
      // What lands on an enclosing group's layer: the paint itself (its shadow only falls on paint
      // that is already there).
      outer?.add(r.x, r.y, r.x + r.w, r.y + r.h);
      main.save();
      main.setTransform(1, 0, 0, 1, 0, 0);
      if (lift > 0) {
        main.save();
        main.globalCompositeOperation = 'source-atop';
        this.applyShadow(main, lift);
        // The blur reads past the paint by about its own size; the area the shadow is made from
        // leaves that much room, so the faint end of the shadow is not cut short.
        const reach = Math.ceil(main.shadowBlur) + PAINT_PAD;
        const x0 = Math.max(0, r.x - reach);
        const y0 = Math.max(0, r.y - reach);
        const w = Math.min(this.pxW, r.x + r.w + reach) - x0;
        const h = Math.min(this.pxH, r.y + r.h + reach) - y0;
        main.shadowOffsetX += FAR;
        main.drawImage(layer, x0, y0, w, h, x0 - FAR, y0, w, h);
        main.restore();
      }
      main.globalAlpha = o.alpha ?? 1;
      main.drawImage(layer, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h);
      main.restore();
    }
    giveLayer(layer, r);
    return this;
  }

  private applyShadow(ctx: Ctx, lift: number): void {
    const sh = look().shadow;
    ctx.shadowColor = alpha(sh.color, sh.alpha);
    ctx.shadowBlur = Math.max(0.5, lift * this.ppc * sh.blur);
    ctx.shadowOffsetX = sh.direction[0] * lift * this.ppc * sh.reach;
    ctx.shadowOffsetY = sh.direction[1] * lift * this.ppc * sh.reach;
  }

  /** Paint only the shadow of `draw`, and only onto paint that is already there. */
  private shadowOnto(draw: (c: Ctx) => void, lift: number): void {
    const ctx = this.cur;
    ctx.save();
    const m = ctx.getTransform();
    // The shape itself is drawn far off-canvas; only its shadow, offset back, lands on the card.
    ctx.setTransform(m.a, m.b, m.c, m.d, m.e - FAR, m.f);
    ctx.globalCompositeOperation = 'source-atop';
    this.applyShadow(ctx, lift);
    ctx.shadowOffsetX += FAR;
    ctx.fillStyle = '#000';
    draw(ctx);
    ctx.restore();
  }

  private grainOver(draw: (c: Ctx) => void, strength: number, key: number): void {
    const ctx = this.cur;
    const id = lookId();
    if (!this.fine || !this.coarse || this.patternLook !== id) {
      if (!grainFine || !grainCoarse || grainLook !== id) {
        grainFine = grainTile('fine');
        grainCoarse = grainTile('coarse');
        grainLook = id;
      }
      this.fine = ctx.createPattern(grainFine, 'repeat');
      this.coarse = ctx.createPattern(grainCoarse, 'repeat');
      this.patternLook = id;
      if (!this.fine || !this.coarse) {
        warnOnce('grain-pattern', 'pen', 'could not create grain pattern; drawing without grain');
        return;
      }
    }
    const {fine, coarse} = look().grain;
    const ox = (key % 977) / 7;
    const oy = ((key >>> 10) % 977) / 7;
    ctx.save();
    ctx.globalCompositeOperation = 'multiply';
    ctx.globalAlpha = Math.min(1, strength);
    this.coarse.setTransform(new DOMMatrix().translate(ox, oy).scale(coarse / 256));
    ctx.fillStyle = this.coarse;
    draw(ctx);
    // Fine fibres only show when a centimetre covers enough pixels to resolve them.
    if (this.ppc > 5) {
      ctx.globalAlpha = Math.min(1, strength * Math.min(1, (this.ppc - 5) / 10));
      this.fine.setTransform(new DOMMatrix().translate(ox, oy).scale(fine / 256));
      ctx.fillStyle = this.fine;
      draw(ctx);
    }
    ctx.restore();
  }

  // ------------------------------------------------------------------ marks on pieces

  /** A pen, pencil or marker line (open or closed shape, or a list of points). Width in cm. */
  line(shape: Shape | Pt[], color: string, width: number, o: LineOpts = {}): this {
    const ctx = this.cur;
    const s = Array.isArray(shape) ? new Shape([shape], false) : shape;
    const wobble = o.wobble ?? 0.03;
    // A stroke reaches half its width past the line, a square cap 0.71 of it.
    this.mark(s.bbox(), Math.abs(width) + Math.max(0, wobble) * WOBBLE_REACH);
    ctx.save();
    ctx.globalAlpha = o.alpha ?? 1;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = o.cap ?? 'round';
    ctx.lineJoin = 'round';
    if (o.dash) ctx.setLineDash(o.dash);
    ctx.stroke(s.path(wobble));
    ctx.restore();
    return this;
  }

  /** Flat colour over existing paint, clipped to a shape: blush, a stain, form shading. No shadow or grain. */
  tint(shape: Shape, color: string, o: {alpha?: number; blend?: GlobalCompositeOperation} = {}): this {
    const ctx = this.cur;
    // The default lands only on paint that is there; another blend may paint the whole shape.
    if (o.blend && o.blend !== 'source-atop') this.mark(shape.bbox());
    ctx.save();
    ctx.globalCompositeOperation = o.blend ?? 'source-atop';
    ctx.globalAlpha = o.alpha ?? 1;
    ctx.fillStyle = color;
    ctx.fill(shape.path(0), 'evenodd');
    ctx.restore();
    return this;
  }

  /** Stipple: dots spread inside a shape. `spacing` and `r` in cm; `vary` randomises dot size (0…1). */
  dots(shape: Shape, color: string, o: {spacing: number; r: number; seed?: string | number; vary?: number; alpha?: number; margin?: number}): this {
    const ctx = this.cur;
    // Dots are centred inside the shape; `vary` only makes them smaller unless it is negative.
    this.mark(shape.bbox(), Math.abs(o.r) * (1 + Math.abs(o.vary ?? 0.4)));
    const pts = shape.scatter(o.spacing, o.seed ?? 1, o.margin ?? o.r);
    const r = rng(`${o.seed ?? 1}:r`);
    ctx.save();
    ctx.globalAlpha = o.alpha ?? 1;
    ctx.fillStyle = color;
    ctx.beginPath();
    for (const [x, y] of pts) {
      const rad = o.r * (1 - (o.vary ?? 0.4) * r());
      ctx.moveTo(x + rad, y);
      ctx.arc(x, y, rad, 0, Math.PI * 2);
    }
    ctx.fill();
    ctx.restore();
    return this;
  }

  /** Parallel pen lines clipped to a shape. `angle` in degrees, `spacing` and `width` in cm. */
  hatch(shape: Shape, color: string, o: {angle?: number; spacing: number; width: number; alpha?: number; seed?: string | number}): this {
    const ctx = this.cur;
    const b = shape.bbox();
    this.mark(b);
    const r = rng(o.seed ?? 'hatch');
    const a = ((o.angle ?? 45) * Math.PI) / 180;
    const reach = Math.hypot(b.w, b.h);
    ctx.save();
    ctx.clip(shape.path(0), 'evenodd');
    ctx.globalAlpha = o.alpha ?? 1;
    ctx.strokeStyle = color;
    ctx.lineWidth = o.width;
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (let d = -reach; d <= reach; d += o.spacing) {
      const j = (r() - 0.5) * o.spacing * 0.3;
      const cx = b.cx + Math.cos(a + Math.PI / 2) * (d + j);
      const cy = b.cy + Math.sin(a + Math.PI / 2) * (d + j);
      ctx.moveTo(cx - Math.cos(a) * reach, cy - Math.sin(a) * reach);
      ctx.lineTo(cx + Math.cos(a) * reach, cy + Math.sin(a) * reach);
    }
    ctx.stroke();
    ctx.restore();
    return this;
  }

  /** Text. With `lift` the letters are pieces (shadow and texture); without, they are printed ink. */
  text(str: string, x: number, y: number, o: TextOpts): this {
    const L = look();
    const face = fontFor(o.font ?? 'label');
    /** Moves `c` to the text's own frame and sets its type; the caller saves and restores. */
    const set = (c: Ctx) => {
      c.translate(x, y);
      // Under a mirrored card, flip the glyphs back about their anchor so words stay readable.
      const m = c.getTransform();
      const mirrored = m.a * m.d - m.b * m.c < 0;
      if (mirrored) c.scale(-1, 1);
      if (o.rot) c.rotate(((mirrored ? -o.rot : o.rot) * Math.PI) / 180);
      c.font = `${o.italic ? 'italic ' : ''}${o.weight ?? face.weight} ${o.size}px ${familyCss(face.family)}`;
      c.textAlign = o.align ?? 'center';
      c.textBaseline = o.baseline ?? 'middle';
      if (o.spacing) (c as Ctx & {letterSpacing: string}).letterSpacing = `${o.spacing}px`;
    };
    const draw = (c: Ctx) => {
      c.save();
      set(c);
      c.fillText(str, 0, 0);
      c.restore();
    };
    const ctx = this.cur;
    if (this.painted && !this.painted.whole) {
      // The ink box of the words as the canvas measures them, with half a letter height to spare.
      ctx.save();
      set(ctx);
      const tm = ctx.measureText(str);
      this.mark({x0: -tm.actualBoundingBoxLeft, y0: -tm.actualBoundingBoxAscent, x1: tm.actualBoundingBoxRight, y1: tm.actualBoundingBoxDescent}, Math.abs(o.size) * 0.5 + Math.abs(o.spacing ?? 0));
      ctx.restore();
    }
    if (o.lift && o.lift > 0) {
      this.shadowOnto(draw, o.lift);
      ctx.fillStyle = o.color ?? L.ink;
      draw(ctx);
      this.grainOver(draw, L.grain.amount, hash(str));
    } else {
      ctx.fillStyle = o.color ?? L.ink;
      draw(ctx);
    }
    return this;
  }

  // ------------------------------------------------------------------ structure

  /**
   * A movable part: draws `fn` in a frame moved to (x, y) and rotated by `rot` degrees (clockwise
   * on screen) about that point. Nest parts to build a skeleton. On a rig, each part is re-laid
   * with a tiny stop-motion jitter every exposure.
   */
  part(x: number, y: number, rot: number, fn: () => void, o: {sx?: number; sy?: number; still?: boolean} = {}): this {
    const ctx = this.cur;
    ctx.save();
    ctx.translate(x, y);
    const i = this.partIndex++;
    let jr = 0;
    const jit = look().jitter;
    if (this.tick && !o.still && (jit.position > 0 || jit.rotation > 0)) {
      const k = `${this.seed}:${i}:${this.tick.hold}`;
      ctx.translate((rand(k + 'x') - 0.5) * 2 * jit.position, (rand(k + 'y') - 0.5) * 2 * jit.position);
      jr = (rand(k + 'r') - 0.5) * 2 * jit.rotation;
    }
    if (rot || jr) ctx.rotate(((rot + jr) * Math.PI) / 180);
    if (o.sx !== undefined || o.sy !== undefined) ctx.scale(o.sx ?? 1, o.sy ?? 1);
    try {
      fn();
    } finally {
      ctx.restore();
    }
    return this;
  }

  /** Draw another piece of art here (a held prop, a repeated ornament). Its anchor lands on (x, y). */
  art(a: Art, x: number, y: number, o: {rot?: number; scale?: number; flip?: boolean} = {}): this {
    return this.part(
      x,
      y,
      o.rot ?? 0,
      () => {
        try {
          a.draw(this);
        } catch (e) {
          log('error', 'pen', 'inline art failed', {art: a.id}, e);
          throw e;
        }
      },
      {sx: (o.scale ?? 1) * (o.flip ? -1 : 1), sy: o.scale ?? 1, still: true},
    );
  }

  /** Restrict drawing inside `fn` to a shape. */
  clip(shape: Shape, fn: () => void): this {
    const ctx = this.cur;
    ctx.save();
    ctx.clip(shape.path(0), 'evenodd');
    try {
      fn();
    } finally {
      ctx.restore();
    }
    return this;
  }

  /** Cut a hole through everything drawn so far on this card (or in the current group). */
  hole(shape: Shape): this {
    const ctx = this.cur;
    ctx.save();
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fill(shape.path(look().edge.wobble), 'evenodd');
    ctx.restore();
    return this;
  }

  /** A slow idle oscillation in -1…1, different per seed: breathing, sway, flicker. */
  sway(seed: string | number, period = 3.5): number {
    const ph = rand(`${seed}:ph`) * Math.PI * 2;
    return Math.sin((this.t / period) * Math.PI * 2 + ph);
  }
}

export {alpha};
