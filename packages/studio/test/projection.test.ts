// What a clip's key carries of the voice timings: its own beat on the frame grid, and where the
// beat starts only for a scene that asks. Reading that from the scene's source errs on one side:
// anything not recognised counts as asking.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {exposurePhase as clockPhase} from '../../story/src/clock';
import {gridFor} from '../server/build/timing';
import type {VoiceTimings} from '../shared/types';

// CONFIG reads the projects folder at import time, so it is set before the modules load.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-projection-'));
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
const {exposurePhase, placeSuffix, readsAbsoluteTime, sceneTier, tierOfSources, timingKey} = await import('../server/render/projection');

// ---------------------------------------------------------------- fixtures

const r3 = (v: number) => Math.round(v * 1000) / 1000;
/** Timings as the aligner writes them: each beat's words 0.3 s apart from its start, 0.25 s long. */
const timingsOf = (beats: {text: string; t0: number}[], duration: number): VoiceTimings => {
  const words: VoiceTimings['words'] = [];
  const out = beats.map((b, index) => {
    b.text.split(' ').forEach((text, k) => {
      const start = r3(b.t0 + k * 0.3);
      words.push({text, word: text.toLowerCase().replace(/[^a-z0-9]/g, ''), beat: index, start, end: r3(start + 0.25), matched: true});
    });
    const own = words.filter((w) => w.beat === index);
    return {index, start: own[0].start, end: own[own.length - 1].end, text: b.text};
  });
  return {audio: {file: 'voiceover.wav', duration}, beats: out, words};
};
/** Three beats; at 30 fps they start at frames 0, 79 and 145 and the video is 228 frames long. */
const three = (): VoiceTimings =>
  gridFor(
    timingsOf(
      [
        {text: 'We raised 20 million in March.', t0: 0.5},
        {text: 'Nobody thought it would work.', t0: 3.0},
        {text: 'Then the numbers came in.', t0: 5.2},
      ],
      7.0,
    ),
    30,
  );

let clock = Date.now() / 1000 - 10_000;
/** Writes a file with a time of its own, so a reader that remembers files by time and size sees
 * every rewrite. */
const write = (file: string, content: string) => {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, content);
  clock += 5;
  fs.utimesSync(file, clock, clock);
};
const writeTimings = (dir: string, t: VoiceTimings | string) => write(path.join(dir, 'voice', 'timings.json'), typeof t === 'string' ? t : JSON.stringify(t));

const RELATIVE = "import {useScene} from '@studio/scene';\nexport default function S() {\n  const {cue} = useScene();\n  return <div>{cue('thought')}</div>;\n}\n";
const sceneSource = (body: string, beat = 1) => `// @scene beat=${beat} title="Scene"\nimport React from 'react';\n${body}`;
const makeProject = (id: string, scenes: Record<string, string> = {s02: sceneSource(RELATIVE)}, shared: Record<string, string> = {}) => {
  const dir = path.join(root, 'projects', id);
  for (const [name, src] of Object.entries(scenes)) write(path.join(dir, 'scenes', `${name}.tsx`), src);
  for (const [name, src] of Object.entries(shared)) write(path.join(dir, 'shared', name), src);
  return dir;
};
const key = (dir: string, sceneId = 's02', beat: number | undefined = 1, fps = 30) => timingKey(dir, sceneId, beat, fps);

// ---------------------------------------------------------------- the key

test('without readable timings the key is "missing"; without the beat it is "none"', () => {
  const dir = makeProject('key-aaaa');
  assert.equal(key(dir), 'missing');
  writeTimings(dir, '{"beats": [');
  assert.equal(key(dir), 'missing');
  writeTimings(dir, '{"beats": []}');
  assert.equal(key(dir), 'missing');
  writeTimings(dir, three());
  assert.match(key(dir), /^[0-9a-f]{64}$/);
  // A scene without a valid header has no beat.
  assert.equal(timingKey(dir, 's02', undefined, 30), 'none');
  assert.equal(key(dir, 's02', 3), 'none');
  assert.equal(key(dir, 's02', -1), 'none');
});

