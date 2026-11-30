# story

The story stack (`channel-story`): an engine of cards in a lit 3D world on three.js, hosted as
Remotion scenes. A scene is a place with a cast and a camera: flat cards stand in real 3D space
under one sun, seen by one perspective camera. Each card is drawn on a 2D canvas with the
material's surface texture, outline and contact shadows as the style sets them, and the sun casts
each card's shadow onto the cards behind it. Every frame is a pure function of its number: frames
can be drawn in any order, alone or in sequence, and come out the same.

The look comes from the `story` group of the channel style file: what the world is made of
(`story.medium`, in words, for the agents that draw), the swatches, the texture, the edges, the
shadows, the fog and how many drawings a second. The same engine draws cut paper (grain, wobbly
edges, held drawings), clean flat-vector cards (no texture, exact edges, smooth motion) or painted
cards, depending on those values.

## Requirements

- Node 22+
- `channel-stack` (`packages/stack`) beside this package. The style file reaches the engine through
  that stack's `channel-style` alias, the fonts through its `@stack/style` module, and the scripts
  reuse its webpack override and its GL backend selection.
- Rendering needs headless Chrome with WebGL. The scripts here render with software GL by default.

## How a scene works

- **A set** (`defineSet`) is a place: it stands its cards in the world, sets fog and light, and
  names its marks (positions) and cameras. The first camera is the establishing shot.
- **Art** (`defineArt`) is anything still: a prop, a sign, a wall. It is drawn once.
- **A rig** (`defineRig`) is a puppet redrawn on every exposure from its parameters. Character rigs
  take `mouth`, `blink` and `look`, which the stage drives.
- **A direction** (`Direct`) is a function called once per mount. It stands actors and props on the
  stage and keys everything that moves.

Art is drawn in centimetres, x right and y down, with the origin at the card's anchor (bottom
centre by default). The world is in metres, y up and z toward the viewer; 1 cm of art is 0.01 m.

Time: the camera moves on every frame; actors and props are re-posed once per exposure
(`story.exposure.rate` drawings per second): a low rate gives the held feel of stop motion, a rate
near the frame rate smooth motion. An actor or prop stood with `smooth: true` moves on every frame instead. Direction times
are scene-local seconds. The only thing a scene takes from its place on the video's timeline is
the exposure phase (its start frame modulo the hold length), so a scene whose beat did not change
keeps its pixels when earlier beats move, and two scenes that meet at a cut change drawings on the
same frames.

Speech: `say(actor, phrase)` spells each word of the phrase into mouth shapes with a letter table,
spreads them over the word's frames one per exposure, and rests the mouth in pauses of 0.18 s or
more. Shapes lead the sound by 0.04 s. There is no audio analysis. The nine shapes are X (rest),
A (m, b, p), B (teeth, most consonants), C (e, a), D (ah), E (o, er), F (oo, w), G (f, v) and H (l).
Blinks are seeded by the actor's name and the scene id.

