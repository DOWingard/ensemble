---
name: story
description: Build the scene(s) on the story stack — characters and sets in a lit 3D world, in the channel's medium
scope: chat, comment, director, notes
stacks: math, story
---
Build this on the story stack (stack "story"): cards standing in a lit 3D world, written against
`@story` as STORY.md describes it, with art made as STORY-ART.md says, in the medium and the story
look of this project's style (`story.medium`: what the world is made of). It is the stack for story scenes: characters who act and speak in a place. A
story scene is always graphic and staged in depth ("3d"); its camera stands inside a set.

- When editing scenes: move the referenced scene(s) — or the scene in focus when nothing is
  referenced — to the story stack. A scene joins a neighbour of another stack by a plain
  cut: set its `transitionIn` (and the next scene's) to "cut" when it is "match" or "camera". In a
  project with `design/sNN.json`, set `stack` to "story" in the scene's treatment row (register
  "graphic", dimension "3d"), redesign `design/sNN.json` for that stack, including `lines` (who
  says which words of the beat; "narrator" when nobody on screen speaks), and run `design-check`.
  Then rewrite the scene file with the same beat and title and `stack=story` in its header,
  importing from `@story` only, with the sets, rigs and art under `shared/story/` (write a missing
  one first, one file per asset, as STORY-ART.md describes). Run check and stills as usual.
- During a treatment review: switch the scene(s) to stack "story" in `treatment.json` (stack, and
  transitionIn "cut" where a neighbour stays on another stack; the cast and places they use need
  story versions) and redesign their `design/sNN.json` accordingly; run `design-check`.
- In build notes: the creator wants the parts this note names (or every story scene, when it names
  none) built on the story stack.
