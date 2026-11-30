// What a build takes from the Channelverse: the reuse mark on a cast member or place (checked
// against the pin, stamped with the version to copy), copying what is reused into the project
// with what the project remembers of it, the anchors of a reused place, and the identity check
// while a build is under way.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {StackId, Treatment, VerseEntry} from '../shared/types';
import {comp, makeProject, verseSandbox, writeFile} from './fixtures/verse';

const box = verseSandbox('reuse-test');
const {castWithReuse, copyReused, decide, placeReuse, REMEMBERED_REL, reuseVerseOf, verseIdentity} = await import('../server/build/reuse');
const {diskTree} = await import('../server/build/closure');
const {entryClosure} = await import('../server/verse/adapters');
const {verseTree} = await import('../server/verse/registry');
const {BASE_REL, readBase} = await import('../server/verse/writeback');
const {treatmentSchema, validateTreatment} = await import('../server/build/story');
const {writePlaceAnchors, PLACES_SCHEMA} = await import('../server/build/places');
const {identityDiagnostics} = await import('../server/check');

test.after(() => box.cleanup());

const T = '2026-01-01T00:00:00.000Z';
const base = (e: Pick<VerseEntry, 'id' | 'category' | 'stack' | 'form'> & Partial<VerseEntry>): VerseEntry => ({variants: ['2d'], description: `the ${e.id}`, version: '', files: [], status: 'active', createdIn: 'verse', createdAt: T, updatedAt: T, history: [], ...e});
const STREET = {id: 'high-street', dimension: '2d' as const, description: 'A row of shops', meaning: 'the market', extent: {x0: 0, x1: 3840, groundY: 860}, anchors: [{name: 'shop-door', at: [1300, 860]}]};

/** A Channelverse folder with the given files and entries, each entry's version its files' hash. */
const channelverse = (name: string, files: Record<string, string>, entries: VerseEntry[]) => {
  const dir = path.join(box.root, name);
  for (const [rel, src] of Object.entries(files)) writeFile(dir, rel, src);
  const tree = diskTree(dir);
  const full = entries.map((e) => ({...e, version: entryClosure(tree, e).version}));
  return verseTree(dir, {version: 1, entries: full}, tree);
};

const FOUNDER = comp('Founder', "import {COAT} from './founder.look';\n");
const LOOK = 'export const COAT = 1;\n';
const STREET_TSX = comp('HighStreet', "import {HIGH_STREET} from './high-street.anchors';\n");
const STREET_ANCHORS = '// the Channelverse copy\nexport const HIGH_STREET = {} as const;\n';
const verse = channelverse('cv', {'shared/cast/founder.tsx': FOUNDER, 'shared/cast/founder.look.ts': LOOK, 'shared/world/high-street.tsx': STREET_TSX, 'shared/world/high-street.anchors.ts': STREET_ANCHORS}, [
  base({id: 'founder', category: 'characters', stack: 'math', form: 'member', kind: 'figure'}),
  base({id: 'high-street', category: 'sets', stack: 'math', form: 'place', place: STREET}),
]);
const founder = verse.byId.get('founder')!;
const street = verse.byId.get('high-street')!;

// ---------------------------------------------------------------- the mark

