// The frame grid of the voice timings: every reader (the stack's timeline, the server's frame
// tables, the agents' CLI) counts the same frames, a stored grid wins over the seconds at the frame
// rate it was made for, and a beat that is kept takes its frames with it when it moves.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {gridOf, gridProblem as stackGridProblem, voiceTimeline} from '../../stack/src/lib/voice';
import {beatSlots, defaultCuts, gridFor, gridProblem, hasStoredGrid, planProblem, projectionOf, sceneWords, stampGrid, type GridPlan} from '../server/build/timing';
import type {VoiceTimings} from '../shared/types';

// CONFIG reads the projects folder at import time, so it is set before the modules load.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-grid-'));
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
const {align, AlignmentError} = await import('../server/build/audio');

// ---------------------------------------------------------------- synthetic timings

const r3 = (v: number) => Math.round(v * 1000) / 1000;
const wordOf = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Timings as the aligner writes them (no grid): each beat's words `step` apart from `t0`, `len` long. */
const timingsOf = (beats: {text: string; t0: number; step?: number; len?: number}[], duration: number): VoiceTimings => {
  const words: VoiceTimings['words'] = [];
  const out = beats.map((b, index) => {
    const texts = b.text.split(' ');
    texts.forEach((text, k) => {
      const start = r3(b.t0 + k * (b.step ?? 0.3));
      words.push({text, word: wordOf(text), beat: index, start, end: r3(start + (b.len ?? 0.25)), matched: true});
    });
    const own = words.filter((w) => w.beat === index);
    return {index, start: own[0].start, end: own[own.length - 1].end, text: b.text};
  });
  return {audio: {file: 'voiceover.wav', duration}, source: {transcript: 'timings.whisper.json', model: 'base'}, beats: out, words};
};

/** Three beats whose cuts at 30 fps are 0, 79, 145 and 228. */
const three = () =>
  timingsOf(
    [
      {text: 'We raised 20 million in March.', t0: 0.5},
      {text: 'Nobody thought it would work.', t0: 3.0},
      {text: 'Then the numbers came in.', t0: 5.2},
    ],
    7.0,
  );

/** The frame maths every reader used before the grid was stored, kept here to hold the default to it. */
const legacySlots = (t: VoiceTimings, fps: number, tail = 0.6) => {
  const b = t.beats;
  const cuts = [0, ...b.slice(1).map((x, i) => (b[i].end + x.start) / 2), Math.max(t.audio.duration, b[b.length - 1].end) + tail];
  const frameAt = cuts.map((c) => Math.round(c * fps));
  return b.map((x, i) => ({beat: i, start: frameAt[i] / fps, frames: frameAt[i + 1] - frameAt[i], text: x.text}));
};
const legacyWords = (t: VoiceTimings, fps: number, beat: number) => {
  const slot = legacySlots(t, fps)[beat];
  return t.words.filter((w) => w.beat === beat).map((w) => ({frame: Math.round((w.start - slot.start) * fps), endFrame: Math.round((w.end - slot.start) * fps), text: w.text, word: w.word}));
};

/** A generator that gives the same numbers on every run. */
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
};
const randomTimings = (seed: number): VoiceTimings => {
  const rnd = seeded(seed);
  let t = 0.2 + rnd();
  const beats = Array.from({length: 2 + Math.floor(rnd() * 6)}, (_, i) => {
    const n = 1 + Math.floor(rnd() * 9);
    const step = 0.18 + rnd() * 0.3;
    const b = {text: Array.from({length: n}, (_, k) => `w${i}x${k}`).join(' '), t0: r3(t), step: r3(step), len: r3(step * (0.5 + rnd() * 0.45))};
    t += n * step + 0.15 + rnd() * 1.5;
    return b;
  });
  return timingsOf(beats, r3(t + rnd()));
};

const slotFrames = (t: VoiceTimings, fps: number) => beatSlots(t, fps).map((s) => [s.from, s.frames]);

// ---------------------------------------------------------------- the default grid

