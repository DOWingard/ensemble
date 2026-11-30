# Story art guide

How to draw for the story stack: pieces of art, rigs and sets, the files under `shared/story/`.
How a scene uses them is in STORY.md.

## 1. The look

In the world each asset becomes a flat card standing in a lit 3D space, and one sun throws the
shadow of card onto card. What a card is made of is the channel's medium:

> {{S.story.medium}}

Every piece of art you draw is made of that medium and nothing else. Read it before you draw and
let it decide what a form is built from: cut sheets, clean vector shapes, painted strokes. The pen
lays pieces on top of each other and adds what the style asks for: a surface texture
(`story.grain`), an irregular outline (`story.edge.wobble`), a darker rim at each outline
(`story.rim`) and a soft shadow wherever one piece lies over another (`story.shadow`). A style
can turn each of these down to nothing, so a piece may come out textured and hand-cut or flat and
exact; draw the same way either way and let the style decide.

- **Detail comes from layers, not outlines.** A form is three to six overlapping pieces: a base, a
  shade piece, a highlight piece, a trim, a few small marks. Fine detail (stitches, wood grain,
  freckles) is pen marks on top. Nothing is outlined with one even dark line unless the medium
  says so; edges come from piece over piece.
- **Silhouette first.** Every character and every important prop must be recognisable from its
  filled outline alone, at the size it has in a wide shot.
- **The look is the style's.** Colours are the channel's swatches (STORY.md §8). How strong the
  texture is, how irregular the edges, how long the shadows, how much the parts of a puppet drift
  between drawings: the style decides, and the pen applies it. Do not imitate those effects by
  hand, and do not add a texture or an edge treatment the medium does not have.
- **Drift.** A rig is drawn again for every exposure, and when the style has jitter each of its
  parts is laid down a hair differently every time, as in stop motion. Still art is drawn once
  and does not drift.
- Original designs only. Do not imitate the characters or the style of an existing show.

## 2. Units and axes

Two spaces, never mixed:

| | On a card (art and rigs) | In the world (sets and scenes) |
|---|---|---|
| Unit | centimetres | metres (1 cm of art is 0.01 m) |
| x | right | right |
| y | **down** | **up** |
| z | none | toward the viewer |
| Angles | degrees, clockwise on screen | degrees: `yaw` about the vertical, `pitch`, `roll` |

- Draw at real sizes: an adult is about 175 cm tall, a door 200 cm, a mug 10 cm.
- A card is `w × h` cm. Its `anchor` is the point of the card that the origin sits on, as fractions
  of the card. The default `[0.5, 1]` is the bottom centre: the art stands **above** y = 0, so
  every y inside a figure is negative (the top of a 175 cm figure is y = -175) and feet are on
  y = 0. Anything drawn outside the card is cut off, so leave room for a raised arm or a hat.
- In the world a card stands with its anchor on the position it is given: a figure with the
  default anchor has its feet there. The ground is y = 0.
- Characters are drawn **facing screen-right**, a three-quarter view turned to the right, like a
  puppet. The stage mirrors the card when the character faces left, so never draw both
  directions.

## 3. The pen

A drawing function receives the pen, `g`. Every call lays something on what is already there.

