// A build pins the Channelverse: the entries it may reuse are copied into the project once, and
// everything the build reads from the Channelverse is read from that copy. What is copied, what is
// left out and why, which ids stay taken, when a pin is kept and when it is replaced, and that a
// pin is never half written.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {Place, VerseRegistry} from '../shared/types';
import {anchors, comp, makeProject, verseSandbox} from './fixtures/verse';

// The configuration is read when the server modules load, so the sandbox is set up first.
const box = verseSandbox('verse-pin-test');
const {PIN_REL, pinVerse, pinnedVerse} = await import('../server/verse/pin');
const {lockedVerse, registerVerseBusy, syncVerse, syncVerseHeld} = await import('../server/verse/sync');
const {ensureVerse} = await import('../server/verse/project');
const {emptyRegistry, readRegistry, registryText, writeRegistry} = await import('../server/verse/registry');
const {entryClosure} = await import('../server/verse/adapters');
const {diskTree} = await import('../server/build/closure');

test.after(() => box.cleanup());

// An agent writing in the Channelverse, switched on by the test that needs one.
let busy = false;
registerVerseBusy('verse-pin-test', () => busy);

const LOOK = 'export const COAT = 1;\n';
const HIGH_STREET: Place = {id: 'high-street', dimension: '2d', description: 'A street of small shops', meaning: 'everyday trade', extent: {x0: 0, x1: 1920, groundY: 900}, anchors: [{name: 'door', at: [400, 900]}]};

const pinDir = (pd: string) => path.join(pd, PIN_REL);
/** Every file under a folder, relative to it with forward slashes, sorted. */
const filesUnder = (dir: string, sub = ''): string[] =>
  fs
    .readdirSync(path.join(dir, sub), {withFileTypes: true})
    .flatMap((d) => (d.isDirectory() ? filesUnder(dir, path.posix.join(sub, d.name)) : [path.posix.join(sub, d.name)]))
    .sort();
const noTempLeft = (pd: string) => assert.deepEqual(fs.readdirSync(path.join(pd, '.studio')).filter((n) => n.includes('.tmp-')), [], 'no half-written pin is left beside the pin');
const pinned = (pd: string) => {
  const p = pinnedVerse(pd);
  assert.ok(p, 'the project has a pin');
  return p;
};
const live = (): VerseRegistry => readRegistry(box.verse);
const liveEntry = (id: string) => {
  const e = live().entries.find((x) => x.id === id);
  assert.ok(e, `the Channelverse has no entry "${id}"`);
  return e;
};

// ---------------------------------------------------------------- no pin, an empty pin

test('a project that was never pinned has no pin', () => {
  const pd = makeProject(box.projects, 'ep0-ab12');
  assert.equal(pinnedVerse(pd), null);
  assert.equal(pinnedVerse(path.join(box.projects, 'nowhere-ab12')), null, 'nor has a folder that is not there');
});

test('an empty Channelverse gives an empty pin', async () => {
  await ensureVerse();
  const pd = makeProject(box.projects, 'empty-ab12');
  await pinVerse('empty-ab12', 'start');
  assert.deepEqual(filesUnder(pinDir(pd)), ['pin.json', 'registry.json']);
  assert.equal(fs.readFileSync(path.join(pinDir(pd), 'registry.json'), 'utf8'), registryText(emptyRegistry()));
  const p = pinned(pd);
  assert.equal(p.byId.size, 0);
  assert.deepEqual([p.info.mode, p.info.entries, p.info.leftOut, p.info.taken], ['start', [], [], []]);
  assert.equal(p.taken.size, 0);
  noTempLeft(pd);
});

// ---------------------------------------------------------------- what a pin holds

