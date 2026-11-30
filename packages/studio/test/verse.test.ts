// The Channelverse as a project that is none: where it lives, how its registry follows the files
// in it, the pages it generates, what may be said about an entry, and how undo takes all of it
// back together.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {Place, VerseEntry, VerseRegistry} from '../shared/types';
import {anchors, comp, makeProject, statusOf, verseSandbox} from './fixtures/verse';

// The configuration is read when the server modules load, so the sandbox is set up first.
const box = verseSandbox('verse-test');
const store = await import('../server/projects/store');
const {lastEntry, nextUndo, record} = await import('../server/history');
const {ensureVerse} = await import('../server/verse/project');
const {emptyRegistry, liveVerse, parseRegistry, readRegistry, registryText, writeRegistry, HISTORY_MAX} = await import('../server/verse/registry');
const {deriveRegistry, lockedVerse, patchEntry, registerVerseBusy, syncVerse, syncVerseHeld, undoVerse, usesOf, verseBusy, verseView} = await import('../server/verse/sync');
const {adapterOf, adapters, entryClosure, mathAdapter, PAGE_MARKER} = await import('../server/verse/adapters');
const {pageFiles, pagesOf, stillOf, writePages} = await import('../server/verse/pages');
const {entryLine, searchVerse, showVerse, verseSourceFor} = await import('../server/verse/search');
const {diskTree, memberClosure, versionOf} = await import('../server/build/closure');
const {pagesReaching} = await import('../server/render/queue');

test.after(() => box.cleanup());

const verse = box.verse;
const tree = () => diskTree(verse);
const derive = (prev: VerseRegistry, cause = 'test', declare?: Map<string, object>) => deriveRegistry(tree(), prev, {at: 'T', cause, declare});
const entryOf = (r: VerseRegistry, id: string): VerseEntry => {
  const e = r.entries.find((x) => x.id === id);
  assert.ok(e, `the registry has no entry "${id}"`);
  return e;
};
const HIGH_STREET: Place = {id: 'high-street', dimension: '2d', description: 'A street of small shops', meaning: 'everyday trade', extent: {x0: 0, x1: 1920, groundY: 900}, anchors: [{name: 'door', at: [400, 900]}]};
const HARBOUR: Place = {id: 'harbour', dimension: '3d', description: 'A harbour at dawn', meaning: 'arrival', extent: {x: 0, z: 0, w: 40, d: 30}, anchors: [{name: 'quay', at: [4, 0, 2]}]};

// ---------------------------------------------------------------- the folder

test('the Channelverse is reached as the project "verse", in the profile\'s folder', async () => {
  assert.equal(store.projectDir('verse'), verse);
  assert.equal(await ensureVerse(), verse);
  const p = await store.loadProject('verse');
  assert.deepEqual([p.id, p.name, p.build.state, p.audio, p.mode], ['verse', 'Channelverse', 'done', null, 'quantitative']);
  assert.equal(p.style, undefined, 'it keeps no style copy: it is drawn with the profile\'s');
  assert.equal(fs.existsSync(path.join(verse, 'style.json')), false);
  const style = JSON.parse(fs.readFileSync(box.style, 'utf8')) as {canvas: {formats: {landscape: {width: number; height: number; fps: number}}}};
  assert.deepEqual({width: p.width, height: p.height, fps: p.fps}, style.canvas.formats.landscape, 'its canvas is the style\'s');
  assert.ok(box.exists('CLAUDE.md') && box.exists('tsconfig.json'), 'its agents find their instructions');
  assert.ok(box.exists('voice/timings.json') && fs.statSync(path.join(verse, 'shared/cast')).isDirectory() && fs.statSync(path.join(verse, 'shared/world')).isDirectory());
  assert.equal(await store.hasUnsaved(p), false);
  assert.deepEqual(await store.listProjects(), [], 'it is never listed among the projects');
  assert.equal(await ensureVerse(), verse, 'asking again does the work once');
});

// ---------------------------------------------------------------- the registry file

test('an empty folder has an empty registry; a registry that cannot be read is an error, never an empty one', () => {
  assert.deepEqual(readRegistry(verse), {version: 1, entries: []});
  assert.deepEqual(emptyRegistry(), {version: 1, entries: []});
  assert.throws(() => parseRegistry('{"entries": []}'), /not a Channelverse registry/);
  assert.throws(() => parseRegistry('{"version": 1, "entries": [{"id": "x"}]}'), /entry "x" is incomplete/);
  const one = {id: 'lamp', category: 'props', stack: 'math', form: 'member', kind: 'prop', variants: ['2d'], description: '', version: 'v', files: [], status: 'active', createdIn: 'verse', createdAt: 'T', updatedAt: 'T', history: []};
  assert.throws(() => parseRegistry(JSON.stringify({version: 1, entries: [one, one]})), /listed twice/);
  assert.throws(() => parseRegistry(JSON.stringify({version: 1, entries: [{...one, status: 'flagged'}]})), /incomplete/);
  assert.equal(parseRegistry(JSON.stringify({version: 1, entries: [one]})).entries.length, 1);

  box.write('registry.json', '{ half written');
  assert.throws(() => readRegistry(verse), /not usable/);
  assert.throws(() => liveVerse(), /not usable/);
  assert.equal(box.read('registry.json'), '{ half written', 'and it is left for a person to repair');
  box.remove('registry.json');
});

test('the registry is stored by id, and written only when it says something else', () => {
  const a = {...entryOf({version: 1, entries: [{id: 'b', category: 'props', stack: 'math', form: 'member', variants: ['2d'], description: '', version: 'v', files: [], status: 'active', createdIn: 'verse', createdAt: 'T', updatedAt: 'T', history: []}]}, 'b')};
  const r: VerseRegistry = {version: 1, entries: [a, {...a, id: 'a'}]};
  assert.deepEqual(parseRegistry(registryText(r)).entries.map((e) => e.id), ['a', 'b']);
  assert.equal(writeRegistry(verse, r), true);
  assert.equal(writeRegistry(verse, {version: 1, entries: [...r.entries].reverse()}), false, 'the same entries in another order are the same registry');
  assert.equal(box.read('registry.json'), registryText(r));
  box.remove('registry.json');
});

// ---------------------------------------------------------------- deriving it from the files

