// The showcase of the story stack: a market square with a stall, two figures at it, a row of
// houses, and a town fading into the haze behind them. It is what a style preview shows, so it
// uses everything a channel's own places and characters will: layers of depth that shadow each
// other, lettering, hatching and stipple, lit windows, jointed figures that speak and gesture, and
// a camera that travels and cuts. It belongs to no story and names no channel's world.
//
// Colours are asked for by role (see palette.ts), so the square is drawn sensibly in any style.

import {alpha, mix, shade} from '../engine/color';
import {look} from '../engine/look';
import type {Pen} from '../engine/pen';
import {rng} from '../engine/rand';
import {S, type Pt} from '../engine/shape';
import {defineSet, type SceneWord} from '../engine/stage';
import {defineArt} from '../engine/types';
import type {Direct} from '../host/mount';
import {roles} from './palette';
import {PROBE, clockOf, wordsOf} from './probe';
import {showcaseKeeper, showcaseVisitor} from './showcase.cast';

const ink = (a: number) => alpha(look().ink, a);
/** The colour of a lit window. */
const glow = () => mix(roles().paper, roles().near(95), 0.38);

// ---------------------------------------------------------------- small things drawn in several places

/**
 * Art that is seen from far away, or lies flat under everything, is drawn small and enlarged where
 * the set stands it: a card stays within the stack's size for one, and `k` is how much smaller it
 * is drawn than the measurements in its drawing code.
 */
const drawnAt = (k: number, draw: (g: Pen) => void) => (g: Pen) => void g.part(0, 0, 0, () => draw(g), {sx: k, sy: k});

/** A paper label with a line of lettering, turned a little. */
const label = (g: Pen, text: string, x: number, y: number, w: number, h: number, o: {rot?: number; size?: number; paper?: string; lift?: number} = {}) => {
  g.part(x, y, o.rot ?? 0, () => {
    g.piece(S.rrect(-w / 2, -h / 2, w, h, 1.2), o.paper ?? roles().paper, {lift: o.lift ?? 0.3});
    g.text(text, 0, 0.3, {size: o.size ?? h * 0.5, align: 'center', baseline: 'middle'});
  });
};

/** A window: a frame, a lit pane with glazing bars, a sill, and shutters when `shutter` is given. */
const windowAt = (g: Pen, x: number, y: number, w: number, h: number, trim: string, o: {shutter?: string; arch?: boolean; lit?: boolean} = {}) => {
  const frame = o.arch ? S.rrect(x - 3, y - 3, w + 6, h + 6, [w / 2 + 3, w / 2 + 3, 2, 2]) : S.rrect(x - 3, y - 3, w + 6, h + 6, 2);
  const pane = o.arch ? S.rrect(x, y, w, h, [w / 2, w / 2, 1, 1]) : S.rect(x, y, w, h);
  g.piece(frame, trim, {lift: 0.4});
  g.piece(pane, o.lit === false ? mix(roles().dark, roles().near(250), 0.45) : glow(), {lift: 0, edge: false});
  g.line(S.line([[x + w / 2, y + 1], [x + w / 2, y + h]]), shade(trim, -0.1), 1.1);
  g.line(S.line([[x, y + h * 0.45], [x + w, y + h * 0.45]]), shade(trim, -0.1), 1.1);
  g.piece(S.rrect(x - 6, y + h + 2, w + 12, 5, 1.5), shade(trim, 0.12), {lift: 0.5});
  if (o.shutter)
    for (const sx of [x - w * 0.5 - 5, x + w + 5]) {
      const leaf = S.rect(sx, y - 1, w * 0.5, h + 2);
      g.piece(leaf, o.shutter, {lift: 0.5});
      g.hatch(leaf, shade(o.shutter, -0.25), {angle: 0, spacing: 5, width: 0.5, alpha: 0.6, seed: `shutter${sx}`});
    }
};

/** A door with two panels, a knob and a step. */
const doorAt = (g: Pen, x: number, w: number, h: number, color: string, trim: string) => {
  g.piece(S.rrect(x - 4, -h - 4, w + 8, h + 4, [w / 2 + 4, w / 2 + 4, 0, 0]), trim, {lift: 0.4});
  g.piece(S.rrect(x, -h, w, h, [w / 2, w / 2, 0, 0]), color, {lift: 0, edge: false});
  for (const py of [-h * 0.62, -h * 0.3]) g.piece(S.rrect(x + w * 0.16, py, w * 0.68, h * 0.24, 2), shade(color, -0.16), {lift: 0, edge: false});
  g.piece(S.circle(x + w * 0.8, -h * 0.45, 2.2), roles().near(95), {lift: 0.4});
  g.piece(S.rrect(x - 9, -6, w + 18, 6, 1.5), shade(roles().stone, -0.12), {lift: 0.6});
};

/** Rows of tiles on a roof shape. */
const tiles = (g: Pen, roof: ReturnType<typeof S.poly>, color: string, seed: string) => {
  g.piece(roof, color, {lift: 0.6});
  g.clip(roof, () => {
    g.hatch(roof, shade(color, -0.28), {angle: 0, spacing: 11, width: 0.9, alpha: 0.7, seed});
    g.hatch(roof, shade(color, 0.2), {angle: 90, spacing: 13, width: 0.6, alpha: 0.4, seed: `${seed}v`});
  });
};

// ---------------------------------------------------------------- the row of houses

type HouseSpec = {
  id: string;
  desc: string;
  w: number;
  h: number;
  /** Height of the wall under the roof. */
  wall: number;
  body: () => string;
  roof: () => string;
  trim: () => string;
  door: () => string;
  shutter?: () => string;
  name: string;
  /** 'planks' are upright boards, 'bricks' are courses, 'plaster' is plain with a few marks. */
  face: 'planks' | 'bricks' | 'plaster';
  roofKind: 'gable' | 'hip' | 'flat';
  chimney: number;
  windows: [x: number, y: number, w: number, h: number, arch?: boolean][];
  doorX: number;
  /** Drawn this much smaller than measured (see `drawnAt`); 1 when left out. */
  k?: number;
};

