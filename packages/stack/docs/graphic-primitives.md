# Graphic primitives (graphic register)

Story-telling visuals: silhouette figures, crowds, props and sets under a moving camera, a globe
with arcs, shape morphs and particle flows. Every primitive is **SVG**: put it inside the scene's
one full-canvas `<Svg>` layer (1920×1080, 60 fps). Everything is a pure function of the frame
(seeded with `random('seed')`, never `Math.random`), takes colours from the active look and the
style tokens, and logs bad input once with a JSON log line instead of throwing. Frame numbers below
are scene-local; in a scene, start actions on the word with `cue('…')`.

```tsx
import {LookProvider, useLook} from '@stack/primitives/look';
import {Figure, POSES, figurePosition, seatHeight, type PoseCue, type MoveCue} from '@stack/primitives/Figure';
import {Crowd, type CrowdBehavior} from '@stack/primitives/Crowd';
import {Camera, Parallax, cameraAt, worldToScreen, type CameraKey} from '@stack/primitives/Camera';
import {Stage} from '@stack/primitives/Set';            // `Set` is the same component; prefer Stage (no clash with JS Set)
import {Storefront, Cart, Skyline, StreetLamp, Tree, Desk, Chair, Laptop, Coin} from '@stack/primitives/props';
import {Globe, GlobePoint, MapArc, ArcFan, CITIES, type CityName} from '@stack/primitives/Globe';
import {Morph, morphPath, shapes} from '@stack/primitives/Morph';
import {Flow} from '@stack/primitives/Flow';
```

Style values used below live in `S.registers.graphic` (figure height 320, walk speed 0.7 heights/s,
pose transition 0.6 s, camera curve cubic-bezier(0.65, 0, 0.35, 1), zoom 0.6–3, parallax 0.3 /
0.65 / 1.25, idle amplitude 3 px over 3.8 s).

## 1. Looks — `@stack/primitives/look`

Two looks; every primitive below reads its colours from the active one.

| Look | Figures | Background | Props |
|---|---|---|---|
| `'silhouette'` (default) | the look's `figure` colour | the canvas | line art in the look's `ink` on its `fill` |
| `'lit'` | the look's `figure` colour | a flat backdrop panel in the look's `backdrop` colour | line art in the look's `ink` on backdrop-coloured fills |

The colours of each look are the style's (`S.registers.graphic.looks.<name>`): which of the two is
the light one depends on the style.

- `<LookProvider look="lit">…</LookProvider>` switches a subtree. `useLook()` returns
  `{name, bg, backdrop, figure, figureFar, ink, fill, depth: {bg, mid}}`: `bg` = what figures stand
  against, `backdrop` = panel colour or `null`, `depth.bg` / `depth.mid` = flat tones for far and
  middle layers (floors, skylines).
- The lit look needs its panel: give `<Camera viewport={{x: 48, y: 48, w: 1824, h: 984}}>` and the
  panel is drawn and the world clipped to it. The silhouette look needs no panel.
- An accent colour can be weaker against the lit look's panel than against the canvas; when the
  focus of a scene is drawn in a family colour there, keep an object in the look's `figure` colour
  under or next to it.

## 2. Figure — `@stack/primitives/Figure`

`<Figure x y height? color? facing? build? hair? coat? bag? hold? poses? moves? idle? seed? perspective? start? opacity? farColor? gapColor? />`

A faceless silhouette character with a full skeleton. `(x, y)` = the ground point between the feet
(world px); it stands **on** y.

