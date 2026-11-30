// One writer for the scenes of an act: how a treatment's scenes fall into writer runs (per act and
// stack, in order, split where a stretch is longer than a session holds, a scene after an insert of
// another stack with the scenes it continues), what a run's writer is told (each scene's design,
// words, edges, part of the stage play and neighbours, what the scenes share once, and the order
// to work in), what is kept of it per scene (a session record each, so repairs and retries find
// them), how progress follows the scene files while the writer works, how a scene the session
// leaves unwritten is written on its own, what a retry writes, and that turns of one session never
// overlap. The writers are stand-ins; no agent runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {ClaudeRunOptions} from '../server/agent/claude';
import type {SceneJobContext} from '../server/build/scenes';
import type {SceneDesign, Treatment, VoiceTimings} from '../shared/types';
import {fakeRun, makeProject, verseSandbox, writeFile} from './fixtures/verse';

// Some tests read the info and warn lines.
process.env.STUDIO_LOG_LEVEL = 'info';
const box = verseSandbox('act-writer-test');
const {readMemo} = await import('../server/build/scaffold');
const scenes = await import('../server/build/scenes');
const {ACT_WRITER_MAX_SCENES, RUN_TIMEOUT_BASE_MS, RUN_TIMEOUT_PER_SCENE_MS, SCENE_TIMEOUT_MS, continuitySuccessor, repairScene, sceneIdForBeat, sceneStands, writeRun, writeRuns, writerRuns} = scenes;
const {treatmentToPlan, validateTreatment} = await import('../server/build/story');
const {beatSlots, sceneWords} = await import('../server/build/timing');
const {snapshotFile} = await import('../server/style');

test.after(() => box.cleanup());

type LogLine = Record<string, unknown>;
/** Runs `fn` with the studio's log lines kept instead of printed; anything else written passes. */
const captureLogs = async <T>(fn: () => T | Promise<T>): Promise<{out: T; lines: LogLine[]}> => {
  const lines: LogLine[] = [];
  const saved = {out: process.stdout.write, err: process.stderr.write};
  const grab = (stream: NodeJS.WriteStream, write: typeof process.stdout.write) =>
    ((chunk: unknown, ...rest: unknown[]) => {
      if (typeof chunk === 'string') {
        const parsed = chunk
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            try {
              const o = JSON.parse(l) as LogLine;
              return o && typeof o === 'object' && 'context' in o && 'level' in o ? o : null;
            } catch {
              return null;
            }
          });
        if (parsed.length && parsed.every(Boolean)) {
          lines.push(...(parsed as LogLine[]));
          return true;
        }
      }
      return (write as (...a: unknown[]) => boolean).call(stream, chunk, ...rest);
    }) as typeof process.stdout.write;
  process.stdout.write = grab(process.stdout, saved.out);
  process.stderr.write = grab(process.stderr, saved.err);
  try {
    return {out: await fn(), lines};
  } finally {
    process.stdout.write = saved.out;
    process.stderr.write = saved.err;
  }
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const neutral = JSON.parse(fs.readFileSync(box.style, 'utf8')) as {channel: Record<string, unknown>};

