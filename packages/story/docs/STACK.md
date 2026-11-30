# The story stack

How to write a scene for the story stack. This document is the contract for scene files
(`scenes/<id>.tsx` whose header says `stack=story`). How to draw the world itself (art, rigs and
sets under `shared/story/`) is in STORY-ART.md.

The stack's source is at `{{STORY_DIR}}/src`. Read it when a behaviour is unclear; never edit it.
`scene.ts`, `art.ts` and `kit/face.ts` are everything a project file may import.
`engine/stage.ts` is the stage a direction is written against, with a comment on every method.

## 1. What a story scene is

A story scene is a place with characters in it, seen through a camera. Each piece of art is a flat
card standing in a lit 3D world, cards stand behind one another in depth, and one sun throws the
shadow of each card onto the cards behind it. A camera looks into that world and can cut or travel
through it.

What the cards are made of is the channel's medium, set by the style:

> {{S.story.medium}}

Every piece of art follows it, and nothing in a scene contradicts it.

- **A set** is a place: its ground, its backdrops, named positions (marks) and named cameras.
- **A rig** is a character or a moving thing: a puppet with parameters (an arm angle, a mouth
  shape) that is drawn again for every exposure.
- **A piece of art** is anything still: a prop, a sign, a wall.
- **A direction** is a function that says who stands where, who says what, and what moves when.
  The stage turns it into the picture of any frame.

The look is the channel's: the swatches, the surface texture, the edges, the shadows and how many
drawings a second are shown all come from the style. A scene never sets them.

A scene is on exactly one stack. A story scene cannot use anything of the math stack: no charts,
no equations, no typeset captions, no frame. When a beat needs a number that must be read exactly,
a chart, a derivation or a diagram, that beat is a math scene: say so in your reply instead of
imitating it with cards. Lettering inside the world (a sign, a label on a jar) is part of the art
and is drawn there.

A story scene is never framed. It fills the canvas; `frameless` in its header is an error.

## 2. The scene file

```tsx
// @scene beat=3 title="The promise" stack=story
// The maker promises the chair for tomorrow; the visitor does not believe it.
import React from 'react';
import {useScene} from '@studio/scene';
import {StoryScene, type Direct} from '@story/scene';
import {workshop} from '../shared/story/sets/workshop';
import {maker} from '../shared/story/cast/maker';
import {visitor} from '../shared/story/cast/visitor';

const direct: Direct = (s) => {
  const a = s.actor('maker', maker, 'bench');
  const b = s.actor('visitor', visitor, 'door', {face: -1});
  s.cam('wide', 0);
  s.cam('two', s.cue('it will be ready'), 1.2, 'inOut');
  s.say(a, 'It will be ready tomorrow');
  s.say(b, 'Tomorrow never comes');
  b.pose('doubt', s.cue('Tomorrow never'), 0.3);
};

export default function ThePromise() {
  return <StoryScene set={workshop} direct={direct} scene={useScene()} />;
}
```

| Part | Rule |
|---|---|
| Header | Line 1: `// @scene beat=<n> title="<text>" stack=story`. Line 2: one comment saying what happens. |
| Imports | `react`, `@studio/scene` (for `useScene`), `@story/scene`, `@story/art`, `@story/kit/face`, and files under `../shared/story/`. Nothing else: not `remotion`, not `@stack/…`, not `three`, not another scene, not a file of `shared/` outside `shared/story/`. |
| `direct` | A function declared at the top of the file, typed `Direct`. The stage calls it once and keeps the result, so it only calls stage, actor and prop methods. It reads nothing that changes. |
| The component | `export default function <PascalCaseName>()` whose body is one statement: `return <StoryScene set={…} direct={direct} scene={useScene()} />;`. No other element, no wrapper, no other statement. |
| `useScene()` | Called once, written exactly as `scene={useScene()}` on the host. No other hook is called anywhere in the file: the host owns the frame, and every time comes from the stage (`s.cue`, `s.dur`). |
| One set | A scene plays in one set. Scenes of the same place import the same set file, which is what keeps a place identical every time the video returns to it. |

## 3. Stage direction reference

All times are seconds from the first frame of the scene. `dur` is how long a change takes; an
`ease` is one of `'linear'`, `'in'`, `'out'`, `'inOut'` (the default), `'snap'`, `'back'`,
`'anticipate'`, `'bounce'`, `'spring'`, or a function from 0…1 to 0…1.

**The stage** (`s`)

