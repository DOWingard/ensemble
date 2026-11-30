// Clip cache hashes depend on content, not on where a project lives: a copy (Save As, a moved
// projects folder) keeps its clips.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

// CONFIG reads the projects folder at import time, so it is set before the modules load.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-hash-'));
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
const {headerHashLines, readSceneHeader, sceneHash} = await import('../server/render/sources');

const fmt = {fps: 60, width: 1920, height: 1080};
const makeProject = (id: string, util = 'export const k = 1;\n', header = '// @scene beat=0 title="One"') => {
  const dir = path.join(root, 'projects', id);
  fs.mkdirSync(path.join(dir, 'scenes'), {recursive: true});
  fs.mkdirSync(path.join(dir, 'shared'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'shared', 'util.ts'), util);
  fs.writeFileSync(
    path.join(dir, 'scenes', 's01.tsx'),
    `${header}\nimport React from 'react';\nimport {k} from '../shared/util';\nexport default function One() {\n  return <div>{k}</div>;\n}\n`,
  );
  return dir;
};
const hashOf = (dir: string) => sceneHash(dir, 's01', fmt);

test('a copied project hashes like its original', () => {
  const a = makeProject('alpha-aaaa');
  const b = makeProject('alpha-copy-bbbb');
  assert.equal(hashOf(a), hashOf(b));
});

test('an edit to a file the scene imports still changes the hash', () => {
  const a = makeProject('beta-aaaa');
  const b = makeProject('beta-copy-bbbb', 'export const k = 2;\n');
  assert.notEqual(hashOf(a), hashOf(b));
});

test('a relative project path hashes like the absolute one', () => {
  const a = makeProject('gamma-aaaa');
  assert.equal(hashOf(path.relative(process.cwd(), a)), hashOf(a));
});

test('the stack of a scene is part of its hash, right after frameless', () => {
  const dir = makeProject('delta-aaaa', undefined, '// @scene beat=0 title="One" stack=math frameless=true');
  assert.deepEqual(headerHashLines(readSceneHeader(dir, 's01')), ['beat:0', 'frameless:true', 'stack:math']);
  // A header without stack= is on the default stack, whatever the channel is.
  assert.deepEqual(headerHashLines(readSceneHeader(makeProject('delta-bbbb'), 's01')), ['beat:0', 'frameless:false', 'stack:math']);
  assert.deepEqual(headerHashLines(null), ['beat:invalid', 'frameless:false', 'stack:math']);
});

test('a header naming its stack keeps the copy invariant', () => {
  const header = '// @scene beat=0 title="One" stack=math';
  assert.equal(hashOf(makeProject('eps-aaaa', undefined, header)), hashOf(makeProject('eps-copy-bbbb', undefined, header)));
});

test('a header with an unknown stack hashes as an invalid header', () => {
  const dir = makeProject('zeta-aaaa', undefined, '// @scene beat=0 title="One" stack=nosuch');
  assert.equal(readSceneHeader(dir, 's01'), null);
  assert.notEqual(hashOf(dir), hashOf(makeProject('zeta-bbbb')));
});

// ---------- voice timings: a clip follows its own beat on the frame grid ----------

