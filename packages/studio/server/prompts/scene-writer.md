Write scene {{SCENE_ID}} of the video "{{VIDEO_TITLE}}": the file `{{SCENE_FILE}}`, timed to narration
beat {{BEAT}} (scene {{BEAT_NUMBER}} of {{SCENE_COUNT}}). Other scene writers are writing the other
scenes at the same time. CLAUDE.md and STACK.md (in your context) define the scene contract, the
stack and the look and rules of this project's style; follow them exactly.
{{RESUME_NOTE}}
## This scene

- Header (line 1, exactly): `{{HEADER}}`
- Length: {{FRAMES}} frames = {{SECONDS}} s at {{FPS}} fps. Frame 0 is the cut into the scene; the
  first {{F.transitions.scene.fadeIn}} and last {{F.transitions.scene.fadeOut}} frames are the fade from/to black.
- Narration: "{{NARRATION}}"
- Intent: {{INTENT}}
- Planned visual: {{VISUAL}}
- Planned cues:
{{CUES}}

Words of this beat with their scene-local frames (`frame` `word`; cue phrases are matched against
the words in this column, case- and punctuation-insensitive):
```
{{WORDS}}
```
{{STAGEPLAY}}
## Continuity with the rest of the video

{{OUTLINE}}

{{NEIGHBOURS}}

Colours of this video (`../shared/palette`; one colour per quantity, use these names):
{{PALETTE}}

`../shared/ui` provides `M`, `CANVAS`, `CONTENT_TOP`, `UNIT_GAP`, `fmt`, `tex`, `Svg`, `Title`, `useLabel`,
`useFade`, `useRoll`, `BigNumber`, `Unit`, `Label`, `Panel` (see STACK.md §4).

## Rules for this build

- Create or edit only `{{SCENE_FILE}}`. Do not touch `shared/` (other writers depend on it right
  now) or any other scene; scene-specific helpers stay unexported in your file.
- Follow the planned visual and cues; improve them where the stack or the rules demand it (layout,
  legibility, a cue word that does not fit), but keep the intent and the palette.{{STAGEPLAY_RULE}}
- Use the default export name `{{COMPONENT}}`.
- There is no human to answer questions: decide and proceed.

## Quality loop (required before you finish)

1. `{{STUDIO_CLI}} check {{SCENE_ID}}` — fix every reported problem; repeat until it passes.
2. `{{STUDIO_CLI}} still {{SCENE_ID}} <2–4 frames>` — choose key frames: just after the main
   entrances complete, after the last change, and near the end ({{LATE_FRAME}} is a good last one).
   Read every PNG it prints.
3. Fix overlaps, clipped or off-margin text, text smaller than {{S.typography.scale.minimum}} px, labels colliding with marks,
   illegible contrast, empty or unbalanced layout, elements that never appear, and error cards
   ("Scene … failed": usually a cue phrase that is not in the beat, or a runtime exception). Re-run
   check and the stills after each fix until the frames are clean, legible and in the look STACK.md
   §11 describes.
4. Finish with two or three sentences describing what the scene shows. No code in the reply.
