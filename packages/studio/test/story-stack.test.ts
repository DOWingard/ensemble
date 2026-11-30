// The stack in the treatment and design contracts: each scene, cast member and place is built for
// one of the channel's stacks (the primary one when it names none), a stack that stages scenes one
// way fixes their register and dimension, a change of stack inside an act is a plain cut, and a
// design is made for the stack of its row. A story design also says who speaks which words of the beat.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import type {ChannelType, StackId, Treatment} from '../shared/types';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-story-stack-'));
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
process.env.STUDIO_LOG_LEVEL ??= 'error';
after(() => fs.rmSync(root, {recursive: true, force: true}));

const {treatmentSchema, validateTreatment, validateDesign, usedStacks, renderTreatmentScriptMd, DESIGN_SCHEMA} = await import('../server/build/story');
const {narrationTokens} = await import('../server/build/text');
const {stackEdits, stackOf, sceneKindLabel, stacksOfProject, coerceDesign, applyEditsLocally} = await import('../client/review');

type Raw = Record<string, unknown>;
type Channel = {type: ChannelType; stacks: readonly StackId[]};
const EXPLAINER: Channel = {type: 'explainer', stacks: ['math']};
const HYBRID: Channel = {type: 'hybrid', stacks: ['math', 'story']};
const STORY_FIRST: Channel = {type: 'storytelling', stacks: ['story', 'math']};

const narration = (n: number) => `Scene number ${['one', 'two', 'three', 'four'][n - 1]} happens right here today`;
const scene = (n: number, extra: Raw = {}): Raw => ({title: `Scene ${n}`, narration: narration(n), point: 'a point', idea: 'an idea', register: 'graphic', registerWhy: 'people', transitionIn: 'cut', dimension: '2d', ...extra});
const storyScene = (n: number, extra: Raw = {}): Raw => ({title: `Scene ${n}`, narration: narration(n), point: 'a point', idea: 'an idea', transitionIn: 'cut', stack: 'story', ...extra});
const SET = {id: 'oldWorkshop', stack: 'story', dimension: '3d', description: 'A workshop', meaning: 'the craft', extent: {x: 0, z: 0, w: 8, d: 6}, anchors: [{name: 'bench', at: [0, 0, 0]}, {name: 'frontDoor', at: [2, 0, 1]}]};
const treatment = (scenes: Raw[], extra: Raw = {}): Raw => ({
  title: 'A video',
  thesis: 'A thesis',
  palette: [],
  world: {setting: 'A town', metaphor: 'A market', rules: [], places: []},
  cast: [{id: 'founder', kind: 'figure', description: 'tall', meaning: 'the maker'}],
  acts: [
    {id: 'a1', title: 'One', purpose: 'p', register: 'graphic', scenes: [1, 2]},
    {id: 'a2', title: 'Two', purpose: 'p', register: 'graphic', scenes: [3, 4]},
  ],
  setPieces: [
    {scene: 1, idea: 'i', why: 'w'},
    {scene: 3, idea: 'i', why: 'w'},
  ],
  scenes,
  ...extra,
});
/** Two math scenes, then an act of two story scenes with a story character and a set. */
const hybrid = (extra: Raw = {}): Raw =>
  treatment([scene(1), scene(2), storyScene(3), storyScene(4)], {
    cast: [
      {id: 'founder', kind: 'figure', description: 'tall', meaning: 'the maker', stack: 'math'},
      {id: 'oldMaker', kind: 'figure', description: 'bent', meaning: 'the craft', stack: 'story'},
    ],
    world: {setting: 'A town', metaphor: 'A market', rules: [], places: [SET]},
    ...extra,
  });

const errorAt = (v: {issues: {errors: {message: string; path?: string}[]}}, path: string) => v.issues.errors.find((e) => e.path === path)?.message;
const warningAt = (v: {issues: {warnings: {message: string; path?: string}[]}}, path: string) => v.issues.warnings.find((e) => e.path === path)?.message;
const valid = (raw: Raw, channel?: Channel, visuals: '2d' | '3d' | 'mixed' = '2d'): Treatment => {
  const v = validateTreatment(raw, null, undefined, visuals, channel ? {channel: {type: channel.type, stacks: [...channel.stacks]}} : {});
  assert.deepEqual(v.fatal, []);
  assert.ok(v.treatment);
  return v.treatment;
};
const check = (raw: Raw, channel: Channel, visuals: '2d' | '3d' | 'mixed' = '2d') =>
  validateTreatment(raw, null, undefined, visuals, {channel: {type: channel.type, stacks: [...channel.stacks]}});