test('a file nobody registered becomes an entry, with what the file itself says about it', () => {
  box.write('shared/cast/util.tsx', 'export const HEIGHT = 300;\n');
  box.write('shared/cast/index.ts', "export {Founder} from './founder';\n");
  box.write('shared/cast/founder.tsx', comp('Founder', "import {COAT} from './founder.look';\n", 'A founder in a long coat. Faces right.'));
  box.write('shared/cast/founder.3d.tsx', comp('Founder3D', "import {COAT} from './founder.look';\n"));
  box.write('shared/cast/founder.look.ts', 'export const COAT = 1;\n');

  const first = derive(emptyRegistry(), 'first look');
  assert.deepEqual(first.change, {added: ['founder'], updated: [], missing: [], restored: []}, 'what the folder shares (util, index) and an entry\'s helper are no entries');
  const v1 = memberClosure(tree(), 'founder').version;
  assert.deepEqual(first.registry.entries, [
    {
      id: 'founder',
      category: 'props',
      stack: 'math',
      form: 'member',
      kind: 'prop',
      variants: ['2d', '3d'],
      description: 'Founder.',
      version: v1,
      files: ['shared/cast/founder.3d.tsx', 'shared/cast/founder.look.ts', 'shared/cast/founder.tsx'],
      status: 'active',
      createdIn: 'verse',
      createdAt: 'T',
      updatedAt: 'T',
      history: [{version: v1, at: 'T', cause: 'first look'}],
    },
  ]);
  assert.deepEqual(derive(first.registry, 'again').change, {added: [], updated: [], missing: [], restored: []});
  assert.deepEqual(derive(first.registry, 'again').registry, first.registry, 'deriving again changes nothing');
});

test('the version is the hash of the entry\'s files, and follows a helper of its own and nothing else', () => {
  const first = derive(emptyRegistry());
  const founder = entryOf(first.registry, 'founder');
  const c = entryClosure(tree(), founder);
  assert.equal(founder.version, versionOf(c.files));
  assert.match(founder.version, /^[0-9a-f]{64}$/);

  // What the whole folder shares is no part of it.
  box.write('shared/cast/util.tsx', 'export const HEIGHT = 320;\n');
  assert.deepEqual(derive(first.registry).change.updated, []);

  // A helper of its own is: a new version, with a line that says why.
  box.write('shared/cast/founder.look.ts', 'export const COAT = 2;\n');
  const second = deriveRegistry(tree(), first.registry, {at: 'T2', cause: (id) => `agent turn on ${id}`});
  assert.deepEqual(second.change.updated, ['founder']);
  const f2 = entryOf(second.registry, 'founder');
  assert.notEqual(f2.version, founder.version);
  assert.deepEqual([f2.createdAt, f2.updatedAt], ['T', 'T2']);
  assert.deepEqual(f2.history.map((h) => [h.version, h.at, h.cause]), [[founder.version, 'T', 'test'], [f2.version, 'T2', 'agent turn on founder']]);
  assert.deepEqual(entryOf(first.registry, 'founder').history.length, 1, 'the registry it was given is left untouched');
});

test('an entry keeps the last 50 lines of its history', () => {
  let r = derive(emptyRegistry()).registry;
  for (let i = 0; i < HISTORY_MAX + 5; i++) {
    box.write('shared/cast/founder.look.ts', `export const COAT = ${100 + i};\n`);
    r = deriveRegistry(tree(), r, {at: `T${i}`, cause: `change ${i}`}).registry;
  }
  const h = entryOf(r, 'founder').history;
  assert.equal(h.length, HISTORY_MAX);
  assert.equal(h.at(-1)!.cause, `change ${HISTORY_MAX + 4}`);
  assert.equal(h[0].cause, 'change 5', 'the oldest lines went first');
});

test('an entry whose files are gone is kept as missing, and comes back as it was', () => {
  const before = derive(emptyRegistry()).registry;
  const founder = entryOf(before, 'founder');
  const src2d = box.read('shared/cast/founder.tsx');
  const src3d = box.read('shared/cast/founder.3d.tsx');

  // One variant goes: the entry is the other one, a new version.
  box.remove('shared/cast/founder.3d.tsx');
  const one = derive(before);
  assert.deepEqual(entryOf(one.registry, 'founder').variants, ['2d']);
  assert.deepEqual(one.change.updated, ['founder']);

  // Both go: it stays in the registry, marked, with the version it had.
  box.remove('shared/cast/founder.tsx');
  const gone = derive(before, 'deleted');
  assert.deepEqual(gone.change, {added: [], updated: [], missing: ['founder'], restored: []});
  const g = entryOf(gone.registry, 'founder');
  assert.equal(g.missing, true);
  assert.deepEqual([g.version, g.history.length, g.variants], [founder.version, 1, ['2d', '3d']], 'going missing is not a version');
  assert.deepEqual(derive(gone.registry).change, {added: [], updated: [], missing: [], restored: []}, 'it is reported once');

  // They come back as they were (an undo): the mark goes, nothing else changes.
  box.write('shared/cast/founder.tsx', src2d);
  box.write('shared/cast/founder.3d.tsx', src3d);
  const back = derive(gone.registry, 'undo');
  assert.deepEqual(back.change, {added: [], updated: [], missing: [], restored: ['founder']});
  assert.deepEqual(entryOf(back.registry, 'founder'), founder);
});

test('a place enters only with its geometry, in the medium it lives in', () => {
  box.write('shared/world/high-street.tsx', comp('HighStreet', "import {HIGH_STREET} from './high-street.anchors';\n"));
  box.write('shared/world/high-street.anchors.ts', anchors('HIGH_STREET'));
  box.write('shared/world/harbour.3d.tsx', comp('Harbour3D', "import {HARBOUR} from './harbour.anchors';\n"));
  box.write('shared/world/harbour.anchors.ts', anchors('HARBOUR'));
  box.write('shared/world/alley.tsx', comp('Alley'));

  const prev = derive(emptyRegistry()).registry;
  assert.deepEqual(prev.entries.map((e) => e.id), ['founder'], 'place files with no geometry on record are left alone; a component with no anchors is no place');

  const declare = new Map<string, object>([
    ['high-street', {place: HIGH_STREET, description: HIGH_STREET.description, createdIn: 'ep1-ab12'}],
    ['harbour', {place: HARBOUR, description: HARBOUR.description, createdIn: 'ep1-ab12'}],
  ]);
  const out = derive(prev, 'added from "Episode one"', declare);
  assert.deepEqual(out.change.added, ['harbour', 'high-street']);
  const street = entryOf(out.registry, 'high-street');
  assert.deepEqual(
    [street.form, street.category, street.variants, street.kind, street.createdIn, street.description, street.files],
    ['place', 'sets', ['2d'], undefined, 'ep1-ab12', 'A street of small shops', ['shared/world/high-street.anchors.ts', 'shared/world/high-street.tsx']],
  );
  assert.deepEqual(street.place, HIGH_STREET, 'its geometry is kept whole');
  const harbour = entryOf(out.registry, 'harbour');
  assert.deepEqual([harbour.variants, harbour.files], [['3d'], ['shared/world/harbour.3d.tsx', 'shared/world/harbour.anchors.ts']], 'a 3D place is its 3D component and its anchors');
  assert.deepEqual(mathAdapter.filesOf(harbour), ['shared/world/harbour.3d.tsx', 'shared/world/harbour.anchors.ts']);

  // Its anchors are part of what it is.
  box.write('shared/world/harbour.anchors.ts', anchors('HARBOUR', 'moved quay'));
  assert.deepEqual(derive(out.registry).change.updated, ['harbour']);
  for (const f of ['high-street.tsx', 'high-street.anchors.ts', 'harbour.3d.tsx', 'harbour.anchors.ts', 'alley.tsx']) box.remove(`shared/world/${f}`);
});

