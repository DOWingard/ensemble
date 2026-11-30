# rekord

A local multitrack recorder, sampler and clip arranger. You record takes from any PulseAudio/PipeWire source, bring in audio files as samples, arrange and cut them on as many channels as you need, mix them with faders and effects, and export one WAV file, to a folder or on to Studio.

## Requirements

- Linux with PulseAudio or PipeWire (with `pipewire-pulse`)
- `parec` and `pactl` on `PATH` (from `libpulse` / `pulseaudio-utils`)
- Node.js 22 or newer
- The workspaces `@ensemble/fx`, `@ensemble/settings`, `@ensemble/lock` and `@ensemble/bridge`, and the `theme` folder beside this package (served to the page at `/theme/`)
- Rekord is a tab of the Ensemble application, which starts it. Run alone, it needs a Chromium-based browser or Firefox. Opening projects with the folder chooser, **Show in** the file manager, **Choose…** in the export dialog and every export to Studio need the application.

## Run

```sh
npm start            # the server alone: http://127.0.0.1:5180
npm test             # unit tests: arrangement model, format, projects, samples, journal, trash, links, mix, Automix, undo history, export folder, hand-off, HTTP, page
```

| Env var | Default | Purpose |
|---|---|---|
| `REKORD_PORT` | `5180` | HTTP port. The server only binds to 127.0.0.1. |
| `REKORD_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. Logs are JSON lines. |
| `REKORD_PROJECTS_DIR` | `projects/` in this package | Where project folders are kept. Ensemble sets it to `<workspace>/rekord`. |
| `REKORD_TOKEN` | none | When set, every request must carry it. Ensemble sets one per launch. |
| `REKORD_HOSTS` | local names | Host values the server accepts. |

## Using it

- **Projects**: the project button next to the logo shows the open project, with a dot beside the name while it has unsaved changes. Every project is its own folder with its own samples and arrangement, so the Samples sidebar only shows the open project's. Nothing becomes part of a project until you save it. The menu offers:
  - *New project* starts an empty project called *Untitled*, with three channels. It is not saved until you save it.
  - *Open…* opens the desktop's folder chooser in the projects folder; pick a project folder to open it.
  - *Save* (`Ctrl+S`) saves the project. The first time, it asks for a name: 1 to 64 letters, digits, spaces, `_`, `.` or `-`, starting with a letter, a digit or `_` and not ending with a dot.
  - *Save as…* (`Ctrl+Shift+S`) copies the project as it is now under a new name and continues in the copy. The copy is a project of its own, with no links to Studio projects; the original goes back to its last save.
  - *Rename…* renames the open project's folder (saved projects only).
  - *Recent* lists the ten most recently changed projects with their number of samples; click one to open it.

  Starting a new project, opening another one (also from Home or from Studio's **Open in Rekord**) or closing Ensemble while the open project has unsaved changes asks whether to **Save project**, **Discard unsaved changes** or **Cancel**. Discarding an untitled project deletes it whole, samples included. Discarding in a saved project returns it to its last save: the arrangement, channels and effects go back, samples recorded or imported since are deleted, and samples and folders moved, renamed or deleted since go back where they were. Exported files and the links to Studio projects are never touched by a discard.

  What counts as a change: clips, channels (names, mutes, faders, effects), the master effects, and anything done to the samples. Zoom, scroll position, the playhead, the input, the armed channel, *play along*, the Automix mode, which rack shows and the export folder do not.

  Your work is written to disk as you go, in a working copy and a journal beside the saved project, so a crash or a reload loses nothing: the project reopens with the same unsaved changes, still unsaved. Switching projects, saving and discarding are blocked while recording or importing. The last open project reopens on the next start.
- **Input**: pick a source from the top bar; microphones and other inputs are listed apart from system audio (monitor sources). The meter shows the live level in dBFS.
- **Record**: arm a channel, put the playhead where the take should start, and press **Record** (or `R`). The same button then pauses and continues the take (`Space` also works). **■** stops it. The take is written to the top of `samples/` as `recording_YYYY-MM-DD_HH-MM-SS.wav` (48 kHz, 24-bit, mono or stereo to match the source) and lands on the armed channel at the playhead, replacing anything underneath it. With *play along* checked, the other channels play while you record. The arrangement is locked while recording.
- **Channels**: there is no fixed number. Click the row under the last header, or the empty space below the last lane, to add one. A channel header holds the name (double-click to rename, up to 80 characters), a level meter, **Arm**, **Mute**, **FX** and a volume fader with a dB read-out. The fader runs from −∞ to 0 dB in tenths of a dB; double-click it for 0 dB, or double-click the read-out to type a level between −144 and 0 dB. Right-click a header to rename the channel, show its effects, reset its volume to 0 dB or delete it. Deleting a channel that holds clips asks first, and a project keeps at least one channel. `Shift`+wheel scrolls the channels up and down.
- **Effects**: every channel has its own effects chain, and the master has one after the channels are summed. Playback and export run through the same chains: each channel's effects, then its fader and mute, then the master. The panel under the timeline shows one chain at a time: a channel's **FX** button, **Master FX** (or `F`) or the selector in the panel's head chooses which. The rack and its devices (EQ 8, Gate, Glue Comp, Saturator, Limiter) are the `@ensemble/fx` package, which the server serves to the page at `/fx/` from its source folder. A new project has no devices; *+ Add device…* adds one. Each device and group has a power button; drag title bars to reorder devices or move them into and out of groups, double-click a title bar to fold it, and right-click for **Group**, **Ungroup** and **Remove** (`Ctrl+G`, `Ctrl+Shift+G`). A chain whose devices add latency (the Gate's or Limiter's lookahead) delays the other channels by the same amount, so channels stay in time; exports compensate for it.
- **Automix** (top bar) sets the faders so every channel with sound is as loud as the quietest one. It measures each channel's gated integrated loudness L_i (ITU-R BS.1770) before its fader, only where the channel has clips, either before its effects (**Pre-FX**) or after them (**Post-FX**, the default), and sets g_i = min_j L_j − L_i dB, rounded to 0.1 dB. So no fader goes above 0 dB and the quietest channel stays at 0 dB. It needs two or more channels with sound, and names the channels it skipped. Press it again, or `Esc`, to cancel; a change to the arrangement while it measures drops the result. The result is one undo step.
- **Samples sidebar**: the open project's `samples/` folder as a tree, folders first (A to Z), then samples (newest first). Drag a sample onto a channel to place it, or double-click it to place it at the playhead on the armed channel. Drag samples and folders onto a folder to move them there. Right-click a sample to play it, place it at the playhead, rename it, show it in the file manager or delete it; right-click a folder for *New folder…*, *Rename…*, *Show in …* and *Delete folder*; right-click the empty list for *New folder…*. Folders nest up to 8 levels deep. A name is at most 100 characters and cannot contain `/` or `\`, start with a dot or a space, or end with a dot or a space.
- **Importing**: drop audio files or folders from the desktop onto the sidebar. They land in the folder under the pointer, and a dropped folder brings its sub-folders along. WAV, FLAC, MP3, Ogg, Opus, M4A/MP4, AAC and WebM files of up to 1 GB are decoded in the page and stored as 48 kHz 24-bit WAV, mono or stereo: more channels are mixed down to stereo, and audio that peaks above full scale is lowered to fit. A name that is taken gets `_2`, `_3`, … Imports are not undo steps: like takes, they stay unsaved until you save, and a discard removes them.
- **Deleting** a sample or a folder also removes every clip segment that plays it (the rest of a spliced clip stays where it was); a folder that holds samples asks first. It is one undo step: `Ctrl+Z` puts the files and their clips back. Deleted items wait in the project's `.trash/` folder. What a discard would need to put back stays there until you save or discard; the rest is removed when you leave the project or Rekord next starts.
- **Sidebar player**: click ▶ on a sample to audition it, straight to the output, without any channel or effects. The player at the bottom of the sidebar has back (restart), play/pause, skip (the next sample in the list) and a position slider for scanning. A sample plays once and then rewinds.
- **Timeline**:
  - Click anywhere to move the playhead, including on a clip or the ruler. Drag on the ruler to scrub.
  - Drag a clip to move it, along its channel or to another one. Clips snap to other clip edges, to the playhead and to zero (hold `Alt` to turn snapping off). Clips never overlap; a clip dropped onto another one is pushed against its nearest edge.
  - Drag either edge of a clip to trim it. You can drag the edge back out as far as the source audio goes.
  - Select clips with Ctrl/Shift-click or by dragging a box over empty space; `Ctrl+A` selects all.
  - The wheel scrolls sideways, `Ctrl`+wheel zooms and `Shift`+wheel scrolls the channels. Dragging a clip or a box near the top or bottom edge scrolls the lanes.
- **Right-click a clip**: **Split at playhead** (`S`) cuts each selected clip at the playhead; **Splice** (`J`) joins the selected clips into one (same channel, touching end to end; snapping makes them touch exactly); **Delete** (`Del`) removes them; **Export selection…** and **Export selection to new Studio project…** open the export dialog on their span. Right-click an empty lane for **Add channel**, **Select all**, **Export…** and **Export audio to new Studio project…**.
- **Undo / redo**: `Ctrl+Z` and `Ctrl+Shift+Z` (or `Ctrl+Y`), up to 200 steps. They cover clip edits (record, place, move, trim, split, splice, delete), channels (add, delete, rename, fader, mute), every effect edit on any chain, Automix, and the sample store: new folders, moves, renames and deletes, which undo and redo on disk as well. One fader drag or one parameter drag is one step. Imports are not undo steps.
- **Export** (`Export…`) renders a 48 kHz 24-bit WAV through the faders, the effects and the master, leaving muted channels out, over one of three ranges:
  - *Whole arrangement*: from 0 to the end of the last clip.
  - *Custom range*: you type the start and end (`83.5`, `1:23.5` or `1:02:03.5`).
  - *Selected clips span*: from the start of the first selected clip to the end of the last. Tick *only include the selected clips' audio* to leave out the other clips in that span.

  The WAV goes to one of these:
  - *A WAV file*: by default into `<audio export folder>/<project>/`, the audio export folder being the one set in Ensemble's settings (`<workspace>/exports/audio` unless changed). You can type another folder or click **Choose…**. A folder you name must already exist, be writable and lie outside the project folders; it is never created. An existing file is never overwritten; a numeric suffix is added instead. When the folder cannot be used, nothing is rendered and the dialog says why.
  - *A new Studio project*: the WAV is written into the audio export folder and Studio builds a video from it. The fields are the project name, notes for the build, *Quantitative* (charts, numbers and maths only), the visuals (2D, 3D or mixed) and *Fill audio FX* (a sound designer adds background sound effects). When Studio cannot take audio now (no application, Studio not running, Claude Code not signed in, no video style), the option is disabled with the reason.
  - *Studio project "…": replace its voiceover*: one line for each Studio project made from this Rekord project. The WAV becomes that project's new voiceover: Studio transcribes it, rebuilds only the scenes whose words changed (it asks first) and re-renders the scenes whose timing moved. A line is disabled, with Studio's reason, while its project cannot take audio.

  Once written, the WAV is kept whatever happens in Studio: a refusal, a cancel or a failure leaves it in place, and **Try again** repeats only the Studio step without rendering again. Under the Studio fields the dialog lists the Studio projects already made from this recording; click one to open it in Studio. Studio's **Open in Rekord** (on the voiceover lane) opens the Rekord project a voiceover came from, found by the project's stable id, so a rename does not lose it.

## Project format

`project.json` and `working.json` hold format 2:

```json
{ "version": 2,
  "tracks": [{ "id": "…", "name": "Channel 1", "muted": false, "gain": 1, "fx": { "devices": [] } }],
  "clips":  [{ "id": "…", "trackId": "…", "start": 0, "segs": [{ "file": "sfx/whoosh.wav", "offset": 0, "dur": 1.5 }] }],
  "fx": { "devices": [], "open": true, "target": "master" },
  "automix": { "mode": "post" },
  "armed": "…", "playhead": 0, "view": { "pps": 60, "scrollX": 0, "scrollY": 0, "openFolders": [] },
  "device": "…", "playAlong": true, "exportDir": null }
