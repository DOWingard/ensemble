# stack

A code-only animation stack for explainer videos (the math stack: charts, diagrams, notation and visualisations in 2D and 3D), built on Remotion (React → video). Every visual decision (canvas, colour, type, maths font, line, motion, emphasis, 3D) is read from a single channel style file, so you change the look in one place and every scene follows.

## Requirements

- Node 22+
- No network at render time: the fonts are files in `src/fonts` (fetched once at install from the pinned list in `packages/deps/fonts.lock.json`; the per-family modules there are generated from it), and maths is typeset by MathJax 4 from the installed package (jsDelivr is tried only if that package is missing)

## Style file

Everything the stack draws with comes from one style file (format 4.0.0): colours, type roles and
scale, line weights, motion, transitions, the 3D light rig and finish, the prose rules the
scene-writing agents follow, what kind of channel the style is for (`channel`, which also decides
the animation stacks its scenes may use), and the look of story scenes (`story`), read by the
story stack.
`CHANNEL_STYLE=/path/to/style.json` names it; without the variable the stack reads
`../channel.style.json`. A missing file or one that fails validation (a file of another format
version fails on its `version`) stops the bundler at once with a JSON error naming the file and
the tokens.

| File | What it is |
|---|---|
| `style/neutral.style.json` | the base style: complete, valid, of no channel. What a new profile is drawn with, and the reference the generated files are made from |
| `style/style.schema.json` | the format (JSON Schema 2020-12), generated: every key, its type, colours as `#RRGGBB`, easings as four numbers, a role's font among the carried families with a weight that family has, positive sizes and durations, opacities in 0–1, the closed lists of the `channel` group, and a `version` of format 4 |
| `style/minimum.json` | the tokens the code reads, generated: found by the TypeScript compiler in the sources of this stack, of Studio and of the story stack, plus four read as plain JSON (`canvas.formats.landscape` width, height and fps, `channel.type`) |
| `style/version.mjs` | `STYLE_VERSION` (`4.0.0`), in its own file so the schema generator can read it without loading the schema it writes |
| `style/channel.mjs` | the `channel` group's lists and checks (`CHANNEL_TYPES`, `STACK_IDS`, `BIBLE_KEYS`, `channelProblems`), the stacks of each channel type (`STACKS_BY_TYPE`, `stacksOf`, `leadStack`), and the range checks of the `story` group (`storyProblems`, `NO_STORY_GROUP`). No imports, so the generator, the format module and every reader share it |
| `style/index.mjs` | `loadStyle(text)`, `validateStyle(style)`, `describeProblems(problems)`, `carriedFonts()`, `MINIMUM`, `STYLE_VERSION`, `schema`, and everything `channel.mjs` exports |
| `style/index.d.mts` | TypeScript declarations of `index.mjs`, with the `ChannelType`, `StackId` and `BibleKey` types |
| `src/channel-style.d.ts` | the TypeScript shape of a style, generated |

```sh
npm run style:generate                             # schema, minimum and types, from the base style
node scripts/style-preview.mjs --style <style.json> --out <folder>   # six sample stills at half size
npm run golden -- --style <style.json> --dir <folder> --update      # record golden frames of a style
npm run golden -- --style <style.json> --dir <folder>               # render again and compare
npm run verify                                     # typecheck + golden frames of the base style
```

`style:generate` runs `scripts/style-types.mjs` (writes `src/channel-style.d.ts`) and
`scripts/style-schema.mjs` (writes `style.schema.json` and `minimum.json`). Both take keys and
value types from the base style, never its values. Run it after adding or removing a key in
`neutral.style.json`, or after code starts reading a token it did not read before.

`style-preview.mjs` writes `<out>/<n>-<CompositionId>.jpg` and `<out>/preview.json` (the style's
hash and the frames), and prints that record as its last line. `--gl <backend>`, `--scale` (0.5 by
default) and `--browser <chrome-headless-shell>` are optional. Every stack package has a script at
this path with this command line; Studio calls it to show a style before it is adopted.