test('what is declared about a new entry decides its category; an id two kinds claim stays with the one the registry has', () => {
  box.write('shared/cast/crowd-a.tsx', comp('CrowdA'));
  const declare = new Map<string, object>([['crowd-a', {kind: 'crowd', description: '  A  market crowd ', createdIn: 'kernel'}]]);
  const out = derive(emptyRegistry(), 'kernel build', declare);
  const crowd = entryOf(out.registry, 'crowd-a');
  assert.deepEqual([crowd.kind, crowd.category, crowd.description, crowd.createdIn], ['crowd', 'characters', 'A market crowd', 'kernel']);
  assert.deepEqual(['figure', 'crowd', 'prop', 'object3d', 'set'].map((k) => mathAdapter.categoryOf('member', k as never)), ['characters', 'characters', 'props', 'props', 'sets']);
  assert.equal(mathAdapter.categoryOf('place'), 'sets');
  assert.equal(mathAdapter.categoryOf('member'), 'props', 'a member nobody has said the kind of is a prop until someone does');

  // The same id as a member and as a place: the member is in the registry, so the place is not.
  box.write('shared/world/crowd-a.tsx', comp('CrowdA'));
  box.write('shared/world/crowd-a.anchors.ts', anchors('CROWD_A'));
  const again = derive(out.registry, 'again', new Map([['crowd-a', {place: {...HIGH_STREET, id: 'crowd-a'}}]]));
  assert.deepEqual(again.change, {added: [], updated: [], missing: [], restored: []});
  assert.equal(entryOf(again.registry, 'crowd-a').form, 'member');
  // With nothing registered, the first kind found takes it.
  const fresh = derive(emptyRegistry(), 'fresh', new Map([['crowd-a', {place: {...HIGH_STREET, id: 'crowd-a'}}]]));
  assert.equal(entryOf(fresh.registry, 'crowd-a').form, 'member');
  for (const f of ['shared/world/crowd-a.tsx', 'shared/world/crowd-a.anchors.ts', 'shared/cast/crowd-a.tsx']) box.remove(f);
});

test('the adapter of a stack names its files; a stack the Channelverse keeps nothing of has none', () => {
  assert.equal(adapterOf('math'), mathAdapter);
  assert.deepEqual(adapters().map((a) => a.stack)[0], 'math');
  assert.throws(() => adapterOf('nothing'), /keeps no assets of the "nothing" stack/);
  assert.deepEqual(mathAdapter.filesOf({id: 'founder', form: 'member', variants: ['2d', '3d']}), ['shared/cast/founder.tsx', 'shared/cast/founder.3d.tsx']);
  assert.deepEqual([mathAdapter.ownerOf('shared/cast/founder.look.ts'), mathAdapter.ownerOf('shared/cast/util.tsx'), mathAdapter.ownerOf('shared/palette.ts')], ['founder', null, null]);
  assert.ok(mathAdapter.idRe.test('old-harbour') && !mathAdapter.idRe.test('oldHarbour'));
});

// ---------------------------------------------------------------- the whole sync, pages, the view

test('the full sync writes the registry and a page per variant, and enters the pages in the library', async () => {
  box.write('shared/cast/hat.tsx', comp('Hat', '', 'A felt hat.'));
  const out = await syncVerse('test');
  assert.deepEqual(out.change.added, ['founder', 'hat']);
  assert.deepEqual(out.pages.written.sort(), ['m-founder', 'm-founder-3d', 'm-hat']);
  assert.equal(box.read('registry.json'), registryText(out.registry), 'the registry on disk is the one derived');

  const page = box.read('scenes/m-founder.tsx');
  assert.equal(page.split('\n')[0], '// @scene beat=0 title="founder"');
  assert.equal(page.split('\n')[1], PAGE_MARKER);
  assert.match(page, /import \{Founder\} from '\.\.\/shared\/cast\/founder';/);
  assert.match(page, /<Founder x=\{\d+\} y=\{\d+\} \/>/, 'the component alone, placed and otherwise with its defaults');
  const page3d = box.read('scenes/m-founder-3d.tsx');
  assert.match(page3d, /import \{Founder3D\} from '\.\.\/shared\/cast\/founder\.3d';/);
  assert.match(page3d, /<Founder3D \/>/, 'a 3D member stands at the origin with no props at all');
  assert.deepEqual((await store.loadProject('verse')).scenes.map((s) => s.id).sort(), ['m-founder', 'm-founder-3d', 'm-hat']);

  const again = await syncVerse('again');
  assert.deepEqual([again.wrote, again.pages.written], [false, []], 'an unchanged folder is not written again');

  // A variant goes: so does its page, and only the generated one.
  box.write('scenes/m-notes.tsx', '// @scene beat=0 title="Notes"\nexport default function Notes() {\n  return null;\n}\n');
  box.remove('shared/cast/founder.3d.tsx');
  const next = await syncVerse('variant removed');
  assert.deepEqual(next.pages.removed, ['m-founder-3d']);
  assert.ok(box.exists('scenes/m-notes.tsx'), 'a page the studio did not write is left alone');
  assert.deepEqual(entryOf(next.registry, 'founder').variants, ['2d']);
  box.remove('scenes/m-notes.tsx');
  await syncVerse('notes removed');
});