Drawing: before the first frame, the stage samples the camera every 0.25 s and at every camera key,
and fixes each static card's texture density from those samples. A card is drawn on the CPU the
first time a frame can see it (in view, or in the sun's shadow frustum). Density never depends on
which frames were drawn, so a frame drawn on its own equals one drawn in sequence.

## Layout

| Path | Contents |
|---|---|
| `src/scene.ts` | `@story/scene`: what a scene file imports. Loading it registers the look and the fonts and gives the host its browser-side parts |
| `src/art.ts` | `@story/art`: what an asset file imports |
| `src/kit/face.ts` | `@story/kit/face`: eyes, brows and the nine mouth shapes, coloured from the style's `face` group |
| `src/style.ts` | The only module that imports the style. Hands the `story` group to the look; exports `P`, `C`, `F` |
| `src/fonts.ts` | The only module that imports the math stack. Maps each typography role to its family and weight, and waits until those faces can be drawn |
| `src/clock.ts` | Frame to stage time: exposures, held time, exposure phase, blinks |
| `src/lipsync.ts` | Words to mouth shapes and timed mouth cues |
| `src/engine/look.ts` | The look: `lookProblems`, `lookFrom`, `look()`, `fontFor` |
| `src/engine/stage.ts` | The stage a direction is written against: `Stage`, `Actor`, `Node`, `defineSet` |
| `src/engine/world.ts` | The world: cards, sun, fog, camera, the WebGL renderer, lazy card drawing and texture budgets |
| `src/engine/pen.ts` | The pen: the only way art gets onto a card (pieces, lines, hatching, dots, text, clips, holes) |
| `src/engine/shape.ts` | Shapes in card centimetres (`S.rect`, `S.circle`, `S.smooth`, `S.ribbon`, `S.svg`, …), immutable |
| `src/engine/bake.ts` | Art and rigs to pixels at a density the world chooses |
| `src/engine/types.ts` | The asset contract: `Art`, `Rig`, `BaseParams`, `Tick`, `Viseme`, `Place`, `CardOpts`, `Cam` |
| `src/engine/anim.ts` | Keyframe tracks and eases |
| `src/engine/color.ts`, `rand.ts` | Colour helpers; seeded hashes, generators and noise |
| `src/engine/canvas.ts` | Every 2D context, CPU-backed (`willReadFrequently`) so drawing is deterministic |
| `src/engine/log.ts` | JSON log lines; every context starts with `story:` |
| `src/host/StoryScene.tsx` | The element a scene returns: mounts the stage and draws the current frame |
| `src/host/StorySheet.tsx` | Asset sheets: rigs and art in a grid on one 2D canvas, no WebGL |
| `src/host/mount.ts` | Mounting a stage, the stage clock, the mount key and the stage cache |
| `src/preview/` | The preview compositions: the showcase a style preview shows (`story-showcase`, `story-cast`, `story-mouths`: a market square, two figures and their sheets, coloured by role from the style's swatches) and the plain probe the golden frames are taken from (`story-probe`, `story-poses`, `story-visemes`) |
| `docs/STACK.md`, `docs/art-guide.md` | The scene contract and the art guide for scene and asset writers |
| `golden/manifest.json` | Hashes of the golden frames and of the style they were recorded with |
| `scripts/golden.mjs` | Golden frames (`npm run verify`) |
| `scripts/style-preview.mjs` | Six sample stills of a style |
| `test/` | Unit tests; `helpers.ts` holds a neutral look and a fake world |

## Public modules

A scene or asset file imports only these three modules.

`@story/scene` (`src/scene.ts`): `StoryScene`, `StorySheet`, `defineSet`, and the types `Direct`,
`SceneClock`, `Stage`, `Actor`, `Node`, `SetDef`, `ActorOpts`, `PropOpts`, `Cam`, `CardOpts`,
`Place`, `Vec3`, `World`, `Ease`, `StorySceneProps`, `StorySheetProps`, `SheetMode`.

`@story/art` (`src/art.ts`): `defineArt`, `defineRig`; the pen's types (`Pen`, `PieceOpts`,
`LineOpts`, `TextOpts`); `S` and `Shape`; colour helpers `alpha`, `hex`, `hsl`, `mix`, `rgb`,
`shade`; seeded randomness `hash`, `rng`, `rand`, `randRange`, `noise1`, `noise2`, `fbm2`; `EASE`,
`Track`; and the style's colours: `P` (the style's `swatches`, `ink` and `face` colours), `C` (the
style's neutrals) and `F` (its colour families).

`@story/kit/face` (`src/kit/face.ts`): `eye`, `brow`, `mouth`, `VISEMES`.

In Studio, the `@story` alias points at `src/`, and a file of a story project may import only
`react`, `@studio/scene`, `@story/scene`, `@story/art` and `@story/kit/<name>`. A scene hands the
clock Studio's runtime gives it to the host:

```tsx
import React from 'react';
import {useScene} from '@studio/scene';
import {StoryScene, type Direct} from '@story/scene';
import {yard} from '../shared/story/sets/yard';
import {figure} from '../shared/story/cast/figure';

const direct: Direct = (s) => {
  const a = s.actor('figure', figure, 'left');
  const {end} = s.say(a, 'this is how story speaks');
  a.pose('wave', s.cue('story'), 0.4);
  a.rest(end + 0.3, 0.5);
  s.cam('wide', 0);
  s.cam('close', 3.2, 1.2, 'inOut');
};

export default function Scene() {
  return <StoryScene set={yard} direct={direct} scene={useScene()} />;
}
```

The stage offers `actor`, `prop`, `say`, `cue`, `mark`, `cam` (a duration of 0 is a cut),
`camShake` and `shadows`. Every actor and prop can `move`, `show`, `hide`, `fade`, `nudge` and
`shake`; an actor can also `pose`, `rest`, `to`, `add`, `walk`, `lookAt`, `face` and turn its
`blinks` on or off. `engine/stage.ts` documents each method. `docs/STACK.md` and `docs/art-guide.md` are
written for the agents that write scenes and assets; Studio copies them into a project as
`STORY.md` and `STORY-ART.md`.

A warning is logged when a scene stands more than 6 actors, a set has more than 12 cameras or more
than 160 cards, or the camera turns more than 30° away from looking straight down −z (cards are
flat and face +z, so a camera turned further sees them edge on).

## The host

`StoryScene` mounts the scene's stage (a WebGL canvas) and shows frame `f` by asking the stage for
it. The host keeps no animation state.

- While rendering, the mount holds the render (`delayRender`) until the stage is built, and each
  frame is drawn synchronously in a layout effect, so its pixels are on the canvas before the page
  is captured. A stage that fails to mount or draw cancels the render with its error.
- In the live player, the cards a frame needs are drawn in slices of about 24 ms per animation
  frame, and a label ("Building the story stage…", then "Drawing pieces: n of m") shows
  until the frame is whole. Errors are thrown from render, so the scene's own error card shows them.
- A render draws card textures at 1.3 times the density the camera needs, with a 4096 px shadow
  map. The player draws at half the needed density, with a 2048 px shadow map. Each density is a
  step on a fixed ladder (0.5 to 48 px per cm). The static card textures of one page have a budget
  (1.5 GB in a render, 0.4 GB in the player), split between the two stages that can be alive at
  once; a stage over its share lowers every card one step at a time and logs a warning.
- A stage is built once per mount key: scene id, canvas size, fps, frames, beat length, exposure
  phase, quality, a digest of the word frames, the look, and the identity of the set and the
  direction. The cache keeps one stage while rendering and two in the player (the scene on show
  and the one before it), and disposes the one unused longest.
- A mount waits up to 10 s for the style's role fonts to load. Canvas text drawn before its face
  loads falls back to another font without any error, so the wait is what keeps text on a frame
  independent of timing.

`StorySheet` lays rigs and art out in a grid on one 2D canvas, each with its name under it:
`mode="art"` shows every asset once, `"poses"` each rig at rest and in each named pose,
`"visemes"` each rig's nine mouth shapes. It uses no WebGL.

## Commands

Run from this folder; the npm scripts also run from the repository root with `-w channel-story`.

```sh
npm test                 # unit tests in Node: no browser, no GPU
npm run typecheck
npm run verify           # golden frames: renders in headless Chrome on software GL
node scripts/style-preview.mjs --style <style.json> --out <folder>   # six sample stills
```

The tests cover keyframe tracks, the clock, colour helpers, seeded randomness, shapes, lip sync,
the look and its validation, the stage against a fake world (direction, cues, lip sync, blinks,
cameras, error messages, frame purity), and the host's parts that need no browser (mount key,
mount sequence and its failures, the stage cache, the font check, the sheet layout, the face kit).
`purity.test.ts` also reads the sources and fails when:

