# 3D graphic primitives (graphic register, 3D)

The graphic register in real 3D: faceless figures, crowds, props, city sets and a globe under a
moving perspective camera, with a soft key light, matte materials and crisp outline edges. Same
vocabulary as the SVG primitives (pose names, cue shapes, camera curve), but everything lives in a
three.js scene inside `<Stage3D>`. Everything is a pure function of the frame (seeded, never
`Math.random`, no `useFrame`, no state or timers), takes its colours from the style tokens through
the stage palette, and logs bad input once as a JSON log line instead of throwing. Frame numbers
below are scene-local; start actions on the word with `cue('…')`.

```tsx
import {Stage3D, useStage3D} from '@stack/three/Stage3D';
import {camera3DAt, orbitKey, worldToScreen3D, distanceForHeight, type Camera3DKey} from '@stack/three/Camera3D';
import {Figure3D, POSES3D, figure3DPosition, figure3DJoint, figure3DSeatHeight, type PoseCue3D, type MoveCue3D} from '@stack/three/Figure3D';
import {Crowd3D, type CrowdBehavior3D} from '@stack/three/Crowd3D';
import {Ground3D, Box3D, Building3D, City3D, Edges} from '@stack/three/sets';
import {Tree3D, StreetLamp3D, Desk3D, DESK3D_HEIGHT, Chair3D, Laptop3D, Phone3D, Coin3D, Door3D, Storefront3D, Cart3D} from '@stack/three/props3d';
import {Globe3D, latLonToVec3} from '@stack/three/Globe3D';
import {Billboards, evalParticle, mulberry32, pathAt} from '@stack/three/fx';
import {matte, unlit, palette3D} from '@stack/three/look3d';
```

**Units and axes.** Metres; y up; the ground is y = 0; the default camera looks toward −z, so +z is
"toward the viewer" and +x is screen right. Yaw angles (`facing`, `rotation`) are degrees about y:
0 faces +z (toward the default camera), 90 faces +x, −90 faces −x, 180 faces away. The standard
figure is 1.8 m tall; a door is 2.1 m, a desk top 0.75 m, a shop facade 4.2 m.

**The look.** The canvas colour as background (`S.color.neutrals.canvas`), figures in the active
look's figure colour, props in a matte tone mixed from the canvas with ink edges, buildings one step
nearer the canvas with dim windows, one accent in a family colour.
No textures, no decorative glow. Shadows are off (figures get a soft contact shadow under the feet);
post-processing is off. Both are opt-in for a specific moment.

## 1. Stage3D — `@stack/three/Stage3D`

`<Stage3D camera fog? ground? shadows? post? background? toneMapping?>{scene}</Stage3D>`

The 3D canvas for one scene (fills its parent, normally the full 1920×1080 frame). It sets up the
style's light rig (`S.threeD.lighting.rig`: with the base values, a soft key from the upper left of
the opening view, 52° up and 40° left of the view direction, plus a low hemisphere ambient), the
background, fog, the camera and the tone mapping.

| Prop | Default | Meaning |
|---|---|---|
| `camera` | — | camera keys (§2); required |
| `fog` | none | `{near, far}` metres from the camera: linear fade into the background colour. City backdrops: `{near: 20, far: 80}` |
| `ground` | none | `true` or `{color?, size?}`: a matte ground disc at y = 0 that follows the camera and fades into the background toward its rim (so it never shows an edge) |
| `shadows` | off | `true` or `{size?}` (16 m area around the camera target): real shadows from the key light. Use for one dramatic moment, not by default |
| `post` | `'none'` | `'emphasis'`: gentle bloom on anything brighter than white (a transient flash). Wraps the composer with `PostReady` itself |
| `background` | palette `bg` | the canvas colour |
| `toneMapping` | `'soft'` | `'soft'` = identity below 0.8 with a gentle shoulder, so token colours (dark ones included) render as themselves; `'aces'` = filmic (crushes near-blacks); `'none'` clips |

`useStage3D()` (inside the stage) returns `{palette, pose, frame, fps, width, height, shadows, fog,
fogColor, fadeColor}`. `palette` = `{bg, figure, ink, prop, set, ground, glass, accent, warm}`, all
derived from the tokens and the active 2D look (`<LookProvider look="lit">` around the stage switches it): use these for custom meshes (`matte(palette.prop, {offset: true})` + `<Edges />`)
instead of literal colours. `pose` is the current camera pose (§2).