test('a place gets one page, seen from outside its extent in 3D', () => {
  const dir = path.join(box.root, 'pages');
  const write = (rel: string, src: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), {recursive: true});
    fs.writeFileSync(path.join(dir, rel), src);
  };
  write('shared/world/harbour.3d.tsx', comp('Harbour3D', "import {HARBOUR} from './harbour.anchors';\n"));
  write('shared/world/harbour.anchors.ts', anchors('HARBOUR'));
  write('shared/world/high-street.tsx', comp('HighStreet'));
  write('shared/world/high-street.anchors.ts', anchors('HIGH_STREET'));
  write('shared/cast/sign.tsx', 'export const nothingToShow = 1;\n');
  const {registry} = deriveRegistry(diskTree(dir), emptyRegistry(), {cause: 'test', declare: new Map([['harbour', {place: HARBOUR}], ['high-street', {place: HIGH_STREET}]])});
  const pages = writePages(dir, registry, {width: 1920, height: 1080, fps: 30});
  assert.deepEqual(pages.written.sort(), ['p-harbour', 'p-high-street'], 'a file that exports no component gets no page');
  const harbour = fs.readFileSync(path.join(dir, 'scenes/p-harbour.tsx'), 'utf8');
  assert.match(harbour, /import \{Harbour3D\} from '\.\.\/shared\/world\/harbour\.3d';/);
  assert.match(harbour, /pos: \[22, 20, 38\], target: \[0, 0, 0\]/);
  assert.match(fs.readFileSync(path.join(dir, 'scenes/p-high-street.tsx'), 'utf8'), /<HighStreet \/>/);
  assert.deepEqual(pagesOf(entryOf(registry, 'harbour')), [{sceneId: 'p-harbour', variant: '3d'}]);
  assert.deepEqual(writePages(dir, registry, {width: 1920, height: 1080, fps: 30}), {written: [], removed: []});
});

test('the view lists each entry with its pages, its still and the videos that hold it', async () => {
  const dir = makeProject(box.projects, 'ep1-ab12');
  fs.writeFileSync(path.join(dir, '.studio', 'saved-verse-base.json'), JSON.stringify({version: 1, files: {}, reused: ['founder'], shared: ['founder', 'gone']}));
  makeProject(box.projects, 'ep2-cd34', {}, {name: 'Episode two', draft: true});
  fs.writeFileSync(path.join(box.projects, 'ep2-cd34', '.studio', 'saved-verse-base.json'), JSON.stringify({version: 1, files: {}, reused: [], shared: ['hat']}));

  const view = await verseView();
  assert.deepEqual([view.dir, view.profile, view.build], [verse, 'demo', null]);
  assert.deepEqual(view.categories.map((c) => c.id), ['characters', 'props', 'sets']);
  assert.deepEqual(view.stacks.find((s) => s.id === 'math'), {id: 'math', label: 'Math', allowed: true, lead: true});
  assert.deepEqual(view.cards.map((c) => [c.id, c.pages.map((p) => [p.sceneId, p.variant, p.stillUrl]), c.uses]), [
    ['founder', [['m-founder', '2d', null]], [{projectId: 'ep1-ab12', name: 'Episode one'}]],
    ['hat', [['m-hat', '2d', null]], []],
  ]);
  assert.deepEqual([...(await usesOf(readRegistry(verse))).keys()], ['founder'], 'a draft holds nothing yet, and an id the registry does not have is not counted');

  // A still on disk is the card's picture: the newest of that page.
  fs.mkdirSync(path.join(verse, '.studio/stills'), {recursive: true});
  fs.writeFileSync(path.join(verse, '.studio/stills/m-hat-f30-aaaaaaaa.png'), 'old');
  fs.utimesSync(path.join(verse, '.studio/stills/m-hat-f30-aaaaaaaa.png'), new Date(1000), new Date(1000));
  fs.writeFileSync(path.join(verse, '.studio/stills/m-hat-f30-bbbbbbbb.png'), 'new');
  fs.writeFileSync(path.join(verse, '.studio/stills/m-hat-f12-cccccccc.png'), 'another frame');
  assert.equal(stillOf(verse, 'm-hat'), '/api/projects/verse/files/.studio/stills/m-hat-f30-bbbbbbbb.png');
  assert.equal(stillOf(verse, 'm-founder'), null);
});

// ---------------------------------------------------------------- what may be said about an entry

test('the creator rewords, files and retires an entry; the agent may only say what it is', async () => {
  const edited = await patchEntry('founder', {kind: 'figure', description: 'A founder  in a long coat'}, 'user');
  const card = edited.cards.find((c) => c.id === 'founder')!;
  assert.deepEqual([card.kind, card.category, card.description], ['figure', 'characters', 'A founder in a long coat'], 'a kind given alone files the entry under its category');
  assert.equal((await patchEntry('hat', {status: 'retired'}, 'user')).cards.find((c) => c.id === 'hat')!.status, 'retired');
  assert.equal((await patchEntry('hat', {category: 'sets'}, 'user')).cards.find((c) => c.id === 'hat')!.category, 'sets');
  assert.match(box.read('scenes/m-founder.tsx'), /<Founder x=\{\d+\} y=\{\d+\} \/>/);

  await assert.rejects(patchEntry('hat', {category: 'vehicles'}, 'user'), {status: 400, message: 'unknown category "vehicles"; one of: characters, props, sets'});
  await assert.rejects(patchEntry('hat', {description: 'x'.repeat(301)}, 'user'), {status: 400, message: 'description is longer than 300 characters'});
  await assert.rejects(patchEntry('hat', {kind: 'vehicle' as never}, 'user'), {status: 400});
  await assert.rejects(patchEntry('hat', {status: 'flagged' as never}, 'user'), {status: 400});
  await assert.rejects(patchEntry('hat', {status: 'active'}, 'agent'), {status: 400});
  await assert.rejects(patchEntry('nobody', {description: 'x'}, 'user'), {status: 404, message: 'no Channelverse entry "nobody"'});
  await assert.rejects(patchEntry('util', {description: 'x'}, 'agent'), {status: 404}, 'what the folder shares is never an entry');

  // The agent tells the studio about an entry it has just written: found, then described.
  box.write('shared/cast/desk.tsx', comp('Desk'));
  const desk = (await patchEntry('desk', {category: 'props', description: 'A plain desk'}, 'agent')).cards.find((c) => c.id === 'desk')!;
  assert.deepEqual([desk.description, desk.category, desk.createdIn, desk.pages.map((p) => p.sceneId)], ['A plain desk', 'props', 'verse', ['m-desk']]);
  assert.ok(box.exists('scenes/m-desk.tsx'), 'and it has its page at once');

  // A place's files alone are no entry: the answer says why. With its geometry it is one, and
  // a place has no kind.
  box.write('shared/world/yard.tsx', comp('Yard', "import {YARD} from './yard.anchors';\n"));
  box.write('shared/world/yard.anchors.ts', anchors('YARD'));
  await assert.rejects(patchEntry('yard', {description: 'A yard'}, 'agent'), {status: 404, message: /a place enters the Channelverse with the geometry/});
  await lockedVerse(() => syncVerseHeld('added from "Episode one"', new Map([['yard', {place: {...HIGH_STREET, id: 'yard'}, createdIn: 'ep1-ab12'}]])));
  await assert.rejects(patchEntry('yard', {kind: 'set'}, 'user'), {status: 400, message: 'kind applies to math members only'});
  const yard = (await patchEntry('yard', {description: 'A back yard'}, 'user')).cards.find((c) => c.id === 'yard')!;
  assert.deepEqual([yard.category, yard.form, yard.pages.map((p) => p.sceneId), yard.createdIn], ['sets', 'place', ['p-yard'], 'ep1-ab12']);
});