const houseOf = (h: HouseSpec) =>
  defineArt({
    id: h.id,
    desc: h.desc,
    w: Math.ceil(h.w * (h.k ?? 1)),
    h: Math.ceil(h.h * (h.k ?? 1)),
    draw: drawnAt(h.k ?? 1, (g) => {
      const R = roles();
      const body = h.body();
      const trim = h.trim();
      const half = h.w / 2 - 22;
      const wall = S.rect(-half, -h.wall, half * 2, h.wall);
      const top = h.h - 14;
      if (h.chimney) {
        const cx = h.chimney;
        g.piece(S.rect(cx, -top + 6, 30, top - h.wall + 30), shade(body, -0.2), {lift: 0});
        g.piece(S.rrect(cx - 4, -top, 38, 12, 2), shade(body, -0.32), {lift: 0.4});
      }
      g.piece(wall, body, {lift: 0});
      if (h.face === 'planks') g.hatch(wall, shade(body, -0.26), {angle: 90, spacing: 17, width: 0.8, alpha: 0.6, seed: h.id});
      else if (h.face === 'bricks') {
        g.hatch(wall, shade(body, -0.24), {angle: 0, spacing: 12, width: 0.7, alpha: 0.6, seed: h.id});
        g.dots(wall, shade(body, 0.18), {spacing: 26, r: 2.4, seed: `${h.id}b`, vary: 0.9, alpha: 0.5});
      } else g.dots(wall, shade(body, -0.2), {spacing: 22, r: 1.1, seed: h.id, vary: 0.9, alpha: 0.5});
      // The side away from the light, and where the wall meets the ground.
      g.piece(S.rect(half - 16, -h.wall, 16, h.wall), shade(body, -0.14), {lift: 0, edge: false});
      g.piece(S.rect(-half, -20, half * 2, 20), shade(body, -0.26), {lift: 0.3});

      if (h.roofKind === 'gable') tiles(g, S.poly([[-half - 20, -h.wall + 4], [0, -top], [half + 20, -h.wall + 4]]), h.roof(), h.id);
      else if (h.roofKind === 'hip') tiles(g, S.poly([[-half - 20, -h.wall + 4], [-half * 0.45, -top + 30], [half * 0.45, -top + 30], [half + 20, -h.wall + 4]]), h.roof(), h.id);
      else {
        g.piece(S.rect(-half - 8, -h.wall - 20, half * 2 + 16, 24), shade(body, 0.16), {lift: 0.6});
        g.piece(S.rect(-half - 14, -h.wall - 28, half * 2 + 28, 10), h.roof(), {lift: 0.8});
      }
      g.piece(S.rect(-half - 12, -h.wall - 2, half * 2 + 24, 7), shade(trim, -0.1), {lift: 0.7});

      for (const [x, y, w, wh, arch] of h.windows) windowAt(g, x, y, w, wh, trim, {shutter: h.shutter?.(), arch});
      doorAt(g, h.doorX, 58, 150, h.door(), trim);
      label(g, h.name, h.doorX + 29, -176, 78, 17, {paper: R.paper, size: 8.5, rot: -1.5});
      // A window box under the first window.
      const [bx, by, bw, bh] = h.windows[0];
      const box = S.rrect(bx - 8, by + bh + 7, bw + 16, 12, 3);
      g.piece(box, shade(R.wood, -0.1), {lift: 0.7});
      const leaves = S.rrect(bx - 10, by + bh - 5, bw + 20, 14, 7);
      g.piece(leaves, R.near(145), {lift: 0.5});
      g.dots(leaves, R.near(30), {spacing: 9, r: 2, seed: `${h.id}f`, vary: 0.6});
    }),
  });

const houseTall = houseOf({
  id: 'showcaseHouseTall', desc: 'A tall narrow house of planks with a steep tiled roof.', w: 330, h: 640, wall: 430,
  body: () => mix(roles().near(250), roles().paper, 0.45), roof: () => roles().near(30), trim: () => roles().paper, door: () => roles().near(145), shutter: () => roles().near(30),
  name: 'No. 4', face: 'planks', roofKind: 'gable', chimney: 62, k: 0.9,
  windows: [[-100, -372, 54, 78], [44, -372, 54, 78], [-26, -520, 52, 62, true]], doorX: -112,
});
const houseShop = houseOf({
  id: 'showcaseHouseShop', desc: 'A wide brick shop with a flat roof and three windows.', w: 520, h: 480, wall: 420,
  body: () => mix(roles().wood, roles().paper, 0.3), roof: () => shade(roles().near(310), -0.1), trim: () => roles().stone, door: () => roles().near(250),
  name: 'BAKER', face: 'bricks', roofKind: 'flat', chimney: -190,
  windows: [[-200, -360, 70, 90], [-40, -360, 70, 90], [118, -360, 70, 90], [-196, -190, 150, 110]], doorX: 60,
});
const houseRound = houseOf({
  id: 'showcaseHouseRound', desc: 'A plastered house with a hipped roof and arched windows.', w: 420, h: 560, wall: 400,
  body: () => mix(roles().near(190), roles().paper, 0.5), roof: () => mix(roles().near(310), roles().dark, 0.25), trim: () => roles().paper, door: () => roles().near(30), shutter: () => shade(roles().near(190), -0.25),
  name: 'ROOMS', face: 'plaster', roofKind: 'hip', chimney: 96,
  windows: [[-120, -350, 56, 86, true], [70, -350, 56, 86, true]], doorX: -30,
});

