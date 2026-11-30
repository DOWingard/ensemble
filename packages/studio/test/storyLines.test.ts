// Who says what in a story scene: the lines of a design against the words of its beat, a scene's
// say calls against the lines of its design, and the literal phrases of say calls against the
// words of the beat.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import type {StoryLine, VoiceTimings} from '../shared/types';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-story-lines-'));
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
after(() => fs.rmSync(root, {recursive: true, force: true}));

const {resolveLines, checkStoryLines} = await import('../server/build/storyLines');
const {checkCuePhrases, sayCalls} = await import('../server/build/cues');
const {narrationTokens} = await import('../server/build/text');

/** Runs `fn` with the server's log lines captured instead of printed. */
const captured = <T>(fn: () => T): {result: T; lines: Record<string, unknown>[]} => {
  const lines: Record<string, unknown>[] = [];
  const saved = {out: process.stdout.write, err: process.stderr.write};
  const take = (chunk: unknown) => {
    for (const l of String(chunk).split('\n').filter(Boolean)) {
      try {
        lines.push(JSON.parse(l));
      } catch {
        lines.push({raw: l});
      }
    }
    return true;
  };
  process.stdout.write = take as typeof process.stdout.write;
  process.stderr.write = take as typeof process.stderr.write;
  try {
    return {result: fn(), lines};
  } finally {
    process.stdout.write = saved.out;
    process.stderr.write = saved.err;
  }
};
const quiet = <T>(fn: () => T): T => captured(fn).result;

// ---------------------------------------------------------------- lines against the beat

const NARRATION = "It'll be ready tomorrow, said the maker. Tomorrow never comes – a well-worn answer.";
const WORDS = narrationTokens(NARRATION);

test('the beat words are the narration as the voice timings spell it', () => {
  assert.deepEqual(WORDS, ['itll', 'be', 'ready', 'tomorrow', 'said', 'the', 'maker', 'tomorrow', 'never', 'comes', 'a', 'well', 'worn', 'answer']);
});

test('lines that are the narration verbatim, in order, partition the beat', () => {
  const lines: StoryLine[] = [
    {who: 'maker', text: "It'll be ready tomorrow,"},
    {who: 'narrator', text: 'said the maker.'},
    {who: 'visitor', text: 'Tomorrow never comes'},
    {who: 'narrator', text: '– a well-worn answer.'},
  ];
  assert.deepEqual(quiet(() => resolveLines(lines, WORDS)), {
    ok: true,
    spans: [
      {who: 'maker', from: 0, to: 4},
      {who: 'narrator', from: 4, to: 7},
      {who: 'visitor', from: 7, to: 10},
      {who: 'narrator', from: 10, to: 14},
    ],
  });
  // Case, apostrophes, punctuation and how a hyphenated word is written do not matter.
  const loose: StoryLine[] = [
    {who: ' maker ', text: 'ITLL BE READY TOMORROW'},
    {who: 'narrator', text: 'said, the "maker"'},
    {who: 'visitor', text: 'tomorrow never comes a well worn answer!'},
  ];
  const r = quiet(() => resolveLines(loose, WORDS));
  assert.ok(r.ok);
  assert.deepEqual(r.spans.map((s) => [s.who, s.from, s.to]), [['maker', 0, 4], ['narrator', 4, 7], ['visitor', 7, 14]]);
  assert.deepEqual(quiet(() => resolveLines([{who: 'narrator', text: NARRATION}], WORDS)), {ok: true, spans: [{who: 'narrator', from: 0, to: 14}]});
});