// ---------------------------------------------------------------- the treatment

test('without a channel a treatment is an explainer one: every scene and cast member takes the default stack', () => {
  const t = valid(treatment([scene(1), scene(2), scene(3), scene(4)]));
  assert.deepEqual(t.scenes.map((s) => s.stack), ['math', 'math', 'math', 'math']);
  assert.deepEqual(t.cast.map((c) => c.stack), ['math']);
  assert.deepEqual(t.stacks, ['math']);
  assert.deepEqual(usedStacks(t), ['math']);
  // The same input with the explainer-only channel given gives the same treatment.
  assert.deepEqual(valid(treatment([scene(1), scene(2), scene(3), scene(4)]), EXPLAINER), t);
});

test('a scene that names no stack takes the channel\'s lead one', () => {
  const rows = [1, 2, 3, 4].map((n) => {
    const {stack: _stack, ...rest} = storyScene(n);
    return rest;
  });
  const t = valid(treatment(rows, {cast: []}), STORY_FIRST);
  assert.deepEqual(t.scenes.map((s) => s.stack), ['story', 'story', 'story', 'story']);
  assert.deepEqual(t.scenes.map((s) => [s.register, s.dimension]), Array(4).fill(['graphic', '3d']));
  assert.deepEqual(t.stacks, ['story', 'math'], 'the channel\'s stacks, lead first');
  assert.deepEqual(usedStacks(t), ['story']);
});

test('a hybrid treatment keeps each scene, cast member and place on its own stack', () => {
  const t = valid(hybrid(), HYBRID);
  assert.deepEqual(t.scenes.map((s) => s.stack), ['math', 'math', 'story', 'story']);
  assert.deepEqual(t.cast.map((c) => [c.id, c.stack]), [['founder', 'math'], ['oldMaker', 'story']]);
  assert.deepEqual(t.world.places.map((p) => [p.id, p.stack, p.dimension]), [['oldWorkshop', 'story', '3d']]);
  assert.deepEqual(t.world.places[0].anchors.map((a) => a.name), ['bench', 'frontDoor']);
  assert.deepEqual(usedStacks(t), ['math', 'story']);
  // Math rows still follow the project's visuals; story rows are staged the one way the story stack stages.
  assert.deepEqual(t.scenes.map((s) => s.dimension), ['2d', '2d', '3d', '3d']);
});

test('an unknown stack and a stack outside the channel are refused at the scene', () => {
  const unknown = check(treatment([scene(1, {stack: 'clay'}), scene(2), scene(3), scene(4)]), HYBRID);
  assert.equal(errorAt(unknown, '/scenes/0/stack'), 'Scene 1: unknown stack "clay" (known: math, story).');
  const outside = check(treatment([scene(1), scene(2), storyScene(3), storyScene(4)]), EXPLAINER);
  assert.equal(errorAt(outside, '/scenes/2/stack'), 'Scene 3: stack "story" is not one of this channel\'s stacks (math).');
  assert.equal(outside.treatment, null);
});

test('a story scene is always graphic and 3D: another register is an error, another dimension is ignored with a warning', () => {
  const maths = check(hybrid({scenes: [scene(1), scene(2), storyScene(3, {register: 'mathematical'}), storyScene(4)]}), HYBRID);
  assert.equal(errorAt(maths, '/scenes/2/register'), 'Scene 3: a story scene is always "graphic" (got "mathematical"). Use stack "math" for a mathematical scene.');
  const storyOnly = check(treatment([1, 2, 3, 4].map((n) => storyScene(n, n === 1 ? {register: 'mathematical'} : {})), {cast: []}), {type: 'storytelling', stacks: ['story']});
  assert.equal(errorAt(storyOnly, '/scenes/0/register'), 'Scene 1: a story scene is always "graphic" (got "mathematical").', 'no hint at a stack the channel lacks');
  const flat = check(hybrid({scenes: [scene(1), scene(2), storyScene(3, {dimension: '2d'}), storyScene(4)]}), HYBRID);
  assert.deepEqual(flat.fatal, []);
  assert.equal(warningAt(flat, '/scenes/2/dimension'), 'Scene 3: a story scene is always staged in "3d"; "2d" ignored.');
  assert.equal(flat.treatment?.scenes[2].dimension, '3d');
});

