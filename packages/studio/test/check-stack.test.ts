// The build dispatched by stack, in a hybrid channel whose videos mix explainer and story scenes:
// the check holds every scene to the stack its header names, a scene writer gets the inputs of
// its own stack, the cast stage builds each stack's assets with that stack's writer, a change of
// stack inside an act is a plain cut that no continuity rule looks across, and a new project
// takes only the options its channel can use. No agent, renderer or browser runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {ClaudeRunOptions} from '../server/agent/claude';
import type {StackId, Treatment, VoiceTimings} from '../shared/types';
import {comp, fakeRun, makeProject, verseSandbox, writeFile} from './fixtures/verse';

const box = verseSandbox('check-stack-test');
const {checkDir, headerStackProblem} = await import('../server/check');
const {newProjectOptions} = await import('../server/channel');
const {buildCast, castComplete, castDeps, storyAssetsOf, storyPagesOf} = await import('../server/build/cast');
const {continuityPredecessor, inActSeamPairs, writeScene} = await import('../server/build/scenes');
const {declaredCut} = await import('../server/build/audit');
const {projectTsconfig, sceneFileValid} = await import('../server/build/scaffold');
const {treatmentToPlan, validateTreatment} = await import('../server/build/story');
const {snapshotFile} = await import('../server/style');
const {KERNEL_LOOK_ID} = await import('../shared/kernel');

test.after(() => box.cleanup());

castDeps.checkProject = async () => ({ok: true, diagnostics: []});
castDeps.checkProjectDetailed = async () => ({ok: true, diagnostics: [], blocking: {}, reach: {}});
castDeps.renderKernelSheets = async () => [];

type Channel = {type: 'explainer' | 'hybrid' | 'storytelling'; stacks: StackId[]};
const HYBRID: Channel = {type: 'hybrid', stacks: ['math', 'story']};
const STORY: Channel = {type: 'storytelling', stacks: ['story', 'math']};
const neutral = JSON.parse(fs.readFileSync(box.style, 'utf8')) as {channel: Record<string, unknown>};
/** A project on disk whose own style copy describes `channel`. */
const projectOn = (id: string, channel: Channel, files: Record<string, string> = {}) => {
  const dir = makeProject(box.projects, id, files, {mode: 'auto', build: {state: 'running'}});
  fs.writeFileSync(snapshotFile(dir), JSON.stringify({...neutral, channel: {...neutral.channel, guidance: '', bible: {cast: '', places: '', props: '', world: ''}, ...channel}}));
  return dir;
};
const sceneSrc = (header: string, body = '') => `${header}\n${body}export default function Scene() {\n  return null;\n}\n`;

// ---------------------------------------------------------------- the check

test('a header names its stack where the channel needs it, and only one the channel allows and the design was made for', () => {
  const both = ['math', 'story'] as const;
  assert.deepEqual(headerStackProblem({stack: 'math'}, false, both, null, 's01'), {rule: 'missing-stack', message: "the header must name the scene's stack: add stack=math|story"});
  assert.deepEqual(headerStackProblem({stack: 'math'}, false, both, 'story', 's01')?.message, "the header must name the scene's stack: add stack=story");
  assert.equal(headerStackProblem({stack: 'math'}, false, ['math'], null, 's01'), null, 'an explainer-only channel names no stack');
  assert.equal(headerStackProblem({stack: 'story'}, true, ['math'], null, 's01')?.rule, 'stack-not-allowed');
  assert.equal(headerStackProblem({stack: 'story'}, true, both, 'math', 's01')?.rule, 'stack-mismatch');
  assert.equal(headerStackProblem({stack: 'story'}, true, both, 'story', 's01'), null);
  assert.equal(headerStackProblem({stack: 'story'}, true, null, null, 's01'), null, 'a folder without a channel is not held to one');
});

