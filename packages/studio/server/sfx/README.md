# Sound effects

This folder is what Studio uses to make sound effects and put them in a project. An agent writes
sound code; an engine renders it to samples; the samples are measured and checked, scaled to a
level relative to the voiceover, stored in the project's audio and placed on a background channel.
Agents reach all of it through MCP tools (`tools.ts`); every write to the project goes through the
audio operations in `server/audio/`, the only writer of the mix and the sample store.

## Files

| File | |
|---|---|
| `engines/index.ts` | the engine registry, which engines are available and why not, the job queue, the length rules, `ENGINE_CONTRACTS` |
| `engines/python.ts` | the Python engine (numpy, scipy, pedalboard) |
| `engines/tone.ts` | the Tone.js engine (the built-in synthesizer) |
| `engines/csound.ts` | the Csound engine, registered as unavailable |
| `engines/pd.ts` | the Pure Data engine |
| `engines/sandbox.ts` | job folders, environment, resource limits, kill timer, bubblewrap |
| `engines/pageHost.ts` | the loopback page host the browser engines run in |
| `engines/lint.ts` | a first look at Python and Pure Data code before it runs |
| `runner/runner.py`, `runner/host.pd` | what runs inside a Python or Pure Data job |
| `page/host.html`, `page/host.js` | the page that runs a Tone.js job |
| `tools.ts` | the MCP tools (`sfx_engines`, `sfx_context`, `sfx_render`, `sfx_keep`, `sfx_place`, `sfx_change`, `sfx_remove`, `sfx_list`) |
| `context.ts` | what a sound agent reads before it designs: the scenes of a range, on-screen events, words and pauses, the channels and clips there, the ducker |
| `drafts.ts` | rendered sounds not kept yet: in memory only, owned by the agent launch that made them |
| `levels.ts` | levels relative to the voice, by sound class |
| `stats.ts` | what is measured of a sound and the checks it must pass |
| `store.ts` | keeping, placing, changing and removing sounds, with the rules of where and on which channel |
| `wav.ts` | WAV files in transit (the render the store imports, the files Pure Data writes) |
| `deps.ts` | everything the tools reach outside this folder, in one object tests replace |
| `routes.ts` | the HTTP routes |

## Engines

Every engine takes the same job (code, duration in seconds, 1 or 2 channels, a seed) and returns
interleaved 32-bit float samples at 48 kHz. They are listed in this order:

| Engine | Runs | Available when | Wall time | Isolation |
|---|---|---|---|---|
| `python` | `runner/runner.py` in the installed Python environment | the environment is installed (see below) | 90 s | bubblewrap or limits only |
| `tone` | Tone.js 15 inside `Tone.Offline`, in a page of the render browser | the `tone` package is present and the render browser is not in trouble | 60 s | the page |
| `csound` | nothing | never: "Csound cannot render offline in this build" | | |
| `pd` | the system's `pd` with `host.pd`, batch mode, no audio device | a `pd` program is on the PATH | 60 s | bubblewrap or limits only |

The UI calls the Tone.js engine the built-in synthesizer: it needs no download and is the one
engine every installation has.

### Contracts

`ENGINE_CONTRACTS` holds, per engine, how its code must look. An agent is given the contracts of
the engines that are available.

- **python**: in scope are `sr` (48000), `duration`, `channels`, `seed`, `rng` (a numpy Generator
  seeded with `seed`) and `np`. The code defines `render()`, which returns exactly
  `round(sr*duration)` frames, shape `(n,)` or `(n, channels)`, inside ±0.99. Imports: numpy,
  `scipy.*`, pedalboard, math. No files, network, processes or OS access; randomness only from
  `rng`. Pedalboard is the way to reverb, convolution, filters and distortion.
- **tone**: the code is the body of an async function run inside `Tone.Offline`, with `Tone`,
  `duration`, `channels`, `seed` and a seeded `rand()` in scope. It builds nodes, connects them to
  `Tone.getDestination()` and schedules in absolute seconds from 0. `Math.random` is seeded before
  Tone loads, so the same job renders the same samples on the same installation. No fetch and no
  audio files.
- **csound**: one complete CSD document. The host sets the sample rate, the channel count, the
  output and the seed; the code writes no output options and no `seed 0`, ends its score by
  `duration` and keeps `0dbfs = 1`.
- **pd**: the text of one abstraction with one `[outlet~]` per channel, starting on `[loadbang]`.
  The host records `duration` seconds from its outlets. No file or network objects. With a single
  outlet the result is mono.

### Running a job

`renderWithEngine` takes a job through these steps:

1. The duration must be within 0.02–180 s (`invalid-input`).
2. The engine must be available (`engine-unavailable`, with the reason, whether it can be
   installed, and the engines that are available).