**Materials** come only from `@stack/three/look3d`; never write a material or light element
(`<meshStandardMaterial>`, `<pointLight>` …) or mount a canvas yourself. Both helpers are cached
per argument set, so equal calls share one material.

| Helper | For | Options |
|---|---|---|
| `matte(color, opts?)` | every solid surface: lit by the stage rig | `offset` (pushes faces back so `<Edges>` drawn on them never flicker), `side`, `emissive`, `emissiveIntensity`, `opacity` (below 1: translucent, no depth write) |
| `unlit(color, opts?)` | ink marks drawn over the world (rods, dots, ties, markers): the exact token colour from every side, ignoring the light | `opacity`, `side` |

`<mesh material={unlit(palette.ink, {opacity: t})}><cylinderGeometry args={[0.03, 0.03, len, 8]} /></mesh>`

## 2. Camera — `@stack/three/Camera3D`

A key `{frame, pos, target, fov?, ease?}` says: on `frame` the camera is at `pos` looking at
`target` with vertical field of view `fov` (degrees, default 40). Before the first key the camera
holds it; after the last it holds the last. Between keys `pos` and `target` ease independently with
the style's camera curve (`ease: 'camera'`, default: `S.registers.graphic.camera.easing`, cubic-bezier(0.65, 0, 0.35, 1)),
or `'standard'` / `'linear'`; fov eases through tan(fov/2), so a zoom feels even. Moves shorter than
1.2 s (`camera.minMoveDuration`) are logged as abrupt.

- `camera3DAt(keys, frame)` → `{pos, target, fov}` (pure). **Continuing a move across a cut:** the
  next scene's first key is `{frame: 0, ...camera3DAt(prevKeys, prevSceneFrames)}`.
- `orbitKey(frame, target, radius, azDeg, elDeg, fov?)` → a key `radius` m from `target`, at azimuth
  `azDeg` (0 = on the +z side looking toward −z, 90 = on the +x side) and elevation `elDeg`. Two
  orbit keys with different azimuths make a dolly around the subject (it eases along a straight
  line between the two positions, so keep the azimuth change under ~60° per move or add a middle key).
- `worldToScreen3D(pose, [x, y, z], width, height)` → `[px, py]` or `null` behind the camera.
- `distanceForHeight(size, share, fov?)` → the camera distance at which an object `size` m tall
  fills `share` of the frame height.

Moves: **push-in** (move `pos` toward the subject, often with a slightly narrower fov), **pull-back**
(reveal), **truck** (move `pos` and `target` together sideways), **orbit** (orbit keys), **tilt**
(move only the target). Hold between moves; move on the words.

| Shot | Figure share of frame height | Distance for a 1.8 m figure | fov |
|---|---|---|---|
| Close / medium (one or two actors acting) | 0.45–0.6 | 4–5.5 m | 34–40 |
| Full figure acting (minimum for a readable pose) | ≥ 0.22 | ≤ 11 m | 36–40 |
| Establishing / street with a crowd | 0.12–0.2 | 12–20 m | 40 |
| City overview | — | 30–60 m, `pos` 8–20 m up | 40–45 |

Put the camera target around chest height (1.1–1.6 m) for figure shots; raise the target above
the action (2.5–3 m) on wide shots so the figures sit in the lower third instead of above an empty
ground. Keep the camera above ~1.4 m unless a low angle is the point.

## 3. Figure3D — `@stack/three/Figure3D`

`<Figure3D x z height? color? facing? build? hair? poses? moves? idle? seed? start? opacity? hold? contact? />`

A faceless matte mannequin with a full skeleton, drawn with a few instanced draw calls.
`(x, z)` = the ground point between the feet; it stands on y = 0 (its lowest point touches the ground
in every grounded pose).