| Call | Use it for |
|---|---|
| `g.piece(shape, colour, {lift})` | One piece of the medium: the main call. `lift` (cm) is how high the piece sits above the piece under it, which sets its shadow: 0 for the bottom piece, 0.2 to 0.4 for small pieces on a surface, 0.5 to 1 for a part clearly in front (an arm over the body, a nose). |
| `g.group(lift, () => {…})` | Several pieces that cast one shadow as one object (a whole arm, a head). Pieces inside still shadow each other. `{alpha}` fades the group. |
| `g.part(x, y, rot, () => {…})` | A jointed part: moves the origin to the joint and turns by `rot` degrees. Nest parts to build a skeleton (shoulder, elbow, hand). On a rig every part drifts with the style's jitter; `{still: true}` exempts one. |
| `g.line(shapeOrPoints, colour, width)` | A pen or pencil mark: a wrinkle, a stitch, a strand of hair. Width in cm. |
| `g.tint(shape, colour, {alpha})` | A flat wash over what is already there: a blush, a stain, form shading. No shadow, no texture. |
| `g.dots(shape, colour, {spacing, r, seed})` | Stipple inside a shape: stubble, freckles, speckle. |
| `g.hatch(shape, colour, {angle, spacing, width})` | Parallel marks inside a shape: wood grain, shading. |
| `g.text(str, x, y, {size, font?, lift?})` | Lettering: a sign, a name tag. `size` in cm; `font` is a type role of the style (`'label'` by default). With `lift` the letters are pieces with a shadow. Lettering stays readable on a mirrored card, so draw it once, the right way round. |
| `g.art(otherArt, x, y, {rot, scale, flip})` | Another piece of art drawn here: a held prop, a repeated ornament. |
| `g.clip(shape, () => {…})` | Draws only inside a shape: a pattern on a shirt, an eye inside its white. |
| `g.hole(shape)` | Cuts a hole through what is drawn so far: a window, a buttonhole. |
| `g.sway(seed, period)` | A slow number between -1 and 1 that changes with scene time: breathing, a bob, a flicker. For subtle life (1 to 2 cm, 1 to 3 degrees), never for acting. |

`g.t` is the held time in seconds (0 on a sheet) and `g.flipped` says the card is mirrored. Both
are rarely needed.

## 4. Shapes

`S` builds shapes; all sizes in cm.

- Boxes and rounds: `S.rect(x, y, w, h)`, `S.rrect(x, y, w, h, r)`, `S.circle(cx, cy, r)`,
  `S.ellipse(cx, cy, rx, ry, rot?)`, `S.sector(cx, cy, r0, r1, a0, a1)`, `S.star(…)`.
- Free forms: `S.poly(points)`, `S.smooth(points)` (a closed curve through the points: the main
  tool for organic forms), `S.blob(cx, cy, r, seed)`, `S.svg(d)` (an SVG path).
- Limbs and strips: `S.capsule(x1, y1, x2, y2, r1, r2)` (a tapered limb), `S.ribbon(points, width)`
  (a strip along a path: a cord, a tail, a lock of hair; `width` may be a function of 0…1).
- Open lines for `g.line`: `S.curve(points)`, `S.line(points)`.
- Every shape can be changed: `.move(dx, dy)`, `.scale(sx, sy)`, `.rot(deg, cx, cy)`, `.flipX(cx)`,
  `.wobble(amp, wavelength, seed)` (a hand-drawn edge, when the medium has one), `.plus(other)` (combine; a contour inside
  another becomes a hole).

Build shapes that never change once, at the top of the file, and reuse them in `draw`. Only what
depends on a parameter is built inside `draw`.

## 5. Layering inside a card

- Work from the back to the front and from large to small: the whole silhouette in a few big
  pieces first, then shade and highlight pieces, then trim, then pen marks.
- Raise `lift` with the layer. A piece with `lift: 0` casts no shadow and reads as printed; a
  piece with `lift: 1` reads as clearly in front.
- Shade with a darker swatch or `shade(colour, -0.15)` as a sliver piece along the side away
  from the light, not with a gradient. One shade piece and at most one highlight piece per form.
- Folds in clothing are darker slivers plus two or three pen lines.
- Size eyes and mouths for a wide shot: a face that only reads in close-up does not read.

## 6. Rigs