test('the cuts of the example sit at the silence midpoints, with the tail after the audio', () => {
  assert.deepEqual(defaultCuts(three(), 30), [0, 79, 145, 228]);
  assert.deepEqual(slotFrames(three(), 30), [[0, 79], [79, 66], [145, 83]]);
  assert.deepEqual(defaultCuts({...three(), beats: [], words: []}, 30), []);
});

test('timings without a grid give exactly the frames they always gave', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const t = randomTimings(seed);
    for (const fps of [24, 30, 60]) {
      const old = legacySlots(t, fps);
      assert.deepEqual(beatSlots(t, fps).map(({beat, start, frames, text}) => ({beat, start, frames, text})), old, `slots, seed ${seed} at ${fps} fps`);
      for (let b = 0; b < t.beats.length; b++) assert.deepEqual(sceneWords(t, fps, b), legacyWords(t, fps, b), `words of beat ${b}, seed ${seed} at ${fps} fps`);
      assert.equal(hasStoredGrid(t, fps), false);
    }
  }
});

test('the stack timeline and the server frame tables agree, with and without a stored grid', () => {
  const agree = (t: VoiceTimings, fps: number, label: string) => {
    const g = gridOf(t, fps);
    const T = voiceTimeline(t, fps);
    const slots = beatSlots(t, fps);
    assert.equal(g.stored, hasStoredGrid(t, fps), label);
    assert.equal(T.totalFrames, slots[slots.length - 1].from + slots[slots.length - 1].frames, label);
    assert.deepEqual(T.scenes, slots.map((s) => ({start: s.start, frames: s.frames})), label);
    for (let b = 0; b < t.beats.length; b++) {
      assert.deepEqual(g.beats[b].words, sceneWords(t, fps, b).map(({text, word, frame, endFrame}) => ({text, word, frame, endFrame})), `${label}, beat ${b}`);
    }
  };
  for (let seed = 50; seed < 70; seed++) {
    const t = randomTimings(seed);
    agree(t, 30, `no grid, seed ${seed}`);
    agree(gridFor(t, 30), 30, `stamped at 30, seed ${seed}`);
    agree(gridFor(t, 30), 60, `stamped at 30 read at 60, seed ${seed}`);
  }
  // A grid whose cuts are not the silence midpoints.
  const moved = gridFor(three(), 30, {cuts: [0, 85, 150, 228], keep: []});
  agree(moved, 30, 'cuts off the midpoint');
  assert.deepEqual(slotFrames(moved, 30), [[0, 85], [85, 65], [150, 78]]);
});

// ---------------------------------------------------------------- the stored grid

test('stamping without a plan stores the frames the seconds give', () => {
  for (let seed = 80; seed < 100; seed++) {
    const t = randomTimings(seed);
    for (const fps of [30, 60]) {
      const stamp = stampGrid(t, fps);
      assert.deepEqual({moved: stamp.moved, clamped: stamp.clamped, kept: stamp.kept}, {moved: 0, clamped: 0, kept: 0});
      const g = stamp.timings;
      assert.equal(gridProblem(g), null);
      assert.equal(stackGridProblem(g), null);
      assert.equal(hasStoredGrid(g, fps), true);
      assert.deepEqual(slotFrames(g, fps), slotFrames(t, fps));
      for (let b = 0; b < t.beats.length; b++) assert.deepEqual(sceneWords(g, fps, b), sceneWords(t, fps, b));
      // The seconds are untouched: they still say where the words are in the audio.
      assert.deepEqual(g.words.map((w) => [w.start, w.end]), t.words.map((w) => [w.start, w.end]));
      assert.deepEqual(Object.keys(g), ['audio', 'source', 'grid', 'beats', 'words']);
    }
  }
});

test('a stored grid wins at its frame rate and is ignored at another', () => {
  const t = three();
  const g = gridFor(t, 30, {cuts: [0, 85, 150, 240], keep: []});
  assert.deepEqual(g.grid, {fps: 30, total: 240});
  assert.deepEqual(slotFrames(g, 30), [[0, 85], [85, 65], [150, 90]]);
  assert.equal(voiceTimeline(g, 30).totalFrames, 240);
  // "Nobody" starts at 3.0 s = frame 90, five frames into a beat that starts at frame 85.
  assert.equal(sceneWords(g, 30, 1)[0].frame, 5);
  assert.equal(sceneWords(g, 30, 1)[1].frame, 14);
  // At 60 fps the stored whole numbers mean nothing: the frames follow from the seconds.
  assert.equal(hasStoredGrid(g, 60), false);
  assert.deepEqual(slotFrames(g, 60), slotFrames(t, 60));
  assert.deepEqual(sceneWords(g, 60, 1), sceneWords(t, 60, 1));
  assert.equal(gridOf(g, 60).stored, false);
});