// ---------------------------------------------------------------- the video
// Act a1: seven story scenes. Act a2: a math scene, a story insert, the math picture again.
// Act a3: one math scene.
const STACKS = ['story', 'story', 'story', 'story', 'story', 'story', 'story', 'math', 'story', 'math', 'math'] as const;
const NARRATION = STACKS.map((_, i) => `Words of scene ${i + 1} spoken here`);
const story = (i: number, transitionIn: string) => ({title: `Tale ${i + 1}`, narration: NARRATION[i], point: 'p', idea: `the tale told in ${i + 1}`, transitionIn, stack: 'story'});
const math = (i: number, transitionIn: string) => ({title: `Chart ${i + 1}`, narration: NARRATION[i], point: 'p', idea: `the chart drawn in ${i + 1}`, register: 'mathematical', registerWhy: 'numbers', transitionIn, dimension: '2d', stack: 'math'});
const ACT_STARTS = new Set([0, 7, 10]);
const raw = {
  title: 'A long video',
  thesis: 'Craft takes time',
  palette: [],
  world: {setting: 'A town', metaphor: 'A market', rules: ['left is past'], places: []},
  cast: [{id: 'founder', kind: 'figure', description: 'tall', meaning: 'the maker of numbers', stack: 'math'}],
  acts: [
    {id: 'a1', title: 'One', purpose: 'p', register: 'mixed', scenes: [1, 2, 3, 4, 5, 6, 7]},
    {id: 'a2', title: 'Two', purpose: 'p', register: 'mixed', scenes: [8, 9, 10]},
    {id: 'a3', title: 'Three', purpose: 'p', register: 'mathematical', scenes: [11]},
  ],
  setPieces: [{scene: 1, idea: 'i', why: 'w'}, {scene: 8, idea: 'i', why: 'w'}, {scene: 11, idea: 'i', why: 'w'}],
  scenes: STACKS.map((s, i) => (s === 'story' ? story : math)(i, ACT_STARTS.has(i) ? 'fade' : 'cut')),
};
const validated = validateTreatment(raw, null, undefined, 'mixed', {channel: {type: 'hybrid', stacks: ['math', 'story']}});
assert.deepEqual(validated.fatal, []);
const T = validated.treatment as Treatment;
const timings: VoiceTimings = {
  audio: {file: 'voice/voiceover.wav', duration: STACKS.length * 2},
  beats: NARRATION.map((text, i) => ({index: i, start: i * 2, end: i * 2 + 1.8, text})),
  words: NARRATION.flatMap((text, i) => text.split(' ').map((w, k) => ({text: w, word: w.toLowerCase(), beat: i, start: i * 2 + k * 0.3, end: i * 2 + k * 0.3 + 0.25, matched: true}))),
};
const design = (beat: number): SceneDesign =>
  ({
    scene: beat + 1,
    register: 'graphic',
    point: 'p',
    concept: `concept of scene ${beat + 1}`,
    shot: {scale: 'wide', composition: 'c', focal: 'f'},
    layers: [{id: `layer-of-${sceneIdForBeat(beat)}`, depth: 'mid', element: 'e', at: 'centre'}],
    dimension: '2d',
    timeline: [],
    payoff: {cue: 'spoken', what: `payoff of ${beat + 1}`},
    handover: {firstFrame: `OPENS-${beat + 1}`, lastFrame: `CLOSES-${beat + 1}`},
    text: [],
    selfCheck: [],
    stack: STACKS[beat],
  }) as SceneDesign;

/** A project of the video with a scene context for its writers; `play`: every scene has a part of
 * a stage play. */
const setup = (id: string, o: {play?: boolean; files?: Record<string, string>} = {}) => {
  const dir = makeProject(box.projects, id, o.files ?? {}, {mode: 'auto', build: {state: 'running'}});
  fs.writeFileSync(snapshotFile(dir), JSON.stringify({...neutral, channel: {...neutral.channel, guidance: '', bible: {cast: '', places: '', props: '', world: ''}, type: 'hybrid', stacks: ['math', 'story']}}));
  const ctx: SceneJobContext = {
    projectId: id,
    dir,
    plan: treatmentToPlan(T),
    timings,
    fps: 30,
    run: async () => {
      throw new Error('no writer set');
    },
    story: {treatment: T, designs: new Map(STACKS.map((_, beat) => [beat + 1, design(beat)])), castIds: []},
    ...(o.play ? {stageplay: () => STACKS.map((_, beat) => ({text: `## The stage play in this scene\n\n- frame 0 LINE Ada: the play of ${sceneIdForBeat(beat)}.`, key: `play-${beat}`, rows: 1}))} : {}),
  };
  return {dir, ctx};
};
const headerIn = (prompt: string, sceneId: string) => new RegExp(`// @scene beat=${Number(sceneId.slice(1)) - 1} title="[^"]*"(?: stack=\\w+)?`).exec(prompt)![0];
const sceneSrc = (prompt: string, sceneId: string, body = '') => `${headerIn(prompt, sceneId)}\n${body}export default function S${sceneId.slice(1)}() {\n  return null;\n}\n`;
/** The scenes a writer's prompt asks for: those of a run, or the one of a scene's own writer. */
const asked = (o: ClaudeRunOptions): string[] => {
  const id = o.label.split(':').pop()!;
  if (!o.label.startsWith('build:scenes:')) return [id];
  return [.../^Write \d+ scenes of the video "[^"]*", one file per scene: (.*?)\. They are$/m.exec(o.prompt)![1].matchAll(/scenes\/(s\d+)\.tsx/g)].map((m) => m[1]);
};
/** A stand-in writer that writes every scene it is asked for, except those in `skip`. */
const writerOf = (dir: string, o: {skip?: string[]; fail?: (o: ClaudeRunOptions) => boolean} = {}) =>
  fakeRun((opts) => {
    for (const id of asked(opts)) if (!(o.skip ?? []).includes(id) || !opts.label.startsWith('build:scenes:')) writeFile(dir, `scenes/${id}.tsx`, sceneSrc(opts.prompt, id));
    if (o.fail?.(opts)) return {ok: false, error: 'the session ran out of turns'};
  });