- anything calls `Math.random`, `fetch` or `XMLHttpRequest`, or uses `setInterval`, `crypto` or
  web storage;
- the date is read outside `engine/log.ts`; `performance.now` is used outside `engine/log.ts`,
  `engine/world.ts`, `fonts.ts` and `host/mount.ts` (where it only times work and budgets card
  drawing); `setTimeout` is used outside the font poll, or `requestAnimationFrame` outside
  `StoryScene`;
- a 2D context is created outside `engine/canvas.ts`;
- a module other than `style.ts` imports `channel-style`, or one other than `fonts.ts` imports
  `@stack/*`;
- a relative import leaves `src/`, a file mentions a call of the scene hook `useScene()`, or the
  scene's start is read anywhere but `host/mount.ts` (and there only for the exposure phase).

### Golden frames

`npm run verify` runs `scripts/golden.mjs`: it bundles the preview compositions with the base style
(`../stack/style/neutral.style.json`), renders fixed frames at half size (960×540) and compares
the hash of each picture with `golden/manifest.json`.

- `story-probe` frames 0, 30, 32, 36 and 150 in one page, then 150 again in a fresh page
- `story-poses` frame 0
- `story-visemes` frame 0

Before any comparison it checks three things that must hold whatever the manifest says: frames 30
and 32 are equal (one exposure, camera at rest), frames 30 and 36 differ (the next exposure), and
frame 150 drawn alone in a new page equals frame 150 drawn in sequence. The manifest must also have
been recorded with the base style as it is now; when the style changes, the run fails and asks for
a new recording.