test('only the seconds changing leaves a stored grid, and so every projection, as it was', () => {
  const g = gridFor(three(), 30);
  const louder: VoiceTimings = {...g, audio: {...g.audio, duration: 9}, beats: g.beats.map((b) => ({...b, start: b.start + 0.013, end: b.end + 0.013})), words: g.words.map((w) => ({...w, start: w.start + 0.013, end: w.end + 0.013}))};
  for (let b = 0; b < 3; b++) assert.deepEqual(projectionOf(louder, 30, b), projectionOf(g, 30, b));
  assert.deepEqual(slotFrames(louder, 30), slotFrames(g, 30));
  assert.equal(projectionOf(g, 30, 3), null);
  assert.equal(projectionOf(g, 30, -1), null);
});

test('a kept beat takes its frames with it when the beat before it grows', () => {
  const old = gridFor(three(), 30);
  // Beat 0 re-recorded with one more word; beats 1 and 2 are the old audio 0.6 s later.
  const raw = timingsOf(
    [
      {text: 'We raised 30 million dollars in March.', t0: 0.5},
      {text: 'Nobody thought it would work.', t0: 3.6},
      {text: 'Then the numbers came in.', t0: 5.8},
    ],
    7.6,
  );
  const keep = [1, 2].map((beat) => ({beat, frames: old.beats[beat].frames as number, words: old.words.filter((w) => w.beat === beat).map((w) => ({frame: w.frame as number, endFrame: w.endFrame as number}))}));
  const plan: GridPlan = {cuts: [0, 97, 163, 246], keep};
  assert.equal(planProblem(raw, plan), null);
  const stamp = stampGrid(raw, 30, plan);
  assert.equal(stamp.kept, 2);
  const next = stamp.timings;
  assert.equal(gridProblem(next), null);
  assert.deepEqual(next.grid, {fps: 30, total: 246});
  assert.deepEqual(next.beats.map((b) => [b.from, b.frames]), [[0, 97], [97, 66], [163, 83]]);
  // Moved by 18 frames, and yet what a scene of beat 1 or 2 sees is identical.
  for (const b of [1, 2]) assert.deepEqual(projectionOf(next, 30, b), projectionOf(old, 30, b));
  assert.notDeepEqual(projectionOf(next, 30, 0), projectionOf(old, 30, 0));
  // The seconds are the new audio's.
  assert.equal(next.words.find((w) => w.word === 'nobody')?.start, 3.6);
  assert.equal(sceneWords(next, 30, 1)[0].frame, 11);
});

test('a plan that does not fit the timings is named, and stamping it throws', () => {
  const raw = three();
  const kept = (over: Partial<GridPlan['keep'][number]> = {}) => ({beat: 1, frames: 66, words: sceneWords(raw, 30, 1).map(({frame, endFrame}) => ({frame, endFrame})), ...over});
  const cases: [string, GridPlan, RegExp][] = [
    ['too few cuts', {cuts: [0, 79, 145], keep: []}, /3 cuts for 3 beats/],
    ['first cut not 0', {cuts: [1, 79, 145, 228], keep: []}, /first cut/],
    ['cuts not increasing', {cuts: [0, 145, 145, 228], keep: []}, /not after cut/],
    ['cut not whole', {cuts: [0, 79.5, 145, 228], keep: []}, /not a whole frame/],
    ['kept beat missing', {cuts: [0, 79, 145, 228], keep: [kept({beat: 7})]}, /does not exist/],
    ['kept twice', {cuts: [0, 79, 145, 228], keep: [kept(), kept()]}, /kept twice/],
    ['kept length differs from its cuts', {cuts: [0, 79, 150, 228], keep: [kept()]}, /66 frames long, its cuts are 71 apart/],
    ['kept word count', {cuts: [0, 79, 145, 228], keep: [kept({words: [{frame: 0, endFrame: 4}]})]}, /1 word frames for 5 words/],
    ['kept word outside', {cuts: [0, 79, 145, 228], keep: [kept({words: kept().words.map((w, i) => (i === 4 ? {frame: 60, endFrame: 70} : w))})]}, /outside the beat or out of order/],
    ['kept words out of order', {cuts: [0, 79, 145, 228], keep: [kept({words: kept().words.map((w, i) => (i === 1 ? {frame: 0, endFrame: 3} : i === 0 ? {frame: 5, endFrame: 6} : w))})]}, /out of order/],
  ];
  for (const [label, plan, re] of cases) {
    assert.match(planProblem(raw, plan) ?? '', re, label);
    assert.throws(() => stampGrid(raw, 30, plan), /does not fit the timings/, label);
  }
  assert.equal(planProblem(raw, {cuts: [0, 79, 145, 228], keep: [kept()]}), null);
});