| Prop | Default | Meaning |
|---|---|---|
| `height` | 320 | standing height in px (a 360 px door fits a 320 figure) |
| `color` | look `figure` | fill. Standing and idle figures are one solid shape; inner detail appears only for actions: the far arm and leg are shaded toward the background when they swing clear (stride, arm swing), and a thin separation line traces an arm lifted across the body (carry, type, think, phone, push) |
| `facing` | `1` | `1` right, `-1` left, before any cue or move changes it |
| `build` | `'average'` | `'slim' \| 'average' \| 'broad' \| 'heavy'` |
| `hair` | `'short'` | `'none' \| 'short' \| 'bun' \| 'ponytail' \| 'long' \| 'curly'` |
| `coat` | none | `true` (same colour) or a colour string (two-tone figure) |
| `bag` | none | `'shoulder' \| 'backpack'` |
| `hold` | none | `{node, hand?: 'near'\|'far'\|'both', layer?: 'between'\|'front', follow?}`: SVG drawn around (0, 0) at the grip point (e.g. `<Phone x={0} y={0} size={34} />`); `'between'` (default) lets the hand close over it; `follow` rotates it with the forearm |
| `poses` | stand | pose cues (below) |
| `moves` | none | walks (below) |
| `idle` | `true` | breathing and a slow weight shift (living things only) |
| `seed` | `'figure'` | give every figure in a scene its own (idle phase) |
| `perspective` | none | `{y0, k}`: height × (1 + k·(y − y0)/100) as the figure walks in depth |
| `start` | none | entrance: fades in over `short` from this frame (omit = present) |

**Pose cues** `poses={[{at, pose, len?, facing?, ease?, toward?}]}`: from frame `at` the figure blends
into `pose` over `len` frames (default 36 = 0.6 s), hips first, hands last. `ease: 'anticipate'` adds
a small wind-up against the move (no overshoot) — use it for big moves (cheer, reach, push).
`facing` turns the figure (it passes through a frontal view, no mirror pop). `toward: [x, y]` aims
the gesturing arm of `gesture`, `point`, `reach` or `offer` at a world point and faces it. Give a
cue at `at: 0` for the opening pose.

| Pose | What it reads as |
|---|---|
| `stand` | relaxed three-quarter stance |
| `walk` | walking **in place** (treadmill, for a scrolling set); real walking comes from `moves` |
| `gesture` | open hand extended forward: presenting, "look at this" |
| `point` | pointing forward |
| `reach` | on tiptoe, arm high: reaching for something above |
| `cheer` | frontal, both fists up: success |
| `slump` | head and shoulders dropped: defeat, tiredness |
| `push` | leaning in, both hands forward at chest height: pushing a cart, a door, a boulder |
| `carry` | forearms forward at waist height: carrying a box (put the box in `hold`, `hand: 'both'`) |
| `sit` | seated; the seat is `seatHeight(H)` px above the figure's y |
| `type` | seated, hands forward, typing loop |
| `think` | hand to chin |
| `shrug` | frontal, palms up, shoulders raised |
| `wave` | hand raised, waving loop |
| `offer`, `handshake` | arm out at waist height, palm open |
| `phone` | looking down at a phone in the near hand |

A custom pose is `{...POSES.stand, …}` with fields `turn` (−1…1; 0 profile, ±1 facing the viewer),
`lean`, `chest`, `head` (degrees forward), `shrug` (−1…1), `armN`/`armF`/`legN`/`legF` as
`[root, elbow-or-knee, wrist-or-ankle]` degrees (root measured from straight down, + = forward),
`handN`/`handF` (`'relaxed' | 'open' | 'fist' | 'point'`), `lift` and `dx` (body offsets as fractions of height).

**Moves** `moves={[{at, to: [x, y], via?, len?}]}`: from `at` the figure walks to `to` (through
`via` points), with planted feet, easing in and out over 0.45 s. Default length in frames
≈ `distance / (0.7·height) · 60 + 27` (a 320 px figure covers ≈ 224 px/s). It faces its direction of
travel; after arriving it keeps that facing until a cue turns it. A move that starts before the
previous one ends waits for it. During a held pose (`push`, `carry`, `phone`, …) the legs walk and
the upper body keeps the pose — push a cart by giving the figure the `push` pose and a move, and
move the cart with `figurePosition(...)`.

`figurePosition(x, y, moves, frame, fps, height?)` → `{x, y, walk, …}` is the figure's ground point
at any frame (pure): attach props to walking figures, aim cameras at them, sort depth.

