// The stack's voice-timings script transcribes into the system's temporary folder and installs the
// result as the project's transcript cache. Those two are often on different filesystems (a tmpfs
// /tmp, a workspace on a second drive), where a plain rename is refused.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const SCRIPT = path.resolve(import.meta.dirname, '..', '..', 'stack', 'scripts', 'voice-timings.mjs');

/** A stand-in for Whisper: writes word timestamps where the real one would, or fails when told to. */
const fakeWhisper = (dir: string) => {
  const bin = path.join(dir, 'whisper');
  const words = [
    {word: ' Hello', start: 0.1, end: 0.4, probability: 0.9},
    {word: ' world', start: 0.5, end: 0.9, probability: 0.9},
  ];
  fs.writeFileSync(
    bin,
    `#!/bin/sh
[ -n "$FAKE_WHISPER_FAILS" ] && { echo "no speech model" >&2; exit 3; }
audio="$1"; shift
while [ $# -gt 0 ]; do [ "$1" = --output_dir ] && out="$2"; shift; done
name=$(basename "$audio"); name="\${name%.*}"
cat > "$out/$name.json" <<'JSON'
${JSON.stringify({segments: [{words}]})}
JSON
`,
    {mode: 0o755},
  );
  return bin;
};

/** Two folders on different filesystems, or null where this machine has only one to offer. */
const twoFilesystems = () => {
  const here = path.resolve(import.meta.dirname, '..');
  const candidates = [os.tmpdir(), '/dev/shm', here].filter((d) => fs.existsSync(d));
  const byDev = new Map(candidates.map((d) => [fs.statSync(d).dev, d]));
  if (byDev.size < 2) return null;
  const [a, b] = [...byDev.values()];
  return {temp: fs.mkdtempSync(path.join(a, 'timings-tmp-')), project: fs.mkdtempSync(path.join(b, 'timings-project-'))};
};

const run = (dirs: {temp: string; project: string}, env: Record<string, string> = {}) => {
  fs.writeFileSync(path.join(dirs.project, 'script.md'), 'Hello world\n');
  fs.writeFileSync(path.join(dirs.project, 'take.wav'), '');
  return spawnSync(process.execPath, [SCRIPT, path.join(dirs.project, 'take.wav'), path.join(dirs.project, 'script.md'), path.join(dirs.project, 'voice', 'timings.json')], {
    encoding: 'utf8',
    env: {...process.env, TMPDIR: dirs.temp, WHISPER_BIN: fakeWhisper(dirs.project), ...env},
  });
};

test('the transcript cache is installed across filesystems, and nothing temporary is left behind', (t) => {
  const dirs = twoFilesystems();
  if (!dirs) return t.skip('this machine has one filesystem to test with');
  try {
    // The output folder does not exist yet either: the script makes it.
    const r = run(dirs);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const cache = path.join(dirs.project, 'voice', 'timings.whisper.json');
    assert.equal(JSON.parse(fs.readFileSync(cache, 'utf8')).segments[0].words.length, 2);
    const timings = JSON.parse(fs.readFileSync(path.join(dirs.project, 'voice', 'timings.json'), 'utf8'));
    assert.deepEqual(timings.words.map((w: {word: string; start: number}) => [w.word, w.start]), [['hello', 0.1], ['world', 0.5]]);
    assert.deepEqual(fs.readdirSync(dirs.temp), [], 'the temporary transcription folder is removed');
    assert.deepEqual(fs.readdirSync(path.join(dirs.project, 'voice')).sort(), ['timings.json', 'timings.whisper.json']);
  } finally {
    fs.rmSync(dirs.temp, {recursive: true, force: true});
    fs.rmSync(dirs.project, {recursive: true, force: true});
  }
});

test('a failed transcription says why, leaves no cache and removes its temporary folder', (t) => {
  const dirs = twoFilesystems();
  if (!dirs) return t.skip('this machine has one filesystem to test with');
  try {
    const r = run(dirs, {FAKE_WHISPER_FAILS: '1'});
    assert.equal(r.status, 1);
    const failure = r.stderr.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((l) => l.level === 'error');
    assert.equal(failure?.message, 'whisper failed');
    assert.equal(failure?.status, 3);
    assert.match(failure?.stderr, /no speech model/);
    assert.equal(fs.existsSync(path.join(dirs.project, 'voice')), false);
    assert.deepEqual(fs.readdirSync(dirs.temp), []);
  } finally {
    fs.rmSync(dirs.temp, {recursive: true, force: true});
    fs.rmSync(dirs.project, {recursive: true, force: true});
  }
});