```

`tracks` has at least one entry, in lane order. A gain is linear in [0, 1], 0 meaning −∞ (the page shows dB). A segment's `file` is a POSIX path relative to `samples/`. The effect devices are the effects package's and opaque to Rekord. Only format 2 is read: a file of any other version opens as a new project and nothing converts it. The server leaves that file as it is until you agree to replace it.

Editing never modifies the sample files. A clip is a list of `(file, offset, duration)` segments, so split, trim and splice only change the arrangement. If the server dies mid-take, the WAV header is repaired the next time it starts. If the page is reloaded mid-take, the take is stopped and saved.

## Files

| Path | Contents |
|---|---|
| `<project>/project.json` | The arrangement as of the last save; written by Save and nothing else |
| `<project>/working.json` | The arrangement being worked on, written on every change; Save copies it to `project.json`, a discard deletes it |
| `<project>/.unsaved.json` | The journal: every change to `samples/` since the last save (takes, imports, new folders, moves, deletes), so a discard can put the saved layout back (saved projects only) |
| `<project>/links.json` | The project's stable id (`rk-` and 16 hex digits) and the Studio projects made from it. Outside the save model: Save never writes it and a discard never restores it. The id survives a rename and the first save |
| `<project>/samples/` | Takes at the top level, imported samples, and your folders |
| `<project>/.trash/` | Deleted samples and folders, kept for undo and for a discard |
| `<project>/exports/` | Made with every project; exports go to the audio export folder unless you pick this one |
| `.untitled/` | The project that has not been saved yet, laid out like any other; saving it renames this folder |
| `.current` | Name of the project that was open last (empty for the untitled one) |

`<project>` is `<projects folder>/<name>/`, and the last two rows are in the projects folder itself.

## Layout

- `server/index.js`: HTTP routes, the SSE event stream, static files, `/fx/` and `/theme/`
- `server/capture.js`: source listing (`pactl`) and the `parec` capture stream. The stream stays open while the page is connected, so recording starts without device-open latency.
- `server/projects.js`: project folders and the save model (new, open, save, save as, discard, rename), the journal and the trash for the open project
- `server/journal.js`: the journal of changes to `samples/` since the last save, and how a discard replays it backwards
- `server/samples.js`: sample paths, the sample tree, imports received from the page, moves, and repair of takes cut short
- `server/trash.js`: reversible deletes in a project's `.trash/`
- `server/links.js`: `links.json`, the stable id and the Studio projects made from the project
- `server/handoff.js`: exports that go on to Studio through the application (a new project, a new voiceover, opening a Studio project)
- `server/exportFolder.js`: where an export goes and whether that folder can be used
- `server/wav.js`: WAV header writing, parsing and repair
- `server/fileManager.js`: the file manager's name for the *Show in …* label
- `server/log.js`: the JSON logger
- `public/index.html`, `style.css`, `tracks.css`, `samples.css`, `ensemble.css`: the page, its look, the channel headers, the sidebar, and the application theme import
- `public/js/app.js`: state, transport, recording, menus, projects and the unsaved question, Automix, persistence
- `public/js/format.js`: the project format, shared with the server
- `public/js/model.js`: pure clip operations (split, splice, trim, collision resolution, punch-in), shared with the server
- `public/js/engine.js`: decoding, waveform peaks, playback and the offline render for export, through one signal path
- `public/js/timeline.js`: the canvas timeline (drawing and pointer interaction)
- `public/js/tracks.js`: the channel headers
- `public/js/mix.js`: fader maths
- `public/js/fx-host.js`: the effects panel, one rack showing the master's or a channel's chain
- `public/js/automix.js`: Automix's measurement and gains (pure)
- `public/js/history.js`: undo history (pure)
- `public/js/sidebar.js`, `import.js`: the Samples sidebar and importing dropped files
- `public/js/player.js`: the sidebar player
- `public/js/export-dialog.js`: the export dialog
- `public/js/wav.js`: 24-bit WAV encoding
- `public/js/log.js`: the page's logger, which forwards warnings and errors to the server log

The effect devices, the rack, the channel strip and the loudness meter live in `packages/fx`.
