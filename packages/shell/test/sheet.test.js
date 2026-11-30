// The specification sheet's definitions: every question is tied to tokens that exist, the ones
// marked as shaping the picture follow from what the renderer reads, the kind of channel decides
// which sections apply, and the written specification states only what was answered. Also the
// style flow's side of the channel: choice answers are checked, the channel is reported, the
// compile waits for the kind, and the stills are drawn with one of the candidate's stacks.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, beforeEach, test} from 'node:test';
import * as format from 'channel-stack/style/index.mjs';
import {MINIMUM, loadStyle, schema} from 'channel-stack/style/index.mjs';
import {
  CHANNEL_TYPES,
  STACKS,
  STACKS_BY_TYPE,
  STACK_IDS,
  TYPE_OPTIONS,
  channelControls,
  channelFromAnswers,
  channelLine,
  leadStack,
  offerStart,
  sameChannel,
  stacksOf,
} from '../ui/sheet/channel.js';
import {ALL_FIELDS, SECTIONS, checkAnswer} from '../ui/sheet/fields.js';
import {SCENE_3D_FIELDS, SCENE_FIELDS, SCENE_FIELD_TOKENS} from '../ui/sheet/scene-fields.js';
import {buildSpec, fieldsOf as specFieldsOf, progress, sheetLayout, sheetOf, shown} from '../ui/sheet/spec.js';
import {FIELD_TOKENS, essentialFields} from '../ui/sheet/tokens.js';

const neutral = loadStyle(fs.readFileSync(new URL('../../stack/style/neutral.style.json', import.meta.url), 'utf8')).style;
const at = (dotted) => dotted.split('.').reduce((v, k) => v?.[k], neutral);
const field = (id) => ALL_FIELDS.find((f) => f.id === id);
const sectionIds = (answers) => SECTIONS.filter((s) => shown(s, answers)).map((s) => s.id);
const fieldsOf = (ids) => SECTIONS.filter((s) => ids.includes(s.id)).flatMap((s) => s.fields);

// ---------------------------------------------------------------- questions and tokens

test('every question names tokens of the style format, and no token map entry is orphaned', () => {
  const ids = ALL_FIELDS.map((f) => f.id);
  assert.equal(new Set(ids).size, ids.length, 'question ids are unique');
  // A JSON field names its tokens in its own answer, so it has no fixed entry.
  const fixed = ALL_FIELDS.filter((f) => !f.json).map((f) => f.id);
  assert.deepEqual(fixed.filter((id) => !FIELD_TOKENS[id]?.length), []);
  assert.deepEqual(ALL_FIELDS.filter((f) => f.json).map((f) => f.id), ['exact_tokens']);
  assert.deepEqual(Object.keys(FIELD_TOKENS).filter((id) => !ids.includes(id)), []);
  assert.deepEqual(Object.entries(FIELD_TOKENS).flatMap(([id, paths]) => paths.filter((p) => at(p) === undefined).map((p) => `${id}: ${p}`)), []);
  for (const f of ALL_FIELDS.filter((x) => x.type === 'choice')) assert.ok(f.options?.length >= 2, `${f.id} offers options`);
});

test('the sheet opens with Channel, then Story world; Scene look and 3D scenes follow 3D visualisations', () => {
  const ids = SECTIONS.map((s) => s.id);
  assert.deepEqual(ids.slice(0, 3), ['channel', 'story', 'identity']);
  assert.deepEqual(ids.slice(ids.indexOf('threed'), ids.indexOf('threed') + 3), ['threed', 'scene', 'scene3d']);
  const title = (id) => SECTIONS.find((s) => s.id === id).title;
  assert.deepEqual(['story', 'threed', 'scene', 'scene3d'].map(title), ['Story world', '3D visualisations', 'Scene look', '3D scenes']);
  assert.deepEqual(SECTIONS[0].fields.map((f) => [f.id, f.type]), [['channel_type', 'choice'], ['channel_guidance', 'long']]);
  assert.deepEqual(SECTIONS[1].fields.map((f) => f.id), ['story_cast', 'story_places', 'story_props', 'story_world']);
  assert.equal(SECTIONS.find((s) => s.id === 'scene').fields, SCENE_FIELDS);
  assert.equal(SCENE_FIELDS[0].id, 'scene_medium', 'the medium is asked before the rest of the look');
  assert.deepEqual(SCENE_3D_FIELDS.map((f) => f.id), ['scene_depth', 'scene_camera']);
  assert.equal(SECTIONS.find((s) => s.id === 'scene3d').fields, SCENE_3D_FIELDS);
});