It renders only with `swangle` (software GL), so it never touches a graphics driver: a different
backend named by `--gl`, `REMOTION_GL` or `STUDIO_GL` makes it exit with status 2. No GPU is
needed, and `STUDIO_GL=swangle npm run verify` is accepted. The render browser is one already
installed under `node_modules/.remotion` of this package, Studio, the math stack or the
repository root (`--browser` names another); when there is none, the renderer downloads its own.
PNGs go to a new temporary folder, printed at the end, or to `--out <folder>`. The last line
printed is the result as JSON, including how long the stage took to mount, the first frame, and
the median frame of a run of frames 60–84. No reference figures for these times are recorded yet.
Exit status: 0 passed or recorded, 1 a frame differs or the render failed, 2 bad usage.

To record the manifest: run `npm run verify`, look at the PNGs, then run
`node scripts/golden.mjs --record`. A recording is refused when the three checks above fail. While
the manifest is empty, a run fails with "no golden frames are recorded yet" and prints what to look
for:

- surface texture is visible on large pieces when the style has grain
- outlines have a darker rim when the style has one
- a piece lying on another casts a contact shadow along the style's shadow direction
- the figure and the crate cast a sun shadow on the ground
- the far hills are fogged toward the fog colour
- the lettering on the crate is set in the style's label face, not a fallback font
- `story-visemes` shows nine distinct mouth shapes
- `story-poses` shows the figure at rest and in two poses that differ

The golden frames are a manual check, not part of `npm test`.

### Style preview