test('a stamped grid is always consistent: a beat with no room gets a frame, a stray word is brought inside', () => {
  // The middle beat's only word lies inside the silence so that both its cuts round to one frame.
  const squeezed: VoiceTimings = {
    audio: {file: 'voiceover.wav', duration: 3},
    beats: [
      {index: 0, start: 0.2, end: 1.0, text: 'one'},
      {index: 1, start: 1.0, end: 1.0, text: 'two'},
      {index: 2, start: 1.0, end: 2.0, text: 'three'},
    ],
    words: [
      {text: 'one', word: 'one', beat: 0, start: 0.2, end: 1.0, matched: true},
      {text: 'two', word: 'two', beat: 1, start: 1.0, end: 1.0, matched: false},
      {text: 'three', word: 'three', beat: 2, start: 1.0, end: 2.0, matched: true},
    ],
  };
  assert.deepEqual(defaultCuts(squeezed, 30), [0, 30, 30, 108]);
  const a = stampGrid(squeezed, 30);
  assert.equal(a.moved, 1);
  assert.deepEqual(a.timings.beats.map((b) => [b.from, b.frames]), [[0, 30], [30, 1], [31, 77]]);
  assert.equal(gridProblem(a.timings), null);

  // A word that starts before its beat, one that ends after it, and one that starts before the word before it.
  const stray = three();
  stray.words[6].start = 2.5; // "Nobody", 4 frames before the cut at frame 79
  stray.words[10].end = 5.1; // "work.", 8 frames past the cut at frame 145
  stray.words[13].start = 5.3; // "numbers" before "the"
  const b = stampGrid(stray, 30);
  assert.equal(b.clamped, 3);
  assert.equal(gridProblem(b.timings), null);
  assert.equal(stackGridProblem(b.timings), null);
  assert.equal(b.timings.words[6].frame, 0);
  assert.equal(b.timings.words[10].endFrame, 66);
  assert.equal(b.timings.words[13].frame, b.timings.words[12].frame);
  assert.throws(() => stampGrid({...three(), beats: [], words: []}, 30), /no beats/);
  assert.throws(() => stampGrid({...three(), words: [{...three().words[0], beat: 9}]}, 30), /does not exist/);
});

