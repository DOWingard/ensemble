---
name: graphic
description: Redo the scene(s) in the graphic register — figures, props, sets, eased camera
scope: chat, comment, director, notes
stacks: math
---
Use the graphic register: storytelling with figures, props and sets, 2D or 3D staging (the scene's
dimension) and eased camera moves, following the common and graphic rules of this project's style
in STACK.md §11. Every element serves the scene's point. The graphic register in this project's
style:
{{REGISTER_GRAPHIC}}

- When editing scenes: redo the referenced scene(s) — or the scene in focus when nothing is
  referenced — in this register. Design first: write down the scene's point (what its narration
  asserts) and the complete animation that expresses it (shot, layers, camera, timeline on the
  spoken words, payoff), following CRAFT.md and its selfCheck criteria. If the project has
  `design/sNN.json`, update that design file (register "graphic") and run `design-check`. Then
  rewrite the scene file to implement it, same beat and header. Reuse the recurring figures, props
  and sets in `shared/cast/` and the stack's graphic primitives (STACK.md); in a project without a
  cast, build the figures the scene needs inside the scene file (unexported helpers), from the
  stack's graphic primitives where they exist. Run check and stills as usual.
- During a treatment review: switch the scene(s) to the graphic register in `treatment.json`
  (register, registerWhy, idea; add cast members it needs) and redesign their `design/sNN.json`
  accordingly; run `design-check`.
- In build notes: the creator wants the parts this note names (or the whole video, when it names
  none) told graphically.
