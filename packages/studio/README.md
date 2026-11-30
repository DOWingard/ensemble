# Video Studio

A local, AI-native video editor for code-animated videos. You record a voiceover and open the
studio. Claude Code agents then build the video as code: one animated scene per narration beat,
on the animation stacks the channel's style allows, and, if you ask for it, sound effects on
background channels. You review scenes in a live player and comment on a scene, a point in the
frame, a region you draw or a sound. The agent edits the code, changed scenes re-render, and the
result exports as an MP4.

```
┌ File  Edit  Tools  [▸][⬡]   Studio · Assets · Mastering · Channelverse   project   status ┐
├────────────┬────────────────────────────────────────────┬─────────────────────────────────┤
│ Scenes     │ Viewer: live Remotion player               │ Agent chat                      │
│ (folders,  │   right-click = comment on a point         │ (Claude Code session,           │
│ placed or  │   lasso tool = comment on a drawn region   │  persistent, clearable)         │
│ not) and   ├────────────────────────────────────────────┴─────────────────────────────────┤
│ Audio      │ Arrangement: V1 scenes · A1 voiceover · A2… background channels · playhead   │
└────────────┴──────────────────────────────────────────────────────────────────────────────┘
```

## Requirements

Studio is the video editor of the Ensemble application and is started by it: the window picks the
port, passes the folders, the video style and the Channelverse of the active profile, and installs
the libraries below from pinned versions on first launch.