```ts
import {P, S, defineRig, shade, type BaseParams} from '@story/art';
import {brow, eye, mouth} from '@story/kit/face';

export type MakerParams = BaseParams & {arm: number; lean: number};

const SKIN = P.swatches[1];
const APRON = P.swatches[4];
const BODY = S.rrect(-12, -70, 24, 70, 8);
const HEAD = S.circle(0, -88, 15);
const ARM = S.capsule(0, 0, 0, 30, 4, 3);

export const maker = defineRig<MakerParams>({
  id: 'maker',
  desc: 'A maker in an apron who faces right; the near arm lifts.',
  w: 60,
  h: 120,
  params: {mouth: 'X', blink: 0, look: [0, 0], arm: 0, lean: 0},
  poses: {doubt: {arm: 20, lean: -4}, point: {arm: 80}},
  draw(g, p, tick) {
    g.part(0, 0, p.lean + g.sway('maker-body') * 0.6, () => {
      g.piece(BODY, APRON, {lift: 0.4});
      g.part(6, -62, -p.arm, () => g.piece(ARM, shade(SKIN, -0.08), {lift: 0.6}));
      g.part(0, -74, 0, () => {
        g.piece(HEAD, SKIN, {lift: 0.5});
        eye(g, [6, -91], 6, p, {lid: shade(SKIN, -0.12)});
        brow(g, [6, -97], 8, {tilt: p.lean});
        mouth(g, [7, -80], 9, p.mouth);
      });
    });
  },
});
```

- **Parameters.** `params` holds the rest value of every parameter. Numbers and lists of numbers
  travel between values; words and switches change at once. Name them for what a director would
  ask for (`arm`, `lean`, `open`), keep them few, and say in `desc` what the important ones do.
- **`BaseParams`** are `mouth` (one of nine shapes), `blink` (0 open, 1 shut) and `look` (`[x, y]`,
  each -1…1). The stage drives all three from the words and its own blink rhythm, so every
  character with a face must draw them: `eye(g, at, size, p, {lid})`, `brow(g, at, width, {tilt, lift})`
  and `mouth(g, at, width, p.mouth)` from `@story/kit/face`. The kit draws the nine mouth shapes
  (rest, closed, teeth, open, wide, round, pucker, teeth on lip, tongue up), so all characters
  of a channel speak alike. A moving thing without a face (a flag, a wheel) defines its own
  parameters and leaves `BaseParams` out.
- **Poses** are named sets of parameter values (`poses: {point: {arm: 80}}`). Give a rig the
  poses the story needs, each readable as a silhouette.
- **Pivots.** A limb is a `g.part` whose origin is the joint, and the joint sits inside the body
  piece, so no gap opens at a shoulder or a hip in any pose. Turn the part, not the shapes in it.
- **`draw` is pure.** It is a function of its parameters and the tick: no chance, no clock, no
  variable outside it that it changes. Variety comes from `rand('key')` and `rng('seed')`, idle
  life from `g.sway`.
- **What a character carries** all the time is part of its rig, drawn in the rig's file and
  shown or hidden by a parameter. Something that is handed over or put down is a piece of art of
  its own, which a scene places and moves as a prop. A rig never imports another asset.
- A rig is drawn for every exposure, so its cost is paid many times a second: see the budgets.

## 7. Sets

```ts
import {P, S, defineArt, shade} from '@story/art';
import {defineSet} from '@story/scene';

const ground = defineArt({
  id: 'yardGround',
  desc: 'The ground of the yard.',
  w: 600,
  h: 600,
  anchor: [0.5, 0.5],
  draw(g) {
    g.piece(S.rect(-300, -300, 600, 600), P.swatches[3], {lift: 0});
  },
});
const wall = defineArt({
  id: 'yardWall',
  desc: 'The back wall of the yard.',
  w: 600,
  h: 260,
  draw(g) {
    g.piece(S.rect(-300, -260, 600, 260), P.swatches[2], {lift: 0});
    g.piece(S.rect(-300, -24, 600, 24), shade(P.swatches[2], -0.2), {lift: 0.3});
  },
});

export const yard = defineSet({
  id: 'yard',
  desc: 'A walled yard: open ground, a wall at the back, a gate on the right.',
  build(w) {
    w.add(ground, {x: 0, z: 0, pitch: -90, name: 'ground', shadow: 'receive'});
    w.add(wall, {x: 0, z: -3, name: 'wall'});
  },
  marks: {centre: [0, 0, 0], gate: [2, 0, -1]},
  cams: {
    wide: {pos: [0, 1.5, 8], look: [0, 1, 0], fov: 35},
    close: {pos: [0.5, 1.4, 4.5], look: [0.5, 1.2, 0], fov: 28},
  },
});
```

