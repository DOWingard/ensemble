---
name: math
description: Build the scene(s) on the math stack — charts, diagrams, maths and graphic staging in 2D or 3D
scope: chat, comment, director, notes
stacks: math, story
---
Build this on the math stack (stack "math"): scenes written against `@stack` as STACK.md
describes them, in the graphic or the mathematical register, staged in 2D or 3D, following the
look and rules of this project's style in STACK.md §11. It is the stack for anything that shows a
chart, a number, a diagram or a derivation.

- When editing scenes: move the referenced scene(s) — or the scene in focus when nothing is
  referenced — to the math stack. A scene joins a neighbour of another stack by a plain
  cut: set its `transitionIn` (and the next scene's) to "cut" when it is "match" or "camera". In a
  project with `design/sNN.json`, set `stack` to "math" in the scene's treatment row, choose
  its `register` (with `registerWhy`) and `dimension` within the project's visuals, redesign
  `design/sNN.json` for that stack (no `lines`; `camera` or `camera3d` keys as the dimension
  needs), and run `design-check`. Then rewrite the scene file with the same beat and title and
  `stack=math` in its header, importing from `@stack` only, with the cast's math-stack
  components (`shared/cast/`; build a missing one from its description). Run check and stills as
  usual.
- During a treatment review: switch the scene(s) to stack "math" in `treatment.json` (stack,
  register, registerWhy, dimension, and transitionIn "cut" where a neighbour stays on another
  stack) and redesign their `design/sNN.json` accordingly; run `design-check`.
- In build notes: the creator wants the parts this note names (or every scene that shows data or
  maths, when it names none) built on the math stack.