test('each way a stored grid can be broken is named, and every reader then counts from the seconds', () => {
  const good = () => structuredClone(gridFor(three(), 30, {cuts: [0, 85, 150, 240], keep: []}));
  const breaks: [string, (t: VoiceTimings) => void, RegExp][] = [
    ['the first beat does not start at 0', (t) => (t.beats[0].from = 1), /beat 0 starts at frame 1/],
    ['a gap between two beats', (t) => (t.beats[1].from = 86), /beat 1 starts at frame 86, the beat before it ends at 85/],
    ['a beat without frames', (t) => ((t.beats[1].frames = 0), (t.beats[2].from = 85)), /beat 1 is 0 frames long/],
    ['a beat without a first frame', (t) => delete t.beats[2].from, /beat 2 has no whole from\/frames/],
    ['a length that is not whole', (t) => (t.beats[0].frames = 85.5), /beat 0 has no whole from\/frames/],
    ['a total that is not the end of the last beat', (t) => (t.grid!.total = 241), /grid.total is 241, the last beat ends at 240/],
    ['a frame rate that is not a rate', (t) => (t.grid!.fps = 0), /grid.fps/],
    ['a word before its beat', (t) => (t.words[6].frame = -1), /word 6 lies outside its beat/],
    ['a word that ends before it starts', (t) => (t.words[6].endFrame = (t.words[6].frame as number) - 1), /word 6 lies outside its beat/],
    ['a word that ends after its beat', (t) => (t.words[10].endFrame = 66), /word 10 lies outside its beat/],
    ['words out of order', (t) => (t.words[7].frame = (t.words[6].frame as number) - 1), /word 7 starts before the word before it/],
    ['a word without frames', (t) => delete t.words[3].endFrame, /word 3 has no whole frame\/endFrame/],
    ['a word in a beat that does not exist', (t) => (t.words[3].beat = 5), /word 3 is in beat 5/],
  ];
  const plain = three();
  for (const [label, damage, re] of breaks) {
    const t = good();
    damage(t);
    assert.match(gridProblem(t) ?? '', re, label);
    assert.equal(stackGridProblem(t), gridProblem(t), label);
    assert.equal(hasStoredGrid(t, 30), false, label);
    assert.deepEqual(slotFrames(t, 30), slotFrames(plain, 30), label);
    assert.deepEqual(voiceTimeline(t, 30).scenes, voiceTimeline(plain, 30).scenes, label);
    assert.equal(gridOf(t, 30).stored, false, label);
  }
  assert.equal(gridProblem(good()), null);
  assert.equal(gridProblem(plain), 'no grid');
});

test('timings with a damaged grid are still read: the project stays aligned', async () => {
  const store = await import('../server/projects/store');
  const id = 'grid-aaaa';
  const dir = path.join(root, 'projects', id);
  fs.mkdirSync(path.join(dir, 'voice'), {recursive: true});
  const broken = structuredClone(gridFor(three(), 30));
  broken.beats[1].from = 80;
  fs.writeFileSync(path.join(dir, 'voice', 'timings.json'), JSON.stringify(broken));
  const read = await store.readTimings(id);
  assert.ok(read, 'the timings are read');
  assert.deepEqual(slotFrames(read, 30), slotFrames(three(), 30));
  // Timings whose words carry no times are not timings.
  fs.writeFileSync(path.join(dir, 'voice', 'timings.json'), JSON.stringify({...three(), words: [{text: 'x', word: 'x', beat: 0}]}));
  // A different size, so the cached read is not reused.
  assert.equal(await store.readTimings(id), null);
});

// ---------------------------------------------------------------- cues

test('a cue is a frame of the beat itself: the same wherever the beat sits', () => {
  const old = gridFor(three(), 30);
  const T = voiceTimeline(old, 30);
  // "thought" starts at 3.3 s = frame 99, twenty frames into a beat that starts at frame 79.
  assert.equal(T.cue(1, 'thought it'), 20);
  const workEnds = sceneWords(old, 30, 1)[4].endFrame;
  assert.equal(T.cue(1, 'work', {end: true}), workEnds);
  assert.equal(T.cue(1, 'thought', {offset: -0.2}), 14);
  // The offset is turned into whole frames by itself: 0.25 s is 7.5 frames, rounded to 8.
  assert.equal(T.cue(1, 'thought', {offset: 0.25}), 28);
  assert.equal(T.cue(2, 'the', {nth: 0}), 20);
  assert.equal(T.at(1, 'thought it'), (79 + 20) / 30);
  assert.equal(T.at(1, 'work', {end: true}), (79 + workEnds) / 30);
  assert.throws(() => T.cue(1, 'numbers'), /cue "numbers" not found in beat 1/);
  assert.throws(() => T.cue(9, 'thought'), /not found in beat 9/);

  // The same beat 18 frames later: every cue is the same frame, only `at` moves.
  const keep = [1, 2].map((beat) => ({beat, frames: old.beats[beat].frames as number, words: old.words.filter((w) => w.beat === beat).map((w) => ({frame: w.frame as number, endFrame: w.endFrame as number}))}));
  const later = voiceTimeline(gridFor({...three(), audio: {file: 'voiceover.wav', duration: 7.6}}, 30, {cuts: [0, 97, 163, 246], keep}), 30);
  assert.equal(later.cue(1, 'thought it'), 20);
  assert.equal(later.cue(1, 'thought', {offset: 0.25}), 28);
  assert.equal(later.at(1, 'thought it'), (97 + 20) / 30);
  assert.equal(later.scenes[1].start, 97 / 30);
  assert.throws(() => voiceTimeline({...three(), beats: [], words: []}, 30), /no beats/);
});