| Prop | Default | Meaning |
|---|---|---|
| `height` | 1.8 | standing height in metres |
| `color` | palette `figure` | fill (the one the story is about may take a family colour, e.g. `F.orange.primary`) |
| `facing` | 0 | yaw before any cue or move changes it (0 faces the default camera) |
| `build` | `'average'` | `'slim' \| 'average' \| 'broad' \| 'heavy'` |
| `hair` | `'short'` | `'none' \| 'short' \| 'bun' \| 'ponytail' \| 'long'` |
| `poses` | stand | pose cues (below) |
| `moves` | none | walks and runs (below) |
| `idle` | `true` | breathing and a slow weight shift (living things only) |
| `seed` | `'figure'` | idle phase; give every figure in a scene its own |
| `start` | none | entrance: fades in over `short` from this frame |
| `opacity` | 1 | overall opacity |
| `hold` | none | `{node, hand?, follow?, offset?}`: three/R3F objects drawn around (0, 0, 0) = the grip point, e.g. `<Phone3D x={0} z={0} />`. `hand`: `'near'` (default; the right, gesturing hand), `'far'`, `'both'` (between the palms: a carried box). Upright and facing the figure's way unless `follow` (rotates with the hand). `offset` in metres in that held frame |
| `contact` | `true` | soft contact shadow under the feet (fades as the figure leaves the ground) |

**Pose cues** `poses={[{at, pose, len?, facing?, ease?, toward?}]}`: from frame `at` the figure
blends into `pose` over `len` frames (default 36 = 0.6 s), hips first, hands last. `ease:
'anticipate'` adds a small wind-up (no overshoot) — use it for big moves. `facing` turns the figure
to a yaw over the transition. `toward: [x, y, z]` (or `[x, z]`) faces a world point; `gesture`,
`point`, `reach` and `offer` also aim the right arm at it. Give a cue at `at: 0` for the opening pose.

| Pose | What it reads as |
|---|---|
| `stand` | relaxed stance |
| `walk`, `run` | walking / running **in place** (treadmill); real travel comes from `moves` |
| `gesture` | open hand extended forward: presenting, "look at this" |
| `point` | pointing forward |
| `reach` | on tiptoe, arm high |
| `cheer` | both fists up: success |
| `slump` | head and shoulders dropped: defeat, tiredness |
| `push` | leaning in, both hands forward at chest height: a cart, a door |
| `carry` | forearms forward at waist height; put the box in `hold` with `hand: 'both'` |
| `sit` | seated; the seat is `figure3DSeatHeight(H)` above the ground |
| `type` | seated, hands forward, typing loop |
| `think` | hand to chin |
| `shrug` | palms up, shoulders raised |
| `wave` | hand raised, waving loop |
| `offer` | arm out at waist height, palm up (hold a coin or a phone in it) |
| `handshake` | arm out at waist height; two figures 0.5·H apart facing each other meet hands |
| `phone` | looking down at the near hand (put a `Phone3D` in `hold`) |
| `fly` | horizontal, one fist forward, airborne |
| `hover` | floating upright, legs relaxed, airborne |
| `punch` | right fist thrown forward, weight on the front leg |
| `fall` | toppling backward, arms out |

A custom pose is `{...POSES3D.stand, …}` with fields `lean`, `chest`, `twist`, `head`, `headTurn`,
`tilt` (degrees), `shrug` (−1…1), `armR`/`armL` = `[forward, out, roll, elbow]`, `legR`/`legL` =
`[forward, out, knee, foot]` (degrees, measured in the figure's upright frame; `armR` is the near,
gesturing arm), `handR`/`handL` (`'relaxed' | 'open' | 'fist' | 'point'`), `lift` (fraction of the
height), `air` (0 = grounded, 1 = airborne) and `dx`. A cue may also pass a partial pose object.

**Moves** `moves={[{at, to: [x, z], via?, len?, gait?}]}`: from `at` the figure walks to `to`
(through `via` points) with planted feet, easing in and out over 0.45 s. Default length ≈
`distance / (0.7·H) · fps + 27` frames (1.26 m/s for a 1.8 m figure); `gait: 'run'` is 2.4× faster
with a running stride. It faces its direction of travel and keeps that facing after arriving until a
cue turns it. A move that starts before the previous one ends waits for it. During a held pose
(`push`, `carry`, `phone`, …) the legs walk and the upper body keeps the pose: push a cart with the
`push` pose plus a move, and move the cart with `figure3DPosition`.

- `figure3DPosition(x, z, moves, frame, fps, height?)` → `{x, z, facing, walking}` (pure): the ground
  point at any frame, for props that travel with a figure and cameras that follow one.