Layout tips:
- Figures at different depths: larger y = nearer; draw nearer figures later.
- Two figures shaking hands: feet ≈ 0.67·H apart (≈ 215 px at 320). A cart pushed by a 320 px
  figure: `<Cart size={190}>` at `x + 168`, the same y.
- Readable sizes: 300–340 px for the actors of a shot; crowds down to ~200 px; below ~120 px poses stop reading.

## 3. Crowd — `@stack/primitives/Crowd`

`<Crowd count area behaviors? seed? height? perspective? color? overrides? start? />`

`count` figures with seeded variety (height 0.9–1.08×, build, hair, coat, bag), spread evenly across
`area = {x, y, w, h}` (ground rectangle, world px; y spans depth, `y + h` = front edge). Figures are
re-sorted by depth every frame and scaled by `perspective` (default 0.08 = 8 % smaller per 100 px
further back from the front edge). Farther figures are tinted slightly toward the background.
`height` = typical height at the front edge (default 320). `overrides = {i: {color?, hair?, build?,
coat?, height?}}` restyles person `i` (e.g. the one who matters in a family colour). Same seed, same crowd.

Behaviours run in order of `at`; each person starts after finishing what they were doing:
- `{at, type: 'mill', radius?}` — wander short distances around where they stand, pausing and
  turning, until the next behaviour (radius default 0.9·height).
- `{at, type: 'gather', to: [x, y], radius?, stagger?}` — walk to slots in a shallow arc around
  `to` (radius default 1.4·height; the arc opens toward the viewer, slots up to 0.22·radius in front
  of `to`) and face it. Paths do not cross.
- `{at, type: 'disperse', from: [x, y], distance?, stagger?}` — walk away from `from` sideways
  (default 3·height).
- `{at, type: 'face', to: [x, y], stagger?}` — turn toward a point (a speaker, a shop).
- `{at, type: 'pose', pose, share?, stagger?, len?}` — a share (0–1, default all) strike a pose
  with anticipation, e.g. `{type: 'pose', pose: 'cheer', share: 0.45}`.

Tips: put the area **in front of** the set's ground line (larger y than the ground); keep 8–14
people for a street; the crowd is one group, so a figure that must overlap it goes before (behind)
or after (in front of) the `<Crowd>` element.

## 4. Camera — `@stack/primitives/Camera`

`<Camera keys viewport?>{world}</Camera>`

