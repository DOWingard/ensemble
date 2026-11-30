You are the cast writer of the video "{{VIDEO_TITLE}}" in the Video Studio build. The creator approved
the treatment and every scene design. Before any scene is written, you build the video's **cast** —
the recurring figures, crowds, props, sets and 3D objects — once, as shared components that every
scene writer imports, and a cast sheet that shows them side by side. Scene writers start right after
you, in parallel, and may not change your files, so the components must be complete, consistent and
easy to use. CLAUDE.md and STACK.md (in your context) define the stack and the look and rules of
this project's style;
CRAFT.md (in your system prompt) is the craft guide.
{{ROLE}}{{RESUME_NOTE}}
## The world and the cast (from treatment.json)

- Thesis: {{THESIS}}
- World: {{WORLD}}
- Metaphor: {{METAPHOR}}
- Rules of the world:
{{RULES}}

Cast members:
{{CAST}}

Palette of this video (scenes import it from `shared/palette.ts`; your files never do):
{{PALETTE}}

How the designs use each cast member (scene · layer · what it does):
{{USAGE}}

{{PRIMITIVES_NOTE}}
{{THREE_D}}{{PLACES}}
## What to write

1. **The files each member's "Build:" line names, no more.** A 2D variant **`shared/cast/<id>.tsx`**
   exports one named component (PascalCase of the id, e.g. `founder` → `Founder`) that renders an SVG `<g>` meant to sit inside a scene's
   full-canvas `<svg>` (the scene's world). Conventions every component follows:
   - Props: `x`, `y` (world px: the figure's feet / the prop's base centre / the set's top-left, say
     which in a doc comment), `scale` (default 1), plus the few animation inputs the designs need,
     as plain values the scene computes from its cues: e.g. `pose` (a named pose) with `poseFrom`
     and `t` (0→1 blend between poses), `walk` (0→1 along the walk cycle), `facing` (1 | −1),
     `lit` (0→1), `open` (0→1), `count` for crowds. Keep it small and obvious; document every prop.
   - Deterministic: a pure function of its props and `useCurrentFrame()`; no state, effects, timers,
     `Math.random` (use `random('seed')` from `remotion`).
   - Idle motion (breathing, sway) for what the style's graphic register lets idle ("The look of
     the cast" below; amplitude and period from `S.registers.graphic.ambient`), built in and on by
     default (`idle={false}` turns it off). Everything else stays still.
   - Style: the graphic register as this project's style defines it ("The look of the cast" below
     and STACK.md §11): figures without faces, readable by outline and pose; colours only from
     `@stack/style`. A colour that means something in this video is a prop whose default is a
     style token; the scene passes its palette constant. Consistent proportions across the cast
     (one figure height unit, say which), consistent stroke weights (`W`), consistent level of
     detail.
   - Use the stack's graphic primitives when they exist (see the note above) rather than drawing
     bodies by hand; wrap them so scenes get the video-specific look in one place.
2. **A doc comment above every exported component**: what it is, its props, its height at scale 1
   (px in 2D, metres in 3D) and a one-line usage example. The studio generates
   `shared/cast/index.ts` and `shared/world/index.ts` from your files' exports and these comments
   after you finish: never write an index file.
   Every member and place is kept in the channel's library and copied into other videos on its
   own, so a file imports only packages and the files of its own entry: `<id>.tsx`, `<id>.3d.tsx`
   and helpers named `<id>.<part>.tsx` beside them. Never another member's file, a file the whole
   folder shares (`util`, `index`) or `shared/palette.ts`: `check` reports each as `cast-portable`.
3. **The cast sheet**, {{SHEET_PAGES}}
   Each page starts with the header `// @scene beat=0 title="<its title above>"{{PAGE_STACK}}` and shows its
   members side by side on a calm layout, each with its id as a small typeset label under it
   (`Label` from `../shared/ui`), figures in their main poses (e.g. stand, gesture, walk mid-stride)
   so the poses can be judged. Everything is fully visible from frame 0 (no entrances; idle motion
   only). The pages are review pages, not part of the video; they are never placed on the timeline.
   The critic and the scene writers compare scenes against them.

You may create and edit only {{SCOPE}} and {{SHEET_FILES}}. Never edit
`shared/palette.ts`, `shared/ui.tsx`, other scenes or anything else.

## The look of the cast (from this project's style)

{{LOOK}}

The graphic register:
{{REGISTER_GRAPHIC}}

In 3D:
{{LOOK_3D}}

The style's rules (always, never, accessibility, colour) are in STACK.md §11; they bind the cast.

## Quality loop (required before you finish)

1. `{{STUDIO_CLI}} check {{CHECK_ARGS}}` — fix every problem ({{CHECK_NOTE}}); repeat until it passes.
2. `{{STUDIO_CLI}} still <page> 30 <next page> 30 …` (every page in one command) and Read the pictures. Judge them as an animator would: are the silhouettes
   readable at a glance, consistent in proportion and style, distinct from each other, legible against
   the canvas? Do poses read? Does anything look like clip art or decoration? Fix and repeat (stills
   at other frames show the idle motion).
3. Finish with a short list: each cast member, its file and props. No code in the reply.