// ---------------------------------------------------------------- the stall

const scallops = (x0: number, x1: number, y: number, r: number): ReturnType<typeof S.circle>[] => {
  const n = Math.round((x1 - x0) / (r * 2));
  return Array.from({length: n}, (_, i) => S.circle(x0 + r + i * ((x1 - x0) / n), y, r));
};

const stallBack = defineArt({
  id: 'showcaseStallBack',
  desc: 'The back of the stall: two posts, three hanging cloths and a shelf of goods.',
  w: 460,
  h: 330,
  draw(g) {
    const R = roles();
    const post = shade(R.wood, -0.18);
    for (const x of [-205, 193]) {
      const p = S.rect(x, -310, 12, 310);
      g.piece(p, post, {lift: 0});
      g.hatch(p, shade(post, -0.3), {angle: 88, spacing: 4, width: 0.4, alpha: 0.5, seed: `post${x}`});
    }
    g.piece(S.rect(-212, -292, 424, 9), shade(R.wood, -0.05), {lift: 0.4});
    // Three cloths hang from the rail, each a different colour, with a hem and a few folds.
    const cloths = [R.near(250), R.near(145), R.near(95)];
    cloths.forEach((c, i) => {
      const x = -196 + i * 131;
      const cloth = S.smooth([[x, -286], [x + 126, -286], [x + 124, -150], [x + 128, -92], [x + 62, -86], [x - 2, -93], [x + 2, -150]], 0.25);
      g.piece(cloth, c, {lift: 0.3});
      g.clip(cloth, () => {
        g.hatch(cloth, shade(c, -0.2), {angle: 90, spacing: 21, width: 1.4, alpha: 0.45, seed: `cloth${i}`});
        g.piece(S.rect(x - 4, -100, 136, 7), shade(c, -0.24), {lift: 0, edge: false});
      });
      for (const px of [x + 14, x + 112]) g.piece(S.circle(px, -288, 3), R.dark, {lift: 0.3});
    });
    // Goods on strings in front of the cloths, each with a price tag.
    const hung: [number, number, () => void][] = [
      [-150, -210, () => g.piece(S.blob(0, 0, 15, 'gourd', {lumps: 3, amp: 0.18, sy: 1.25}), R.near(70), {lift: 0.5})],
      [-64, -232, () => {
        g.piece(S.circle(0, 0, 17), R.paper, {lift: 0.5});
        g.piece(S.circle(0, 0, 13.5), shade(R.paper, -0.08), {lift: 0, edge: false});
        g.line(S.line([[0, 0], [0, -10]]), ink(0.9), 1);
        g.line(S.line([[0, 0], [7, 3]]), ink(0.9), 1);
      }],
      [22, -206, () => g.piece(S.smooth([[-12, -14], [10, -16], [14, 6], [4, 18], [-8, 16], [-15, 2]]), R.near(30), {lift: 0.5})],
      [104, -226, () => {
        g.piece(S.star(0, 0, 17, 8, 5), R.paper, {lift: 0.5});
        g.piece(S.circle(0, 0, 4), R.near(30), {lift: 0.2});
      }],
      [160, -236, () => g.piece(S.rrect(-10, -16, 20, 32, [8, 8, 3, 3]), R.near(310), {lift: 0.5})],
    ];
    for (const [x, y, draw] of hung) {
      g.line(S.line([[x, -286], [x, y - 14]]), ink(0.55), 0.5);
      g.part(x, y, 0, draw);
      label(g, `${Math.abs(Math.round(x / 20)) + 2}p`, x + 20, y + 6, 20, 11, {rot: 8, size: 6});
    }
    // The shelf: jars with lids and labels, a stack of books, a teapot.
    g.piece(S.rect(-200, -84, 400, 8), shade(R.wood, 0.1), {lift: 0.6});
    [-176, -140, -104].forEach((x, i) => {
      const jar = S.rrect(x, -124, 28, 40, [8, 8, 3, 3]);
      g.piece(jar, mix(R.paper, R.near([190, 30, 145][i]), 0.6), {lift: 0.4});
      g.piece(S.rrect(x + 3, -131, 22, 9, 2), R.near(95), {lift: 0.5});
      g.piece(S.rect(x + 4, -110, 20, 13), R.paper, {lift: 0.2});
      g.line(S.line([[x + 7, -104], [x + 21, -104]]), ink(0.6), 0.6);
    });
    [[18, R.near(30)], [26, R.near(250)], [16, R.near(145)], [22, R.near(310)]].reduce((y, [w, c], i) => {
      const book = S.rrect(-40 - (w as number) / 2 + i * 2, y - 10, (w as number) * 2, 10, 1.5);
      g.piece(book, c as string, {lift: 0.3});
      g.piece(S.rect(-40 + (w as number) / 2 + i * 2, y - 8.5, (w as number) / 2 - 2, 7), R.paper, {lift: 0, edge: false});
      return y - 10;
    }, -84);
    g.part(96, -84, 0, () => {
      const pot = R.near(190);
      g.piece(S.ribbon([[22, -24], [38, -30], [44, -46]], (u) => 9 - u * 4), shade(pot, -0.1), {lift: 0.2});
      g.piece(S.sector(-26, -24, 9, 14, 90, 270), shade(pot, -0.14), {lift: 0.2});
      g.piece(S.ellipse(0, -24, 28, 24), pot, {lift: 0.5});
      g.piece(S.ellipse(0, -47, 14, 5), shade(pot, -0.18), {lift: 0.3});
      g.piece(S.circle(0, -54, 4.5), R.near(95), {lift: 0.4});
      g.piece(S.sector(0, -24, 12, 15, 200, 330), shade(pot, 0.3), {lift: 0, edge: false});
      g.dots(S.ellipse(0, -16, 22, 8), R.paper, {spacing: 10, r: 2, seed: 'pot'});
    });
  },
});