test('the scene questions cover every group of the story look', () => {
  const covered = new Set(Object.values(SCENE_FIELD_TOKENS).flat().filter((p) => p.startsWith('story.')).map((p) => p.split('.')[1]));
  assert.deepEqual(Object.keys(neutral.story).filter((k) => !covered.has(k)), []);
  assert.deepEqual([...SCENE_FIELDS, ...SCENE_3D_FIELDS].map((f) => f.id).sort(), Object.keys(SCENE_FIELD_TOKENS).sort());
  assert.ok([...SCENE_FIELDS, ...SCENE_3D_FIELDS].every((f) => f.type === 'text' || f.type === 'long'));
  assert.ok(SCENE_FIELD_TOKENS.scene_camera.some((p) => p.startsWith('camera.')) && SCENE_FIELD_TOKENS.scene_camera.includes('threeD.camera'), 'the camera answer bears on the camera tokens');
});

test('the questions marked as shaping the picture are those whose tokens the renderer reads', () => {
  const essential = essentialFields(MINIMUM);
  assert.ok(essential.has('background_color') && essential.has('font_display') && essential.has('stroke_weights') && essential.has('durations'));
  assert.ok(essential.has('channel_type'), 'the kind decides what scenes are drawn with');
  assert.ok(essential.has('scene_swatches') && essential.has('scene_edges'), 'the story look is read by the story stack');
  assert.ok(!ALL_FIELDS.some((f) => f.id === 'channel_stacks'), 'no question asks which stacks are allowed');
  assert.ok(!essential.has('music') && !essential.has('logo') && !essential.has('channel_guidance'), 'prose read only by the agents is not marked');
  assert.ok(essential.size > 20 && essential.size < ALL_FIELDS.length);
  assert.equal(essentialFields([]).size, 0);
});

test("the sheet's lists are the style format's, and its options are the schema's", () => {
  assert.deepEqual([...CHANNEL_TYPES], [...format.CHANNEL_TYPES]);
  assert.deepEqual([...STACK_IDS], [...format.STACK_IDS]);
  assert.deepEqual(TYPE_OPTIONS.map((o) => o.value), [...CHANNEL_TYPES]);
  assert.deepEqual(STACKS.map((o) => o.value), [...STACK_IDS]);
  assert.deepEqual(STACKS.map((o) => o.label), ['Math', 'Story']);
  assert.deepEqual(TYPE_OPTIONS.map((o) => o.label), ['Explainer', 'Storytelling', 'Hybrid']);
  assert.deepEqual(JSON.parse(JSON.stringify(STACKS_BY_TYPE)), JSON.parse(JSON.stringify(format.STACKS_BY_TYPE)));
  for (const type of [...CHANNEL_TYPES, 'film', undefined]) {
    assert.deepEqual(stacksOf(type), format.stacksOf(type), String(type));
    assert.equal(leadStack(type), format.leadStack(type), String(type));
  }
  const channel = schema.properties.channel.properties;
  assert.deepEqual(field('channel_type').options.map((o) => o.value), channel.type.enum);
  // Every kind makes a channel the format accepts.
  for (const type of CHANNEL_TYPES) assert.deepEqual(format.channelProblems({type, guidance: '', bible: {cast: '', places: '', props: '', world: ''}}), [], type);
});