test('timings without a word list still give a timeline', () => {
  const bare = {audio: {file: 'voiceover.wav', duration: 4}, beats: [{index: 0, start: 0.2, end: 3.8, text: 'One beat.'}]} as unknown as VoiceTimings;
  const T = voiceTimeline(bare, 30);
  assert.deepEqual(T.scenes, [{start: 0, frames: 138}]);
  assert.deepEqual(T.grid.beats[0].words, []);
});

// ---------------------------------------------------------------- the aligner stamps the grid

/** A project folder the aligner can run in: narration, a recording (silence) and the transcript of
 * it, which the aligner reuses instead of transcribing. */
const alignable = (id: string, paragraphs: string[], heard: {word: string; start: number; end: number}[]) => {
  const dir = path.join(root, 'projects', id);
  fs.mkdirSync(path.join(dir, 'assets'), {recursive: true});
  fs.mkdirSync(path.join(dir, 'voice'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'SCRIPT.md'), `# Script\n\n## Read-aloud version\n\n${paragraphs.join('\n\n')}\n`);
  // One second of 16-bit mono silence at 8 kHz.
  const samples = 8000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  fs.writeFileSync(path.join(dir, 'assets', 'voiceover.wav'), wav);
  fs.writeFileSync(path.join(dir, 'voice', 'timings.whisper.json'), JSON.stringify({segments: [{start: 0, end: 10, text: '', words: heard.map((h) => ({...h, word: ` ${h.word}`, probability: 0.9}))}]}));
  return dir;
};
const heardOf = (t: VoiceTimings) => t.words.map((w) => ({word: w.text, start: w.start, end: w.end}));

test('aligning stamps the grid for the given frame rate, and a plan keeps the frames it names', async () => {
  const source = timingsOf(
    [
      {text: 'We raised thirty million dollars in March.', t0: 0.5},
      {text: 'Nobody thought it would work.', t0: 3.6},
    ],
    5.4,
  );
  const dir = alignable('align-aaaa', source.beats.map((b) => b.text), heardOf(source));
  const file = path.join(dir, 'voice', 'timings.json');

  const plain = await align('align-aaaa', dir, 0.8, {fps: 30});
  assert.deepEqual({beats: plain.beats, matchRate: plain.matchRate, planned: plain.planned, kept: plain.kept}, {beats: 2, matchRate: 1, planned: false, kept: 0});
  const stamped = JSON.parse(fs.readFileSync(file, 'utf8')) as VoiceTimings;
  assert.equal(stamped.grid?.fps, 30);
  assert.equal(gridProblem(stamped), null);
  // What was stamped is what the seconds give.
  const {grid: _grid, ...rest} = stamped;
  const bare: VoiceTimings = {...rest, beats: stamped.beats.map(({from: _f, frames: _n, ...b}) => b), words: stamped.words.map(({frame: _a, endFrame: _b, ...w}) => w)};
  assert.deepEqual(slotFrames(stamped, 30), slotFrames(bare, 30));
  assert.deepEqual(sceneWords(stamped, 30, 1), sceneWords(bare, 30, 1));
  assert.equal(stamped.beats[1].from, 92);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'voice')).sort(), ['timings.json', 'timings.whisper.json'], 'nothing temporary is left beside the timings');

  // The same alignment with a plan: beat 1 keeps a length and word frames of its own.
  const total = stamped.grid!.total;
  const words = sceneWords(stamped, 30, 1).map(({frame, endFrame}) => ({frame: frame + 2, endFrame: endFrame + 2}));
  const planned = await align('align-aaaa', dir, 0.8, {fps: 30, plan: {cuts: [0, 95, total], keep: [{beat: 1, frames: total - 95, words}]}});
  assert.deepEqual({planned: planned.planned, kept: planned.kept}, {planned: true, kept: 1});
  const kept = JSON.parse(fs.readFileSync(file, 'utf8')) as VoiceTimings;
  assert.equal(kept.beats[1].from, 95);
  assert.deepEqual(sceneWords(kept, 30, 1).map(({frame, endFrame}) => ({frame, endFrame})), words);

  // A plan that does not fit is dropped: the grid follows from the seconds, and the result says so.
  const dropped = await align('align-aaaa', dir, 0.8, {fps: 30, plan: {cuts: [0, 95], keep: []}});
  assert.deepEqual({planned: dropped.planned, kept: dropped.kept}, {planned: false, kept: 0});
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), stamped);
});