const stallCounter = defineArt({
  id: 'showcaseStallCounter',
  desc: 'The counter of the stall: boards on two crates, with goods laid out on it.',
  w: 460,
  h: 150,
  draw(g) {
    const R = roles();
    const wood = R.wood;
    for (const [x, word] of [[-190, 'FRESH'], [70, 'TODAY']] as [number, string][]) {
      const crate = S.rect(x, -86, 120, 86);
      g.piece(crate, shade(wood, 0.12), {lift: 0});
      g.hatch(crate, shade(wood, -0.25), {angle: 2, spacing: 15, width: 0.6, alpha: 0.6, seed: `c${x}`});
      for (const sx of [x + 6, x + 104]) g.piece(S.rect(sx, -86, 10, 86), shade(wood, -0.12), {lift: 0.3});
      g.text(word, x + 60, -40, {size: 13, align: 'center', baseline: 'middle', color: ink(0.6), rot: -3});
    }
    // A cloth hangs over the front between the crates.
    const cloth = S.smooth([[-76, -92], [76, -92], [72, -40], [40, -28], [0, -36], [-40, -28], [-72, -40]], 0.3);
    g.piece(cloth, R.near(30), {lift: 0.3});
    g.clip(cloth, () => g.hatch(cloth, R.paper, {angle: 90, spacing: 24, width: 7, alpha: 0.85, seed: 'stripe'}));
    const top = S.rrect(-215, -100, 430, 15, 3);
    g.piece(top, shade(wood, 0.26), {lift: 0.9});
    g.hatch(top, shade(wood, -0.2), {angle: 0, spacing: 4.5, width: 0.4, alpha: 0.5, seed: 'top'});
    // Laid out on the counter: a pile of fruit, a bottle, a small scale, a bell.
    const fruit: [number, number, number][] = [[-166, -109, 30], [-146, -110, 70], [-156, -124, 30], [-126, -109, 30], [-136, -124, 70], [-146, -137, 30]];
    for (const [x, y, hue] of fruit) {
      g.piece(S.circle(x, y, 10), R.near(hue), {lift: 0.5});
      g.tint(S.circle(x - 3, y - 3.5, 3), R.paper, {alpha: 0.35});
    }
    g.piece(S.rrect(-98, -150, 20, 50, [9, 9, 3, 3]), mix(R.near(190), R.paper, 0.35), {lift: 0.5});
    g.piece(S.rect(-93, -160, 10, 12), shade(R.wood, -0.2), {lift: 0.4});
    g.piece(S.rect(-96, -134, 16, 15), R.paper, {lift: 0.2});
    g.line(S.line([[-93, -127], [-83, -127]]), ink(0.6), 0.6);
    g.part(62, -100, 0, () => {
      const brass = R.near(95);
      g.piece(S.rrect(-22, -8, 44, 8, 2), shade(brass, -0.25), {lift: 0.4});
      g.piece(S.rect(-2, -44, 4, 38), shade(brass, -0.15), {lift: 0.3});
      g.piece(S.ribbon([[-30, -42], [0, -46], [30, -40]], 3), brass, {lift: 0.5});
      for (const [x, y] of [[-30, -28], [30, -26]]) {
        g.line(S.line([[x, y - 14], [x - 9, y]]), ink(0.5), 0.4);
        g.line(S.line([[x, y - 14], [x + 9, y]]), ink(0.5), 0.4);
        g.piece(S.sector(x, y, 0, 12, 0, 180), brass, {lift: 0.4});
      }
    });
    g.part(150, -100, 0, () => {
      g.piece(S.sector(0, -2, 0, 16, 180, 360), R.near(95), {lift: 0.5});
      g.piece(S.rrect(-18, -3, 36, 4, 1.5), shade(R.near(95), -0.25), {lift: 0.3});
      g.piece(S.circle(0, -20, 3), shade(R.near(95), -0.2), {lift: 0.4});
    });
  },
});

const awning = defineArt({
  id: 'showcaseAwning',
  desc: 'The striped awning of the stall with a scalloped edge and its sign.',
  w: 560,
  h: 190,
  draw(g) {
    const R = roles();
    const red = R.near(30);
    const slope = S.poly([[-215, -150], [215, -150], [262, -62], [-262, -62]]);
    g.piece(slope, red, {lift: 0.4});
    g.clip(slope, () => {
      for (let i = -5; i <= 5; i += 2) g.piece(S.poly([[i * 39 - 19, -150], [i * 39 + 19, -150], [i * 47.6 + 23.8, -62], [i * 47.6 - 23.8, -62]]), R.paper, {lift: 0, edge: false});
      g.piece(S.rect(-262, -76, 524, 14), alpha(R.dark, 0.14), {lift: 0, edge: false});
    });
    // A patch, because every awning has one.
    g.piece(S.rrect(96, -128, 34, 26, 2).rot(-7, 113, -115), mix(R.near(250), R.paper, 0.3), {lift: 0.3});
    g.line(S.rrect(99, -125, 28, 20, 2).rot(-7, 113, -115), ink(0.5), 0.4, {dash: [2, 1.6]});
    const edge = S.rect(-262, -64, 524, 22).plus(...scallops(-262, 262, -42, 21.8));
    g.piece(edge, R.paper, {lift: 0.7});
    for (const c of scallops(-262, 262, -42, 21.8).filter((_, i) => i % 2 === 0)) g.piece(c.scale(0.62, 0.62, 0, -42).move(0, 0), red, {lift: 0, edge: false});
    g.part(-20, -168, -2, () => {
      const board = S.rrect(-150, -19, 300, 38, 4);
      g.piece(board, shade(R.wood, 0.22), {lift: 0.9});
      g.hatch(board, shade(R.wood, -0.2), {angle: 1, spacing: 5, width: 0.4, alpha: 0.45, seed: 'sign'});
      g.text('ODDS & ENDS', 0, 1, {size: 21, align: 'center', baseline: 'middle', lift: 0.25, spacing: 1.2});
      for (const x of [-140, 140]) g.piece(S.circle(x, 0, 2.4), R.dark, {lift: 0.2});
    });
  },
});