test('the check holds every scene of a hybrid project to its stack and lints each file by its stack', async () => {
  const dir = projectOn('hybrid-check-0001', HYBRID, {
    'tsconfig.json': projectTsconfig(),
    'scenes/s01.tsx': sceneSrc('// @scene beat=0 title="One" stack=math'),
    'scenes/s02.tsx': sceneSrc('// @scene beat=1 title="Two"'),
    'scenes/s03.tsx': sceneSrc('// @scene beat=2 title="Three" stack=comic'),
    'scenes/s04.tsx': sceneSrc('// @scene beat=3 title="Four" stack=story'),
    'design/s04.json': JSON.stringify({stack: 'math'}),
    'scenes/s05.tsx': sceneSrc('// @scene beat=4 title="Five" stack=story', "import {S} from '@stack/style';\nvoid S;\n"),
    'shared/story/art/lamp.ts': "import {S, defineArt} from '@story/art';\nexport const lamp = defineArt({id: 'lamp', desc: 'A lamp.', w: 20, h: 60, draw(g) {\n  g.piece(S.rect(-5, -60, 10, 60), '#ffcc00');\n}});\n",
  });
  const r = await checkDir(dir, {beats: null});
  // The story rules of a scene (it has no host here) are the story lint's own business.
  const rules = r.diagnostics.filter((d) => d.rule && d.rule !== 'story/host').map((d) => [d.file, d.rule]).sort();
  assert.deepEqual(rules, [
    ['scenes/s02.tsx', 'missing-stack'],
    ['scenes/s03.tsx', 'unknown-stack'],
    ['scenes/s04.tsx', 'stack-mismatch'],
    ['scenes/s05.tsx', 'wrong-stack-import'],
    ['shared/story/art/lamp.ts', 'story/no-raw-color'],
  ]);
  assert.match(r.diagnostics.find((d) => d.rule === 'wrong-stack-import')!.message, /belongs to the Math stack; this is a Story scene/);
  const narrow = await checkDir(dir, {beats: null, sceneIds: ['s04'], stacks: ['math']});
  assert.deepEqual(narrow.diagnostics.filter((d) => d.sceneId === 's04' && d.rule && d.rule !== 'story/host').map((d) => d.rule), ['stack-not-allowed']);
});

test('a scene file whose header names another stack than its design is written again', () => {
  const dir = projectOn('hybrid-valid-0001', HYBRID, {
    'scenes/s01.tsx': sceneSrc('// @scene beat=0 title="One" stack=math'),
    'design/s01.json': JSON.stringify({stack: 'story'}),
    'scenes/s02.tsx': sceneSrc('// @scene beat=1 title="Two" stack=story'),
    'design/s02.json': JSON.stringify({stack: 'story'}),
  });
  assert.equal(sceneFileValid(dir, 's01', 0), false);
  assert.equal(sceneFileValid(dir, 's02', 1), true);
});

// ---------------------------------------------------------------- the hybrid video

const NARRATION = ['The founder counts the cost', 'The old maker sets down his cup', 'The founder counts again', 'Then the market opens'];
const SET = {id: 'oldWorkshop', stack: 'story', dimension: '3d', description: 'A workshop', meaning: 'the craft', extent: {x: 0, z: 0, w: 8, d: 6}, anchors: [{name: 'bench', at: [0, 0, 0]}]};
const raw = {
  title: 'A hybrid video',
  thesis: 'Craft takes time',
  palette: [],
  world: {setting: 'A town', metaphor: 'A market', rules: [], places: [SET]},
  cast: [
    {id: 'founder', kind: 'figure', description: 'tall', meaning: 'the maker of numbers', stack: 'math'},
    {id: 'oldMaker', kind: 'figure', description: 'bent', meaning: 'the craft', stack: 'story'},
    {id: 'teaCup', kind: 'prop', description: 'chipped', meaning: 'patience', stack: 'story'},
  ],
  // One act cuts from the chart to the workshop and back; the market opens a second act.
  acts: [
    {id: 'a1', title: 'One', purpose: 'p', register: 'mixed', scenes: [1, 2, 3]},
    {id: 'a2', title: 'Two', purpose: 'p', register: 'graphic', scenes: [4]},
  ],
  setPieces: [{scene: 1, idea: 'i', why: 'w'}, {scene: 4, idea: 'i', why: 'w'}],
  scenes: [
    {title: 'Cost', narration: NARRATION[0], point: 'p', idea: 'a chart', register: 'mathematical', registerWhy: 'numbers', transitionIn: 'fade', dimension: '2d', stack: 'math'},
    {title: 'Cup', narration: NARRATION[1], point: 'p', idea: 'the cup', transitionIn: 'cut', stack: 'story', places: ['oldWorkshop']},
    {title: 'Again', narration: NARRATION[2], point: 'p', idea: 'the chart again', register: 'mathematical', registerWhy: 'numbers', transitionIn: 'cut', dimension: '2d', stack: 'math'},
    {title: 'Market', narration: NARRATION[3], point: 'p', idea: 'the market', register: 'graphic', registerWhy: 'people', transitionIn: 'fade', dimension: '2d', stack: 'math'},
  ],
};
const hybridTreatment = (): Treatment => {
  const v = validateTreatment(raw, null, undefined, '2d', {channel: HYBRID});
  assert.deepEqual(v.fatal, []);
  return v.treatment!;
};
const timings: VoiceTimings = {
  audio: {file: 'voice.wav', duration: 8},
  beats: NARRATION.map((text, i) => ({index: i, start: i * 2, end: i * 2 + 1.8, text})),
  words: NARRATION.flatMap((text, i) => text.split(' ').map((w, k) => ({text: w, word: w.toLowerCase(), beat: i, start: i * 2 + k * 0.3, end: i * 2 + k * 0.3 + 0.25, matched: true}))),
};

