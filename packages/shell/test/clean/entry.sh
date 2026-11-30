#!/bin/sh
# Runs inside the clean-machine container. Mounted in: /repo (the repository, read-only),
# /app/Ensemble.AppImage (the package under test), /out (where the report goes) and, when the
# caller has one, /fixtures/project (a finished Studio project, read-only).
#
# The image has no Node, so the smoke runner is run by the application's own Electron acting as
# Node. Containers have no FUSE, so the AppImage is unpacked instead of mounted; what runs is the
# same AppRun and the same files.
set -eu

log() { printf '{"timestamp":"%s","level":"%s","context":"clean-entry","message":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2"; }

[ -f /app/Ensemble.AppImage ] || { log error "no package at /app/Ensemble.AppImage"; exit 2; }
[ -d /out ] && [ -w /out ] || { log error "/out is missing or cannot be written"; exit 2; }
for absent in node git ffmpeg claude; do
  if command -v "$absent" >/dev/null 2>&1; then log error "$absent is present in the image; this is not a clean machine"; exit 2; fi
done
# Some distributions' desktop libraries bring a system Python. The application must still use its
# own; the run checks where the transcription library's Python really is.
if command -v python3 >/dev/null 2>&1; then log info "the system has a Python; the application must not use it"; fi

# A sound server with a null sink whose monitor is the default input: Rekord records from it as it
# would from a microphone. The spoken fixture loops into the sink so the recording is not silence.
export XDG_RUNTIME_DIR="/tmp/runtime-$(id -u)"
mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
pulseaudio --start --exit-idle-time=-1 --log-target=file:/out/pulseaudio.log --disallow-exit || { log error "the sound server did not start"; exit 2; }
pactl load-module module-null-sink sink_name=clean_sink >/dev/null
pactl set-default-sink clean_sink
pactl set-default-source clean_sink.monitor
( while :; do paplay /fixtures/speech.wav 2>/dev/null || sleep 1; done ) &
log info "sound server ready"

cd "$HOME"
t0=$(date +%s)
/app/Ensemble.AppImage --appimage-extract >/dev/null || { log error "the package could not be unpacked"; exit 2; }
log info "package unpacked in $(( $(date +%s) - t0 )) s"

APP="$HOME/squashfs-root"
PROJECT=""
[ -f /fixtures/project/project.json ] && PROJECT="--project /fixtures/project"
# The Chromium sandbox needs kernel features a container does not grant; everything else runs as
# packaged. There is no graphics card in here, so nothing has to be kept away from one, and the
# application meets a machine without one the way a user's would.
# shellcheck disable=SC2086
ELECTRON_RUN_AS_NODE=1 exec "$APP/ensemble" /repo/packages/shell/test/smoke/run.mjs \
  --mode clean --app "$APP/AppRun" --app-arg=--no-sandbox --allow-gpu --keep /out/run \
  --speech /fixtures/speech.wav --speech-words "quick,brown,fox,lazy,dog,records,voice,video" $PROJECT "$@"