// ---------------------------------------------------------------- around the stall

const noticeWall = defineArt({
  id: 'showcaseNoticeWall',
  desc: 'A plank wall on a brick footing, with two posters pinned to it.',
  w: 330,
  h: 400,
  draw(g) {
    const R = roles();
    const plank = mix(R.near(310), R.paper, 0.28);
    const wall = S.rect(-150, -380, 300, 380);
    g.piece(wall, plank, {lift: 0});
    g.hatch(wall, shade(plank, -0.3), {angle: 90, spacing: 30, width: 1, alpha: 0.7, seed: 'planks'});
    g.hatch(wall, shade(plank, 0.14), {angle: 89, spacing: 7, width: 0.35, alpha: 0.4, seed: 'grain'});
    g.piece(S.rect(-156, -392, 312, 14), shade(plank, -0.24), {lift: 0.6});
    const foot = S.rect(-154, -52, 308, 52);
    g.piece(foot, mix(R.near(310), R.stone, 0.6), {lift: 0.5});
    g.hatch(foot, shade(plank, -0.3), {angle: 0, spacing: 13, width: 0.7, alpha: 0.6, seed: 'courses'});
    g.hatch(foot, shade(plank, -0.3), {angle: 90, spacing: 31, width: 0.7, alpha: 0.35, seed: 'joints'});
    g.part(-58, -238, -3, () => {
      g.piece(S.rect(-56, -74, 112, 148), R.paper, {lift: 0.5});
      g.text('LOST', 0, -48, {size: 22, align: 'center', baseline: 'middle'});
      g.text('one left sock', 0, -20, {size: 11, align: 'center', baseline: 'middle', italic: true});
      g.piece(S.rect(-28, -4, 56, 38), shade(R.paper, -0.14), {lift: 0, edge: false});
      g.text('?', 0, 16, {size: 24, align: 'center', baseline: 'middle', color: ink(0.5)});
      g.text('REWARD: THE OTHER', 0, 54, {size: 8, align: 'center', baseline: 'middle'});
      for (const [x, y] of [[-48, -66], [48, -66]]) g.piece(S.circle(x, y, 2.6), R.near(30), {lift: 0.3});
    });
    g.part(74, -196, 4, () => {
      g.piece(S.rect(-46, -64, 92, 128), R.near(95), {lift: 0.5});
      g.text('MARKET', 0, -38, {size: 17, align: 'center', baseline: 'middle'});
      g.text('DAY', 0, -14, {size: 17, align: 'center', baseline: 'middle'});
      g.line(S.line([[-30, 2], [30, 2]]), ink(0.7), 0.8);
      g.text('every day', 0, 20, {size: 11, align: 'center', baseline: 'middle', italic: true});
      g.text('BRING A BASKET', 0, 44, {size: 7.5, align: 'center', baseline: 'middle'});
      g.piece(S.circle(0, -57, 2.6), R.near(250), {lift: 0.3});
    });
  },
});

const lamp = defineArt({
  id: 'showcaseLamp',
  desc: 'A street lamp with a curved neck and a lit lantern.',
  w: 150,
  h: 420,
  draw(g) {
    const R = roles();
    const iron = mix(R.dark, R.near(250), 0.3);
    g.piece(S.rrect(-16, -16, 32, 16, [6, 6, 2, 2]), shade(iron, 0.08), {lift: 0.4});
    g.piece(S.capsule(0, -14, 0, -330, 5.5, 3.6), iron, {lift: 0.2});
    g.piece(S.rrect(-8, -150, 16, 9, 3), shade(iron, 0.14), {lift: 0.4});
    g.piece(S.ribbon([[0, -328], [6, -366], [30, -384], [50, -372]], 4.2), iron, {lift: 0.3});
    g.line(S.line([[50, -372], [50, -356]]), iron, 1.6);
    g.tint(S.circle(50, -334, 44), glow(), {alpha: 0.22});
    g.piece(S.poly([[34, -356], [66, -356], [61, -316], [39, -316]]), glow(), {lift: 0.5});
    g.line(S.line([[50, -356], [50, -316]]), alpha(iron, 0.7), 1);
    g.piece(S.poly([[28, -356], [72, -356], [50, -372]]), iron, {lift: 0.7});
    g.piece(S.rrect(37, -317, 26, 5, 1.5), iron, {lift: 0.7});
  },
});

const tree = defineArt({
  id: 'showcaseTree',
  desc: 'A round tree in three layers of leaves.',
  w: 420,
  h: 560,
  draw(g) {
    const R = roles();
    const leaf = R.near(145);
    const trunk = S.smooth([[-22, 0], [-13, -120], [-18, -250], [18, -250], [14, -120], [24, 0]], 0.3);
    g.piece(trunk, shade(R.wood, -0.2), {lift: 0});
    g.hatch(trunk, shade(R.wood, -0.45), {angle: 86, spacing: 6, width: 0.5, alpha: 0.5, seed: 'bark'});
    g.piece(S.ribbon([[2, -200], [48, -262], [70, -300]], (u) => 9 - u * 5), shade(R.wood, -0.2), {lift: 0});
    const crowns: [number, number, number, number][] = [[-10, -360, 170, -0.16], [64, -398, 118, 0], [-82, -400, 104, 0.02], [0, -452, 108, 0.16]];
    crowns.forEach(([x, y, r, k], i) => {
      const crown = S.blob(x, y, r, `crown${i}`, {lumps: 9, amp: 0.09});
      g.piece(crown, shade(leaf, k), {lift: i ? 1 : 0});
      g.dots(crown, shade(leaf, k + 0.22), {spacing: 19, r: 3.4, seed: `leaf${i}`, vary: 0.8, alpha: 0.7, margin: 8});
    });
  },
});