- **`build(w)`** stands every card of the place: `w.add(art, {x, y?, z, yaw?, pitch?, roll?, scale?, name?, …})`.
  The art of a set is defined in the set's file, as above, or in a helper beside it
  (`yard.trees.ts`); give it an id that starts with the set's (`yardWall`). A set never imports
  another asset: it is copied into other videos by itself.
- **Ground.** One card laid flat with `pitch: -90`, anchored at its centre, `shadow: 'receive'`.
- **Depth.** Build the place in layers: what stands behind the action (z from -2 to -4), a far
  layer (z from -6 to -12), and one or two things in front of the action (z from 1 to 2) to look
  past. Keep at least 30 cm between layers that overlap on screen, so each casts a shadow on the
  next. A far layer can be drawn small and enlarged with `scale`.
- **Card options.** `shadow: 'both' | 'cast' | 'receive' | 'none'`; `fog: false` for a sky or a far
  backdrop that carries its own colour; `blend: true` for something see-through (glass, a glow),
  which casts no shadow and can be faded by a scene; `tint` to grade a far row; `flip` to mirror.
- **Air and light.** `w.fog(colour, near, far)` fades distant cards toward a colour, `w.light({dir, shadowTint, radius})`
  moves the sun, `w.background(colour)` sets what is behind everything. Each defaults to the
  style's value; change one only when the place needs it (night, an interior), with colours
  taken from the swatches.
- **Marks** are where actors and props stand: `[x, y, z]` in metres, feet at y = 0. Name them for
  the place (`bench`, `door`), not for a scene. Leave a body's width (60 cm) between two marks and
  keep marks 30 cm in front of the card behind them.
- **Cameras.** `{pos, look, fov}` in metres and degrees. The first one is the establishing shot.
  Give a set a wide shot, a closer shot for two figures, and a close shot per important mark.
  A camera looks toward -z, at most 30 degrees off straight ahead, with a field of view between
  18 and 50 degrees. Eye height is about 1.5 m.
- Marks and cameras are written out in the set as plain objects with plain names: scene writers
  and the channel's library read them from the file.

## 8. Budgets and cost

The numbers are in STORY.md §10. What makes a scene slow:

- **Area.** Every static card is drawn once at the resolution its closest camera needs. Large
  cards close to a camera cost the most; a backdrop the camera never approaches costs little.
- **Rigs.** A rig is drawn again for every exposure at the resolution of the current camera. Keep
  the piece count low; dots and hatches are cheap, pieces with shadows are not.
- **Count.** Many small cards cost more than a few larger ones: a row of trees is one card with
  the row drawn on it, not twenty cards.
- **Cameras.** Every named camera of a set adds to what must be sharp. Do not add cameras no
  scene uses.

## 9. Checklist before finishing an asset

1. The file is `shared/story/<art|cast|sets>/<id>.ts` and exports one constant `<id>` whose `id` is
   the same word and whose `desc` is one plain sentence saying what it shows.
2. It imports only `@story/art`, `@story/scene`, `@story/kit/face` and its own helper files.
3. It is drawn in the channel's medium and adds no texture or edge treatment the medium does not have.
4. Every colour comes from `P` (or `C`, `F`) through `shade`, `mix` or `alpha`.
5. `draw` is pure: no chance, no clock, nothing remembered between calls.
6. Art sits inside its card: nothing is cut off at the edges in any pose.
7. A character faces right, has all three face parameters, and stays whole in every pose.
8. A set has a ground, at least two layers of depth, the marks the scenes need and a first camera
   that shows the whole place.
9. `studio.mjs check` passes, and you have looked at the asset: a sheet of the rig's poses and
   mouth shapes, a still of the set from each camera.