Children are drawn in **world px**. A key `{frame, x, y, zoom, ease?}` says: on `frame` the screen
centre shows world point (x, y) at `zoom`. Before the first key the camera holds the first pose;
after the last it holds the last. Between keys it eases with the style's camera curve (`ease:
'camera'`, default), or `'standard'` / `'linear'`; zoom interpolates geometrically, so a push-in
feels even. Zoom is clamped to 0.6–3 and moves shorter than 1.2 s are logged as abrupt. Keys
`[{frame: 0, x: 960, y: 540, zoom: 1}]` = world equals screen.

- Moves: **pan** (x/y), **push-in** (zoom up toward the subject), **pull-back** (zoom down to reveal),
  **zoom-through** (pan + zoom together). Hold still between moves; start moves on the words.
- `viewport={{x, y, w, h, r?}}` (screen px) clips the world to a panel and, in the lit look, fills it
  with the backdrop.
- `cameraAt(keys, frame)` → `{x, y, zoom}` is pure: to continue a move across a cut, the next scene
  starts with `{frame: 0, ...cameraAt(previousKeys, previousSceneFrames)}`.
- `<Parallax depth>` inside a Camera moves its children by `depth` × the camera motion (0 = fixed to
  the screen, 1 = the world, > 1 = foreground passing faster). `useCamera()` gives the current pose;
  `worldToScreen(pose, wx, wy)` places HTML labels over the moving world.

## 5. Stage (Set) — `@stack/primitives/Set`

`<Stage ground bg? mid? fg? depths? floor? floorColor?>{action}</Stage>` (inside a `<Camera>`)

Layers back to front: `bg` (parallax 0.3: skyline, hills), `mid` (0.65), a flat floor below
`ground` in the look's `depth.bg` tone with a thin ground line, the children (the action, moving with
the camera), then `fg` (1.25: a lamp post or branch at the frame edge; keep it sparse). `depths`
overrides the factors; `floor={false}` removes the floor. All layers are in world px; a layer drawn
for the rest pose looks right at zoom 1 and slides by its factor as the camera moves.

## 6. Props — `@stack/primitives/props`

Flat line art: outlines at style weights, fills from the look, secondary fills as tones between fill
and ink. Every prop takes `x, y, size?` (height in px), `ink?`, `fill?`, `accent?` (applied only
when given: awning stripes, liquids, flags), `start?` (outline draws on over `medium`, then fills fade
in over `short`; omit = fully drawn) and `opacity?`. Line weight does not scale with `size`; a camera
zoom does scale it.

Standing props anchor at **bottom-centre on the ground** (x, y):

| Prop | Default size | Options |
|---|---|---|
| `Storefront` | 560 | `width?` (= size), `awning?: 'striped'\|'plain'\|'none'`, `lit?` (bright window, dark goods), `doorSide?: 'left'\|'right'`, `goods?` (true). Door 360 tall |
| `Kiosk` | 420 | `awning?: 'striped'\|'plain'`, `goods?`, `part?: 'all'\|'back'\|'front'` (a vendor stands between back and front) |
| `Door` | 375 | `open?` 0..1 (swings toward the viewer) |
| `Building` | 520 | `width?`, `floors?` (9), `cols?`, `roof?: 'flat'\|'antenna'\|'setback'`, `lit?`, `seed?`; background scale |
| `Skyline` | 300 (max height) | `width?` (1920, centred on x), `seed?`, `flat?` (true: flat `depth.bg` shapes), `windows?` |
| `Sign` | 260 | `board?: 'rect'\|'arrow'`, `pointing?: 1\|-1` |
| `Tree` | 480 | `kind?: 'round'\|'tall'\|'pine'` |
| `StreetLamp` | 520 | `facing?: 1\|-1`, `lit?` |
| `Desk` | 135 (top at y − size) | `pedestal?: 'left'\|'right'` (a seated figure's knees go under the open end) |
| `Chair` | 175 (seat 76) | `kind?: 'office'\|'simple'`, `facing?` |
| `Easel` | 300 | `chart?: 'bars'\|'line'\|'none'`, `values?` (0..1; last one takes accent), `progress?` 0..1 |
| `Lab` | 250 (bench 165) | flask, beaker, test tubes |
| `Cart` | 170 | `facing?` (1: handle on the left, pushed right), `full?` |
| `Rocket` | 220 | `flame?` 0..1, `rotate?` |
| `Trophy` | 110 | |
| `Briefcase` | 70 | `anchor?: 'bottom'\|'handle'` (handle = for a hand) |
| `Box` | 90 | `anchor?: 'bottom'\|'center'` (center = carried in both hands) |
| `Flag` | 200 | `facing?` |
| `CoinStack` | `count`·8 + 13 | `count?` (5), `seed?` |

Hand-held items anchor at their **centre**: `Laptop` 60 (`view?: 'front'|'side'`, `facing?`,
`anchor?`, `lit?`, `rotate?`), `Phone` 40 (`lit?`, `rotate?`), `Coin` 36 (`mark?: 'ring'|'dollar'`,
`squash?` 0..1, `rotate?`), `Banknote` 34, `Document` 64 (`kind?: 'text'|'chart'|'contract'`),
`Lightbulb` 66 (`lit?`, `rays?`), `Gear` 60 (`teeth?`, `rotate?`).

Placement helpers: `storefrontLayout(size?, width?, doorSide?)` → `{signY, signWidth, doorX,
doorWidth, windowX, awningY}` offsets from the anchor; `deskTopY(y, size?)`, `chairSeatY(y, size?)`
(a figure needs ≈ 0.22·H: the default chair suits 320), `kioskCounterY(y, size?)`, `signBoardY(size?)`.

## 7. Globe — `@stack/primitives/Globe`

`<Globe cx cy r lon lat spin? views? start? graticule? ocean? land? ink?>{marks}</Globe>`

Orthographic Earth (screen px) centred on (lon, lat). `spin` (deg/s) turns it in its real direction
until the first view turn. `views=[{frame, lon, lat, len?}]` are **turns**: at `frame` the globe
starts turning to centre (lon, lat), arriving `len` frames later (default 96), the shortest way round.
`start` draws the outline on, then fades ocean and land in. `graticule` = `true` (30°) or a step in
degrees. Marks go inside the Globe:

- `<GlobePoint lat lon start? r? color?>` — a dot, hidden behind the globe, fading at the limb.
- `<MapArc from to start len? lift? color? width? dots?>` — a great-circle arc that draws on over
  `len` (default 96) and lifts off the surface by `lift`·r (0.25 at 90° or more; less on short
  arcs); hidden where it passes behind. `from`/`to` = `{lat, lon}` or a city name. Colour default
  `F.orange.primary`, width `W.bold`, end dots on.
- `<ArcFan from to={[...]} start stagger?>` — one arc per destination, `stagger` frames apart (8).

`CITIES` holds 40 startup hubs by name (`'San Francisco'`, `'New York'`, `'London'`, `'Lisbon'`,
`'Berlin'`, `'Lagos'`, `'Nairobi'`, `'Bangalore'`, `'Singapore'`, `'Shenzhen'`, `'Tokyo'`,
`'São Paulo'`, …); an unknown name is logged and skipped. `useGlobe()` exposes the projection for
custom marks.

Tips: turn the view to sit between the origin and its destinations so every destination is within
≈ 70° of the centre — arcs to places near the limb read as hooks; at r ≈ 400 small countries are
coarse; one fan per shot.

## 8. Morph — `@stack/primitives/Morph`

`<Morph keys len? fill? stroke? strokeWidth? samples? start? opacity?>`

`keys=[{at, d, fill?}]`: the first key's shape shows from the start; at each later key's `at` the
shape morphs into its `d` over `len` frames (default `medium`), fill blending in OKLab. Any SVG path
works (all commands, relative or absolute). Contours are resampled by arc length, paired largest to
largest (solids with solids, holes with holes), and aligned to the least-travel start point, so the
in-betweens stay clean. Extra contours split off from (or merge into) the main contour. `stroke`
draws an outline (`strokeWidth` a `W` key, default `'base'`); omit `fill` and pass `stroke` for an
outline-only morph. `morphPath(from, to, t)` is the pure in-between path.

Shape builders (`shapes.*`, all closed paths): `circle(cx, cy, r)`, `rect(x, y, w, h, r?)`,
`polygon(cx, cy, r, n, rot?)`, `star(cx, cy, r, inner, n?)`, `arrowUp(x, y, w, h)`, and
`bars(x, baseY, w, h, values, gap?, plinth?)` — a bar chart joined by a thin plinth into **one**
contour, so a single shape morphs into it without splitting.

Tips: wind holes opposite to the solid (a door in a shop icon) and they stay holes; prefer
one-contour targets; 0.8–1.2 s reads as a transformation, faster looks like a glitch.

## 9. Flow — `@stack/primitives/Flow`

`<Flow path start? end? rate? speed? glyph? size? color? spread? jitter? prefill? track? seed? opacity? />`

Particles run along `path` (an SVG path string or a list of points) from its start to its end at
constant `speed` px/s (260), emitted `rate` per second (3) with seeded irregularity (`jitter`
0.35). `glyph`: `'dot'` (10 px), `'coin'` (26 px, `F.orange.primary`, spinning), `'person'` (34 px tall,
standing on the path). `spread` scatters them sideways (px). `start` = first emission; `end` = last
emission (those in flight finish); `prefill` shows the stream already flowing at `start`. `track`
draws the path as a dotted guide. Particles fade in and out over the first and last 40 px.

Particles in flight ≈ rate × (path length / speed); keep it under ~15 for a calm stream.

## 10. Worked examples

### A. A figure gestures on the word
```tsx
const {cue} = useScene();
const at = cue('this is the market');
<Svg>
  <Camera keys={[{frame: 0, x: 960, y: 540, zoom: 1}]}>
    <Stage ground={860}>
      <Storefront x={1300} y={860} awning="striped" accent={F.orange.primary} lit />
      <Figure x={760} y={900} poses={[
        {at: 0, pose: 'stand'},
        {at, pose: 'gesture', toward: [1300, 600], ease: 'anticipate'},
        {at: at + 150, pose: 'stand'},
      ]} seed="host" />
    </Stage>
  </Camera>