const bunting = defineArt({
  id: 'showcaseBunting',
  desc: 'A cord of small flags that sags across the square.',
  w: 600,
  h: 78,
  anchor: [0.5, 0],
  draw: drawnAt(0.6, (g) => {
    const R = roles();
    const sag = (x: number) => 14 + 70 * (1 - (x / 480) ** 2);
    const cord: Pt[] = Array.from({length: 25}, (_, i) => [-480 + i * 40, sag(-480 + i * 40)]);
    g.line(S.curve(cord), ink(0.6), 0.9);
    for (let i = 0; i < 20; i++) {
      const x = -456 + i * 48;
      const y = sag(x);
      const tilt = (x / 480) * -9;
      g.piece(S.poly([[-13, 0], [13, 0], [0, 30]]).rot(tilt).move(x, y), R.accents[i % R.accents.length], {lift: 0.3});
    }
  }),
});

const front = defineArt({
  id: 'showcaseFront',
  desc: 'What stands in front of the action: a barrel with a plant, two crates and a cat.',
  w: 380,
  h: 330,
  draw(g) {
    const R = roles();
    const wood = shade(R.wood, -0.08);
    const big = S.rect(-10, -120, 150, 120);
    g.piece(big, shade(R.wood, 0.14), {lift: 0});
    g.hatch(big, shade(R.wood, -0.3), {angle: 1, spacing: 20, width: 0.8, alpha: 0.6, seed: 'big'});
    for (const x of [-10, 126]) g.piece(S.rect(x, -120, 14, 120), shade(R.wood, -0.1), {lift: 0.4});
    g.line(S.line([[4, -118], [126, -4]]), shade(R.wood, -0.3), 5);
    g.text('THIS WAY UP', 65, -60, {size: 11, align: 'center', baseline: 'middle', color: ink(0.6), rot: 180});
    const small = S.rect(30, -200, 96, 80);
    g.piece(small, shade(R.wood, 0.24), {lift: 0.6});
    g.hatch(small, shade(R.wood, -0.3), {angle: 0, spacing: 16, width: 0.7, alpha: 0.6, seed: 'small'});
    label(g, 'FRAGILE?', 78, -160, 62, 18, {rot: -4, size: 8});
    // A barrel, banded, with a plant growing out of it.
    const barrel = S.smooth([[-150, 0], [-162, -60], [-150, -124], [-52, -124], [-40, -60], [-52, 0]], 0.3);
    g.piece(barrel, wood, {lift: 0.7});
    g.clip(barrel, () => {
      g.hatch(barrel, shade(wood, -0.3), {angle: 90, spacing: 18, width: 0.8, alpha: 0.6, seed: 'staves'});
      for (const y of [-104, -24]) g.piece(S.rect(-170, y, 140, 10), mix(R.dark, R.near(250), 0.3), {lift: 0, edge: false});
      g.piece(S.rect(-64, -124, 24, 124), alpha(R.dark, 0.16), {lift: 0, edge: false});
    });
    const stems: Pt[][] = [[[-100, -124], [-128, -190], [-150, -214]], [[-100, -124], [-98, -206], [-84, -250]], [[-100, -124], [-70, -180], [-44, -196]]];
    stems.forEach((s, i) => {
      g.line(S.curve(s), shade(R.near(145), -0.3), 1.6);
      const [x, y] = s[2];
      g.piece(S.ellipse(x, y, 26, 13, [-40, -70, 20][i]), shade(R.near(145), i * 0.1 - 0.1), {lift: 0.5});
      g.line(S.line([[x - 14, y + 6], [x + 14, y - 6]]), shade(R.near(145), -0.35), 0.6);
    });
    // The cat sits on the big crate and watches.
    g.part(86, -200, 0, () => {
      const fur = mix(R.dark, R.near(310), 0.4);
      g.piece(S.ribbon([[24, -6], [50, -4], [58, -26]], (u) => 8 - u * 3), fur, {lift: 0.2});
      g.piece(S.smooth([[-22, 0], [-24, -34], [-6, -52], [18, -44], [28, 0]]), fur, {lift: 0.4});
      g.piece(S.ellipse(-12, -62, 19, 16), fur, {lift: 0.5});
      for (const x of [-26, -6]) g.piece(S.poly([[x, -70], [x + 5, -88], [x + 14, -72]]), fur, {lift: 0.3});
      for (const x of [-19, -6]) g.piece(S.ellipse(x, -63, 3.2, 4), R.near(95), {lift: 0});
      for (const x of [-19, -6]) g.piece(S.ellipse(x, -63, 1, 3.4), R.dark, {lift: 0, edge: false});
      g.piece(S.smooth([[-8, -40], [4, -44], [8, -18], [-2, -6], [-10, -20]]), shade(fur, 0.3), {lift: 0, edge: false});
      g.line(S.line([[-30, -56], [-44, -58]]), alpha(R.paper, 0.7), 0.4);
      g.line(S.line([[-30, -54], [-43, -51]]), alpha(R.paper, 0.7), 0.4);
    });
  },
});