test('a creator\'s edit is one step of the history; while an agent writes, edits and undo wait', async () => {
  const n0 = await lastEntry(verse);
  await patchEntry('hat', {status: 'active'}, 'user');
  assert.equal(await lastEntry(verse), n0 + 1);
  assert.equal((await nextUndo(verse))?.subject, 'channelverse: hat: status (active)');
  await patchEntry('hat', {status: 'active'}, 'user');
  assert.equal(await lastEntry(verse), n0 + 1, 'an edit that changes nothing is no step');

  let writing = true;
  registerVerseBusy('test-agent', () => writing);
  assert.equal(verseBusy(), true);
  await assert.rejects(patchEntry('hat', {status: 'retired'}, 'user'), {status: 409, message: /the Channelverse agent is working/});
  await assert.rejects(undoVerse(), {status: 409});
  // What the agent says about its own entry is part of its turn: written, not recorded.
  box.write('shared/cast/stool.tsx', comp('Stool'));
  await patchEntry('stool', {description: 'A three-legged stool'}, 'agent');
  assert.equal(entryOf(readRegistry(verse), 'stool').description, 'A three-legged stool');
  assert.equal(await lastEntry(verse), n0 + 1, 'nothing was recorded under the agent\'s hands');
  // A sync asked for meanwhile writes what it finds and records nothing either.
  await syncVerse('opened');
  assert.equal(await lastEntry(verse), n0 + 1);
  writing = false;
  assert.equal(verseBusy(), false);
  await record(verse, 'chat: add a stool');
  assert.equal(await lastEntry(verse), n0 + 2);
});

// ---------------------------------------------------------------- undo

test('an undo takes the files, the registry and the pages back together', async () => {
  const before = box.read('registry.json');
  const v0 = entryOf(readRegistry(verse), 'founder').version;

  // What an agent turn leaves: a changed entry and a new one, then the sync, then one history entry.
  box.write('shared/cast/founder.tsx', comp('Founder', "import {COAT} from './founder.look';\n", 'taller'));
  box.write('shared/cast/dog.tsx', comp('Dog'));
  await syncVerse('agent turn', {record: false});
  await record(verse, 'chat: make the founder taller and add a dog');
  const during = readRegistry(verse);
  assert.notEqual(entryOf(during, 'founder').version, v0);
  assert.ok(during.entries.some((e) => e.id === 'dog') && box.exists('scenes/m-dog.tsx'));

  const n = await lastEntry(verse);
  assert.equal(await undoVerse(), 'chat: make the founder taller and add a dog');
  assert.equal(box.read('registry.json'), before, 'the registry the undo brought back already fits the files');
  assert.equal(await lastEntry(verse), n + 1, 'the undo is one step, and the sync after it had nothing to add');
  assert.equal(box.exists('shared/cast/dog.tsx'), false);
  assert.equal(box.exists('scenes/m-dog.tsx'), false, 'the page of an entry that never was is gone with it');
  assert.equal(readRegistry(verse).entries.some((e) => e.id === 'dog'), false, 'no ghost of it is left in the registry');
  assert.equal((await store.loadProject('verse')).scenes.some((s) => s.id === 'm-dog'), false);
});

test('what a sync writes on its own is a step of the history, so the next undo takes back what the creator means', async () => {
  // A file put into the folder by hand, found when the tab opens.
  box.write('shared/cast/kettle.tsx', comp('Kettle'));
  const n = await lastEntry(verse);
  const out = await syncVerse('opened');
  assert.deepEqual(out.change.added, ['kettle']);
  assert.equal(await lastEntry(verse), n + 1);
  assert.equal((await nextUndo(verse))?.subject, 'channelverse: sync (opened)');
  await patchEntry('kettle', {description: 'A whistling kettle'}, 'user');
  assert.equal(await undoVerse(), 'channelverse: kettle: description');
  assert.equal(entryOf(readRegistry(verse), 'kettle').description, 'Kettle.', 'the edit went, the entry stayed');
  assert.equal(await undoVerse(), 'channelverse: sync (opened)');
  assert.equal(box.exists('shared/cast/kettle.tsx'), false);
  assert.equal(readRegistry(verse).entries.some((e) => e.id === 'kettle'), false);
});

// ---------------------------------------------------------------- which pages a change reaches

test('a change to an entry file renders again only the pages of that entry', async () => {
  box.write('shared/cast/tree.tsx', comp('Tree'));
  box.write('shared/cast/desk.parts.tsx', comp('DeskTop'));
  box.write('shared/cast/desk.tsx', comp('Desk', "import {DeskTop} from './desk.parts';\n"));
  await syncVerse('tree added');
  const pages = (await store.loadProject('verse')).scenes.map((s) => s.id).sort();
  assert.deepEqual(pages, ['m-desk', 'm-founder', 'm-hat', 'm-stool', 'm-tree', 'p-yard']);
  assert.deepEqual(pageFiles(verse).get('m-desk'), ['shared/cast/desk.parts.tsx', 'shared/cast/desk.tsx']);
  assert.deepEqual(pagesReaching(verse, ['shared/cast/tree.tsx']), ['m-tree']);
  assert.deepEqual(pagesReaching(verse, ['shared/cast/desk.parts.tsx']), ['m-desk'], 'a helper reaches the entry it belongs to');
  assert.deepEqual(pagesReaching(verse, ['shared/cast/founder.look.ts', 'shared/cast/hat.tsx']).sort(), ['m-founder', 'm-hat']);
  assert.deepEqual(pagesReaching(verse, ['shared/cast/util.tsx']).sort(), pages, 'a file that belongs to no entry could be drawn by any of them');
  assert.deepEqual(pagesReaching(verse, ['shared/cast/gone.tsx']).sort(), pages, 'so could a file that is gone');
  // A page the studio did not write is rendered whenever anything shared changes.
  box.write('scenes/notes.tsx', '// @scene beat=0 title="Notes"\nexport default function Notes() {\n  return null;\n}\n');
  assert.deepEqual(pagesReaching(verse, ['shared/cast/tree.tsx']).sort(), ['m-tree', 'notes']);
  box.remove('scenes/notes.tsx');
});

// ---------------------------------------------------------------- looking it up