</Svg>
```

### B. A camera push across a set
```tsx
const push = cue('nobody comes in');
const KEYS: CameraKey[] = [
  {frame: 0, x: 1400, y: 470, zoom: 0.84},                 // establishing: both shops
  {frame: push, x: 1400, y: 470, zoom: 0.84},              // hold until the word
  {frame: push + 150, x: 1080, y: 760, zoom: 1.75},        // 2.5 s push-in on the keeper
];
<Svg>
  <Camera keys={KEYS}>
    <Stage ground={860} bg={<Skyline x={1400} y={860} width={5200} size={520} />}>
      <Storefront x={650} y={860} awning="plain" />
      <Storefront x={2150} y={860} awning="striped" accent={F.orange.primary} lit doorSide="left" />
      <Figure x={1080} y={905} build="broad" hair="none" coat poses={[{at: 0, pose: 'stand'}, {at: push + 90, pose: 'slump'}]} seed="keeper" />
    </Stage>
  </Camera>
</Svg>
// The next scene continues from the same picture: {frame: 0, ...cameraAt(KEYS, sceneFrames)}
```

### C. A crowd converges on a shop
```tsx
const go = cue('everyone goes next door');
<Crowd
  count={11}
  seed="street"
  area={{x: 300, y: 885, w: 650, h: 70}}
  height={300}
  behaviors={[
    {at: 0, type: 'mill', radius: 160},
    {at: go, type: 'gather', to: [2110, 888], radius: 360},
    {at: go + 360, type: 'pose', pose: 'cheer', share: 0.4},
  ]}
  overrides={{4: {color: F.orange.primary}}}