const signpost = defineArt({
  id: 'showcaseSignpost',
  desc: 'A crooked signpost with three arrow boards.',
  w: 300,
  h: 380,
  draw(g) {
    const R = roles();
    g.part(0, 0, 3, () => {
      const post = S.rect(-6, -350, 12, 350);
      g.piece(post, shade(R.wood, -0.2), {lift: 0});
      g.hatch(post, shade(R.wood, -0.45), {angle: 89, spacing: 4, width: 0.4, alpha: 0.5, seed: 'signpost'});
      const boards: [string, number, number, number, string][] = [['THE HARBOUR', -330, 1, -5, R.near(190)], ['UP', -286, -1, 6, R.near(95)], ['HOME, EVENTUALLY', -242, 1, -3, R.paper]];
      for (const [text, y, dir, rot, color] of boards) {
        const w = 26 + text.length * 8.4;
        g.part(0, y, rot, () => {
          const board = S.poly([[-14 * dir, -14], [(w - 16) * dir, -14], [w * dir, 0], [(w - 16) * dir, 14], [-14 * dir, 14]]);
          g.piece(board, color, {lift: 0.6});
          g.text(text, ((w - 22) / 2) * dir, 0.5, {size: 9.5, align: 'center', baseline: 'middle'});
          g.piece(S.circle(0, 0, 2.2), R.dark, {lift: 0.2});
        });
      }
    });
  },
});

// ---------------------------------------------------------------- the ground and the distance

const ground = defineArt({
  id: 'showcaseGround',
  desc: 'The ground of the square: packed earth, a band of cobbles and two puddles.',
  w: 600,
  h: 600,
  anchor: [0.5, 0.5],
  draw: drawnAt(0.75, (g) => {
    const R = roles();
    const earth = R.ground;
    const all = S.rect(-400, -400, 800, 800);
    g.piece(all, earth, {lift: 0, edge: false, wobble: 0});
    const patches = rng('showcase-patches');
    for (let i = 0; i < 26; i++) g.tint(S.blob(-380 + patches() * 760, -380 + patches() * 760, 22 + patches() * 50, `patch${i}`, {lumps: 5, amp: 0.2, sx: 1.6}), shade(earth, patches() > 0.5 ? 0.16 : -0.08), {alpha: 0.5});
    g.dots(all, shade(earth, -0.28), {spacing: 9, r: 0.55, seed: 'grit', vary: 0.9, alpha: 0.55});
    // The cobbles run across the square where people walk: flat stones in rows, no two alike.
    const stone = mix(R.near(310), R.stone, 0.62);
    const rows = rng('showcase-cobbles');
    for (let row = 0; row < 7; row++) {
      const y = 6 + row * 11;
      for (let x = -400 + (row % 2) * 9; x < 400; ) {
        const w = 13 + rows() * 9;
        if (rows() > 0.12) g.piece(S.rrect(x, y, w, 8.4, 3.4), shade(stone, (rows() - 0.5) * 0.3), {lift: 0, wobble: 0.3});
        x += w + 2.4;
      }
    }
    const water = mix(R.near(250), R.paper, 0.62);
    for (const [x, y, r, seed] of [[-150, 112, 30, 'p1'], [120, 150, 22, 'p2'], [40, -60, 18, 'p3']] as [number, number, number, string][]) {
      g.piece(S.blob(x, y, r, seed, {lumps: 5, amp: 0.16, sx: 1.9}), water, {lift: 0, wobble: 0.2});
      g.tint(S.blob(x - 4, y - 3, r * 0.45, `${seed}s`, {lumps: 4, amp: 0.2, sx: 2.2}), R.paper, {alpha: 0.5});
    }
  }),
});

const skyline = defineArt({
  id: 'showcaseSkyline',
  desc: 'The roofs of the town behind the square, in two rows.',
  w: 600,
  h: 158,
  draw: drawnAt(0.375, (g) => {
    const R = roles();
    const row = (seed: string, base: number, color: string, lift: number) => {
      const r = rng(seed);
      for (let x = -800; x < 800; ) {
        const w = 70 + r() * 90;
        const h = base + r() * 150;
        const body = S.rect(x, -h, w, h);
        g.piece(body, shade(color, (r() - 0.5) * 0.18), {lift});
        const kind = r();
        if (kind < 0.45) g.piece(S.poly([[x - 6, -h], [x + w / 2, -h - 34 - r() * 26], [x + w + 6, -h]]), shade(color, -0.2), {lift});
        else if (kind < 0.7) g.piece(S.rect(x + w * 0.6, -h - 30, 16, 30), shade(color, -0.14), {lift});
        const lit = glow();
        for (let wy = -h + 22; wy < -30; wy += 38) for (let wx = x + 14; wx < x + w - 18; wx += 30) if (r() > 0.45) g.piece(S.rect(wx, wy, 11, 16), R.far(lit, 0.25), {lift: 0, edge: false});
        x += w + r() * 14 - 4;
      }
    };
    row('showcase-far-roofs', 150, R.far(R.near(310), 0.5), 0);
    row('showcase-near-roofs', 60, R.far(R.wood, 0.25), 1.2);
  }),
});

const ridge = defineArt({
  id: 'showcaseRidge',
  desc: 'Two ridges of hills at the edge of the world.',
  w: 600,
  h: 112,
  draw: drawnAt(0.375, (g) => {
    const R = roles();
    const line = (seed: string, base: number, swing: number): Pt[] => {
      const r = rng(seed);
      const pts: Pt[] = [[-800, 0], [-800, -base]];
      for (let x = -640; x <= 640; x += 160) pts.push([x, -base - r() * swing]);
      return [...pts, [800, -base], [800, 0]];
    };
    g.piece(S.smooth(line('showcase-ridge-far', 150, 120), 0.4), R.far(R.near(250), 0.72), {lift: 0});
    g.piece(S.smooth(line('showcase-ridge-near', 70, 90), 0.4), R.far(R.near(145), 0.6), {lift: 0.6});
  }),
});