- `figure3DJoint(props, joint, frame, fps)` → `[x, y, z]` for `'handR' | 'handL' | 'hands' | 'head' |
  'chest' | 'pelvis'`: aim a camera at a head, attach a label over a figure, place an object in a hand.

Layout: a seated figure goes at the chair's `(x, z)` with `facing` = the chair's `rotation`; the desk
is ~0.85 m in front of it with `rotation = facing + 180` and the laptop on it at `y={DESK3D_HEIGHT}`
with `rotation = facing + 180`. A cart pushed by a figure: the figure 0.75 m behind the handle.

## 4. Crowd3D — `@stack/three/Crowd3D`

`<Crowd3D count area behaviors? seed? height? color? overrides? start? facing? detail? />`

`count` figures with seeded variety (height 0.92–1.06×, build, hair, a ≤ 9 % tint toward the
background), spread over `area = {x, z, w, d}` (centre and extents in metres) on a jittered grid. One
instanced batch: 60 people cost about as much as one figure in draw calls. `overrides = {i: {color?,
hair?, build?, height?}}` restyles person `i`. Same seed, same crowd.

Behaviours run in order of `at`; each person starts after finishing what they were doing:
- `{at, type: 'mill', radius?}` — wander short distances, pausing and turning (radius 0.9·H).
- `{at, type: 'gather', to: [x, z], radius?, side?, stagger?}` — walk to slots around `to` and face
  it. `side: 'front'` (default) = a shallow arc on the camera side of `to` (they watch what the
  camera sees past them: a shop window); `'back'` = an arc beyond `to`, facing the camera (an
  audience facing a speaker who stands toward the camera); `'ring'` = all round. Radius default
  1.4·H. Paths do not cross.
- `{at, type: 'walk', to: [x, z], spread?, stagger?, gait?}` — everyone heads to a point, keeping
  their relative positions scaled by `spread` (0.6).
- `{at, type: 'disperse', from?, distance?, stagger?}` — walk away from a point (default 3·H).
- `{at, type: 'face', to: [x, z], stagger?}` — turn toward a point.
- `{at, type: 'pose', pose, share?, stagger?, len?}` — a share (0–1) strike a pose with anticipation.

Tips: 8–14 people for a street, 30–60 for a square; `detail` drops to `'low'` above 24 people (half
the vertices, the same silhouette). Keep the gather target in front of buildings (larger z than the
facade), never inside them.

## 5. Sets — `@stack/three/sets`

| Component | Props (defaults) | Notes |
|---|---|---|
| `Ground3D` | `color?` (palette ground), `size?` (160), `y?` (0) | the same disc `Stage3D ground` draws; use directly for a second level |
| `Box3D` | `x, y? (0 = bottom), z, w, h, d, color?, edges? (true), edgeColor?, rotation?` | a matte box standing on `y` (its bottom face). Blocks, crates, plinths, a podium |
| `Building3D` | `x, z, w, d, h, lit?, color?, windows? (true), edges? (true), seed?` | one building with a procedural window facade; `lit` lights about a fifth of the windows dim warm |
| `City3D` | `area, seed?, heights: [min, max], block? (22), street? (10), clear?, lit?, color?, windows?, edges?` | a seeded grid of blocks (1–4 buildings each) in one draw call. `clear: Rect3D[]` keeps rectangles empty; lots crossing them are cut back or dropped |
| `Edges` | `geometry?, color?, width?, threshold? (30°), opacity?` | crisp outline lines; inside a `<mesh>` it outlines that mesh. Give the mesh `matte(color, {offset: true})` so lines never flicker |

`cityLayout(props)` returns the buildings City3D would draw (pure): place lamps on its streets, keep
figures out of its lots. City backdrops sit 40–60 m behind the action with fog `{near: 20, far: 80}`,
heights 9–46 m; the action happens on a cleared street in front.

## 6. Props — `@stack/three/props3d`

Every prop takes `{x, z, y?, scale?, color?, rotation?}`: ground point (`y` = base height, e.g.
`DESK3D_HEIGHT` for something on a desk), uniform scale (1 = real size), main fill (default palette
`prop`) and yaw. Front faces +z at rotation 0. Matte fills, light ink edges, secondary fills as tones
between fill and ink.

