// A build reuses the Channelverse first. Build 1 makes a cast member and a place; Save gives them
// to the Channelverse. Build 2 pins the Channelverse, is offered both in its director's prompt,
// takes them as they are (their files are in the project before any writer runs) and has its
// cast writer build only what is missing. No agent, compiler or renderer runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {ClaudeRunOptions} from '../server/agent/claude';
import type {ChannelBrief, Treatment} from '../shared/types';
import {comp, fakeRun, makeProject, verseSandbox, writeFile} from './fixtures/verse';

// The configuration is read when the server modules load, so the sandbox is set up first.
const box = verseSandbox('cast-reuse-test');
const store = await import('../server/projects/store');
const {ensureHistory} = await import('../server/history');
const {buildCast, castComplete, castDeps} = await import('../server/build/cast');
const {runDirector} = await import('../server/build/direct');
const {treatmentToPlan, validateTreatment} = await import('../server/build/story');
const {pinVerse, pinnedVerse} = await import('../server/verse/pin');
const {readRegistry} = await import('../server/verse/registry');
const {readBase} = await import('../server/verse/writeback');
const {identityDiagnostics} = await import('../server/check');

test.after(() => box.cleanup());

// The stage's checks pass and its sheets are not drawn: no compiler, no renderer.
castDeps.checkProject = async () => ({ok: true, diagnostics: []});
castDeps.checkProjectDetailed = async () => ({ok: true, diagnostics: [], blocking: {}, reach: {}});
castDeps.renderKernelSheets = async () => [];

const EXPLAINER: ChannelBrief = {type: 'explainer', stacks: ['math']};
const NARRATION = ['The founder opens a shop on the high street', 'A lamp shows the first customer the way in'];
const STREET = {id: 'high-street', dimension: '2d', description: 'A row of shops', meaning: 'the market', extent: {x0: 0, x1: 3840, groundY: 860}, anchors: [{name: 'shop-door', at: [1300, 860]}]};
const rawTreatment = (cast: unknown[], places: unknown[]) => ({
  title: 'A video',
  thesis: 'A shop needs a way in',
  palette: [],
  world: {setting: 'A town', metaphor: 'A market', rules: [], places},
  cast,
  acts: [{id: 'a1', title: 'One', purpose: 'p', register: 'graphic', scenes: [1, 2]}],
  setPieces: [{scene: 1, idea: 'i', why: 'w'}, {scene: 2, idea: 'i', why: 'w'}],
  scenes: NARRATION.map((narration, i) => ({title: `Scene ${i + 1}`, narration, point: 'a point', idea: 'an idea', register: 'graphic', registerWhy: 'people', transitionIn: i ? 'cut' : 'fade', dimension: '2d'})),
});
const words = NARRATION.join(' ').split(' ');
const whisper = {segments: [{start: 0, end: words.length * 0.4, text: NARRATION.join(' '), words: words.map((word, i) => ({word: ` ${word}`, start: i * 0.4, end: i * 0.4 + 0.3}))}]};
const page = (title: string) => `// @scene beat=0 title="${title}"\nexport default function Page() {\n  return null;\n}\n`;
const read = (dir: string, rel: string) => (fs.existsSync(path.join(dir, rel)) ? fs.readFileSync(path.join(dir, rel), 'utf8') : null);
const castStage = (projectId: string, dir: string, treatment: Treatment, run: ReturnType<typeof fakeRun>['run']) => buildCast({projectId, dir, treatment, plan: treatmentToPlan(treatment), designs: new Map(), run});

