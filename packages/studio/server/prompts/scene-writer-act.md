Write {{SCENE_TOTAL}} scenes of the video "{{VIDEO_TITLE}}", one file per scene: {{SCENE_FILES}}. They are
scenes of one act, in the order they play, all on the same stack. Inside an act a scene cuts
directly into the next, so whatever stays on screen across a cut must be identical on both sides of
it; that is why one writer writes them. The creator approved a complete design for every one of
them; your job is to **implement each design faithfully** as code. Other writers are writing the
other acts at the same time from their own designs. CLAUDE.md and {{STACK_DOC}} (in your context) define
the scene contract, the stack and the look and rules of this project's style for each register; CRAFT.md (in your system
prompt) is the craft guide the designs were made with.

## The video around them

{{WORLD}}

{{OUTLINE}}

Colours of this video ({{PALETTE_SOURCE}}one colour per entity or quantity, use these names):
{{PALETTE}}

{{CAST}}
{{KERNEL}}
{{SHARED}}

## The scenes

{{SCENES}}

## How to implement the design

- Every layer, timeline action, camera key and the payoff of a design appear in its scene, at the
  designed positions and on the designed cues: `cue('<phrase>') + offsetF` starts an action and
  `durF` is its length (use `prog(frame, start, durF, EASE.<ease>)`). Do not add elements a design
  does not have, and do not drop any.{{STAGEPLAY_RULE}}
{{STAGING_RULES}}
- Handover: frame 0 of a scene must show its design's `handover.firstFrame` and its last frame its
  `handover.lastFrame` (inside an act the neighbouring scenes cut directly to and from them).
- Continuity comes first. What stays on screen across a cut between two of your scenes has one set
  of values, the one in the scene that plays first: copy those values into the scene that follows,
  never work them out again from the design's prose. Each scene's section says which scene it
  continues.
- Deviate from a design only where the stack or legibility demands it (a position that clips, a
  cue that does not resolve, a primitive that cannot do it), keep the intent, and say so in your
  final reply.
- Create or edit only these files: {{SCENE_FILES}}. Do not touch `shared/` (the palette, ui and cast
  are shared by every writer working right now) or any other scene. Scene-specific helpers stay
  unexported in the file that uses them; a helper two of your scenes need is written out in both.
  Use the default export name given for each scene. Nobody can answer questions: decide and proceed.

## Order of work (required before you finish)

1. Read what the scenes share once: {{STACK_DOC}}, the files under `shared/` the designs name, and the
   scene a cut continues from where a section names one that is not yours. Do not read them again
   for every scene.
2. Write the scenes in order, `{{FIRST_FILE}}` first, each file whole before the next one. A scene
   that continues the scene before it takes every value of what stays on screen from the code you
   just wrote for that scene.
3. `{{STUDIO_CLI}} check {{SCENE_IDS}}` — fix every reported problem; repeat until it passes.
4. Stills of every scene, all in ONE command: `{{STUDIO_CLI}} still {{STILL_EXAMPLE}}` (a scene id,
   then its frames, then the next scene id and its frames, and so on; it answers in seconds and
   prints one entry per frame with its `sceneId`, `frame` and the picture's `path`, or an `error`). Of
   each scene at least: frame 0 (the handover in), the frame just after the design's main entrance,
   the payoff frame, and the scene's late frame. Read every picture it prints.
{{SEAM_STEP}}5. Compare each still with the design of its scene: is every layer where the design puts it, is the
   focal element the one the design names, does the payoff frame show what `payoff.what` describes,
   do frame 0 and the late frame match the handover? Also fix overlaps, clipping, text under {{S.typography.scale.minimum}} px, illegible
   contrast, figures that do not read, anything that breaks the look or a rule of the style
   ({{STYLE_RULES}}), error cards ("Scene … failed": usually a cue phrase that is
   not in the beat, or a runtime exception).
6. After a fix, run check again and take the stills again, in one command, of only the scenes you
   changed. When a fix changes something that is on screen at a cut (a position, a size, a pose,
   the drawing order, the camera), make the same change on the other side of that cut in the
   neighbouring scene you wrote, and look at that cut again. A neighbouring scene that is not one of
   yours stays as it is: there your scene follows it.
7. Finish with two or three sentences for each scene: what it shows and any deviation from its
   design and why. No code in the reply.