type Timed = {
  audio: {file: string; duration: number};
  grid: {fps: number; total: number};
  beats: {index: number; start: number; end: number; text: string; from: number; frames: number}[];
  words: {text: string; word: string; beat: number; start: number; end: number; matched: boolean; frame: number; endFrame: number}[];
};
/** Three beats of four words on the 60 fps grid, each word 30 frames after the one before it. */
const timed = (): Timed => {
  const texts = ['one two three four', 'five six seven eight', 'nine ten eleven twelve'];
  const frames = [150, 160, 170];
  const from = [0, 150, 310];
  return {
    audio: {file: 'voiceover.wav', duration: 7.4},
    grid: {fps: 60, total: 480},
    beats: texts.map((text, index) => ({index, start: (from[index] + 12) / 60, end: (from[index] + 122) / 60, text, from: from[index], frames: frames[index]})),
    words: texts.flatMap((text, beat) =>
      text.split(' ').map((word, k) => ({text: word, word, beat, start: (from[beat] + 12 + 30 * k) / 60, end: (from[beat] + 32 + 30 * k) / 60, matched: true, frame: 12 + 30 * k, endFrame: 32 + 30 * k})),
    ),
  };
};
let stamp = Date.now() / 1000 - 10_000;
/** Writes the timings with a file time of their own: readers remember the file by time and size. */
const writeTimings = (dir: string, t: Timed) => {
  const file = path.join(dir, 'voice', 'timings.json');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify(t));
  stamp += 5;
  fs.utimesSync(file, stamp, stamp);
};
/** One scene per beat that takes only its cue, and a fourth on beat 1 that asks where it starts. */
const makeTimedProject = (id: string) => {
  const dir = makeProject(id);
  const scene = (beat: number, take: string) =>
    `// @scene beat=${beat} title="Beat ${beat}"\nimport React from 'react';\nimport {useScene} from '@studio/scene';\nexport default function S() {\n  const {${take}} = useScene();\n  return <div>{String(${take.split(',')[0]})}</div>;\n}\n`;
  for (const beat of [0, 1, 2]) fs.writeFileSync(path.join(dir, 'scenes', `s0${beat + 1}.tsx`), scene(beat, 'frames'));
  fs.writeFileSync(path.join(dir, 'scenes', 's02b.tsx'), scene(1, 'start, frames'));
  return dir;
};
const hashes = (dir: string) => Object.fromEntries(['s01', 's02', 's02b', 's03'].map((id) => [id, sceneHash(dir, id, fmt)]));
/** Scene ids whose hash differs between two readings. */
const changed = (a: Record<string, string>, b: Record<string, string>) => Object.keys(a).filter((id) => a[id] !== b[id]);

test('aligning the voiceover gives every clip another hash than it had without timings', () => {
  const dir = makeTimedProject('eta-aaaa');
  const before = hashes(dir);
  writeTimings(dir, timed());
  assert.deepEqual(changed(before, hashes(dir)), ['s01', 's02', 's02b', 's03']);
});

test('other seconds over the same frame grid keep every hash', () => {
  const dir = makeTimedProject('theta-aaaa');
  const t = timed();
  writeTimings(dir, t);
  const before = hashes(dir);
  // A louder take of the same recording: transcribed a few milliseconds off, the audio a little longer.
  writeTimings(dir, {
    ...t,
    audio: {...t.audio, duration: 7.43},
    beats: t.beats.map((b) => ({...b, start: b.start + 0.004, end: b.end - 0.006})),
    words: t.words.map((w) => ({...w, start: w.start + 0.004, end: w.end - 0.006})),
  });
  assert.deepEqual(changed(before, hashes(dir)), []);
});

test('rewording one beat changes only the scenes of that beat', () => {
  const dir = makeTimedProject('iota-aaaa');
  const t = timed();
  writeTimings(dir, t);
  const before = hashes(dir);
  // Beat 1 says another word in the same frames: its text and one word differ, nothing moves.
  const reworded = timed();
  reworded.beats[1].text = 'five six seven nine';
  reworded.words[7] = {...reworded.words[7], text: 'nine', word: 'nine'};
  writeTimings(dir, reworded);
  assert.deepEqual(changed(before, hashes(dir)), ['s02', 's02b']);
  // One word of beat 2 lands two frames later.
  const nudged = timed();
  nudged.words[9].frame += 2;
  writeTimings(dir, nudged);
  assert.deepEqual(changed(before, hashes(dir)), ['s03']);
});

test('a beat that only moves keeps its clip, unless its scene asks where it starts', () => {
  const dir = makeTimedProject('kappa-aaaa');
  const t = timed();
  writeTimings(dir, t);
  const before = hashes(dir);
  // Beat 0 is 18 frames longer; beats 1 and 2 start 18 frames later with the frames they had.
  const moved = timed();
  moved.beats[0].frames += 18;
  moved.beats[1].from += 18;
  moved.beats[2].from += 18;
  moved.grid.total += 18;
  writeTimings(dir, moved);
  assert.deepEqual(changed(before, hashes(dir)), ['s01', 's02b']);
  // The last beat grows: the video is longer, and no scene before it is touched, not even the one
  // that asks where it starts.
  const longer = timed();
  longer.beats[2].frames += 30;
  longer.grid.total += 30;
  writeTimings(dir, longer);
  assert.deepEqual(changed(before, hashes(dir)), ['s03']);
});

test.after(() => fs.rmSync(root, {recursive: true, force: true}));