const sectionOf = (prompt: string, sceneId: string) => {
  const from = prompt.indexOf(`### Scene ${sceneId}: \`scenes/${sceneId}.tsx\``);
  assert.ok(from >= 0, `the prompt has a section for ${sceneId}`);
  const next = prompt.indexOf('\n### Scene ', from + 1);
  const end = prompt.indexOf('\n## How to implement the design', from);
  return prompt.slice(from, next >= 0 && next < end ? next : end);
};

// ---------------------------------------------------------------- the runs

test('a treatment falls into runs by act and stack, a long stretch is split, and an insert is a run of its own', () => {
  assert.equal(ACT_WRITER_MAX_SCENES, 6);
  assert.deepEqual(
    writerRuns(T).map((r) => [r.id, r.act, r.stack, r.beats, r.after]),
    [
      // Seven scenes are more than a session holds: two sessions of even length, one after the other.
      ['s01-s04', 'a1', 'story', [0, 1, 2, 3], null],
      ['s05-s07', 'a1', 'story', [4, 5, 6], 's01-s04'],
      // The math picture goes on after the story insert: one writer for both sides of it.
      ['s08-s10', 'a2', 'math', [7, 9], null],
      ['s09', 'a2', 'story', [8], null],
      ['s11', 'a3', 'math', [10], null],
    ],
  );
  // Every scene is in exactly one run, and a run follows the scene each of its scenes continues.
  const runs = writerRuns(T);
  assert.deepEqual(runs.flatMap((r) => r.beats).sort((a, b) => a - b), STACKS.map((_, i) => i));
  for (const r of runs) for (const [k, beat] of r.beats.entries()) if (k > 0) assert.equal(scenes.continuityPredecessor(T, beat), r.beats[k - 1]);
  assert.deepEqual(writerRuns(T, 3).filter((r) => r.act === 'a1').map((r) => [r.beats, r.after]), [[[0, 1, 2], null], [[3, 4, 5], 's01-s03'], [[6], 's04-s06']]);
  assert.deepEqual(writerRuns(T, 7).filter((r) => r.act === 'a1').map((r) => r.beats), [[0, 1, 2, 3, 4, 5, 6]]);
  assert.deepEqual([continuitySuccessor(T, 6), continuitySuccessor(T, 7), continuitySuccessor(T, 8), continuitySuccessor(T, 9), continuitySuccessor(T, 3)], [null, 9, null, null, 4]);
});

// ---------------------------------------------------------------- one run