test('the key follows the beat on the frame grid, not the seconds and not the other beats', () => {
  const dir = makeProject('key-bbbb');
  const t = three();
  writeTimings(dir, t);
  const before = key(dir);

  // The same grid over other seconds: a louder take, transcribed 13 ms off.
  writeTimings(dir, {...t, audio: {...t.audio, duration: 7.4}, beats: t.beats.map((b) => ({...b, start: b.start + 0.013, end: b.end + 0.013})), words: t.words.map((w) => ({...w, start: w.start + 0.013, end: w.end + 0.013}))});
  assert.equal(key(dir), before, 'only seconds differ');

  // Another beat is reworded and grows; this beat moves by 18 frames and keeps its own frames.
  const moved = structuredClone(t);
  moved.beats[0] = {...moved.beats[0], text: 'We raised 30 million dollars in March.', frames: 97};
  moved.beats[1].from = 97;
  moved.beats[2].from = 163;
  moved.grid = {fps: 30, total: 246};
  moved.words[2] = {...moved.words[2], text: '30', word: '30'};
  writeTimings(dir, moved);
  assert.equal(key(dir), before, 'another beat changed and this one moved');
  assert.notEqual(key(dir, 's02', 0), timingKeyOf(t, 0), 'the reworded beat has another key');

  // A word of this beat lands on another frame.
  const word = structuredClone(t);
  word.words[7].frame = (word.words[7].frame as number) + 1;
  writeTimings(dir, word);
  assert.notEqual(key(dir), before, 'a word frame');

  // The beat is one frame longer (the next beat starts one frame later).
  const longer = structuredClone(t);
  longer.beats[1].frames = (longer.beats[1].frames as number) + 1;
  longer.beats[2].from = (longer.beats[2].from as number) + 1;
  longer.grid = {fps: 30, total: 229};
  writeTimings(dir, longer);
  assert.notEqual(key(dir), before, 'the length');

  // The narration text of the beat (punctuation only: the words are the same).
  const text = structuredClone(t);
  text.beats[1].text = 'Nobody thought it would work!';
  writeTimings(dir, text);
  assert.notEqual(key(dir), before, 'the text');

  // The display text of a word.
  const shown = structuredClone(t);
  shown.words[6].text = 'NOBODY';
  writeTimings(dir, shown);
  assert.notEqual(key(dir), before, 'a word as shown');

  writeTimings(dir, t);
  assert.equal(key(dir), before, 'and back');
  // At another frame rate the frames follow from the seconds: another key.
  assert.notEqual(key(dir, 's02', 1, 60), before);
});

/** The key of a beat of `t` for a relative scene, through a project of its own. */
let scratch = 0;
const timingKeyOf = (t: VoiceTimings, beat: number): string => {
  const dir = makeProject(`scratch-${String(++scratch).padStart(4, '0')}`, {s01: sceneSource(RELATIVE, beat)});
  writeTimings(dir, t);
  return timingKey(dir, 's01', beat, 30);
};

// ---------------------------------------------------------------- relative or absolute

const USE = "import {useScene} from '@studio/scene';\n";
const fn = (body: string) => `export default function S() {\n${body}\n  return null;\n}\n`;