test('a start pin copies exactly the entries a build may reuse, and pinnedVerse reads them back', async () => {
  box.write('shared/cast/util.tsx', 'export const HEIGHT = 300;\n');
  box.write('shared/cast/founder.tsx', comp('Founder', "import {COAT} from './founder.look';\n", 'A founder in a long coat.'));
  box.write('shared/cast/founder.3d.tsx', comp('Founder3D', "import {COAT} from './founder.look';\n"));
  box.write('shared/cast/founder.look.ts', LOOK);
  box.write('shared/cast/hat.tsx', comp('Hat', '', 'A felt hat.'));
  box.write('shared/cast/crate.tsx', comp('Crate', '', 'A wooden crate.'));
  box.write('shared/cast/lamp.tsx', comp('Lamp', '', 'A desk lamp.'));
  box.write('shared/world/high-street.tsx', comp('HighStreet', "import {HIGH_STREET} from './high-street.anchors';\n"));
  box.write('shared/world/high-street.anchors.ts', anchors('HIGH_STREET'));
  // The real derivation, so versions are the hashes of the files; a place enters with its geometry.
  await lockedVerse(() => syncVerseHeld('set up', new Map([['high-street', {place: HIGH_STREET}]])));
  const r = live();
  writeRegistry(box.verse, {...r, entries: r.entries.map((e) => (e.id === 'crate' ? {...e, status: 'retired' as const} : e))});
  assert.deepEqual(live().entries.map((e) => [e.id, e.status]), [['crate', 'retired'], ['founder', 'active'], ['hat', 'active'], ['high-street', 'active'], ['lamp', 'active']]);

  const pd = makeProject(box.projects, 'ep1-ab12');
  await pinVerse('ep1-ab12', 'start');

  const eligible = live().entries.filter((e) => e.status === 'active');
  const closureFiles = eligible.flatMap((e) => entryClosure(diskTree(box.verse), e).files.map((f) => f.path));
  assert.deepEqual(filesUnder(pinDir(pd)), [...new Set([...closureFiles, 'pin.json', 'registry.json'])].sort());
  assert.ok(closureFiles.includes('shared/cast/founder.look.ts') && closureFiles.includes('shared/world/high-street.anchors.ts'), 'an entry comes with every file it imports');
  assert.equal(fs.existsSync(path.join(pinDir(pd), 'shared/cast/crate.tsx')), false, 'a retired entry is not copied');
  assert.equal(fs.existsSync(path.join(pinDir(pd), 'shared/cast/util.tsx')), false, 'what the folder shares and no entry imports is not copied');
  assert.equal(fs.readFileSync(path.join(pinDir(pd), 'registry.json'), 'utf8'), registryText({version: 1, entries: eligible}), 'its registry lists the copied entries, as the live one has them');

  const p = pinned(pd);
  assert.equal(p.dir, pinDir(pd));
  assert.deepEqual([...p.byId.keys()].sort(), ['founder', 'hat', 'high-street', 'lamp']);
  assert.deepEqual(p.byId.get('founder'), liveEntry('founder'));
  assert.deepEqual(p.byId.get('high-street')?.place, HIGH_STREET);
  assert.equal(p.tree.read('shared/cast/founder.look.ts')?.toString('utf8'), LOOK, 'its tree reads the copied bytes');
  assert.deepEqual(p.tree.list('shared/cast').sort(), ['founder.3d.tsx', 'founder.look.ts', 'founder.tsx', 'hat.tsx', 'lamp.tsx']);
  assert.equal(p.tree.read('shared/cast/crate.tsx'), null);
  assert.equal(entryClosure(p.tree, p.byId.get('founder')!).version, p.byId.get('founder')!.version, 'a copied entry is whole: its version holds in the pin');
  assert.deepEqual([p.info.mode, p.info.entries, p.info.leftOut], ['start', ['founder', 'hat', 'high-street', 'lamp'], []]);
  assert.ok(!Number.isNaN(Date.parse(p.info.at)));
  assert.deepEqual(p.info.taken, ['crate', 'founder', 'hat', 'high-street', 'lamp'], 'every id of the Channelverse is taken, a retired one too');
  assert.deepEqual([...p.taken].sort(), p.info.taken);
  noTempLeft(pd);
});

test('an entry whose files are gone is left out, and its id stays taken', async () => {
  box.remove('shared/cast/hat.tsx');
  const pd = makeProject(box.projects, 'ep2-ab12');
  await pinVerse('ep2-ab12', 'start');
  assert.equal(liveEntry('hat').missing, true, 'the pin brought the registry in line with the files first');
  const p = pinned(pd);
  assert.deepEqual(p.info.entries, ['founder', 'high-street', 'lamp']);
  assert.deepEqual(p.info.leftOut, ['hat'], 'an active entry the build cannot reuse is named; a retired one is not');
  assert.deepEqual(p.info.taken, ['crate', 'founder', 'hat', 'high-street', 'lamp']);
  assert.equal(p.byId.has('crate') || p.byId.has('hat'), false);
  noTempLeft(pd);
});

test('while an agent writes, the registry is pinned as written and an entry being changed is left out', async () => {
  const lampBefore = liveEntry('lamp');
  box.write('shared/cast/lamp.tsx', comp('Lamp', '', 'A desk lamp, half redrawn.'));
  busy = true;
  try {
    const pd = makeProject(box.projects, 'ep3-ab12');
    await pinVerse('ep3-ab12', 'start');
    assert.deepEqual(liveEntry('lamp'), lampBefore, 'nothing was synced under the agent\'s hands');
    const p = pinned(pd);
    assert.deepEqual(p.info.entries, ['founder', 'high-street']);
    assert.deepEqual(p.info.leftOut, ['hat', 'lamp']);
    assert.deepEqual(p.info.taken, ['crate', 'founder', 'hat', 'high-street', 'lamp']);
    assert.equal(p.tree.read('shared/cast/lamp.tsx'), null, 'none of its files is copied');
    noTempLeft(pd);
  } finally {
    busy = false;
  }
  // Once the agent is done, the next pin takes the lamp as it is now.
  box.write('shared/cast/hat.tsx', comp('Hat', '', 'A felt hat.'));
  const pd = makeProject(box.projects, 'ep4-ab12');
  await pinVerse('ep4-ab12', 'start');
  const p = pinned(pd);
  assert.deepEqual([p.info.entries, p.info.leftOut], [['founder', 'hat', 'high-street', 'lamp'], []]);
  assert.notEqual(p.byId.get('lamp')!.version, lampBefore.version);
  assert.match(p.tree.read('shared/cast/lamp.tsx')!.toString('utf8'), /half redrawn/);
});