test('a search finds entries by the words of what they are; one entry is shown with what its files export', async () => {
  await patchEntry('hat', {status: 'retired', description: 'A felt hat for founders'}, 'user');
  const r = readRegistry(verse);
  assert.deepEqual(searchVerse(r, 'founder').map((h) => [h.id, h.matched]), [['founder', 1], ['hat', 1]], '"founder" also finds "founders"');
  assert.deepEqual(searchVerse(r, 'felt hat coat').map((h) => [h.id, h.matched]), [['hat', 2], ['founder', 1]], 'most matched words first');
  assert.deepEqual(searchVerse(r, 'character').map((h) => h.id), ['founder'], 'the category is searched too');
  assert.deepEqual(searchVerse(r, '').map((h) => h.id), ['desk', 'founder', 'hat', 'stool', 'tree', 'yard'], 'no words: every entry');
  assert.deepEqual(searchVerse(r, '', {category: 'characters'}).map((h) => h.id), ['founder']);
  assert.deepEqual(searchVerse(r, '', {stack: 'story'}), []);
  assert.deepEqual(searchVerse(r, 'zeppelin'), []);
  assert.equal(searchVerse(r, 'hat')[0].line, '- hat | Set | math | 2d | A felt hat for founders | retired', 'a retired entry is found and says so');
  assert.equal(entryLine({...entryOf(r, 'founder'), place: HIGH_STREET, form: 'place'}), '- founder | Character | math | 2d | A founder in a long coat | anchors: door | 2d 1920 px wide, ground at 900');

  const src = await verseSourceFor();
  assert.equal(src.pinned, false);
  const shown = showVerse(src, 'founder');
  assert.equal(shown.entry.id, 'founder');
  assert.deepEqual(shown.files.map((f) => [f.path, f.exports]), [['shared/cast/founder.tsx', ['Founder']]]);
  assert.match(shown.files[0].doc, /A founder in a long coat\. Faces right\./);
  assert.throws(() => showVerse(src, 'nobody'), {status: 404, message: 'no Channelverse entry "nobody"'});
  // A project that is not building is answered from the Channelverse as it is now.
  assert.equal((await verseSourceFor('ep1-ab12')).pinned, false);
  assert.equal(await statusOf(() => verseSourceFor('no-such-project')), 404);
});

// ---------------------------------------------------------------- the story stack

const {default: ts} = await import('typescript');
const {storyAdapter} = await import('../server/verse/adapter-story');
const {lintStory} = await import('../server/lintStory');
const {importAllowed} = await import('../server/stacks');
const {parseSceneHeader} = await import('../shared/sceneHeader');
const {SCENE_ID_RE} = await import('../shared/types');
const {moduleSpecifiers} = await import('../server/build/closure');
const {writeFile} = await import('./fixtures/verse');

const CANVAS = {width: 1920, height: 1080, fps: 30};
const MAKER_SRC = "import {defineRig} from '@story/art';\nimport {APRON} from './maker.apron';\n\nexport const maker = defineRig({id: 'maker', desc: 'A maker in a long apron.  Raises an arm with arm.', params: {arm: 0, apron: APRON}, poses: {wave: {arm: 1}}});\n";
const CRATE_SRC = (desc = 'A wooden crate on its own base.') => `import {defineArt} from '@story/art';\n\nexport const crate = defineArt({id: 'crate', desc: '${desc}'});\n`;
const WORKSHOP_SRC = (marks = "bench: [0, 0, 0], door: [3, 0, 1]") =>
  `import {defineSet} from '@story/scene';\n\nexport const workshop = defineSet({id: 'workshop', desc: 'A small workshop with a bench under the window.', marks: {${marks}}, cams: {wide: {pos: [0, 1.6, 8], look: [0, 1, 0], fov: 35}, bench: {pos: [0, 1.4, 4], look: [0, 1, 0], fov: 28}}});\n`;

let storyFolders = 0;
/** A folder laid out like a project: a rig with a helper, a piece of art, a set, and files of
 * shared/story/ that belong to no asset. A new one per call, never the Channelverse folder, so no
 * other test sees a story entry. */
const storyFolder = (): string => {
  const dir = path.join(box.root, `story-${++storyFolders}`);
  const files: Record<string, string> = {
    'shared/story/cast/maker.ts': MAKER_SRC,
    'shared/story/cast/maker.apron.ts': 'export const APRON = 1;\n',
    'shared/story/cast/util.ts': 'export const HEIGHT = 170;\n',
    'shared/story/art/crate.ts': CRATE_SRC(),
    'shared/story/art/index.ts': "export {crate} from './crate';\n",
    'shared/story/art/old-crate.ts': 'export const oldCrate = 1;\n',
    'shared/story/sets/workshop.ts': WORKSHOP_SRC(),
    'shared/story/lib/walk.ts': 'export const walk = () => undefined;\n',
  };
  for (const [rel, src] of Object.entries(files)) writeFile(dir, rel, src);
  return dir;
};

const lintPage = (sceneId: string, tsx: string) => lintStory(ts.createSourceFile(`scenes/${sceneId}.tsx`, tsx, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX), {kind: 'scene', file: `scenes/${sceneId}.tsx`});

test('the story adapter finds rigs, art and sets by their files; a helper, the lib folder and names no asset can have are none', () => {
  const dir = storyFolder();
  writeFile(dir, 'shared/story/art/streetLamp.ts', "import {defineArt} from '@story/art';\n\nexport const streetLamp = defineArt({id: 'streetLamp', desc: 'A street lamp.'});\n");
  assert.deepEqual(adapters().map((a) => a.stack), ['math', 'story']);
  assert.equal(adapterOf('story'), storyAdapter);
  assert.deepEqual(
    storyAdapter.roots(diskTree(dir)),
    [
      {id: 'maker', form: 'rig', variant: 'story', file: 'shared/story/cast/maker.ts'},
      {id: 'crate', form: 'art', variant: 'story', file: 'shared/story/art/crate.ts'},
      {id: 'streetLamp', form: 'art', variant: 'story', file: 'shared/story/art/streetLamp.ts'},
      {id: 'workshop', form: 'set', variant: 'story', file: 'shared/story/sets/workshop.ts'},
    ],
    'a helper (maker.apron), the lib folder, util, index and a dashed name are no entries',
  );
  assert.deepEqual(storyAdapter.dirs, ['shared/story/cast', 'shared/story/art', 'shared/story/sets']);
  assert.deepEqual([storyAdapter.forms, storyAdapter.variantsOf('rig'), storyAdapter.variantsOf('set')], [['rig', 'art', 'set'], ['story'], ['story']]);
  assert.ok(storyAdapter.idRe.test('oldWorkshop') && !storyAdapter.idRe.test('old-workshop'));
  assert.deepEqual([storyAdapter.fileOf('maker', 'rig', 'story'), storyAdapter.fileOf('crate', 'art', 'story'), storyAdapter.fileOf('workshop', 'set', 'story')], ['shared/story/cast/maker.ts', 'shared/story/art/crate.ts', 'shared/story/sets/workshop.ts']);
  assert.deepEqual(storyAdapter.filesOf({id: 'maker', form: 'rig', variants: ['story']}), ['shared/story/cast/maker.ts']);
  assert.deepEqual(
    ['shared/story/cast/maker.apron.ts', 'shared/story/cast/util.ts', 'shared/story/lib/walk.ts', 'shared/story/art/old-crate.ts', 'shared/cast/founder.tsx'].map((f) => storyAdapter.ownerOf(f)),
    ['maker', null, null, null, null],
  );
  assert.equal(storyAdapter.allowed('shared/story/cast/maker.ts', 'shared/story/cast/maker.apron.ts'), true);
  assert.equal(storyAdapter.allowed('shared/story/cast/maker.ts', 'shared/story/art/crate.ts'), false, 'another asset is not part of it');
  assert.equal(storyAdapter.allowed('shared/story/cast/maker.ts', 'shared/story/lib/walk.ts'), false, 'nor is what the scenes share');
  assert.deepEqual((['rig', 'art', 'set'] as const).map((f) => storyAdapter.categoryOf(f)), ['characters', 'props', 'sets']);
});