test('the project\'s visuals govern math rows only', () => {
  const wrong = check(hybrid({scenes: [scene(1, {dimension: '3d'}), scene(2), storyScene(3), storyScene(4)]}), HYBRID, '2d');
  assert.match(errorAt(wrong, '/scenes/0/dimension') ?? '', /visuals are 2D, so graphic scenes are "2d"/);
  assert.equal(wrong.issues.errors.length, 1, 'the story rows, 3D in a 2D project, are not errors');
  const missing = check(hybrid({scenes: [scene(1, {register: undefined}), scene(2), storyScene(3), storyScene(4)]}), HYBRID);
  assert.equal(errorAt(missing, '/scenes/0/register'), 'Scene 1: register must be "graphic" or "mathematical".');
});

test('a scene may change stack inside an act, by a plain cut: a match or camera handover across it becomes a cut', () => {
  // A chart cut into a story and back: story, math, story inside one act.
  const acts = [{id: 'a1', title: 'One', purpose: 'p', register: 'mixed', scenes: [1, 2, 3, 4]}];
  const v = check(hybrid({acts, scenes: [storyScene(1), scene(2, {transitionIn: 'match'}), storyScene(3, {transitionIn: 'camera'}), storyScene(4, {transitionIn: 'camera'})]}), HYBRID);
  assert.deepEqual(v.fatal, []);
  assert.deepEqual(v.treatment?.scenes.map((s) => [s.stack, s.transitionIn]), [['story', 'fade'], ['math', 'cut'], ['story', 'cut'], ['story', 'camera']]);
  assert.equal(warningAt(v, '/scenes/1/transitionIn'), 'scene 2 changes from the story stack to the math stack; only a cut joins two stacks, transitionIn "match" → "cut"');
  assert.equal(warningAt(v, '/scenes/2/transitionIn'), 'scene 3 changes from the math stack to the story stack; only a cut joins two stacks, transitionIn "camera" → "cut"');
  // At an act start the change falls on the fade.
  assert.deepEqual(check(hybrid(), HYBRID).issues.warnings.filter((w) => /joins two stacks/.test(w.message)), []);
});

test('cast members and places name a stack of the channel and take the id form of that stack', () => {
  const dashed = check(hybrid({cast: [{id: 'old-maker', kind: 'figure', description: 'd', meaning: 'm', stack: 'story'}]}), HYBRID);
  assert.match(errorAt(dashed, '/cast/0/id') ?? '', /^cast 1: id "old-maker" must be one word in camelCase/);
  const camel = check(hybrid({cast: [{id: 'oldMaker', kind: 'figure', description: 'd', meaning: 'm', stack: 'math'}]}), HYBRID);
  assert.deepEqual(camel.fatal, [], 'a math id is case-blind, as it always was');
  assert.equal(camel.treatment?.cast[0].id, 'oldmaker');
  const unknown = check(hybrid({cast: [{id: 'maker', kind: 'figure', description: 'd', meaning: 'm', stack: 'clay'}]}), HYBRID);
  assert.equal(errorAt(unknown, '/cast/0/stack'), 'cast 1: unknown stack "clay" (known: math, story).');
  const outside = check(treatment([scene(1), scene(2), scene(3), scene(4)], {cast: [{id: 'maker', kind: 'figure', description: 'd', meaning: 'm', stack: 'story'}]}), EXPLAINER);
  assert.equal(errorAt(outside, '/cast/0/stack'), 'cast 1: stack "story" is not one of this channel\'s stacks (math).');

  const place = (extra: Raw) => hybrid({world: {setting: 'A town', metaphor: 'A market', rules: [], places: [{...SET, ...extra}]}});
  assert.match(errorAt(check(place({id: 'old-workshop'}), HYBRID), '/world/places/0/id') ?? '', /id must be one word in camelCase/);
  assert.match(errorAt(check(place({anchors: [{name: 'front-door', at: [0, 0, 0]}]}), HYBRID), '/world/places/0/anchors/0/name') ?? '', /one-word camelCase/);
  assert.match(errorAt(check(place({generator: {name: 'City3D', params: {seed: 's', heights: [1, 2]}}}), HYBRID), '/world/places/0/generator') ?? '', /a story place is built by hand as a set/);
  const flat = check(place({dimension: '2d'}), HYBRID);
  assert.deepEqual(flat.fatal, []);
  assert.match(warningAt(flat, '/world/places/0/dimension') ?? '', /a story place is always "3d"; "2d" ignored/);
  assert.match(errorAt(check(place({stack: 'clay'}), HYBRID), '/world/places/0/stack') ?? '', /unknown stack "clay"/);
});

