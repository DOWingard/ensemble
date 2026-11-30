# TODOS

## Cross-OS portability

Ensemble runs on Linux only today. The launch check holds back **both** servers until every
required dependency passes, so one missing pinned build on a platform stops Rekord as well as
Studio. macOS needs the "Blocks macOS and Windows" and "macOS" sections; Windows needs everything
except the macOS section.

### Blocks macOS and Windows

- [ ] **Audio capture needs PulseAudio.** `packages/rekord/server/capture.js:27-28, :120` runs
      `pactl` and `parec`, which macOS and Windows do not have.
  - [ ] Capture in the Rekord page: `getUserMedia` (echoCancellation, noiseSuppression,
        autoGainControl off) into an AudioWorklet, PCM streamed over the existing WebSocket to the
        server, which keeps writing the WAV (float32 → 24-bit).
  - [ ] Allow the `media` permission for the Rekord origin only (`packages/shell/src/main.js:630`
        refuses every permission request today).
  - [ ] macOS: `NSMicrophoneUsageDescription` and `systemPreferences.askForMediaAccess('microphone')`.
  - [ ] System audio (today's monitor sources): Windows through `setDisplayMediaRequestHandler`
        with `audio: 'loopback'`. macOS: check whether Electron 45 supports loopback; otherwise a
        virtual device such as BlackHole.
  - [ ] macOS: `powerSaveBlocker.start('prevent-app-suspension')` while recording, once capture
        runs in the page.
  - Rejected alternative: ffmpeg with `avfoundation` / `dshow` means parsing ffmpeg's device list
    output, and `dshow` cannot record system audio.
- [ ] **`packages/deps/deps.lock.json` has only `linux-*` entries** for Node and uv, and checksums
      for linux-x64 only. `fetchPinned` (`packages/deps/src/index.js:181`) throws, Whisper cannot
      install, and both servers stay blocked.
  - [ ] Add `darwin-arm64`, `darwin-x64` and `win32-x64` entries with checksums.
  - [ ] Let Rekord start without the Studio-only dependencies.
- [ ] **`packages/deps/whisper.lock.txt` was compiled for `x86_64-unknown-linux-gnu`**
      (`packages/deps/whisper.in:2-4`).
  - [ ] macOS: `torch==2.10.0+cpu` does not exist (macOS wheels have no `+cpu` tag).
  - [ ] Windows: `tqdm` needs `colorama`, which the lock leaves out; with `--no-deps` Whisper
        fails on import.
  - [ ] One lock per platform (`--python-platform aarch64-apple-darwin`, `x86_64-pc-windows-msvc`),
        chosen by `PLATFORM`.

### macOS

- [ ] **The app menu is removed.** `Menu.setApplicationMenu(null)` (`packages/shell/src/main.js:597`)
      turns off Cmd+C/V/X/A/Z/Q in every text field. On darwin, set a menu with the `appMenu`,
      `editMenu` and `windowMenu` roles.
- [ ] **Apps started from Finder or the Dock get PATH `/usr/bin:/bin:/usr/sbin:/sbin`.** Homebrew's
      Node is not found, so the app depends on the pinned Node (see the deps.lock item). `npm start`
      from a terminal is fine. Add `/opt/homebrew/bin` and `/usr/local/bin` to the PATH built in
      `packages/shell/src/servers.js`.
- [ ] Tab and devtools shortcuts check `input.control` (`packages/shell/src/main.js:179`); use Cmd
      (`input.meta`) on darwin.
- [ ] The "Show in …" label asks `xdg-mime` (`packages/rekord/server/fileManager.js:11`); say
      "Finder".

### Windows

- [ ] **Executable names lack `.exe`, and some layouts differ.** Each shows as missing for good:
      the install succeeds but the check still fails.
  - [ ] ffmpeg: `ffmpeg.exe` (`packages/deps/src/index.js:95`).
  - [ ] ffprobe: `ffprobe.exe` (`:96`).
  - [ ] Render browser: `chrome-headless-shell.exe` (`:338`; confirmed in Remotion's
        `BrowserFetcher.js`).
  - [ ] Node: `node/node.exe`, not `node/bin/node` (`:86`).
  - [ ] Whisper venv: `Scripts\whisper.exe` and `Scripts\python.exe` (`:91`, `:476`).
- [ ] **Node and uv come as `.zip`.** The `tar -xzf --strip-components=1` unpack
      (`packages/deps/src/index.js:173`) drops `uv.exe`, which sits at the zip's root.
- [ ] **The launchers are `#!/bin/sh` scripts** (`writeShims`, `packages/deps/src/index.js:578-601`),
      which Windows cannot run. `spawn('ffmpeg')` finds only `.exe`/`.com`, and a `.cmd` needs
      `shell: true` (Node 18.20.2 / 20.12.2 and later).
  - [ ] Pass absolute program paths through environment variables instead of PATH launchers.
  - [ ] Have Studio pass `--model_dir` to Whisper itself (only the launcher adds it today).
- [ ] **PATH lookup ignores PATHEXT** (`onPath` in `packages/deps/src/util.js`), so Claude and Node
      are never found. An npm-installed Claude is `claude.cmd`, which plain `spawn` cannot start
      (`CONFIG.claudeBin` in `packages/studio/server/config.ts`).
- [ ] **The Claude Code installer runs as `bash install.sh`** (`packages/deps/src/index.js:272`);
      Windows needs `install.ps1`.
- [ ] Claude Code's Bash tool on Windows needs Git for Windows; check for it in the launch check.
- [ ] **The agents' Bash allow-rule uses an unquoted absolute path:** `Bash(node ${cli} *)`
      (`packages/studio/server/agent/claude.ts:611-612`, `packages/studio/server/prompts/index.ts:59`).
      Git Bash strips the backslashes in `C:\…`, and a space in the path (`C:\Program Files`) breaks
      the command on any OS. Use forward slashes, quote the path, and match the quoted form in the
      rule.
- [ ] **Live preview breaks.** `packages/studio/client/scenes.ts:56` builds `/@fs${dir}/…` from the
      server's absolute path, which gives `/@fsC:\…`. The matching at `:83-85` and `:251-267`
      assumes a leading `/`.
  - [ ] Have the server send a Vite path (`/C:/…`).
  - [ ] Run the aliases in `packages/studio/vite.config.ts:40-47` through Vite's `normalizePath`.
- [ ] **Stopping a process is a hard kill.** `kill('SIGTERM')` and `kill('SIGINT')` end it at once
      (`packages/shell/src/supervisor.js:235`, `packages/studio/server/agent/claude.ts:466`,
      `packages/studio/server/children.ts:21`). The servers' shutdown handlers
      (`packages/rekord/server/index.js:488`, `packages/studio/server/index.ts:107`) never run, and
      Studio's claude, ffmpeg and Chrome children are orphaned and keep writing into projects.
  - [ ] Ask the servers to shut down over the existing IPC bridge.
  - [ ] Kill whole process trees with `taskkill /T /F /PID`.
- [ ] **Renames and deletes fail now and then with EPERM/EBUSY** while antivirus or the indexer holds
      a file: `packages/settings/src/settings.js:121`, the folder rename at
      `packages/studio/server/render/bundle.ts:409`, `atomically` in `packages/studio/server/media.ts`,
      the deps unpack, and trashing a recording that is open. On win32, retry for a few seconds.
- [ ] `symlinkSync(…, 'dir')` (`packages/studio/server/render/bundle.ts:62`) fails without
      Developer Mode, so MathJax loads from the internet. Use `'junction'`.
- [ ] Documents may be redirected to OneDrive; use `app.getPath('documents')` instead of the
      `~/Documents` fallback (`packages/settings/src/paths.js:23`).
- [ ] Rekord project names accept reserved names (`CON`, `NUL`, `COM1`, …)
      (`validateName`, `packages/rekord/server/projects.js`).
- [ ] The "Show in …" label: say "File Explorer" (`packages/rekord/server/fileManager.js:11`).
- [ ] Messages that say "start it with / or ~/" (`packages/settings/src/validate.js`) should name
      drive paths too.

### Packaging (only when building installers)

- [ ] `scripts/package.mjs:261` refuses non-Linux, and `:129` deletes the darwin and win32 ffprobe
      binaries. Targets are AppImage with electron-updater, Linux-only.
- [ ] macOS: build on a Mac; sign and notarize, including the bundled ffmpeg, ffprobe, Chrome and
      Node; hardened runtime with the `audio-input` entitlement.
- [ ] macOS: `/Applications` is writable by admin users, so `webpackCacheUsable` in
      `packages/studio/server/render/bundle.ts` passes and webpack writes its cache inside the
      signed app, which breaks the signature. Keep every cache in the data folder.

### Every OS, including Linux

- [x] `packages/stack/scripts/voice-timings.mjs:83` renames from `os.tmpdir()` into the project:
      EXDEV when `/tmp` is tmpfs (the Arch default) or on another drive. Latent, because Studio
      writes the transcript cache first. Fixed: the file is copied beside its destination and
      renamed there.
- [x] Pinned-binary checksums exist for linux-x64 only; elsewhere `checkPinnedFile` reports "ok"
      with no check (linux-arm64 ffmpeg included). Fixed: the lock pins ffmpeg and ffprobe for
      every platform their packages ship (`npm run pin -w @ensemble/deps`), and a build with no
      pin is `unverified`, which blocks the launch.
- [x] The AppImage needs `libfuse2`, which Ubuntu 22.04 and later do not install by default; say so
      in the README or ship a fallback. Fixed: built on the static runtime, which needs only
      `fusermount3`; the README names that and `--appimage-extract-and-run`.