test('a reuse mark is kept only for a pinned entry of the same stack and kind, and stamps its version', () => {
  const errors: [string, string][] = [];
  const error = (m: string, p: string) => errors.push([m, p]);
  const lookup = {byId: verse.byId, taken: new Set(['founder', 'high-street', 'old-lamp', 'half-done']), info: {leftOut: ['half-done']}};
  const kept = castWithReuse({id: 'founder', kind: 'crowd', description: 'my own words', meaning: 'the maker', stack: 'math'}, true, 0, lookup, error);
  assert.equal(errors.length, 0, errors.join(' | '));
  assert.deepEqual(kept.from, {id: 'founder', version: founder.version});
  assert.equal(kept.reuse, true);
  assert.equal(kept.kind, 'figure', 'a reused member is the kind the Channelverse says');
  assert.equal(kept.description, 'the founder', 'and looks as the Channelverse describes it');

  const refused = (id: string, kind: 'prop' | 'figure', stack: 'math' | 'story' = 'math', l: Parameters<typeof decide>[5] = lookup) => {
    errors.length = 0;
    const d = decide('cast', id, true, stack, kind, l, '/cast/3', error);
    assert.equal(d.from, undefined);
    return errors.map(([m, p]) => `${p} ${m}`);
  };
  assert.deepEqual(refused('nobody', 'prop'), ['/cast/3/reuse nobody cannot be reused: not in the Channelverse']);
  assert.deepEqual(refused('old-lamp', 'prop'), ['/cast/3/reuse old-lamp cannot be reused: retired']);
  assert.deepEqual(refused('half-done', 'prop'), ['/cast/3/reuse half-done cannot be reused: its files are missing']);
  assert.deepEqual(refused('founder', 'prop'), ['/cast/3/reuse founder cannot be reused: it is a character, not a prop']);
  assert.deepEqual(refused('founder', 'figure', 'story'), ['/cast/3/reuse founder cannot be reused: it belongs to the math stack']);
  assert.deepEqual(refused('founder', 'figure', 'math', null), ['/cast/3/reuse founder cannot be reused: not in the Channelverse'], 'without a pin nothing can be reused');
});

test('an entry not marked must not take an id the Channelverse holds, unless the project already shares it', () => {
  const errors: string[] = [];
  const lookup = {byId: verse.byId, taken: new Set(['founder', 'old-lamp'])};
  decide('cast', 'founder', undefined, 'math', 'figure', lookup, '/cast/0', (m, p) => errors.push(`${p} ${m}`));
  decide('cast', 'old-lamp', undefined, 'math', 'prop', lookup, '/cast/1', (m, p) => errors.push(`${p} ${m}`));
  decide('cast', 'lamp', undefined, 'math', 'prop', lookup, '/cast/2', (m, p) => errors.push(`${p} ${m}`));
  assert.deepEqual(errors, [
    '/cast/0/id founder is in the Channelverse: mark it reuse: true to take it as it is, or choose another id',
    '/cast/1/id old-lamp is taken in the Channelverse and cannot be reused in this video: choose another id',
  ]);
  errors.length = 0;
  decide('cast', 'founder', undefined, 'math', 'figure', {...lookup, own: new Set(['founder'])}, '/cast/0', (m, p) => errors.push(`${p} ${m}`));
  assert.deepEqual(errors, [], 'what this project gave the Channelverse stays its own under its id');
});

test('a reused place takes its geometry from the Channelverse: a math place whole, a story set with its marks', () => {
  const errors: string[] = [];
  const error = (m: string) => errors.push(m);
  const p = placeReuse({id: 'high-street', meaning: ''}, true, 'math', 0, verse, error)!;
  assert.deepEqual(errors, []);
  assert.deepEqual({extent: p.extent, anchors: p.anchors, dimension: p.dimension, from: p.from, stack: p.stack}, {extent: STREET.extent, anchors: STREET.anchors, dimension: '2d', from: {id: 'high-street', version: street.version}, stack: 'math'});
  assert.equal(p.meaning, 'the market', 'the Channelverse meaning when the treatment gives none');

  const set = base({id: 'oldWorkshop', category: 'sets', stack: 'story', form: 'set', variants: ['story'], version: 'v1', marks: ['bench', 'frontDoor'], cams: ['wide']});
  const s = placeReuse({id: 'oldWorkshop', meaning: 'the craft'}, true, 'story', 1, {byId: new Map([['oldWorkshop', set]])}, error)!;
  assert.deepEqual(errors, []);
  assert.deepEqual({dimension: s.dimension, anchors: s.anchors.map((a) => a.name), stack: s.stack, from: s.from, meaning: s.meaning}, {dimension: '3d', anchors: ['bench', 'frontDoor'], stack: 'story', from: {id: 'oldWorkshop', version: 'v1'}, meaning: 'the craft'});
  assert.equal(placeReuse({id: 'oldWorkshop'}, true, 'story', 1, {byId: new Map([['oldWorkshop', {...set, form: 'art' as const, category: 'props'}]])}, error), null);
  assert.deepEqual(errors, ['oldWorkshop cannot be reused: it is a prop, not a set']);
});