test('the script names stacks only where the channel has more than the default one', () => {
  const plain = renderTreatmentScriptMd(valid(treatment([scene(1), scene(2), scene(3), scene(4)]), EXPLAINER), {durationSec: 40});
  assert.match(plain, /\*\*Cast\*\* \(`shared\/cast\/<id>\.tsx`\):/);
  assert.match(plain, /- 1\. Scene 1 \[graphic, in: fade\]/);
  assert.doesNotMatch(plain, /math|story/);
  const both = renderTreatmentScriptMd(valid(hybrid(), HYBRID), {durationSec: 40});
  assert.match(both, /- `oldMaker` \(figure, story\)/);
  assert.match(both, /- 3\. Scene 3 \[story, graphic, in: fade\]/);
  assert.match(both, /- 1\. Scene 1 \[math, graphic, in: fade\]/);
});

// ---------------------------------------------------------------- the director's schema

test('the explainer-only schema is the schema it always was plus an optional stack on a scene', () => {
  const s = treatmentSchema(['math']);
  const row = s.properties.scenes.items;
  assert.deepEqual(row.required, ['title', 'narration', 'point', 'register', 'registerWhy', 'idea', 'transitionIn', 'dimension']);
  assert.deepEqual(row.properties.stack.enum, ['math']);
  const member = s.properties.cast.items;
  assert.deepEqual(member.required, ['id', 'kind', 'description', 'meaning']);
  assert.equal('stack' in member.properties, false);
  assert.equal(member.properties.id.pattern, '^[a-z][a-z0-9-]{0,31}$');
  const place = s.properties.world.properties.places.items;
  assert.equal('stack' in place.properties, false);
  assert.ok('generator' in place.properties);
});

test('a story-only schema offers only story and asks for no register or dimension', () => {
  const s = treatmentSchema(['story']);
  const row = s.properties.scenes.items;
  assert.deepEqual(row.properties.stack.enum, ['story']);
  assert.deepEqual(row.required, ['title', 'narration', 'point', 'idea', 'transitionIn']);
  const place = s.properties.world.properties.places.items as {properties: Record<string, unknown>; required: readonly string[]};
  assert.equal('generator' in place.properties, false, 'only the default stack has generated places');
  assert.equal(place.required.includes('stack'), false);
});

test('a hybrid schema makes every scene, cast member and place name its stack', () => {
  const s = treatmentSchema(['math', 'story']);
  assert.ok(s.properties.scenes.items.required.includes('stack'));
  assert.deepEqual(s.properties.scenes.items.properties.stack.enum, ['math', 'story']);
  assert.ok((s.properties.cast.items.required as readonly string[]).includes('stack'));
  const place = s.properties.world.properties.places.items as {properties: Record<string, unknown>; required: readonly string[]};
  assert.ok(place.required.includes('stack'));
  assert.ok('generator' in place.properties);
  assert.ok('stack' in DESIGN_SCHEMA.properties && 'lines' in DESIGN_SCHEMA.properties);
  assert.equal((DESIGN_SCHEMA.required as readonly string[]).includes('stack'), false);
});

// ---------------------------------------------------------------- designs