| Prop | Size | Options |
|---|---|---|
| `Tree3D` | `size` 5 m tall | `kind: 'round' \| 'pine' \| 'tall'`; faceted crown, no edges |
| `StreetLamp3D` | `size` 4.5 m | `lit` (warm head); the arm reaches toward +z (over the street at rotation 0) |
| `Desk3D` | 1.4 × 0.7 m, top 0.75 m | `width, depth, height, pedestal: 'left' \| 'right' \| 'none'`; the user sits on its +z side |
| `Chair3D` | seat = `figure3DSeatHeight()` | `kind: 'office' \| 'simple'`, `seat`; faces +z, set `rotation` = the sitter's facing |
| `Laptop3D` | 0.34 m wide | `open` 0…1, `lit` (light screen); screen at the back edge, the user at +z |
| `Phone3D` | 0.15 m | `lit` (default true); lies flat, centred: the `hold` prop for `phone` |
| `Coin3D` | `size` 0.36 m (story scale) | `spin` (°/s), `flat`; stands on its rim; its colour via `color` |
| `Door3D` | 0.95 × 2.1 m | `open` 0…1 (swings toward +z, hinge on the left), `width`, `height` |
| `Storefront3D` | 6 × 4.2 m facade, 4 m deep | `width, height, depth, awning: 'striped' \| 'plain' \| 'none', accent, lit, doorSide`; `(x, z)` = bottom centre of the facade, which faces +z; door 2.2 m |
| `Cart3D` | 0.9 m basket, handle 1.0 m | `full`; rolls toward +x, handle on −x |

## 7. Globe3D — `@stack/three/Globe3D`

`<Globe3D radius position? rotation? tilt? spin? graticule? land? color? points? arcs? />`

A matte Earth in the prop tone with coastline and graticule lines in ink. `rotation` = the longitude
facing +z (the camera), `tilt` = the latitude facing it (default 20), `spin` = °/s in the Earth's own
direction. `graticule`: `true` (30°), a step, or `false`. `land` (true) draws coastlines.

- `points: [{lat, lon} | {city}, color?, start?, size?]` — dots (default `F.orange.primary`); `start` pops them in.
- `arcs: [{from, to, at, len? (96), color?, lift?}]` — great-circle arcs between `[lat, lon]` pairs or
  city names, lifting off the surface (0.25·radius at 90° or more) and drawing on from `at` over
  `len` frames, with a dot at each end.
- `latLonToVec3(lat, lon)` → unit vector (lon 0 on +z, north up), for custom marks.

City names are the 2D globe's `CITIES` (40 startup hubs); an unknown name is logged and skipped.
Turn the globe so destinations are within ~70° of the centre, as in 2D.

## 8. Effects — `@stack/three/fx`

`Billboards` + `evalParticle` (instanced dust/smoke discs and additive sparks), `gridChunks` /
`solveChunks` / `chunkAt` / `landings` (closed-form rigid debris), `mulberry32` / `range` /
`unitVector` (seeded randomness) and `pathAt` / `velocityAt` / `scalarAt` / `pulse` / `windowed`
(time-keyed paths and envelopes). All closed-form in time. Glow sparks are for a transient moment
only (the look has no decorative glow); pair them with `post="emphasis"` if they should bloom.

## 9. Labels and 2D overlays

Text, arrows and callouts stay 2D: an `AbsoluteFill` above the stage holding the scene's SVG layer,
placed with the same camera keys.

```tsx
const frame = useCurrentFrame();
const {width, height, fps} = useVideoConfig();
const pose = camera3DAt(KEYS, frame);
const head = figure3DJoint(HOST, 'head', frame, fps);           // HOST = the Figure3D's props object
const p = worldToScreen3D(pose, [head[0], head[1] + 0.35, head[2]], width, height);
<AbsoluteFill>
  <Stage3D camera={KEYS} ground><Figure3D {...HOST} /></Stage3D>
  <AbsoluteFill>
    <svg width="100%" height="100%" viewBox={`0 0 ${width} ${height}`}>
      {p ? <text x={p[0]} y={p[1]} textAnchor="middle" fill={S.color.neutrals.text}>founder</text> : null}
    </svg>
  </AbsoluteFill>
</AbsoluteFill>
```

## 10. Worked examples