test('the director may mark reuse on cast members and places; a validated treatment carries the stamp', () => {
  const schema = treatmentSchema(['math']);
  assert.deepEqual(schema.properties.cast.items.properties.reuse, {type: 'boolean', enum: [true], description: PLACES_SCHEMA.items.properties.reuse.description});
  assert.ok(PLACES_SCHEMA.items.properties.reuse, 'and on places');
  const scene = (n: number) => ({title: `Scene ${n}`, narration: `Scene number ${n} happens here`, point: 'p', idea: 'i', register: 'graphic', registerWhy: 'w', transitionIn: n === 1 ? 'fade' : 'cut', dimension: '2d'});
  const raw = {
    title: 'A video',
    thesis: 'A thesis',
    palette: [],
    world: {setting: 'A town', metaphor: 'A market', rules: [], places: [{id: 'high-street', dimension: '2d', description: '', meaning: '', extent: {}, anchors: [], reuse: true}]},
    cast: [{id: 'founder', kind: 'figure', description: '', meaning: 'the maker', reuse: true}, {id: 'lamp', kind: 'prop', description: 'a lamp', meaning: 'the way'}],
    acts: [{id: 'a1', title: 'One', purpose: 'p', register: 'graphic', scenes: [1, 2]}],
    setPieces: [{scene: 1, idea: 'i', why: 'w'}, {scene: 2, idea: 'i', why: 'w'}],
    scenes: [scene(1), scene(2)],
  };
  const channel: {type: 'explainer'; stacks: StackId[]} = {type: 'explainer', stacks: ['math']};
  const v = validateTreatment(raw, null, undefined, '2d', {channel, verse: {byId: verse.byId, taken: new Set(['founder', 'high-street'])}});
  assert.deepEqual(v.fatal, []);
  assert.deepEqual(v.treatment!.cast.map((c) => [c.id, c.from?.version ?? null]), [['founder', founder.version], ['lamp', null]]);
  assert.deepEqual(v.treatment!.world.places[0].extent, STREET.extent, 'the empty extent of a reused place is never validated');
  const none = validateTreatment(raw, null, undefined, '2d', {channel});
  assert.ok(none.fatal.includes('founder cannot be reused: not in the Channelverse'), none.fatal.join(' | '));
});

// ---------------------------------------------------------------- copying

const treatmentWith = (cast: Treatment['cast'], places: Treatment['world']['places']): Treatment => ({title: 't', mode: 'auto', visuals: '2d', thesis: 't', world: {setting: 's', metaphor: 'm', rules: [], places}, cast, palette: [], acts: [], setPieces: [], scenes: []}) as Treatment;
const reusedT = treatmentWith([{id: 'founder', kind: 'figure', description: '', meaning: '', reuse: true, from: {id: 'founder', version: founder.version}}], [{...STREET, reuse: true, from: {id: 'high-street', version: street.version}}]);

