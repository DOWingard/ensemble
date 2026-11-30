// The pen lays a group down from the part of its layer that holds paint. These tests draw on a fake
// canvas that knows where every fill, stroke and word lands, and check that the part laid down
// holds all of it, is not the whole layer, and sits where the whole layer would have put it.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {useNeutralLook} from './helpers';

type M = [number, number, number, number, number, number];
type Box = {x0: number; y0: number; x1: number; y1: number};
type Draw = {src: Box; dst: Box; shadow: boolean; from: FakeCanvas};

const mul = (m: M, n: M): M => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const at = (m: M, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const grow = (b: Box | null, x: number, y: number, pad = 0): Box => ({
  x0: Math.min(b?.x0 ?? Infinity, x - pad),
  y0: Math.min(b?.y0 ?? Infinity, y - pad),
  x1: Math.max(b?.x1 ?? -Infinity, x + pad),
  y1: Math.max(b?.y1 ?? -Infinity, y + pad),
});
const inside = (inner: Box, outer: Box) => inner.x0 >= outer.x0 && inner.y0 >= outer.y0 && inner.x1 <= outer.x1 && inner.y1 <= outer.y1;

class FakePath {
  pts: [number, number][] = [];
  moveTo(x: number, y: number) {
    this.pts.push([x, y]);
  }
  lineTo(x: number, y: number) {
    this.pts.push([x, y]);
  }
  closePath() {}
}

class FakeCtx {
  m: M = [1, 0, 0, 1, 0, 0];
  private saved: {m: M; op: string; lineWidth: number; clipBox: Box | null}[] = [];
  /** The canvas pixels a clip lets paint reach; null without a clip. */
  private clipBox: Box | null = null;
  private current: [number, number, number][] = [];
  /** Where paint has landed on this canvas, in its pixels (paint that only lands on paint is left out). */
  paint: Box | null = null;
  draws: Draw[] = [];
  clears: Box[] = [];
  globalCompositeOperation = 'source-over';
  globalAlpha = 1;
  lineWidth = 1;
  shadowBlur = 0;
  shadowOffsetX = 0;
  shadowOffsetY = 0;
  shadowColor = '';
  fillStyle: unknown = '';
  strokeStyle: unknown = '';
  lineCap = 'butt';
  lineJoin = 'miter';
  font = '';
  textAlign = 'start';
  textBaseline = 'alphabetic';
  letterSpacing = '0px';

  constructor(readonly canvas: FakeCanvas) {}

  getTransform() {
    const [a, b, c, d, e, f] = this.m;
    return {a, b, c, d, e, f};
  }
  setTransform(a: number | {a: number; b: number; c: number; d: number; e: number; f: number}, b?: number, c?: number, d?: number, e?: number, f?: number) {
    this.m = typeof a === 'object' ? [a.a, a.b, a.c, a.d, a.e, a.f] : [a, b!, c!, d!, e!, f!];
  }
  translate(x: number, y: number) {
    this.m = mul(this.m, [1, 0, 0, 1, x, y]);
  }
  rotate(r: number) {
    this.m = mul(this.m, [Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0]);
  }
  scale(x: number, y: number) {
    this.m = mul(this.m, [x, 0, 0, y, 0, 0]);
  }
  save() {
    this.saved.push({m: [...this.m] as M, op: this.globalCompositeOperation, lineWidth: this.lineWidth, clipBox: this.clipBox});
  }
  restore() {
    const s = this.saved.pop();
    if (!s) return;
    this.m = s.m;
    this.clipBox = s.clipBox;
    this.globalCompositeOperation = s.op;
    this.lineWidth = s.lineWidth;
    this.shadowBlur = this.shadowOffsetX = this.shadowOffsetY = 0;
  }
  /** Paint that can land on empty canvas: everything but the modes that keep to paint that is there. */
  private adds() {
    return !['source-atop', 'destination-out', 'multiply'].includes(this.globalCompositeOperation);
  }
  private land(points: [number, number][], pad = 0) {
    if (!this.adds()) return;
    // The length a unit of user space covers on the canvas, at most.
    const k = Math.max(Math.hypot(this.m[0], this.m[1]), Math.hypot(this.m[2], this.m[3]));
    let box: Box | null = null;
    for (const [x, y] of points) {
      const [px, py] = at(this.m, x, y);
      // Paint drawn far off the canvas only to throw a shadow back onto it lands nowhere.
      if (px < -5000) continue;
      box = grow(box, px, py, pad * k);
    }
    if (!box) return;
    const c = this.clipBox;
    if (c) box = {x0: Math.max(box.x0, c.x0), y0: Math.max(box.y0, c.y0), x1: Math.min(box.x1, c.x1), y1: Math.min(box.y1, c.y1)};
    if (box.x0 > box.x1 || box.y0 > box.y1) return;
    this.paint = grow(grow(this.paint, box.x0, box.y0), box.x1, box.y1);
  }
  beginPath() {
    this.current = [];
  }
  moveTo(x: number, y: number) {
    this.current.push([x, y, 0]);
  }
  lineTo(x: number, y: number) {
    this.current.push([x, y, 0]);
  }
  arc(x: number, y: number, r: number) {
    this.current.push([x, y, r]);
  }
  rect() {}
  clip(path?: FakePath | string) {
    if (!(path instanceof FakePath)) return;
    let box: Box | null = null;
    for (const [x, y] of path.pts) box = grow(box, ...at(this.m, x, y));
    const c = this.clipBox;
    this.clipBox = box && c ? {x0: Math.max(box.x0, c.x0), y0: Math.max(box.y0, c.y0), x1: Math.min(box.x1, c.x1), y1: Math.min(box.y1, c.y1)} : (box ?? c);
  }
  setLineDash() {}
  fill(path?: FakePath | string) {
    if (path instanceof FakePath) this.land(path.pts);
    else for (const [x, y, r] of this.current) this.land([[x, y]], r);
  }
  stroke(path?: FakePath) {
    if (path instanceof FakePath) this.land(path.pts, this.lineWidth / 2);
    else this.land(this.current.map(([x, y]) => [x, y] as [number, number]), this.lineWidth / 2);
  }
  measureText(s: string) {
    return {actualBoundingBoxLeft: s.length * 3, actualBoundingBoxRight: s.length * 3, actualBoundingBoxAscent: 4, actualBoundingBoxDescent: 2};
  }
  fillText(s: string, x: number, y: number) {
    const t = this.measureText(s);
    this.land([
      [x - t.actualBoundingBoxLeft, y - t.actualBoundingBoxAscent],
      [x + t.actualBoundingBoxRight, y - t.actualBoundingBoxAscent],
      [x - t.actualBoundingBoxLeft, y + t.actualBoundingBoxDescent],
      [x + t.actualBoundingBoxRight, y + t.actualBoundingBoxDescent],
    ]);
  }
  clearRect(x: number, y: number, w: number, h: number) {
    this.clears.push({x0: x, y0: y, x1: x + w, y1: y + h});
    if (this.paint && x <= this.paint.x0 && y <= this.paint.y0 && x + w >= this.paint.x1 && y + h >= this.paint.y1) this.paint = null;
  }
  drawImage(from: FakeCanvas, ...a: number[]) {
    const [sx, sy, sw, sh, dx, dy] = a.length === 2 ? [0, 0, from.width, from.height, a[0], a[1]] : a;
    const shadow = this.shadowBlur > 0;
    this.draws.push({src: {x0: sx, y0: sy, x1: sx + sw, y1: sy + sh}, dst: {x0: dx, y0: dy, x1: dx + sw, y1: dy + sh}, shadow, from});
    // What the picture holds lands where it is put (the shadow pass only darkens paint).
    const p = from.ctx.paint;
    if (!shadow && p && this.adds()) {
      this.paint = grow(this.paint, Math.max(p.x0, sx) + dx - sx, Math.max(p.y0, sy) + dy - sy);
      this.paint = grow(this.paint, Math.min(p.x1, sx + sw) + dx - sx, Math.min(p.y1, sy + sh) + dy - sy);
    }
  }
  createPattern() {
    return {setTransform() {}};
  }
  createImageData(w: number, h: number) {
    return {data: new Uint8ClampedArray(w * h * 4)};
  }
  putImageData() {}
  isPointInPath() {
    return true;
  }
}

class FakeCanvas {
  private w = 300;
  private h = 150;
  readonly ctx: FakeCtx = new FakeCtx(this);
  sized = 0;
  get width() {
    return this.w;
  }
  set width(v: number) {
    this.w = v;
    this.sized++;
    this.ctx.paint = null;
  }
  get height() {
    return this.h;
  }
  set height(v: number) {
    this.h = v;
    this.sized++;
    this.ctx.paint = null;
  }
  getContext() {
    return this.ctx;
  }
}

Object.assign(globalThis, {
  document: {createElement: () => new FakeCanvas()},
  Path2D: FakePath,
  DOMMatrix: class {
    translate() {
      return this;
    }
    scale() {
      return this;
    }
  },
});

// Imported after the canvas stand-ins exist: the pen and the shapes look for them when they draw.
const {Pen} = await import('../src/engine/pen');
const {S} = await import('../src/engine/shape');

const W = 2000;
const H = 1600;
const PPC = 10;
/** The far-off place the pen draws a layer at so that only its shadow lands on the card. */
const FAR = 20000;

/** A pen on a card of W by H pixels whose origin (cm) is the middle of the card. */
const penOn = () => {
  useNeutralLook();
  const card = new FakeCanvas();
  card.width = W;
  card.height = H;
  card.ctx.setTransform(PPC, 0, 0, PPC, W / 2, H / 2);
  return {card, pen: new Pen(card.ctx as unknown as CanvasRenderingContext2D, PPC, {seed: 'test'})};
};

const area = (b: Box) => (b.x1 - b.x0) * (b.y1 - b.y0);

/** Draws one group and returns what was laid down from its layer. */
const laid = (card: FakeCanvas, from = 0) => {
  const draws = card.ctx.draws.slice(from);
  return {shadow: draws.find((d) => d.shadow), plain: draws.find((d) => !d.shadow), draws};
};

test('a group is laid down from the part of its layer that holds its paint', () => {
  const {card, pen} = penOn();
  pen.group(0.6, () => {
    pen.piece(S.rect(-20, -30, 12, 9), '#888');
    pen.part(8, 5, 30, () => pen.piece(S.circle(0, 0, 3), '#777'));
  });
  const {shadow, plain} = laid(card);
  assert.ok(shadow && plain, 'a lifted group is laid down as a shadow and as itself');
  const paint = plain.from.ctx.paint!;
  assert.ok(paint, 'the fake canvas saw the paint');
  assert.ok(inside(paint, plain.src), `the paint ${JSON.stringify(paint)} is inside the part laid down ${JSON.stringify(plain.src)}`);
  assert.ok(inside(plain.src, shadow.src), 'the shadow is made from at least as much, with room for its blur');
  assert.ok(area(shadow.src) < (W * H) / 4, 'a small group does not read its whole layer');
  assert.deepEqual([plain.dst.x0 - plain.src.x0, plain.dst.y0 - plain.src.y0], [0, 0], 'the paint lands where the whole layer would have put it');
  assert.deepEqual([shadow.dst.x0 - shadow.src.x0, shadow.dst.y0 - shadow.src.y0], [-FAR, 0], 'the layer is drawn far off the card for its shadow, unmoved otherwise');
  for (const v of [...Object.values(plain.src), ...Object.values(shadow.src)]) assert.ok(Number.isInteger(v), 'the part is whole pixels');
  assert.ok(shadow.src.x0 >= 0 && shadow.src.y0 >= 0 && shadow.src.x1 <= W && shadow.src.y1 <= H, 'and lies on the layer');
});

test('every kind of mark a group can hold is inside the part laid down', () => {
  const marks: Record<string, (pen: InstanceType<typeof Pen>) => void> = {
    piece: (pen) => pen.piece(S.blob(30, -20, 9, 'b'), '#888', {wobble: 0.8}),
    'thick line': (pen) => pen.line([[-60, 40], [-20, 60], [10, 45]], '#222', 6, {cap: 'square', wobble: 0.5}),
    'tint with a blend that paints': (pen) => pen.tint(S.rect(40, 30, 25, 12), '#f00', {blend: 'source-over'}),
    dots: (pen) => pen.dots(S.rect(-70, -60, 30, 20), '#333', {spacing: 4, r: 1.5, vary: 0.9}),
    hatch: (pen) => pen.hatch(S.circle(50, -50, 10), '#333', {spacing: 2, width: 0.4}),
    'printed text': (pen) => pen.text('ARRIVAL', -30, 50, {size: 6, rot: 20}),
    'lifted text': (pen) => pen.text('NO REFUNDS', 20, -55, {size: 5, lift: 0.3, spacing: 0.4}),
    'a turned and stretched part': (pen) => pen.part(-40, 10, 75, () => pen.piece(S.capsule(0, 0, 18, 4, 3), '#666'), {sx: -1.4, sy: 0.7}),
    'inline art': (pen) => pen.art({id: 'prop', w: 20, h: 20, draw: (g: InstanceType<typeof Pen>) => g.piece(S.star(0, 0, 8, 4, 5), '#aa0')} as never, 55, 55, {rot: 15, scale: 1.3, flip: true}),
    'a clipped piece': (pen) => pen.clip(S.rect(-10, -10, 20, 20), () => pen.piece(S.circle(0, 0, 14), '#555')),
    'a group inside the group': (pen) => pen.group(0.4, () => pen.piece(S.rrect(-75, 20, 14, 10, 2), '#999')),
  };
  for (const [name, draw] of Object.entries(marks)) {
    const {card, pen} = penOn();
    pen.group(0.5, () => draw(pen));
    const {plain} = laid(card);
    assert.ok(plain, `${name}: the group is laid down`);
    const paint = plain.from.ctx.paint;
    assert.ok(paint, `${name}: the fake canvas saw paint`);
    assert.ok(inside(paint, plain.src), `${name}: paint ${JSON.stringify(paint)} is outside the part laid down ${JSON.stringify(plain.src)}`);
    assert.ok(area(plain.src) < W * H, `${name}: the whole layer is not read`);
  }
});

test('marks that only land on paint that is there do not widen the part', () => {
  const {card, pen} = penOn();
  pen.group(0.5, () => {
    pen.piece(S.rect(0, 0, 10, 10), '#888');
    pen.tint(S.rect(-80, -70, 160, 140), '#000', {alpha: 0.2});
    pen.hole(S.circle(-60, -60, 10));
  });
  const {plain} = laid(card);
  assert.ok(plain && plain.src.x1 - plain.src.x0 < 14 * PPC && plain.src.y1 - plain.src.y0 < 14 * PPC, 'the part is the piece, not the tint or the hole');
});

test('a group with nothing in it lays nothing down', () => {
  const {card, pen} = penOn();
  pen.group(0.5, () => {});
  pen.group(0.5, () => pen.piece(S.poly([]), '#888'));
  assert.equal(card.ctx.draws.length, 0);
});

test('paint outside the card is not read, and a group wholly outside lays nothing down', () => {
  const {card, pen} = penOn();
  pen.group(0.5, () => pen.piece(S.rect(-150, -20, 100, 40), '#888'));
  const {plain} = laid(card);
  assert.ok(plain && plain.src.x0 === 0 && plain.src.x1 > 0 && plain.src.x1 <= W, 'the part stops at the edge of the layer');
  const before = card.ctx.draws.length;
  pen.group(0.5, () => pen.piece(S.rect(500, 500, 10, 10), '#888'));
  assert.equal(card.ctx.draws.length, before, 'nothing on the layer, nothing laid down');
});

test('drawing through the canvas context itself lays the whole layer down', () => {
  const {card, pen} = penOn();
  pen.group(0.5, () => {
    pen.piece(S.rect(0, 0, 5, 5), '#888');
    void pen.ctx;
  });
  const {shadow, plain} = laid(card);
  assert.deepEqual(plain?.src, {x0: 0, y0: 0, x1: W, y1: H});
  assert.deepEqual(shadow?.src, {x0: 0, y0: 0, x1: W, y1: H});
});

test('words the canvas cannot measure lay the whole layer down instead of losing paint', () => {
  const {card, pen} = penOn();
  const measure = FakeCtx.prototype.measureText;
  FakeCtx.prototype.measureText = (() => ({})) as unknown as typeof measure;
  try {
    pen.group(0.5, () => pen.text('HATS', 0, 0, {size: 5}));
  } finally {
    FakeCtx.prototype.measureText = measure;
  }
  assert.deepEqual(laid(card).plain?.src, {x0: 0, y0: 0, x1: W, y1: H});
});

test('a point that is not a number does not widen the part: the canvas leaves such a point out', () => {
  const {card, pen} = penOn();
  pen.group(0.5, () => pen.piece(S.poly([[0, 0], [Number.NaN, 4], [3, 3], [0, 3]]), '#888'));
  const {plain} = laid(card);
  assert.ok(plain && area(plain.src) < 100 * 100, 'the part is the box of the points that are numbers');
});

test('a layer is cleared where its last group painted, and wholly after paint of unknown reach', () => {
  const {card, pen} = penOn();
  pen.group(0.5, () => pen.piece(S.rect(-50, -50, 10, 10), '#888'));
  const first = laid(card).plain!;
  const layer = first.from;
  const cleared = layer.ctx.clears.length;
  pen.group(0.5, () => pen.piece(S.rect(40, 40, 10, 10), '#777'));
  assert.equal(laid(card, 2).plain!.from, layer, 'the layer is used again');
  assert.equal(layer.ctx.clears.length, cleared + 1, 'it is cleared once before the second group');
  const clear = layer.ctx.clears.at(-1)!;
  assert.ok(inside(first.src, clear), 'the clear covers what the first group painted');
  assert.ok(area(clear) < W * H, 'and not the whole layer');
  const second = laid(card, 2).plain!;
  assert.ok(!inside({x0: first.src.x0, y0: first.src.y0, x1: first.src.x0 + 1, y1: first.src.y0 + 1}, second.src), 'the second group does not read where the first one was');

  pen.group(0.5, () => void pen.ctx.fillRect);
  pen.group(0.5, () => pen.piece(S.rect(0, 0, 4, 4), '#666'));
  assert.deepEqual(layer.ctx.clears.at(-1), {x0: 0, y0: 0, x1: W, y1: H}, 'after paint of unknown reach the whole layer is cleared');
});

test('a group inside a group widens the outer part by what it lays onto the outer layer', () => {
  const {card, pen} = penOn();
  pen.group(0.6, () => {
    pen.piece(S.rect(-70, -60, 8, 8), '#888');
    pen.group(0.3, () => pen.piece(S.rect(55, 50, 10, 10), '#777'));
  });
  const outer = card.ctx.draws.find((d) => !d.shadow)!;
  const [x0, y0] = at([PPC, 0, 0, PPC, W / 2, H / 2], -70, -60);
  const [x1, y1] = at([PPC, 0, 0, PPC, W / 2, H / 2], 65, 60);
  assert.ok(inside({x0, y0, x1, y1}, outer.src), 'the outer part holds both the outer piece and the inner group');
});