test('a story asset becomes an entry with its form\'s category, its desc and, for a set, its marks and cameras', () => {
  const t = diskTree(storyFolder());
  const {registry, change} = deriveRegistry(t, emptyRegistry(), {at: 'T', cause: 'test'});
  assert.deepEqual(change.added, ['crate', 'maker', 'workshop']);
  const maker = entryOf(registry, 'maker');
  assert.deepEqual(
    [maker.stack, maker.form, maker.category, maker.variants, maker.description, maker.files, maker.kind, 'marks' in maker],
    ['story', 'rig', 'characters', ['story'], 'A maker in a long apron. Raises an arm with arm.', ['shared/story/cast/maker.apron.ts', 'shared/story/cast/maker.ts'], undefined, false],
  );
  const crate = entryOf(registry, 'crate');
  assert.deepEqual([crate.stack, crate.form, crate.category, crate.variants, crate.description, crate.files], ['story', 'art', 'props', ['story'], 'A wooden crate on its own base.', ['shared/story/art/crate.ts']]);
  const workshop = entryOf(registry, 'workshop');
  assert.deepEqual(
    [workshop.stack, workshop.form, workshop.category, workshop.variants, workshop.description, workshop.marks, workshop.cams],
    ['story', 'set', 'sets', ['story'], 'A small workshop with a bench under the window.', ['bench', 'door'], ['wide', 'bench']],
  );
  assert.equal(maker.version, entryClosure(t, maker).version);
  assert.equal(maker.version, versionOf(entryClosure(t, maker).files));
  assert.deepEqual(deriveRegistry(t, registry, {at: 'T2', cause: 'again'}).registry, registry, 'deriving again changes nothing');
});

test('a story entry\'s version follows its own helper and nothing else; an import of the lib folder or another asset leaves it not self-contained', () => {
  const dir = storyFolder();
  const first = deriveRegistry(diskTree(dir), emptyRegistry(), {at: 'T', cause: 'test'}).registry;
  const maker = entryOf(first, 'maker');

  writeFile(dir, 'shared/story/cast/maker.apron.ts', 'export const APRON = 2;\n');
  const second = deriveRegistry(diskTree(dir), first, {at: 'T2', cause: 'apron'});
  assert.deepEqual(second.change.updated, ['maker']);
  assert.notEqual(entryOf(second.registry, 'maker').version, maker.version);

  writeFile(dir, 'shared/story/art/crate.ts', CRATE_SRC('A crate with a broken lid.'));
  writeFile(dir, 'shared/story/lib/walk.ts', 'export const walk = () => null;\n');
  writeFile(dir, 'shared/story/cast/util.ts', 'export const HEIGHT = 180;\n');
  const third = deriveRegistry(diskTree(dir), second.registry, {at: 'T3', cause: 'crate'});
  assert.deepEqual(third.change.updated, ['crate'], 'another asset, the lib folder and a folder-wide file are no part of the maker');

  // A set's marks are what its file says now.
  writeFile(dir, 'shared/story/sets/workshop.ts', WORKSHOP_SRC("bench: [0, 0, 0], door: [3, 0, 1], window: [-2, 0, 0]"));
  const fourth = deriveRegistry(diskTree(dir), third.registry, {at: 'T4', cause: 'window'});
  assert.deepEqual(fourth.change.updated, ['workshop']);
  assert.deepEqual(entryOf(fourth.registry, 'workshop').marks, ['bench', 'door', 'window']);

  assert.deepEqual(entryClosure(diskTree(dir), maker).outside, []);
  writeFile(dir, 'shared/story/cast/porter.ts', "import {defineRig} from '@story/art';\nimport {walk} from '../lib/walk';\nimport {crate} from '../art/crate';\n\nexport const porter = defineRig({id: 'porter', desc: 'A porter with a crate.', params: {walk, crate}});\n");
  const porter = entryClosure(diskTree(dir), {id: 'porter', form: 'rig', stack: 'story'});
  assert.deepEqual(porter.files.map((f) => f.path), ['shared/story/cast/porter.ts'], 'what it may not import is not followed');
  assert.deepEqual(porter.outside, ['shared/story/cast/porter.ts imports ../art/crate', 'shared/story/cast/porter.ts imports ../lib/walk']);
});