`scripts/style-preview.mjs` renders six stills of a style from the showcase: four moments of
`story-showcase` (the whole square, the two figures, one speaking, a close shot), the poses sheet
of both figures and the mouth-shapes sheet. The showcase belongs to no channel: it shows the
style on a place and on characters of the detail a channel's own will have, and takes its
colours by role (the quietest light earth for the ground, the strong colour nearest red for the
awning), so it reads sensibly with any swatches. It writes `<out>/<n>-<CompositionId>.jpg` and `<out>/preview.json` (the
style's hash, the backend, the scale and the frames) and prints that record as its last line.
Options: `--gl <backend>`, `--scale` (0.5 by default, at most 1), `--browser
<chrome-headless-shell>`. The backend is `--gl`, else `REMOTION_GL`, else `swangle`; a hardware
backend is allowed but logged as a warning. The stills of one composition come from one page, so
the stage is built once per composition.

The command line and the record are the same as the math stack's preview script. Studio's
style compiler runs this one when it shows a style on the story stack (the lead stack of the
channel's type, or the stack asked for), passing `--style`, `--out`, `--gl` and the render browser it uses, and
keeps one set of stills per style content and stack.

## How the style drives the look

`src/style.ts` registers `lookFrom({story: style.story})` as the source of the look; only the
`story` group is handed over. The look is built on the first call to `look()`, so a style without
a usable `story` group fails where a scene first draws (inside React render, on the scene's error
path) rather than while the bundle's modules load, which would take down every scene in the
bundle. A bundle made with the math stack's webpack override (the scripts here, and Studio)
validates the whole style first and refuses such a style before anything is drawn.

`lookFrom` checks the group with `lookProblems` and throws on any problem: `NO_STORY_GROUP` when
there is no `story` key at all (*The style has no "story" group. Story scenes need a style whose
channel type allows the story stack.*), otherwise *The style's "story" group is not valid:* followed
by every problem. A valid group is copied key by key (unknown keys dropped), the shadow direction
normalised, and the result deep-frozen. `lookId()` counts look changes, and caches whose content
depends on the look key on it.

| Key | What it sets | Enforced |
|---|---|---|
| `medium` | what the world is made of, in words; read by the agents that draw art and scenes, never by the engine | a string |
| `swatches` | the colours every piece of art is drawn from, light to dark | 6 to 24 colours |
| `backdrop` | the clear colour behind every card | colour |
| `fog.color`, `near`, `far` | default distance fog, metres | near and far at least 0; far greater than near |
| `grain.amount`, `fine`, `coarse` | surface texture strength (0 = none) and its two tile sizes in cm | amount 0 to 1; fine and coarse greater than 0 |
| `shadow.color`, `alpha`, `blur`, `reach`, `lift`, `direction` | the contact shadow a piece casts on the piece under it inside one card; lengths in cm, direction x right and y down | alpha 0 to 1; blur, reach, lift at least 0; direction two numbers, not both 0 |
| `sun.direction`, `tint`, `radius` | card-on-card shadows: the direction light travels (world space, y up), the shadow tint, the shadow filter radius | direction three numbers, not all 0; radius 0 to 8 |
| `rim.color`, `width`, `alpha` | the darker rim at a piece's outline | width at least 0; alpha 0 to 1 |
| `edge.wobble` | how far an outline strays from the exact shape, cm (0 = exact) | at least 0 |
| `shade.dark`, `light` | end points of `shade(colour, k)` for k in −1…1 | colours |
| `exposure.rate` | drawings per second for held animation | 6 to 30 |
| `jitter.position`, `rotation` | per-exposure drift of rig parts, cm and degrees (0 = none) | at least 0 |
| `ink` | default line and text colour | colour |
| `face.ink`, `white`, `mouth`, `teeth`, `tongue`, `blush` | the face kit's colours | colours |

Every colour is `#rrggbb`. The pen reads shadow, grain, rim, edge, jitter and ink when it draws; the
world reads sun, fog and backdrop; the face kit reads `face`; the host hands the exposure rate to
the stage clock. `channel-stack` checks the same rules when a style is validated (`storyProblems`
in `style/channel.mjs`), so a style that passes there builds a look here; Studio's tests compare
the two on the same inputs.

`src/fonts.ts` tells the engine the family and weight of every typography role of the style. Canvas
text asks for a role with `fontFor(role)`; an unknown role falls back to the `label` role, then to
a generic sans-serif face, with one warning per role.

## Manual verification

1. `npm test` and `npm run typecheck` pass.
2. `npm run verify` passes. If the manifest is empty or the base style changed, open the PNGs in the
   printed folder, check them against the list above, and record with
   `node scripts/golden.mjs --record`.
3. `node scripts/style-preview.mjs --style ../stack/style/neutral.style.json --out <folder>` writes
   six JPEGs and `preview.json`. Run it again with a channel's style and check that the
   swatches, texture, edges, shadows, fog and the crate's lettering follow that style.
4. In a player, a story scene shows "Building the story stage…", then "Drawing pieces: n of m",
   then the frame. Scrub back and forth: a frame shows the same picture however it was
   reached.
5. Run the style preview with a copy of a style whose `story.exposure.rate` is 40: it exits with
   status 1, and its log names `story.exposure.rate must be at most 30`.