test('a change of stack inside an act is a plain cut: continuity follows the scenes of the same stack across it', () => {
  const t = hybridTreatment();
  assert.equal(t.scenes[1].transitionIn, 'cut');
  assert.equal(continuityPredecessor(t, 1), null, 'the story scene has nothing of its own stack before it in the act');
  assert.equal(continuityPredecessor(t, 2), 0, 'the chart picks up where the chart left off, across the insert');
  assert.equal(continuityPredecessor(t, 3), null, 'a new act starts afresh');
  assert.deepEqual(inActSeamPairs(t, timings, 30).map((p) => `${p.from}>${p.to}`), [], 'no seam is measured across a change of stack');
  assert.equal(declaredCut(t, new Map(), 0, 1), true);
  assert.equal(declaredCut(t, new Map(), 1, 2), true);
});

test('each scene writer gets its own stack: the header, the shared assets, the palette and the scene it continues', async () => {
  const dir = projectOn('hybrid-write-0001', HYBRID);
  const t = hybridTreatment();
  const prompts = new Map<string, string>();
  const run = fakeRun((o: ClaudeRunOptions) => {
    const id = o.label.split(':').pop()!;
    prompts.set(id, o.prompt);
    const header = /\/\/ @scene beat=\d+ title="[^"]*"(?: stack=\w+)?/.exec(o.prompt)![0];
    writeFile(dir, `scenes/${id}.tsx`, `${header}\nexport default function S${id.slice(1)}() {\n  return null;\n}\n`);
  });
  const ctx = {projectId: 'hybrid-write-0001', dir, plan: treatmentToPlan(t), timings, fps: 30, run: run.run, story: {treatment: t, designs: new Map(), castIds: []}};
  for (const beat of [0, 1, 2]) {
    const r = await writeScene(ctx, beat, {resumeExisting: false});
    assert.equal(r.ok, true, r.error);
  }
  const s01 = prompts.get('s01')!;
  const s02 = prompts.get('s02')!;
  const s03 = prompts.get('s03')!;
  assert.match(s01, /\/\/ @scene beat=0 title="Cost" stack=math/);
  assert.match(s02, /\/\/ @scene beat=1 title="Cup" stack=story/);
  assert.match(s02, /shared\/story\//, 'a story scene is told what the story stack shares');
  assert.match(s02, /imports nothing from `\.\.\/shared\/palette`/);
  assert.doesNotMatch(s01, /imports nothing from `\.\.\/shared\/palette`/);
  assert.match(s02, /It is built on another stack, so the cut between you shows a picture of its own\./);
  assert.match(s03, /cuts away from `scenes\/s01\.tsx`/, 'the chart continues the chart, not the story insert');
  assert.match(fs.readFileSync(path.join(dir, 'scenes/s02.tsx'), 'utf8'), /stack=story/);
});

