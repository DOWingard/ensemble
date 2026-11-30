// What a Save gives the Channelverse: new assets, new versions of the ones a video changed, what
// stays the video's own and why, what a project remembers of the Channelverse, and that the Save
// stands whatever becomes of the write-back.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {Project, VerseEntry, VerseRegistry} from '../shared/types';
import {anchors, comp, makeProject, verseSandbox, writeFile} from './fixtures/verse';

// The configuration is read when the server modules load, so the sandbox is set up first.
const box = verseSandbox('verse-save-test');
const store = await import('../server/projects/store');
const {ensureHistory, lastEntry, nextUndo} = await import('../server/history');
const {diskTree, memberClosure, placeClosure} = await import('../server/build/closure');
const {readRegistry, verseTree} = await import('../server/verse/registry');
const {registerVerseBusy, undoVerse, verseView} = await import('../server/verse/sync');
const {BASE_REL, OUTBOX_REL, candidatesOf, drainOutboxes, planWriteBack, readBase, restoreBase, verseSaveText, writeBackOnSave} = await import('../server/verse/writeback');

test.after(() => box.cleanup());

const verse = box.verse;
const SAVED_BASE_REL = '.studio/saved-verse-base.json';
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const UTIL = 'export const HEIGHT = 300;\n';
const LOOK = 'export const COAT = 1;\n';
const FOUNDER = comp('Founder', "import {COAT} from './founder.look';\n");
const DESK = comp('Desk');
const STREET_ANCHORS = anchors('HIGH_STREET');
const STREET = comp('HighStreet', "import {HIGH_STREET} from './high-street.anchors';\n");
const street = {id: 'high-street', dimension: '2d', description: 'A row of shops', meaning: 'the market', extent: {x0: 0, x1: 3840, groundY: 860}, anchors: [{name: 'shop-door', at: [1300, 860]}]};
const cast = (id: string, kind: string, extra: Record<string, unknown> = {}) => ({id, kind, description: `a ${id}`, meaning: `what the ${id} stands for`, ...extra});

/** A saved project with the given files; with a treatment when `t` is given (a built video),
 * without one otherwise (a video made by hand). */
const project = async (id: string, name: string, t: {cast?: unknown[]; places?: unknown[]} | null, files: Record<string, string>, extra: Partial<Project> = {}) => {
  const dir = makeProject(box.projects, id, files, {name, mode: t ? 'auto' : 'quantitative', ...extra});
  if (t) fs.writeFileSync(path.join(dir, 'treatment.json'), JSON.stringify({title: name, cast: t.cast ?? [], world: {places: t.places ?? []}, acts: [], scenes: []}));
  await ensureHistory(dir);
  return dir;
};
const dirOf = (id: string) => path.join(box.projects, id);
const entry = (id: string): VerseEntry | undefined => readRegistry(verse).entries.find((e) => e.id === id);
const inVerse = (rel: string) => (box.exists(rel) ? box.read(rel) : null);
const causes = (id: string) => entry(id)!.history.map((h) => h.cause);
const outbox = (id: string) => path.join(dirOf(id), OUTBOX_REL);
const NOTHING = {added: [], updated: [], replaced: [], skipped: []};

