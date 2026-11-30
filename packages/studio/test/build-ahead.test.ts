// The audio and the transcript of a build are made beside the steps before their stages: Whisper
// runs while the stage play's characters are added, the stages find the work done (or wait for
// it) and report it as their own, a failure stays with its stage and its message, a retry
// transcribes only what is not there, and a build that is cancelled or fails before its
// transcription has finished leaves no Whisper running. Whisper is a script and the agent a
// stand-in; the recording is converted with the real ffmpeg.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {ClaudeResult, ClaudeRunOptions} from '../server/agent/claude';
import type {StagePlay} from '../shared/stageplay';
import {comp, makeProject, verseSandbox} from './fixtures/verse';

const box = verseSandbox('build-ahead-test');

/** A Whisper that says in its project folder when it ran: `whisper.runs` (a line a run),
 * `whisper.pid`, `whisper.finished`; it fails where `whisper.fails` is, and takes as many tenths
 * of a second as `whisper.tenths` says (3 without it). */
const WHISPER = path.join(box.root, 'fake-whisper');
fs.writeFileSync(
  WHISPER,
  `#!/bin/sh
audio="$1"; shift
while [ $# -gt 0 ]; do [ "$1" = --output_dir ] && out="$2"; shift; done
echo run >> whisper.runs
echo $$ > whisper.pid
[ -f whisper.fails ] && { echo "no speech model" >&2; exit 3; }
echo "[00:00.000 --> 00:00.600]  hello world"
n=$(cat whisper.tenths 2>/dev/null || echo 3)
i=0; while [ $i -lt $n ]; do sleep 0.1; i=$((i+1)); done
name=$(basename "$audio"); name="\${name%.*}"
cat > "$out/$name.json" <<'JSON'
${JSON.stringify({segments: [{words: [{word: 'hello', start: 0.1, end: 0.4}, {word: 'world', start: 0.5, end: 0.9}]}]})}
JSON
echo done > whisper.finished
`,
  {mode: 0o755},
);
process.env.STUDIO_WHISPER_BIN = WHISPER;

const {buildSettled, cancelBuild, retryBuild, startBuild} = await import('../server/build/pipeline');
const {WHISPER_JSON, VOICEOVER_WAV, readWhisper} = await import('../server/build/audio');
const {stageplayDeps} = await import('../server/build/stageplayCast');
const {loadProject} = await import('../server/projects/store');

test.after(() => box.cleanup());

const PLAY = JSON.parse(fs.readFileSync(new URL('./fixtures/stageplay/last-pivot.json', import.meta.url), 'utf8')) as StagePlay;
/** The play with one character, new to the Channelverse, so the cast step has an entry to make. */
const playOf = (name: string): StagePlay => ({...PLAY, cast: [{name, key: name.toLowerCase(), description: `${name} of the test.`, lines: 2}], voices: {}});

