# Ensemble

[![ci](https://github.com/DOWingard/ensemble/actions/workflows/ci.yml/badge.svg)](https://github.com/DOWingard/ensemble/actions/workflows/ci.yml)
[![licence: MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)
![platform: Linux x86-64](https://img.shields.io/badge/platform-Linux%20x86--64-lightgrey.svg)

One Linux desktop application for making narrated videos: write the script in **Scribe**, record
and arrange the voiceover in **Rekord**, then build its video in **Studio**. A fourth tab,
**Home**, holds the settings, the video style and the recent projects.

- **Scribe** is a Markdown script editor with a script agent in a chat beside it. The agent edits
  the script in place, and every edit can be undone. Right-click in the script to point the agent
  at a spot or a selection. **Pop out** shows the script in a window of its own, to read from while
  recording in Rekord.
- **Rekord** records from a microphone or any system audio source and arranges takes and
  imported sounds on as many channels as you need. Each channel has a fader, a mute and its own
  effects (the devices of `packages/fx`), before a master chain. **Automix** sets the faders so
  the channels are equally loud. The **Samples** sidebar keeps the project's takes and imported
  files in folders. It exports a WAV.
- **Studio** takes a voiceover, transcribes it, and has agents plan and write one animated scene
  per narration beat as code. It previews scenes live, lets you direct changes in a chat, and
  exports an MP4.
- Rekord's export dialog hands audio to Studio in one action: as a new Studio project, or as the
  new voiceover of a Studio project made from the same Rekord project. Studio then rebuilds only
  the scenes whose words changed, after asking, and re-renders the scenes whose timing moved. In
  Studio, **Open in Rekord** (right-click the voiceover lane) opens the Rekord project a voiceover
  came from.

**Status:** version 0.1.0, an early release. Linux
only; [TODOS.md](TODOS.md) lists what macOS and Windows would need.

## Requirements

- Linux with a Wayland or X11 desktop, x86-64.
- For the AppImage: FUSE 3's `fusermount3` helper (the `fuse3` package). Desktop installs have
  it already, as the desktop portal depends on it; `libfuse2` (`fuse2` on Arch) is not needed.
  Where there is no FUSE at all (a container, a locked-down machine), start it with
  `./Ensemble-<version>-x86_64.AppImage --appimage-extract-and-run`, which unpacks it to a
  temporary folder first.
- PulseAudio or PipeWire's PulseAudio tools (`parec`, `pactl`) for recording.
- Optional: bubblewrap (`bwrap`), to run the sound code agents write without network access, and
  Pure Data (`pd`) as one more sound engine. See [Sound effects](#sound-effects).
- [Claude Code](https://claude.com/claude-code), installed and signed in, for building videos and
  for Scribe's script agent. Rekord, and Scribe's editor, work without it.
- About 2 GB of disk for the application and the libraries it installs on first launch.

## Run from a clone

```sh
npm install        # Node 22 or newer; also fetches the font files, each checked against its checksum
npm run setup      # installs the transcription library (Whisper) and its model, pinned
npm start
```

`npm run setup -- --check` reports what is installed without changing anything.
`npm run setup -- --with sfx,csound` also installs the optional sound engines.

On first launch a setup screen lists every library the application needs, what is missing, and
what one press of **Install** will download, with sizes. Scribe, Rekord and Studio start once the
libraries pass. The same screen installs Claude Code with Anthropic's installer and runs its
sign-in if you want it to.

## How Claude Code is used

Studio and Scribe start the `claude` command that is installed on your machine, under your own
sign-in. Every agent run is billed to that account or subscription by Anthropic, exactly as if you
had run the command yourself. Before each build Studio shows an estimate of what the build will
use.

Scribe's script agent runs sandboxed. It reads no Claude Code settings, hooks, memory or
`CLAUDE.md` files. It can use only file tools, and only on its own copy of the script.
**Configure script agent** in Scribe holds instructions every turn follows, one file per profile.
A profile with none is offered the instructions of the profiles that have some. Writing `/name`
there, or in a chat message, applies your skill `~/.claude/skills/<name>`. Scribe reads the
skill's text and gives it to the agent, which can read the skill's folder but not change it.
Nothing in a skill is run.

Ensemble does not include Claude Code, does not handle or store its credentials, and does not
limit how you sign in. It asks the command two things only: whether it is signed in, and by which
method.

Which model and effort each agent role uses is set under Home → Settings; a dialog on first
launch lists the roles once:

| Role | What it does |
|---|---|
| Script agent | Answers and edits the script in the Scribe chat. |
| Director | Writes the treatment: the acts, the story and what each scene is for. |
| Designers | Design every scene of an act: layout, motion and timing. |
| Cast writer | Writes the shared characters, props and places the scenes reuse. |
| Scene writers | Turn each design into scene code. |
| Critic | Reviews rendered frames and asks for fixes. |
| Continuity auditor | Checks that scenes inside an act join without a visible seam. |
| Chat edits | Makes the changes you ask for in the Studio chat. |
| Shorts and thumbnails | Writes the Shorts and thumbnails in the Assets tab. |
| Style compiler | Turns the specification sheet into style tokens. |
| Channelverse | Builds and edits the shared characters, props and sets every video can use. |
| Sound designer | Adds ambience and sound effects to each scene when *Fill audio FX* is on. |

## Where things are kept

| What | Where |
|---|---|
| Projects, recordings, exports | the workspace folder, `~/Documents/Ensemble` unless changed in Settings |
| Scripts | `<workspace>/scribe/<name>.md`, unsaved text and chats in `<workspace>/scribe/.scribe/` |
| Script agent instructions | `~/.config/Ensemble/profiles/<profile>/scribe-agent.md` |
| Audio exports | `<workspace>/exports/audio/<Rekord project>/` |
| Video exports | `<workspace>/exports/video/<Studio project>/` |
| Channelverse | `~/.config/Ensemble/profiles/<profile>/verse` |
| Episodes (a copy of every exported video) | `~/.config/Ensemble/profiles/<profile>/verse/episodes/<Studio project>/` |
| Fish Audio API key | `~/.config/Ensemble/secrets.json`, readable only by your user |
| Settings, video style, logs, installed libraries, caches | `~/.config/Ensemble` |

A custom export folder is never created or replaced by the application: if it is missing, the
export stops and says so.

## Video style

How the videos look is the **style** of the active profile: colours, type, line, motion and the
rules the agents follow. It is set up under Home → Style and is separate from how the
application itself looks.

The style also says what kind of channel the profile is for, and the kind alone decides which
animation stacks its scenes may be built on:

- an **explainer** channel (videos that explain with charts, diagrams, numbers and derivations)
  uses the math stack (`packages/stack`: charts, diagrams, notation and visualisations in 2D and
  3D);
- a **storytelling** channel (videos told through scenes: characters, places and a camera in a
  world) leads with the story stack (`packages/story`: cast, sets and a camera in a lit 3D world of
  cards, whose look the style sets, from cut paper to clean flat vector) and may cut to the math
  stack for a scene that must show an exact chart or number;
- a **hybrid** channel uses both, chosen per scene; the guidance the director gets says which, and
  the math stack is the fallback.

The director's guidance is free text in the style. Style files are in format 4.0.0, and a file of
another format version is refused.

- **The specification sheet.** A questionnaire for the kind of channel, none of its questions
  required; answers are saved as you type. The first section asks the kind of channel and the
  director's guidance, and shows the stacks that follow from the kind; **Build my style** waits
  until the kind is chosen. Then the sheet swaps to that kind's questions: an explainer channel is
  asked about its palette, charts, diagrams, notation, 3D visualisations and emphasis; a
  storytelling channel about its story world (cast, places, props, world), its 3D scenes (depth,
  camera) and its scene look (the medium the world is made of, its swatches, texture, edges,
  shadows, light and motion), with no palette or chart questions; a hybrid gets both sets. Sound is
  set outside the sheet. Answers to the other kind's questions stay saved for switching back but
  are not used. The questions marked *shapes the picture* decide values the renderer reads
  directly. **Build my style** shows a cost estimate, then turns the answers into a candidate
  style: values you state outright (a font from the list, a colour as a hex code, a number on an
  axis, a list of rules) are copied as they are, and one agent run derives the rest. The candidate
  is checked against the style format and for legible contrast before it is shown.
- **Sample stills.** The candidate is drawn as six sample frames of one of its stacks beside the
  style in use; a channel with two stacks can switch the stills between them. **Use this style**
  adopts it, writes the design specification from your answers, restarts Studio and starts
  filling the profile's [Channelverse](#channelverse); the style it replaces is kept beside it.
- **Files.** The profile's style tokens, design specification and house rules can be edited as
  text: **Edit** opens the file beneath the list, with **Save** and **Discard changes** above it,
  and either closes it again. Each profile has its own files, so the list follows the profile in
  use. Style tokens are checked against the format before they are saved, and a failure names
  the token. The version a save replaces is kept beside the file as `.previous`.
- **Profiles.** A profile is one look with its own sheet, style, rules and keywords. The Profile
  list on the same page chooses the one in use; switching restarts Studio and leaves Rekord
  running. **+ Create new profile** opens the profiles dialog: it lists the profiles, adds one by
  name (it starts without a style), and deletes the one picked in the list after asking. Deleting
  removes the profile's sheet, style, rules and keywords; projects built with it keep their own
  copy of the style. The last profile cannot be deleted, and deleting the one in use makes
  another the one in use.

A profile without a style still opens Studio, drawn with a plain base style: existing projects
open, play and export, but nothing new is built and an export from Rekord cannot be sent to
Studio until the profile has a style of its own. After the first setup the sheet is offered once.

Each Studio project keeps its own copy of the style tokens from the moment it is created, so a
later change to the profile's style does not alter finished projects. Studio → File → Update to
the current style moves a project to the profile's current style, as one step that can be undone.

## Channelverse

Each profile has a Channelverse: the characters, props and sets every video of the profile can
reuse. It is kept in `~/.config/Ensemble/profiles/<profile>/verse`, laid out like a Studio project,
and drawn with the profile's style as it is now. Studio shows it in its **Channelverse** tab, where
the Channelverse agent builds and edits entries through the chat, with undo. It is never built,
saved or exported like a project.

- **Building it from the sheet.** Using a style starts a job that fills the Channelverse: one agent
  run reads the sheet and lists the characters, props and sets it names as recurring, then each is
  written by its own agent run, checked and registered, one after the other. An entry that fails
  is skipped and the job goes on; entries the Channelverse already has are never rewritten.
  **Build Channelverse assets** under Home → Style runs the job again with the current answers.
  The Style page shows its progress, with **Stop**, **Resume** and **Retry failed**. The job needs
  Claude Code signed in, and nothing starts by itself when the application starts.
- **Saving a video adds to it.** When a Studio project is saved, the characters, props and sets it
  made are written into the Channelverse, and a shared one the project changed becomes the
  Channelverse's new version, so the next video can use them as they are. A save never deletes
  anything from the Channelverse.
- **Fixed for each build.** A build copies the entries it may reuse into the project when it
  starts, so editing the Channelverse while a build runs does not change that build.
- **Every exported video is an episode.** File → Export MP4 in Studio also puts a copy of the
  video in the Channelverse, whether the MP4 went to the standard export folder or to one you
  chose. The tab's **Episodes** view lists them newest first; an opened episode plays the video
  and shows the Channelverse entries it uses (each opens that entry), the script of the stage
  play it was made from, and where the file is. There is one episode per project: exporting again
  replaces it. **Delete** removes only the Channelverse's copy, and deleting a project keeps its
  episode. Undo in the Channelverse never touches the episodes. If the copy cannot be stored (no
  room on the disk, for instance) the export still succeeds and Studio says that the episode was
  not added. The copy shares its data with the exported file on filesystems that can do that
  (Btrfs, XFS), and takes the video's size again on the others.

## Sound effects

Studio's agents write sound effects as code, which a sound engine renders.

- **Fill audio FX.** With this box ticked, in Rekord's export dialog or in Studio's new-project
  form, a sound designer adds ambience and effects that fit each scene, on background channels,
  while the scenes are written.
- **On demand.** Right-click in Studio to ask the agent for a sound: **Generate a sound at the
  playhead…** on an audio channel, **Add a sound for this moment…** on the voiceover lane, **Add
  sound to this scene…** on a scene, and **Ask about this sound…** or **Change or remix this
  sound…** on a placed sound or a stored sample. Each opens a comment card for the agent where you
  clicked.

Home → Settings › Sound engines shows what the agents can make sounds with:

| Engine | What it needs |
|---|---|
| Built-in synthesizer (Tone.js) | Nothing; it is always there and renders in the render browser. |
| Python sound engine (numpy, scipy, pedalboard) | An optional download, installed only when you press **Install**: about 60 MB to download and 230 MB on disk. It installs a pinned Python and the packages from a pinned list, each checked against its hashes. pedalboard comes from PyPI under its own licence (GPL-3.0) and is not part of Ensemble. |
| Csound | An optional download of 7.4 MB (its WebAssembly build). It can be installed, but this version of Studio does not render with it yet and says so. |
| Pure Data | Your system's `pd` package; it is found on `PATH`, not downloaded. |

The sound code of the native engines (Python, Pure Data) runs in a fresh folder with limits on
memory, CPU time and file size. Where bubblewrap is installed and allowed, it also runs with no
network, a read-only system and nothing writable but that folder; without it the limits still
apply but the network is not blocked, and the settings page says which mode is in use.

## Voices

Scribe voices the characters of a stage play with Fish Audio text to speech, on your own Fish
Audio account. Home → Settings › Voices holds what that needs:

- **Fish Audio API key.** Paste it and press **Save**. **Test** asks Fish Audio whether it accepts
  the key and shows the account's API credit; **Remove** deletes it. The key is kept in
  `~/.config/Ensemble/secrets.json`, readable only by your user and never in `settings.json`. It is
  not shown again: the page says only whether one is set and its last four characters. A key in
  the `FISH_AUDIO_API_KEY` environment variable is used instead of the saved one while it is set.
- **Voice model.** `s2.1-pro-free` (the default, which costs nothing), `s2.1-pro`, `s2-pro` or
  `drama-3`. The others spend Fish Audio credit; without credit Fish Audio refuses them.

## Packages

```sh
npm run package            # the AppImage, into dist/out
npm run package -- --dir   # only the unpacked application (dist/out/linux-unpacked)
```

The package carries the application's folders as they are in the repository, a production
`node_modules` installed from the lock file, and the render browser. It is large (Studio compiles
scene code while it runs, so its build tools ship with it).

The AppImage is built on the runtime that carries its own FUSE library, so it starts on
distributions that no longer install `libfuse2` (Ubuntu 22.04 and later). The build reads the
runtime back out of the finished file and fails if it would still load that library.

Set `ENSEMBLE_UPDATE_REPO=owner/name` when packaging to make the AppImage look for new releases of
that GitHub repository. A new version is announced on Home and downloaded only when you ask.

## Repository layout

| Folder | What it is |
|---|---|
| `packages/shell` | the window: tabs, Home, the launch check, Scribe's pop-out, and the supervisor of the three servers |
| `packages/scribe` | the script editor and its script agent (a local server and its page) |
| `packages/rekord` | the recorder and arranger (a local server and its page) |
| `packages/studio` | the video editor (a local server, its page, the agents' prompts) |
| `packages/stack` | the math stack (charts, diagrams, notation, 2D and 3D visualisations) and the style format every stack reads |
| `packages/story` | the story stack (`channel-story`): scenes with cast, sets and a camera in a lit 3D world of cards, on three.js |
| `packages/fx` | the audio effects Rekord and Studio share (`@ensemble/fx`): the devices, effects chain, channel strip, rack, offline renderer and loudness meter |
| `packages/deps` | the pinned libraries, their checker and installer |
| `packages/settings`, `bridge`, `lock`, `theme` | settings and folders, messages between the parts, local access control, the application's look |

Scribe, Rekord and Studio run as local servers on `127.0.0.1`, on ports chosen at launch, and
accept requests only from the application's own windows.

## Development

```sh
npm test                    # unit tests of every package
npm run typecheck
npm run check:strings       # tracked files against a private list of strings that must not ship
npm run verify -w channel-stack   # the stack: typecheck, and its golden frames on the base style
npm run verify -w channel-story   # the story stack's golden frames on the base style, in software rendering
npm run pin -w @ensemble/deps -- --check   # the lock's ffmpeg and ffprobe checksums against the builds themselves
```

ffmpeg and ffprobe come from npm packages and are pinned by checksum in
`packages/deps/deps.lock.json`, for every platform those packages ship a build for. A build
whose platform has no checksum there is reported as not verified and is not run. After changing
the version of `ffmpeg-static` or `ffprobe-static`, run `npm run pin -w @ensemble/deps` (it needs
network access) to record the new checksums.

`check:strings` reads `CONTEXT/private/forbidden-strings.txt` (not tracked: one string per line)
and is skipped, saying so, where that file does not exist.

Environment variables for development:

| Variable | Effect |
|---|---|
| `ENSEMBLE_APP_DATA` | use another folder instead of `~/.config/Ensemble` |
| `ENSEMBLE_TOOLS_DIR` | where the installed libraries live |
| `ENSEMBLE_NODE_BIN` | the Node program the servers run on |
| `ENSEMBLE_LOG_LEVEL` | `debug`, `info`, `warn` or `error` |
| `STUDIO_CLAUDE_BIN`, `STUDIO_WHISPER_BIN` | other programs to use as the agent and the transcriber |
| `STUDIO_GL` | the graphics backend for renders (default `vulkan` on Linux, `angle` on macOS and Windows; software rendering is used when it cannot start) |
| `STUDIO_VERSE_DIR` | use another folder as the Channelverse instead of the active profile's `verse` folder |

Logs are JSON lines, one file per part, in `~/.config/Ensemble/logs`.

### Smoke test

`npm run smoke` starts the whole application on a headless display and lets it check itself: it
drives its own screens, writes a `report.json` with every check and screenshots, and quits.

```sh
npm run smoke                                            # no-style, then setup-fail
npm run smoke -- --mode full                             # needs installed libraries (--tools)
npm run smoke -- --help
npm run smoke:clean -- --app <AppImage>                  # a first launch on a clean machine, in a container
npm run smoke -- --mode live --keep <dir>                # the whole workflow, with the real agent and Fish Audio
```

| Mode | What it checks | What it needs |
|---|---|---|
| `no-style` | a profile without a video style, start to finish: Studio opens on the base style and refuses to build; the sheet is offered, filled in, compiled by the stand-in agent (with one correcting round), shown as sample stills and adopted; a second profile is made in the profiles dialog, starts empty and is deleted again after its question; style tokens edited under Files are checked before they are saved (text that is not a style, a missing token and another format version are refused); the Channelverse tab with an entry placed in its folder, and its Episodes view with an episode placed there (listed, played, served in ranges behind the access lock, its linked entry opened, deleted after its question; no MP4 is exported in this mode); Settings › Voices (the Fish Audio key saved owner-only and removed again, never tested against Fish Audio; the voice model) | the clone only |
| `setup-fail` | the setup screen with nothing installed and every download unreachable | the clone only |
| `full` | the three servers and their access lock, Claude Code's sign-in, settings, agent roles, voices and folders, the first-run roles dialog, Scribe's pop-out with typing synced between its two windows and the right-click pointer, the Rekord → Studio handoff, the questions about unsaved work in Studio and Rekord, fonts and tabs, and a finished project: opened, frames rendered, a change undone | installed libraries |
| `repair` | one missing library file (the smallest Whisper model) restored by one press of Install | installed libraries with Whisper, network access |
| `update` | the update path against a web server on this machine: a newer version is announced, fetched only on request and running after a quit; nothing is shown when the server is down; a file that fails its checksum is refused | two packages (below) |
| `clean` | a first launch with nothing installed and no stand-ins (see [Clean-machine test](#clean-machine-test)) | a container, started by `npm run smoke:clean` |
| `live` | the whole workflow as a user runs it, from a style sheet to an exported video (see [The live run](#the-live-run)) | installed libraries, Claude Code signed in, a Fish Audio key, network access; it costs money |

- `--style <file>`: the style tokens file `full`, `repair` and `clean` put in the profile. Without
  it they use the stack's base style (`packages/stack/style/neutral.style.json`) and a one-scene
  project generated for the run, so no mode needs a file from outside the repository.
- `--tools <dir>`: the installed libraries for `full` and `repair`. Without it, the application's
  own folder is used (`~/.config/Ensemble/tools`, or `$ENSEMBLE_APP_DATA/tools`). The test reaches
  it through links in its sandbox and never writes into it.
- `--app <path>`: test a package (the AppImage, or `dist/out/linux-unpacked/ensemble`) instead of
  the clone. `--app-arg <arg>` passes it an extra argument (repeatable).
- `--speech <wav>`, `--speech-words <a,b,…>` and `--project <dir>`: for `clean`, a spoken file to
  transcribe with words expected in it, and a finished Studio project to open, render a frame of
  and undo a change in (it is copied).
- `--keep <dir>`: build the sandbox in `<dir>`, an empty folder outside the repository, and keep it.
- `--timeout <seconds>`: how long the application may run in each mode (300 by default, 3600 for
  `clean`, 28800 for `live`).
- `--from <stage>`, `--until <stage>`, `--skill <name>` and `--fish-model <name>`: for `live` (below).

Each mode but `live` runs in a new temporary sandbox: its own data folder and settings, a workspace
holding a Rekord arrangement of generated two-second tones, and a stand-in for the `claude` command
and Whisper, so a run costs nothing and does not touch your own settings or projects. The sandbox is
removed after a passing or interrupted run. A failing run keeps it and prints where each
`report.json` is; the screenshots, the application's output (`electron.log`) and the display
server's log are beside it.

The test never needs the graphics card, and keeps away from it: the display server composites in
software, the application starts with `--disable-gpu`, and a run whose processes give the card any
work is stopped at once. `--allow-gpu` turns that off.

The modes that need only the clone still need `npm install` and Node 22 or newer on `PATH`. The
render browser is not part of `npm install`; a clone without it gets it on the first run (about
110 MB, into `node_modules`). The display server is the first of these that is
installed and starts: `kwin_wayland --virtual`, `weston --backend=headless`, `xvfb-run` (with
`Xvfb` and `xauth`).

#### The live run

`live` is the one mode without stand-ins. It drives the real screens through the workflow a stage
play goes through, with the real `claude` command (your own sign-in), the installed libraries (real
Whisper), your own skills folder and Fish Audio:

| Stage | What happens | What is checked |
|---|---|---|
| `style` | Home → Style: the sheet of a small storytelling channel is answered (cut-paper night scenes, two characters, one place), the style is built by the compiler and adopted, and the Channelverse is built from the sheet | `style.json` and `DESIGN-SPEC.md` in the profile, the Channelverse build done, a Channelverse character for each of the two the sheet names |
| `scribe` | Scribe: Stageplay on, standing instructions with a house rule and one of your skills, and the script agent writes a 35 to 45 second play with the two characters and one new one | the turn ends done, the page lists no errors, the running time, who is from the Channelverse and who is new, the house rule, and (from Scribe's log) that the turn was given the format, the style, the instructions, the skill and the Channelverse characters |
| `voices` | Settings › Voices: the Fish Audio model; then Scribe's Voices tab: a voice for every speaking character through the picker's search, one preview, then *Generate voices and export to Rekord* | the Rekord project: one channel per speaker, one clip per line at the play's time (to the millisecond), 48 kHz 24-bit mono samples that are not silent, the play beside it, the voices on the Channelverse entries, and Whisper hearing the play's words (and no voice tag) in the samples |
| `rekord` | Rekord: the new project is played from start to end, then exported to a new Studio project with *Fill audio FX* | the Studio project holds the whole recording, a `stageplay.json` equal to the Rekord project's `stage.json` and a `stageplay.md` equal to its `play.md` |
| `build` | Studio: the build is followed to its end; the treatment review is approved, and a build that stopped is retried (twice at most) | the first step added the new character to the Channelverse with its voice; the director's, the designers' and the sound designer's prompts carried the play (from Studio's log); scenes use the Channelverse entries; sounds were placed; no scene failed |
| `export` | Studio: File → Export MP4 | an MP4 with a video and an audio stream, as long as the recording to within a second, not silent; its episode in the Channelverse: the same video byte for byte, a poster, the play's characters among its linked entries, the play's script when the project holds it, and the Episodes view listing and playing it |

```sh
FISH_AUDIO_API_KEY=… npm run smoke -- --mode live --keep ~/.cache/ensemble-live/run          # everything
FISH_AUDIO_API_KEY=… npm run smoke -- --mode live --keep ~/.cache/ensemble-live/run --until rekord
FISH_AUDIO_API_KEY=… npm run smoke -- --mode live --keep ~/.cache/ensemble-live/run --from build
```

- **What it costs.** Every stage but `rekord` runs agents on your Claude Code account: the style
  compiler, one planning run and one run per Channelverse entry, the script agent, and in `build`
  the whole video (director, designers, cast, a writer per scene, checks, the sound designer),
  which takes hours and is by far the largest part. `voices` asks Fish Audio for one preview and
  one recording per line (about ten short lines). It chooses the model in Settings › Voices first:
  `s2.1-pro-free`, which costs nothing, unless `--fish-model <name>` names one that spends credit.
  So it is never part of `npm run smoke`, and it refuses to start without `FISH_AUDIO_API_KEY`.
  The key is passed to the application for this mode only and is written to no log, report or file
  of the sandbox.
- **`--keep <dir>` is required**, and the stages are resumable in it. Each stage records what the
  later ones need in `<dir>/live/state.json`. A `--keep` folder that already holds a live run
  continues it: `--from <stage>` starts there (every earlier stage must have passed) and
  `--until <stage>` stops after one. A stage that is run again does not repeat what it already
  paid for: a style that is adopted, a play that is written, voices that are made and a Studio
  project that exists are used as they are, and only the checks run again. Start a new run in a
  new folder. Keep it off a small `/tmp`: a sandbox grows to several gigabytes.
- **Stopping after `rekord`.** Sending the recording to Studio starts the build. A run that ends
  with `--until rekord` quits a few seconds later, which interrupts that build; `--from build`
  carries it on with *Retry build*, as a user would after closing the application.
- `--skill <name>`: the skill the standing instructions name (default `language-filter`). It must
  exist in `~/.claude/skills/<name>/SKILL.md`.
- Nothing is played on the loudspeakers: the pages are muted while previews and playback run.
- The headless display draws a frame of a page only when a picture of it is asked for, and
  Rekord's clock is drawn frame by frame. While Rekord plays, the run therefore asks for pictures
  of the page continuously and drops them; that is the one place it does more than a user would.
- `report.json` lists the checks of the launch, each stage with how long it took (also the ones
  passed in an earlier launch), and `findings`: things worth knowing that are not failed checks,
  such as a turn that had to be asked twice or a build that needed a retry. The play is copied to
  `out/live-play.md`, Whisper's transcripts to `out/live-whisper/`, and the servers' logs
  (`appdata/logs/`, at debug level) say what each agent was given.

#### The update path

`update` needs two packages built for the same local address, the older one first:

```sh
ENSEMBLE_UPDATE_URL=http://127.0.0.1:5199/ npm run package -- --version 0.1.0
ENSEMBLE_UPDATE_URL=http://127.0.0.1:5199/ npm run package -- --version 0.1.1
npm run smoke -- --mode update --update-from dist/out/Ensemble-0.1.0-x86_64.AppImage --update-to dist/out
```

The runner serves `latest-linux.yml` and the newer AppImage from `dist/out` on that port and runs a
copy of the older one; neither file in `dist/out` is changed. `--update-port` names another port.

### Clean-machine test

`npm run smoke:clean` runs a package where nothing has been installed: a container of a stock
distribution (Debian 13, Fedora 43) without Node, git, ffmpeg or Claude Code, with a sound server
whose input plays a synthesised sentence, and a virtual display. It needs Docker and network access.

```sh
npm run smoke:clean -- --app dist/out/Ensemble-<version>-x86_64.AppImage
npm run smoke:clean -- --app <AppImage> --image fedora --project <a finished Studio project>
```

Inside, a first launch happens for real: the setup screen lists what is missing with sizes, one
press downloads and verifies every library (and Claude Code, from Anthropic's installer), the
servers start on the Node just installed, Rekord records from the default input, and the installed
Whisper transcribes the sentence on its own Python. With `--project`, a copy of that project is
opened, a frame of it is rendered (in software, as there is no graphics card) and a saved change
is undone with no git on the machine; no project is kept in the repository, so without the option
those checks are skipped and the result says so. Nobody is signed in to Claude Code in there, so
no build is run and nothing is spent.

Each image downloads everything again, which takes several minutes and more than a gigabyte of
disk. Reports, screenshots and logs go to `--out <dir>` (a temporary folder by default), one
subfolder for each image. `--image debian` or `--image fedora` runs one image only, `--rebuild`
builds the images again, and `--timeout <seconds>` is how long a container may run (4500 by
default).

## Third-party software

- Scenes are rendered with [Remotion](https://www.remotion.dev). Remotion is not under an open
  source licence: it is free for individuals and small teams, and companies above the size its
  licence names need a company licence. Read <https://www.remotion.dev/license> before using
  Ensemble in a company.
- ffmpeg is run as a separate program from its own package, under its own licence.
- The application's typefaces (Inter, JetBrains Mono) and the fonts available to scenes are
  under the SIL Open Font License; the licence texts are beside the font files. The font files
  are not in the repository: `packages/deps/fonts.lock.json` pins each by address and checksum,
  `npm install` fetches them, and a package carries them.

## Licence

Ensemble's own code is under the [MIT licence](LICENSE), copyright (c) 2026 Derek Wingard.
The third-party software above keeps its own licences; Remotion's terms apply to anyone who
renders video with Ensemble.