test('narration that does not match the recording fails before any grid is stamped', async () => {
  const source = timingsOf([{text: 'alpha beta gamma delta epsilon', t0: 0.5}], 3);
  const dir = alignable('align-bbbb', ['one two three four five'], heardOf(source));
  await assert.rejects(align('align-bbbb', dir, 0.8, {fps: 30}), (e: unknown) => e instanceof AlignmentError && e.matchRate === 0);
  const left = JSON.parse(fs.readFileSync(path.join(dir, 'voice', 'timings.json'), 'utf8')) as VoiceTimings;
  assert.equal(left.grid, undefined);
});

// ---------------------------------------------------------------- the agents' CLI

/** Runs the CLI against a stand-in for the studio server that knows one project. */
const cli = async (args: string[], view: unknown, timings: VoiceTimings): Promise<{code: number | null; out: string; err: string}> => {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/projects/cli-aaaa') res.end(JSON.stringify(view));
    else if (req.url === '/api/projects/cli-aaaa/timings') res.end(JSON.stringify(timings));
    else {
      res.statusCode = 404;
      res.end(JSON.stringify({error: 'not found'}));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.resolve(import.meta.dirname, '..', 'bin', 'studio.mjs'), ...args], {
        env: {...process.env, STUDIO_URL: `http://127.0.0.1:${port}`, STUDIO_PROJECT_ID: 'cli-aaaa', STUDIO_TOKEN: ''},
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('error', reject);
      child.on('close', (code) => resolve({code, out, err}));
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
};

test('the CLI prints the stored frames, and the frames the seconds give when there is no grid', async () => {
  const view = {project: {id: 'cli-aaaa', fps: 30, scenes: [{id: 's02', beat: 1}], timeline: {slots: []}}, dir: root, clips: [], totalFrames: 240};
  const stored = gridFor(three(), 30, {cuts: [0, 85, 150, 240], keep: []});
  const a = await cli(['words', 's02'], view, stored);
  assert.equal(a.code, 0, a.err);
  const printed = JSON.parse(a.out) as {sceneId: string; beat: number; fps: number; frames: number; text: string; words: {frame: number; endFrame: number; word: string; text: string}[]};
  assert.deepEqual({sceneId: printed.sceneId, beat: printed.beat, fps: printed.fps, frames: printed.frames}, {sceneId: 's02', beat: 1, fps: 30, frames: 65});
  assert.deepEqual(printed.words, sceneWords(stored, 30, 1).map(({frame, endFrame, word, text}) => ({frame, endFrame, word, text})));
  assert.equal(printed.words[0].frame, 5);

  const b = await cli(['words', '--beat', '1'], view, three());
  assert.equal(b.code, 0, b.err);
  const derived = JSON.parse(b.out) as typeof printed;
  assert.equal(derived.frames, 66);
  assert.deepEqual(derived.words, sceneWords(three(), 30, 1).map(({frame, endFrame, word, text}) => ({frame, endFrame, word, text})));

  // A grid the CLI cannot trust is ignored there too.
  const broken = structuredClone(stored);
  broken.beats[1].from = 86;
  const c = await cli(['words', '--beat', '1'], view, broken);
  assert.deepEqual((JSON.parse(c.out) as typeof printed).words, derived.words);
});

test.after(() => fs.rmSync(root, {recursive: true, force: true}));