| Call | What it does |
|---|---|
| `s.dur`, `s.beatDur` | Seconds the stage draws, and seconds of the beat itself. `s.dur` is a little longer: it includes the frames after the cut that a transition into the next scene shows. |
| `s.cue('phrase', {end?, nth?, offset?})` | The second at which a phrase of this beat is spoken. `end: true` gives the end of its last word, `nth: 1` its second occurrence, `offset` shifts by seconds. |
| `s.mark('name')` | A named position of the set, `[x, y, z]` in metres. |
| `s.actor(name, rig, at, {face?, scale?})` | Stands a rig at a mark or position and returns the actor. `name` is unique in the scene and is the cast id. `face: -1` mirrors it to face screen-left. |
| `s.prop(name, art, at, {scale?, smooth?, blend?, opacity?, …})` | Stands a piece of art in the scene so that it can move, hide or fade; returns a node. `smooth: true` moves it on every frame (something falling or drifting) instead of once per drawing. |
| `s.cam(camera, t)` | Cuts to a named camera of the set at `t`. The first camera of the set is the camera at 0 unless the direction says otherwise. |
| `s.cam(camera, t, dur, ease)` | Travels to it over `dur` seconds. `camera` may also be an object with any of `pos`, `look`, `fov`, `roll`, e.g. `{...workshop.cams.two, fov: 24}` for a push-in. |
| `s.camShake(t, dur, amount)` | Shakes the camera; `amount` in metres (0.05 is a firm knock). |
| `s.say(actor, 'phrase', {nth?})` | The actor speaks a phrase of this beat: its mouth follows the timing of those words. Returns `{start, end}` in seconds. |
| `s.shadows(span)` | Width in metres the sun's shadows cover. Leave it alone unless shadows are missing in a very wide shot. |

**An actor** (what `s.actor` returns)

| Call | What it does |
|---|---|
| `a.to({param: value}, t, dur?, ease?)` | Moves parameters of the rig to new values. Numbers and lists of numbers travel; words and switches change at `t`. |
| `a.pose('name', t, dur?, ease?)` | Moves to one of the rig's named poses (only the parameters that pose names). |
| `a.rest(t, dur?)` | Moves every parameter that was touched back to its rest value. |
| `a.add(t0, t1, (u) => ({param: offset}))` | Adds to numeric parameters between two times: a nod, a tremble. `u` runs 0…1. |
| `a.face(1 or -1, t)` | Turns to face screen-right (1, as drawn) or screen-left (-1). |
| `a.walk(markOrPosition, t, dur, {steps?, hop?, rock?})` | Walks there with the puppet waddle: a hop and a rock per step. |
| `a.lookAt(actorOrMarkOrPosition, t, dur?)` | Points the eyes at something. |
| `a.blinks(false)` | Turns the automatic blinking off for the scene (a stare). |

**Any node** (actors and props)

| Call | What it does |
|---|---|
| `n.move({x?, y?, z?, yaw?, pitch?, roll?, scale?}, t, dur?, ease?)` | Travels to a new place: metres and degrees. |
| `n.show(t)`, `n.hide(t)` | Appears or disappears at `t`. |
| `n.fade(opacity, t, dur?)` | Fades a card that was added with `blend: true`. |
| `n.nudge(t0, t1, (u) => ({y: …}))` | A temporary offset on top of the moves: a hop, a recoil. |
| `n.shake(t, dur, amp?, hz?)` | Shakes in place; `amp` in metres. |

A name the set or the rig does not have is not a guess the stage makes for you: an unknown mark or
camera stops the scene with a message that lists the known names, and an unknown pose or parameter
is ignored with a warning.

## 4. Time

- Times are local seconds, `0 ≤ t ≤ s.dur`. Anchor what happens to the words: `s.cue('phrase')`.
  The phrase is consecutive words of this beat's narration, copied from `studio.mjs words <sceneId>`.
  Never write a second that you worked out from a word's position by hand.
- The video runs at {{FPS}} frames a second, and the world is drawn {{EXPOSURE_RATE}} times a second:
  each drawing is held for {{FPS}} ÷ {{EXPOSURE_RATE}} frames. A rate well below the frame rate
  reads as stop motion; one close to it reads as smooth animation.