test('a scene that takes only relative fields is relative; any other use of useScene is absolute', () => {
  const relative: [string, string][] = [
    ['one field', USE + fn('  const {cue} = useScene();')],
    ['a renamed field and another', USE + fn('  const {cue: c, frames} = useScene();')],
    ['every relative field, over several lines', USE + fn('  const {\n    cue,\n    frames,\n    words,\n    text,\n    fps,\n    beat,\n    id,\n  } = useScene();')],
    ['a default value', USE + fn('  const {frames = 1} = useScene();')],
    ['let instead of const', USE + fn('  let {words} = useScene();')],
    ['a default import beside it', "import X, {useScene} from '@studio/scene';\n" + fn('  const {cue} = useScene();')],
    ['a type beside it', "import {useScene, type CueOpts} from '@studio/scene';\n" + fn('  const {cue} = useScene();')],
    ['no use at all', fn('  const x = 1;')],
    ['a whole-line comment that names the others', USE + fn('  // start and at() come from useScene() too\n  const {cue} = useScene();')],
  ];
  for (const [label, src] of relative) assert.equal(tierOfSources([src], false), 'relative', label);

  const absolute: [string, string][] = [
    ['the whole object kept', USE + fn('  const s = useScene();')],
    ['start', USE + fn('  const {start} = useScene();')],
    ['at', USE + fn('  const {cue, at} = useScene();')],
    ['start renamed to look relative', USE + fn('  const {start: cue} = useScene();')],
    ['a rest element', USE + fn('  const {cue, ...rest} = useScene();')],
    ['a member access', USE + fn('  const t = useScene().start;')],
    ['a member access after the pattern', USE + fn('  const {length} = useScene().words;')],
    ['a member access on the next line', USE + fn('  const {cue} = useScene()\n    .timeline;')],
    ['an optional member access', USE + fn('  const {cue} = useScene()?.inner;')],
    ['an index', USE + fn("  const {cue} = useScene()['inner'];")],
    ['a nested pattern', USE + fn('  const {words: {length}} = useScene();')],
    ['a computed field', USE + fn("  const {['start']: s} = useScene();")],
    ['a renamed import', "import {useScene as scene} from '@studio/scene';\n" + fn('  const {cue} = scene();')],
    ['a namespace import', "import * as R from '@studio/scene';\n" + fn('  const {cue} = R.useScene();')],
    ['a re-export', "export {useScene} from '@studio/scene';\n"],
    ['passed around', USE + fn('  const read = useScene;\n  const {cue} = read();')],
    ['handed to a component', USE + 'export default function S() {\n  return <Inner scene={useScene()} />;\n}\n'],
    ['a second, absolute, call', USE + fn('  const {cue} = useScene();\n  const {start} = useScene();')],
    ['named in a trailing comment', USE + fn('  const {cue} = useScene(); // not useScene().start')],
    ['named in a block comment', USE + fn('  /* useScene().start is not read */\n  const {cue} = useScene();')],
  ];
  for (const [label, src] of absolute) assert.equal(tierOfSources([src], false), 'absolute', label);
  // One absolute file among relative ones is enough.
  assert.equal(tierOfSources([relative[0][1], absolute[0][1]], false), 'absolute');
  assert.equal(tierOfSources([], false), 'relative');
});

test('a scene on disk is read with what it imports from the project, and read again when a source changes', () => {
  const helper = (field: string) => `import {useScene} from '@studio/scene';\nexport const useMark = () => {\n  const {${field}} = useScene();\n  return ${field};\n};\n`;
  const usesHelper = "import {useMark} from '../shared/mark';\nexport default function S() {\n  return <div>{String(useMark())}</div>;\n}\n";
  const dir = makeProject(
    'tier-aaaa',
    {s01: sceneSource(usesHelper, 0), s02: sceneSource(RELATIVE), s03: sceneSource(USE + fn('  const scene = useScene();'), 2)},
    {'mark.ts': helper('frames')},
  );
  assert.equal(readsAbsoluteTime(dir, 's01'), false, 'the helper takes a relative field');
  assert.equal(readsAbsoluteTime(dir, 's02'), false);
  assert.equal(readsAbsoluteTime(dir, 's03'), true);

  // The shared helper starts reading `at`: every scene that imports it is absolute, no other.
  write(path.join(dir, 'shared', 'mark.ts'), helper('at'));
  assert.equal(readsAbsoluteTime(dir, 's01'), true, 'the helper now reads absolute time');
  assert.equal(readsAbsoluteTime(dir, 's02'), false);

  // The scene file itself changes.
  write(path.join(dir, 'scenes', 's02.tsx'), sceneSource(USE + fn('  const {cue, start} = useScene();')));
  assert.equal(readsAbsoluteTime(dir, 's02'), true);
  write(path.join(dir, 'scenes', 's02.tsx'), sceneSource(RELATIVE));
  assert.equal(readsAbsoluteTime(dir, 's02'), false);
  assert.equal(sceneTier(dir, 's02'), 'relative');
});