3. The job waits for a turn: at most 2 jobs run at once, and a job that waits more than 120 s
   fails with `busy`.
4. The engine renders.
5. The length is settled: a result within one video frame of `round(48000 × duration)` frames is
   trimmed or padded to it, anything further off is refused (`bad-output`). A mono result for a
   stereo job is copied to both sides; a stereo result for a mono job is refused.

The other refusals an agent can read: `code-rejected` (the lint), `engine-error` (the code failed;
with the line when the engine says), `memory`, `timeout`, `cancelled` (the caller left; the job is
killed and its folder removed).

### Python

The interpreter is found at every use, so an install that finishes while Studio runs needs no
restart:

- `STUDIO_SFX_PYTHON` (development): any interpreter that has the packages. The install record is
  not read.
- Otherwise `STUDIO_SFX_DIR/venv/bin/python` together with `STUDIO_SFX_DIR/installed.json`. When
  either is missing the engine is unavailable ("the Python sound engine is not installed (Settings
  › Sound engines)") and can be installed; an unreadable record means it must be reinstalled. The
  record lists the Python and package versions, which every render reports.

A job writes `job.json` (code, duration, sample rate, channels, seed) to a fresh job folder and
runs `python -I -B runner.py job.json`. The runner calls `render()` and writes the samples as raw
little-endian float32 (`out.f32`) and a report (`out.json`); on an error in the code it exits 3
with the error type, message and line. `lintPython` runs first: imports outside numpy, scipy,
pedalboard, math, random, itertools, functools, typing and dataclasses are refused, and so are
`open(`, `__import__`, `eval(`, `exec(`, `compile(`, `globals(`, `getattr(`, `__builtins__` and
`__subclasses__`. The lint is a seat belt that gives the agent a quick, precise refusal; the
sandbox is the security boundary.

### Tone.js

A Tone.js job runs in a page of the render browser that Studio shares with its renders. The page is
served by a small HTTP listener inside the Studio process (`pageHost.ts`): loopback, a random port,
Host and Origin checked, a content policy that limits the page to its own origin, and 128-bit job
ids. The origin holds the host page, the engine library and the one job the page was opened for;
the page closes when the job ends for any reason. A result larger than 70 MiB is refused. The
engine is unavailable when the `tone` package cannot be found or the render browser has failed
recently.

### Pure Data

The agent's abstraction becomes `sound~.pd` in a job folder, and `pd -nogui -noaudio -batch -r 48000`
opens `runner/host.pd`, which records the abstraction's outlets to `out.wav` for the job's duration
and quits. `lintPd` refuses objects that touch files, the network, the host program or other
patches (`soundfiler`, `writesf~`, `readsf~`, `textfile`, `qlist`, `text`, `file`, `netsend`,
`netreceive`, `pdcontrol`, `savestate`, `openpanel`, `savepanel`, `declare`, `oscparse`,
`oscformat`, `clone`), messages to the `pd` receiver, and code without an `[outlet~]`. Pure Data is
never installed by Ensemble: install the system's `pd` package.

### Csound

The Csound WebAssembly build has not been shown to render offline from its pinned files, so the
engine is registered as unavailable and every render is refused. Ensemble can still download the
build (`STUDIO_CSOUND_DIR`), and the install route accepts it.

## The sandbox

The native engines (Python, Pure Data) run through `spawnJob` in `engines/sandbox.ts`:

- A fresh job folder `ensemble-sfx-*` in the temporary folder, removed in a `finally` (retried while
  it cannot be). Folders older than 10 minutes that an earlier process left are swept at startup.
- A minimal environment (`PATH=/usr/bin:/bin`, `HOME`, `LANG=C.UTF-8`, `PYTHONHASHSEED=0`,
  single-threaded maths libraries); nothing of Studio's environment, tokens included, reaches the
  job.
- Resource limits set with `ulimit`: 4194304 KiB of memory, CPU time of the wall time plus 5 s,
  262144 blocks of file size.
- Its own process group; the wall clock kills the whole group, and shutdown stops every running
  job.
- **bubblewrap** when `bwrap` is on the PATH and a probe (`bwrap --unshare-all --die-with-parent
  --ro-bind / / true`) succeeds: all namespaces unshared (no network), a read-only system and
  interpreter, the runner at `/runner`, the job folder at `/job` as the only writable place, and a
  private `/tmp`. Otherwise jobs run with the limits only (`limits-only`), the network is not
  blocked, and a warning is logged; a failed probe is tried again after 10 minutes.

Every render reports its isolation (`bwrap`, `limits-only` or `page`), and Settings › Sound engines
shows it.

## Availability and installing engines

`GET /api/sfx/engines` answers `{engines, isolation, canInstall}`: every engine with whether it is
available, its version and isolation when it is, and the reason (and whether it can be installed)
when it is not. Agents see the same through `sfx_engines`.