// ---------------------------------------------------------------- keeping and replacing a pin

test('a retry keeps the pin of the build it continues; a new start replaces it', async () => {
  const pd = makeProject(box.projects, 'ep5-ab12');
  await pinVerse('ep5-ab12', 'start');
  const first = pinned(pd);
  const firstJson = fs.readFileSync(path.join(pinDir(pd), 'pin.json'), 'utf8');

  box.write('shared/cast/founder.look.ts', 'export const COAT = 2;\n');
  await pinVerse('ep5-ab12', 'retry');
  const kept = pinned(pd);
  assert.equal(fs.readFileSync(path.join(pinDir(pd), 'pin.json'), 'utf8'), firstJson);
  assert.deepEqual(kept.info, first.info);
  assert.equal(kept.byId.get('founder')!.version, first.byId.get('founder')!.version);
  assert.equal(kept.tree.read('shared/cast/founder.look.ts')?.toString('utf8'), LOOK, 'the retry reads what the build started with');

  await pinVerse('ep5-ab12', 'start');
  const next = pinned(pd);
  assert.equal(next.info.mode, 'start');
  assert.notEqual(next.byId.get('founder')!.version, first.byId.get('founder')!.version);
  assert.equal(next.byId.get('founder')!.version, liveEntry('founder').version);
  assert.equal(next.tree.read('shared/cast/founder.look.ts')?.toString('utf8'), 'export const COAT = 2;\n');
  noTempLeft(pd);
});

test('a retry of a build that has no pin, or an unreadable one, pins the Channelverse', async () => {
  const pd = makeProject(box.projects, 'ep6-ab12');
  await pinVerse('ep6-ab12', 'retry');
  assert.deepEqual([pinned(pd).info.mode, pinned(pd).info.entries], ['retry', ['founder', 'hat', 'high-street', 'lamp']]);

  fs.writeFileSync(path.join(pinDir(pd), 'pin.json'), '{ half written');
  assert.equal(pinnedVerse(pd), null, 'an unreadable pin reads as none');
  await pinVerse('ep6-ab12', 'retry');
  assert.deepEqual(pinned(pd).info.entries, ['founder', 'hat', 'high-street', 'lamp']);

  fs.writeFileSync(path.join(pinDir(pd), 'registry.json'), '{"version": 1}');
  assert.equal(pinnedVerse(pd), null, 'nor does one whose registry is broken');
  noTempLeft(pd);
});

test('the pin is a copy: a later edit in the Channelverse changes nothing the build reads', async () => {
  const pd = makeProject(box.projects, 'ep7-ab12');
  await pinVerse('ep7-ab12', 'start');
  const before = pinned(pd);
  const founderSrc = before.tree.read('shared/cast/founder.tsx')!.toString('utf8');

  box.write('shared/cast/founder.tsx', comp('Founder', "import {COAT} from './founder.look';\n", 'A founder in a short coat.'));
  box.remove('shared/cast/lamp.tsx');
  await syncVerse('edited after the pin');
  assert.notEqual(liveEntry('founder').version, before.byId.get('founder')!.version);

  const after = pinned(pd);
  assert.deepEqual(after.info, before.info);
  assert.deepEqual(after.byId.get('founder'), before.byId.get('founder'));
  assert.equal(after.tree.read('shared/cast/founder.tsx')!.toString('utf8'), founderSrc);
  assert.ok(after.tree.read('shared/cast/lamp.tsx'), 'an entry removed from the Channelverse is still in the pin');
  box.write('shared/cast/lamp.tsx', comp('Lamp', '', 'A desk lamp, half redrawn.'));
});

// ---------------------------------------------------------------- failures

test('a Channelverse that cannot be read gives an empty pin, and the build goes on', async () => {
  const registry = box.read('registry.json');
  box.write('registry.json', '{ half written');
  try {
    const pd = makeProject(box.projects, 'ep8-ab12');
    await pinVerse('ep8-ab12', 'start');
    assert.deepEqual(filesUnder(pinDir(pd)), ['pin.json', 'registry.json']);
    const p = pinned(pd);
    assert.deepEqual([p.byId.size, p.info.entries, p.info.leftOut, p.info.taken], [0, [], [], []]);
    noTempLeft(pd);
  } finally {
    box.write('registry.json', registry);
  }
});

test('a pin that cannot be written fails, and leaves nothing behind', async () => {
  const pd = makeProject(box.projects, 'ep9-ab12');
  fs.rmSync(path.join(pd, '.studio'), {recursive: true, force: true});
  fs.writeFileSync(path.join(pd, '.studio'), 'not a folder');
  await assert.rejects(pinVerse('ep9-ab12', 'start'), {code: 'ENOTDIR'});
  assert.equal(pinnedVerse(pd), null);
  assert.deepEqual(fs.readdirSync(pd).sort(), ['.studio', 'project.json']);
});