/** `seconds` of silence as a 44.1 kHz stereo WAV, for the build to convert. */
const recording = (seconds: number): Buffer => {
  const rate = 44_100;
  const data = Buffer.alloc(Math.round(seconds * rate) * 4);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(2, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 4, 28);
  head.writeUInt16LE(4, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
};

const project = (id: string, o: {play?: string; seconds?: number} = {}) => {
  const dir = makeProject(box.projects, id, o.play ? {'stageplay.json': JSON.stringify(playOf(o.play))} : {});
  fs.mkdirSync(path.join(dir, 'assets'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'assets', 'original.wav'), recording(o.seconds ?? 1.2));
  return dir;
};
const has = (dir: string, name: string) => fs.existsSync(path.join(dir, name));
const runs = (dir: string) => (has(dir, 'whisper.runs') ? fs.readFileSync(path.join(dir, 'whisper.runs'), 'utf8').trim().split('\n').length : 0);
const alive = (dir: string) => {
  try {
    process.kill(Number(fs.readFileSync(path.join(dir, 'whisper.pid'), 'utf8')), 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (what: string, ok: () => boolean, ms = 10_000) => {
  const t0 = Date.now();
  while (!ok()) {
    if (Date.now() - t0 > ms) assert.fail(`waited ${ms} ms for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

// ---- the stand-in for the agent of the stage play's cast step: it writes the file it is asked for
let during: (o: ClaudeRunOptions) => Promise<void> = async () => undefined;
let castCalls = 0;
stageplayDeps.run = async (o) => {
  castCalls++;
  await during(o);
  const id = /^Channelverse entry: (\S+)$/m.exec(o.prompt)![1];
  for (const f of /^Files to write: (.*)$/m.exec(o.prompt)![1].split(', ')) box.write(f, comp(id[0].toUpperCase() + id.slice(1)));
  return {type: 'result', ok: true, text: '', sessionId: o.sessionId ?? 'session', durationMs: 1, costUsd: 0} satisfies ClaudeResult;
};
stageplayDeps.check = async () => ({ok: true, diagnostics: []});

test('the recording is converted and transcribed while the play\'s characters are added; the stages find it done', async () => {
  const id = 'ahead-1';
  const dir = project(id, {play: 'Yan'});
  let transcriptDuringCast = false;
  let stateDuringCast = '';
  during = async () => {
    // The cast step is still at work, and the transcript arrives beside it.
    await until('the transcript', () => has(dir, 'whisper.finished') && has(dir, WHISPER_JSON));
    transcriptDuringCast = true;
    const p = await loadProject(id);
    stateDuringCast = `${p.build.state}:${p.build.stage}`;
  };
  castCalls = 0;
  startBuild(id);
  await buildSettled(id);
  assert.equal(castCalls, 1);
  assert.equal(transcriptDuringCast, true, 'Whisper finished before the cast step did');
  assert.equal(stateDuringCast, 'running:queued', 'no stage had started yet');
  const p = await loadProject(id);
  // The stages after it ran on that work; the build stops where it needs an agent.
  assert.equal(p.build.state, 'failed');
  assert.equal(p.build.stage, 'plan', p.build.error);
  assert.ok(Math.abs(p.audio!.duration - 1.2) < 0.05, `the voiceover's length is the recording's: ${p.audio!.duration}`);
  assert.equal(p.audio!.file, VOICEOVER_WAV);
  assert.ok(fs.statSync(path.join(dir, VOICEOVER_WAV)).size > 1024);
  assert.equal(readWhisper(path.join(dir, WHISPER_JSON))?.segments?.[0].words?.length, 2);
  assert.equal(runs(dir), 1, 'transcribed once');
  assert.ok(has(dir, 'brief.md'), 'the prepare stage did the rest of its work');

  // A retry finds both stages done: nothing is converted or transcribed again.
  during = async () => undefined;
  retryBuild(id);
  await buildSettled(id);
  assert.equal(runs(dir), 1);
  assert.equal((await loadProject(id)).build.stage, 'plan');
});

test('a transcription that fails beside the cast step fails the build at its own stage, with its own message', async () => {
  const id = 'ahead-2';
  const dir = project(id, {play: 'Bea'});
  fs.writeFileSync(path.join(dir, 'whisper.fails'), '');
  let stateAfterFailure = '';
  during = async () => {
    await until('Whisper to have run', () => runs(dir) === 1 && !alive(dir));
    await new Promise((r) => setTimeout(r, 100));
    const p = await loadProject(id);
    stateAfterFailure = `${p.build.state}:${p.build.stage}:${p.build.error ?? ''}`;
  };
  startBuild(id);
  await buildSettled(id);
  assert.equal(stateAfterFailure, 'running:queued:', 'the cast step went on undisturbed');
  let p = await loadProject(id);
  assert.deepEqual([p.build.state, p.build.stage], ['failed', 'transcribe']);
  assert.match(p.build.error!, /^Whisper failed \(exit 3\): no speech model/);
  assert.equal(p.build.stageplay?.done, true, 'the characters were added all the same');
  assert.ok(p.audio && p.audio.duration > 1, 'the prepare stage finished');

  // The retry transcribes again (the audio stands), and gets past the stage.
  fs.rmSync(path.join(dir, 'whisper.fails'));
  during = async () => undefined;
  retryBuild(id);
  await buildSettled(id);
  p = await loadProject(id);
  assert.equal(runs(dir), 2);
  assert.deepEqual([p.build.state, p.build.stage], ['failed', 'plan']);
  assert.ok(readWhisper(path.join(dir, WHISPER_JSON)));
});

test('a recording that cannot be used fails the build at the prepare stage as before, and Whisper never starts', async () => {
  const id = 'ahead-3';
  const dir = project(id, {seconds: 0.2});
  startBuild(id);
  await buildSettled(id);
  const p = await loadProject(id);
  assert.deepEqual([p.build.state, p.build.stage], ['failed', 'prepare']);
  assert.match(p.build.error!, /^The recording is too short to build a video \(0\.20 s\)\.$/);
  assert.equal(runs(dir), 0);
});

test('a cancelled build leaves no Whisper running and no transcript', async () => {
  const id = 'ahead-4';
  const dir = project(id, {play: 'Cal'});
  fs.writeFileSync(path.join(dir, 'whisper.tenths'), '300');
  let release = () => undefined as void;
  const held = new Promise<void>((r) => (release = r));
  during = (o) => Promise.race([held, new Promise<void>((r) => o.signal?.addEventListener('abort', () => r()))]);
  castCalls = 0;
  startBuild(id);
  await until('Whisper to start beside the cast step', () => castCalls === 1 && runs(dir) === 1 && alive(dir));
  const t0 = Date.now();
  const cancelling = cancelBuild(id);
  release();
  assert.equal(await cancelling, true);
  await buildSettled(id);
  assert.ok(Date.now() - t0 < 5000, 'the build did not wait for the transcription');
  await until('Whisper to be gone', () => !alive(dir), 3000);
  assert.equal(has(dir, 'whisper.finished'), false);
  assert.equal(readWhisper(path.join(dir, WHISPER_JSON)), null);
  during = async () => undefined;
});

test('a build that fails before its transcription has finished stops it', async () => {
  const id = 'ahead-5';
  const dir = project(id, {play: 'Dov'});
  fs.writeFileSync(path.join(dir, 'whisper.tenths'), '300');
  // The step after the characters cannot write the brief: the build fails while Whisper works.
  fs.symlinkSync(path.join(dir, 'no-such-folder', 'brief.md'), path.join(dir, 'brief.md'));
  during = () => until('Whisper to start', () => runs(dir) === 1 && alive(dir));
  castCalls = 0;
  const t0 = Date.now();
  startBuild(id);
  await buildSettled(id);
  assert.ok(Date.now() - t0 < 10_000, 'the build did not wait for the transcription');
  assert.equal(castCalls, 1);
  const p = await loadProject(id);
  assert.deepEqual([p.build.state, p.build.stage], ['failed', 'queued']);
  assert.match(p.build.error!, /brief\.md/);
  assert.equal(runs(dir), 1, 'Whisper had started');
  await until('Whisper to be gone', () => !alive(dir), 3000);
  assert.equal(has(dir, 'whisper.finished'), false);
  assert.equal(readWhisper(path.join(dir, WHISPER_JSON)), null, 'a retry transcribes again');
  during = async () => undefined;
});