const checks = [1, 2, 3].map((n) => ({criterion: `criterion ${n}`, pass: true, note: ''}));
const design = (n: number, extra: Raw = {}): Raw => ({
  scene: n,
  register: 'graphic',
  dimension: '2d',
  point: 'a point',
  concept: 'a concept',
  shot: {scale: 'wide', composition: 'centred', focal: 'the door'},
  layers: [{id: 'door', depth: 'mid', element: 'a door', at: 'x 900'}],
  timeline: [{cue: 'happens right', element: 'door', action: 'opens', durF: 20, ease: 'standard'}],
  payoff: {cue: 'here today', what: 'the door is open'},
  handover: {firstFrame: 'a closed door', lastFrame: 'an open door'},
  text: [],
  selfCheck: checks,
  ...extra,
});
const storyDesign = (n: number, extra: Raw = {}): Raw => {
  const {register: _r, dimension: _d, ...rest} = design(n);
  return {
    ...rest,
    stack: 'story',
    places: ['oldWorkshop'],
    layers: [{id: 'maker', depth: 'mid', element: 'the maker at the bench', castRef: 'oldMaker', at: 'oldWorkshop.bench'}],
    timeline: [{cue: 'happens right', element: 'maker', action: 'looks up', durF: 20, ease: 'standard'}],
    camera3d: {keys: [{cue: 'scene number', pos: {x: 0, y: 1.4, z: 6}, target: {x: 0, y: 1.2, z: 0}, fov: 32}]},
    lines: [
      {who: 'narrator', text: `Scene number ${['one', 'two', 'three', 'four'][n - 1]}`},
      {who: 'oldMaker', text: 'happens right here today'},
    ],
    ...extra,
  };
};
const designOf = (raw: Raw, n: number, t: Treatment) => validateDesign(raw, {scene: n, treatment: t, beatWords: narrationTokens(narration(n)), frames: 300});

test('a design without a stack is made for the stack of its row, and the validated design says which', () => {
  const t = valid(hybrid(), HYBRID);
  const v = designOf(design(1), 1, t);
  assert.deepEqual(v.errors, []);
  assert.equal(v.design?.stack, 'math');
  assert.equal('lines' in (v.design ?? {}), false);
});

test('a design made for another stack than its row is refused until the scene is redesigned', () => {
  const t = valid(hybrid(), HYBRID);
  const v = designOf(design(3, {stack: 'math'}), 3, t);
  assert.equal(errorAt(v, '/stack'), 'design/s03.json is designed for stack "math" but the treatment says "story": redesign the scene.');
  assert.equal(v.design, null);
});

test('a story design: one set, lines that are the narration by speaker, the row\'s register and dimension taken as given', () => {
  const t = valid(hybrid(), HYBRID);
  const v = designOf(storyDesign(3), 3, t);
  assert.deepEqual(v.errors, []);
  assert.deepEqual([v.design?.stack, v.design?.register, v.design?.dimension], ['story', 'graphic', '3d']);
  assert.deepEqual(v.design?.lines, [
    {who: 'narrator', text: 'Scene number three'},
    {who: 'oldMaker', text: 'happens right here today'},
  ]);
  assert.deepEqual(v.design?.places, ['oldWorkshop']);
});

