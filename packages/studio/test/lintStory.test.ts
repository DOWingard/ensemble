// The story rules against a scene and an asset that trip every rule and a scene and an asset that
// must stay clean, the single cases of the host rule, and the layout of shared/story/ that the
// rules and every reader of that folder share.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {
  LINT_STORY_RULES,
  STORY_ASSET_DIRS,
  STORY_ASSET_ID_RE,
  STORY_DEFINE,
  STORY_LIB_DIR,
  lintStory,
  storyAssetFacts,
  storyAssetFile,
  storyAssetOf,
  storyImportAllowed,
  type LintStoryRule,
} from '../server/lintStory';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/lintStory');

const parse = (file: string, src: string) => ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
const fixture = (name: string) => parse(path.join(FIXTURES, name), fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
const lintScene = (src: string) => lintStory(parse('scenes/s01.tsx', src), {kind: 'scene', file: 'scenes/s01.tsx'});
const lintShared = (file: string, src: string) => lintStory(parse(file, src), {kind: 'shared', file});
const found = (fs: {rule: string; line: number}[]) => fs.map((f) => [f.rule, f.line]);

const HINTS: Record<LintStoryRule, RegExp> = {
  'story/host': /a story scene returns one <StoryScene set=\{…\} direct=\{…\} scene=\{useScene\(\)\} \/>$/,
  'story/no-hooks': /the host owns the frame; time comes from the stage$/,
  'story/frameless': /story scenes are never framed; remove frameless$/,
  'story/no-nondeterminism': /use rand\(seed, …\) or rng\(seed\) from @story\/art$/,
  'story/no-dom': /draw with the Pen; the stage owns every canvas$/,
  'story/no-raw-color': /take colours from P \(swatches\), C or F and derive with shade, mix or alpha$/,
  'story/asset-shape': /one asset per file; id, constant and file name are the same word$/,
};

test('a scene written to the contract and an asset written to the contract stay clean', () => {
  assert.deepEqual(lintStory(fixture('scene.clean.tsx'), {kind: 'scene', file: 'scenes/s04.tsx'}), []);
  assert.deepEqual(lintStory(fixture('asset.clean.ts'), {kind: 'shared', file: 'shared/story/cast/maker.ts'}), []);
});

test('scene.trips.tsx trips every scene rule, each where it is written', () => {
  const fs = lintStory(fixture('scene.trips.tsx'), {kind: 'scene', file: 'scenes/s02.tsx'});
  assert.deepEqual(found(fs), [
    ['story/frameless', 1],
    ['story/no-raw-color', 9],
    ['story/no-raw-color', 10],
    ['story/no-nondeterminism', 14],
    ['story/no-nondeterminism', 15],
    ['story/no-dom', 16],
    ['story/no-nondeterminism', 17],
    ['story/no-nondeterminism', 18],
    ['story/no-dom', 19],
    ['story/host', 23],
    ['story/no-hooks', 23],
    ['story/no-hooks', 24],
    ['story/no-hooks', 28],
  ]);
  for (const f of fs) assert.match(f.message, HINTS[f.rule as LintStoryRule], `${f.rule} says what to do instead`);
  assert.deepEqual([...new Set(fs.map((f) => f.rule))].sort(), LINT_STORY_RULES.filter((r) => r !== 'story/asset-shape').sort(), 'every scene rule trips');
});

test('asset.trips.ts trips the asset rules: shape, chance, the page and raw colour', () => {
  const fs = lintStory(fixture('asset.trips.ts'), {kind: 'shared', file: 'shared/story/art/lamp.ts'});
  assert.deepEqual(found(fs), [
    ['story/no-raw-color', 4],
    ['story/no-nondeterminism', 5],
    ['story/no-nondeterminism', 5],
    ['story/asset-shape', 7],
    ['story/asset-shape', 7],
    ['story/asset-shape', 8],
    ['story/asset-shape', 9],
    ['story/no-dom', 14],
    ['story/no-raw-color', 15],
    ['story/no-dom', 17],
    ['story/no-dom', 17],
    ['story/asset-shape', 21],
    ['story/asset-shape', 23],
    ['story/asset-shape', 25],
    ['story/asset-shape', 29],
  ]);
  for (const f of fs) assert.match(f.message, HINTS[f.rule as LintStoryRule]);
  const shape = fs.filter((f) => f.rule === 'story/asset-shape').map((f) => f.message);
  assert.match(shape[0], /the constant is "Lamp" but the file is lamp\.ts; write export const lamp = defineArt\(\{id: 'lamp'/);
  assert.match(shape[1], /made with defineArt, not defineRig/);
  assert.match(shape[2], /id is "lantern" but the file is lamp\.ts/);
  assert.match(shape[3], /the asset needs desc/);
  assert.match(shape[4], /"shade" is a second asset/);
});

// ---------------------------------------------------------------- the host rule, case by case

const scene = (body: string, o: {header?: string; top?: string} = {}) => `${o.header ?? '// @scene beat=0 title="T" stack=story'}
import React from 'react';
import {useScene} from '@studio/scene';
import {StoryScene, StorySheet, type Direct} from '@story/scene';
import {room} from '../shared/story/sets/room';
import {figure} from '../shared/story/cast/figure';
const direct: Direct = (s) => {
  s.actor('figure', figure, 'centre');
};
${o.top ?? ''}
export default function T() {
${body}
}
`;

const hostMessages = (src: string) => lintScene(src).filter((f) => f.rule === 'story/host').map((f) => f.message);

test('story/host accepts the scene host, an empty direction written in place, and a sheet', () => {
  for (const body of [
    '  return <StoryScene set={room} direct={direct} scene={useScene()} />;',
    '  return (\n    <StoryScene scene={useScene()} set={room} direct={direct} />\n  );',
    '  return <StoryScene set={room} direct={() => {}} scene={useScene()} />;',
    '  return <StorySheet rigs={[figure]} mode="visemes" scene={useScene()} />;',
    '  return <StorySheet arts={[]} rigs={[figure]} scene={useScene()} />;',
  ]) {
    assert.deepEqual(lintScene(scene(body)), [], body);
  }
});

test('story/host refuses everything that would remount the stage, hide the host or hide the scene clock', () => {
  const cases: [body: string, message: RegExp][] = [
    ['  const s = useScene();\n  return <StoryScene set={room} direct={direct} scene={s} />;', /does more than return its host/],
    ['  if (direct) return null;\n  return <StoryScene set={room} direct={direct} scene={useScene()} />;', /does more than return its host/],
    ['  return null;', /returns something other than its host/],
    ['  return <div />;', /returns something other than its host/],
    ['  return <StoryScene set={room} direct={direct} scene={useScene()}></StoryScene>;', /returns something other than its host/],
    ['  return <><StoryScene set={room} direct={direct} scene={useScene()} /></>;', /returns something other than its host/],
    ['  return <StoryScene set={room} direct={(s) => direct(s)} scene={useScene()} />;', /direct must be a function declared at the top of the file/],
    ['  return <StoryScene set={room} direct={() => { void 0; }} scene={useScene()} />;', /direct must be a function declared at the top of the file/],
    ['  return <StoryScene set={room} scene={useScene()} />;', /direct must be a function declared at the top of the file/],
    ['  return <StoryScene set={{...room}} direct={direct} scene={useScene()} />;', /set must be a set imported from shared\/story\/sets/],
    ['  return <StoryScene direct={direct} scene={useScene()} />;', /set must be a set imported/],
    ['  return <StoryScene set={room} direct={direct} />;', /needs scene=\{useScene\(\)\}, written exactly so/],
    ['  return <StoryScene set={room} direct={direct} scene={useScene(1)} />;', /needs scene=\{useScene\(\)\}/],
    ['  return <StoryScene set={room} direct={direct} scene={clock} />;', /needs scene=\{useScene\(\)\}/],
    ['  return <StoryScene {...props} set={room} direct={direct} scene={useScene()} />;', /written out, not spread/],
    ['  return <StoryScene set={room} direct={direct} scene={useScene()} quality="final" />;', /has no attribute "quality"/],
    ['  return <StorySheet mode="poses" scene={useScene()} />;', /shows nothing without rigs or arts/],
    ['  return <StorySheet rigs={[figure]} set={room} scene={useScene()} />;', /<StorySheet> has no attribute "set"/],
  ];
  for (const [body, message] of cases) {
    const got = hostMessages(scene(body));
    assert.equal(got.length, 1, `${body} -> ${JSON.stringify(got)}`);
    assert.match(got[0], message, body);
  }
  // An element anywhere else in the file is a second thing on screen.
  const extra = hostMessages(scene('  return <StoryScene set={room} direct={direct} scene={useScene()} />;', {top: 'const Label = () => <span>hi</span>;'}));
  assert.equal(extra.length, 1);
  assert.match(extra[0], /the host is the only element of a story scene/);
  // A file without its component is the contract check's to report, not this rule's.
  assert.deepEqual(hostMessages('// @scene beat=0 title="T" stack=story\nexport const x = 1;\n'), []);
});

test('the scene hook is called once, as the host attribute, and no other hook at all', () => {
  const hooks = (src: string) => lintScene(src).filter((f) => f.rule === 'story/no-hooks').map((f) => f.message.split(';')[0]);
  assert.deepEqual(hooks(scene('  return <StoryScene set={room} direct={direct} scene={useScene()} />;')), []);
  assert.deepEqual(hooks(scene('  return <StoryScene set={room} direct={direct} scene={useScene()} />;', {top: 'const t = () => useScene().frames;'})), ['useScene() is called']);
  assert.deepEqual(hooks(scene('  const f = React.useMemo(() => 1, []);\n  return <StoryScene set={room} direct={direct} scene={useScene()} />;')), ['useMemo() is called']);
  assert.deepEqual(hooks(scene('  return <StoryScene set={room} direct={direct} scene={useScene()} />;', {top: 'const user = (n: number) => n; const used = user(2);'})), [], 'a name that only starts like a hook is no hook');
  // An asset has no component to call a hook from.
  assert.deepEqual(found(lintShared('shared/story/lib/time.ts', 'export const now = () => useCurrentFrame();\n')), [['story/no-hooks', 1]]);
});

test('story/frameless reads the header only', () => {
  const body = '  return <StoryScene set={room} direct={direct} scene={useScene()} />;';
  for (const header of ['// @scene beat=0 title="T" stack=story frameless=true', '// @scene beat=0 title="T" frameless = false stack=story']) {
    assert.deepEqual(found(lintScene(scene(body, {header}))), [['story/frameless', 1]], header);
  }
  assert.deepEqual(lintScene(scene(body, {header: '// @scene beat=0 title="frameless=true" stack=story'.replace('frameless=true', 'a frameless day')})), []);
  assert.deepEqual(lintScene(scene(body, {top: '// frameless=true would not help here'})), []);
});

test('names of properties and types are not uses; shadowing does not excuse a name', () => {
  const clean = `import {defineArt, S, P} from '@story/art';
type Opts = {window: number; Date: string};
const o: Opts = {window: 2, Date: 'monday'};
export const pane = defineArt({id: 'pane', desc: 'A window pane.', w: 40, h: 40, draw(g) {
  g.piece(S.rect(-20, -40, o.window * 10, 40), P.swatches[2]);
  void o.Date;
}});
`;
  assert.deepEqual(lintShared('shared/story/art/pane.ts', clean), []);
  const shadowed = `const window = 3;\nconst f = ({document}: {document: number}) => document + window;\nexport const g = (performance: number) => performance;\n`;
  assert.deepEqual(found(lintShared('shared/story/lib/geometry.ts', shadowed)), [
    ['story/no-dom', 1],
    ['story/no-dom', 2],
    ['story/no-dom', 2],
    ['story/no-dom', 2],
    ['story/no-nondeterminism', 3],
    ['story/no-nondeterminism', 3],
  ]);
  assert.deepEqual(found(lintShared('shared/story/lib/reach.ts', 'export const d = globalThis.document;\n')), [['story/no-dom', 1]]);
});

test('raw colours: hex and colour functions trip; descriptions, imports and other text do not', () => {
  const colours = (src: string) => lintShared('shared/story/lib/c.ts', src).filter((f) => f.rule === 'story/no-raw-color').length;
  for (const lit of ["'#fff'", "'#FFAA00'", "'#ffaa0080'", "' #abc '", "'rgb(1, 2, 3)'", "'RGBA(0,0,0,.5)'", "'hsl(10 20% 30%)'", "'hsla(1,2%,3%,1)'", '`#abcdef`', '`hsl(${h}, 50%, 50%)`']) {
    assert.equal(colours(`export const c = ${lit};\n`), 1, lit);
  }
  for (const lit of ["'#ab'", "'#abcdefabc'", "'#ghi'", "'story'", "'seed#1'", "'argb(1)'", "'the hsl(…) form'", '`${a}#fff`']) {
    assert.equal(colours(`export const c = ${lit};\n`), 0, lit);
  }
  assert.equal(colours("export const a = {desc: 'A wall, close to #aabbcc.', nested: {desc: `rgb(1,2,3) on a sign`}};\n"), 0, 'a description may name a colour');
  assert.equal(colours("export const a = {label: '#aabbcc'};\n"), 1);
  assert.equal(colours("import x from '#abc';\nexport {y} from '#abcd';\nexport const z = x;\n"), 0, 'a module specifier is not a colour');
});

// ---------------------------------------------------------------- asset files

const art = (id: string, extra = '') => `import {defineArt} from '@story/art';\nexport const ${id} = defineArt({id: '${id}', desc: 'A thing.', w: 10, h: 10, draw() {}});\n${extra}`;
const shape = (file: string, src: string) => lintShared(file, src).filter((f) => f.rule === 'story/asset-shape').map((f) => f.message);

test('story/asset-shape: each asset folder takes its own kind of asset, one per file, under the file name', () => {
  assert.deepEqual(shape('shared/story/art/lamp.ts', art('lamp')), []);
  assert.deepEqual(shape('shared/story/art/streetLamp2.ts', art('streetLamp2')), []);
  assert.deepEqual(shape('shared/story/art/lamp.ts', art('lamp', 'export type LampOpts = {lit: boolean};\nexport interface Lamp {on: boolean}\nconst helper = 1;\nvoid helper;\n')), [], 'types travel with the asset; private values are free');
  assert.deepEqual(shape('shared/story/cast/guide.ts', "import {defineRig} from '@story/art';\nexport const guide = defineRig<{wave: number}>({id: 'guide', desc: `A guide.`, w: 1, h: 1, params: {wave: 0}, draw() {}});\n"), []);
  assert.deepEqual(shape('shared/story/sets/yard.ts', "import {defineSet} from '@story/scene';\nexport const yard = defineSet({id: 'yard', desc: 'A yard.', build() {}, marks: {}, cams: {wide: {pos: [0, 1, 8], look: [0, 1, 0], fov: 35}}}) as const;\n"), []);

  assert.match(shape('shared/story/cast/lamp.ts', art('lamp'))[0], /shared\/story\/cast\/ is made with defineRig, not defineArt/);
  assert.match(shape('shared/story/sets/lamp.ts', art('lamp'))[0], /made with defineSet, not defineArt/);
  assert.match(shape('shared/story/art/lamp.ts', "export const lamp = 3;\n")[0], /this file exports no asset; write export const lamp = defineArt\(/);
  assert.match(shape('shared/story/art/lamp.ts', "import {defineArt} from '@story/art';\nconst lamp = defineArt({id: 'lamp', desc: 'x', w: 1, h: 1, draw() {}});\nvoid lamp;\n")[0], /exports no asset/);
  assert.match(shape('shared/story/art/lamp.ts', "import {defineArt} from '@story/art';\nconst spec = {id: 'lamp', desc: 'x', w: 1, h: 1, draw() {}};\nexport const lamp = defineArt(spec);\n")[0], /takes the asset written out as an object/);
  assert.match(shape('shared/story/art/lamp.ts', "import {defineArt} from '@story/art';\nexport const lamp = defineArt({desc: 'x', w: 1, h: 1, draw() {}});\n")[0], /the asset needs id: 'lamp'/);
  assert.match(shape('shared/story/art/lamp.ts', "import {defineArt} from '@story/art';\nconst ID = 'lamp';\nexport const lamp = defineArt({id: ID, desc: 'x', w: 1, h: 1, draw() {}});\n")[0], /the asset needs id: 'lamp'/);
  assert.match(shape('shared/story/art/lamp.ts', "import {defineArt} from '@story/art';\nexport const lamp = defineArt({id: 'lamp', desc: '   ', w: 1, h: 1, draw() {}});\n")[0], /the asset needs desc/);
  assert.match(shape('shared/story/art/lamp.ts', art('lamp', "export {lamp as light};\n"))[0], /exports its asset and nothing else/);
  assert.deepEqual(shape('shared/story/art/lamp.ts', art('lamp', "export type {Art} from '@story/art';\n")), []);
});

test('story/asset-shape: file names say which asset a file belongs to', () => {
  // Helpers of one asset and what a whole folder shares are free in what they hold.
  for (const file of ['shared/story/cast/guide.hands.ts', 'shared/story/cast/guide.face.v2.ts', 'shared/story/art/util.ts', 'shared/story/sets/index.ts', 'shared/story/lib/trees.ts', 'shared/story/lib/deep/more.ts']) {
    assert.deepEqual(shape(file, 'export const anything = 1;\nexport function helper() {}\n'), [], file);
  }
  for (const file of ['shared/story/art/street-lamp.ts', 'shared/story/art/Lamp.ts', 'shared/story/art/2lamps.ts', 'shared/story/art/lamp.tsx', `shared/story/art/${'a'.repeat(33)}.ts`]) {
    const got = shape(file, art('lamp'));
    assert.equal(got.length, 1, file);
    assert.match(got[0], /is not the name of an asset file: an asset is <id>\.ts/, file);
  }
  assert.match(shape('shared/story/cast/crowd/one.ts', art('one'))[0], /assets sit directly in shared\/story\/cast\//);
  // Outside the asset folders nothing is asked of a file's shape.
  assert.deepEqual(shape('shared/story/notes.ts', 'export default 1;\n'), []);
});

test('the layout of shared/story/: ids, the files of an asset, and what may be imported and still be copied alone', () => {
  for (const id of ['a', 'lamp', 'streetLamp', 'lamp2', 'a'.repeat(32)]) assert.ok(STORY_ASSET_ID_RE.test(id), id);
  for (const id of ['', 'Lamp', 'street-lamp', 'street_lamp', '2lamps', 'lamp.hat', 'a'.repeat(33)]) assert.ok(!STORY_ASSET_ID_RE.test(id), id);
  assert.deepEqual(STORY_ASSET_DIRS, {art: 'shared/story/art', cast: 'shared/story/cast', sets: 'shared/story/sets'});
  assert.deepEqual(STORY_DEFINE, {art: 'defineArt', cast: 'defineRig', sets: 'defineSet'});
  assert.equal(storyAssetFile('cast', 'guide'), 'shared/story/cast/guide.ts');
  assert.equal(STORY_LIB_DIR, 'shared/story/lib');
  assert.equal(storyAssetOf(`${STORY_LIB_DIR}/enter.ts`), null, 'what scenes share belongs to no asset');

  assert.deepEqual(storyAssetOf('shared/story/cast/guide.ts'), {kind: 'cast', id: 'guide', part: null});
  assert.deepEqual(storyAssetOf('shared/story/cast/guide.hands.ts'), {kind: 'cast', id: 'guide', part: 'hands'});
  assert.deepEqual(storyAssetOf('shared/story/sets/yard.far.row-2.ts'), {kind: 'sets', id: 'yard', part: 'far.row-2'});
  assert.deepEqual(storyAssetOf('shared\\story\\art\\lamp.ts'), {kind: 'art', id: 'lamp', part: null}, 'a path as Windows writes it');
  for (const none of ['shared/story/art/util.ts', 'shared/story/art/index.ts', 'shared/story/art/util.colors.ts', 'shared/story/lib/trees.ts', 'shared/story/art/deep/lamp.ts', 'shared/story/art/lamp.tsx', 'shared/story/art/street-lamp.ts', 'shared/cast/lamp.ts', 'scenes/s01.tsx']) {
    assert.equal(storyAssetOf(none), null, none);
  }

  assert.ok(storyImportAllowed('shared/story/cast/guide.ts', 'shared/story/cast/guide.hands.ts'));
  assert.ok(storyImportAllowed('shared/story/cast/guide.hands.ts', 'shared/story/cast/guide.ts'));
  for (const [from, to] of [
    ['shared/story/cast/guide.ts', 'shared/story/cast/host.ts'],
    ['shared/story/cast/guide.ts', 'shared/story/art/guide.ts'],
    ['shared/story/sets/yard.ts', 'shared/story/art/lamp.ts'],
    ['shared/story/cast/guide.ts', 'shared/story/lib/trees.ts'],
    ['shared/story/cast/guide.ts', 'shared/story/cast/util.ts'],
    ['shared/story/cast/guide.ts', 'shared/palette.ts'],
    ['shared/story/lib/trees.ts', 'shared/story/lib/leaves.ts'],
  ]) {
    assert.ok(!storyImportAllowed(from, to), `${from} -> ${to}`);
  }
});

test('an asset file says what its asset is and offers, without being run', () => {
  assert.deepEqual(storyAssetFacts(fixture('asset.clean.ts'), 'cast'), {
    kind: 'cast',
    id: 'maker',
    desc: 'A maker in an apron who faces right; the near arm lifts. The apron is a rust red, close to #b4532a.',
    poses: ['doubt', 'point'],
    params: ['mouth', 'blink', 'look', 'arm', 'lean'],
    marks: [],
    cams: [],
  });
  const set = parse('yard.ts', "export const yard = defineSet({id: 'yard', desc: `A walled\n  yard.`, build(w) {}, marks: {gate: [0, 0, 0], 'far wall': [0, 0, -6]}, cams: {wide: W, close: {pos: [0, 1, 3], look: [0, 1, 0], fov: 30}}});\n");
  assert.deepEqual(storyAssetFacts(set, 'sets'), {kind: 'sets', id: 'yard', desc: 'A walled yard.', poses: [], params: [], marks: ['gate', 'far wall'], cams: ['wide', 'close']});
  assert.equal(storyAssetFacts(set, 'art'), null, 'a set is not a piece of art');
  assert.equal(storyAssetFacts(parse('x.ts', 'export const x = 1;\n'), 'art'), null);
  // Keys that are computed or spread are not literals and are left out.
  const loose = parse('m.ts', "const more = {}; export const m = defineRig({id: 'm', desc: 'M.', params: {...more, a: 1, [k]: 2}, draw() {}});\n");
  assert.deepEqual(storyAssetFacts(loose, 'cast')?.params, ['a']);
});