test('lines that are not the narration say where they part from it', () => {
  const bad = (lines: StoryLine[]) => {
    const r = quiet(() => resolveLines(lines, WORDS));
    assert.equal(r.ok, false);
    return r as {ok: false; error: string; at: number};
  };
  // A word changed: the index of the first beat word that differs.
  let r = bad([{who: 'maker', text: "It'll be done tomorrow"}]);
  assert.equal(r.at, 2);
  assert.match(r.error, /^line 1 \(maker\): word 3 is "done" where the narration has "ready"/);
  // A word left out between two lines.
  r = bad([
    {who: 'maker', text: "It'll be ready tomorrow"},
    {who: 'narrator', text: 'the maker'},
  ]);
  assert.equal(r.at, 4);
  assert.match(r.error, /^line 2 \(narrator\): word 1 is "the" where the narration has "said"/);
  // Lines that stop early.
  r = bad([{who: 'maker', text: "It'll be ready tomorrow"}]);
  assert.equal(r.at, 4);
  assert.match(r.error, /the lines stop after 4 of the beat's 14 words; the narration goes on with "said the maker tomorrow"/);
  // Lines that go on past the end.
  r = bad([{who: 'narrator', text: `${NARRATION} Or so they say.`}]);
  assert.equal(r.at, 14);
  assert.match(r.error, /line 1 \(narrator\) goes on past the end of the narration: "or" is word 15 of the line/);
  // Empty lines, and lines nobody speaks.
  r = bad([]);
  assert.equal(r.at, 0);
  assert.match(r.error, /the design has no lines/);
  r = bad([{who: 'maker', text: "It'll be ready tomorrow"}, {who: 'visitor', text: ' … '}]);
  assert.equal(r.at, 4);
  assert.match(r.error, /line 2 \(visitor\) has no words/);
  r = bad([{who: '', text: 'It will'}]);
  assert.match(r.error, /line 1 does not say who speaks it \(a cast id, or "narrator"\)/);
  // What a model may hand over instead of lines.
  r = bad([{text: 'It will'} as unknown as StoryLine]);
  assert.match(r.error, /line 1 does not say who speaks it/);
  r = bad([{who: 'maker'} as unknown as StoryLine]);
  assert.match(r.error, /line 1 \(maker\) has no words/);
  r = bad(null as unknown as StoryLine[]);
  assert.match(r.error, /the design has no lines/);
});

test('a mismatch is logged once, with the scene it belongs to and the two words', () => {
  const {result, lines} = captured(() => resolveLines([{who: 'maker', text: "It'll be done tomorrow"}], WORDS, {sceneId: 's04', beat: 3}));
  assert.equal(result.ok, false);
  const logged = lines.filter((l) => l.message === 'design lines do not match the narration');
  assert.equal(logged.length, 1);
  assert.deepEqual(
    {level: logged[0].level, context: logged[0].context, sceneId: logged[0].sceneId, beat: logged[0].beat, at: logged[0].at, expected: logged[0].expected, got: logged[0].got},
    {level: 'warn', context: 'build:lines', sceneId: 's04', beat: 3, at: 2, expected: 'ready', got: 'done'},
  );
  assert.ok(logged[0].timestamp);
  assert.equal(captured(() => resolveLines([{who: 'narrator', text: NARRATION}], WORDS)).lines.length, 0, 'lines that fit log nothing');
});

// ---------------------------------------------------------------- scenes against their lines

const storyScene = (direction: string, header = '// @scene beat=1 title="The promise" stack=story') => `${header}
import React from 'react';
import {useScene} from '@studio/scene';
import {StoryScene, type Direct} from '@story/scene';
import {workshop} from '../shared/story/sets/workshop';
import {maker} from '../shared/story/cast/maker';
import {visitor} from '../shared/story/cast/visitor';

const direct: Direct = (s) => {
  const a = s.actor('maker', maker, 'bench');
  const b = s.actor("visitor", visitor, 'door', {face: -1});
${direction}
};

export default function ThePromise() {
  return <StoryScene set={workshop} direct={direct} scene={useScene()} />;
}
`;

const LINES: StoryLine[] = [
  {who: 'maker', text: "It'll be ready tomorrow,"},
  {who: 'narrator', text: 'said the maker.'},
  {who: 'visitor', text: 'Tomorrow never comes'},
  {who: 'narrator', text: '– a well-worn answer.'},
];

let n = 0;
const project = (scenes: Record<string, string>): string => {
  const dir = path.join(root, `p${n++}`);
  fs.mkdirSync(path.join(dir, 'scenes'), {recursive: true});
  for (const [id, src] of Object.entries(scenes)) fs.writeFileSync(path.join(dir, 'scenes', `${id}.tsx`), src);
  return dir;
};
const linesFor = (table: Record<string, StoryLine[] | null>) => (id: string) => table[id] ?? null;

test('a scene that has every cast line said is clean; the narrator needs no call', () => {
  const dir = project({s02: storyScene("  s.say(a, 'It\\'ll be ready tomorrow');\n  s.say(b, \"tomorrow never comes\");")});
  assert.deepEqual(quiet(() => checkStoryLines(dir, ['s02'], linesFor({s02: LINES}))), []);
});

test('a line no say speaks is reported with the call to add', () => {
  const dir = project({s02: storyScene("  s.say(a, 'It will be ready tomorrow');\n  s.say(b, 'never comes');")});
  const d = quiet(() => checkStoryLines(dir, ['s02'], linesFor({s02: LINES})));
  assert.deepEqual(
    d.map((x) => [x.file, x.sceneId, x.rule, x.line, x.col]),
    [
      ['scenes/s02.tsx', 's02', 'story/lines', 1, 1],
      ['scenes/s02.tsx', 's02', 'story/lines', 1, 1],
    ],
  );
  assert.equal(d[0].message, `story/lines: the design gives "It'll be ready tomorrow," to maker; add s.say(maker, "It'll be ready tomorrow,")`);
  assert.equal(d[1].message, 'story/lines: the design gives "Tomorrow never comes" to visitor; add s.say(visitor, "Tomorrow never comes")');
  // No direction at all: one finding per cast line, none for the narrator.
  const bare = project({s02: storyScene('')});
  assert.equal(quiet(() => checkStoryLines(bare, ['s02'], linesFor({s02: LINES}))).length, 2);
});

test('a line said by the wrong actor is reported; an actor the source does not name plainly is trusted', () => {
  const swapped = project({s02: storyScene("  s.say(b, 'It\\'ll be ready tomorrow');\n  s.say(a, 'Tomorrow never comes');")});
  const d = quiet(() => checkStoryLines(swapped, ['s02'], linesFor({s02: LINES})));
  assert.equal(d.length, 2);
  assert.equal(d[0].message, `story/lines: the design gives "It'll be ready tomorrow," to maker, but the scene has visitor say it; the actor's name is the cast id (s.actor('maker', …))`);
  assert.match(d[1].message, /to visitor, but the scene has maker say it/);
  const indirect = project({s02: storyScene("  const cast = {m: a, v: b};\n  s.say(cast.m, 'It\\'ll be ready tomorrow');\n  s.say(cast.v, 'Tomorrow never comes');")});
  assert.deepEqual(quiet(() => checkStoryLines(indirect, ['s02'], linesFor({s02: LINES}))), []);
});

test('the same words twice need two calls', () => {
  const twice: StoryLine[] = [
    {who: 'maker', text: 'Tomorrow.'},
    {who: 'visitor', text: 'Tomorrow?'},
  ];
  const one = project({s02: storyScene("  s.say(a, 'tomorrow');")});
  const d = quiet(() => checkStoryLines(one, ['s02'], linesFor({s02: twice})));
  assert.deepEqual(d.map((x) => x.message), ['story/lines: the design gives "Tomorrow?" to visitor; add s.say(visitor, "Tomorrow?")']);
  const both = project({s02: storyScene("  s.say(a, 'tomorrow');\n  s.say(b, 'tomorrow', {nth: 1});")});
  assert.deepEqual(quiet(() => checkStoryLines(both, ['s02'], linesFor({s02: twice}))), []);
});

test('only story scenes with lines are looked at; an unreadable scene is logged and skipped', () => {
  const explainer = `// @scene beat=1 title="Chart"\nimport React from 'react';\nexport default function Chart() {\n  return null;\n}\n`;
  const dir = project({s01: explainer, s02: storyScene(''), s03: storyScene(''), s04: 'no header here\n'});
  const table = {s01: LINES, s02: null, s03: [], s04: LINES, s09: LINES};
  const {result, lines} = captured(() => checkStoryLines(dir, ['s01', 's02', 's03', 's04', 's09'], linesFor(table)));
  assert.deepEqual(result, []);
  const warned = lines.filter((l) => l.level === 'warn');
  assert.equal(warned.length, 1);
  assert.equal(warned[0].message, 'scene file unreadable for the lines check');
  assert.equal(warned[0].sceneId, 's09');
  assert.equal(warned[0].context, 'build:lines');
  assert.ok(warned[0].error);
});

// ---------------------------------------------------------------- say phrases against the beat

const timings = (beats: string[]): VoiceTimings => {
  let t = 0;
  const words: VoiceTimings['words'] = [];
  const out = beats.map((text, index) => {
    const start = t;
    for (const w of narrationTokens(text)) {
      words.push({text: w, word: w, beat: index, start: t, end: t + 0.3, matched: true});
      t += 0.35;
    }
    return {index, start, end: t, text};
  });
  return {audio: {file: 'voice/voiceover.wav', duration: t}, beats: out, words};
};

const TIMINGS = timings(['A workshop, early in the morning.', NARRATION]);

test('say calls with a literal phrase are found; a phrase built at render time is not', () => {
  const src = "s.say(a, 'one two');\n  s.say( cast.b ,\n    \"three\", {nth: 1});\ns.say(c, `four ${x}`);\ns.say(d, `five`);\ns.say(pick(a, b), 'six');\nb.pose('say', 1);\n";
  assert.deepEqual(sayCalls(src).map((c) => [c.actor, c.phrase]), [['a', 'one two'], ['cast.b', 'three'], ['d', 'five']]);
});

test('story/say-in-beat: a phrase outside the beat is reported where it is written; one inside is not', () => {
  const dir = project({
    s02: storyScene("  s.say(a, 'It\\'ll be ready tomorrow');\n  s.say(b, 'Tomorrow always comes');\n  s.cam('two', s.cue('never comes'));\n  s.say(b, `well-worn ${1}`);"),
  });
  const d = quiet(() => checkCuePhrases(dir, ['s02'], TIMINGS));
  assert.deepEqual(d.map((x) => [x.file, x.sceneId, x.rule, x.line]), [['scenes/s02.tsx', 's02', 'story/say-in-beat', 13]]);
  assert.match(d[0].message, /^story\/say-in-beat: say\("Tomorrow always comes"\): these words are not spoken in beat 1 \("It'll be ready tomorrow, said the maker\./);
  assert.match(d[0].message, /it would throw at render time\. Copy consecutive words from `studio\.mjs words s02`\.$/);
  // A cue outside the beat is still reported the way it always was, for either stack.
  const cue = project({s02: storyScene("  s.cam('two', s.cue('next week'));")});
  const c = quiet(() => checkCuePhrases(cue, ['s02'], TIMINGS));
  assert.equal(c.length, 1);
  assert.equal(c[0].rule, undefined);
  assert.match(c[0].message, /^cue\("next week"\): these words are not spoken in beat 1/);
});

test('say is a word of the story stack only: a math scene may call anything named say', () => {
  const explainer = `// @scene beat=1 title="Chart"\nimport React from 'react';\nconst bubble = {say: (who: string, what: string) => what};\nbubble.say('x', 'words nobody speaks');\nexport default function Chart() {\n  return null;\n}\n`;
  const dir = project({s02: explainer});
  assert.deepEqual(quiet(() => checkCuePhrases(dir, ['s02'], TIMINGS)), []);
});