// ---------------------------------------------------------------- the channel from the answers

test('the channel follows the kind, its stacks lead first', () => {
  const rows = [
    ['explainer', ['math']],
    ['storytelling', ['story', 'math']],
    ['hybrid', ['math', 'story']],
  ];
  for (const [type, stacks] of rows) assert.deepEqual(channelFromAnswers({channel_type: type}), {type, stacks, typeAnswered: true}, type);
  assert.deepEqual(channelFromAnswers({}), {type: 'explainer', stacks: ['math'], typeAnswered: false});
  assert.deepEqual(channelFromAnswers({channel_type: 'film'}), {type: 'explainer', stacks: ['math'], typeAnswered: false});
  assert.equal(channelLine({type: 'storytelling', stacks: ['story', 'math']}), 'Storytelling · Story (lead), Math');
  assert.equal(channelLine({type: 'explainer', stacks: ['math']}), 'Explainer · Math');
  assert.ok(sameChannel({type: 'hybrid', stacks: ['math', 'story']}, {type: 'hybrid', stacks: ['math', 'story'], typeAnswered: true}));
  assert.ok(!sameChannel({type: 'hybrid', stacks: ['math', 'story']}, {type: 'storytelling', stacks: ['story', 'math']}));
  assert.ok(!sameChannel(null, {type: 'explainer', stacks: ['math']}));
});

test('the channel question ticks the kind chosen and shows its stacks as text', () => {
  const none = channelControls({});
  assert.deepEqual(none.channel_type.map((o) => o.checked), [false, false, false], 'no kind is chosen for the user');
  assert.equal(none.stacks, '', 'no stacks are shown before a kind is chosen');
  const story = channelControls({channel_type: 'storytelling'});
  assert.deepEqual(story.channel_type.map((o) => o.checked), [false, true, false]);
  assert.equal(story.stacks, 'Stacks: Story (lead), Math');
  assert.equal(channelControls({channel_type: 'explainer'}).stacks, 'Stacks: Math');
});

test('choice answers must be one of their options', () => {
  assert.deepEqual(checkAnswer(field('channel_type'), 'storytelling'), {ok: true, value: 'storytelling'});
  assert.deepEqual(checkAnswer(field('channel_type'), 'film'), {ok: false, message: '"film" is not one of: explainer, storytelling, hybrid.'});
  assert.deepEqual(checkAnswer(field('story_cast'), 'Anyone, really'), {ok: true, value: 'Anyone, really'});
});

// ---------------------------------------------------------------- sections that apply

test('until the kind is chosen only the Channel section shows; then the sections that apply to it', () => {
  const gated = sheetLayout({look_essence: 'x'});
  assert.equal(gated.gate, true);
  assert.deepEqual(gated.sections.filter((s) => s.shown).map((s) => s.id), ['channel']);
  const explainer = sheetLayout({channel_type: 'explainer'});
  assert.equal(explainer.gate, false);
  const shownIds = (layout) => layout.sections.filter((s) => s.shown).map((s) => s.id);
  const storyOnly = ['story', 'scene', 'scene3d'];
  assert.ok(shownIds(explainer).includes('threed') && !storyOnly.some((id) => shownIds(explainer).includes(id)));
  const story = shownIds(sheetLayout({channel_type: 'storytelling'}));
  assert.ok(storyOnly.every((id) => story.includes(id)) && !story.includes('threed'));
  const hybrid = shownIds(sheetLayout({channel_type: 'hybrid'}));
  assert.ok([...storyOnly, 'threed'].every((id) => hybrid.includes(id)));
  // The gate is the page's rule only: the counts and the compiler's sheet do not depend on it.
  assert.deepEqual(sectionIds({}), sectionIds({channel_type: 'explainer'}));
});