- **Held** (changes once per drawing): the pose of every rig, mouths, blinks, where actors and
  props stand, a walk. Parts of a rig may shift a hair from one drawing to the next (the
  style's jitter); that drift is the look and needs nothing from you.
- **Smooth** (changes on every frame): camera moves and shakes, fades, and props added with
  `smooth: true`.
- Nothing in a scene may depend on the frame number, on the clock or on chance. The same frame
  must give the same picture every time it is drawn, in any order.
- Leave the eye time: one idea per move, and hold the result for at least a second before the next.

## 5. Speaking

The design of a story scene splits the narration of its beat into `lines`, each with who says it:
a cast id, or `narrator`.

- For every line of a cast member, write one `s.say(actor, 'the words of the line')`. The words
  are the line verbatim (capitals and punctuation do not matter). The actor's `name` in `s.actor`
  is the cast id of the line.
- Lines of the narrator need no call: nobody's mouth moves.
- The stage does the rest: it picks a mouth shape for every drawing from the timing of the words,
  closes the mouth between phrases, and blinks every actor at its own irregular rhythm. Do not
  animate `mouth` or `blink` yourself.
- The same words twice in one beat: `s.say(b, 'tomorrow', {nth: 1})` is the second time.
- Use what `say` returns to act on the words: `const {start, end} = s.say(a, '…'); a.pose('point', start);`.
- Give the listener something to do: `b.lookAt(a, start)`, a small pose on the word that lands.

`studio.mjs check` reports a `say` whose words are not in the beat (`story/say-in-beat`) and a
design line nobody says (`story/lines`).

## 6. Cameras

- A set names its cameras. `s.cam(name, t)` cuts; `s.cam(name, t, dur, ease)` travels.
- A camera of your own is for a push-in or a drift from a named one: `{...set.cams.two, fov: 24}`.
  Field of view between 18 and 50 degrees.
- Cards are flat and face the viewer. Keep the view within 30 degrees of straight ahead, or cards
  turn into slivers; the stage warns when a camera turns further.
- At most one camera move every 2 seconds. A move changes the framing slowly (about 8 % a second);
  anything faster is a cut. `s.camShake` only on an impact.
- Cut on a word or an action, not in the middle of a move.
- **Seams.** When the design gives the next scene a `camera` or `match` transition, this scene's
  last camera is the next scene's first: the same named camera of the same set, with nothing
  travelling at the cut. Check it with `studio.mjs seam <nextSceneId>`.

## 7. Assets

Everything a scene shows comes from files under `shared/story/`:

| Folder | Holds | Made with |
|---|---|---|
| `shared/story/sets/<id>.ts` | a place | `defineSet` from `@story/scene` |
| `shared/story/cast/<id>.ts` | a rig: a character or a moving thing | `defineRig` from `@story/art` |
| `shared/story/art/<id>.ts` | a still piece: a prop, a sign | `defineArt` from `@story/art` |

- One asset per file. The file name, the exported constant and the asset's `id` are the same word:
  `shared/story/cast/maker.ts` exports `maker` with `id: 'maker'`. An id starts with a lower-case
  letter and has only letters and digits (`streetLamp`, not `street-lamp`).
- A helper of one asset sits beside it as `<id>.<part>.ts` (`maker.hands.ts`).
- An asset is kept in the channel's library and copied into other videos by itself, so its files
  import only `@story/art`, `@story/scene`, `@story/kit/face` and each other: never another
  asset, never anything else of the project.
- `shared/story/lib/` is for what scenes share (a piece of direction several scenes repeat). It
  belongs to no asset and no asset imports it.
- **Reuse before anything else.** The assets of the project are listed in your prompt with what
  each offers (a set's marks and cameras, a rig's poses and parameters). A scene is written with
  those. A scene writer never creates or edits a file under `shared/story/`: other scenes are
  written at the same time against the same files. If the scene cannot be staged with what
  exists, stage the closest thing that can and say what is missing in your reply.

## 8. Colour

Every colour comes from the style. In an asset: `import {P, shade, mix, alpha} from '@story/art'`.

The swatches of this channel, `P.swatches[i]`:

{{SWATCHES}}

- `P.ink` is the colour of lines and lettering ({{S.story.ink}}). `P.face` holds the colours of
  eyes and mouths; the face kit uses them, a rig rarely needs them by hand.
- Derive, never invent: `shade(colour, -0.2)` is the colour in shadow, `shade(colour, 0.2)` in
  light, `mix(a, b, 0.5)` a blend of two swatches, `alpha(colour, 0.5)` a see-through wash.
- No colour is written by hand, anywhere: no `'#a1b2c3'`, no `'rgb(…)'`, no `'hsl(…)'`. The check
  reports each one (`story/no-raw-color`).
- A scene file rarely names a colour at all. Colour belongs to the art.

## 9. Determinism

A frame is a function of its number. Scene and asset code must not use:

| Not allowed | Instead |
|---|---|
| `Math.random` | `rand('leaf:' + i)` (one number per key), `rng('leaves')` (a sequence), `noise1`, `noise2`, `fbm2`; all from `@story/art`, all seeded by a word you choose |
| `Date`, `performance`, timers, `requestAnimationFrame` | the stage's time: `s.cue`, `s.dur` in a direction; `tick.t` and `g.sway(seed)` in a rig |
| `document`, `window`, `fetch`, `Image`, a canvas of your own, storage | the pen (`g`) in art; the stage owns every canvas |
| React hooks other than the one `useScene()` on the host | nothing: the host owns the frame |
| A variable outside `direct` or `draw` that the code changes | values computed from the arguments |

## 10. Budgets

{{BUDGETS}}

Going over a budget does not stop a render by itself: the stage logs a warning and draws at a lower
resolution, and a set that is far too heavy runs into the render's time limit.

## 11. Checking the work

All commands are the studio CLI named in CLAUDE.md.

1. `studio.mjs words <sceneId>`: the words of the beat with their frames. Copy cue and say phrases from here.
2. `studio.mjs check <sceneId>`: types, the scene contract, the story rules, cue and say phrases.
   Fix everything it reports and run it again until it passes.
3. `studio.mjs still <sceneId> <frame or 1.5s> …`: stills of the scene as it is now; Read the PNGs.
   Look at the first frame, a frame in the middle of every `say`, the frame after every camera
   change and the last frame. Judge them as a viewer: is the speaker obvious, does every figure
   stand on the ground, is anything cut off by the frame or hidden behind a card?
4. `studio.mjs contact <sceneId>`: one sheet with frames across the scene, for the rhythm.
5. `studio.mjs seam <sceneId>`: the cut into the scene, when the design asks for continuity.

A story still is slower than a math still. The stage is built first (the cards a frame shows
are drawn on the way), which takes tens of seconds for a large set, and story renders run one at
a time, so a still waits while another story scene renders. Ask for several frames in one command
instead of one command per frame.

To look at an asset by itself, a scratch scene may return a sheet instead of a stage:
`return <StorySheet rigs={[maker]} mode="poses" scene={useScene()} />;`. `mode` is `'art'` (each
asset once), `'poses'` (each rig at rest and in every named pose) or `'visemes'` (the nine mouth
shapes). A sheet is fast: it draws no world.

## 12. Errors and what they mean

| Message | Meaning and fix |
|---|---|
| `The style has no "story" group. …` | The channel's style does not allow the story stack. Not something a scene can fix: say so. |
| `The style's "story" group is not valid: …` | A value of the style is out of range; the message names it. Not something a scene can fix. |
| `Story scene <id>: set "<set>" has no camera. …` | The set file needs at least one entry in `cams`. |
| `Story scene <id>: unknown mark "<m>" in set "<set>" (marks: …).` | Use one of the listed marks, or a position `[x, y, z]`. |
| `Story scene <id>: unknown camera "<c>" in set "<set>" (cameras: …).` | Use one of the listed cameras. |
| `Story scene <id>: actor "<name>" is defined twice.` | Actor names are unique in a scene. |
| `cue "<phrase>" not found in beat <n>` | The words are not consecutive words of this beat. Copy them from `studio.mjs words`. |
| `Story scene <id>: say("<phrase>") is not spoken in this beat.` | The same, for `s.say`. |
| `Story scene <id>: the fonts were not ready after 10 s.` | The style's fonts did not load. Run the command again; if it repeats, say so. |
| `Story scene <id>: WebGL is not available, so the story stage cannot be drawn.` | The renderer has no graphics backend. Not something a scene can fix: say so. |
| `The story stage of scene <id> did not finish within 300 s. …` | The set is too heavy: too many or too large cards. Simplify the set or split the place into two sets. |

Rules of `studio.mjs check` for story files (each is an error):

| Rule | Trips on |
|---|---|
| `story/host` | a scene component that does anything but return one `<StoryScene set={…} direct={…} scene={useScene()} />` (or one `<StorySheet … />`); a `direct` written inside the element; a spread or unknown attribute |
| `story/no-hooks` | any hook call other than the one `useScene()` on the host |
| `story/frameless` | `frameless=` in the header |
| `story/no-nondeterminism` | `Math.random`, `Date`, `performance`, `crypto`, timers |
| `story/no-dom` | `document`, `window`, `fetch`, `Image`, `OffscreenCanvas`, `XMLHttpRequest`, `localStorage`, `globalThis` |
| `story/no-raw-color` | a colour written by hand |
| `story/asset-shape` | an asset file that does not hold exactly one asset under the name of its file, with a `desc` |
| `story/say-in-beat` | a `say` phrase that is not consecutive words of the beat |
| `story/lines` | a line of the design that no `say` speaks, or that the wrong actor speaks |
| import errors | an import outside the list of section 2, or of a file that belongs to the math stack |