The Python environment and the Csound build are optional downloads that the Ensemble application
installs on demand into its tools folder:

- `sfx/venv` with numpy, scipy and pedalboard, built by the application's pinned `uv` on its own
  managed Python, every package installed from a pinned list with its hashes checked
  (`--require-hashes --no-deps`) and imported once before `sfx/installed.json` is written.
  Pedalboard is only downloaded when you install the engine.
- `csound/dist`, a pinned file checked against its integrity hash, with `csound/installed.json`.

Ensemble passes the folders to Studio as `STUDIO_SFX_DIR`, `STUDIO_PYTHON_DIR` (the managed Python
the environment links to, bound read-only into the sandbox) and `STUDIO_CSOUND_DIR`; a variable
already set in the development environment wins. Started by Ensemble (`ENSEMBLE_HOST=1`) without
`STUDIO_SFX_DIR`, Studio logs a warning and the Python engine stays unavailable unless
`STUDIO_SFX_PYTHON` is set.

There are three ways to install:

- **Settings › Sound engines** in Ensemble: the built-in synthesizer is always "Ready", each
  download shows its state (with its size while it is not installed) and can be installed there,
  Pure Data shows whether it was found, and the isolation row says bubblewrap or limits only.
- **The New project dialog**: with Fill audio FX ticked and the Python engine missing, it offers
  the install.
- **`POST /api/sfx/engines/:id/install`** with the application's dependency id (`sfx` for the Python
  environment, or `csound`). Studio asks the application to install and waits for it; outside
  Ensemble the route answers 409 with code `no-host`.

## Tools and limits

Each agent launch that may make sounds gets the tools over Studio's MCP endpoint (`/mcp`) with its
own bearer token, and a scope: which scene window it may place in, whether it may change only its
own clips, and how many renders and clips it may make. A project's chat agent may render 40 times
and place 40 clips per turn anywhere; a sound-designer turn of Fill audio FX may render 12 times
and place 8 clips inside its scene's window, and change only its own clips.

- `sfx_render` returns a draft with its measurements and checks; the draft is not stored. A launch
  holds at most 8 drafts and all launches together at most 256 MiB (the least recently used goes
  first); drafts end with their launch and are never written to disk. Code is limited to 30000
  characters.
- `sfx_keep` and `sfx_place` store a draft, scaled to its level, as a sample under `audio/sfx/`.
  The sample keeps its recipe (engine and its version, code, seed, duration, channels, class and
  the request in the agent's words), which `sfx_list` reads back. `sfx_place`
  puts it on a channel id, `"new"` or `"auto"`, at a time (`at`) or with its attack on a picture
  event (`alignTransientTo`). The sound designer's clips stay clear of word onsets.
- A sound is asked for as a class and a level below the voice (for example `hard`, `foley`,
  `bed`, `ui`); levels are measured against the project's voiceover, before ducking, and the tools
  report how much the ducker takes off under speech.
- Blocking checks a kept sound must pass: finite samples, audible, no runs at full scale, no DC,
  a start from zero, a silent tail (except beds), stereo that survives mono, true peak at or below
  −1 dBTP, and, over speech, a voice band at least 15 dB below the voice's. Advisory checks cover headroom, the
  attack position, sub-bass, harshness, the level window and variation from the sound it remixes.
- Nothing is left by a refusal: a placement is checked before anything is stored, scratch files are
  removed in a `finally`, and a sample stored for a placement that then fails is deleted again.

## Routes

- `GET /api/sfx/engines`
- `POST /api/sfx/engines/:id/install` (`sfx` or `csound`)
- `GET /api/projects/:id/sound`: the Fill audio FX stage of a project
- `POST /api/projects/:id/sound/run` (`{scenes?, replace?}`; answers 202)
- `POST /api/projects/:id/sound/stop`

## Tests

The engine tests are part of Studio's unit tests and need no flag: they run the registry, the
queue, the length rules, the sandbox (folders, environment, limits, kill timer, process groups,
bubblewrap arguments), the Python and Pure Data engines through stand-in programs
(`test/fixtures/sfx/fake-python.mjs`, `fake-pd.mjs`) and the page engine through a stand-in
browser. No real interpreter, Pure Data or browser runs, bubblewrap is forced off, and the
`STUDIO_SFX_*`, `STUDIO_PYTHON_DIR` and `STUDIO_CSOUND_DIR` variables are cleared before the tests
load. From the repository root:

```bash
cd packages/studio && STUDIO_GL=swangle npx tsx --test test/sfx-engines.test.ts
```

The other sound tests run the same way: `test/sfx-*.test.ts` (cleanup, context, stats, tools),
`test/mcp-server.test.ts` and `test/sound-stage.test.ts`. `npm test` in `packages/studio` runs them
all with the rest.
