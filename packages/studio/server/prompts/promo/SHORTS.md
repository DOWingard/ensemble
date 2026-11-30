# Making a YouTube Short from a finished video

You cut ONE vertical Short (1080×1920, the project's fps) out of a finished long-form explainer
video whose scenes are code. The Short is a funnel: it should stand on its own, and make a viewer
want the full video. Read all of this before you write anything.

## How Shorts are judged (late 2026)

YouTube does not publish exact thresholds, so treat these as working rules, not laws.

- **Swipe-away decides reach.** Each Short is first shown to a small seed audience. The main
  signals are the share of people who keep watching instead of swiping away, the average share of
  the Short that is watched, and replays. A Short that loses viewers in the first 2 seconds stops
  being shown, however good the rest is.
- **The first 1–2 seconds are the hook.** The opening frame must already show something worth
  looking at and the opening words must open a question. Never open on a title card, a logo, a
  slow fade from black, or a sentence that only sets context ("So, in this video…").
- **Length: as short as the idea allows.** Shorts may run up to 3 minutes, but padding kills the
  average-viewed share. Aim for 15–45 s; go longer only if the moment is a complete, gripping
  mini-story that cannot be cut. Under 10 s rarely carries an explanation.
- **One idea, with a payoff.** Pick a moment whose claim is complete inside the Short: a setup,
  a turn and a payoff (a number landing, a reveal, a "so that's why"). Viewers who feel they were
  cut off mid-thought swipe and do not come back.
- **Loop the end into the start.** If the last line or frame leads naturally back into the first,
  replays rise. End on the payoff, not on "subscribe" or "watch the full video" (the linked
  related video, set in YouTube Studio, does that job).
- **Captions are burned in.** A large share of Shorts start muted. Word-by-word captions, large,
  high contrast, with key words in the colour of the visual they name.
- **Mobile, full-bleed, readable.** Fill the vertical frame; nothing important in the Shorts UI
  bands (see the safe zones below). Text big enough to read on a phone at arm's length.
- **Hashtags and titles are minor.** Two or three relevant hashtags at most; the title is short
  and specific (under ~50 characters). You only suggest them in your final answer.

## Choosing the moment

- Read the narration with its timings. Shortlist 2–4 candidate windows and pick the one with the
  strongest self-contained claim and the most visual motion on screen. Prefer moments where the
  picture changes in the first second.
- Cut on natural pauses: start just before the first word of a sentence and end just after the
  last word of one (find exact word times with `promo-words`). Never cut mid-word or mid-phrase.
- Jump cuts are allowed: you may join two or three non-adjacent windows (each its own
  `<Sequence>` with its own `ProjectWindow` + `Voice` + `Captions`) when that removes a slow
  stretch, as long as the narration still reads as one continuous thought.
- If other Shorts of this project exist (listed in your task), choose a different moment.

## Layout of the 9:16 frame

- Canvas: the style's canvas colour (`<Canvas>` draws it). One column.
- **Safe zones** (`SHORTS_SAFE` in `@studio/promo`): keep text and the main subject out of the top
  220 px, the bottom 440 px and the right 150 px. `SHORTS_SAFE_BOX` is the clear area.
- **Hook line** (optional, first 2–3 s or throughout): 2–6 words at the top of the safe area, in
  the style's display role (`FONT.display`), that sharpen the question the narration opens. It must not repeat
  the first caption word for word.
- **The video window**: the scenes are 16:9 (1920×1080). Show them large: a `crop` of the
  important part (often 4:3 or square, around the subject) scaled to the full width, centred in
  the safe area. You may change the crop between sequences or move it slowly with
  `interpolate` to follow the action (reframing), but never so fast that it feels shaky.
- **Captions** below the window, above the bottom band (`<Captions>` defaults are right for most
  Shorts; colour key words with `colors` using the same colours the scenes use).
- Type is the long-form sizes × `S.shorts.typeMultiplier`; no text under the style's minimum size
  (`S.typography.scale.minimum`).
- The look and every rule of the project's style still apply (STACK.md §11 in the project), and
  never more than 3 flashes in a second.

## The source file contract

File: `promo/shorts/<id>/Short.tsx` (the id is given in your task). Line 1 is the header:

```tsx
// @short title="<what this Short is, a few words>" seconds=<total length in seconds>
```

- `seconds` is the Short's exact length (5–180). It must equal the sum of your sequences.
- One default-exported React component. Imports only from `react`, `remotion`, `@remotion/*`
  (fonts: the style's own faces through `FONT` from `@stack/style` first; a heavy display face
  the stack also carries, Anton, Bebas Neue, Archivo Black or Oswald, via
  `@remotion/google-fonts/<Name>` when a hook line needs one), `@stack/*`, `@studio/promo`, and the project's `shared/`
  folder (e.g. its cast components and palette, `../../../shared/...`). No `import()`, no
  `require`, no files outside the asset folder and `shared/`.
- Never edit scenes, shared files, the treatment or designs: a Short only reuses them.

`@studio/promo` (source: the studio's `runtime/promo.tsx`, read it for the exact props):

- `ProjectWindow {start, box?, crop?, fades?}` — the real scenes, live, from project time
  `start` (seconds) at this component's frame 0. `crop` is a box of the 1920×1080 frame,
  scaled to cover `box` (asset pixels).
- `Voice {start, end}` — the video's sound between those project times (the voiceover with the
  background music under it, as mixed in the studio), starting at frame 0.
- `Captions {start, end, top?, size?, colors?, keep?}` — word-by-word captions of the narration
  in that window, synced to frame 0 = `start`.
- `Canvas`, `SHORTS_SAFE`, `SHORTS_SAFE_BOX`, `usePromo()`.

Skeleton:

```tsx
// @short title="Why the net catches them" seconds=18.4
import React from 'react';
import {Sequence} from 'remotion';
import {Canvas, Captions, ProjectWindow, SHORTS_SAFE_BOX, Voice} from '@studio/promo';

const A = {start: 225.85, end: 244.25};

export default function Short() {
  return (
    <Canvas>
      <Sequence durationInFrames={Math.round((A.end - A.start) * 60)}>
        <ProjectWindow start={A.start} box={{x: 0, y: 600, w: 1080, h: 810}} crop={{x: 240, y: 0, w: 1440, h: 1080}} />
        <Voice start={A.start} end={A.end} />
        <Captions start={A.start} end={A.end} />
      </Sequence>
    </Canvas>
  );
}
```

(Use `useVideoConfig().fps` instead of a literal 60 when you compute frames.)

## Workflow

1. Choose the window(s) from the narration you were given; confirm exact word times with
   `promo-words <from> <to>`.
2. Write the file. Run `promo-check <id>` and fix every error.
3. Render 3–4 stills with `promo-still <id> <frame|seconds>s …` (the first frame, the hook, a
   middle frame, the last frame) and Read them. Check: the first frame is gripping, nothing
   important sits in the UI bands, captions are readable and not covering the subject, the crop
   frames the action. Fix and re-check at most twice; do not over-iterate.
4. Finish with a short answer: the window(s) you used and why, the suggested Short title (≤ 50
   characters) and 2–3 hashtags.
