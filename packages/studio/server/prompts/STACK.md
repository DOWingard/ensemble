# Stack reference

Everything a scene needs: imports, style tokens, every primitive with its real props, the look and
the rules of this project's style (common, mathematical register, graphic register), timing, layout
and worked scenes. Prop names and defaults below are taken from the stack source; if in doubt, Read
the source under the stack directory named in CLAUDE.md (read-only). Every statement about what the
video looks like (colours and what they stand for, faces, rules, token values) is taken from this
project's style file `style.json`; the stack draws whatever that file says.
<!-- stack:story -->

This is the reference of the **math** stack. This project's channel also has the story stack:
a scene whose header ends in ` stack=story` is written against STORY.md instead, and nothing below
except the look and the rules of the style (§11) applies to it.
<!-- /stack:story -->

## 1. Canvas, frame rate, what the runtime adds

- Canvas **1920×1080 px at 60 fps**. All coordinates are composition px, origin top-left.
- **Safe margin 96 px left/right, 54 px top/bottom** (`M = {x: 96, y: 54}`): content box
  x ∈ [96, 1824], y ∈ [54, 1026]. Nothing that must be read goes outside it.
- Grid: 12 columns in the content box, 24 px gutter → column width 122 px; column k starts at
  x = 96 + 146·k (k = 0…11; k = 6 → 972). Baseline 8 px.