test('an absolute scene is keyed by its first frame as well, and by nothing after it', () => {
  const dir = makeProject('abs-aaaa', {s02: sceneSource(RELATIVE), s02b: sceneSource(USE + fn('  const {cue, start} = useScene();'))});
  const t = three();
  writeTimings(dir, t);
  const rel = key(dir, 's02');
  const abs = key(dir, 's02b');
  assert.equal(abs, `${rel}|abs:79`);

  // The beat after it grows: the video is longer, this beat starts where it did.
  const tail = structuredClone(t);
  tail.beats[2].frames = (tail.beats[2].frames as number) + 12;
  tail.grid = {fps: 30, total: 240};
  writeTimings(dir, tail);
  assert.equal(key(dir, 's02'), rel);
  assert.equal(key(dir, 's02b'), abs, 'the total is not part of the key');

  // The beat before it grows: only the scene that asks where it is gets another key.
  const head = structuredClone(t);
  head.beats[0].frames = 97;
  head.beats[1].from = 97;
  head.beats[2].from = 163;
  head.grid = {fps: 30, total: 246};
  writeTimings(dir, head);
  assert.equal(key(dir, 's02'), rel);
  assert.equal(key(dir, 's02b'), `${rel}|abs:97`);
});

// ---------------------------------------------------------------- scenes that draw on holds

test('the host element of a stack that draws on holds may take the scene whole', () => {
  const host = USE + "import {StoryScene} from '@story/scene';\nexport default function S() {\n  return <StoryScene set={market} direct={direct} scene={useScene()} />;\n}\n";
  const sheet = USE + 'export default function S() {\n  return <StorySheet rigs={[trader]} mode="visemes" scene={useScene()} />;\n}\n';
  const multiline = USE + 'export default function S() {\n  return (\n    <StoryScene\n      set={market}\n      direct={direct}\n      scene={useScene()}\n    />\n  );\n}\n';
  for (const src of [host, sheet, multiline]) {
    assert.equal(tierOfSources([src], true), 'exposure');
    // The same text on a stack that has no such host keeps the object: absolute.
    assert.equal(tierOfSources([src], false), 'absolute');
  }
  assert.equal(tierOfSources([USE + fn('  const {cue} = useScene();')], true), 'exposure', 'such a scene always depends on its phase');
  assert.equal(tierOfSources([host + '\nconst t = useScene().start;\n'], true), 'absolute');
  assert.equal(tierOfSources([USE + 'export default function S() {\n  return <Other scene={useScene()} />;\n}\n'], true), 'absolute', 'only the host element');
});

test('the exposure phase is the one the drawing clock computes, and it is all the key takes of the place', () => {
  for (const fps of [24, 30, 60]) for (const rate of [6, 8, 12, 12.5, 15, 24]) for (let from = 0; from < 200; from += 7) assert.equal(exposurePhase(from, fps, rate), clockPhase(from, fps, rate), `${from} at ${fps} fps, rate ${rate}`);

  assert.equal(placeSuffix('relative', 97, 30, 12), '');
  assert.equal(placeSuffix('absolute', 97, 30, 12), '|abs:97');
  // 30 fps at 12 drawings a second: a drawing holds 2.5 frames, and the phase repeats every 5 frames.
  assert.equal(placeSuffix('exposure', 80, 30, 12), '|phase:0');
  assert.equal(placeSuffix('exposure', 81, 30, 12), '|phase:1');
  assert.equal(placeSuffix('exposure', 85, 30, 12), placeSuffix('exposure', 80, 30, 12), 'five frames later: the same drawings');
  assert.equal(placeSuffix('exposure', 95, 30, 12), placeSuffix('exposure', 80, 30, 12));
  assert.notEqual(placeSuffix('exposure', 97, 30, 12), placeSuffix('exposure', 79, 30, 12), 'eighteen frames later: other drawings');
  // A style that gives no rate: the scene is keyed like one that asks where it is.
  assert.equal(placeSuffix('exposure', 97, 30, null), '|abs:97');
});

test.after(() => fs.rmSync(root, {recursive: true, force: true}));