test('copying takes every file of a reused entry from the pin, puts back a changed copy and remembers what it took', () => {
  const dir = makeProject(box.projects, 'copy-test-0001', {'shared/cast/founder.tsx': 'changed here\n'});
  const out = copyReused(dir, reusedT, verse);
  assert.deepEqual(out.files, ['shared/cast/founder.look.ts', 'shared/cast/founder.tsx', 'shared/world/high-street.anchors.ts', 'shared/world/high-street.tsx']);
  assert.deepEqual(out.restored, ['shared/cast/founder.tsx']);
  assert.deepEqual([...out.members], [['founder', new Set(['2d'])]]);
  assert.deepEqual([...out.places], ['high-street']);
  assert.equal(fs.readFileSync(path.join(dir, 'shared/cast/founder.tsx'), 'utf8'), FOUNDER);
  assert.equal(REMEMBERED_REL, BASE_REL);
  const remembered = readBase(dir);
  assert.deepEqual(remembered.reused, ['founder', 'high-street']);
  assert.deepEqual(Object.keys(remembered.files).sort(), out.files);

  // A reused place came with its anchors: the treatment's numbers are not written over them.
  writePlaceAnchors(dir, reusedT.world.places);
  assert.equal(fs.readFileSync(path.join(dir, 'shared/world/high-street.anchors.ts'), 'utf8'), STREET_ANCHORS);
  assert.deepEqual(copyReused(dir, treatmentWith([], []), null).files, [], 'nothing reused: nothing to copy, and no pin needed');
});

test('an entry that cannot be copied as the treatment names it stops the stage', () => {
  const dir = makeProject(box.projects, 'copy-test-0002');
  assert.throws(() => copyReused(dir, reusedT, null), /this build has no copy of it/);
  const stale = treatmentWith([{id: 'founder', kind: 'figure', description: '', meaning: '', reuse: true, from: {id: 'founder', version: 'not-it'}}], []);
  assert.throws(() => copyReused(dir, stale, verse), /"founder" cannot be taken from the Channelverse: its files are not the version the treatment names/);
  assert.equal(fs.existsSync(path.join(dir, 'shared/cast/founder.tsx')), false, 'nothing is written when an entry fails');
});

// ---------------------------------------------------------------- identity

test('while a build is under way a changed copy is reported; a variant the video adds beside it is not', () => {
  const dir = makeProject(box.projects, 'identity-test-0001', {}, {mode: 'auto', build: {state: 'running'}});
  fs.writeFileSync(path.join(dir, 'treatment.json'), JSON.stringify(reusedT));
  copyReused(dir, reusedT, verse);
  const entries = [...reusedT.cast, ...reusedT.world.places];
  assert.deepEqual(verseIdentity(dir, entries, verse), []);
  writeFile(dir, 'shared/cast/founder.3d.tsx', comp('Founder3D'));
  assert.deepEqual(verseIdentity(dir, entries, verse), [], 'a 3D variant of its own beside the copy');
  writeFile(dir, 'shared/cast/founder.look.ts', 'export const COAT = 2;\n');
  const problems = verseIdentity(dir, entries, verse);
  assert.deepEqual(problems.map((p) => [p.id, p.file]), [['founder', 'shared/cast/founder.look.ts']]);
  assert.match(problems[0].message, /^verse-identity: "founder" is taken from the Channelverse as it is/);

  // The check asks the project's own pin; there is none here, so nothing is compared (and it says so).
  assert.deepEqual(identityDiagnostics(dir), []);
  const pinDir = path.join(dir, '.studio/verse-pin');
  for (const [rel, data] of [...entryClosure(verse.tree, founder).bytes, ...entryClosure(verse.tree, street).bytes]) writeFile(pinDir, rel, data.toString('utf8'));
  writeFile(pinDir, 'registry.json', JSON.stringify(verse.registry));
  writeFile(pinDir, 'pin.json', JSON.stringify({at: T, mode: 'start', entries: ['founder', 'high-street'], leftOut: [], taken: ['founder', 'high-street']}));
  assert.deepEqual(identityDiagnostics(dir).map((d) => [d.rule, d.file]), [['verse-identity', 'shared/cast/founder.look.ts']]);
  assert.equal(reuseVerseOf(dir, null), null);

  const done = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({...done, build: {state: 'done'}}));
  assert.deepEqual(identityDiagnostics(dir), [], 'once the build is done the copies are the project\'s to change');
});
