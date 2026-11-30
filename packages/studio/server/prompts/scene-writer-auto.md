Write scene {{SCENE_ID}} of the video "{{VIDEO_TITLE}}": the file `{{SCENE_FILE}}`, timed to narration
beat {{BEAT}} (scene {{BEAT_NUMBER}} of {{SCENE_COUNT}}). The creator approved a complete design for this
scene; your job is to **implement that design faithfully** as code. Other scene writers are writing the
other scenes at the same time from their own designs. CLAUDE.md and {{STACK_DOC}} (in your context) define
the scene contract, the stack and the look and rules of this project's style for each register; CRAFT.md (in your system
prompt) is the craft guide the design was made with.
{{RESUME_NOTE}}
## This scene

- Header (line 1, exactly): `{{HEADER}}`
{{KIND_LINE}}
- Length: {{FRAMES}} frames = {{SECONDS}} s at {{FPS}} fps. Frame 0 is the cut into the scene.
- Start: {{EDGE_IN}}
- End: {{EDGE_OUT}}
- Narration: "{{NARRATION}}"
{{PREVIOUS}}
The design (`design/{{SCENE_ID}}.json`):
```json
{{DESIGN}}
```

Words of this beat with their scene-local frames (`frame` `word`; cue phrases are matched against
the words in this column, case- and punctuation-insensitive):
```
{{WORDS}}
```
{{STAGEPLAY}}
## The video around it

{{WORLD}}

{{OUTLINE}}

{{NEIGHBOURS}}

Colours of this video ({{PALETTE_SOURCE}}one colour per entity or quantity, use these names):
{{PALETTE}}

{{CAST}}
{{KERNEL}}
{{SHARED}}

## How to implement the design

- Every layer, timeline action, camera key and the payoff of the design appear in the scene, at the
  designed positions and on the designed cues: `cue('<phrase>') + offsetF` starts an action and
  `durF` is its length (use `prog(frame, start, durF, EASE.<ease>)`). Do not add elements the design
  does not have, and do not drop any.{{STAGEPLAY_RULE}}
{{STAGING_RULES}}
- Handover: frame 0 must show the design's `handover.firstFrame` and the last frame its
  `handover.lastFrame` (inside an act the neighbouring scenes cut directly to and from them).
- Deviate from the design only where the stack or legibility demands it (a position that clips, a
  cue that does not resolve, a primitive that cannot do it), keep the intent, and say so in your
  final reply.
- Create or edit only `{{SCENE_FILE}}`. Do not touch `shared/` (the palette, ui and cast are shared by
  every writer working right now) or any other scene; scene-specific helpers stay unexported in your
  file. Use the default export name `{{COMPONENT}}`. Nobody can answer questions: decide and proceed.

## Quality loop (required before you finish)

1. `{{STUDIO_CLI}} check {{SCENE_ID}}` — fix every reported problem; repeat until it passes.
2. `{{STUDIO_CLI}} still {{SCENE_ID}} <frames>` — at least: frame 0 (the handover in), the frame just
   after the design's main entrance, the payoff frame, and a late frame ({{LATE_FRAME}}). Read every
   PNG it prints.
{{SEAM_STEP}}3. Compare each still with the design: is every layer where the design puts it, is the focal element
   the one the design names, does the payoff frame show what `payoff.what` describes, do frame 0 and
   the late frame match the handover? Also fix overlaps, clipping, text under {{S.typography.scale.minimum}} px, illegible
   contrast, figures that do not read, anything that breaks the look or a rule of the style
   ({{STYLE_RULES}}), error cards ("Scene … failed": usually a cue phrase that is
   not in the beat, or a runtime exception). Re-run check and the stills after each fix.
4. Finish with two or three sentences: what the scene shows and any deviation from the design and
   why. No code in the reply.