test('a story design is refused without lines, with lines that leave words out, with an unknown speaker, without its set', () => {
  const t = valid(hybrid(), HYBRID);
  assert.match(errorAt(designOf(storyDesign(3, {lines: undefined}), 3, t), '/lines') ?? '', /^A story design needs "lines"/);
  const gap = designOf(storyDesign(3, {lines: [{who: 'narrator', text: 'Scene number three'}]}), 3, t);
  assert.match(errorAt(gap, '/lines') ?? '', /^lines: the lines stop after 3 of the beat's 7 words/);
  const stranger = designOf(storyDesign(3, {lines: [{who: 'founder', text: 'Scene number three happens right here today'}]}), 3, t);
  assert.equal(errorAt(stranger, '/lines/0/who'), 'lines[0]: "founder" is not a story cast member of the treatment (oldMaker) and not "narrator".');
  const nowhere = designOf(storyDesign(3, {places: undefined}), 3, t);
  assert.match(errorAt(nowhere, '/places') ?? '', /^A story scene plays in exactly one place, its set: "places" must name one of the treatment's story places \(oldWorkshop\); it names 0\./);
});

test('a scene shows cast members and places of its own stack, and a story camera stays inside the story lens range', () => {
  const t = valid(hybrid(), HYBRID);
  const cross = designOf(storyDesign(3, {layers: [{id: 'maker', depth: 'mid', element: 'the founder', castRef: 'founder', at: 'bench'}]}), 3, t);
  assert.match(errorAt(cross, '/layers/0/castRef') ?? '', /castRef "founder" is built for the math stack and this is a story scene; a scene shows cast members of its own stack \(oldMaker\)/);
  const other = designOf(design(1, {places: ['oldWorkshop']}), 1, t);
  assert.match(errorAt(other, '/places/0') ?? '', /"oldWorkshop" is built for the story stack and this is a math scene/);
  const wide = designOf(storyDesign(3, {camera3d: {keys: [{cue: 'scene number', pos: {x: 0, y: 1.4, z: 6}, target: {x: 0, y: 1.2, z: 0}, fov: 64}]}}), 3, t);
  assert.equal(errorAt(wide, '/camera3d/keys/0/fov'), 'camera3d.keys[0]: fov 64 is outside 18–50 degrees.');
  const text = designOf(storyDesign(3, {text: [{content: 'OPEN', role: 'sign', why: 'the shop'}]}), 3, t);
  assert.deepEqual(text.errors, []);
  assert.match(warningAt(text, '/text') ?? '', /1 on-screen text in a story scene/);
});

// ---------------------------------------------------------------- review: what the cards send

test('changing a scene\'s stack in review takes what the new stack leaves no choice about and cuts to neighbours left on another stack', () => {
  const t = valid(hybrid({scenes: [scene(1), scene(2, {transitionIn: 'camera'}), storyScene(3), storyScene(4, {transitionIn: 'match'})]}), HYBRID);
  // Scene 2 goes to the story stack: its camera handover from scene 1 (math) cannot stay.
  const toStory = stackEdits(t, 2, 'story', '2d');
  assert.deepEqual(toStory, [
    {path: '/scenes/1/stack', value: 'story'},
    {path: '/scenes/1/dimension', value: '3d'},
    {path: '/scenes/1/transitionIn', value: 'cut'},
  ]);
  const edited = check(applyEditsLocally(hybridStored(t), toStory), HYBRID);
  assert.deepEqual(edited.fatal, [], 'the edited treatment is valid');
  assert.deepEqual(edited.issues.warnings.filter((w) => /joins two stacks/.test(w.message)), [], 'nothing left for the validator to repair');

  // Scene 3 goes back to the explainer: a graphic scene takes the project's dimension unless the
  // visuals are mixed, and scene 4 (still story) can no longer match-cut from it.
  assert.deepEqual(stackEdits(t, 3, 'math', '2d'), [
    {path: '/scenes/2/stack', value: 'math'},
    {path: '/scenes/2/dimension', value: '2d'},
    {path: '/scenes/3/transitionIn', value: 'cut'},
  ]);
  assert.deepEqual(stackEdits(t, 3, 'math', 'mixed'), [
    {path: '/scenes/2/stack', value: 'math'},
    {path: '/scenes/3/transitionIn', value: 'cut'},
  ]);
  assert.deepEqual(stackEdits(t, 9, 'story', '2d'), [], 'no such scene');
  // A mathematical scene cannot stay mathematical on the story stack.
  const maths = valid(treatment([scene(1, {register: 'mathematical'}), scene(2), scene(3), scene(4)]), HYBRID);
  assert.deepEqual(stackEdits(maths, 1, 'story', '2d').filter((e) => e.path.startsWith('/scenes/0/')), [
    {path: '/scenes/0/stack', value: 'story'},
    {path: '/scenes/0/register', value: 'graphic'},
    {path: '/scenes/0/dimension', value: '3d'},
  ]);
});

/** A validated treatment as it is stored (treatment.json), for local edits. */
function hybridStored(t: Treatment): Raw {
  return JSON.parse(JSON.stringify(t)) as Raw;
}

test('the review helpers read the stack with the default for rows that name none', () => {
  assert.equal(stackOf(undefined), 'math');
  assert.equal(stackOf({stack: 'story'}), 'story');
  assert.equal(sceneKindLabel({register: 'mathematical'}), 'Mathematical');
  assert.equal(sceneKindLabel({register: 'graphic', stack: 'story'}), 'Story stack');
  assert.deepEqual(stacksOfProject(null, null), ['math']);
  assert.deepEqual(stacksOfProject(null, {stacks: ['math', 'story']}), ['math', 'story']);
  assert.deepEqual(stacksOfProject({stacks: ['story']}, {stacks: ['math', 'story']}), ['story']);
  const shown = coerceDesign({lines: [{who: 'oldMaker', text: 'hello there'}, 'broken']}, 3, 'graphic', '3d', 'story');
  assert.equal(shown.stack, 'story');
  assert.deepEqual(shown.lines, [{who: 'oldMaker', text: 'hello there'}, {who: '', text: ''}]);
  assert.equal(coerceDesign({}, 1, 'graphic').stack, 'math');
});
