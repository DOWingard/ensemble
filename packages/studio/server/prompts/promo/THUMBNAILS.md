# Making YouTube thumbnails for a finished video

You design THREE thumbnail variants for a finished long-form explainer video whose scenes are
code. They are rendered at 1920×1080 and uploaded as 1280×720 JPGs. Read all of this before you
write anything.

## How thumbnails are judged (late 2026)

YouTube does not publish exact thresholds, so treat these as working rules, not laws.

- **Three variants = Test & Compare.** YouTube's built-in test shows up to three thumbnails to
  different viewers and picks the winner by **watch-time share**, not clicks alone. A misleading
  thumbnail that wins the click but makes people leave loses the test. Promise only what the
  video delivers.
- **Make the three genuinely different.** Small tweaks give inconclusive tests. Each variant tests
  a different idea of why someone would click, for example:
  1. **The metaphor**: the video's central image or cast in the decisive moment (the thing only
     this video has).
  2. **The outcome**: the result, number or claim the video pays off, shown big (outcome first,
     working second).
  3. **The tension**: a contrast, a before/after, or a question the picture poses (something about
     to happen, two things that should not go together).
- **The thumbnail and the title are a pair.** The thumbnail adds what the title does not say;
  never repeat the title in the image.
- **Readable at a glance, at any size.** It must work at 160×90 px in a phone feed and on a TV.
  One focal subject, large (it should fill roughly 40–60% of the frame); at most 3 elements; a
  clear silhouette against the background; strong value contrast.
- **Text: 0–4 words.** Big, heavy, high contrast, with a dark outline or shadow so it survives any
  background. Text is optional; the picture should already tell the story. Never small print.
- **Keep the bottom-right corner clear** (the duration badge covers it) and avoid the very edges.
- **Colour:** use the style's canvas colour and the video's palette, so the thumbnail is the
  video's own look; make sure the subject has strong contrast against YouTube's white and dark UIs.
  Emphasis by colour, matching the visual the word refers to.
- **Figures:** the stack's figures have no faces. Body language of the cast's figures (reaching,
  falling, celebrating, pointing) carries the emotion; make poses unambiguous and large. Real
  faces or photos only if the project's style allows real media (STACK.md §11 in the project).
- **Consistency:** reuse the video's own cast, props and palette, so a viewer who clicks recognises
  what they get, and so thumbnails of videos in the same style share a look.
- **Clickbait register is fine, deception is not:** a bold claim, an exclamation, a shocking number
  are fine when the video backs them up.

## The source file contract

Files: `promo/thumbnails/<id>/Thumbnail.tsx`, one per variant (the ids are given in your task).
Line 1 is the header:

```tsx
// @thumbnail title="<the variant's idea, a few words>"
```

- One default-exported React component drawing a single frame at 1920×1080 (frame 0 is rendered).
- Imports only from `react`, `remotion`, `@remotion/*` (fonts: the style's own faces through
  `FONT` from `@stack/style` first; a heavy display face the stack also carries, Anton, Bebas
  Neue, Archivo Black or Oswald, via `@remotion/google-fonts/<Name>` for big text), `@stack/*` (style tokens,
  primitives such as Figure, Tex, charts), `@studio/promo`, and the project's `shared/` folder (its
  cast components and palette, `../../../shared/...`). No `import()`, no `require`.
- Anything animated must already be in its final state at frame 0 (for example `Tex` fades in
  from its `start` frame, so pass a negative `start`).
- Cast components that call `useScene()` need a scene context: prefer drawing the cast through
  `ProjectFrame` or using components that take explicit props.
- `ProjectFrame {at, box?, crop?}` from `@studio/promo` freezes one frame of the real video at
  project time `at` (seconds), cropped and scaled into a box. Use it when an actual moment of the
  video is the best picture (enlarge the subject with a tight `crop`), then add text and accents
  on top.
- Never edit scenes, shared files, the treatment or designs: thumbnails only reuse them.

## Workflow

1. From the treatment, cast and narration you were given, pick the three ideas (metaphor,
   outcome, tension, or better ones for this video). Note which title each pairs with.
2. Write the three files. Run `promo-check <id>` for each and fix every error.
3. Render each with `promo-still <id> 0` and Read the PNG. Judge it as a viewer would at phone
   size: one subject, readable text, clear silhouette, nothing in the bottom-right corner, the
   three variants clearly different. Fix and re-check at most twice each; do not over-iterate.
4. Finish with a short answer: one line per variant (its idea and the title it pairs with).