- **[Claude Code](https://claude.com/claude-code)**, installed and signed in. Agents run as
  `claude -p` subprocesses on your own sign-in. They never use `--bare` or an API key.
- **The animation stacks**, the packages beside this one: `../stack` (the math stack; Studio
  also uses its `scripts/voice-timings.mjs` aligner and its TypeScript configuration) and
  `../story` (the story stack). The server refuses to start while a required file of either is
  missing. See [Stacks and channels](#stacks-and-channels).
- **A video style**: the style tokens file of the active profile (read by the stack). Its
  `channel` group says what kind of channel the profile is, and so which stacks its videos use. A design specification is optional
  and is given to agents as reference.
- **House rules** (optional): your standing taste rules, one per line (`#` lines are comments),
  e.g. "signs carry text only, no numbers". The scene writers (and, in auto builds, the cast
  writer, the continuity auditor and the critic) apply every rule to every scene; a rule wins over
  a design that contradicts it. The file is read at every agent run, so a new line applies to the
  next build. A missing file is logged once and builds run without rules.
- **ffmpeg / ffprobe**: audio import, waveforms, frame captures, the MP4 export.
- **OpenAI Whisper CLI** (`whisper`): word-level transcription during builds.
- **Headless Chrome** (Remotion's pinned build): draws every frame, and runs the built-in
  synthesizer that makes sound effects.
- **Sound engines** (optional): the Python engine (numpy, scipy, pedalboard) is a download Ensemble
  installs when you ask for it (Settings › Sound engines); Pure Data is used when the system's
  `pd` is on the PATH; bubblewrap (`bwrap`) isolates engine jobs when it is allowed to make
  namespaces. Without them every sound is made with the built-in synthesizer. See
  `server/sfx/README.md`.
- Optional agent references, used when present (a warning is logged while they are missing): the
  stack's `docs/graphic-primitives.md`, appended to each project's STACK.md, and the craft guide
  `server/prompts/CRAFT.md`, given to designers, the cast writer, scene writers and the critic of
  auto builds.

## Run

Start Ensemble; Studio is its fourth tab. To run the server alone during development:

```bash
CHANNEL_STYLE=/path/to/style.json npm start   # http://127.0.0.1:5170
```

The server binds to `127.0.0.1` only and rejects requests whose Host or Origin is not local;
inside Ensemble it also requires the token the window was started with. The agent edits files on
your machine, so never expose the port.

### Models and effort

Each agent role has a model and a reasoning effort: director, designers, cast writer, scene
writers, critic, continuity auditor, chat edits, Shorts and thumbnails, style compiler, Channelverse
and sound designer. They are set under Home → Settings in Ensemble and kept in the application's
`settings.json`. A change applies to the next agent run, without a restart. Models are CLI aliases
(`haiku`, `sonnet`, `opus`, `fable`) or full model ids; the default for every role is `sonnet` at
`medium` (`opus` at `medium` when the server runs without a settings file). The director and the
designers decide what every scene shows and are most of an auto build's cost, so they are where a
stronger model matters. Before a build starts, the New project dialog shows an estimate for the
roles as set.

## Using it

1. **New project**: drop a voiceover, optionally add notes (an outline, the script, names to
   spell right, visual ideas), and press **Build project**.
   - **Quantitative** (checkbox; "Charts, numbers and maths only. Skips the treatment review."):
     one planner splits the narration into scenes and one writer per scene animates it with the
     stack's charts, numbers and derivations. Stages: prepare, transcribe, plan, align, write
     scenes, check, finalize. Every scene fades through black. It needs the math stack, so a
     channel without it cannot have a quantitative project.
   - **Auto** (the default): a director reasons over the whole recording and writes a treatment
     (thesis, one visual world and metaphor, a recurring cast, acts, 2–3 set pieces, and per scene
     its point, its register, its stack and its visual idea). The director chooses each scene's
     stack among those the channel allows. A math scene is **graphic** (storytelling:
     silhouette characters, props, sets, eased camera) or **mathematical** (charts, numbers with
     units, locked camera); a story scene is always graphic. One designer per act (acts run in
     parallel) then writes the complete animation of each scene of its act, in order in one
     session, so every scene inside an act opens on the picture the previous one ended on. A story
     scene's design also splits the beat's narration into lines, each spoken by a cast member or
     the narrator, and the scene's code moves the speaker's mouth on exactly those words. The build
     stops for your **review** (see below); after approval it builds the cast, writes the scenes
     from their designs, checks them, a critic reviews the cut (contact sheets plus a seam image of
     every cut inside an act) and fixes at most four scenes, and a **continuity audit** makes the
     final updates. The audit makes every object that appears in more than one scene (a character,
     a desk, a sign, a tie between two things), adjacent or not, the same object in each of them,
     and keeps every cut inside an act continuous (camera at the last key reached, positions,
     poses, end states of animations, drawing order, seeds). Its patches must keep each scene true
     to its design, the house rules and the scene contract; it also fixes house-rule breaks and
     on-screen text that differs from the design. It is one agent turn per act with no tools: the
     turn reads the act's code, the earlier scenes where its recurring objects first appear, its
     designs, the measured cuts and the frames of its cues, and answers with exact text patches.
     The studio applies them, checks the edited scenes and measures their cuts again; one
     follow-up turn may correct what failed, and a finding whose scenes fail the check or that
     leaves a cut worse than before is undone. Declared changes are kept: a cut-in or cut-out of
     at least 1.8×, a match cut, a change of register or dimension, or what the incoming design
     says changes. Its report is `.studio/build/audit.json` plus one note in the chat. One
     scene writer writes the scenes of an act (acts side by side; in a hybrid video one writer per
     stack of the act, and an act of more than six scenes is split between writers that follow
     each other): it writes them in order, copies everything that stays on screen across a cut
     from the code of the scene before it, looks at stills of every scene and checks each cut with
     `seam`. A scene such a writer leaves unwritten gets a writer of its own. Scenes cut inside an
     act and fade through black only between acts. Stages: prepare, transcribe, direct, align,
     design, review, cast, write scenes, check, critic, audit, finalize. A cast of up to 16 components (each member counts
     once per dimension it needs, each place once) has one writer. A larger one is built in parts:
     pass A builds the figures and crowds plus `shared/cast/util.tsx` (height unit, stroke
     weights, level of detail), then shards of at most 10 components build the rest in parallel,
     each importing pass A's constants (pass A's files are restored if a shard edits them) and
     owning its own sheet page. `.studio/build/state.json` records each shard; a retry re-runs
     only the shards that did not finish. The studio then assembles `shared/cast/index.ts` and
     `shared/world/index.ts` from the files' exports and doc comments. The cast stage also writes
     the look page (`scenes/kernel-look.tsx`, generated by the server from `shared/palette.ts` and
     the stack) and renders every kernel page to `.studio/kernel/<id>.png`; the critic Reads them
     as the reference for scale, line weight, level of detail and colour use, and scene writers are
     pointed at them before hand-building anything that is not in `shared/`.
   - **Reuse from the Channelverse** (auto): the director sees the characters, props, sets and
     places the profile's Channelverse holds and may reuse them instead of making new ones; the
     cast stage copies them into the project. See [Channelverse](#channelverse).
   - **Places** (auto): the director fixes the geometry of the world once, in `world.places` of
     treatment.json: each place where scenes happen (a street, an office floor, a city) has an
     id, a dimension, an extent (2D: `{x0, x1, groundY}` in world px; 3D: `{x, z, w, d}` in
     metres), named anchors, and for a generated 3D city a `City3D` generator (`seed`, `heights`,
     `block`, `street`, `clear`). The studio renders each place to
     `shared/world/<id>.anchors.ts` (re-rendered at approval and at the cast stage, restored if
     an agent edits it); the cast stage builds the place component (`shared/world/<id>.tsx` or
     `<id>.3d.tsx`) on those constants plus the `kernel-places` page. A design lists the places
     it is set in (`places`) and positions layers from their anchors; `check` rejects a scene set
     in a place that does not draw it with its component or builds its own `City3D` /
     `cityLayout` (rule `place-identity`). At review, an object drawn in two or more scenes but
     not in the cast is listed as a warning so you can add it to the cast before approving.
     Treatments without places keep the layout in the world rules.
   - **Visuals: 2D / 3D / Mixed** (auto only, and only on a channel that has the math stack;
     disabled while Quantitative is checked): how the math stack's graphic scenes are staged.
     **2D** is flat SVG under the 2D camera; **3D** stages every graphic scene as a WebGL world in
     metres (the stack's `Stage3D`, `Figure3D`, sets and props) under a moving 3D camera;
     **Mixed** lets the director choose per scene (`dimension` in treatment.json). Mathematical
     scenes are unaffected: they go 3D only when the maths is three-dimensional. Designs of 3D
     scenes place layers in metres and use `camera3d` keys (position, target, field of view); cast
     members seen in 3D scenes get a 3D variant (`shared/cast/<id>.3d.tsx`) built as the same
     character as the 2D one. Continuity rules are the same in both dimensions; a camera handover
     cannot cross a change of dimension and plays as a cut.
   - **Fill audio FX** (checkbox): "A sound designer adds ambience and effects that fit each
     scene, on background channels, while the scenes are written." The estimate then includes the
     sound designer. When the Python engine is not installed, the dialog offers to install it;
     without it the sounds use the built-in synthesizer only. See
     [Sound effects](#sound-effects).
   - The editor opens with the scenes in the scenes channel and the voiceover in the audio channel.
   - Clips render in the background, and the hourglass badge on a scene shows it is busy.
2. **Treatment review** (auto projects): until the designs are done the build card stays locked
   with the hourglass; then the editor opens in review mode and the build waits for you.
   - **Scene list**: the **Treatment** card at the top, then **Problems** (validation errors and
     warnings; click one to jump to its scene), then the acts with their scenes. Each scene shows
     its register (**G** graphic, **M** mathematical), a ★ on set pieces and a dot when its design
     has errors (red) or warnings (yellow).
   - **Viewer**: the card you picked. The treatment card holds the title, thesis, world and its
     rules, cast, acts, set pieces and palette. A design card holds the scene's row of the
     treatment (title, register, idea, transition), its narration with every cue phrase marked on
     its words, and the design: point, concept, shot, layers, camera keys (graphic scenes),
     timeline (each step shows when its cue is spoken), payoff, handover in/out, on-screen text
     and the self-check. **Listen** plays the scene's narration and highlights the spoken word.
   - **Editing**: click a field to edit it; Enter (Ctrl+Enter in long fields) saves, Esc cancels.
     Selects save on change; `+` and `×` add and remove list rows. Every save is validated by the
     server; a rejected edit stays open with the reasons under the field. Narration is read-only,
     and act membership is left to the director. Every validation problem is shown under the field
     it concerns (problems without a field sit at the top of the card; treatment problems about a
     scene link to that scene).
   - **Invalid designs**: a design file that is missing or does not validate is shown from its
     stored JSON in the same card and can be repaired field by field. An edit the server refuses
     only because of problems elsewhere in the file is kept in the browser ("Not saved yet", with
     **Discard my edits**) and saved together with the edit that makes the design valid. **Ask the
     director to fix it** puts the request in the chat instead.
   - **Arrangement**: one block per scene, filled for a graphic scene and outlined for a
     mathematical one, each with its letter (G or M); the acts as labelled bands over the
     waveform; and a marker at every scene boundary: a black gap under a small arrow for a fade
     (act starts), a line for a cut, a double line for a match cut, a dashed line for a camera
     handover.
   - **Chat**: the agent is the director (a banner says so). It edits `treatment.json` and
     `design/`, never scene code; its edits show up in the cards immediately, without disturbing a
     field you are editing. Right-click a scene in the list or the arrangement to comment on its
     design; the comment goes out as a reference to the scene, which the server resolves to
     `design/sNN.json` while the build waits for review. The agent has no sound tools until the
     treatment is reviewed.
   - **Approve & build scenes** (top bar) is enabled once no errors remain; otherwise it shows the
     problem count. It asks for confirmation inline, then resumes the build.
   - Opening a project that waits for review (also after a restart) lands in review mode.
   - After approval the editor is **not** locked: a build pill in the top bar shows the stage and
     progress, the viewer pages through the kernel pages once they are rendered (the cast sheet,
     at most eight members a page, and the look page: palette meanings, line weights, the figure
     height unit and, with 3D scenes, the palette as fills under the light rig). The pages sit in
     their own **Kernel** group, and scenes still being written appear under **Being written**
     (and in the arrangement) with the hourglass. Finished scenes can be viewed and commented on
     while the rest build; the critic's summary and the audit's table arrive in the chat.
     Narration and the number of scenes are fixed by the recording.
3. **Review the scenes**: click a scene in the sidebar or the channel to play it. **Scene** focus
   loops one scene; **Full** plays the whole video. The playhead keeps the current scene
   highlighted in both places.
   - Playback runs through one video element that holds the rendered clips and the voiceover on a
     single timeline, so picture and sound cannot drift apart and a busy page does not freeze the
     picture. A scene without a current clip (changed, queued, rendering, failed, or being edited
     by the agent) runs its live code over that span while the clock and the voiceover keep going;
     it switches to the clip when the new render finishes, without stopping playback. If the
     browser cannot play the media at all, the viewer plays live code for the rest of the session.
   - Paused, scrubbing or stepping, every scene runs its live code. Comments read that live code,
     so pointing at something works the same whether the clip played rendered or live.
   - Scenes can be filed in folders of the scene list; see [Scene folders](#scene-folders).
4. **Comment**:
   - Right-click a scene in the sidebar or the channel, a point in the video, or draw a loop with
     the selection tool (`L`).
   - Type in the overlay and press Enter.
   - The agent gets the scene's source file, the exact frame and time, the position or region,
     the components under the cursor (read from the live React tree), and a frame capture with the
     spot marked.
   - Sounds are commented on the same way: **Add sound to this scene…** on a scene, **Add a sound
     for this moment…** on the voiceover lane, **Generate a sound at the playhead…** on the empty
     part of a background lane, **Change or remix this sound…** on a generated clip or sample, and
     **Ask about this sound…** on any other clip. The comment goes out with a reference to the
     sound or the moment, and the chat agent answers with its sound tools.
   - **Attach to chat** collects several references into one message.
   - **Images**: paste a picture (a screenshot, a sketch, a reference) into the chat or into a
     comment card, or drop image files onto the chat, to send it with the message; up to 8 per
     message, PNG, JPEG, GIF or WebP, 10 MB each. The agent looks at each one before it answers.
     This works in every chat: the project's, the director's during a review and the
     Channelverse's. The images are kept with the project in `.studio/attachments/`.
   - **Keywords**: type `/` at the start of a word in the chat, a comment or the new-project
     notes to pick a keyword (↑/↓, Enter or Tab inserts, Esc closes). A keyword adds a standing
     instruction to the message, e.g. `/graphic` or `/mathematical` to redo a scene in that
     register, `/3d` or `/2d` to restage it, `/story` or `/math` to move it to that stack.
     Keywords are Markdown files in the profile's keywords folder (`keywords/<name>.md`;
     frontmatter `name`, `description`, and optionally a `scope` list of `chat`, `comment`,
     `director`, `notes`, the `stacks` the instruction needs, a display `label` and a server
     `action`; the body is the instruction) and reload when they change. A keyword that names
     stacks exists only where the channel allows all of them. An unknown `/word` is sent as plain
     text. Studio also ships built-in keywords (`keywords/builtin/` of this package), which every
     profile has and a profile file of the same name cannot replace: `/audioFX` makes one new
     sound effect on an empty background channel of its own (see
     [Sound effects](#sound-effects)).
5. **Audio** (the **Audio** tab in the sidebar, next to **Scenes**, and the lanes under the
   arrangement): the voiceover, any number of background channels holding clips of the project's
   own audio files, ducking, per-channel and master effects on the **Mastering** tab, and one
   project mix that every export plays. See [Audio](#audio).
6. **Iterate**: the agent's edits appear in the player about a second later through hot reload.
   - Changed scenes are type-checked and re-rendered.
   - Every agent turn is recorded in the project's history, and **Edit → Undo last change** takes
     it back. Repeated undos walk back through agent changes but stop at the finished build.
   - **New session** in the chat clears the agent's context.
   - **Saving**: a new project is not saved until you save it. The top bar says **Not saved** for
     such a project and **Unsaved changes** for a saved one that has changed since.
     - **File → Save** (Ctrl+S) makes the project as it is now its saved state. The first save
       asks for the project's name. While the agent or a build is still working, what it changes
       from there on counts as unsaved until you save again; a build that finishes in a saved
       project is kept as part of it. A save also writes the project's new or changed characters,
       props, sets and places back to the Channelverse (see
       [Write-back on Save](#write-back-on-save)).
     - Starting a new project, opening another one, **File → Close project**, a Rekord export that
       takes the window and closing Ensemble all ask first when the open project has unsaved
       work: **Save project**, **Discard unsaved changes** or **Cancel**.
     - Discarding a project that was never saved stops its build and deletes it with everything
       made in it; files already exported stay. Discarding in a saved project returns its files,
       its stored audio and its arrangement (which scene plays where, the audio mix, the scene
       folders) to the last save, once its build has finished. **Edit → Undo last change** takes
       a discard back.
     - Unsaved work is on disk all along, so it survives a crash: the project is still unsaved
       at the next start, and **File → Open project…** lists it marked **Not saved**.
     - **File → Save as…** (Ctrl+Shift+S) copies the whole project as it is now, history included,
       under a new name and continues in the copy; the original returns to its last save. Clips,
       the voiceover, thumbnails and the stored audio files are hard-linked rather than
       duplicated, and the clips stay current in the copy (the render cache key does not depend
       on the project's name or folder). Exports and other render caches are left behind and
       rebuilt on demand, and so are a pending voiceover replacement's backup and any write-backs
       to the Channelverse still waiting (they belong to the original); the copy starts a new
       agent chat.
7. **Export**:
   - **File → Export MP4** builds the finished video from the scene clips, so it does not render
     the scenes again. Stale clips are rendered first. Each beat's clip is then cut to its beat,
     given its fades (scene fades and the V1 fade where it reaches the clip) and encoded once
     (H.264, CRF 16). The segments are joined without re-encoding and muxed with the project mix
     (see [The export mix](#the-export-mix)).
   - A finished export also becomes the project's episode in the Channelverse, whichever folder
     the MP4 went to (see [Episodes](#episodes)).
   - Encoded segments are cached in `.studio/export/segments/` under the clip, the beat length,
     the fades and the encoder build. A re-export encodes only the beats that changed, and each
     export deletes the segments it did not use. An empty beat is rendered from the full
     composition (its "no scene placed" card). If ffmpeg's assembly fails, the export renders the
     whole video in the browser instead, muxes the same mix under it and logs why.
   - Exports run on the server. The menu returns at once; the **Exporting** chip at the top right
     shows the stage and, for the MP4, the share of frames encoded. It also comes back after a
     page reload, and a toast reports the result when the export ends. One export runs per project
     at a time.
8. **Shorts and thumbnails** (the **Assets** tab):
   - **Generate Short** starts one agent that writes one vertical Short (1080×1920, 5–180 s,
     usually 15–45 s): a hook in the first seconds, the real scenes reframed into the 9:16 frame,
     the voiceover and burned-in captions. **Generate 3 thumbnails** writes three distinct
     variants (1920×1080 masters, uploaded as 1280×720 JPGs under 2 MB) for YouTube's three-way
     Test & Compare. The optional line under each button gives the agent a direction.
   - The agent reads a best-practice guide for its kind before writing:
     `server/prompts/promo/SHORTS.md` and `server/prompts/promo/THUMBNAILS.md`. Edit these to
     change what it aims for. Each job also gets the treatment, the cast, the narration with
     times and the project's existing assets.
   - Assets are code, like scenes: `promo/shorts/shNN/Short.tsx` (header
     `// @short title="…" seconds=N`) and `promo/thumbnails/thNN/Thumbnail.tsx` (header
     `// @thumbnail title="…"`). They import `@studio/promo`: `ProjectWindow` plays the video's
     scenes live from a project time, cropped into any box; `ProjectFrame` freezes one frame;
     `Voice` plays the video's sound between two project times (the voiceover with the
     background audio under it, mixed as in the studio); `Captions` draws word-timed captions;
     `SHORTS_SAFE` marks the Shorts UI bands to keep clear. They never change scene clips or their
     render cache. A change to the mix makes a Short's render stale.
   - The viewer previews the selected asset live and hot-reloads its source. Right-click and the
     selection tool (`L`) comment on it exactly as in the Studio tab; the agent gets the asset's
     file, frame, position or region, the components there and a marked capture. Right-click an
     asset in the list, or use **Comment**, to comment on the whole asset.
   - Each generated or edited asset is checked, recorded in the history and rendered: Shorts to
     `exports/promo/<id>.mp4`, thumbnails to `exports/promo/<id>.jpg` plus the PNG master.
     **Download** saves the current render; **Render** re-renders it.

Keyboard:

| Key | Action |
|---|---|
| Space | play / pause |
| ← / → | step ±1 frame (Shift: ±1 s) |
| ↑ / ↓ | previous / next scene (Assets tab: previous / next asset) |
| V / L | pointer / selection tool |
| Tab | switch between the Studio and Mastering tabs |
| Esc | cancel |
| / | focus the chat |
| Ctrl+Z (on the audio lanes) | undo the last mix change |
| F2 / Del | rename / delete the selected folder or sample |

Keys typed into a field, a dialog or a menu stay there. Without an open project only the
Channelverse tab has shortcuts.

## Tabs

The top bar switches between four tabs:

- **Studio**: the long-form video (scene list, viewer, arrangement and chat).
- **Assets**: what this project made. The list shows the characters, props and sets the project
  made that the Channelverse does not hold unchanged, then its Shorts and thumbnails. Each
  character, prop or set row says where it stands: "Goes to the Channelverse on Save", "Changed
  here; Save updates the Channelverse", "Stays in this project: <reason>" or "In the
  Channelverse" (with "· newer version there" when the Channelverse has moved on). Its menu has
  **Show in the Channelverse** and the Save that adds or updates it. The viewer shows the still,
  category, stack, state, description and the scenes that use it.
- **Mastering**: every audio channel and the master bus (see [Mastering](#mastering)).
- **Channelverse**: the cast, props, sets and places the channel's videos share (see
  [Channelverse](#channelverse)).

Assets and Mastering need an open project whose designs are approved; the Channelverse works with
no project open. **Tab** switches between Studio and Mastering: not with Shift, not while a
comment card is open and not without a project, and a held-down Tab does not repeat. Mastering
keeps the player running and switches it to **Full** focus, and puts the previous focus back when
you leave; Assets and the Channelverse pause playback. On Mastering the chat column can be folded
away; the choice is remembered per browser.

## Scene folders

The scene list can file scenes in folders. Folders are a view only: they are stored in
`project.json` (`sceneFolders`: the folders with their parents, and which folder each scene is
in), the scene files stay flat in `scenes/`, and nothing an agent or a render reads depends on
them. **New folder** makes one; the **Folders** section lists them above the unfiled groups
(**In timeline**, **Kernel**, **Being written**, **Library**). Drag scenes onto a folder to file
them, or onto the Folders heading to unfile them; the scene menu also has **Move to folder**. A
folder's menu has **New folder** (inside it), **Rename** (F2) and **Delete folder** (Del), which
moves its contents up one level. Kernel pages are never filed. Folders are saved and discarded
with the project.

Limits: names up to 60 characters, folders nested 6 deep, 200 folders. The page changes them with
`POST /api/projects/:id/scene-folders`: up to 50 operations (`create`, `rename`, `move-folder`,
`delete`, `move-scenes`) applied in order, all or none; a `create` may carry a `$ref` that later
operations of the same request use as the new folder's id.

## Audio

### Channels and clips

A project's mix is kept in `project.json` (format 2). Its channels:

- **A1 Voiceover** plays the project's voiceover file and holds no clips.
- **Background channels** (A2, A3, …, all named "Background", at most 16) hold clips of the
  project's stored samples at explicit times. Clips may overlap and then both sound. A channel id
  is never reused, so a reference to a channel cannot land on another one.

Each channel header has a tag, a mute, an **FX** chip that opens the channel on the Mastering tab,
and three vertical faders: **Vol** (0 dB at the top down to −∞ at the bottom; halfway is −12 dB),
**In** and **Out** (fades of 0–5 s over the whole video: the fade-out reaches silence exactly at
the end of the video). Volume starts at 0 dB, the fades at 0 s. Drag them, use the arrow keys
(Shift for bigger steps), or double-click to reset. The waveforms are drawn with the resulting
gain, and changes are heard at once during playback and saved to the project. The **V1 Scenes**
header has two more faders, **In** and **Out** (0–5 s): the whole video fades in from black at the
start of the first scene and out to black at the end of the last.

A clip plays a part of its sample from its start time, with its own gain (up to +12 dB) and fades.
A selected clip shows its inspector (gain in dB, fades, follow its scene, **Delete**); the
clip's menu has **Follow its scene** and **Delete clip**. A new clip of
at most 30 s is anchored to the beat it starts in and moves with that beat when a new voiceover
moves the beats; clips without an anchor stay where they are on the timeline. A channel holds at most 2000 clips. **Ctrl+Z** on the lanes undoes
mix changes (up to 100); Save, Discard and a re-time by the studio cut that history.

### Project samples and the audio library

A project's audio files are its own: WAV at 48 kHz, one or two channels, in real folders under
`audio/` (generated sound effects go to `audio/sfx/`). Imports are converted to that format with
ffmpeg. The registry is `.studio/audio/index.json`; each sample records whether it was imported,
taken from the library or generated (generated ones keep the code they were made from). Samples
are outside the file history and keep their own journal: a file deleted or replaced since the last
save goes to `.studio/audio/trash/`, Save empties it, and Discard puts back exactly the files and
folders of the last save. Limits: 1 GiB per file, 20 files per import, 7200 s per sample, 5000
samples, 500 folders nested 6 deep.

The sidebar's **Audio** tab has two sections. The project section ("Audio files stored in this
project: imports and generated effects") has **Import audio…**, drops, **New folder**, **Rename**
and **Delete**. The library section holds files for every project (`library/audio/`, or
`STUDIO_AUDIO_LIBRARY_DIR`); a file already in the library is not stored twice. Dragging a library
file into the project, or **Add to this project**, copies it in; **Delete from the library**
removes it. Drag a sample onto a background lane, or use **Add at the playhead** (an existing
background channel or **New channel**), to place it. A click on the add-channel row adds an empty
channel; a drop there makes a new channel with the clip at the drop time.

### Ducking

**Ducking** (the button beside the A1 tag) lowers the sum of the background channels while the
voiceover speaks, keyed by the voiceover as recorded, before its effects and fader. The panel has:

- **Depth**: Off (the default; nothing is processed) up to ∞ dB (silence); halfway is 12 dB.
- **Thresh** (−70 … 0 dBFS, default −40): the voiceover level that starts ducking.
- **Attack** (0–500 ms), **Hold** (0–2 s: stay down through pauses this short) and **Release**
  (0–5 s).
- **Curve**: **Linear** ramps take exactly the attack/release time; **Exponential** ramps cover
  99 % of the way in that time, fast first and then settling.
- **Spectral**: dips only the frequencies the voiceover is using (third-octave bands within 30 dB
  of its loudest band) instead of the whole signal, so bass and air in the background stay. Its
  21.3 ms analysis delay is compensated, so the background stays in sync with the voice and the
  picture.

The small curve shows the gain around one phrase at the current settings. The drawn duck curve
follows the voiceover's envelope (`.studio/a1-envelope.json`); spectral ducking is not drawn.

### Mastering

The **Mastering** tab shows every channel as a lane with its strip: a meter (−60 … 0 dBFS, 1 s
peak hold) and a chip per effect with its on/off dot. The selected strip's effect rack comes from `@ensemble/fx` (EQ 8, Gate, Glue Comp, Saturator, Limiter; up to 16 devices
per chain, with groups one level deep). The master strip shows the output level, the most the
safety limiter has reduced since playback started, and **Measure**, which renders the whole mix
as the export will and shows its loudness and peak ("−16.2 LUFS · peak −1.0 dB", plus how much it
was limited). The tab has its own ruler, zoom and playhead, and clips can be edited there as on
the Studio tab.

Signal path, the same in the viewer (WebAudio and an AudioWorklet) and the export (PCM in Node):
clips → channel effects → channel fader → background sum → ducker → summed with the voiceover
(effects, fader) → master effects → safety limiter (−1 dBFS ceiling; always on).

### The export mix

The project mix is one lossless file (`.studio/preview/mix-<key>/mix.flac`, with its measured
loudness, peak and limiting in `mix.json`), made on demand and cached under a key of the mix plan
and the voiceover file, so any change to a channel, a clip, an effect, ducking or the video length
makes a new one. The MP4 export and Shorts both play it, so they carry every channel as the studio
plays it. A mono voiceover plays on both channels at full level, as in the viewer. Clips whose
samples are missing are left out and the export says so; when the limiter took off more than
0.1 dB the export says by how much.

Audio routes, under `/api/projects/:id`: `GET audio`, `POST audio/samples` (upload),
`POST audio/samples/from-library`, `PATCH`/`DELETE audio/samples/:sampleId`,
`GET audio/samples/:sampleId/file`, `POST`/`PATCH`/`DELETE audio/folders`, `POST audio/ops` (mix
operations: `channel.add`, `channel.remove`, `channel.set`, `fx.set`, `clip.place`, `clip.set`,
`clip.remove`, `duck.set`, `video.set`), `POST audio/undo`, `GET audio/pcm/:sampleId`,
`GET audio/peaks/:sampleId`, `GET preview/a1-envelope`, `GET preview/mix`. The library:
`GET`/`POST /api/audio-library`, `DELETE /api/audio-library/:itemId`,
`GET /api/audio-library/:itemId/file`.

## Sound effects

Agents make sounds by writing code that an engine renders: the built-in synthesizer (Tone.js in a
page of the render browser), the Python engine (numpy, scipy, pedalboard) once installed, and Pure
Data when the system has it. Every sound is measured, checked (silence, clipping, DC, clicks at the
start and end, stereo that cancels in mono, true peak, the voice band when it plays under speech)
and stored at a level relative to the voiceover before it is placed. The engines, their contracts,
the sandbox and how engines are installed are described in `server/sfx/README.md`.

The agents reach the sound tools over MCP: the server serves `/mcp` beside `/api` (Streamable
HTTP, stateless), and each agent launch gets its own bearer token in its environment. The tools
are `sfx_engines`, `sfx_context`, `sfx_render` (a draft with its measurements and checks, held in
memory), `sfx_keep`, `sfx_place` (on a channel id, `"new"` or `"auto"`, at a time or lined up with
a picture event), `sfx_change`, `sfx_remove` and `sfx_list`. Every write goes through the same mix
operations as the page.

- **The chat agent** of a project has them (not while a treatment waits for review, and not the
  Channelverse's agent), with up to 40 renders and 40 clips per turn.
- **`/audioFX`** (built-in keyword, chat and comments): before the turn the server makes sure there
  is an empty background channel for it, tells the agent to place the sound there and nowhere else,
  and removes the channel after the turn if it made it and it stayed empty.
- **Fill audio FX**: the sound-designer stage. Started by the New project checkbox, it runs beside
  the build from the cast stage (auto) or the write stage (quantitative), one sound-designer turn
  per scene (a failed turn is tried once more). Each turn may place sounds only inside its scene's
  window, may change only its own clips, and has up to 12 renders and 8 clips. A run of
  consecutive scenes in one place gets one ambience bed (at most 170 s), and a later run of the
  same place reuses it. What a scene's sounds were made from (narration, design, bed, and in a
  project voiced from a stage play the play's moments in the scene) is hashed, not where the scene
  starts, so a re-timed scene keeps its sounds and an unchanged scene is not designed again. The build's last step waits for the stage. **Tools → Fill audio FX for all
  scenes** and **Stop filling audio FX**, and **Fill audio FX for this scene** on a scene of the
  list, run it later; it is refused while a build or a voiceover replacement runs. A chat note
  sums up what it did.

Routes: `GET /api/sfx/engines`, `POST /api/sfx/engines/:id/install`, `GET /api/projects/:id/sound`,
`POST /api/projects/:id/sound/run` (`{scenes?, replace?}`), `POST /api/projects/:id/sound/stop`.

## Channelverse

The Channelverse is the profile's shared cast: characters, props, sets and places that every
video of the channel may use. It is a folder (`STUDIO_VERSE_DIR`, default `verse/` beside the
studio; Ensemble passes the profile's `verse` folder) laid out like a project: entries live under
`shared/` as they do in a project, and `scenes/` holds one generated page per entry and variant
(`m-<id>`, `m-<id>-3d`, `p-<id>`) that shows it alone. The page reaches it as the reserved project
id `verse`; it is never listed, saved, built or exported, and it is drawn with the profile's
current style. Its changes are recorded in its own history (**Undo last Channelverse change**).

`registry.json` (`{version: 1, entries}`) is derived from the files and kept in step with them.
Each entry has an id, a category (`characters`, `props`, `sets`), a stack, a form, a kind, its
variants, a description (up to 300 characters), a version (a hash of its files and what they
import), its files, a status (`active` or `retired`), where it was made (`kernel`, `verse` or a
project id) and a short history. A character may also carry a `voice`
(`{provider: 'fish', id, title}`: the Fish Audio voice its lines are spoken with). The voice is
declared, never read from the files: it is set through the voice route (Scribe links it when a
stage play's character matches the entry) or by a build from a stage play, survives every sync,
new version, missing and returning files, and is shown nowhere else yet. Only one writer works in
the Channelverse at a time: its chat turn, the kernel build, or a build adding the characters of
its stage play; while one works, the others, edits, voice links and undo are refused as busy.

**The tab** shows the entries as cards with filters (category, stack, status, and only what the
open project holds). An entry's view plays its page live and shows its variants, description, category,
kind, the videos that use it and its versions; comments there go to the Channelverse's own chat
agent (role `channelverse`). A card's menu has **Open**, **Attach to chat**, **Render still
again**, **Copy into <project>** and **Retire** / **Make active**. An entry can be used only by a
project whose channel allows its stack.

**Reuse in builds.** When a build starts, the Channelverse is pinned into the project
(`.studio/verse-pin/`: the files of every active entry that is whole and matches its registered
version, a registry of those entries, and `pin.json`). Every reader of the build uses the pin, so
an edit made in the Channelverse meanwhile cannot change a build half way; a retry keeps the pin of
the build it continues, and a Channelverse that cannot be read gives an empty pin. The director
gets an inventory of the pinned entries and marks the cast members and places it reuses; the
treatment records the version each came from, and a new thing may not take an id the Channelverse
already holds. The cast stage copies the reused files in and records their hashes in
`.studio/verse-base.json`; while the build runs, `check` fails a reused copy that changed (rule
`verse-identity`). **Copy into <project>** (or `studio verse use <id>`) copies an entry into a
project outside a build.

<a id="write-back-on-save"></a>**Write-back on Save.** Saving a project offers its characters,
props, sets and places to the Channelverse, file by file against the hashes it copied or last
wrote: a new entry is added, an entry changed here updates the Channelverse's (replacing a newer
Channelverse version is reported), and an entry is skipped with the reason when it imports other
files of the project or when the Channelverse holds a different thing under the same id. Nothing is
ever deleted from the Channelverse. When the Channelverse is busy, the write-back waits in the
project's `.studio/verse-outbox/` and is delivered later (after a chat turn, at the end of the
kernel build); a save made while the project's build or agent still runs only notes it as
pending. A toast reports the result ("Channelverse: added …; updated …").

**The kernel build** fills the Channelverse from the style's specification sheet. It starts when
the application adopts a compiled style, or by hand. One planning run lists the characters, props
and sets the sheet names as recurring; then each gets its own agent run in the Channelverse
folder, one after the other, and is checked, registered and recorded. An entry that fails leaves
no trace, and entries the Channelverse already has are never rewritten. The job's state is in
`<verse>/.studio/kernel-build.json`, so it can be stopped, resumed and carried on after a restart
(a job a restart cut short is marked interrupted). It is refused until a style is adopted, without
the `claude` CLI, and while the chat is busy. The tab shows it in a strip with **Stop**,
**Resume** and **Retry**.

### Episodes

Every finished MP4 export becomes an episode of the profile's Channelverse: a copy of the video
kept with what it was made of. There is one episode per project, keyed by the project id; a later
export of the project replaces it. The tab's **Episodes** view (the switch beside **Entries**)
lists them newest first, each with its poster, title, date and length. An opened episode plays its
video and shows the Channelverse entries the video uses (each opens that entry; one that has left
the Channelverse is shown as no longer there), the script of the stage play it was made from when
it was made from one, where its file is (**Show in folder**) and **Delete**, which asks first and
removes only the Channelverse's copy: the exported MP4 and the project stay. The list updates
when an export finishes while the tab is open. Deleting a project does not delete its episode.

```
<verse>/episodes/<project id>/
  episode.json   the record (below)
  video.mp4      the exported video
  poster.jpg     a frame a third of the way in, 640 wide (absent when none could be taken)
  play.md        the script of the stage play (only for a project that holds one)
```

`episode.json` is `{version: 1, projectId, title, exportedAt, exportPath, video: {file, bytes,
duration, width, height, fps}, poster, links, play}`. `video` is read from the exported file
itself (the project's own figures stand in when it cannot be probed). `links` are the entries the
video uses, each `{id, category, stack, form, kind?, description, version, origin}`: enough to
name the entry after it has left the Channelverse; `origin` is `taken` (the project took it from
the Channelverse) or `given` (the project made it and a Save gave it). `play` is null for a video
made from an ordinary script, else `{title, script}` with `script` null when the project holds
the play without its text.

**Which entries a video uses.** An entry is linked when both hold: a scene placed in the scenes
channel reaches one of the entry's files through its imports, and the project holds the entry in
common with the Channelverse by its own record (`.studio/verse-base.json`: it took the entry, in
a build or by **Copy into <project>**, or a Save gave it). A scene that is in the library but not
placed counts for nothing, and neither does an entry the build was allowed to reuse (the pin) but
no placed scene draws. A character, prop or set the project made and no Save has given yet is not
a Channelverse entry at the time of the export, so it is not linked; exporting again after a Save
links it.

**Storing.** The episode is stored after the export has finished and its result is out, so it can
neither fail the export nor hold it back. It is written in a folder of a temporary name beside
its place and moved in whole: the earlier episode is set aside, the new one renamed in, the old
one removed. A store that fails or is interrupted leaves the earlier episode as it was and no
half-written one, and what a run that died left behind is cleared the next time (an episode it
had set aside is put back). The video shares the export's blocks where the filesystem can
(a reflink copy), and is copied otherwise, after a check that the filesystem has room for it and
64 MB more; without room nothing is copied. When the episode cannot be stored the export is still
a success: a toast says "The MP4 was exported, but it could not be added to the Channelverse's
episodes: …" and the failure is logged (`export.episode`, `episodes`). Exporting again retries.

**What leaves them alone.** `episodes/` is no part of the Channelverse's history: an undo never
takes an episode back, and no video is read to be compared or copied into the history. The
registry, the pages and the pin are derived from the entry folders only, the kernel build's
take-back of a failed entry skips the folder, and the Channelverse's agents may read it and never
edit it. (A top-level `episodes/` folder is left out of every project's history, as `exports/`
and `renders/` are.)

Routes, under `/api` and behind the same access lock as every other route:

- `GET /verse/episodes` → `{episodes}`, newest first. Each is `{id, title, exportedAt, exportPath,
  file, bytes, duration, width, height, fps, videoUrl, posterUrl, links, play, projectExists}`;
  a link carries `present` and `status` as the Channelverse holds the entry now, and `play` is
  `{title, script: boolean}` or null.
- `GET /verse/episodes/:id` → `{episode, script}`: one episode, with the text of its script
  (null when it has none).
- `GET /verse/episodes/:id/video` (with range requests, so the player can seek) and
  `GET /verse/episodes/:id/poster`.
- `POST /verse/episodes/:id/reveal` shows the video in the file manager (needs the Ensemble
  application). `DELETE /verse/episodes/:id` → `{episodes}`: what is left.

An id that is no project id is 400, an episode that is not there 404. A change to the episodes
reaches every open page as an `episodes` event.

### Routes

Under `/api`: `GET /verse`, `GET /verse/search` (`q`, `category`, `stack`, `project`),
`GET /verse/entries/:id`, `PATCH /verse/entries/:id` (status, description, category, kind),
`POST /verse/entries/:id/describe` (Channelverse only), `POST /verse/entries/:id/use`,
`POST /verse/kernel-build` (`sheet`, `comments`, `reason`; answers 202), `GET /verse/kernel-build`,
`POST /verse/kernel-build/stop`, `POST /verse/kernel-build/resume`.

- `GET /verse/characters` → `{characters: [{id, stack, description, status, voice}]}`: the active
  characters whose files are there, on a stack the profile's channel allows, in the order the
  channel prefers its stacks, then by id (`voice` is null when none is set). It brings the
  registry in line with the files first, as the tab does. A stage play's character is the first
  of them whose id has its name key (letters and digits only, accents dropped, lower case:
  `Dr. Okafor` matches `dr-okafor` and `drOkafor`; `shared/stageplay.ts` `nameKey`).
- `PUT /verse/entries/:id/voice` with `{voice: {provider: 'fish', id, title} | null}` (null clears
  it) → `{ok: true}`, as one step of the Channelverse's history that undo takes back. 404 for an
  unknown id; 409 `{code: 'busy'}` while another writer works there; 400 for an entry that is no
  character, a malformed id, an unknown field, or a voice whose id is not `^[A-Za-z0-9_-]{1,64}$`
  or whose title is longer than 120 characters.

## Stage plays

A voiceover can be voiced from a stage play written in Scribe: the play is generated into a Rekord
recording, and when that recording is exported to Studio the play travels with it.
`POST /api/projects/from-export` takes it as `stageplay` (format `ensemble-stageplay`, version 1:
the title, the cast with each member's name key and number of lines, the scenes with their
setting, what is on stage at rise and every speech, direction and transition with its seconds on
the generated recording, and `voices`, the Fish Audio voice of each character by name key). It is
checked before anything is made: an object of that format and version, with `scenes` and `cast`
lists, at most 4 MB as JSON. One that fails is refused with 400 `{code: 'bad-stageplay'}` and no
project, so the export can be sent again without it. A good one is written to
`<project>/stageplay.json` when the project is made. A project without that file is built exactly
as any other; every prompt is the same as without this feature.

The play's script (the text it was written as in Scribe) travels with it as `stageplayText`: text,
not empty, at most 1 MB. It comes only with a play, and one that fails is refused with 400
`{code: 'bad-stageplay-text'}` and no project, so the export can be sent again with the play and
without the script. A good one is written to `<project>/stageplay.md`. No build reads it: it is
kept so the video's [episode](#episodes) can show the script it was made from, read-only. A
project handed over without it has an episode that names the play and holds no script.

**The first step of the build** (before the Channelverse is pinned, shown as "Adding N new
characters to the Channelverse"): the play's cast is matched against the Channelverse characters
by name key. Every member who speaks and has no match gets an entry, written by one Channelverse
entry agent each, the way the kernel build writes its entries, from a plan made here: category
`characters`, the channel's lead stack, the form, kind and variant the planner gives a character
there, the cast description, and a brief of at most 4,000 characters from the description and what
the play shows of the character (the settings and at-rise texts that name them, the directions
that refer to them or make them enter or leave, the directions inside their own speeches). Its id
is the name spelled in the stack's id grammar (`dr-okafor` on the math stack, `drOkafor` on the
story stack) so it matches the name again, or `character-<n>` (`character<n>` where the grammar
has no dash) when the name cannot be spelled so or the id is taken; it records the project as
where it was made. Then the play's voice of every matched or made character is set on its entry
(the play's voice wins: it is the voice the recording was made with), as one step of history.

What the step did is kept in `project.json` under `build.stageplay` (`created`: name key → entry
id; `failed`; `voiced`; `writing`; `done`), so a retry neither makes a character twice nor tries
again one it gave up on, and finds an entry with a numbered id through it. A character that cannot
be made (its agent fails twice, the channel's lead stack keeps no Channelverse assets, another
writer works in the Channelverse) is logged and left to the build's own cast; the build goes on.
Cancelling the build takes the entry being written back and stops. A run cut short by a restart
leaves the entry it was writing half done; the next run takes it back to the step of history
before it (when nothing was recorded since) and writes it again. Builds of several projects take
turns, so two projects voiced from one play do not both make its characters.

**What the agents are told.** The play is laid on the recording: each line is matched word by word
to the transcript (for the director) or the voice timings (for the designers) and takes those
seconds; a direction, a transition or a scene change keeps its share of the gap between the lines
around it. When no line matches, the generated times are used and the prompt says so. The director
gets the whole play as timed text after the Channelverse inventory, with the Channelverse id of
each of its characters the pin holds ("reuse these; do not invent replacements"). Each act
designer gets what the play shows while its act plays, by scene of the act and seconds from that
scene's start, and which of the treatment's cast the play's characters are.

The sound designer (Fill audio FX) gets, in each scene's message, the play's moments that start in
that scene, laid on the voice timings, in the play's order and at seconds on the project timeline
(the clock of its window and of `sfx_context`): the play scene that begins there with its time,
setting and at-rise (or the one under way, with its setting), who speaks each line when,
directions, cues, pauses (`[beat]` to `[silence]` and plain `[~3s]` holds) and transitions.
`SOUND` and `MUSIC` cues that begin in the scene are marked "make it"; what began in an earlier
scene and still runs is marked as under way. Its system prompt then ends with a short section on
what this obliges: a sound the play asks for is made at its time, settings and directions shape
the ambience and effects, a pause stays free of spot cues, and nothing is invented against the
play. A scene's budget is raised to the number of sounds its part of the play asks for (at most
8), and that part (with its seconds from the scene's start) is in the scene's hash, so editing
the play designs those scenes again while a scene that only moves keeps its sounds. Each scene's
part is capped at 6000 characters (a cut is logged). When the play cannot be read or cannot be
laid on the voice timings (no line matches, or it is too long to match word by word), the stage
logs a warning and runs as for any other project; the director and the designers would still get
it with its generated times, the sound designer does not.

Each scene writer (auto and quantitative builds, and the writers of a voiceover replacement) gets,
after its words table, the play's moments of its scene, owned by the same rule as the sound
designer's, at frames of the scene counted as the words table counts them: the play scene that
begins there (or the setting under way), each line with its speaker and parenthetical, directions
with entrances and exits, lights, projection and set cues, sound cues (for what makes the sound;
music cues are left out), pauses and transitions. In an auto build the play's characters are named
as the scene's own stack's cast components (as the designers map them). A rule under the
implementation rules says what it obliges: the design (or, in a quantitative build, the planned
visual and cues) stays the authority for layout and continuity; where it leaves room the play's
settings, directions and visible cues are shown at their frames; nothing contradicts the play.
Each scene's part is capped at 6000 characters (a cut is logged). A scene counts as written only
for the part of the play it was written from (its key is kept with the writer's session in
`.studio/build/state.json`), so a retry writes again a scene whose part changed; a scene without
a part, and every scene of a project without a play, stands as before. A play that cannot be read
is left out with a warning; one that cannot be laid on the voice timings keeps its generated
times, as the designers of the same build get it, and the section says so. Repair turns resume
the writer's session, which holds the section already; a repair in a fresh session, the
continuity auditor and the critic are not given it.

## Replacing the voiceover

A project made from a Rekord recording knows it (`source.rekordId` in `project.json`). **Open in
Rekord** on the voiceover lane's menu opens that recording in Rekord's tab. When the recording is
exported again, Rekord's export dialog offers each Studio project made from it ("replace its
voiceover"), with Studio's reason when one cannot take audio now. The new file then goes through
these stages: prepare, transcribe, diff, align, plan, design, generate, check, audit, finalize.
It needs the `claude` CLI.

**What changes.** Whether a beat changed is decided from the two transcripts alone: a louder or
processed copy of the same reading changes nothing. Each beat comes out kept, retimed or changed.

- No beat changed: the new voiceover is swapped in ("Voiceover replaced. No scene changed.").
- Only timing changed: the swap re-times the scenes, and only scenes whose beat's frames changed
  re-render. No agent runs and no scene is rewritten.
- Words changed: a dialog lists each changed scene with its old and new words and a rebuild box.
  **Rebuild N scenes** makes the ticked scenes again (their plan rows or designs, their code, a
  check with repairs and, in an auto project, the seams they share with their neighbours);
  unticked scenes keep their picture and are only re-timed to their new words. With none ticked
  the button reads **Keep the scenes as they are** and takes the voice without an agent. When more
  than half of the scenes changed or a passage was inserted, the dialog also offers **Build a new
  project**, which builds the whole video again from the export and leaves this project as it is.
  A beat left with no words, or an export that cannot be aligned, can only be taken by a new
  project.

While the changed scenes are rebuilt the editor is usable and a status pill shows the stage; its
menu has **Cancel and restore**. Only the scenes given to the agents can change: the server
snapshots the rest and puts back whatever else was touched. The previous voiceover is kept in
`.studio/revoice/prev/` until the next Save, so **Discard** returns to it. Clips anchored to a beat
move with it.

**The timings grid.** `voice/timings.json` holds, once the narration is aligned, a frame grid: each
beat's first frame and length, and each word's start and end counted from its beat's first frame,
for one frame rate. `server/build/timing.ts` and the stack's `gridOf` (`src/lib/voice.ts`) use the
stored grid when it was made for the project's frame rate and is consistent; otherwise they derive
one from the seconds (cuts at the middle of the silence between beats, a 0.6 s tail after the last
word). After a replacement the cuts are placed so that as many unchanged beats as possible keep
their exact length and word frames.

**The per-beat clip key.** A scene sees the timings only through `useScene()`: its beat's length,
text and word frames, counted from the beat's own first frame. That is the beat's projection
(`render/projection.ts`), and a clip's key (`sceneHash` in `render/sources.ts`, its `timing:` line)
carries a hash of the projection instead of the whole timings file. A scene therefore keeps its
clip when another beat is reworded, when only seconds change, or when its beat moves without
changing. A scene that asks where it sits in the video (`start`, `at()`) also has its beat's first
frame in its key; any form the studio does not recognise counts as asking.

Routes: `GET /api/revoice/targets?rekordId=…`, and under `/api/projects/:id`: `revoice/check`,
`revoice` (start; answers 202), the answer to the question (`scoped`, `new-project`, `cancel`),
cancel, retry and dismiss, and `host/open-rekord`.

## Stacks and channels

Studio builds scenes with two animation stacks, kept in a registry (`shared/stacks.ts`, located on
disk by `server/stacks.ts`):

| Stack | Package | Variable | Alias | Draws |
|---|---|---|---|---|
| `math` (default) | `../stack` (`channel-stack`) | `STACK_DIR` | `@stack` | charts, diagrams, notation and visualisations in 2D and 3D, and graphic storytelling |
| `story` | `../story` (`channel-story`) | `STORY_DIR` | `@story` | scenes with cast, sets and a camera in a lit 3D world of cards, made of the medium the style states |

Per stack the registry fixes:

- **Imports.** A math file may import `react`, `remotion`, `@remotion/*`, `@stack/*`,
  `@studio/*` and `channel-style`; a story file only `react`, `@studio/scene`, `@story/scene`,
  `@story/art` and `@story/kit/*`. Both may import the project's own `scenes/` and `shared/`
  files, except shared files of the other stack (the story stack's live under `shared/story/`). One scene
  uses one stack (rule `wrong-stack-import`). `check` and every render enforce this.
- **Lints.** Math: the closed look of 3D code (`no-raw-material`, `no-raw-light`,
  `no-raw-canvas`; lights and tone mapping come from `Stage3D`, every material from the stack's
  `matte()` or `unlit()`). Story (rules `story/*`): a frame must be a pure function of its number,
  colours come from the style (`P.swatches`, `C`, `F`), and an asset must
  be findable by its file name.
- **Frame and staging.** Math scenes are wrapped in the stack's Frame unless their header
  says `frameless=true`, and may be graphic or mathematical, 2D or 3D. Story scenes are never
  framed and are always graphic, staged in 3D.
- **Rendering.** Math clips render in parallel with Remotion's default timeout (30 s). A story
  stage draws with one WebGL context and large card textures, so a story clip renders in one tab,
  alone in its browser, with a 300 s timeout. A bundle takes the strictest values among its scenes'
  stacks.
- **Lanes and pages.** A browser draws all its tabs through one graphics process, so more tabs do
  not make clips faster; more browsers do. Clips render in lanes, each a browser process of its
  own: lane 0 is the browser everything shares, the others exist for clips only. However the work
  is spread, only so many pages draw at once (a clip and every draft page count one), sized from
  the machine's processor threads and video memory: three pages and two lanes on a 12-thread
  machine with 8 GB of video memory, one lane where the video memory is not known.
- **Draft pictures.** The stills, seams and contact sheets a scene is checked by are draft
  renders: the same positions, colours, shadows and timing as the video, cards at three quarters
  of the density and without supersampling. All frames asked of a scene share one mounted stage,
  several scenes are drawn side by side, and a picture is kept under the hash of its scene's
  source, so the same frame of unchanged source is never drawn twice (an agent's still, the
  critic's contact sheet and the audit's seam are the same file).
- **Clips during a build.** Once a build's scenes are written and checked, their clips start
  rendering beside the critic and the audit instead of when the build ends. A scene one of those
  stages changes is rendered again at the end.
- **Documents.** Math: `STACK.md` in each project. Story: its `docs/STACK.md` and
  `docs/art-guide.md`, written into a project as `STORY.md` and `STORY-ART.md` with the project's
  style values filled in (the art guide quotes the style's `story.medium`, which every piece of art
  follows). Story assets live in `shared/story/art`, `shared/story/cast` and `shared/story/sets`.

**The channel.** The style's `channel` group describes the channel: its `type` (`explainer` for
videos that explain with visualisations, `storytelling` for videos told through scenes, or
`hybrid` for both, chosen per scene), `guidance` on which stack suits which kind of scene, given to
the director word for word, and a story bible (`cast`, `places`, `props`, `world`). The stacks
follow from the type alone, lead stack first:

| Type | Stacks |
|---|---|
| `explainer` | `math` |
| `storytelling` | `story` (lead), `math` |
| `hybrid` | `math` (lead), `story` |

The lead stack is where a scene goes when nothing says otherwise. A storytelling channel lists
`math` second so a scene that must show an exact chart or number can cut to a math scene (its
guidance may forbid that); in a hybrid channel the guidance decides, and `math` is only the
fallback. `server/channel.ts` reads the channel from the project's own copy of the style (so
changing the profile's channel never changes an existing project) and from the profile's style
for new projects, checked by the style format's own rules. For reading, a style whose channel
group cannot be used counts as explainer-only; a build refuses to start on a channel that cannot
be used as its style states it (422). What the channel decides:

- the stacks the director chooses among per scene, and the stacks agents may read;
- whether a project may be quantitative (needs the math stack) and whether the 2D / 3D /
  Mixed choice applies (auto projects on a channel with the math stack);
- whether prompts carry the story bible (every type but `explainer`) and what the video is called
  in them ("explainer video", "animated story", "animated video");
- whether the style compiler compiles the `story` group (only when the type's stacks include
  `story`);
- which keywords exist (a keyword's `stacks` must all be allowed);
- which Channelverse entries a project may use;
- for sound design, which scenes count as story scenes (story scenes on a channel that is not
  `explainer`), which get more sounds.

`GET /api/channel` answers the profile channel's type and stacks with each stack's label.

## Projects

Projects live in `projects/<id>/`, which is ignored by this repo. Each project is a plain folder:

```
project.json        studio state (scenes library, timeline slots, scene folders, audio mix, build, agent session)
CLAUDE.md, STACK.md agent instructions and the math stack reference (regenerated on open)
STORY.md, STORY-ART.md  the story stack reference and art guide, when the channel uses that stack
brief.md            your notes from the new-project form
style.json          the project's own copy of the video style (see below)
assets/             original upload + normalised voiceover.wav (not in the project's history)
voice/              Whisper transcript and aligned word timings with their frame grid, beats = scenes (not in history)
audio/              the project's stored audio samples; audio/sfx/ holds generated effects (not in history)
SCRIPT.md, plan.json  the build's scene plan and read-aloud narration
treatment.json      auto: the director's treatment (thesis, world, cast, acts, scenes)
design/sNN.json     auto: the complete design of each scene, which the scene implements
CRAFT.md            the craft guide given to designers and writers (when the studio has one)
scenes/<id>.tsx     one scene per file (auto: kernel pages cast.tsx, cast-2.tsx …, kernel-places.tsx and kernel-look.tsx, never on the timeline)
promo/              Shorts (promo/shorts/shNN/Short.tsx) and thumbnails (promo/thumbnails/thNN/Thumbnail.tsx)
shared/             helpers shared by scenes (palette, layout pieces; auto: cast/ components, world/ places; story/ assets)
renders/            the current clip of each scene, keyed by a content hash of the scene, everything it
                    imports and its beat's projection; a re-render deletes the clip it replaces (with
                    its thumbnail and preview proxy)
exports/            the exported .mp4
.studio/            chat transcripts, captures, stills, thumbnails, bundles, playback media,
                    history/ (the undo history), audio/ (sample registry and journal), verse-pin/,
                    verse-base.json and verse-outbox/ (Channelverse), revoice/ (voiceover replacement)
```

A project keeps the video style it was created with: `style.json` is a copy of the profile's
style, and the preview, the renders, the export and the agents all read that copy. Changing the
profile's style afterwards changes no existing project and re-renders none of its clips.
**File → Update to the current style…** shows the project's style and the profile's current one
and, on confirmation, replaces the copy; every clip then renders again, and **Edit → Undo last
change** brings the old style back. The page holds one style at a time, so opening a project with
a different style loads the page again.

A style is checked against the stack's style format wherever it is copied or read: a file that
fails is refused with the file and the failing tokens named (a file of another format version
fails on its `version`). The agents' instructions (the prompts, `STACK.md`, `CRAFT.md`, the
keywords) state nothing about the look themselves: every such statement is filled in from the
project's style, so two projects with different styles get different briefs.

**Without a style of the user's own.** When the application starts Studio for a profile that has
no style yet (`STUDIO_STYLE_UNCONFIRMED=1`, with `CHANNEL_STYLE` naming a stand-in), projects open
and play, but the routes that start a build or pin a project answer 409, the top bar says so and
leads to the application's style page, and no project is pinned to the stand-in. The kernel build
of the Channelverse is refused as well.

**The style compiler** (used by the application's style page): `GET /api/style/compile/estimate`,
`POST /api/style/compile` with the specification sheet's answers, `POST /api/style/compile/stop`,
and `POST /api/style/preview` for sample stills of a style file, with `POST /api/style/preview/stop`
to end a render that is running (its unfinished stills are removed). Values the answers state outright
are copied by code; one run of the `styleCompiler` role returns the other changes to the stack's
base style; the result is checked against the schema and for contrast, and what fails is sent back
to the same conversation, twice at most.

The undo history is plain files in `.studio/history/`: every content a project file has had
(`objects/`, named by checksum) and an append-only list of changes (`log.jsonl`). It covers the
project's own text (scenes, `shared/`, `promo/`, the plan and design documents, `brief.md`), not
media, not `project.json`, and not the documents Studio regenerates. Undo restores whole files, and
only while a file still holds what the undone change left; otherwise it refuses and changes
nothing. A file larger than 5 MB is not recorded. Nothing outside the application is needed for
any of this.

A scene file starts with a header and exports one named component:

```tsx
// @scene beat=2 title="The twist"
import {useScene} from '@studio/scene';
import {Text} from '@stack/primitives/Text';

export default function Twist() {
  const {cue} = useScene();               // scene-local frame where a phrase is spoken
  return <Text start={cue('four times cheaper')} … />;
}
```

The header is `// @scene beat=<n> title="…" [stack=<id>] [frameless=true|false]`. A missing
`stack=` means the math stack; the studio writes it whenever the channel allows more than the
math stack or the scene is on another one. `frameless=true` drops the math stack's Frame. The
runtime adds the canvas frame, the fade through black (per scene, or per act in auto projects) and
the voiceover. Alternatives are extra files with the same `beat` (e.g. `scenes/s03-chart.tsx`).
Drag one from the sidebar's Library onto its slot in the channel to use it.

## Agent CLI

Agents, and you, can query the running studio from inside a project directory:

```bash
node <studio>/bin/studio.mjs info                 # beats, scenes, timeline, statuses
node <studio>/bin/studio.mjs words s03            # narration words with scene-local frames
node <studio>/bin/studio.mjs check [s03 …]        # type check + scene contract + stack lints + cue phrases
node <studio>/bin/studio.mjs check --reach cast-2 # only what those scenes import, not all of shared/
node <studio>/bin/studio.mjs still s03 120 2.5s [s04 0 …]  # draft stills of the current source, several scenes in one call
node <studio>/bin/studio.mjs place s03-chart      # put a scene into its beat's slot
node <studio>/bin/studio.mjs contact [s03 s04 …]  # contact sheet PNGs (rows = scenes, frames across)
node <studio>/bin/studio.mjs seam s04 [s05 …]     # the cut into each scene: last frame before, frame 0, change map
node <studio>/bin/studio.mjs design-check [s03 …] # validate treatment.json and design/ (auto)
node <studio>/bin/studio.mjs promo-check sh01     # type check + contract of a Short or thumbnail
node <studio>/bin/studio.mjs promo-still sh01 0 6s # PNG stills of an asset (frames or seconds)
node <studio>/bin/studio.mjs promo-words 225 240  # narration words between two project times (s), with pauses
node <studio>/bin/studio.mjs verse search [words…] [--category <id>] [--stack <id>]  # Channelverse entries
node <studio>/bin/studio.mjs verse show <id>      # one entry: variants, version, files and exports
node <studio>/bin/studio.mjs verse use <id>       # copy an entry into this project (not during a build)
node <studio>/bin/studio.mjs verse describe <id> [--category <id>] [--kind <kind>] [--description "…"]
                                                  # in the Channelverse folder only: register an entry
```

A project whose build is running looks the Channelverse up as the build pinned it. `verse search`
exits with 2 on an unknown flag or value; every other failure exits with 1. Output is JSON. The
CLI reads `STUDIO_URL` (default `http://127.0.0.1:5170`), `STUDIO_TOKEN` and `STUDIO_PROJECT_ID`
(default: the nearest `project.json`).

Agents can read and write inside their project and read the stacks the channel allows and the
channel files. Bash is limited to this CLI (shell commands that change files are denied
outright), and WebFetch and WebSearch are off. They cannot edit `project.json`, the style copy, the generated stack
documents, `voice/`, `assets/`, `audio/`, `.studio/`, `renders/`, `exports/`, the stacks or the
channel files; stored audio changes only through the sound tools. Agents run with
`--setting-sources project,local`, so your personal Claude Code settings cannot widen this policy.

## Configuration

Inside Ensemble every value below is set by the window. They are environment variables for
running the server alone; none are secrets. Models, efforts, the number of parallel scene
writers, the graphics backend and the Whisper model are settings (Home → Settings); a variable
named here wins over the setting.

| Variable | Default | |
|---|---|---|
| `STUDIO_PORT` | `5170` | HTTP port |
| `STUDIO_TOKEN` | none | when set, every request must carry it |
| `STUDIO_HOSTS` | local names | Host values the server accepts |
| `STACK_DIR` | `../stack` | the math stack |
| `STORY_DIR` | `../story` | the story stack |
| `CHANNEL_STYLE` | `../channel.style.json` | style tokens file |
| `STUDIO_STYLE_UNCONFIRMED` | unset | `1`: the style above is a stand-in; nothing is built or pinned |
| `STUDIO_PROFILE` | the style file's folder | the name recorded in a project for the profile its style came from |
| `CHANNEL_SPEC` | `../CHANNEL-DESIGN-SPEC.md` | design specification given to agents |
| `CHANNEL_RULES` | `../channel.rules.md` | house rules given to the build agents |
| `STUDIO_PROJECTS_DIR` | `projects` | where projects are stored |
| `STUDIO_AUDIO_LIBRARY_DIR` | `library/audio` | the audio library, shared by all projects |
| `STUDIO_VERSE_DIR` | `verse` | the Channelverse folder |
| `STUDIO_KEYWORDS_DIR` | `keywords` | keyword definitions (the built-in ones are always read from `keywords/builtin/`) |
| `STUDIO_SFX_DIR` | unset | the Python sound engine's environment (`venv/` and `installed.json`); unset, that engine is unavailable |
| `STUDIO_PYTHON_DIR` | unset | the managed Python installation that environment links to |
| `STUDIO_CSOUND_DIR` | unset | the Csound WebAssembly build |
| `STUDIO_SFX_PYTHON` | unset | development only: any interpreter with numpy, scipy and pedalboard; skips the install record |
| `STUDIO_CACHE_DIR` | in `node_modules` | where the preview server keeps its dependency cache and the bundler its webpack cache (an installed copy cannot write beside its own code) |
| `STUDIO_RENDER_PAGES` | from the machine, 1 to 3 | pages of the render browsers that draw at once (clips and draft pictures together) |
| `STUDIO_RENDER_LANES` | from the machine, 1 or 2 | clips rendered at once, each in a browser process of its own; never more than the pages |
| `STUDIO_PREVIEW_ENCODES` | `2` | playback proxies encoded at once (4 ffmpeg threads each) |
| `STUDIO_AGENT_CONCURRENCY` | the setting, else `3` | agents at once where a build works scene by scene: the scene writers of a quantitative build or a voiceover replacement, the repairs after a check, the turns of the continuity audit |
| `STUDIO_ACT_CONCURRENCY` | `6` | acts of an auto build designed or written at once (each act has one designer and one scene writer per stack) |
| `STUDIO_WHISPER_MODEL` | the setting, else `base` | Whisper model |
| `STUDIO_MODEL`, `STUDIO_EFFORT`, `STUDIO_<ROLE>_MODEL`, `STUDIO_<ROLE>_EFFORT` | the settings | development overrides of the roles' model and effort (`DIRECTOR`, `DESIGNER`, `CRITIC` (model only), `AUDIT`, `PROMO`, `STYLE`, `VERSE`, `SOUND`); an invalid effort stops the server at startup |
| `STUDIO_CLAUDE_BIN`, `STUDIO_WHISPER_BIN` | on PATH | tool locations |
| `STUDIO_GL` | `REMOTION_GL`, else the setting, else `vulkan` on Linux and `angle` elsewhere | WebGL backend of the headless render browser (`vulkan`, `angle`, `egl`, `swiftshader`, `swangle`, `angle-egl`). When the chosen one cannot create a GPU context on this machine, renders fall back to software rendering (`swangle`) with a logged warning |
| `STUDIO_LOG_LEVEL` | `info` | `debug` for verbose logs |

Ensemble also sets `ENSEMBLE_HOST=1`; started that way without `STUDIO_SFX_DIR`, the server logs a
warning. Logs are structured JSON lines on stdout/stderr. Browser warnings and errors are forwarded
to the server log.

## How it works

- **Server** (`server/`): Express API, WebSocket events (`/ws?project=<id>`), the MCP endpoint
  (`/mcp`) and Vite in middleware mode on one port.
  - `agent/` runs the Claude Code CLI and the persistent chat.
  - `build/` is the audio-to-scenes pipeline: planner or director, designers, the review gate,
    cast, scene writers, check, critic, continuity audit and the sound-designer stage
    (`build/sound.ts`). `build/guard.ts` snapshots the files the critic may touch and restores
    whatever it must not change; the audit edits only through patches the server applies to the
    act's own scene files. `build/timing.ts` is the frame grid of the voice timings.
  - `stacks.ts` and `channel.ts` resolve the stack registry on disk and read the channel of a
    style.
  - `render/` bundles scenes with webpack and renders clips with Remotion. The render cache is
    keyed by scene, shared, the beat's projection of the timings, stack, style and runtime
    content, with files named relative to the project, the stacks and the studio, so a copied or
    moved project keeps its clips. Clips rendered under the earlier key (which named project files
    by their path under the studio folder) are renamed to the current key at startup when that
    earlier key still matches.
  - `export/jobs.ts` runs the MP4 export as a background job reported over the socket.
    `render/assemble.ts` builds the MP4 from the clips: a clip draws the same scene slot as the
    `full` composition without the fade shell, so frame f of a clip is frame `from + f` of the
    video, and ffmpeg adds the cut and the fades (its frame fade scales frame k by k/n, as the
    fade shell's black overlay does).
  - `audio/` keeps the stored samples, the mix operations and their undo, the audio library, the
    voiceover envelope and the export mix.
  - `sfx/` holds the sound engines and the sound tools; `mcp/` serves them to agents.
  - `verse/` keeps the Channelverse: registry, pages, pin, reuse, write-back, the kernel build
    and the entry writer it shares with a build adding a stage play's characters
    (`build/stageplayCast.ts`), and the characters' voices.
  - `revoice/` replaces a project's voiceover with a new recording.
  - `promo/` runs the Short and thumbnail agents, checks and renders their assets through a
    separate Remotion root (`remotion/PromoRoot.tsx`), and keeps the Assets tab's view current.
- **Client** (`client/`): React app. The player imports each scene module directly through Vite, so
  React Fast Refresh shows code changes without rendering. During playback the media engine
  (`client/components/Viewer/mediaEngine.ts`) feeds a `<video>` through Media Source Extensions:
  each current clip's playback proxy is placed at its timeline position and trimmed with append
  windows, spans without one get a black filler under the live scene, and the voiceover segments
  go into the same MediaSource. The media clock drives the playhead; the Player stays paused and
  is seeked frame by frame only under live spans. Paused, the Player shows the live scene. The
  `<video>`'s sound (the voiceover) is routed into an AudioContext and through the same graph as
  the export (`client/components/Viewer/mixer.ts`, `mixGraph.ts`): the background clips play from
  PCM chunks laid out on the video's clock, then the effects, faders, ducker, master chain and
  limiter.
  - `render/preview.ts` makes the playback media: clip proxies (H.264 without B-frames, a keyframe
    every half second, fragmented MP4, so any frame is a clean cut), the filler and the voiceover
    as AAC segments. They are cached in `.studio/preview/`, made in the background after each
    render and when a project opens, and on demand when the viewer asks first.
- **Runtime** (`runtime/`): the scene context (`useScene`) and the compositions. The live player
  and the render bundle share it, so a scene looks the same in both.

`npm run typecheck` checks the whole studio; `npm test` runs the unit tests in `test/`.

## Limits

- Agent runs count against your Claude subscription usage. A quantitative build runs one planning
  agent and one agent per scene. An auto build runs a director, one designer session per act, one
  scene writer per act (per stack of the act, and per six scenes of a longer one), a cast writer (one per part above 16 cast components), a critic and the
  continuity audit (one or two turns per act with no tools, about 30–50k tokens read per turn);
  with the strongest model at high effort a scene design costs about $2–6 and 5–20 minutes (acts
  are designed in parallel, up to six at a time; a retry continues an act at its first scene without
  a valid design). Fill audio FX adds one sound-designer turn per scene, the kernel build one run
  per Channelverse entry plus a planning run, and every chat message is one agent turn.
- Whisper on CPU transcribes at roughly real time or slower; longer voiceovers take minutes. A
  build starts it at once, beside the steps that come before the transcribe stage.