/>
```
(Inside the `<Stage>` of example B; the shop at x = 2150 stands on ground 860, the crowd stands in
front of it at y 885–955.)

### D. A globe fans out from one city
```tsx
const FAN: CityName[] = ['London', 'Berlin', 'Stockholm', 'New York', 'Toronto', 'São Paulo', 'Lagos', 'Nairobi', 'Cairo', 'Dubai'];
const spread = cue('within a year it was everywhere');
<Svg>
  <Camera keys={[{frame: 0, x: 960, y: 540, zoom: 1}, {frame: spread + 240, x: 960, y: 520, zoom: 1.12}]}>
    <Globe cx={960} cy={540} r={400} lon={-40} lat={26} spin={3} start={0} graticule
           views={[{frame: spread - 110, lon: -14, lat: 24, len: 110}]}>
      <GlobePoint {...CITIES.Lisbon} start={spread - 20} r={9} color={F.orange.primary} />
      <ArcFan from="Lisbon" to={FAN} start={spread} stagger={9} len={80} />
    </Globe>
  </Camera>
</Svg>
```

## 11. Checklist for a graphic shot

- One focal action per shot; the camera and the poses point at it.
- Light figures on the canvas, or dark figures on the lit panel — never mid-grey figures on mid-grey.
- At most one figure in the accent colour (the one the story is about).
- Feet on the ground: figures stand at y ≥ the stage's ground line; props stand on it.
- Camera: hold, move on the word, hold. No move under 1.2 s; zoom ≤ 3.
- Idle motion is automatic for figures; props, sets and text stay still.
- Render stills at the start, the middle of each move, and the end of the shot, and check them.