test('build 1 makes a member and a place; Save gives them to the Channelverse; build 2 takes them and builds only what is missing', async () => {
  // ---- build 1: everything is new
  const idA = 'first-video-ab12';
  const dirA = makeProject(box.projects, idA, {}, {name: 'The first video', mode: 'auto'});
  await ensureHistory(dirA);
  const v1 = validateTreatment(rawTreatment([{id: 'founder', kind: 'figure', description: 'a tall founder', meaning: 'the maker'}], [STREET]), null, undefined, '2d', {channel: EXPLAINER});
  assert.deepEqual(v1.fatal, []);
  const t1 = v1.treatment!;
  fs.writeFileSync(path.join(dirA, 'treatment.json'), JSON.stringify(t1));
  const w1 = fakeRun(() => {
    writeFile(dirA, 'shared/cast/founder.tsx', comp('Founder', '', 'Tall, in a long coat.'));
    writeFile(dirA, 'shared/world/high-street.tsx', comp('HighStreet', "import {HIGH_STREET} from './high-street.anchors';\n"));
    writeFile(dirA, 'scenes/cast.tsx', page('Cast sheet'));
    writeFile(dirA, 'scenes/kernel-places.tsx', page('Places'));
  });
  await castStage(idA, dirA, t1, w1.run);
  assert.equal(w1.calls.length, 1);
  assert.match(w1.calls[0].prompt, /`founder` \(figure\)/);
  const saved = await store.saveProject(idA);
  assert.deepEqual(saved.verse && 'added' in saved.verse ? saved.verse.added : null, ['founder', 'high-street'], 'the new member and place go to the Channelverse on Save');
  const entry = (id: string) => readRegistry(box.verse).entries.find((e) => e.id === id)!;
  const founderInVerse = box.read('shared/cast/founder.tsx');
  const anchorsInVerse = box.read('shared/world/high-street.anchors.ts');

  // ---- build 2: pin, then the director is offered both
  const idB = 'second-video-cd34';
  const dirB = makeProject(box.projects, idB, {}, {name: 'The second video', mode: 'auto', build: {state: 'running'}});
  await pinVerse(idB, 'start');
  assert.deepEqual(pinnedVerse(dirB)!.info.entries, ['founder', 'high-street']);
  const d = fakeRun(() => ({
    structured: rawTreatment(
      [
        {id: 'founder', kind: 'figure', description: '', meaning: 'the maker', reuse: true},
        {id: 'lamp', kind: 'prop', description: 'a brass lamp', meaning: 'the way in'},
      ],
      [{id: 'high-street', dimension: '2d', description: '', meaning: 'the market', extent: {}, anchors: [], reuse: true}],
    ),
  }));
  const directed = await runDirector({projectId: idB, dir: dirB, whisper, brief: 'the founder and a lamp', durationSec: 10, visuals: '2d', channel: EXPLAINER, run: d.run});
  const prompt = d.calls[0].prompt;
  assert.match(prompt, /## The Channelverse/);
  assert.match(prompt, /^- founder \| Character \| math \| 2d \| a tall founder$/m);
  assert.match(prompt, /^- high-street \| Set \| math \| 2d \| A row of shops \| anchors: shop-door \| 2d 3840×860 px$/m);
  assert.match(prompt, /^Taken ids \(never use one for something new\): founder, high-street$/m);
  assert.ok(prompt.indexOf('## The Channelverse') < prompt.indexOf('## How to think'), 'the inventory sits with the inputs');
  const t2 = directed.treatment;
  assert.deepEqual(t2.cast.map((c) => [c.id, c.from ?? null]), [['founder', {id: 'founder', version: entry('founder').version}], ['lamp', null]]);
  assert.deepEqual(t2.world.places[0].from, {id: 'high-street', version: entry('high-street').version});
  assert.deepEqual(t2.world.places[0].extent, STREET.extent, 'a reused place has the geometry it was saved with');
  fs.writeFileSync(path.join(dirB, 'treatment.json'), JSON.stringify(t2));

  // ---- build 2: the copies are there before the writer starts, and the writer builds the rest
  let before: Record<string, string | null> = {};
  let castPrompt = '';
  const w2 = fakeRun((o: ClaudeRunOptions) => {
    before = {founder: read(dirB, 'shared/cast/founder.tsx'), street: read(dirB, 'shared/world/high-street.tsx'), anchors: read(dirB, 'shared/world/high-street.anchors.ts'), lamp: read(dirB, 'shared/cast/lamp.tsx')};
    castPrompt = o.prompt;
    writeFile(dirB, 'shared/cast/lamp.tsx', comp('Lamp', '', 'A brass lamp.'));
    // A writer that changes what came from the Channelverse has it put back.
    writeFile(dirB, 'shared/cast/founder.tsx', comp('Founder', '', 'Redrawn by the writer.'));
    writeFile(dirB, 'scenes/cast.tsx', page('Cast sheet'));
    writeFile(dirB, 'scenes/kernel-places.tsx', page('Places'));
  });
  await castStage(idB, dirB, t2, w2.run);
  assert.equal(w2.calls.length, 1);
  assert.deepEqual(before, {founder: founderInVerse, street: box.read('shared/world/high-street.tsx'), anchors: anchorsInVerse, lamp: null}, 'the reused closures are copied in before any writer runs');
  assert.equal(read(dirB, 'shared/cast/founder.tsx'), founderInVerse, 'the copy is put back after the writer');
  assert.equal(read(dirB, 'shared/world/high-street.anchors.ts'), anchorsInVerse, 'a reused place keeps the anchors it came with');

  const castBlock = castPrompt.slice(castPrompt.indexOf('Cast members:'), castPrompt.indexOf('Palette of this video'));
  assert.match(castBlock, /`lamp` \(prop\): a brass lamp\. Stands for: the way in\. Build: 2D `shared\/cast\/lamp\.tsx`/);
  assert.doesNotMatch(castBlock, /founder/, 'the writer builds only what the Channelverse does not have');
  assert.doesNotMatch(castPrompt, /## Places/, 'and no place: the one it needs is reused');
  assert.match(castPrompt, /\*\*Already written, leave as they are\.\*\*[\s\S]*`shared\/cast\/founder\.tsx`[\s\S]*`shared\/world\/high-street\.tsx`/);
  assert.match(castPrompt, /`scenes\/cast\.tsx` \(title "Cast sheet"\): `founder`, `lamp`/, 'the sheet still shows the whole cast');
  assert.match(castPrompt, /`scenes\/kernel-places\.tsx` \(title "Places"\)[^\n]*`high-street`/);

  assert.deepEqual(readBase(dirB).reused, ['founder', 'high-street'], 'the project remembers what it took');
  assert.equal(castComplete(dirB, t2), true);
  assert.deepEqual(identityDiagnostics(dirB), []);
  writeFile(dirB, 'shared/cast/founder.tsx', comp('Founder', '', 'Changed during the build.'));
  assert.deepEqual(identityDiagnostics(dirB).map((x) => [x.rule, x.file]), [['verse-identity', 'shared/cast/founder.tsx']], 'a reused member changed during the build is reported');
});