test('the page of a story asset is an ordinary story scene: a sheet for a rig or art, the bare set through its first camera', () => {
  const dir = storyFolder();
  const {registry} = deriveRegistry(diskTree(dir), emptyRegistry(), {cause: 'test'});
  const want: Record<string, [sceneId: string, file: string, host: string]> = {
    maker: ['m-maker', 'shared/story/cast/maker', '<StorySheet rigs={[maker]} mode="poses" scene={useScene()} />'],
    crate: ['m-crate', 'shared/story/art/crate', '<StorySheet arts={[crate]} mode="art" scene={useScene()} />'],
    workshop: ['p-workshop', 'shared/story/sets/workshop', '<StoryScene set={workshop} scene={useScene()} direct={still} />'],
  };
  for (const [id, [sceneId, file, host]] of Object.entries(want)) {
    const e = entryOf(registry, id);
    assert.equal(storyAdapter.pageId(e, 'story'), sceneId);
    assert.ok(SCENE_ID_RE.test(sceneId), `${sceneId} is a scene id`);
    const tsx = storyAdapter.pageTsx(e, 'story', fs.readFileSync(path.join(dir, `${file}.ts`), 'utf8'), CANVAS);
    assert.ok(tsx, `${id} has a page`);
    const lines = tsx.split('\n');
    assert.equal(lines[0], `// @scene beat=0 title="${id}" stack=story`);
    const header = parseSceneHeader(tsx);
    assert.ok(header.ok && header.header.stack === 'story' && header.header.title === id);
    assert.equal(lines[1], PAGE_MARKER);
    assert.equal(lines[2], '// A review page, never part of a video.');
    assert.ok(lines.includes(`import {${id}} from '../${file}';`), `${id}: the asset is imported by its own name`);
    assert.ok(lines.includes(`  return ${host};`), `${id}: the component returns its host and nothing else`);
    assert.match(tsx, /^export default function [A-Z]\w*\(\) \{$/m);
    assert.deepEqual(moduleSpecifiers(`scenes/${sceneId}.tsx`, tsx).filter((s) => !importAllowed('story', s)), [`../${file}`], `${id}: every package is one a story scene may import; the one file is the asset's`);
    assert.deepEqual(lintPage(sceneId, tsx), [], `${id}: the page passes the story lint`);
  }
  const set = storyAdapter.pageTsx(entryOf(registry, 'workshop'), 'story', WORKSHOP_SRC(), CANVAS)!;
  assert.match(set, /^const still: Direct = \(\) => \{\};$/m, 'the empty direction is declared at the top of the file');
  assert.match(set, /^import \{StoryScene, type Direct\} from '@story\/scene';$/m);
});

test('a story file that does not export its asset under its own name gets no page; an asset named like the page\'s own names still gets one', () => {
  const rig = {id: 'maker', form: 'rig', stack: 'story'} as VerseEntry;
  const sources = [
    '',
    'export const maker = 1;\n',
    "export const other = defineRig({id: 'maker', desc: 'A maker.'});\n",
    "export const maker = defineArt({id: 'maker', desc: 'A maker.'});\n",
    "const maker = defineRig({id: 'maker', desc: 'A maker.'});\nexport default maker;\n",
  ];
  for (const src of sources) assert.equal(storyAdapter.pageTsx(rig, 'story', src, CANVAS), null, JSON.stringify(src));
  assert.ok(storyAdapter.pageTsx(rig, 'story', "export const maker = (defineRig({id: 'maker', desc: 'A maker.'}) satisfies object);\n", CANVAS), 'a define in parentheses or with a type assertion is still the asset');

  const still = storyAdapter.pageTsx({id: 'still', form: 'set', stack: 'story'} as VerseEntry, 'story', "export const still = defineSet({id: 'still', desc: 'A quiet yard.', marks: {}, cams: {wide: {pos: [0, 1, 6], look: [0, 1, 0], fov: 30}}});\n", CANVAS)!;
  assert.match(still, /^import \{still as shown\} from '\.\.\/shared\/story\/sets\/still';$/m);
  assert.match(still, /<StoryScene set=\{shown\} scene=\{useScene\(\)\} direct=\{still\} \/>/);
  assert.deepEqual(lintPage('p-still', still), []);
  const hook = storyAdapter.pageTsx({id: 'useScene', form: 'art', stack: 'story'} as VerseEntry, 'story', "export const useScene = defineArt({id: 'useScene', desc: 'A sign.'});\n", CANVAS)!;
  assert.match(hook, /^import \{useScene as shown\} from '\.\.\/shared\/story\/art\/useScene';$/m);
  assert.deepEqual(lintPage('m-usescene', hook), []);
});

test('a story file that cannot be read gives no description and no facts, and never throws', () => {
  const broken = {
    read: () => {
      throw new Error('the disk is gone');
    },
    list: () => [],
  };
  const set = {id: 'workshop', form: 'set', stack: 'story'} as VerseEntry;
  assert.deepEqual(storyAdapter.facts(set, broken), {});
  assert.deepEqual(storyAdapter.facts({...set, form: 'rig'}, broken), {}, 'a rig has no facts at all');
  assert.deepEqual(storyAdapter.facts(set, diskTree(path.join(box.root, 'nowhere'))), {}, 'nor does a set whose file is gone');
  const dir = path.join(box.root, `story-${++storyFolders}`);
  writeFile(dir, 'shared/story/sets/workshop.ts', 'export const workshop = 1;\n');
  assert.deepEqual(storyAdapter.facts(set, diskTree(dir)), {marks: [], cams: []}, 'a file that defines no set has no marks and no cameras');
  assert.equal(storyAdapter.describe('shared/story/cast/maker.ts', undefined as never), '');
  assert.equal(storyAdapter.describe('shared/story/cast/maker.ts', '{{{ not a module'), '');
  assert.equal(storyAdapter.describe('shared/story/cast/maker.ts', 'export const maker = 1;\n'), '');
  assert.equal(storyAdapter.describe('shared/story/lib/walk.ts', "export const walk = defineRig({id: 'walk', desc: 'A walk.'});\n"), '', 'a file that is no asset describes nothing');
});

test('the pages of story entries are written as m-<id> and p-<id> scenes, and go with their files', async () => {
  const dir = storyFolder();
  const {registry} = deriveRegistry(diskTree(dir), emptyRegistry(), {cause: 'test'});
  assert.deepEqual(writePages(dir, registry, CANVAS).written.sort(), ['m-crate', 'm-maker', 'p-workshop']);
  assert.match(fs.readFileSync(path.join(dir, 'scenes/m-maker.tsx'), 'utf8'), /<StorySheet rigs=\{\[maker\]\} mode="poses" scene=\{useScene\(\)\} \/>/);
  assert.match(fs.readFileSync(path.join(dir, 'scenes/p-workshop.tsx'), 'utf8'), /<StoryScene set=\{workshop\} scene=\{useScene\(\)\} direct=\{still\} \/>/);
  assert.deepEqual(pagesOf(entryOf(registry, 'maker')), [{sceneId: 'm-maker', variant: 'story'}]);
  assert.deepEqual(writePages(dir, registry, CANVAS), {written: [], removed: []});

  fs.rmSync(path.join(dir, 'shared/story/art/crate.ts'));
  const gone = deriveRegistry(diskTree(dir), registry, {cause: 'crate deleted'});
  assert.deepEqual(gone.change.missing, ['crate']);
  assert.deepEqual(writePages(dir, gone.registry, CANVAS), {written: [], removed: ['m-crate']});

  // A camelCase id gives a page id with capitals: a valid scene id, and its stale page is removed too.
  const {SCENE_ID_RE} = await import('../shared/types');
  assert.ok(SCENE_ID_RE.test('m-oilLamp') && SCENE_ID_RE.test('p-oldWorkshop'));
  assert.ok(!SCENE_ID_RE.test('Lamp') && !SCENE_ID_RE.test('m_lamp'), 'a scene id still starts in lower case and has no other characters');
  fs.writeFileSync(path.join(dir, 'scenes/p-oldWorkshop.tsx'), `import React from 'react';\n${PAGE_MARKER}\n`);
  assert.deepEqual(writePages(dir, gone.registry, CANVAS), {written: [], removed: ['p-oldWorkshop']});
});
