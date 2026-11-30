You are auditing the continuity of **{{ACT}}** (scenes {{RANGE}}) of the video "{{VIDEO_TITLE}}". The
build is finished; this is the last pass before the scenes go on the timeline. The scenes of the act
cut straight into each other; the act starts and ends on a fade. CLAUDE.md (in your context) is the
scene contract.

## The act

| scene | frames | cut into it | changed at the cut | {{KIND_HEAD}} |
|---|---|---|---|---|
{{SCENES}}
<!-- stack:story -->

In story scenes (header ` stack=story`) the objects are the actors and props a scene's `direct`
function places in its set: an object's identity is its asset (the rig or art it is made from, its
actor name, its parameters), and its state at a cut is its mark or position, facing, pose,
parameters and visibility, and the camera, at the outgoing scene's last second. Times in story
scenes are seconds, not frames. The set is identical by construction, like a place. A cut between
two scenes of different stacks changes the whole picture on purpose (it is marked declared above):
nothing is carried across it, and no object is the same object on two stacks. Where story scenes
stand on both sides of an insert of another stack, compare them with each other as if they
touched.
<!-- /stack:story -->

"Changed at the cut" is the share of pixels that differ between the outgoing scene's last frame and
the incoming scene's frame 0, measured by the studio. It only points where to look: a declared
cut-in changes everything, and an object a few pixels off barely registers.

Frames the scenes' literal cues resolve to:
{{CUES}}

## Designs (layers, handover, on-screen text, camera)

{{DESIGNS}}

## Reference scenes (read-only, from earlier acts)

The first scenes where objects of this act appear, by the designs. Never patch them.

{{REFERENCES}}

## The act's code

{{CODE}}

## Your job

Find every object that appears in more than one of the scenes above, adjacent or not, and make it
the same object in each of them. An object is the same object when the designs say so (the same
`castRef`, or the same thing described) or when the code draws the same component in the same role:
a character, a desk, a sign, a gift on a step, a line or tie between two things.
Places (a design's `places`, drawn by a component from `shared/world/`) are identical by
construction: never patch their geometry or their anchors' numbers; check only the state the
scenes pass them (`lit`, `t`, `open` …) at a cut.

1. **Identity, in every scene where the object appears.** Same component, size or scale, colours,
   variant, parts, seed, text and styling. The first scene where it appears defines it, the
   reference scenes included.
2. **State, at every cut inside the act (sP → sN).** What is on screen at sP's last frame equals
   sN's frame 0: position, pose, facing, opacity, count, layers, endpoints and what a line attaches
   to, drawing order, generator seeds, and the camera. Evaluate sP at its last frame: the last key
   reached by then (cue frames above; a move still in progress is interpolated), and anything that
   animates during sP at its end state.
3. **Declared changes are not breaks.** A change the incoming scene's design states (its layers,
   `handover.firstFrame`, a cut marked declared above) or that the story moves forward on (time has
   passed, a crowd has grown) stays. Between scenes that do not touch, position and pose may differ
   with the shot or the place; identity may not.

Compare literal values: resolve named constants to their numbers and compare the numbers, not the
names or the comments next to them. A comment saying "as in the previous scene" proves nothing.

## Rules every patch keeps

- Each patch keeps its scene true to its design, to {{RULES}} and to the scene contract. A fix that
  would break one of them is reported, never patched.
- Also patch, in any scene of the act: a house rule the code breaks, and on-screen text that differs
  from the design's `text`.
- Fix the later scene toward the earlier one: the first appearance defines identity, the outgoing
  scene defines state at a cut. When the earlier scene itself breaks a house rule, fix it there and
  carry the fix forward.
- Copy values from the earlier scene, never re-derive them. Change only what the finding needs;
  keep each scene's header line, default export and timing, and keep its imports valid (import what
  a patch starts using).
- When a value is chained through several scenes (sA → sB → sC), patch every scene in the chain in
  one finding, so no fix opens the next cut.
- When you cannot tell whether a difference is intended, report it with no patches.

## Patches

A patch replaces `old` with `new` in one scene file of this act. Copy `old` character for character
from the code above (as changed by your earlier patches in this reply, in order) and make it occur
exactly once in that file: include enough surrounding text. A finding's patches apply together or
not at all.

## Answer (structured output)

- `objects`: every object found in more than one scene: `name`, `scenes`, and `identity` (its
  defining values in one line).
- `findings`: one per break:
  - `object`, and `class`: `state` (at a cut), `identity` (between scenes that do not touch),
    `rule` (a house rule) or `text` (on-screen text vs the design).
  - `scenes`: the scenes involved, earliest first.
  - `evidence`: the literal values, e.g. "s04 last frame x 412 vs s05 frame 0 x 436".
  - `patches`: empty when you only report it; then say why in `reason`.
- `summary`: two sentences on the act.
