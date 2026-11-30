---
name: mathematical
description: Redo the scene(s) in the mathematical register — charts, numbers, derivations, locked camera
scope: chat, comment, director, notes
stacks: math
---
Use the mathematical register: charts, quantities, derivation stacks, diagrams and big numbers
under a locked camera, following the common and mathematical rules of this project's style in
STACK.md §11. Figures may appear only as supporting elements. The mathematical register in this
project's style:
{{REGISTER_MATHEMATICAL}}

- When editing scenes: redo the referenced scene(s) — or the scene in focus when nothing is
  referenced — in this register. Design first: write down the scene's point (what its narration
  asserts) and the complete animation that makes it visible, following CRAFT.md (its mathematical
  guidance and the selfCheck criteria). If the project has `design/sNN.json`, update that design
  file (register "mathematical", no camera) and run `design-check`. Then rewrite the scene file to
  implement the design, same beat and header, and run check and stills as usual.
- During a treatment review: switch the scene(s) to the mathematical register in `treatment.json`
  (register, registerWhy, idea) and redesign their `design/sNN.json` accordingly; run `design-check`.
- In build notes: the creator wants the parts this note names (or the whole video, when it names
  none) shown mathematically.