test('each kind of channel gets its own questionnaire; a hybrid gets both', () => {
  const asked = (type) => new Set(SECTIONS.filter((s) => shown(s, {channel_type: type})).flatMap((s) => specFieldsOf(s, {channel_type: type}).map((f) => f.id)));
  const explainer = asked('explainer');
  const series = asked('storytelling');
  const hybrid = asked('hybrid');
  for (const id of ['accents', 'categorical_palette', 'ink_primary', 'background_color', 'chart_axes', 'node_style', 'font_math', 'render_look', 'emphasis_devices', 'stagger', 'lower_thirds']) {
    assert.ok(explainer.has(id), `explainer asks ${id}`);
    assert.ok(!series.has(id), `a storytelling channel does not ask ${id}`);
  }
  for (const id of ['story_cast', 'color_feel', 'scene_medium', 'scene_swatches', 'scene_depth', 'scene_camera']) {
    assert.ok(series.has(id), `a storytelling channel asks ${id}`);
    assert.ok(!explainer.has(id), `an explainer does not ask ${id}`);
  }
  for (const id of ['look_essence', 'axis_energy', 'font_display', 'motion_personality', 'transition_scene', 'thumbnails', 'never']) assert.ok(explainer.has(id) && series.has(id), `both ask ${id}`);
  assert.deepEqual([...hybrid].sort(), [...new Set([...explainer, ...series])].sort(), 'a hybrid asks the union of the two');
  assert.ok(!ALL_FIELDS.some((f) => ['music', 'sfx_palette', 'sfx_density', 'voice_treatment', 'captions'].includes(f.id)), 'sound is set outside the sheet');
  assert.ok(!SECTIONS.some((s) => s.id === 'sound'));
  for (const item of [...SECTIONS, ...ALL_FIELDS]) for (const k of item.kinds ?? []) assert.ok(['explainer', 'story'].includes(k), `${item.id} names a known set`);
});

test('counts and the compiler see only the questions of the kind, with the channel always stated', () => {
  const explainer = {channel_type: 'explainer', story_cast: 'kept but hidden', color_feel: 'hidden too', channel_name: 'Tide Tables'};
  const explainerAsked = SECTIONS.filter((s) => shown(s, explainer)).flatMap((s) => specFieldsOf(s, explainer));
  assert.deepEqual(progress(explainer), {answered: 2, total: explainerAsked.length});
  const items = sheetOf(explainer).flatMap((s) => s.items);
  assert.equal(items.find((i) => i.id === 'story_cast'), undefined, 'a hidden section is not sent');
  assert.equal(items.find((i) => i.id === 'color_feel'), undefined, 'a question of the other set is not sent');
  assert.deepEqual(items.filter((i) => i.id.startsWith('channel_') && i.id !== 'channel_name' && i.id !== 'channel_guidance').map((i) => [i.id, i.answer]), [['channel_type', 'explainer'], ['channel_stacks', 'math']]);

  const series = {channel_type: 'storytelling', story_cast: 'A cartographer.', scene_texture: 'soft', accents: 'kept but hidden'};
  const seriesAsked = SECTIONS.filter((s) => shown(s, series)).flatMap((s) => specFieldsOf(s, series));
  assert.deepEqual(progress(series), {answered: 3, total: seriesAsked.length}, 'the kind, the cast and the texture; not the hidden accents');
  assert.ok(seriesAsked.length < explainerAsked.length);
  const seriesItems = sheetOf(series).flatMap((s) => s.items);
  assert.equal(seriesItems.find((i) => i.id === 'accents'), undefined);
  assert.deepEqual(['channel_type', 'channel_stacks', 'story_cast', 'scene_texture'].map((id) => seriesItems.find((i) => i.id === id).answer), ['storytelling', 'story, math', 'A cartographer.', 'soft']);
  assert.deepEqual(sheetOf(series)[0].items.map((i) => i.id), ['channel_type', 'channel_stacks', 'channel_guidance'], 'the stacks follow the kind, read-only');

  const layout = sheetLayout(series);
  assert.ok(!layout.sections.find((s) => s.id === 'color').fields.includes('accents'));
  assert.deepEqual(layout.sections.find((s) => s.id === 'color').fields, ['color_feel']);
});