### A. Walk over and shake hands, camera pushes in
```tsx
const meet = cue('they shook on it');
const KEYS: Camera3DKey[] = [
  {frame: 0, pos: [0, 2.1, 13], target: [0, 2.4, -4]},              // wide: street, figures low in frame
  {frame: meet - 140, pos: [0, 2.1, 13], target: [0, 2.4, -4]},
  {frame: meet, pos: [-0.3, 1.55, 5.7], target: [0, 1.1, 0.3], fov: 34},
];
<Stage3D camera={KEYS} ground fog={{near: 20, far: 80}}>
  <City3D area={{x: 0, z: -52, w: 190, d: 64}} seed="street" heights={[9, 46]} lit />
  <Storefront3D x={5} z={-6.5} accent={F.orange.primary} lit />
  <Figure3D x={-3.9} z={0.4} facing={90} seed="visitor"
            moves={[{at: meet - 190, to: [-0.46, 0.4]}]}
            poses={[{at: 0, pose: 'stand'}, {at: meet, pose: 'handshake', len: 30}]} />
  <Figure3D x={0.46} z={0.4} facing={-90} build="broad" hair="none" seed="host"
            poses={[{at: 0, pose: 'stand'}, {at: meet, pose: 'handshake', len: 30}]} />
</Stage3D>
// Next scene: {frame: 0, ...camera3DAt(KEYS, sceneFrames)} as its first key.
```

### B. A crowd gathers at the shop window
```tsx
const go = cue('everyone went next door');
<Crowd3D count={11} seed="street" area={{x: 8.5, z: -1, w: 7, d: 3}}
  behaviors={[
    {at: 0, type: 'mill', radius: 1.4},
    {at: go, type: 'gather', to: [6, -4.4], radius: 2.4},          // front arc, watching the window
    {at: go + 300, type: 'pose', pose: 'cheer', share: 0.4},
  ]}
  overrides={{4: {color: F.orange.primary}}} />
```

### C. Someone at work
```tsx
<Chair3D x={0} z={0} rotation={90} />
<Figure3D x={0} z={0} facing={90} poses={[{at: 0, pose: 'type'}]} seed="dev" />
<Desk3D x={0.85} z={0} rotation={-90} pedestal="left" />
<Laptop3D x={0.8} y={DESK3D_HEIGHT} z={0} rotation={-90} lit />
```

### D. A globe with arcs from one city
```tsx
<Stage3D camera={[{frame: 0, pos: [0, 0.4, 7], target: [0, 0, 0], fov: 36}]}>
  <Globe3D radius={1.8} rotation={-10} tilt={28} spin={2}
    points={[{city: 'London', start: 10}]}
    arcs={['New York', 'Lagos', 'Nairobi', 'Bangalore'].map((c, i) => ({from: 'London', to: c as CityName, at: 30 + i * 9, len: 80}))} />
</Stage3D>
```

## 11. Rules, performance and checks

- **Determinism.** Every position comes from the frame: seeded randomness (`mulberry32`, the `seed`
  props), no `Math.random`, no `useFrame`, no React state or timers. Remotion renders frames out of
  order across tabs.
- **Imperative three mutations go in `useLayoutEffect`**, never in render or `useEffect`.
- **Post-processing** only through `Stage3D post`; a hand-built `EffectComposer` needs `<PostReady>`.
- **Closed look.** Lights belong to `Stage3D`, materials to `matte` / `unlit`, the canvas to
  `Stage3D`. A raw `*Material` or `*Light` element, or a `ThreeCanvas`, steps outside the style's look.
- **Rendering:** stills with `node scripts/stills.mjs <Comp> <frame,frame,…> [outDir]`; the GPU
  backend is `vulkan` on Linux and `angle` elsewhere by default (`REMOTION_GL` overrides). Expect ~1 s per 1080p frame for a street
  scene with a city, a dozen figures and props, and about the same for a 60-person crowd.
- **Budget per scene:** ≤ 3 `City3D`s (each one draw call), ≤ ~60 crowd figures, ≤ ~20 individual
  `Figure3D`s, a few dozen props. Shadows and post roughly double the cost; keep them for moments.
- One focal action per shot; the camera, the poses and the light point at it.
- Acting figures fill ≥ ~22 % of the frame height; at most one figure or prop in an accent colour.
- Feet on the ground: props and figures stand on y = 0; held items go in `hold`, not floating.
- Camera: hold, move on the word, hold. No move under 1.2 s.
- Render stills at the start, mid-move and end of every shot, and look at them.