test('the cast stage builds each stack with its own writer: math members, then the story rigs, art and sets', async () => {
  const t = hybridTreatment();
  const dir = projectOn('hybrid-cast-0001', HYBRID, {
    'scenes/s01.tsx': sceneSrc('// @scene beat=0 title="Cost" stack=math'),
    'scenes/kernel-story-set-2.tsx': sceneSrc('// @scene beat=0 title="Set gone" stack=story'),
  });
  const assets = storyAssetsOf(t);
  assert.deepEqual(assets.map((a) => [a.kind, a.id, a.file]), [
    ['cast', 'oldMaker', 'shared/story/cast/oldMaker.ts'],
    ['art', 'teaCup', 'shared/story/art/teaCup.ts'],
    ['sets', 'oldWorkshop', 'shared/story/sets/oldWorkshop.ts'],
  ]);
  assert.deepEqual(storyPagesOf(assets).map((p) => [p.id, p.members]), [['kernel-story-cast', ['oldMaker']], ['kernel-story-art', ['teaCup']], ['kernel-story-set', ['oldWorkshop']]]);
  const s01 = fs.readFileSync(path.join(dir, 'scenes/s01.tsx'), 'utf8');
  const run = fakeRun((o: ClaudeRunOptions) => {
    if (o.label.endsWith(':story')) {
      for (const a of assets) writeFile(dir, a.file, `export const ${a.id} = {};\n`);
      writeFile(dir, 'shared/story/cast/oldMaker.pose.ts', 'export const STAND = 1;\n');
      for (const p of storyPagesOf(assets)) writeFile(dir, `scenes/${p.id}.tsx`, sceneSrc(`// @scene beat=0 title="${p.title}" stack=story`));
      // Out of its scope: put back after the run.
      writeFile(dir, 'scenes/s01.tsx', 'changed by the story writer\n');
      writeFile(dir, 'shared/cast/founder.tsx', 'changed by the story writer\n');
      return;
    }
    writeFile(dir, 'shared/cast/founder.tsx', comp('Founder'));
    writeFile(dir, 'scenes/cast.tsx', sceneSrc('// @scene beat=0 title="Cast sheet" stack=math'));
  });
  const out = await buildCast({projectId: 'hybrid-cast-0001', dir, treatment: t, plan: treatmentToPlan(t), designs: new Map(), run: run.run});
  assert.equal(out.skipped, false);
  assert.deepEqual(run.calls.map((c) => c.label), ['build:cast:hybrid-cast-0001', 'build:cast:hybrid-cast-0001:story']);
  const [castPrompt, storyPrompt] = run.calls.map((c) => c.prompt);
  const castBlock = castPrompt.slice(castPrompt.indexOf('Cast members:'), castPrompt.indexOf('Palette of this video'));
  assert.match(castBlock, /`founder` \(figure\)/);
  assert.doesNotMatch(castBlock, /oldMaker|teaCup/, 'the math writer builds the math cast only');
  assert.doesNotMatch(castPrompt, /oldWorkshop/);
  assert.match(castPrompt, /`\/\/ @scene beat=0 title="<its title above>" stack=math`/, 'its pages name their stack in a hybrid channel');
  assert.match(storyPrompt, /^You are the story asset writer of the video "A hybrid video"/);
  assert.doesNotMatch(storyPrompt, /\{\{/, 'every placeholder of the story prompt is filled');
  for (const must of ['`oldMaker` (rig, figure)', '`teaCup` (art, prop)', '`oldWorkshop` (set)', 'bench [0, 0, 0]', 'scenes/kernel-story-cast.tsx', 'scenes/kernel-story-art.tsx', 'scenes/kernel-story-set.tsx', '`shared/story/sets/oldWorkshop.ts`']) assert.ok(storyPrompt.includes(must), must);
  assert.doesNotMatch(storyPrompt, /founder/);
  assert.equal(fs.readFileSync(path.join(dir, 'scenes/s01.tsx'), 'utf8'), s01, 'what the story writer may not touch is put back');
  assert.equal(fs.readFileSync(path.join(dir, 'shared/cast/founder.tsx'), 'utf8'), comp('Founder'));
  assert.equal(fs.existsSync(path.join(dir, 'shared/story/cast/oldMaker.pose.ts')), true, 'a helper of its own asset stays');
  assert.equal(fs.existsSync(path.join(dir, 'scenes/kernel-story-set-2.tsx')), false, 'a review page the treatment no longer has is removed');
  assert.equal(fs.existsSync(path.join(dir, 'scenes', `${KERNEL_LOOK_ID}.tsx`)), true, 'the explainer look page is written');
  assert.equal(castComplete(dir, t), true);
  fs.rmSync(path.join(dir, 'shared/story/art/teaCup.ts'));
  assert.equal(castComplete(dir, t), false, 'a missing story asset means the cast is not complete');
});

test('a video of story scenes only runs only the story writer and has no math look page', async () => {
  const dir = projectOn('story-cast-0001', STORY, {[`scenes/${KERNEL_LOOK_ID}.tsx`]: sceneSrc('// @scene beat=0 title="Look"')});
  const v = validateTreatment(
    {...raw, cast: raw.cast.filter((c) => c.stack === 'story'), acts: [{id: 'a1', title: 'One', purpose: 'p', register: 'graphic', scenes: [1, 2]}], setPieces: [{scene: 1, idea: 'i', why: 'w'}, {scene: 2, idea: 'i', why: 'w'}], scenes: [raw.scenes[1], {...raw.scenes[1], title: 'Cup again', narration: NARRATION[2]}].map((s, i) => ({...s, transitionIn: i ? 'cut' : 'fade'}))},
    null,
    undefined,
    undefined,
    {channel: STORY},
  );
  assert.deepEqual(v.fatal, []);
  const t = v.treatment!;
  const assets = storyAssetsOf(t);
  const run = fakeRun(() => {
    for (const a of assets) writeFile(dir, a.file, `export const ${a.id} = {};\n`);
    for (const p of storyPagesOf(assets)) writeFile(dir, `scenes/${p.id}.tsx`, sceneSrc(`// @scene beat=0 title="${p.title}" stack=story`));
  });
  await buildCast({projectId: 'story-cast-0001', dir, treatment: t, plan: treatmentToPlan(t), designs: new Map(), run: run.run});
  assert.deepEqual(run.calls.map((c) => c.label), ['build:cast:story-cast-0001:story']);
  assert.equal(fs.existsSync(path.join(dir, 'scenes', `${KERNEL_LOOK_ID}.tsx`)), false);
  assert.equal(castComplete(dir, t), true);
});

// ---------------------------------------------------------------- a new project

test('a new project takes only the options its channel can use', () => {
  const explainer = {stacks: ['math']} as const;
  const storyOnly = {stacks: ['story']} as const;
  assert.deepEqual(newProjectOptions({}, explainer), {mode: 'auto', visuals: '2d', fillAudioFx: false});
  assert.deepEqual(newProjectOptions({mode: 'quantitative', visuals: '3d', fillAudioFx: '1'}, explainer), {mode: 'quantitative', visuals: undefined, fillAudioFx: true});
  assert.deepEqual(newProjectOptions({visuals: 'mixed', fillAudioFx: true}, {stacks: ['math', 'story']}), {mode: 'auto', visuals: 'mixed', fillAudioFx: true});
  assert.deepEqual(newProjectOptions({visuals: '3d', fillAudioFx: 'false'}, storyOnly), {mode: 'auto', visuals: undefined, fillAudioFx: false}, 'visuals choose between 2D and 3D math scenes');
  const status = (body: Record<string, unknown>, channel: {stacks: readonly StackId[]}) => {
    try {
      newProjectOptions(body, channel);
      return null;
    } catch (e) {
      return [(e as {status?: number}).status, (e as Error).message];
    }
  };
  assert.deepEqual(status({mode: 'quantitative'}, storyOnly), [400, 'mode "quantitative" needs the math stack, which this profile\'s style does not use']);
  assert.deepEqual(status({mode: 'live'}, explainer), [400, 'mode must be "auto" or "quantitative"']);
  assert.deepEqual(status({visuals: '4d'}, explainer), [400, 'visuals must be one of 2d, 3d, mixed']);
  assert.deepEqual(status({fillAudioFx: 'yes'}, explainer), [400, 'fillAudioFx must be true or false']);
});