const clouds = defineArt({
  id: 'showcaseClouds',
  desc: 'Three clouds.',
  w: 588,
  h: 126,
  draw: drawnAt(0.42, (g) => {
    const R = roles();
    const cloud = (x: number, y: number, k: number, seed: string) => {
      const puffs = [[0, 0, 60], [-70, 14, 42], [70, 16, 46], [-26, -30, 44], [34, -26, 40]];
      for (const [px, py, pr] of puffs) g.piece(S.blob(x + px * k, y + py * k, pr * k, `${seed}${px}`, {lumps: 6, amp: 0.07, sx: 1.3}), R.far(R.paper, 0.2), {lift: 0, edge: false});
      g.piece(S.rrect(x - 110 * k, y + 20 * k, 220 * k, 36 * k, 18 * k), R.far(R.paper, 0.2), {lift: 0, edge: false});
    };
    cloud(-440, -170, 1, 'a');
    cloud(60, -210, 0.7, 'b');
    cloud(470, -150, 0.9, 'c');
  }),
});

// ---------------------------------------------------------------- the place

export const showcaseSquare = defineSet({
  id: 'showcaseSquare',
  desc: 'A market square: a stall under a striped awning, a notice wall and a lamp beside it, a row of three houses and a tree behind, the roofs of a town in the haze.',
  build(w) {
    w.add(ground, {x: 0, z: -2, pitch: -90, scale: 4 / 0.75, name: 'ground', shadow: 'receive'});
    w.add(clouds, {x: 0, y: 5.5, z: -42, scale: 5 / 0.42, name: 'clouds', shadow: 'none'});
    w.add(ridge, {x: 0, z: -40, scale: 5 / 0.375, name: 'ridge', shadow: 'none'});
    w.add(skyline, {x: 0, z: -22, scale: 2.2 / 0.375, name: 'skyline', shadow: 'none'});

    w.add(tree, {x: -8.4, z: -6, scale: 1.25, name: 'tree'});
    w.add(houseTall, {x: -4.7, z: -6.4, scale: 1 / 0.9, name: 'houseTall'});
    w.add(houseShop, {x: 2.6, z: -7.4, name: 'houseShop'});
    w.add(houseRound, {x: 8.3, z: -6.8, name: 'houseRound'});
    w.add(tree, {x: 12, z: -8.5, scale: 1.05, flip: true, name: 'treeRight'});
    w.add(bunting, {x: 0.6, y: 5.3, z: -5.2, scale: 1.3 / 0.6, shadow: 'cast', name: 'buntingBack'});

    w.add(noticeWall, {x: 5.6, z: -3.2, name: 'noticeWall'});
    w.add(stallBack, {x: -0.6, z: -2.4, name: 'stallBack'});
    w.add(awning, {x: -0.6, y: 2.25, z: -1.2, name: 'awning'});
    w.add(stallCounter, {x: -0.6, z: -0.9, name: 'stallCounter'});
    w.add(lamp, {x: 2.9, z: -1.4, name: 'lamp'});
    w.add(bunting, {x: -0.4, y: 4.2, z: -0.4, scale: 1 / 0.6, shadow: 'cast', flip: true, name: 'buntingFront'});

    w.add(front, {x: -4.4, z: 2.2, scale: 1.15, name: 'front'});
    w.add(signpost, {x: 5.4, z: 1.9, name: 'signpost'});
  },
  marks: {keeper: [-0.9, 0, -1.6], customer: [1.15, 0, 0.3], street: [-2.4, 0, 0.9]},
  cams: {
    wide: {pos: [0.6, 2.2, 11.2], look: [0.6, 2.05, 0], fov: 37},
    two: {pos: [0.1, 1.55, 6.4], look: [0, 1.3, -0.6], fov: 30},
    keeper: {pos: [-0.4, 1.5, 3.4], look: [-0.8, 1.32, -1.6], fov: 22},
    customer: {pos: [0.6, 1.7, 4.2], look: [1.15, 1.6, 0.3], fov: 21},
  },
});

// ---------------------------------------------------------------- the scene

const WORDS: SceneWord[] = wordsOf([
  ['Every', 60, 78],
  ['piece', 80, 98],
  ['is', 100, 108],
  ['cut', 110, 126],
  ['by', 128, 138],
  ['hand.', 140, 168],
  ['And', 204, 216],
  ['it', 218, 226],
  ['shows.', 228, 262],
]);

export const showcaseClock = clockOf('story-showcase', PROBE.frames, WORDS);

/**
 * The direction: the stallkeeper offers his wares and says his line, the customer peers at them and
 * answers. The camera opens on the whole square, travels in to the two of them, and cuts to each
 * as they speak.
 */
export const showcaseDirect: Direct = (s) => {
  const keeper = s.actor('keeper', showcaseKeeper, 'keeper');
  const customer = s.actor('customer', showcaseVisitor, 'customer', {face: -1});
  const said = s.say(keeper, 'every piece is cut by hand');
  const answer = s.say(customer, 'and it shows');
  keeper.lookAt(customer, 0, 0.2);
  customer.lookAt(keeper, 0, 0.2);
  keeper.pose('offer', said.start - 0.25, 0.4);
  keeper.rest(said.end + 0.3, 0.5);
  keeper.pose('shrug', answer.end - 0.2, 0.3);
  customer.pose('peer', s.cue('piece'), 0.6);
  customer.pose('doubt', answer.start - 0.2, 0.35);
  s.cam('wide', 0);
  s.cam('two', 0.7, 1.2, 'inOut');
  s.cam('keeper', s.cue('hand'));
  s.cam('customer', answer.start - 0.3);
};