test('the writer of a run is told every scene as its own writer would be, and what they share once', async () => {
  const {dir, ctx} = setup('act-prompt', {play: true});
  const run = writerOf(dir);
  const first = writerRuns(T)[0];
  const {out, lines} = await captureLogs(() => writeRun({...ctx, run: run.run}, first, first.beats));
  assert.deepEqual(out.scenes.map((s) => [s.sceneId, s.ok]), [['s01', true], ['s02', true], ['s03', true], ['s04', true]]);
  assert.deepEqual(out.fellBack, []);
  assert.equal(run.calls.length, 1, 'one session for the four scenes');
  const call = run.calls[0];
  assert.equal(call.label, 'build:scenes:act-prompt:s01-s04');
  assert.equal(call.timeoutMs, RUN_TIMEOUT_BASE_MS + 4 * RUN_TIMEOUT_PER_SCENE_MS);
  assert.ok(call.timeoutMs! > SCENE_TIMEOUT_MS && call.timeoutMs! >= 4 * 3 * 60_000 * 2, 'room for about three minutes a scene, twice over');
  const p = call.prompt;
  const slots = beatSlots(timings, 30);
  assert.match(p, /^Write 4 scenes of the video "A long video", one file per scene: `scenes\/s01\.tsx`, `scenes\/s02\.tsx`, `scenes\/s03\.tsx`, `scenes\/s04\.tsx`\. They are\nscenes of one act, in the order they play, all on the same stack\./);

  // Each scene: its header, length, edges, narration, design, words, part of the play, neighbours.
  for (const beat of first.beats) {
    const id = sceneIdForBeat(beat);
    const s = sectionOf(p, id);
    assert.match(s, new RegExp(`- Header \\(line 1, exactly\\): \`// @scene beat=${beat} title="Tale ${beat + 1}" stack=story\``));
    const frames = slots[beat].frames;
    assert.ok(s.includes(`- Length: ${frames} frames = ${(frames / 30).toFixed(2)} s at 30 fps. Frame 0 is the cut into the scene. Late frame for\n  its stills: ${frames - 45}.`), `the length of ${id}`);
    assert.ok(s.includes(`- Narration: "${NARRATION[beat]}"`));
    assert.ok(s.includes(`The design (\`design/${id}.json\`):\n\`\`\`json\n${JSON.stringify(design(beat), null, 1)}\n\`\`\``), `the design of ${id}, whole`);
    const table = sceneWords(timings, 30, beat).map((w) => `${String(w.frame).padStart(5)}  ${w.word}`).join('\n');
    assert.ok(table.includes(`  ${beat + 1}\n`) && s.includes(`\`\`\`\n${table}\n\`\`\``), `the words of ${id} at their scene-local frames`);
    assert.ok(s.includes(`\n#### The stage play in this scene\n\n- frame 0 LINE Ada: the play of ${id}.\n`), `the play's part of ${id}`);
    assert.match(s, /\nPrevious scene[^\n]*\nNext scene \(s0\d "Tale \d"/);
    for (const other of first.beats) if (other !== beat) assert.ok(!s.includes(`layer-of-${sceneIdForBeat(other)}`), 'no other scene\'s design in the section');
  }
  // Edges: the act fades in at its first scene; inside it a scene cuts to the next.
  assert.match(sectionOf(p, 's01'), /- Start: fades in from black over the first \d+ frames/);
  assert.match(sectionOf(p, 's01'), /- End: hard cut into the next scene/);
  assert.match(sectionOf(p, 's02'), /- Start: hard cut from the previous scene: frame 0 is fully composed/);
  assert.ok(sectionOf(p, 's02').includes('Its last frame: "CLOSES-1"') && sectionOf(p, 's02').includes('Its first frame: "OPENS-3"'));
  // The cut into a scene from the one the same writer writes before it: its own code leads.
  assert.ok(!sectionOf(p, 's01').includes('#### The cut into this scene'));
  assert.match(sectionOf(p, 's03'), /#### The cut into this scene\n\nThis scene opens with a hard cut from the last frame \(frame 59\) of `scenes\/s02\.tsx`, the scene\nyou write just before it\. For every element that stays on screen across the cut, \*\*the code you wrote\nfor that scene is the ground truth, ahead of this design's prose\*\*/);
  assert.doesNotMatch(p, /already written and checked|Never edit the previous scene/, 'no scene of the run is finished yet');

  // What the scenes share is said once.
  const once = (needle: string) => assert.equal(p.split(needle).length - 1, 1, `once: ${needle}`);
  for (const needle of ['Thesis: Craft takes time', 'Scenes of the video (→ = yours):', 'Colours of this video (', '## How to implement the design', '## Order of work (required before you finish)', '- The stage play (where a scene has a section of it)']) once(needle);
  assert.deepEqual([...p.matchAll(/^(→| ) (\d+)\. s\d+ /gm)].filter((m) => m[1] === '→').map((m) => Number(m[2])), [1, 2, 3, 4], 'its own scenes are marked in the outline');
  assert.ok(p.indexOf('## The scenes') < p.indexOf('### Scene s01') && p.indexOf('### Scene s04') < p.indexOf('## How to implement the design'));

  // The order of work: read once, write in order, check, stills of every scene in one command,
  // the cuts between its scenes, fixes mirrored across a cut.
  const work = p.slice(p.indexOf('## Order of work'));
  assert.match(work, /1\. Read what the scenes share once: /);
  assert.match(work, /2\. Write the scenes in order, `scenes\/s01\.tsx` first, each file whole before the next one\./);
  assert.match(work, /3\. `node \S+studio\.mjs check s01 s02 s03 s04` — fix every reported problem/);
  assert.match(work, /4\. Stills of every scene, all in ONE command: `node \S+studio\.mjs still s01 0 <frames> s02 0 <frames> …`/);
  assert.match(work, /4b\. `node \S+studio\.mjs seam s02 s03 s04` — Read the PNGs it prints, one for the cut into each of those\n {3}scenes\./);
  assert.match(work, /make the same change on the other side of that cut in the\n {3}neighbouring scene you wrote, and look at that cut again\./);
  assert.match(work, /7\. Finish with two or three sentences for each scene/);
  assert.match(p, /- Create or edit only these files: `scenes\/s01\.tsx`, `scenes\/s02\.tsx`, `scenes\/s03\.tsx`, `scenes\/s04\.tsx`\. Do not touch `shared\/`/);
  assert.doesNotMatch(p, /\{\{[A-Z_.a-z]+\}\}/, 'no placeholder is left');

  const started = lines.find((l) => l.message === 'act writer started')!;
  assert.deepEqual([started.level, started.run, started.act, started.stack, started.scenes, started.timeoutMs], ['info', 's01-s04', 'a1', 'story', ['s01', 's02', 's03', 's04'], call.timeoutMs]);
  assert.deepEqual(started.stageplayRows, {s01: 1, s02: 1, s03: 1, s04: 1});
  const written = lines.find((l) => l.message === 'act written')!;
  assert.deepEqual([written.level, written.written, written.unwritten, typeof written.ms], ['info', ['s01', 's02', 's03', 's04'], [], 'number']);
  assert.ok(!lines.some((l) => l.level === 'warn' || l.level === 'error'), 'a clean run logs no warning');
});

test('a run without a stage play says nothing of one; math scenes of a run get the rules of their register once', async () => {
  const {dir, ctx} = setup('act-prompt-math');
  const run = writerOf(dir);
  const mathRun = writerRuns(T).find((r) => r.id === 's08-s10')!;
  await captureLogs(() => writeRun({...ctx, run: run.run}, mathRun, mathRun.beats));
  const p = run.calls[0].prompt;
  assert.doesNotMatch(p, /stage play/i);
  assert.equal(p.split('- Mathematical register: stack primitives exactly as STACK.md documents them').length - 1, 1, 'the rules of the two scenes\' register, once');
  // The scene after the insert continues the scene before it, across the story scene between.
  assert.match(sectionOf(p, 's10'), /#### The cut into this scene\n\nThis act cuts away from `scenes\/s08\.tsx`, which you write before this scene, to `s09`, built on\nanother stack, and back to this scene: it picks its picture up where that scene left it \(frame\n59\)/);
  assert.ok(sectionOf(p, 's10').includes('Previous scene (s09 "Tale 9", Story stack)'));
  assert.match(sectionOf(p, 's10'), /It is built on another stack, so the cut between you shows a picture of its own\./);
  // The seam command measures a cut between scenes that touch: none here.
  assert.doesNotMatch(p, /4b\. /);
  assert.match(p, /`node \S+studio\.mjs still s08 0 <frames> s10 0 <frames>`/);
});

test('every scene of a run keeps a session record of its own, the run\'s session, and stands for a retry', async () => {
  const {dir, ctx} = setup('act-memo', {play: true});
  const run = writerOf(dir);
  const second = writerRuns(T)[0];
  const {out} = await captureLogs(() => writeRun({...ctx, run: run.run}, second, second.beats));
  const memo = readMemo(dir).sessions;
  const sid = run.calls[0].sessionId!;
  assert.equal(out.sessionId, sid);
  const play = ctx.stageplay!()!;
  for (const beat of second.beats) {
    const m = memo[sceneIdForBeat(beat)];
    assert.deepEqual([m.sessionId, m.done, m.attempts, m.play, m.error], [sid, true, 1, `play-${beat}`, undefined]);
    assert.equal(sceneStands(dir, beat, m, play[beat]), true);
    assert.equal(sceneStands(dir, beat, m, {...play[beat]!, key: 'another part'}), false, 'only for the part of the play it was written from');
  }
});

test('progress follows the scene files while the writer works: one scene is being written, then the next', async () => {
  const {dir, ctx} = setup('act-progress');
  const events: string[] = [];
  const run = fakeRun(async (o) => {
    for (const id of asked(o)) {
      await sleep(900);
      events.push(`file:${id}`);
      writeFile(dir, `scenes/${id}.tsx`, sceneSrc(o.prompt, id));
    }
    await sleep(900);
    events.push('session ends');
  });
  const r = writerRuns(T).find((x) => x.id === 's05-s07')!;
  await captureLogs(() =>
    writeRun({...ctx, run: run.run}, r, r.beats, {
      hooks: {onSceneStart: (beat) => events.push(`start:${sceneIdForBeat(beat)}`), onSceneWritten: (beat) => events.push(`written:${sceneIdForBeat(beat)}`)},
    }),
  );
  assert.deepEqual(events, ['start:s05', 'file:s05', 'written:s05', 'start:s06', 'file:s06', 'written:s06', 'start:s07', 'file:s07', 'written:s07', 'session ends']);
});

// ---------------------------------------------------------------- when the session falls short

test('a scene the session leaves unwritten is written by a writer of its own, after the scene before it', async () => {
  const {dir, ctx} = setup('act-fallback');
  const run = writerOf(dir, {skip: ['s02']});
  const first = writerRuns(T)[0];
  const events: string[] = [];
  const {out, lines} = await captureLogs(() =>
    writeRun({...ctx, run: run.run}, first, first.beats, {hooks: {onSceneStart: (b) => events.push(`start:${sceneIdForBeat(b)}`), onSceneWritten: (b) => events.push(`written:${sceneIdForBeat(b)}`)}}),
  );
  assert.deepEqual(run.calls.map((c) => c.label), ['build:scenes:act-fallback:s01-s04', 'build:scene:act-fallback:s02']);
  assert.deepEqual(out.fellBack, ['s02']);
  assert.deepEqual(out.scenes.map((s) => [s.sceneId, s.ok]), [['s01', true], ['s02', true], ['s03', true], ['s04', true]]);
  // Its own writer: the usual prompt of one scene, after a finished scene and before a finished one.
  const own = run.calls[1];
  assert.equal(own.timeoutMs, SCENE_TIMEOUT_MS);
  assert.match(own.prompt, /The previous scene of this act, `scenes\/s01\.tsx`, is already written and checked/);
  assert.match(own.prompt, /Note: `scenes\/s03\.tsx`, the scene this one cuts into, is finished and stays as it is\. Read it, and end this scene on exactly what its frame 0 shows[^\n]* Never edit `scenes\/s03\.tsx`\.\n$/);
  // The records: the session's scenes with its session, the other with its own.
  const memo = readMemo(dir).sessions;
  assert.deepEqual([memo.s01.sessionId, memo.s03.sessionId, memo.s04.sessionId], Array(3).fill(run.calls[0].sessionId));
  assert.deepEqual([memo.s02.sessionId, memo.s02.done, memo.s02.attempts], [own.sessionId, true, 1]);
  assert.deepEqual(events.slice(-2), ['start:s02', 'written:s02']);
  const warn = lines.find((l) => l.message === 'act writer left scenes unwritten; writing them one by one')!;
  assert.deepEqual([warn.level, warn.run, warn.sessionOk, warn.written, warn.unwritten], ['warn', 's01-s04', true, ['s01', 's03', 's04'], ['s02']]);
});

test('a session that fails has every scene of its run written one by one, in order, from what it left', async () => {
  const {dir, ctx} = setup('act-failed');
  const run = writerOf(dir, {skip: ['s06', 's07'], fail: (o) => o.label.startsWith('build:scenes:')});
  const r = writerRuns(T).find((x) => x.id === 's05-s07')!;
  const {out, lines} = await captureLogs(() => writeRun({...ctx, run: run.run}, r, r.beats));
  assert.deepEqual(run.calls.map((c) => c.label), ['build:scenes:act-failed:s05-s07', 'build:scene:act-failed:s05', 'build:scene:act-failed:s06', 'build:scene:act-failed:s07']);
  assert.deepEqual(out.fellBack, ['s05', 's06', 's07']);
  assert.ok(out.scenes.every((s) => s.ok));
  // The scene the failed session did write is completed, not started over; the others are new.
  assert.match(run.calls[1].prompt, /Note: `scenes\/s05\.tsx` exists from an interrupted build\. Read it first and complete or repair it/);
  assert.doesNotMatch(run.calls[2].prompt, /exists from an interrupted build/);
  assert.match(run.calls[2].prompt, /The previous scene of this act, `scenes\/s05\.tsx`, is already written and checked/);
  const memo = readMemo(dir).sessions;
  assert.deepEqual(['s05', 's06', 's07'].map((id) => [memo[id].sessionId, memo[id].done]), [1, 2, 3].map((n) => [run.calls[n].sessionId, true]));
  const warn = lines.find((l) => l.message === 'act writer left scenes unwritten; writing them one by one')!;
  assert.deepEqual([warn.sessionOk, warn.error, warn.unwritten], [false, 'the session ran out of turns', ['s05', 's06', 's07']]);

  // A writer that throws, and scene writers that fail too: every scene is reported, none thrown.
  const {dir: dir2, ctx: ctx2} = setup('act-crashed');
  const crash = fakeRun(() => {
    throw new Error('claude could not be started');
  });
  const {out: out2} = await captureLogs(() => writeRun({...ctx2, run: crash.run}, r, r.beats));
  assert.deepEqual(out2.scenes.map((s) => [s.sceneId, s.ok, s.attempts, s.error]), ['s05', 's06', 's07'].map((id) => [id, false, 2, 'claude could not be started']));
  assert.equal(crash.calls.length, 1 + 3 * 2, 'the session, then two attempts for each scene');
  const memo2 = readMemo(dir2).sessions;
  assert.ok(['s05', 's06', 's07'].every((id) => memo2[id].done === false && sceneStands(dir2, Number(id.slice(1)) - 1, memo2[id], undefined) === false));
});

// ---------------------------------------------------------------- a build's runs

test('the runs of a build are written side by side, a split act one session after the other, a single scene by its own writer', async () => {
  const {dir, ctx} = setup('act-build');
  let inFlight = 0;
  let most = 0;
  const order: string[] = [];
  const run = fakeRun(async (o) => {
    const name = o.label.split(':').pop()!;
    order.push(`start:${name}`);
    most = Math.max(most, ++inFlight);
    await sleep(name === 's01-s04' ? 250 : 80);
    for (const id of asked(o)) writeFile(dir, `scenes/${id}.tsx`, sceneSrc(o.prompt, id));
    inFlight--;
    order.push(`end:${name}`);
  });
  const done: string[] = [];
  const {out, lines} = await captureLogs(() =>
    writeRuns({...ctx, run: run.run}, STACKS.map((_, i) => i), {concurrency: 6, onRun: (r) => void done.push(r.runId)}),
  );
  assert.deepEqual(run.calls.map((c) => c.label).sort(), ['build:scene:act-build:s09', 'build:scene:act-build:s11', 'build:scenes:act-build:s01-s04', 'build:scenes:act-build:s05-s07', 'build:scenes:act-build:s08-s10']);
  assert.equal(most, 4, 'every act at once: four sessions, the second of the split act waiting');
  assert.ok(order.indexOf('end:s01-s04') < order.indexOf('start:s05-s07'), 'the second session of the act starts when the first has finished');
  assert.match(run.calls.find((c) => c.label.endsWith('s05-s07'))!.prompt, /The previous scene of this act, `scenes\/s04\.tsx`, is already written and checked, and this\nscene opens with a hard cut from its last frame/);
  assert.deepEqual(out.map((r) => r.runId), ['s01-s04', 's05-s07', 's08-s10', 's09', 's11']);
  assert.deepEqual(done.slice().sort(), ['s01-s04', 's05-s07', 's08-s10', 's09', 's11']);
  assert.ok(out.every((r) => r.scenes.every((s) => s.ok)) && out.flatMap((r) => r.scenes).length === STACKS.length);
  const memo = readMemo(dir).sessions;
  assert.ok(STACKS.every((_, beat) => sceneStands(dir, beat, memo[sceneIdForBeat(beat)], undefined)));
  const scheduled = lines.find((l) => l.message === 'act writers scheduled')!;
  assert.deepEqual([scheduled.scenes, scheduled.concurrency, scheduled.maxScenes], [11, 6, 6]);
  assert.deepEqual((scheduled.runs as {id: string; after?: string}[]).map((r) => [r.id, r.after]), [['s01-s04', undefined], ['s05-s07', 's01-s04'], ['s08-s10', undefined], ['s09', undefined], ['s11', undefined]]);
  assert.equal(lines.find((l) => l.message === 'act writers finished')!.level, 'info');

  // No more sessions at once than the build allows.
  const {dir: dir2, ctx: ctx2} = setup('act-build-narrow');
  inFlight = most = 0;
  const narrow = fakeRun(async (o) => {
    most = Math.max(most, ++inFlight);
    await sleep(40);
    for (const id of asked(o)) writeFile(dir2, `scenes/${id}.tsx`, sceneSrc(o.prompt, id));
    inFlight--;
  });
  await captureLogs(() => writeRuns({...ctx2, run: narrow.run}, STACKS.map((_, i) => i), {concurrency: 2}));
  assert.equal(most, 2);
  const refused = await captureLogs(() => assert.rejects(writeRuns({...ctx2, story: undefined, run: narrow.run}, [0], {concurrency: 2}), /only for a build with a treatment/));
  assert.deepEqual(refused.lines.map((l) => [l.level, l.message]), [['error', 'writer runs asked for a build without a treatment']]);
});

test('a retry writes only the scenes that are missing, and their writer is told which neighbours are finished', async () => {
  const {dir, ctx} = setup('act-retry');
  // s01, s04 and s05 stand from the build before; s02, s03, s06 and s07 are to write.
  const standing = (id: string, beat: number) => `// @scene beat=${beat} title="Tale ${beat + 1}" stack=story\n// kept\nexport default function S${id.slice(1)}() {\n  return null;\n}\n`;
  for (const beat of [0, 3, 4]) writeFile(dir, `scenes/${sceneIdForBeat(beat)}.tsx`, standing(sceneIdForBeat(beat), beat));
  const run = writerOf(dir);
  const {out} = await captureLogs(() => writeRuns({...ctx, run: run.run}, [1, 2, 5, 6], {concurrency: 6}));
  assert.deepEqual(run.calls.map((c) => c.label).sort(), ['build:scenes:act-retry:s01-s04', 'build:scenes:act-retry:s05-s07']);
  const a = run.calls.find((c) => c.label.endsWith('s01-s04'))!.prompt;
  assert.match(a, /^Write 2 scenes of the video "A long video", one file per scene: `scenes\/s02\.tsx`, `scenes\/s03\.tsx`\./);
  assert.deepEqual([...a.matchAll(/^### Scene (s\d+): /gm)].map((m) => m[1]), ['s02', 's03']);
  // The first continues a finished scene; the last must meet a finished one it may not touch.
  assert.match(sectionOf(a, 's02'), /The previous scene of this act, `scenes\/s01\.tsx`, is already written and checked/);
  assert.match(sectionOf(a, 's02'), /Never edit the previous scene\./);
  assert.match(sectionOf(a, 's03'), /\nNote: `scenes\/s04\.tsx`, the scene this one cuts into, is finished and stays as it is\. Read it, and end this scene on exactly what its frame 0 shows/);
  assert.ok(!sectionOf(a, 's02').includes('is finished and stays as it is'));
  assert.match(a, /4b\. `node \S+studio\.mjs seam s02 s03`/);
  // The second run does not wait for the first (the scene it continues stands), and writes two.
  const b = run.calls.find((c) => c.label.endsWith('s05-s07'))!.prompt;
  assert.deepEqual([...b.matchAll(/^### Scene (s\d+): /gm)].map((m) => m[1]), ['s06', 's07']);
  assert.match(sectionOf(b, 's06'), /The previous scene of this act, `scenes\/s05\.tsx`, is already written and checked/);
  for (const beat of [0, 3, 4]) assert.ok(fs.readFileSync(path.join(dir, 'scenes', `${sceneIdForBeat(beat)}.tsx`), 'utf8').includes('// kept'), 'a finished scene is not rewritten');
  assert.deepEqual(out.flatMap((r) => r.scenes.map((s) => s.sceneId)), ['s02', 's03', 's06', 's07']);
  assert.deepEqual(Object.keys(readMemo(dir).sessions).sort(), ['s02', 's03', 's06', 's07']);

  // A scene kept from an interrupted build is completed by the run's writer.
  const {dir: dir2, ctx: ctx2} = setup('act-resume');
  writeFile(dir2, 'scenes/s02.tsx', standing('s02', 1));
  const again = writerOf(dir2);
  const first = writerRuns(T)[0];
  await captureLogs(() => writeRun({...ctx2, run: again.run}, first, first.beats, {resumeExisting: (beat) => beat === 1}));
  assert.match(sectionOf(again.calls[0].prompt, 's02'), /\nNote: `scenes\/s02\.tsx` exists from an interrupted build\. Read it first and complete or repair it rather than starting over\.\n/);
  assert.ok(!sectionOf(again.calls[0].prompt, 's01').includes('interrupted build'));
});

// ---------------------------------------------------------------- repairs

test('repairs that resume one session take turns; repairs of different sessions run side by side', async () => {
  const {ctx} = setup('act-repair');
  let inFlight = 0;
  const overlap = new Map<string, number>();
  let most = 0;
  const run = fakeRun(async (o) => {
    const key = o.resume ?? 'fresh';
    overlap.set(key, (overlap.get(key) ?? 0) + 1);
    most = Math.max(most, ++inFlight);
    assert.ok((overlap.get(key) ?? 0) <= 1 || key === 'fresh', `two turns of session ${key} at once`);
    await sleep(60);
    overlap.set(key, (overlap.get(key) ?? 0) - 1);
    inFlight--;
  });
  const problem = [{file: 'scenes/s01.tsx', line: 1, column: 1, message: 'broken', severity: 'error' as const}];
  const sc = {...ctx, run: run.run};
  const results = await captureLogs(() =>
    Promise.all([repairScene(sc, 's01', problem, 'session-a'), repairScene(sc, 's02', problem, 'session-a'), repairScene(sc, 's03', problem, 'session-a'), repairScene(sc, 's08', problem, 'session-b'), repairScene(sc, 's11', problem, null)]),
  );
  assert.equal(results.out.length, 5);
  assert.deepEqual(run.calls.map((c) => c.resume ?? null).sort(), [null, 'session-a', 'session-a', 'session-a', 'session-b'].sort());
  assert.ok(most >= 3, 'the three sessions worked at once');
  assert.ok(most <= 3, 'the three turns of one session did not');
});