/** The warnings and errors the server writes while `fn` runs. */
const captured = async (fn: () => Promise<unknown>): Promise<{level: string; context: string; message: string}[]> => {
  const lines: string[] = [];
  const write = process.stderr.write;
  const out = process.stdout.write;
  const grab = ((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  process.stderr.write = grab;
  process.stdout.write = grab;
  try {
    await fn();
  } finally {
    process.stderr.write = write;
    process.stdout.write = out;
  }
  return lines.join('').split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
};

// ---------------------------------------------------------------- the plan, on its own

const mem = (files: Record<string, string>) => ({
  read: (rel: string) => (rel in files ? Buffer.from(files[rel]) : null),
  list: (dir: string) => Object.keys(files).filter((f) => path.posix.dirname(f) === dir).map((f) => path.posix.basename(f)).sort(),
});

test('a file is written when it is new or was changed here, left alone when it changed only there, and never replaced on a guess', () => {
  const A = comp('Lamp', '', 'first');
  const B = comp('Lamp', '', 'second');
  const C = comp('Lamp', '', 'third');
  const registry = (ids: string[]) => ({version: 1 as const, entries: ids.map((id) => ({id, category: 'props', stack: 'math', form: 'member' as const, kind: 'prop' as const, variants: ['2d'], description: '', version: 'v', files: [], status: 'active' as const, createdIn: 'verse', createdAt: 'T', updatedAt: 'T', history: []}))});
  const plan = (here: string, there: string | null, base: string | null, known = there !== null) => {
    const files: Record<string, string> = there === null ? {} : {'shared/cast/lamp.tsx': there};
    const v = verseTree('/nowhere', registry(known ? ['lamp'] : []) as VerseRegistry, mem(files));
    const [item] = planWriteBack(candidatesOf(mem({'shared/cast/lamp.tsx': here}), null), v, {version: 1, files: base === null ? {} : {'shared/cast/lamp.tsx': sha(base)}, reused: [], shared: []});
    return [item.verdict, item.writes.length, item.replaced, item.reason];
  };
  assert.deepEqual(plan(A, null, null), ['add', 1, false, null], 'not there: added');
  assert.deepEqual(plan(A, A, null), ['none', 0, false, null], 'the same there: nothing to do, whatever is remembered');
  assert.deepEqual(plan(A, A, B), ['none', 0, false, null]);
  assert.deepEqual(plan(B, A, A), ['update', 1, false, null], 'changed here since they agreed: the Channelverse follows');
  assert.deepEqual(plan(A, B, A), ['none', 0, false, null], 'changed there only: the video keeps what it has and the Channelverse what it has');
  assert.deepEqual(plan(B, C, A), ['update', 1, true, null], 'changed in both: the save wins, and says it replaced something');
  assert.deepEqual(plan(A, B, null), ['skipped', 0, false, 'shared/cast/lamp.tsx differs from the Channelverse file of the same name'], 'nothing remembered: two things of one name');
  assert.deepEqual(plan(A, A, null, false), ['add', 0, false, null], 'the file is there and the entry is not: the entry is added');
});

test('a candidate is what the files stand for, described by the treatment when there is one', () => {
  const files = {
    'shared/cast/util.tsx': UTIL,
    'shared/cast/index.ts': "export {Founder} from './founder';\n",
    'shared/cast/founder.tsx': FOUNDER,
    'shared/cast/founder.3d.tsx': comp('Founder3D'),
    'shared/cast/founder.look.ts': LOOK,
    'shared/cast/crate.tsx': comp('Crate', '', 'A wooden crate. Stackable.'),
    'shared/world/high-street.tsx': STREET,
    'shared/world/high-street.anchors.ts': STREET_ANCHORS,
    'shared/world/yard.tsx': comp('Yard'),
    'shared/world/yard.anchors.ts': anchors('YARD'),
  };
  const found = candidatesOf(mem(files), {cast: [cast('founder', 'figure'), cast('nobody', 'prop')], world: {places: [{...street, reuse: true, from: {id: 'high-street', version: 'x'}}]}});
  assert.deepEqual(found.map((c) => [c.id, c.form, c.category, c.kind, c.variants, c.description]), [
    ['crate', 'member', 'props', 'prop', ['2d'], 'Crate.'],
    ['founder', 'member', 'characters', 'figure', ['2d', '3d'], 'a founder'],
    ['high-street', 'place', 'sets', undefined, ['2d'], 'A row of shops'],
  ], 'what the folder shares is no asset, a name with no file is none, and a place with no geometry on record is left out');
  assert.deepEqual(found[2].place, street, 'a place carries its geometry, and not where this video took it from');
  assert.deepEqual(found[1].closure.files.map((f) => f.path), ['shared/cast/founder.3d.tsx', 'shared/cast/founder.look.ts', 'shared/cast/founder.tsx']);
  assert.deepEqual(candidatesOf(mem(files), null).map((c) => c.id), ['crate', 'founder'], 'with no treatment, the files alone say what there is');
  assert.deepEqual(candidatesOf(mem(files), 'not a treatment').map((c) => c.id), ['crate', 'founder']);
});

// ---------------------------------------------------------------- a save

test('a Save adds what the video made, with every file it is made of and nothing of the video itself', async () => {
  const dir = await project('first-video-ab12', 'The first video', {cast: [cast('founder', 'figure'), cast('desk', 'prop'), cast('unbuilt', 'prop')], places: [street]}, {
    'shared/cast/util.tsx': UTIL,
    'shared/cast/founder.tsx': FOUNDER,
    'shared/cast/founder.look.ts': LOOK,
    'shared/cast/desk.tsx': DESK,
    'shared/cast/index.ts': "export {Founder} from './founder';\n",
    'shared/palette.ts': "export const FOUNDER = '#123456';\n",
    'shared/world/high-street.anchors.ts': STREET_ANCHORS,
    'shared/world/high-street.tsx': STREET,
  });
  const out = await store.saveProject('first-video-ab12');
  assert.deepEqual(out.verse, {...NOTHING, added: ['desk', 'founder', 'high-street']});
  assert.deepEqual(verseSaveText(out.verse), {level: 'info', text: 'Channelverse: added desk, founder, high-street.'});

  const founder = entry('founder')!;
  assert.equal(founder.version, memberClosure(diskTree(dir), 'founder').version, 'the version is the one the video holds');
  assert.deepEqual({...founder, createdAt: '', updatedAt: '', history: founder.history.map((h) => ({version: h.version, cause: h.cause}))}, {
    id: 'founder',
    category: 'characters',
    stack: 'math',
    form: 'member',
    kind: 'figure',
    variants: ['2d'],
    description: 'a founder',
    version: founder.version,
    files: ['shared/cast/founder.look.ts', 'shared/cast/founder.tsx'],
    status: 'active',
    createdIn: 'first-video-ab12',
    createdAt: '',
    updatedAt: '',
    history: [{version: founder.version, cause: 'added from "The first video"'}],
  });
  assert.equal(entry('unbuilt'), undefined, 'a member the treatment names and nobody built is nothing to add');
  const place = entry('high-street')!;
  assert.deepEqual([place.form, place.category, place.kind, place.createdIn, place.description, place.version], ['place', 'sets', undefined, 'first-video-ab12', 'A row of shops', placeClosure(diskTree(dir), {id: 'high-street', dimension: '2d'}).version]);
  assert.deepEqual(place.place, street);

  // The files of each asset, and only those.
  assert.equal(inVerse('shared/cast/founder.tsx'), FOUNDER);
  assert.equal(inVerse('shared/cast/founder.look.ts'), LOOK, 'the helper of the founder came with it');
  assert.equal(inVerse('shared/cast/desk.tsx'), DESK);
  assert.equal(inVerse('shared/world/high-street.tsx'), STREET);
  assert.equal(inVerse('shared/world/high-street.anchors.ts'), STREET_ANCHORS);
  assert.equal(inVerse('shared/palette.ts'), null, 'nothing of the video itself');
  assert.equal(inVerse('shared/cast/util.tsx'), null, 'and nothing its whole folder shares');
  assert.equal(inVerse('shared/cast/index.ts'), null);
  assert.ok(box.exists('scenes/m-founder.tsx') && box.exists('scenes/m-desk.tsx') && box.exists('scenes/p-high-street.tsx'), 'each has its page at once');

  // One step of the Channelverse's history, and the project's record of what was agreed.
  assert.equal((await nextUndo(verse))?.subject, 'save from "The first video": added desk, founder, high-street');
  const base = readBase(dir);
  assert.deepEqual(base.files, {
    'shared/cast/desk.tsx': sha(DESK),
    'shared/cast/founder.look.ts': sha(LOOK),
    'shared/cast/founder.tsx': sha(FOUNDER),
    'shared/world/high-street.anchors.ts': sha(STREET_ANCHORS),
    'shared/world/high-street.tsx': sha(STREET),
  });
  assert.deepEqual([base.reused, base.shared], [[], ['desk', 'founder', 'high-street']]);
  assert.equal(fs.readFileSync(path.join(dir, BASE_REL), 'utf8'), fs.readFileSync(path.join(dir, SAVED_BASE_REL), 'utf8'), 'kept with the save as well');
  assert.deepEqual((await verseView()).cards.find((c) => c.id === 'founder')!.uses, [{projectId: 'first-video-ab12', name: 'The first video'}]);

  // Saving again gives nothing more.
  const n = await lastEntry(verse);
  assert.equal((await store.saveProject('first-video-ab12')).verse, null);
  assert.equal(await lastEntry(verse), n);
  assert.equal(entry('founder')!.history.length, 1);
});

test('a video made by hand gives what its files stand for; a place with no geometry on record stays behind', async () => {
  await project('by-hand-cd34', 'Made by hand', null, {
    'shared/cast/lamp.tsx': comp('Lamp', '', 'A desk lamp with a green shade.'),
    'shared/world/yard.tsx': comp('Yard', "import {YARD} from './yard.anchors';\n"),
    'shared/world/yard.anchors.ts': anchors('YARD'),
  });
  const out = await store.saveProject('by-hand-cd34');
  assert.deepEqual(out.verse, {...NOTHING, added: ['lamp']});
  const lamp = entry('lamp')!;
  assert.deepEqual([lamp.category, lamp.kind, lamp.description, lamp.createdIn], ['props', 'prop', 'Lamp.', 'by-hand-cd34']);
  assert.equal(entry('yard'), undefined);
  assert.equal(inVerse('shared/world/yard.tsx'), null);
});

test('a video that changed what it shares gives the Channelverse a new version, with a line that says where it came from', async () => {
  // A second video holds the founder as the Channelverse has it.
  const dir = await project('second-video-ef56', 'The second video', {cast: [cast('founder', 'prop', {description: 'somebody else entirely'})]}, {
    'shared/cast/founder.tsx': FOUNDER,
    'shared/cast/founder.look.ts': LOOK,
  });
  const v1 = entry('founder')!.version;
  const n = await lastEntry(verse);
  assert.equal((await store.saveProject('second-video-ef56')).verse, null, 'the same files: nothing to give');
  assert.equal(await lastEntry(verse), n);
  assert.deepEqual(readBase(dir).shared, ['founder'], 'and from here the two share it');
  assert.deepEqual((await verseView()).cards.find((c) => c.id === 'founder')!.uses.map((u) => u.projectId).sort(), ['first-video-ab12', 'second-video-ef56']);

  // It changes a helper of the founder: the Channelverse's founder is that one from now on.
  const LOOK2 = 'export const COAT = 2;\n';
  writeFile(dir, 'shared/cast/founder.look.ts', LOOK2);
  const out = await store.saveProject('second-video-ef56');
  assert.deepEqual(out.verse, {...NOTHING, updated: ['founder']});
  assert.deepEqual(verseSaveText(out.verse), {level: 'info', text: 'Channelverse: updated founder.'});
  assert.equal(inVerse('shared/cast/founder.look.ts'), LOOK2);
  const founder = entry('founder')!;
  assert.notEqual(founder.version, v1);
  assert.equal(founder.version, memberClosure(diskTree(dir), 'founder').version);
  assert.deepEqual(causes('founder'), ['added from "The first video"', 'updated from "The second video"']);
  assert.deepEqual([founder.kind, founder.category, founder.description, founder.createdIn], ['figure', 'characters', 'a founder', 'first-video-ab12'], 'what the Channelverse says about it is not this video\'s to change');
  assert.equal((await nextUndo(verse))?.subject, 'save from "The second video": updated founder');
  assert.equal(readBase(dir).files['shared/cast/founder.look.ts'], sha(LOOK2));

  // A variant it adds is part of the same entry.
  const FOUNDER_3D = comp('Founder3D', "import {COAT} from './founder.look';\n");
  writeFile(dir, 'shared/cast/founder.3d.tsx', FOUNDER_3D);
  assert.deepEqual((await store.saveProject('second-video-ef56')).verse, {...NOTHING, updated: ['founder']});
  assert.deepEqual(entry('founder')!.variants, ['2d', '3d']);
  assert.equal(inVerse('shared/cast/founder.3d.tsx'), FOUNDER_3D);
  assert.ok(box.exists('scenes/m-founder-3d.tsx'));
  assert.equal(causes('founder').length, 3);
});

test('what changed only in the Channelverse is left alone; when both changed, the later Save wins and says what it replaced', async () => {
  // The first video still holds the founder as it gave it; the Channelverse has moved on.
  const dir = dirOf('first-video-ab12');
  const there = inVerse('shared/cast/founder.look.ts');
  const n = await lastEntry(verse);
  assert.equal((await store.saveProject('first-video-ab12')).verse, null);
  assert.equal(inVerse('shared/cast/founder.look.ts'), there, 'a Save never takes the Channelverse back to what a video still holds');
  assert.equal(await lastEntry(verse), n);
  assert.equal(readBase(dir).files['shared/cast/founder.look.ts'], sha(LOOK), 'the video remembers what it agreed on, not what the Channelverse became');

  // Now it changes the founder too.
  const TALLER = comp('Founder', "import {COAT} from './founder.look';\n", 'taller');
  writeFile(dir, 'shared/cast/founder.tsx', TALLER);
  const out = await store.saveProject('first-video-ab12');
  assert.deepEqual(out.verse, {...NOTHING, updated: ['founder'], replaced: [{id: 'founder', was: 'The second video'}]});
  assert.deepEqual(verseSaveText(out.verse), {level: 'warn', text: 'Channelverse: updated founder; founder replaced the version from "The second video".'});
  assert.equal(inVerse('shared/cast/founder.tsx'), TALLER);
  assert.equal(inVerse('shared/cast/founder.look.ts'), LOOK, 'the asset is written as a whole: no mix of two versions of it');
  assert.ok(inVerse('shared/cast/founder.3d.tsx'), 'and nothing is ever deleted there');
  assert.equal(causes('founder').at(-1), 'updated from "The first video" (replaced the version from "The second video")');

  // The creator can take the Save's step back in the Channelverse.
  assert.equal(await undoVerse(), 'save from "The first video": updated founder');
  assert.equal(inVerse('shared/cast/founder.look.ts'), there);
  assert.equal(causes('founder').at(-1), 'updated from "The second video"');
});

test('what cannot move stays in the video, and the Save says why', async () => {
  const before = box.read('registry.json');
  await project('fourth-video-gh78', 'The fourth video', {cast: [cast('banner', 'prop'), cast('rival', 'figure'), cast('high-street', 'set'), cast('desk', 'prop'), cast('kettle', 'prop')]}, {
    'shared/palette.ts': "export const BRAND = '#ff0000';\n",
    'shared/cast/util.tsx': UTIL,
    'shared/cast/banner.tsx': comp('Banner', "import {BRAND} from '../palette';\n"),
    'shared/cast/rival.tsx': comp('Rival', "import {HEIGHT} from './util';\n"),
    'shared/cast/high-street.tsx': comp('HighStreet'),
    'shared/cast/desk.tsx': comp('Desk', '', 'with a lamp'),
    'shared/cast/kettle.tsx': comp('Kettle'),
  });
  const out = await store.saveProject('fourth-video-gh78');
  assert.deepEqual(out.verse, {
    ...NOTHING,
    added: ['kettle'],
    skipped: [
      {id: 'banner', reason: 'imports ../palette, which is not part of it'},
      {id: 'desk', reason: 'shared/cast/desk.tsx differs from the Channelverse file of the same name'},
      {id: 'high-street', reason: 'the Channelverse has another high-street (set)'},
      {id: 'rival', reason: 'imports ./util, which is not part of it'},
    ],
  });
  const line = verseSaveText(out.verse)!;
  assert.equal(line.level, 'warn');
  assert.match(line.text, /^Channelverse: added kettle; banner stays in this video \(imports \.\.\/palette, which is not part of it\); desk stays in this video /);
  assert.equal(inVerse('shared/cast/desk.tsx'), DESK, 'the Channelverse\'s desk is untouched');
  assert.equal(inVerse('shared/cast/banner.tsx'), null, 'not one file of an asset that stays behind is copied');
  assert.equal(inVerse('shared/cast/rival.tsx'), null);
  assert.equal(inVerse('shared/cast/high-street.tsx'), null);
  assert.equal(entry('high-street')!.form, 'place');
  assert.deepEqual(readRegistry(verse).entries.map((e) => e.id), [...(JSON.parse(before) as {entries: {id: string}[]}).entries.map((e) => e.id), 'kettle'].sort());
  assert.deepEqual(readBase(dirOf('fourth-video-gh78')).shared, ['kettle'], 'the video shares what moved, and only that');

  // Nothing is remembered about what stayed behind: the next save works it out again.
  const again = await store.saveProject('fourth-video-gh78');
  assert.deepEqual(again.verse, {...NOTHING, skipped: (out.verse as {skipped: unknown[]}).skipped});
});

// ---------------------------------------------------------------- what the project remembers

test('a Discard returns what the project remembers of the Channelverse to the last save', async () => {
  const dir = dirOf('by-hand-cd34');
  const saved = fs.readFileSync(path.join(dir, SAVED_BASE_REL), 'utf8');
  // What a build that took assets from the Channelverse leaves in the working record.
  fs.writeFileSync(path.join(dir, BASE_REL), JSON.stringify({version: 1, files: {'shared/cast/desk.tsx': sha(DESK)}, reused: ['desk'], shared: ['desk', 'lamp']}));
  writeFile(dir, 'shared/cast/desk.tsx', DESK);
  assert.deepEqual(readBase(dir).reused, ['desk']);
  await store.discardChanges('by-hand-cd34');
  assert.equal(fs.readFileSync(path.join(dir, BASE_REL), 'utf8'), saved);
  assert.equal(fs.existsSync(path.join(dir, 'shared/cast/desk.tsx')), false);

  // A project that never gave anything has no record to return to.
  const other = makeProject(box.projects, 'no-record-ij90');
  fs.writeFileSync(path.join(other, BASE_REL), '{"version": 1, "files": {}, "reused": ["desk"], "shared": ["desk"]}');
  restoreBase(other);
  assert.equal(fs.existsSync(path.join(other, BASE_REL)), false);
  restoreBase(other);

  // A record that cannot be read remembers nothing: no file is replaced on its word.
  fs.writeFileSync(path.join(other, BASE_REL), '{ half written');
  assert.deepEqual(readBase(other), {version: 1, files: {}, reused: [], shared: []});
});

// ---------------------------------------------------------------- waiting

test('while the Channelverse agent writes, a Save puts its assets aside; they are taken when it is free', async () => {
  let writing = true;
  registerVerseBusy('save-test-agent', () => writing);
  const STOOL = comp('Stool');
  const dir = await project('busy-video-kl12', 'The busy video', {cast: [cast('stool', 'prop')]}, {'shared/cast/stool.tsx': STOOL});
  const n = await lastEntry(verse);
  const out = await store.saveProject('busy-video-kl12');
  assert.deepEqual(out.verse, {deferred: true});
  assert.deepEqual(verseSaveText(out.verse), {level: 'info', text: 'The Channelverse is busy; it takes this video\'s assets when it is free.'});
  assert.equal(inVerse('shared/cast/stool.tsx'), null);
  assert.equal(await lastEntry(verse), n, 'nothing is written or recorded under the agent\'s hands');
  assert.equal(fs.readFileSync(path.join(outbox('busy-video-kl12'), 'files/shared/cast/stool.tsx'), 'utf8'), STOOL);
  const note = JSON.parse(fs.readFileSync(path.join(outbox('busy-video-kl12'), 'outbox.json'), 'utf8')) as {projectId: string; name: string; attempts: number; candidates: {id: string}[]; files: {path: string}[]};
  assert.deepEqual([note.projectId, note.name, note.attempts, note.candidates.map((c) => c.id), note.files.map((f) => f.path)], ['busy-video-kl12', 'The busy video', 0, ['stool'], ['shared/cast/stool.tsx']]);
  assert.equal(fs.existsSync(path.join(dir, BASE_REL)), false, 'nothing was agreed yet');

  // Still busy: it keeps waiting. What the video does to the file meanwhile is not what was saved.
  await drainOutboxes();
  assert.ok(fs.existsSync(outbox('busy-video-kl12')));
  writeFile(dir, 'shared/cast/stool.tsx', comp('Stool', '', 'unsaved'));

  writing = false;
  await drainOutboxes();
  assert.equal(inVerse('shared/cast/stool.tsx'), STOOL, 'the bytes that were saved');
  assert.deepEqual([entry('stool')!.createdIn, causes('stool')], ['busy-video-kl12', ['added from "The busy video"']]);
  assert.equal(fs.existsSync(outbox('busy-video-kl12')), false);
  assert.equal(readBase(dir).files['shared/cast/stool.tsx'], sha(STOOL));
  assert.deepEqual(readBase(dir, SAVED_BASE_REL).shared, ['stool']);
  assert.equal((await nextUndo(verse))?.subject, 'save from "The busy video": added stool');

  // A save with nothing to give leaves nothing aside, busy or not.
  writing = true;
  await project('empty-video-mn34', 'The empty video', null, {'shared/palette.ts': 'export const A = 1;\n'});
  assert.equal((await store.saveProject('empty-video-mn34')).verse, null);
  assert.equal(fs.existsSync(outbox('empty-video-mn34')), false);
  writing = false;
});

test('a Save made before the build has finished gives nothing yet; the end of the build does, with no Save pressed', async () => {
  const CRATE = comp('Crate');
  await project('half-built-op56', 'Half built', {cast: [cast('crate', 'prop')]}, {'shared/cast/crate.tsx': CRATE}, {build: {state: 'failed', error: 'stopped'}});
  const n = await lastEntry(verse);
  const out = await store.saveProject('half-built-op56');
  assert.deepEqual(out.verse, {deferred: true});
  assert.equal(inVerse('shared/cast/crate.tsx'), null);
  assert.equal(await lastEntry(verse), n);
  assert.ok(fs.existsSync(path.join(outbox('half-built-op56'), 'outbox.json')), 'a note is left in the project');
  assert.equal(fs.existsSync(path.join(outbox('half-built-op56'), 'files')), false, 'with no bytes: what is on disk is not final');
  await drainOutboxes();
  assert.equal(inVerse('shared/cast/crate.tsx'), null, 'not while the build is unfinished');

  // The build is finished: its result becomes the save point and reaches the Channelverse.
  const FINAL = comp('Crate', '', 'finished');
  writeFile(dirOf('half-built-op56'), 'shared/cast/crate.tsx', FINAL);
  await store.updateProject('half-built-op56', (p) => {
    p.build = {state: 'done'};
  });
  await store.adoptBuild('half-built-op56');
  assert.equal(inVerse('shared/cast/crate.tsx'), FINAL);
  assert.deepEqual(causes('crate'), ['added from "Half built"']);
  assert.equal(fs.existsSync(outbox('half-built-op56')), false);

  // A note also resolves on its own once the project is at rest with nothing unsaved.
  await project('in-review-qr78', 'In review', {cast: [cast('barrel', 'prop')]}, {'shared/cast/barrel.tsx': comp('Barrel')}, {build: {state: 'review'}});
  assert.deepEqual((await store.saveProject('in-review-qr78')).verse, {deferred: true});
  await store.updateProject('in-review-qr78', (p) => {
    p.build = {state: 'done'};
  });
  writeFile(dirOf('in-review-qr78'), 'shared/cast/barrel.tsx', comp('Barrel', '', 'unsaved'));
  await drainOutboxes();
  assert.equal(entry('barrel'), undefined, 'not while it has unsaved changes: only what was saved is given');
  await store.discardChanges('in-review-qr78');
  await drainOutboxes();
  assert.equal(inVerse('shared/cast/barrel.tsx'), comp('Barrel'));
  assert.equal(fs.existsSync(outbox('in-review-qr78')), false);
});

// ---------------------------------------------------------------- failing

test('a write-back that fails halfway leaves the Save done and the Channelverse as it was, and is tried again', async () => {
  const KETTLE = comp('Urn', "import {SPOUT} from './urn.zz';\n");
  const dir = await project('sixth-video-st90', 'The sixth video', {cast: [cast('urn', 'prop')]}, {'shared/cast/urn.tsx': KETTLE, 'shared/cast/urn.zz.ts': 'export const SPOUT = 1;\n'});
  // The second file of the asset cannot be written: a folder is in its place.
  fs.mkdirSync(path.join(verse, 'shared/cast/urn.zz.ts'));
  const registry = box.read('registry.json');
  let out: Awaited<ReturnType<typeof store.saveProject>> | undefined;
  const lines = await captured(async () => {
    out = await store.saveProject('sixth-video-st90');
  });
  assert.ok('error' in out!.verse! && out!.verse.error.length > 0);
  assert.match(verseSaveText(out!.verse)!.text, /^Saved, but the Channelverse was not updated: .*\. It is tried again when Studio next starts or this project is saved\.$/);
  assert.ok(lines.some((l) => l.level === 'error' && l.context === 'verse:save' && l.message === 'apply failed and reverted'), 'the failure is on record');
  const saved = await store.loadProject('sixth-video-st90');
  assert.equal(saved.savedAt, out!.savedAt, 'the save itself stands');
  assert.equal(await store.hasUnsaved(saved), false);
  assert.equal(inVerse('shared/cast/urn.tsx'), null, 'the file that was written is taken back');
  assert.equal(box.read('registry.json'), registry);
  assert.equal(box.exists('scenes/m-urn.tsx'), false);
  assert.equal(fs.existsSync(path.join(dir, BASE_REL)), false);
  const attempts = () => (JSON.parse(fs.readFileSync(path.join(outbox('sixth-video-st90'), 'outbox.json'), 'utf8')) as {attempts: number}).attempts;
  assert.equal(attempts(), 1, 'what it would have given is kept for another try');

  // It is tried again when the Channelverse is next free, three times in all.
  await captured(() => drainOutboxes());
  assert.equal(attempts(), 2);
  await captured(() => drainOutboxes());
  assert.equal(attempts(), 3);
  fs.rmdirSync(path.join(verse, 'shared/cast/urn.zz.ts'));
  await drainOutboxes();
  assert.equal(entry('urn'), undefined, 'after that it waits for the next save of its project');
  assert.deepEqual((await store.saveProject('sixth-video-st90')).verse, {...NOTHING, added: ['urn']});
  assert.equal(inVerse('shared/cast/urn.tsx'), KETTLE);
  assert.equal(fs.existsSync(outbox('sixth-video-st90')), false);
});

test('a registry that cannot be read fails the write-back before anything is written', async () => {
  await project('seventh-video-uv12', 'The seventh video', {cast: [cast('ladle', 'prop')]}, {'shared/cast/ladle.tsx': comp('Ladle')});
  const good = box.read('registry.json');
  box.write('registry.json', '{ half written');
  let result: Awaited<ReturnType<typeof writeBackOnSave>> = null;
  await captured(async () => {
    result = await writeBackOnSave('seventh-video-uv12', 'save');
  });
  box.write('registry.json', good);
  assert.match((result as unknown as {error: string}).error, /registry.*not usable/);
  assert.equal(inVerse('shared/cast/ladle.tsx'), null);
  // With the registry repaired, the waiting write-back goes through.
  await drainOutboxes();
  assert.deepEqual(causes('ladle'), ['added from "The seventh video"']);
  assert.equal(await writeBackOnSave('verse', 'save'), null, 'the Channelverse gives itself nothing');
});