- The runtime wraps each scene in a solid canvas `Frame` (background `C.canvas`, text colour
  `C.text`) unless the header says `frameless=true`, adds the voiceover, and adds the scene
  transitions. In a quantitative project every scene has a **{{S.transitions.scene.fadeIn}} s fade
  from black at the start and a {{S.transitions.scene.fadeOut}} s fade to black at the end**. In an auto project (one with `treatment.json`) scenes fade
  through black only **between acts**; inside an act they cut into each other, so a scene that does
  not start an act is visible from frame 0 and must open on the picture the previous scene ended on
  (its design's `handover.firstFrame`). Never draw your own background, scene fades, audio or
  transitions.
- `useCurrentFrame()` inside a scene is **scene-local**: frame 0 = the cut into this scene.
  `useScene().frames` = scene length in frames (cut to cut).
- Renders are deterministic: a scene is a pure function of the frame. No state, effects, timers,
  `Date`, `Math.random` (use `random('seed')` from `remotion` if you need noise), no fetches.

## 2. Imports

```tsx
import React from 'react';
import {useCurrentFrame, interpolate, random} from 'remotion';      // only what you use
import {C, F, S, W, FONT, EASE, prog, ramp, shade, useUnits} from '@stack/style';
import {Text} from '@stack/primitives/Text';
import {Tex} from '@stack/primitives/Tex';
import {Annotation, annotationColor} from '@stack/primitives/Annotation';
import {Axes, Line, Band, EndLabel, sx, sy, type Plot} from '@stack/primitives/chart';
import {Node, Connector} from '@stack/primitives/diagram';
import {Scribble, useGlowFlash, useFocusDim} from '@stack/primitives/emphasis';
import {Surface3D, project3D} from '@stack/primitives/Surface3D';
import {useScene} from '@studio/scene';
import {Svg, Title, Label, BigNumber, useFade, useRoll, M} from '../shared/ui';
import {COST, SERIES, FAMILY} from '../shared/palette';         // this video's quantities
```

Allowed: `react`, `remotion`, `@stack/style`, `@stack/style/Frame` (only `Frame`, for frameless
scenes), `@stack/primitives/*`, `@studio/scene`, `../shared/*`. Never import another scene, never
use `Audio`, `Video`, `Img`, `staticFile` or other packages.

## 3. Style tokens (`@stack/style`)

| Token | Value / use |
|---|---|
| `S` | the whole style JSON (paths below) |
| `C` | neutrals: `canvas {{S.color.neutrals.canvas}}`, `panel {{S.color.neutrals.panel}}`, `rule {{S.color.neutrals.rule}}` (gridlines/borders only), `text {{S.color.neutrals.text}}`, `textSecondary {{S.color.neutrals.textSecondary}}` (labels, axes, units, dimmed steps) |
| `F` | families `F.purple`, `F.orange`, `F.green`, each `{primary, deep, tint}`. The keys are fixed token names: which colour each holds and what it stands for is the style's choice (§6) |
| `W` | line weights px: `hair {{S.line.weights.hair}}`, `thin {{S.line.weights.thin}}`, `base {{S.line.weights.base}}`, `bold {{S.line.weights.bold}}`, `heavy {{S.line.weights.heavy}}` |
| `FONT` | font-family strings of the four type roles: `display`, `body`, `label`, `annotation` (the faces are the style's, §7) |
| `EASE` | `standard` (default; moves and draws), `enter` (entrances), `exit` (exits) |
| `useUnits()` | `{px, f, dur, fps}`: `px(v)` style length → px (×1 at 1080p), `f(seconds)` → frames, `dur('micro'|'short'|'medium'|'long')` → frames, `fps` |
| `prog(frame, start, len, ease = EASE.standard)` | 0→1 progress, clamped |
| `ramp(stops, t)` | OKLab sample of a multi-stop ramp, t ∈ [0, 1] |
| `shade(hex, k)` | multiply lightness (3D shading) |

Durations at {{S.canvas.formats.landscape.fps}} fps: `micro` {{S.motion.durations.micro}} s = {{F.motion.durations.micro}} f, `short` {{S.motion.durations.short}} s = {{F.motion.durations.short}} f, `medium` {{S.motion.durations.medium}} s = {{F.motion.durations.medium}} f,
`long` {{S.motion.durations.long}} s = {{F.motion.durations.long}} f. Stagger `S.motion.stagger` = {{S.motion.stagger}} s → `f(S.motion.stagger)` = {{F.motion.stagger}} f.

Useful `S` paths, with this style's values: `S.typography.scale.steps.{label {{S.typography.scale.steps.label}}, body {{S.typography.scale.steps.body}}, subhead {{S.typography.scale.steps.subhead}}, head {{S.typography.scale.steps.head}}, title {{S.typography.scale.steps.title}},
display {{S.typography.scale.steps.display}}, hero {{S.typography.scale.steps.hero}}}`, `S.typography.roles.{display,body,label,annotation}.{weight,lineHeight}`,
`S.math.size.{inline {{S.math.size.inline}}, standard {{S.math.size.standard}}, hero {{S.math.size.hero}}}`, `S.line.dashes.{dashed {{S.line.dashes.dashed}}, dotted {{S.line.dashes.dotted}},
dashDot {{S.line.dashes.dashDot}}, fine {{S.line.dashes.fine}}}` (style px: map through `px`), `S.line.shape.cornerRadius` {{S.line.shape.cornerRadius}},
`S.line.fill.bandOpacity` {{S.line.fill.bandOpacity}}, `S.dataviz.marks.bars.{cornerRadius {{S.dataviz.marks.bars.cornerRadius}}, gap {{S.dataviz.marks.bars.gap}}}`,
`S.color.categorical` (the line styles of the six series), `S.color.sequential` (stops, low→high),
`S.color.diverging.{negativeExtreme, negative, neutral, positive, positiveExtreme}`,
`S.color.semantic.{positive, negative, warning}` (`{color, glyph}`), `S.surface.canvas`,
`S.canvas.framing.{panelColor, panelRadius}`, `S.emphasis.focusDim.opacity` {{S.emphasis.focusDim.opacity}}.

Lengths: all px values are already 1080p values; wrap style-file lengths in `px()` (it is ×1 on this
canvas but keeps scenes format-independent). Dash arrays: `S.line.dashes.dotted.map(px).join(' ')`.

## 4. Shared helpers of this project (`../shared/ui`, written by the studio)

| Export | What it is |
|---|---|
| `M`, `CANVAS`, `CONTENT_TOP` | safe margin `{x: 96, y: 54}`, `{w: 1920, h: 1080}`, `230` = first free y below a `Title` |
| `UNIT_GAP`, `fmt(v, digits = 0)`, `tex(hex, s)` | thin space U+2009; `14551 → "14,551"`; `"\color{hex}{s}"` for Tex terms |
| `<Svg>` | full-canvas `<svg>` layer (absolute, 1920×1080). All SVG primitives go inside one |
| `<Title start>` | scene title: display role at the title step, at (96, 74). One line, ≤ 40 characters |
| `useLabel(color = C.textSecondary)` | label typography as a style object (label role at the label step, tabular, nowrap) |
| `useFade(start)` | 0→1 entrance opacity (short, enter easing) |
| `useRoll(a, b, start)` | value rolling a→b over medium from `start` (`Infinity` holds `a`) |
| `<BigNumber color unit? style?>` | hero number: display role at the display step, tabular; `unit` in the label face at the body step, secondary colour |
| `<Unit>` | unit inside running text: thin space + secondary colour |
| `<Label x y start color? anchor? style?>` | fading label; (x, y) = left/centre/right edge (`anchor`) and vertical middle |
| `<Panel x y w h start>` | panel in `S.canvas.framing.panelColor` with radius `S.canvas.framing.panelRadius`, no border, fades in |

`../shared/palette` (generated from the plan, one colour per quantity for the whole video):
one hex constant per quantity (e.g. `COST`), `SERIES.<NAME>` = its categorical line style for
`<Line series>`, and `FAMILY.<NAME>` = its colour family for `annotationColor([...])`. Read the
file for the names and meanings. **During the build, never edit `shared/`** (other scenes are being
written in parallel); put scene-specific helpers in your scene file, unexported.

## 5. Primitives (exact props)

### Text — `@stack/primitives/Text`
`<Text role? step? color? start? emphasis? style?>{string}</Text>`
- `children`: a plain **string** (no JSX). Split on single spaces; each word fades in (opacity
  only) over `short`, one stagger ({{F.motion.stagger}} f) apart → fully in at
  `start + {{F.motion.stagger}}·(words − 1) + {{F.motion.durations.short}}`.
- `role`: `'display' | 'body' | 'label'` (default `'body'`). `step`: `'label' | 'body' | 'subhead'
  | 'head' | 'title' | 'display' | 'hero'` (default `'body'`) sets the size; role sets face/weight.
- `color` (default inherits `C.text`), `start` (default 0).
- `emphasis`: `{word: colour}`; exact, case-sensitive word match after stripping one trailing
  `. , ; : ! ?`. Emphasis = the colour of the visual the word refers to (colour only, no bold).
- It is a `<div>`: position it with `style` (`position: 'absolute', left, top`). **Give multi-word
  text a `width`** so it wraps inside the safe margin (otherwise it wraps at the canvas edge).
- Rough widths for layout: about half the font size per character (it depends on the style's
  faces): the label step ({{S.typography.scale.steps.label}} px) ≈ half of that per character, and
  so on up the scale. Verify with stills.

### Tex — `@stack/primitives/Tex`
`<Tex terms start? size? color? style? />`
- `terms: string[]` of TeX. Each term is wrapped in `\class{…}{term}` and fades in separately
  (two staggers apart, `short` each) → fully in at
  `start + 2·{{F.motion.stagger}}·(terms − 1) + {{F.motion.durations.short}}`. Every term must be a
  complete TeX group: balanced braces; never split `\frac{}{}`, `\left…\right`, `\underbrace{}_{}`
  or a sub/superscript across terms.
- `size` px (default `S.math.size.standard` {{S.math.size.standard}}; `S.math.size.inline` {{S.math.size.inline}}; `S.math.size.hero` {{S.math.size.hero}}).
- `color`: colour of uncoloured parts (default `S.math.defaultColor`). Coloured parts (`\color{hex}{…}`) keep
  their colour. Use it to dim an earlier derivation step to `C.textSecondary`.
- Typeset in display mode in the style's maths font (`S.math.font`); `\text{…}` uses the body face. Escape for JS:
  `'\\frac{a}{b}'`, `'\\$6'`, `'\\%'`, or `String.raw\`\frac{a}{b}\``.
- The outer div has `lineHeight: 0`; `top` is the top of the formula. Centre with
  `style={{position: 'absolute', left: 0, right: 0, top: 300, display: 'flex', justifyContent: 'center'}}`.
- Colour coding: a term takes the colour of the quantity it denotes: `tex(COST, 'c')`.
- Labelled terms: `\underbrace{\color{HEX}{u}}_{\color{SECONDARY}{\text{appetite}}}` with
  `tex(C.textSecondary, …)` for the label (typeset in the body face, secondary colour).
- A derivation as a stack: each new step is a separate `<Tex>` set beneath the previous one (about
  2.3 × the formula size apart; more with fractions/underbraces); when the next step starts, the
  previous one dims: `color={frame >= nextAt ? C.textSecondary : C.text}`. How this style wants
  maths transformed is under "Charts, maths, diagrams and emphasis" in §11.
- MathJax loads from a CDN at render time; the frame waits for it.

### Annotation (margin notes) — `@stack/primitives/Annotation`
`<Annotation text color start after size? style? />` and `annotationColor(families)`.
- A margin note in the annotation role (`FONT.annotation`), written on character by character at
  18 characters/s.
- `text`: one line (no wrapping). `color`: always `annotationColor([...families the scene's data
  uses])` → the tint of the first family (in the key order `purple`, `orange`, `green`) the scene
  does not use, else the secondary text colour. Example: data in the `orange` and `purple` families
  → the `green` family's tint.
- `start` and **`after` are required**: `after` = frame at which the visualization it comments on
  is complete; it starts at `max(start, after)`.
- `size` default: the head step. Position with `style` (absolute).
- The primitive is made for notes on a visual that is already complete (a margin note, a change
  mark like "÷ 4"); labels, axis titles, equation term labels and node names are typeset with the
  label and body roles. What this style allows the annotation role to do is in §7 and §11.

### Charts — `@stack/primitives/chart` (SVG: inside `<Svg>`)
- `type Plot = {x0, x1, y0, y1, xMax, yMax}`: pixel box (x0 left, x1 right, **y0 bottom**, y1 top)
  for the data domain [0, xMax] × [0, yMax]; the origin is (x0, y0). No negative domain. Values above
  yMax are not clipped. `sx(p, v)`, `sy(p, v)` map data → px.
- `<Axes p xTicks yTicks xTitle yTitle fmtY? start />`: axis lines draw over `medium` from `start`;
  ticks and titles fade in at `start + short`. x tick labels print the raw number (no formatter),
  at y0 + 44; y tick labels use `fmtY` (default `String`), right-aligned at x0 − 20; x title centred
  at y0 + 96; y title rotated, centred at x0 − 130. A title names the quantity and its unit
  ("Time (years)", "Token price ($ per million)"). A few ticks per axis (2–4) leave room for their labels.
  Keep x0 ≥ 300 (y title and tick labels need ≈ 200 px; y tick labels ≤ 6 characters), y0 ≤ 900,
  y1 ≥ CONTENT_TOP + 40 under a title.
- `<Line p fn series start samples? />`: `fn(x)` drawn left→right over `long` ({{F.motion.durations.long}} f) on
  [0, xMax]. `series` = a `S.color.categorical` entry (use `SERIES.<NAME>`): colour + weight + dash,
  the redundant encoding. Ends at `start + dur('long')`.
- `<Band p lo hi color start />`: uncertainty band between `lo(x)` and `hi(x)` at `S.line.fill.bandOpacity`,
  revealed like a Line. Render it before its Line.
- `<EndLabel x y text color start />`: direct label at a series end (the stack has no legend primitive): left-aligned text,
  vertically centred on y, label typography in `color`, fades in. Typical:
  `x = p.x1 + 16`, `y = sy(p, fn(p.xMax))`, `start = lineStart + dur('long')`. Leave room to the
  right (x + text width ≤ 1824). Separate end labels by ≥ 36 px vertically.
- Bars: no primitive. Draw `<rect rx={px(S.dataviz.marks.bars.cornerRadius)}>` growing from the baseline with
  `prog(frame, start + i * f(S.motion.stagger) * 2, dur('medium'))`, gap `S.dataviz.marks.bars.gap` of the slot width.
- Read-off gridline only where a value must be read: `stroke={C.rule}`, `strokeWidth={px(W.hair)}`,
  dotted dashes. A point on a value that must stand out: `<circle r={px(8)}>`.

### Diagrams — `@stack/primitives/diagram` (SVG)
- `<Node x y r? w? h? start active? activeFrom? />`: circle of radius `r` centred at (x, y), or a
  w × h rounded rectangle (radius `S.line.shape.cornerRadius`) centred at (x, y). The outline, in
  the style's node colour (`S.diagrams.nodes.strokeColor`, base weight), draws over `medium`; with
  `active`, a fill in `F.purple.deep` fades in at `max(start + medium, activeFrom)`.
  **Always pass `activeFrom` (a frame) together with `active`.** Nodes have no text: put names
  beside/inside with `<Label>` (label role).
- `<Connector d end angle start flowing? />`: SVG path `d` drawn over `medium`, open-chevron head
  at `end` (= the path's last point) pointing along `angle` (radians of travel at the tip: 0 right,
  π/2 down, π left, −π/2 up; for a curve use `Math.atan2(end.y − ctrl.y, end.x − ctrl.x)`).
  `flowing` (default true): after drawing, dashes travel along it (one period per second); pass
  `flowing={false}` when nothing flows. Stop paths ≈ 14 px short of node outlines. Curves are
  `Q`/`C` paths. The arrowhead marks a direction of travel.

### Emphasis — `@stack/primitives/emphasis`
- `<Scribble cx cy rx ry color start seed? />` (SVG): hand-drawn ellipse of ≈ {{S.emphasis.devices.scribbleCircle.loops}} loops around a
  target, drawn over {{S.emphasis.devices.scribbleCircle.draw}} s ({{F.emphasis.devices.scribbleCircle.draw}} f). rx/ry ≈ target half-size + 25–35 px. `color` = annotation colour;
  give each scribble its own `seed` string. With a margin note beside it, it is a callout.
- `useGlowFlash(start, color)` → CSS `filter` string (or undefined): one glow, {{S.emphasis.devices.glowFlash.rise}} s up, {{S.emphasis.devices.glowFlash.decay}} s down.
  Apply as `style={{filter: glow}}` on a `<g>` or element. One per element; never more than 3
  flashes in a second.
- `useFocusDim(from, to = Infinity)` → opacity: 1, dimming to {{S.emphasis.focusDim.opacity}} over `short` at `from`, back to 1
  at `to`. Apply to the non-focal elements while one element is emphasised.

### 3D — `@stack/primitives/Surface3D` (SVG)
- `<Surface3D fn nu nv color scale yaw pitch cx cy outline outlineWidth reveal />`: matte,
  outlined, orthographic surface z = fn(u, v), u, v ∈ [0, 1]; `nu × nv` quads; `color(z)` → hex (e.g.
  `ramp(S.color.sequential, t)`); `scale: [sx, sy, sz]` model → world px; `yaw`, `pitch` radians;
  `(cx, cy)` screen centre; `outline = S.surface.canvas`, `outlineWidth = px(W.hair)`;
  `reveal` 0→1 builds the surface along u.
- `project3D([x, y, z], yaw, pitch, cx, cy)` → `{X, Y}` for axes, points and labels; world point of
  (u, v, z) = `[(u − 0.5)·sx, (v − 0.5)·sy, z·sz]`.
- Mathematical register: camera locked; animate the object's `yaw` slowly, never the view.

## 6. Colour

- **One colour per quantity for the whole video**: its curve, bar, number, equation term, label and
  the words that name it share the colour from `../shared/palette`. Never hard-code hex values.
- The colour families. Their keys (`purple`, `orange`, `green`) are fixed token names: never infer
  a colour or a meaning from a key. In this style they hold these colours and stand for this:
  {{COLOR_FAMILIES}}
- How many families may share the screen, and every other colour rule of this style, is under
  "Colour" in §11.
- Redundant encoding is built in: series differ by colour + dash/weight (`SERIES`), and the
  semantic colours carry their glyph{{SEMANTIC_GLYPHS}}.
- Text emphasis = colour of the related visual (`Text emphasis={{k: COST}}`).
- Annotation colour = `annotationColor([...])` (see Annotation).
- Ramps: sequential `ramp(S.color.sequential, t)`; diverging `S.color.diverging.*`.

## 7. Typography

| Role | Use |
|---|---|
| display | scene titles (title step), hero numbers (display step) |
| body | sentences, statements |
| label | labels, axis titles, ticks, node names, units, small print (tabular figures) |
| annotation | margin notes (`Annotation`) |

The face of each role in this style (use `FONT.<role>` or the `role` prop; never name a font):
{{TYPE_ROLES}}

- Sizes (the steps of `S.typography.scale`): {{S.typography.scale.steps.label}} / {{S.typography.scale.steps.body}} / {{S.typography.scale.steps.subhead}} / {{S.typography.scale.steps.head}} / {{S.typography.scale.steps.title}} / {{S.typography.scale.steps.display}} / {{S.typography.scale.steps.hero}} px; **nothing smaller than
  {{S.typography.scale.minimum}} px** (`S.typography.scale.minimum`).
- Numbers: `fmt()` writes `1,234.5`; a unit follows after a thin space in `C.textSecondary`
  (`<Unit>`, `BigNumber unit`), e.g. `$`, `%`, `M tokens`, `users`, `weeks`, `×`. Hero numbers:
  `BigNumber` (display role, tabular figures).
- What this style says about words and numbers on screen:
  {{TEXT_RULES}}

## 8. Motion

The motion of this style:
{{LOOK_MOTION}}

How the stack moves things:
- Easing `EASE.standard` for moves/draws, `EASE.enter` for entrances, `EASE.exit` for exits. The
  stack has no spring easing.
- Mathematical register: the camera is locked (a design has no camera keys).
- Graphic register: camera moves on cues through the `<Camera>` primitive, which eases with the
  style's camera curve (`S.registers.graphic.camera.easing`, its default; not `EASE.standard`); no
  move shorter than {{S.registers.graphic.camera.minMoveDuration}} s, zoom {{S.registers.graphic.camera.minZoom}}–{{S.registers.graphic.camera.maxZoom}}. Figures and crowds have an idle motion built in
  (breathing, weight shifts; `idle={false}` turns it off). Diagrams, text, charts and props stay
  still unless the story moves them.
- Entrances the primitives perform: text per-word opacity fade (no movement); notes write on; maths per term; lines draw
  along their path over `medium`; shapes draw their outline over `medium`, then fill over `short`;
  chart lines left→right over `long`; bars grow from the baseline, staggered; points fade in,
  staggered; counters roll to the target over `medium` (`useRoll`) in tabular figures.
- Changes of value: roll the number and move the mark with `prog` over `medium`.
- Exits inside a scene are rare (prefer one idea per scene); what leaves uses `EASE.exit` over
  `short`.
- Holds: once something is fully visible it stays ≥ {{S.motion.holds.minAfterReveal}} s + {{S.motion.holds.perWord}} s per word before anything replaces
  it (`S.motion.holds`). Everything stays on screen until the scene's fade-out unless it is replaced.

## 9. Timing with the voice (`useScene` from `@studio/scene`)

```ts
const {cue, frames, words} = useScene();
cue('four times cheaper')                 // scene-local frame where the phrase starts
cue('four times cheaper', {end: true})    // … where its last word ends
cue('tokens', {nth: 1})                   // second occurrence (0-based)
cue('healthy', {offset: -0.2})            // 0.2 s earlier (the offset is rounded to whole frames)
```
- Phrases are consecutive words **of this scene's own beat** (`text`), matched case- and
  punctuation-insensitively; apostrophes drop (`"don't"` → `dont`); hyphenated words are two words
  (`twenty-five` = `twenty five`); numbers are matched as written in the narration (spelled words:
  `'two and a half'`, not `'2.5'`). Short phrases (2–4 words) are best; the first occurrence wins.
- An unknown phrase **throws at render time** (the scene shows an error card). Get the exact words
  and frames with `studio.mjs words <sceneId>`; `studio.mjs check` also flags literal cue phrases
  that are not in the beat.
- Schedule each entrance on the word that motivates it: the axes when the quantity is named, the
  line when "keeps falling" is said, the number when it is spoken. Stagger related items by
  6–24 f after the cue rather than piling them on one frame.
- Where a scene fades (every scene of a quantitative project; an act's first and last scene in
  an auto project), the first {{F.transitions.scene.fadeIn}} f are fading in from black and the last {{F.transitions.scene.fadeOut}} f fade to black:
  nothing important starts before about two thirds of the fade-in, and the last entrance is
  complete by `frames − {{F.transitions.scene.fadeOut}} − {{F.motion.holds.minAfterReveal}}` (the fade and a {{S.motion.holds.minAfterReveal}} s hold).
- `words`: `{text, word, frame, endFrame}[]` (scene-local); `frames`: scene length; `start`: scene
  start on the project timeline (s); `at(phrase)`: absolute project time (s). Also there: `text`,
  `fps`, `beat`, `id`.
- Destructure from `useScene()` only what the scene uses (`const {cue, frames} = useScene();`): a
  scene that takes `start` or `at`, or keeps the whole object, is rendered again every time a scene
  before it changes length.
- Frame arithmetic stays in frames: `cue(...) + dur('long')`, `cue(...) + f(0.3)`.

## 10. Layout that does not overlap

- {{S.canvas.focalLimit.primary}} primary element + at most {{S.canvas.focalLimit.supporting}} supporting elements per scene (`S.canvas.focalLimit`), with room around them.
- Layers: one `<Svg>` for marks (axes, lines, nodes, connectors, scribbles, shapes) and absolutely
  positioned HTML for text (`Text`, `Label`, `BigNumber`, `Tex`, `Annotation`). Later siblings paint
  on top.
- Title at (96, 74), ≈ 75 px tall; content from y = `CONTENT_TOP` (230). A scene whose focal
  element is an equation may skip the title and centre the derivation.
- Proven zones: two columns (left x 96–860 for numbers/text, right x 980–1824 for a diagram or
  chart); a chart box x0 300 → x1 1440 with end labels to its right; a derivation stack centred
  from y ≈ 200 with about 2.3 × the formula size between steps; a wide bar at x 260–1660.
- Labels sit beside their element (hair-weight leader line only when crowded), never on top of
  marks. Keep ≥ 24 px between any two texts and ≥ 16 px between text and a mark.
- Things that change size (rolling numbers, growing bars, write-on notes) need room for their
  final size: lay out for the end state.
- Check every key frame with stills: clipped text at the canvas/safe edges, collisions between
  labels, end labels on top of each other, notes over lines, text under {{S.typography.scale.minimum}} px, and Tex overlapping
  neighbours (its width is only known once rendered).

## 11. The look and the rules of this project's style

Everything in this section that says what the video looks like comes from the project's style file
(`style.json`, read through `S`). Where it disagrees with a habit, an example in this document or
CRAFT.md, the style wins.

Every scene has a **register**. A quantitative project is mathematical throughout. In an auto
project `treatment.json` and `design/sNN.json` name each scene's register: **mathematical** for
analytical spans (quantities, relations, derivations) and **graphic** for storytelling spans
(people, places, events, metaphors acted out). The common rules apply to both.

Every scene also has a **dimension**: `2d` (an SVG world in px, the graphic appendix) or `3d` (a
`<Stage3D>` WebGL world in metres, the 3D appendix). The project's visuals fix it for graphic
scenes (2D, 3D, or mixed = per scene); mathematical scenes are 3D only when the maths is.

### The look

{{LOOK}}

### Common rules (both registers)

The style's rules:
{{LOOK_RULES}}

What holds for any style, because of how the stack and the build work: one focal point per shot ·
reveal on the word that motivates it · one colour per quantity or entity for the whole video (the
palette) · plan for the end state (nothing collides when everything is on screen) · no overlapping
scenes or transitions of your own (the runtime adds them) · never more than 3 flashes in a second ·
no literal colours or sizes in scenes.

### Charts, maths, diagrams and emphasis

{{LOOK_DETAILS}}

### Mathematical register

{{REGISTER_MATHEMATICAL}}

How the build treats it: charts, numbers, derivations and diagrams carry the scene; the camera is
locked (3D objects rotate, the view does not move); figures appear only as supporting elements of
a chart or diagram. A 3D mathematical scene has one fixed camera key, and its axes, labels and
units sit in an SVG overlay.

### Graphic register

{{REGISTER_GRAPHIC}}

How the stack draws it:
- Figures, props and sets come from the stack's graphic primitives and the project's
  `shared/cast/`. The stack's figures have no faces: they read by outline and pose. Characters
  act: pose, gesture, walk, react on the spoken word.
- **Every element serves the scene's point**: a figure, prop or set piece is there because the story
  needs it. Fewer, larger, clearer things beat many small ones.
- Camera: `<Camera keys>` from `@stack/primitives/Camera` with the default ease (the style's camera
  curve): hold, move on the word, hold; no move under {{S.registers.graphic.camera.minMoveDuration}} s, zoom {{S.registers.graphic.camera.minZoom}}–{{S.registers.graphic.camera.maxZoom}}. A move may continue across
  a cut into the next scene when the treatment says `camera` handover: the next scene starts with
  `{frame: 0, ...cameraAt(previousKeys, previousSceneFrames)}`.
- Idle motion is built into figures and crowds; everything else is still unless the story moves it.
- Staging: establishing → closer shots as an act develops; keep screen direction consistent across
  cuts inside an act; figures must read against what is behind them (the figure look above says
  how this style gets that contrast).
- Words on screen are rare (a name, a sign that is part of the world).
- **3D staging** (dimension `3d`): figures, props and buildings take their fills from the style's
  colours through `matte()`, under the stage's light rig (`S.threeD.lighting`), with distance
  fading toward the canvas colour; `post="emphasis"` is for a transient emphasis moment only. The
  camera (`camera3d` keys) follows the same rules: hold, move on the word, hold; no move under {{S.registers.graphic.camera.minMoveDuration}} s.
  An acting figure fills ≥ 22 % of the frame height. Words go in an SVG overlay above the stage.
  What 3D looks like in this style:
  {{LOOK_3D}}

## 12. Worked scenes

Scenes A–C are mathematical; scene D is graphic. These follow the scene contract (header line 1, one named default export, timing via `useScene`).
They show how the primitives are used, not what a video should look like: positions and sizes are
examples, and the look is whatever the style gives the tokens. They use a palette with `COST`
(`F.orange.primary`), `USAGE` (`F.orange.tint`), `PRICE` (`F.purple.primary`) and `KEPT`
(`F.green.primary`).

### A. Two charts on cue — `scenes/s01.tsx`
Narration: "The price of AI tokens keeps falling. So why are so many AI apps watching their margins shrink?"
```tsx
// @scene beat=0 title="Cheaper tokens, thinner margins"
import React from 'react';
import {useUnits} from '@stack/style';
import {Axes, EndLabel, Line, sy, type Plot} from '@stack/primitives/chart';
import {useScene} from '@studio/scene';
import {Svg, Title} from '../shared/ui';
import {KEPT, PRICE, SERIES} from '../shared/palette';

export default function Hook() {
  const {cue} = useScene();
  const {dur} = useUnits();
  const left: Plot = {x0: 300, x1: 840, y0: 820, y1: 320, xMax: 1, yMax: 8};
  const right: Plot = {x0: 1200, x1: 1740, y0: 820, y1: 320, xMax: 1, yMax: 100};
  const price = (x: number) => 6 * 0.25 ** x;
  const margin = (x: number) => 100 * (1 - (6 * 2.5 ** x) / 20);
  const axesAt = cue('price of ai tokens');
  const fallAt = cue('keeps falling');
  const shrinkAt = cue('margins shrink');
  return (
    <>
      <Title start={axesAt}>Cheaper tokens, thinner margins</Title>
      <Svg>
        <Axes p={left} xTicks={[0, 1]} yTicks={[0, 2, 4, 6]} fmtY={(v) => `$${v}`} xTitle="Time (years)" yTitle="Token price ($ per million)" start={axesAt} />
        <Line p={left} fn={price} series={SERIES.PRICE} start={fallAt} />
        <EndLabel x={left.x1 + 16} y={sy(left, price(1))} text="$1.50" color={PRICE} start={fallAt + dur('long')} />
        <Axes p={right} xTicks={[0, 1]} yTicks={[0, 25, 50, 75]} fmtY={(v) => `${v}%`} xTitle="Time (years)" yTitle="Gross margin (%)" start={cue('so why')} />
        <Line p={right} fn={margin} series={SERIES.KEPT} start={shrinkAt} />
        <EndLabel x={right.x1 + 16} y={sy(right, margin(1))} text="25%" color={KEPT} start={shrinkAt + dur('long')} />
      </Svg>
    </>
  );
}
```

### B. Rolling numbers, margin notes and a loop diagram — `scenes/s03.tsx`
Narration: "A year later, tokens are four times cheaper. Good news, right? But the app added agents.
Agents work in loops, and every loop costs tokens. Usage per user is now ten times higher."
```tsx
// @scene beat=2 title="A year later"
import React from 'react';
import {C, useUnits} from '@stack/style';
import {Text} from '@stack/primitives/Text';
import {Annotation, annotationColor} from '@stack/primitives/Annotation';
import {Connector, Node} from '@stack/primitives/diagram';
import {useScene} from '@studio/scene';
import {BigNumber, Label, M, Svg, Title, useFade, useLabel, useRoll} from '../shared/ui';
import {FAMILY, PRICE, USAGE} from '../shared/palette';

const O = {x: 1330, y: 600}; // loop centre
const R = 210; // loop radius
const r = 52; // node radius
const at = (deg: number) => ({x: O.x + R * Math.cos((deg * Math.PI) / 180), y: O.y + R * Math.sin((deg * Math.PI) / 180)});
const NODES = [
  {p: at(-90), label: 'Plan', dx: 0, dy: -86, anchor: 'center' as const},
  {p: at(30), label: 'Call the model', dx: 74, dy: 0, anchor: 'left' as const},
  {p: at(150), label: 'Check the result', dx: -74, dy: 0, anchor: 'right' as const},
];
/** Curved connector from node a to node z, bulging away from the loop centre. */
const arc = (a: number, z: number) => {
  const A = NODES[a].p, Z = NODES[z].p;
  const ang = Math.atan2(Z.y - A.y, Z.x - A.x);
  const s = {x: A.x + (r + 14) * Math.cos(ang + 0.5), y: A.y + (r + 14) * Math.sin(ang + 0.5)};
  const e = {x: Z.x - (r + 18) * Math.cos(ang - 0.5), y: Z.y - (r + 18) * Math.sin(ang - 0.5)};
  const mid = {x: (A.x + Z.x) / 2, y: (A.y + Z.y) / 2};
  const out = Math.hypot(mid.x - O.x, mid.y - O.y);
  const ctrl = {x: O.x + ((mid.x - O.x) / out) * (out + 70), y: O.y + ((mid.y - O.y) / out) * (out + 70)};
  return {d: `M${s.x},${s.y} Q${ctrl.x},${ctrl.y} ${e.x},${e.y}`, end: [e.x, e.y] as [number, number], angle: Math.atan2(e.y - ctrl.y, e.x - ctrl.x)};
};

export default function Twist() {
  const {cue} = useScene();
  const {dur} = useUnits();
  const label = useLabel();
  const note = annotationColor([FAMILY.PRICE, FAMILY.USAGE]); // two families in use → the tint of the third
  const cheaper = cue('four times cheaper');
  const agentsAt = cue('added agents');
  const loopsAt = cue('work in loops');
  const price = useRoll(6, 1.5, cheaper);
  const tokens = useRoll(1, 10, cue('ten times higher'));
  const priceIn = useFade(cue('tokens are'));
  const usageIn = useFade(cue('usage per user'));
  return (
    <>
      <Title start={cue('a year later')}>A year later</Title>
      <div style={{position: 'absolute', left: M.x, top: 280, opacity: priceIn}}>
        <div style={label}>Token price</div>
        <BigNumber color={PRICE} unit="per million tokens">${price.toFixed(2)}</BigNumber>
      </div>
      {/* the note marks up the number once it has finished rolling */}
      <Annotation text="÷ 4" color={note} start={cheaper + dur('medium')} after={cheaper + dur('medium')} style={{position: 'absolute', left: M.x + 560, top: 300}} />
      <div style={{position: 'absolute', left: M.x, top: 600, opacity: usageIn}}>
        <div style={label}>Usage per user</div>
        <BigNumber color={USAGE} unit="M tokens per month">{Math.round(tokens)}</BigNumber>
      </div>
      {/* no "× 10" note: "ten times higher" ends the beat, so a note after the roll would land in the fade-out */}
      <Svg>
        {NODES.map((n, i) => (
          <Node key={i} x={n.p.x} y={n.p.y} r={r} start={agentsAt + i * 6} />
        ))}
        {[arc(0, 1), arc(1, 2), arc(2, 0)].map((a, i) => (
          <Connector key={i} d={a.d} end={a.end} angle={a.angle} start={loopsAt + i * 8} />
        ))}
      </Svg>
      {NODES.map((n, i) => (
        <Label key={i} x={n.p.x + n.dx} y={n.p.y + n.dy} anchor={n.anchor} color={C.text} start={agentsAt + i * 6}>
          {n.label}
        </Label>
      ))}
      <Text role="label" step="label" start={cue('every loop costs tokens')} style={{position: 'absolute', left: O.x - 300, width: 600, top: O.y + R + 90, textAlign: 'center'}}>
        Every pass through the loop costs tokens
      </Text>
    </>
  );
}
```

### C. Derivation stack, labelled terms and a callout — `scenes/s04.tsx`
Narration: "Cost is usage times the price per token. Usage went up ten times, the price fell four times,
so cost went up two and a half times, to fifteen dollars. …"
```tsx
// @scene beat=3 title="The math"
import React from 'react';
import {useCurrentFrame} from 'remotion';
import {C, useUnits} from '@stack/style';
import {Tex} from '@stack/primitives/Tex';
import {Annotation, annotationColor} from '@stack/primitives/Annotation';
import {Scribble} from '@stack/primitives/emphasis';
import {useScene} from '@studio/scene';
import {BigNumber, Label, Svg, tex, useFade} from '../shared/ui';
import {COST, FAMILY, PRICE, USAGE} from '../shared/palette';

/** A symbol in its quantity colour with a typeset label under it. */
const labelled = (hex: string, sym: string, note: string) => `\\underbrace{${tex(hex, sym)}}_{${tex(C.textSecondary, `\\text{${note}}`)}}`;

export default function Maths() {
  const frame = useCurrentFrame();
  const {cue} = useScene();
  const {dur} = useUnits();
  const c = tex(COST, 'c');
  const steps = [
    {at: cue('cost is usage'), terms: [c, '=', labelled(USAGE, 'u', 'tokens per user'), '\\cdot', labelled(PRICE, 'r', 'price per token')]},
    {at: cue('usage went up'), terms: [`${c}_1`, '=', `(10\\,${tex(USAGE, 'u')})`, '\\cdot', `(${tex(PRICE, 'r')}/4)`]},
    {at: cue('two and a half'), terms: [`${c}_1`, '=', '2.5', '\\times', tex(COST, '\\$6')]},
  ];
  const tops = [190, 380, 490];
  const resultAt = cue('fifteen dollars');
  const resultIn = useFade(resultAt);
  const callout = resultAt + dur('short'); // the number is complete: now mark it up
  const note = annotationColor([FAMILY.COST, FAMILY.PRICE]);
  return (
    <>
      {steps.map((s, i) => {
        const next = steps[i + 1]?.at;
        return (
          <Tex
            key={i}
            terms={s.terms}
            start={s.at}
            color={next !== undefined && frame >= next ? C.textSecondary : C.text}
            style={{position: 'absolute', left: 0, right: 0, top: tops[i], display: 'flex', justifyContent: 'center'}}
          />
        );
      })}
      {/* the unit sits under the number so the scribble can circle the number alone */}
      <BigNumber color={COST} style={{position: 'absolute', left: 760, top: 640, opacity: resultIn}}>
        $15
      </BigNumber>
      <Label x={832} y={800} anchor="center" start={resultAt}>
        cost per user per month
      </Label>
      <Svg>
        <Scribble cx={832} cy={688} rx={100} ry={62} color={note} start={callout} seed="cost15" />
      </Svg>
      <Annotation text="2.5× the cost" color={note} start={callout + dur('short')} after={callout} style={{position: 'absolute', left: 990, top: 640}} />
    </>
  );
}
```

### D. A graphic scene: a figure acts on cue, the camera pushes in — `scenes/s05.tsx`
Narration: "She opens a small shop on a quiet street. For months, nobody comes in."
Built from the graphic primitives (appendix below); in a project with a cast, the shop keeper would
be the cast component from `../shared/cast` instead of a bare `Figure`.
```tsx
// @scene beat=4 title="A quiet street"
import React from 'react';
import {F} from '@stack/style';
import {Camera, type CameraKey} from '@stack/primitives/Camera';
import {Stage} from '@stack/primitives/Set';
import {Figure} from '@stack/primitives/Figure';
import {Storefront} from '@stack/primitives/props';
import {useScene} from '@studio/scene';
import {Svg} from '../shared/ui';

export default function QuietStreet() {
  const {cue} = useScene();
  const opens = cue('opens a small shop');
  const nobody = cue('nobody comes in');
  // World = canvas px at zoom 1. Hold the wide shot, push in on the empty door on the word, hold.
  const keys: CameraKey[] = [
    {frame: 0, x: 960, y: 540, zoom: 1},
    {frame: nobody - 20, x: 960, y: 540, zoom: 1},
    {frame: nobody + 130, x: 1240, y: 690, zoom: 1.7},
  ];
  return (
    <Svg>
      <Camera keys={keys}>
        <Stage ground={860}>
          <Storefront x={1240} y={860} awning="plain" accent={F.orange.primary} start={opens} />
          <Figure
            x={820}
            y={880}
            seed="keeper"
            poses={[
              {at: 0, pose: 'stand'},
              {at: opens + 20, pose: 'gesture', toward: [1240, 620], ease: 'anticipate'},
              {at: nobody + 40, pose: 'slump'},
            ]}
          />
        </Stage>
      </Camera>
    </Svg>
  );
}
```
The shop door is the scene's focal point (its accent `F.orange.primary` is, in this example, the
palette colour of her business); the street is a single ground line; the keeper presents the shop on "opens", and the push-in on "nobody comes in"
isolates the empty door while she slumps, which is the point.