test('the written specification states the channel first and what was answered, nothing else', () => {
  const answers = {channel_name: 'Tide Tables', axis_energy: '3', font_math: 'mathjax-stix2', channel_type: 'explainer', story_world: 'hidden'};
  const spec = buildSpec({answers, comments: 'Keep it dry.'});
  assert.match(spec, /^# Design specification: Tide Tables/);
  assert.match(spec, /It is independent of what a single video is about\./);
  assert.match(spec, /## Channel\n\n\*\*What kind of channel is this\?\*\*\n\n> Explainer\n\n/);
  assert.doesNotMatch(spec, /Stacks/, 'the written specification does not list the stacks');
  assert.ok(spec.indexOf('## Channel') < spec.indexOf('## Identity'));
  assert.match(spec, /Energy \(0 = Calm, 10 = Kinetic\)/);
  assert.match(spec, /STIX Two/);
  assert.match(spec, /Keep it dry\./);
  assert.doesNotMatch(spec, /Sound|unanswered|## Story world|hidden|## Scene look/);

  const story = buildSpec({answers: {channel_type: 'storytelling', channel_guidance: 'Charts on the math stack.', story_cast: 'A cartographer.\nA clerk.', scene_medium: 'Cut paper.'}});
  assert.match(story, /> Storytelling\n/);
  assert.match(story, /## Story world\n\n\*\*Cast bible\*\*\n\n> A cartographer\.  \n> A clerk\./);
  assert.match(story, /## Scene look\n\n\*\*What the world is made of\*\*\n\n> Cut paper\./);
  assert.match(story, /Charts on the math stack\./);
});

// ---------------------------------------------------------------- the onboarding offer

test('the offer asks the kind of channel with the same options as the sheet, and starts only once one is chosen', () => {
  const html = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
  const offer = html.slice(html.indexOf('id="style-offer"'), html.indexOf('id="profiles-dialog"'));
  assert.match(offer, /What kind of channel is this\?/);
  assert.match(offer, /role="radiogroup" aria-label="Kind of channel"/);
  for (const o of TYPE_OPTIONS) {
    assert.match(offer, new RegExp(`<input type="radio" name="style-offer-type" id="style-offer-type-${o.value}" value="${o.value}" />`));
    assert.ok(offer.includes(`<span class="sheet-choice-label">${o.label}</span><span class="sheet-choice-help">${o.help}</span>`), o.value);
  }
  assert.doesNotMatch(offer, /checked/, 'no kind is chosen in advance');
  assert.match(offer, /id="style-offer-start" disabled title="Choose a kind of channel first"/);
  assert.match(offer, /id="style-offer-status" role="status"/);
  assert.deepEqual(offerStart(null), {disabled: true, title: 'Choose a kind of channel first'});
  assert.deepEqual(offerStart('film'), {disabled: true, title: 'Choose a kind of channel first'});
  assert.deepEqual(offerStart('hybrid'), {disabled: false, title: ''});
});

// ---------------------------------------------------------------- the style flow

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-sheet-test-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));
// The application data folder is read from the environment each time it is needed.
process.env.ENSEMBLE_APP_DATA = path.join(tmp, 'data');
const {profilesDir} = await import('@ensemble/settings');
const {ensureProfile, profilePaths} = await import('../src/profiles.js');
const {createStyleFlow} = await import('../src/styleFlow.js');
const seed = path.join(tmp, 'seed-keywords');
fs.mkdirSync(seed, {recursive: true});
const neutralText = fs.readFileSync(new URL('../../stack/style/neutral.style.json', import.meta.url), 'utf8');
const styleWith = (channel) => `${JSON.stringify({...JSON.parse(neutralText), channel: {...JSON.parse(neutralText).channel, ...channel}}, null, 2)}\n`;

/** `fake` answers Studio's routes before the built-in ones do; it returns undefined to pass. */
const flowFor = (fake = () => undefined) => {
  const state = {logs: [], studio: [], restarts: []};
  const flow = createStyleFlow({
    log: (level, context, message, extra) => state.logs.push({level, context, message, extra}),
    activeProfile: () => 'default',
    setActiveProfile: () => {},
    ensureProfile: (id) => ensureProfile(id, {seedKeywordsFrom: seed, log: () => {}}),
    studio: async (route, init = {}) => {
      state.studio.push({route, body: init.body ? JSON.parse(init.body) : null, timeoutMs: init.timeoutMs});
      const faked = fake(route, init);
      if (faked !== undefined) return faked;
      if (route === '/api/style/preview') return {dir: tmp, frames: [], cached: false};
      throw new Error(`no fake for ${route}`);
    },
    studioReady: () => true,
    restartStudio: async (reason) => state.restarts.push(reason),
    studioProjectsDir: () => null,
    changed: () => {},
  });
  return {flow, state};
};
const writeDraft = (text) => {
  const p = profilePaths('default');
  fs.mkdirSync(path.join(p.dir, 'draft'), {recursive: true});
  fs.writeFileSync(path.join(p.dir, 'draft', 'style.json'), text);
  fs.writeFileSync(path.join(p.dir, 'draft', 'compile.json'), JSON.stringify({ok: true, answersHash: 'x', attempts: 1, changed: 0, fromSheet: 0, problems: []}));
};

beforeEach(() => {
  fs.rmSync(profilesDir(), {recursive: true, force: true});
  ensureProfile('default', {seedKeywordsFrom: seed, log: () => {}});
});

test('setAnswer refuses a choice outside its options and any question the sheet does not ask', () => {
  const {flow, state} = flowFor();
  assert.throws(() => flow.setAnswer('channel_type', 'film'), {message: '"film" is not one of: explainer, storytelling, hybrid.'});
  assert.deepEqual(state.logs.filter((l) => l.message === 'choice answer refused').map((l) => l.extra), [{question: 'channel_type'}]);
  assert.equal(flow.answers().answers.channel_type, undefined, 'nothing was saved');
  flow.setAnswer('channel_type', 'storytelling');
  assert.throws(() => flow.setAnswer('channel_stacks', 'story'), {message: 'unknown question'});
  assert.deepEqual(flow.status().channel, {type: 'storytelling', stacks: ['story', 'math'], typeAnswered: true});
});

test('the compile waits for the kind of channel', async () => {
  const {flow, state} = flowFor();
  flow.setAnswer('look_essence', 'A quiet museum');
  assert.deepEqual(await flow.compile(), {ok: false, reason: 'Choose the kind of channel first.'});
  assert.equal(state.studio.length, 0, 'the compiler was not asked');
  assert.equal(flow.status().channel.typeAnswered, false);
});

test('status reports the adopted channel, the candidate channel, and the sheet channel separately', () => {
  const {flow} = flowFor();
  assert.equal(flow.status().adopted, null, 'a profile without a style has adopted none');
  fs.writeFileSync(profilePaths('default').style, styleWith({type: 'hybrid'}));
  writeDraft(styleWith({type: 'storytelling'}));
  const s = flow.status();
  assert.deepEqual(s.adopted, {type: 'hybrid', stacks: ['math', 'story']});
  assert.deepEqual(s.draft.channel, {type: 'storytelling', stacks: ['story', 'math']});
  assert.equal(s.channel.typeAnswered, false);
});

test('the stills are drawn with the stack asked for, else the lead one, and only with the candidate\'s stacks', async () => {
  const {flow, state} = flowFor();
  writeDraft(styleWith({type: 'hybrid'}));
  const first = await flow.previews();
  assert.deepEqual([first.ok, first.stack, first.stacks], [true, 'math', ['math', 'story']]);
  assert.deepEqual(state.studio.map((c) => c.body.stack), ['math', 'math'], 'the candidate and the style in use, with one stack');
  const story = await flow.previews({stack: 'story'});
  assert.equal(story.stack, 'story');
  assert.deepEqual(state.studio.slice(2).map((c) => c.body.stack), ['story', 'story']);
  // The story stack's first frames are slow: its stills are waited for longer than Studio lets them run (20 min).
  assert.deepEqual(state.studio.map((c) => c.timeoutMs), [6 * 60_000, 6 * 60_000, 22 * 60_000, 22 * 60_000]);

  writeDraft(styleWith({type: 'storytelling'}));
  assert.equal((await flow.previews()).stack, 'story', 'a storytelling candidate leads with the story stack');
  assert.equal(state.studio.length, 6);

  writeDraft(styleWith({type: 'explainer'}));
  assert.deepEqual(await flow.previews({stack: 'story'}), {ok: false, reason: 'That stack is not one of the candidate style\'s stacks.'});
  assert.equal(state.studio.length, 6, 'nothing was rendered for a stack the candidate does not allow');
});

test('a channel changed in the style editor is adopted, and the page can tell it differs from the sheet', async () => {
  const {flow, state} = flowFor();
  flow.setAnswer('channel_type', 'explainer');
  const file = flow.readFile('style');
  assert.deepEqual(await flow.saveFile('style', file.starter, {profile: file.profile, hash: file.hash}), {ok: true});
  const first = state.logs.filter((l) => l.message === 'adopted');
  assert.deepEqual(first.map((l) => l.extra), [{profile: 'default', type: 'explainer', stacks: ['math'], cause: 'editor'}]);

  const again = flow.readFile('style');
  const edited = styleWith({type: 'storytelling'});
  assert.deepEqual(await flow.saveFile('style', edited, {profile: again.profile, hash: again.hash}), {ok: true});
  assert.deepEqual(state.logs.filter((l) => l.message === 'adopted').at(-1).extra, {profile: 'default', type: 'storytelling', stacks: ['story', 'math'], cause: 'editor'});
  const s = flow.status();
  assert.equal(sameChannel(s.adopted, s.channel), false, 'the Style page shows that the sheet says otherwise');

  // Saving with the same channel adopts nothing new.
  const third = flow.readFile('style');
  await flow.saveFile('style', edited.replace('"essence": "A clear, calm explanatory video"', '"essence": "Another"'), {profile: third.profile, hash: third.hash});
  assert.equal(state.logs.filter((l) => l.message === 'adopted').length, 2);

  // A style without a usable channel is refused before anything is written.
  const fourth = flow.readFile('style');
  const refused = await flow.saveFile('style', styleWith({type: 'film'}), {profile: fourth.profile, hash: fourth.hash});
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /channel\.type/);
});

test('using the candidate adopts its channel', async () => {
  const {flow, state} = flowFor();
  flow.setAnswer('channel_type', 'hybrid');
  writeDraft(styleWith({type: 'hybrid'}));
  assert.deepEqual(await flow.confirm(), {ok: true});
  assert.deepEqual(state.logs.filter((l) => l.message === 'adopted').map((l) => l.extra), [{profile: 'default', type: 'hybrid', stacks: ['math', 'story'], cause: 'compiled'}]);
  assert.deepEqual(flow.status().adopted, {type: 'hybrid', stacks: ['math', 'story']});
  assert.match(fs.readFileSync(profilePaths('default').spec, 'utf8'), /## Channel\n\n\*\*What kind of channel is this\?\*\*\n\n> Hybrid/);
});

test('the exact token values must be a JSON object', () => {
  const field = ALL_FIELDS.find((f) => f.id === 'exact_tokens');
  assert.equal(checkAnswer(field, '{"story.grain.amount": 0.55}').ok, true);
  assert.match(checkAnswer(field, '{story: 1}').message, /not valid JSON/);
  assert.match(checkAnswer(field, '[1, 2]').message, /JSON object/);
  assert.match(checkAnswer(field, 'null').message, /JSON object/);
});

/** A Studio whose long request on `route` answers only when its stop route is called: with the
 * rejection Studio gives a stopped run, or with `late` when the stop came too late to matter. */
const stoppable = (route, late) => {
  let settle = null;
  const fake = (asked) => {
    if (asked === route) return new Promise((resolve, reject) => (settle = late ? () => resolve(late) : () => reject(new Error('stopped by Studio'))));
    if (asked === `${route}/stop`) {
      settle?.();
      return Promise.resolve({stopped: true});
    }
    return undefined;
  };
  return {fake, asked: () => settle !== null};
};
const until = async (cond) => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond(), 'the awaited state was reached');
};

test('a compile in flight can be cancelled: nothing is written and the candidate from before stays', async () => {
  const studio = stoppable('/api/style/compile');
  const {flow, state} = flowFor(studio.fake);
  flow.setAnswer('channel_type', 'explainer');
  flow.setAnswer('look_essence', 'A quiet museum');
  const before = styleWith({type: 'explainer'});
  writeDraft(before);
  assert.deepEqual(await flow.stop(), {stopped: false}, 'nothing is running yet');
  const compiling = flow.compile();
  await until(studio.asked);
  assert.equal(flow.status().busy.what, 'compile');
  assert.equal(flow.status().busy.cancelling, false);
  assert.deepEqual(await flow.stop(), {stopped: true});
  assert.deepEqual(await compiling, {ok: false, cancelled: true, reason: 'Building the style was cancelled. Nothing was changed.'});
  assert.equal(flow.status().busy, null);
  assert.equal(fs.readFileSync(path.join(profilePaths('default').dir, 'draft', 'style.json'), 'utf8'), before, 'the earlier candidate is untouched');
  assert.deepEqual(state.studio.map((c) => c.route), ['/api/style/compile', '/api/style/compile/stop']);
  assert.equal(state.logs.filter((l) => l.level === 'error').length, 0, 'a cancel is not logged as a failure');
  assert.equal(state.logs.filter((l) => l.message === 'the style compile was cancelled').length, 1);
});

test('a compile that answers after it was cancelled is dropped', async () => {
  const studio = stoppable('/api/style/compile', {ok: true, style: JSON.parse(neutralText), summary: 'late', changed: [], problems: [], attempts: 1, costUsd: 0, model: 'm', effort: 'e', ms: 1});
  const {flow} = flowFor(studio.fake);
  flow.setAnswer('channel_type', 'explainer');
  const compiling = flow.compile();
  await until(studio.asked);
  await flow.stop();
  assert.equal((await compiling).cancelled, true);
  assert.equal(fs.existsSync(path.join(profilePaths('default').dir, 'draft')), false, 'no candidate was written from the late answer');
});

test('sample stills in flight can be cancelled, and the second render is never asked for', async () => {
  const studio = stoppable('/api/style/preview');
  const {flow, state} = flowFor(studio.fake);
  writeDraft(styleWith({type: 'explainer'}));
  const rendering = flow.previews();
  await until(studio.asked);
  assert.equal(flow.status().busy.what, 'preview');
  assert.deepEqual(await flow.stop(), {stopped: true});
  assert.equal(flow.status().busy?.cancelling ?? true, true);
  assert.deepEqual(await rendering, {ok: false, cancelled: true, reason: 'The sample stills were cancelled.'});
  assert.equal(flow.status().busy, null);
  assert.deepEqual(state.studio.map((c) => c.route), ['/api/style/preview', '/api/style/preview/stop']);
  assert.equal(state.logs.filter((l) => l.level === 'error').length, 0);
});