Golden frames are 27 fixed frames of the demo compositions. They are rendered with the software
backend (`swangle`), which gives the same pixels on every run, so the comparison is exact. With
`--gl vulkan` frames differ slightly between runs, and a tolerance applies (at most 0.1 % of pixels
changed, mean difference at most 1/255). A set is recorded as `manifest.json` (the style's hash,
the backend, and a hash of each frame's pixels); with the images kept beside it a failing frame is
also measured. `--only <CompositionId>[,…]` limits a run, `--keep <folder>` keeps the new renders.
`golden/neutral/` holds the manifest of the base style.

### The `channel` group

```json
"channel": {
  "type": "explainer",
  "guidance": "",
  "bible": {"cast": "", "places": "", "props": "", "world": ""}
}
```

| Key | Value |
|---|---|
| `type` | the kind of channel: `explainer`, `storytelling` or `hybrid` (`CHANNEL_TYPES`) |
| `guidance` | free text given to the director word for word: which stack suits which kind of scene, what to avoid |
| `bible` | the story bible as free text: `cast`, `places`, `props`, `world` (`BIBLE_KEYS`). All four keys must be present; they may be empty |

The type alone decides which animation stacks a channel's scenes may use, lead stack first
(`STACK_IDS` lists them: `math` for visualisations of ideas, `story` for scenes with a cast, sets
and a camera):

| `type` | `stacksOf(type)` | `leadStack(type)` |
|---|---|---|
| `explainer` | `math` | `math` |
| `storytelling` | `story`, `math` | `story` |
| `hybrid` | `math`, `story` | `math` |

`STACKS_BY_TYPE` holds the table; `stacksOf(type)` returns a fresh array of it (an unknown type
reads as `explainer`) and `leadStack(type)` its first entry. The lead stack is where a scene goes
when nothing else (the guidance, the scene's own needs) decides. A storytelling channel lists
`math` second so a scene that must show an exact chart, number or derivation can cut to a math
scene; its guidance may forbid that. The stacks are never stored in a style.

`channelProblems(channel)` checks a `channel` group on its own (the types and closed lists the
schema also states) and returns `{path, message}` problems, empty when the group is valid.

### The `story` group

The look of story scenes, read by the story stack. Every style carries it, whatever its channel
type; the base style's values describe plain flat cards (no texture, exact edges, no drift,
smooth motion) in neutral greys.

| Key | Rule |
|---|---|
| `medium` | a string: what the world is made of, in words, read by the agents that draw (e.g. "cut paper: every piece cut from coloured sheets, visible fibre, hand-cut edges" or "clean flat vector cards, no texture") |
| `swatches` | 6 to 24 colours, light to dark, that every piece of art is drawn from |
| `backdrop`, `ink` | colours |
| `fog` | `color`; `near` and `far` at least 0, `far` greater than `near` |
| `grain` | surface texture: `amount` 0 to 1 (0 = none); `fine` and `coarse` greater than 0 |
| `shadow` | the shadow a piece casts on the card beneath it: `color`; `alpha` 0 to 1; `blur`, `reach`, `lift` at least 0; `direction` two numbers, not both 0 |
| `sun` | the light that casts one card's shadow onto the cards behind: `direction` three numbers, not all 0; `tint`; `radius` 0 to 8 |
| `rim` | the edge rim: `color`; `width` at least 0; `alpha` 0 to 1 |
| `edge.wobble` | how irregular outlines are, at least 0 (0 = exact) |
| `shade` | `dark`, `light`: what a colour turns towards in shade and in light |
| `exposure.rate` | drawings per second, 6 to 30 |
| `jitter.position`, `jitter.rotation` | drift between drawings, at least 0 (0 = none) |
| `face` | `ink`, `white`, `mouth`, `teeth`, `tongue`, `blush` |

Every colour is `#rrggbb`. The schema states only the keys and their types; the ranges, list
lengths and the fog relation are checked by `storyProblems(style)`, which takes the whole style.
The story engine applies the same rules when it builds its look.

`NO_STORY_GROUP` is the message for a style with no `story` key at all: *The style has no "story"
group. Story scenes need a style whose channel type allows the story stack.* `storyProblems`
returns it as the only problem, and the story engine throws it when a scene draws with such a
style. `validateStyle` reports the same case as the schema does, `story is missing`.

### What `validateStyle` refuses

`validateStyle(style)` returns `{ok, problems}`, each problem a dotted token path and what is wrong
with it. It refuses:

- anything the schema refuses: a missing key, a value of the wrong type, a colour not written
  `#RRGGBB`, a value outside a closed list (channel type, font families), a font weight
  the family does not have, an easing that is not four numbers, a duration, line weight, type size
  or canvas size that is not positive, a fade, stagger or step time below 0, an opacity outside
  0–1, and a `version` that is not `4.x.y`;
- a `channel` group that fails `channelProblems` (see above);
- a `story` group with a value out of range (see above).

When the schema and one of the later checks fault the same token, the schema's message is kept.
`loadStyle(text)` parses the text and returns the style with these problems; it throws only when
the text is not a JSON object.

### Taste Lab

A temporary local page for deciding style values by watching them instead of reading numbers:

```sh
LAB_PORT=5190 LAB_STYLE=/path/to/style.json npm run lab     # http://127.0.0.1:5190/
```

Both variables are required. A card is one decision. It plays its contexts with the current value
or a candidate (which is which can be hidden) and locks the one playing: the whole style is
validated, the file as it was is kept beside it (`<name>.<time>.bak.json`), and the answer is
appended with its previous value and note to `taste-lab/decisions.jsonl` beside the style
(`LAB_DECISIONS` names another file). Cards are defined in `lab/cards.ts`.

## Commands

```sh
npm install
npm run studio                 # live preview in the browser
npm run render                 # renders StyleDemo to out/StyleDemo.mp4
npm run render -- <CompId>     # renders another composition
npm run typecheck
```

## Video projects

A video lives in its own folder next to the stack and imports the stack's primitives:

```
my-video/
├── SCRIPT.md            # narration under "## Read-aloud version", one paragraph per beat
├── public/voiceover.wav # recording (served to the composition)
├── voice/timings.json   # generated: beats + word timings aligned to the script (+ frame grid)
├── src/index.tsx        # exports ProjectCompositions (<Composition> elements)
└── tsconfig.json        # extends ../stack/tsconfig.json, maps @stack/* to ../stack/src/*
```

```sh
# word timings: runs Whisper, then aligns its words to the script text
node scripts/voice-timings.mjs ../my-video/public/voiceover.wav ../my-video/SCRIPT.md ../my-video/voice/timings.json

# preview and render with the project loaded (output: ../my-video/out/<id>.mp4)
VIDEO_PROJECT=../my-video npx remotion studio src/index.ts
VIDEO_PROJECT=../my-video npm run render -- <CompositionId>
npx tsc --noEmit -p ../my-video
```

In the project, `voiceTimeline(timings, fps)` (from `@stack/lib/voice`) gives one scene per beat on the timings' frame grid (below), and `cue(beat, "phrase")` gives the scene-local frame where a phrase is spoken. It also returns `at(beat, "phrase")` (absolute seconds), `sceneDefs(components)`, `totalFrames` and the `grid` itself. Animations start on the words that motivate them, and a re-recorded take only needs the timings regenerated.

Whisper (`openai-whisper`) must be on PATH. `--model` picks the model (default `base`); its raw output is cached next to the timings file, and `--force` re-transcribes.

### Frame grid

Everything a scene is timed by is a whole frame: where each beat starts, how long it is, and
where each of its words starts and ends, counted from the beat's first frame. Timings can carry
that grid:

| Field | Meaning |
|---|---|
| `grid.fps` | the frame rate the frames below were computed for |
| `grid.total` | the length of the video in frames: the end of the last beat |
| `beats[i].from`, `beats[i].frames` | the beat's first frame and its length |
| `words[j].frame`, `words[j].endFrame` | the word's start and end in frames from the first frame of its beat |

`scripts/voice-timings.mjs` writes seconds only. Studio writes the grid into the timings right
after it aligns a recording, so every reader counts the same frames. When Studio replaces a
recording, it can keep the frames of a beat whose audio only moved.

`gridOf(timings, fps)` (and so `voiceTimeline`) uses the stored grid when `grid.fps` equals the
composition's frame rate and `gridProblem(timings)` finds nothing wrong. A usable grid tiles the
video: the first beat starts at frame 0, every beat is at least one frame long and starts where
the one before it ends, `total` is the end of the last beat, and the words of a beat lie inside it
in order. A grid that fails any rule is ignored as a whole (logged once per timings object). Without
a usable grid the frames are derived from the seconds: cuts at the midpoint of the silence between
beats (so a fade-through-black falls while nobody speaks), the video ending 0.6 s after the audio,
and beat lengths taken as whole frames from cumulative cut times so scenes never drift against the
audio.

Because a word's frame is counted from its own beat, `cue()` depends on the beat's frames only,
never on where the beat sits in the video. Studio uses this to key its rendered clips: a clip's key
carries a hash of its beat's length, text and word frames instead of the whole timings file, so a
scene keeps its clip when another beat is reworded, when only seconds change, or when its beat
moves without changing. A scene that reads its absolute start (`start`, `at()`) also has the
beat's first frame in its key.

## Layout

| Path | Contents |
|---|---|
| `src/style/index.ts` | Style tokens (`S`, `C`, `F`, `FONT`, `EASE`, `W`), plus unit and timing helpers (`useUnits`, `prog`), OKLab `ramp` and `shade` |
| `src/style/Frame.tsx` | Solid canvas and fade-through-black scene sequencing (`Scenes`, `totalFrames`) |
| `src/primitives/Text.tsx` | Role-based text with a per-word fade and coloured emphasis words |
| `src/primitives/Annotation.tsx` | Handwritten notes that write on; `annotationColor` picks the tint the scene's data does not use |
| `src/primitives/Tex.tsx` | MathJax SVG maths with per-term entrance; dims earlier derivation steps via `color` |
| `src/primitives/emphasis.tsx` | `Scribble` circle, `useGlowFlash`, `useFocusDim` |
| `src/primitives/chart.tsx` | `Axes`, `Line` (colour, weight and dash encoding), `Band`, `EndLabel` |
| `src/primitives/diagram.tsx` | `Node`, `Connector` (flowing dashes, open chevron) |
| `src/primitives/Surface3D.tsx` | Matte, outlined, orthographic 3D surface where the object rotates and the camera stays fixed |
| `src/lib/voice.ts` | Voice-driven timeline: the frame grid (`gridOf`, `gridProblem`), scenes per beat and word cues from voiceover timings |
| `src/lib/log.ts` | Structured JSON logger for the browser bundle and Node scripts |
| `scripts/voice-timings.mjs` | Whisper transcription aligned to the script, producing beat and word timings |
| `style/` | The style format: base style, generated schema and minimum, `channel` and `story` checks, loader (see Style file) |
| `scripts/style-types.mjs`, `scripts/style-schema.mjs` | Generate `src/channel-style.d.ts`, `style/style.schema.json` and `style/minimum.json` from the base style |
| `scripts/golden.mjs`, `golden/` | Golden frames of a style, and the manifest of the base style |
| `scripts/style-preview.mjs` | Six sample stills of a style |
| `scripts/render.mjs` | Renders one composition to MP4 (`npm run render`) |
| `scripts/census.mjs` | Counts, per scene of a project, the colours, sizes, stroke widths, raw interpolations and absolute coordinates written by hand instead of taken from the style |
| `lab/` | Taste Lab: server, page and cards |
| `src/demo/StyleDemo.tsx` | 37.5 s demo: a referral-loop explanation shown as a diagram, an equation, a chart and a 3D surface |
| `src/primitives/look.tsx` | Graphic-register colour looks: `silhouette` (light figures on the canvas) and `lit` (dark figures on a light backdrop panel) |
| `src/primitives/Figure.tsx`, `figure/` | Parametric silhouette character: pose library, pose cues, walks with planted feet, builds, hair, coats, bags, held props, idle breathing |
| `src/primitives/Crowd.tsx` | Seeded crowds that mill, gather, disperse, turn to face and pose together |
| `src/primitives/Camera.tsx`, `Set.tsx` | Keyframed world camera with the style's camera easing and parallax layers; layered stage with a floor |
| `src/primitives/props.tsx`, `props/` | Line-art props: storefronts, street furniture, office and lab, coins and money, objects |
| `src/primitives/Globe.tsx`, `src/lib/geo.ts`, `src/lib/land.ts` | Orthographic globe with land, graticule, city points and great-circle arcs |
| `src/primitives/Morph.tsx`, `Flow.tsx`, `src/lib/path.ts` | Path-to-path morphs, particle streams along paths, DOM-free SVG path geometry |
| `src/demo/GraphicShowcase.tsx` | 39 s graphic-register story in both looks (`GraphicShowcase`, `GraphicShowcaseLit`) |
| `src/demo/FigureLab.tsx`, `PropsDemo.tsx`, `GlobeDemo.tsx` | Review sheets for the figure rig, props and globe |
| `scripts/stills.mjs` | Renders several stills of one composition in one bundle |
| `scripts/bake-land.mjs` | Regenerates `src/lib/land.ts` from a world-atlas TopoJSON file |

## Graphic register

Besides the textbook primitives, the stack has story-telling primitives: silhouette figures and crowds acting on frame cues, props and layered sets under an eased world camera, a globe with arcs, shape morphs and particle flows. They are SVG, deterministic, and coloured by one of two looks set in the style file's `registers.graphic` section. The full API with worked examples is in [`docs/graphic-primitives.md`](docs/graphic-primitives.md).

```sh
npm run render -- GraphicShowcase        # the showcase story, light figures on the canvas
npm run render -- GraphicShowcaseLit     # the same story, dark figures on a light panel
node scripts/stills.mjs GraphicShowcase 100,700,1460   # stills to out/stills/
node scripts/bake-land.mjs land-110m.json src/lib/land.ts 0.3 9000   # rebuild the globe's land
```

`bake-land.mjs` takes a world-atlas land TopoJSON (`land-110m.json` from the `world-atlas` package), a simplification tolerance in degrees and a minimum polygon area in km².

## 3D layer

Real 3D scenes (lighting, shadows, materials, perspective cameras, post-processing) are written with React Three Fiber inside Remotion's `<ThreeCanvas>` from `@remotion/three`. They render through headless Chrome's WebGL, so they need a GPU backend. The render scripts pick `vulkan` on Linux, which reaches the GPU with Mesa drivers, and `angle` on macOS and Windows (Metal or Direct3D). Set `REMOTION_GL` to override it, e.g. `swiftshader` on a machine without a GPU (slow).

```sh
node scripts/stills.mjs GlProbe 10        # logs the WebGL renderer in use; check it names your GPU
npm run render -- FightDemo               # 10 s cinematic built only from code
STILLS_ALL_LOGS=1 node scripts/stills.mjs FightDemo 120   # forward all browser console output
```

Rules for 3D scenes:

- **Everything is a function of time.** Remotion renders frames in any order across parallel tabs. Derive every position, rotation and particle from the frame (and seeded randomness from `src/three/lib/rng.ts`), never from accumulated state or `Math.random()`.
- **Mutate three.js objects in `useLayoutEffect`.** `<ThreeCanvas>` draws the frame in a passive effect that runs after every layout effect in the commit, so layout-effect updates always land in the frame being captured.
- **Wrap an `<EffectComposer>` with `<PostReady composer={ref} />`.** The composer builds itself over several commits after the first draw. Without the helper, the first frame each tab renders comes out black.

| Path | Contents |
|---|---|
| `src/three/lib/timeline.ts` | Vector maths, time-keyed Hermite paths with corner keys (hits, rebounds), scalar keys, pulses and windows |
| `src/three/lib/rng.ts` | Seeded random numbers and directions |
| `src/three/lib/facade.ts` | Procedural building material: windows computed in the shader from rest position, so debris chunks keep their facade; broken faces show concrete; optional shock-wave flash |
| `src/three/lib/debris.ts` | Closed-form rigid debris: grid fracture, rigid groups (toppling sections), ballistic flight with spin, landing on roofs or ground |
| `src/three/lib/Billboards.tsx` | Instanced camera-facing particles: depth-sorted smoke with procedural noise, additive glow sparks stretched along velocity |
| `src/three/lib/PostReady.tsx` | First-frame fix for post-processing under `<ThreeCanvas>` |
| `src/three/lib/lines.ts` | Screen-space fat lines for outline edges and globe linework (WebGL ignores `lineWidth`) |
| `src/three/GlProbe.tsx` | `GlProbe`: logs the WebGL renderer in use |
| `src/demo/fight/` | `FightDemo`: procedural city, two capsule-rigged fliers with capes and trails, a punch through a tower, a beam that slices and topples a second tower, shock rings, six shots with speed ramps, camera shake, bloom, chromatic aberration, tone mapping, letterbox |
| `src/three/Stage3D.tsx`, `Camera3D.ts`, `look3d.ts` | Stage, camera keys and projection, palette and light rig for 3D graphic scenes |
| `src/three/Figure3D.tsx`, `Crowd3D.tsx`, `figure3d/` | Figures (rig, poses, gait, instanced batch) and crowds |
| `src/three/sets.tsx`, `props3d.tsx`, `Globe3D.tsx`, `fx.ts` | Sets, props, globe, and the effects re-exported under one path |
| `src/demo/showcase/` | `ThreeShowcase` and `ThreeCastSheet` |
| `scripts/chromium.mjs` | WebGL backend selection shared by the render scripts |

`FightDemo` shows what the layer can do and deliberately ignores the channel style file. Scenes for a real video should take their colours and motion from `S`, as the 2D primitives do.

The **3D graphic primitives** are that layer in the channel style: `Stage3D` (light rig, fog, ground, eased camera keys), `Figure3D` (faceless posable mannequins that walk with planted feet), `Crowd3D` (instanced crowds up to ~60), `City3D` / `Building3D` / `Box3D` sets, street and office props, and `Globe3D` with drawing arcs. They use the same pose names, cue shapes and camera curve as the 2D primitives. Import them from `@stack/three/...`; [docs/three-primitives.md](docs/three-primitives.md) is the reference.

```sh
node scripts/stills.mjs ThreeShowcase 0,120,240,359   # 6 s street tour: walk, handshake, crowd, push-in and pull-back
node scripts/stills.mjs ThreeCastSheet 0,30,60,90,120,150,180,210,240   # every pose, prop, set, a 60-person crowd, the globe
```

## Writing a video

Each scene is a component. List them as `SceneDef[]` (`{seconds, component}`), render them with `<Scenes scenes={...} />`, and register a `Composition` in `src/Root.tsx` with `durationInFrames={totalFrames(scenes, fps)}`. Inside a scene, schedule entrances with `useUnits().f(seconds)` and use the primitives. Avoid literal colours and sizes so the style file stays the single source of truth.
