// The list behind the Assets tab: what a project made that the Channelverse does not hold, how
// each asset stands to it (it goes there with the next Save, it was changed here since, it cannot
// go there and why), and when the open pages are sent a new list.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import path from 'node:path';
import test from 'node:test';
import type {Health, ProjectAsset, ProjectAssetsView} from '../shared/types';
import {anchors, comp, makeProject, verseSandbox, writeFile} from './fixtures/verse';

// The configuration is read when the server modules load, so the sandbox is set up first.
const box = verseSandbox('verse-assets-test');
const {default: express} = await import('express');
const {diskTree, memberClosure} = await import('../server/build/closure');
const {CONFIG} = await import('../server/config');
const {ensureHistory} = await import('../server/history');
const store = await import('../server/projects/store');
const {unwatchProject, watchProject} = await import('../server/projects/watch');
const {apiRouter} = await import('../server/routes');
const assets = await import('../server/verse/assets');
const {readRegistry} = await import('../server/verse/registry');
const {broadcastVerse, syncVerse} = await import('../server/verse/sync');
const {useInProject} = await import('../server/verse/writeback');

const FOUNDER = comp('Founder', "import {COAT} from './founder.look';\n");
const LOOK = 'export const COAT = 1;\n';
const DESK = comp('Desk');
const STREET = comp('HighStreet', "import {HIGH_STREET} from './high-street.anchors';\n");
const street = {id: 'high-street', dimension: '2d', description: 'A row of shops', meaning: 'the market', extent: {x0: 0, x1: 3840, groundY: 860}, anchors: [{name: 'shop-door', at: [1300, 860]}]};
const cast = (id: string, kind: string) => ({id, kind, description: `a ${id}`, meaning: `what the ${id} stands for`});
const scene = (title: string, imports: string) => `// @scene beat=0 title="${title}"\n${imports}export default function Scene() {\n  return null;\n}\n`;

/** A saved project with the given files, and a treatment when `t` is given (a built video). */
const project = async (id: string, name: string, t: {cast?: unknown[]; places?: unknown[]} | null, files: Record<string, string>) => {
  const dir = makeProject(box.projects, id, files, {name, mode: t ? 'auto' : 'quantitative'});
  if (t) fs.writeFileSync(path.join(dir, 'treatment.json'), JSON.stringify({title: name, cast: t.cast ?? [], world: {places: t.places ?? []}, acts: [], scenes: []}));
  await ensureHistory(dir);
  return dir;
};
const listOf = (v: ProjectAssetsView) => v.categories.map((c) => [c.id, c.label, c.source, c.count, c.items.map((a) => `${a.id}:${a.state}`)]);
const find = (v: ProjectAssetsView, id: string): ProjectAsset | undefined => v.categories.flatMap((c) => c.items).find((a) => a.id === id);
const EMPTY = [
  ['characters', 'Characters', 'project', 0, []],
  ['props', 'Props', 'project', 0, []],
  ['sets', 'Sets', 'project', 0, []],
];

// ---- the event, with no socket: what would be sent is kept here
let sent: ProjectAssetsView[] = [];
let watched = new Set<string>();
assets.assetDeps.watched = (id) => watched.has(id);
assets.assetDeps.send = (_id, view) => void sent.push(view);
assets.assetDeps.open = () => [...watched];

// ---- the route, on the real router
const app = express();
app.use('/api', apiRouter({health: () => ({ok: true, tools: {claude: false, whisper: false, ffmpeg: true}}) as Health}));
const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as AddressInfo).port;
const get = (url: string): Promise<{status: number; body: Record<string, unknown>}> =>
  new Promise((resolve, reject) => {
    // The API answers only to the studio's own host name, whatever port the test server got.
    const req = http.request({host: '127.0.0.1', port, path: `/api${url}`, method: 'GET', headers: {host: `127.0.0.1:${CONFIG.port}`}}, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>}));
    });
    req.on('error', reject);
    req.end();
  });

test.after(async () => {
  await unwatchProject('ep4-ab12');
  await assets.assetsSettled();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  box.cleanup();
});

// ---------------------------------------------------------------- the list

test('before its first Save a built video lists everything it made, by category, as on its way to the Channelverse', async () => {
  const dir = await project('ep1-ab12', 'Episode one', {cast: [cast('founder', 'figure'), cast('desk', 'prop')], places: [street]}, {
    'shared/cast/founder.tsx': FOUNDER,
    'shared/cast/founder.look.ts': LOOK,
    'shared/cast/desk.tsx': DESK,
    'shared/world/high-street.tsx': STREET,
    'shared/world/high-street.anchors.ts': anchors('HIGH_STREET'),
    // What a scene reaches through a file of its own counts as used by it.
    'shared/lib/furniture.ts': "export {Desk} from '../cast/desk';\n",
    'scenes/s01-open.tsx': scene('Open', "import {Founder} from '../shared/cast/founder';\n"),
    'scenes/s02-shop.tsx': scene('Shop', "import {HighStreet} from '../shared/world/high-street';\nimport {Desk} from '../shared/lib/furniture';\n"),
    'scenes/s03-close.tsx': scene('Close', "import {Founder} from '../shared/cast/founder';\nimport {HIGH_STREET} from '../shared/world/high-street.anchors';\n"),
    // The pages of the cast sheet: the first is rendered, the one of the places is not yet.
    'scenes/cast.tsx': scene('Cast', "import {Founder} from '../shared/cast/founder';\nimport {Desk} from '../shared/cast/desk';\n"),
    'scenes/kernel-places.tsx': scene('Places', "import {HighStreet} from '../shared/world/high-street';\n"),
  });
  writeFile(dir, '.studio/kernel/cast.png', 'png');

  const view = await assets.projectAssets('ep1-ab12');
  assert.equal(view.projectId, 'ep1-ab12');
  assert.deepEqual(listOf(view), [
    ['characters', 'Characters', 'project', 1, ['founder:pending']],
    ['props', 'Props', 'project', 1, ['desk:pending']],
    ['sets', 'Sets', 'project', 1, ['high-street:pending']],
  ]);
  const founder = find(view, 'founder')!;
  const {stillUrl, ...rest} = founder;
  assert.deepEqual(rest, {
    id: 'founder',
    category: 'characters',
    stack: 'math',
    form: 'member',
    kind: 'figure',
    variants: ['2d'],
    description: 'a founder',
    files: ['shared/cast/founder.look.ts', 'shared/cast/founder.tsx'],
    version: memberClosure(diskTree(dir), 'founder').version,
    origin: 'project',
    state: 'pending',
    behind: false,
    reason: null,
    scenes: ['s01-open', 's03-close'],
  });
  // The picture is the page of the cast sheet that shows it; the pages themselves are no scenes of the video.
  assert.match(stillUrl!, /^\/api\/projects\/ep1-ab12\/kernel-sheets\/cast\?v=\d+$/);
  const desk = find(view, 'desk')!;
  assert.deepEqual([desk.kind, desk.scenes, desk.stillUrl], ['prop', ['s02-shop'], stillUrl]);
  const place = find(view, 'high-street')!;
  assert.deepEqual([place.form, place.kind, place.variants, place.files, place.scenes, place.stillUrl], ['place', undefined, ['2d'], ['shared/world/high-street.anchors.ts', 'shared/world/high-street.tsx'], ['s02-shop', 's03-close'], null], 'a page that is not rendered yet gives no picture');

  // Asking changes nothing: no Channelverse folder is made, and the project remembers nothing new.
  assert.equal(fs.existsSync(path.join(box.verse, 'registry.json')), false);
  assert.equal(fs.existsSync(path.join(dir, '.studio/verse-base.json')), false);
});

test('what a Save gave the Channelverse leaves the list; what the video changes afterwards comes back as changed here', async () => {
  const dir = path.join(box.projects, 'ep1-ab12');
  assert.deepEqual((await store.saveProject('ep1-ab12')).verse, {added: ['desk', 'founder', 'high-street'], updated: [], replaced: [], skipped: []});
  assert.deepEqual(listOf(await assets.projectAssets('ep1-ab12')), EMPTY, 'every category is there, with nothing in it');

  // The video repaints its founder.
  writeFile(dir, 'shared/cast/founder.look.ts', 'export const COAT = 2;\n');
  let founder = find(await assets.projectAssets('ep1-ab12'), 'founder')!;
  assert.deepEqual([founder.state, founder.origin, founder.behind, founder.reason], ['ahead', 'project', false, null]);
  assert.deepEqual(listOf(await assets.projectAssets('ep1-ab12')).map((c) => c[3]), [1, 0, 0]);

  // Meanwhile the Channelverse's founder was changed there too: the Save would replace that version.
  box.write('shared/cast/founder.tsx', comp('Founder', "import {COAT} from './founder.look';\n", 'Redrawn in the Channelverse.'));
  await syncVerse('edited there');
  founder = find(await assets.projectAssets('ep1-ab12'), 'founder')!;
  assert.deepEqual([founder.state, founder.behind], ['ahead', true]);

  // Changed there only (the video puts its own back): nothing of the video's is missing there.
  writeFile(dir, 'shared/cast/founder.look.ts', LOOK);
  assert.equal(find(await assets.projectAssets('ep1-ab12'), 'founder'), undefined, 'a newer version in the Channelverse is not an asset of this video');
});

test('what cannot go to the Channelverse is listed with the reason', async () => {
  await project('ep2-ab12', 'Episode two', {cast: [cast('desk', 'prop'), cast('lamp', 'prop'), cast('crowd', 'crowd')]}, {
    // Another desk than the one the Channelverse got from the first video.
    'shared/cast/desk.tsx': comp('Desk', '', 'A standing desk.'),
    // Leans on what the whole cast of this video shares.
    'shared/cast/util.tsx': 'export const HEIGHT = 300;\n',
    'shared/cast/lamp.tsx': comp('Lamp', "import {HEIGHT} from './util';\n"),
    // Draws another asset into itself.
    'shared/cast/crowd.tsx': comp('Crowd', "import {Desk} from './desk';\n"),
    'scenes/s01-open.tsx': scene('Open', "import {Lamp} from '../shared/cast/lamp';\n"),
  });
  const view = await assets.projectAssets('ep2-ab12');
  assert.deepEqual(listOf(view), [
    ['characters', 'Characters', 'project', 1, ['crowd:blocked']],
    ['props', 'Props', 'project', 2, ['desk:blocked', 'lamp:blocked']],
    ['sets', 'Sets', 'project', 0, []],
  ]);
  assert.equal(find(view, 'desk')!.reason, 'shared/cast/desk.tsx differs from the Channelverse file of the same name');
  assert.equal(find(view, 'lamp')!.reason, 'imports ./util, which is not part of it');
  assert.equal(find(view, 'crowd')!.reason, 'imports ./desk, which is not part of it');
  assert.deepEqual([find(view, 'lamp')!.scenes, find(view, 'lamp')!.stillUrl, find(view, 'lamp')!.behind], [['s01-open'], null, false]);
});

test('an asset taken from the Channelverse is listed only once the video has changed it', async () => {
  const dir = await project('ep3-ab12', 'Episode three', null, {});
  await useInProject('ep3-ab12', 'desk');
  assert.deepEqual(listOf(await assets.projectAssets('ep3-ab12')), EMPTY, 'as taken, it is the Channelverse\'s');

  writeFile(dir, 'shared/cast/desk.tsx', comp('Desk', '', 'With a drawer.'));
  const desk = find(await assets.projectAssets('ep3-ab12'), 'desk')!;
  assert.deepEqual([desk.state, desk.origin, desk.category, desk.behind, desk.scenes], ['ahead', 'verse', 'props', false, []]);

  // A video made by hand has no treatment: what its files hold is listed by what they are.
  writeFile(dir, 'shared/cast/kettle.tsx', comp('Kettle', '', 'A kettle.'));
  const view = await assets.projectAssets('ep3-ab12');
  assert.deepEqual(listOf(view)[1], ['props', 'Props', 'project', 2, ['desk:ahead', 'kettle:pending']]);
  assert.deepEqual([find(view, 'kettle')!.origin, find(view, 'kettle')!.kind, find(view, 'kettle')!.description], ['project', 'prop', 'Kettle.']);
});

// ---------------------------------------------------------------- the route

test('the list is asked per project; the Channelverse has none, and a project that is not there is not found', async () => {
  const ok = await get('/projects/ep2-ab12/assets');
  assert.equal(ok.status, 200);
  assert.deepEqual(listOf(ok.body as unknown as ProjectAssetsView).map((c) => [c[0], c[3]]), [['characters', 1], ['props', 2], ['sets', 0]]);
  assert.deepEqual(ok.body, JSON.parse(JSON.stringify(await assets.projectAssets('ep2-ab12'))));
  const refused = await get('/projects/verse/assets');
  assert.equal(refused.status, 409);
  assert.match(String(refused.body.error), /^the channelverse /);
  assert.equal((await get('/projects/nothing-here/assets')).status, 404);
  assert.deepEqual(listOf(await assets.projectAssets('verse')), EMPTY, 'asked directly, the Channelverse lists nothing of its own');
});

// ---------------------------------------------------------------- the event

test('a change is sent to the open pages once for a burst, and to nobody when no page is open', async () => {
  sent = [];
  watched = new Set();
  assets.assetsChanged('ep2-ab12');
  await assets.assetsSettled();
  assert.equal(sent.length, 0, 'nothing is computed for nobody');

  watched = new Set(['ep2-ab12', 'ep3-ab12']);
  assets.assetsChanged('ep2-ab12');
  assets.assetsChanged('ep2-ab12');
  assets.assetsChanged('verse');
  assets.assetsChanged('ep2-ab12');
  await assets.assetsSettled();
  assert.deepEqual(sent.map((v) => [v.projectId, listOf(v)[1][3]]), [['ep2-ab12', 2]]);

  // The Channelverse changed: every open project is told what it still has to give.
  sent = [];
  assets.verseChanged();
  await assets.assetsSettled();
  assert.deepEqual(sent.map((v) => v.projectId).sort(), ['ep2-ab12', 'ep3-ab12']);

  // The Channelverse gets a kettle of its own. The lists go out with the Channelverse view, so
  // with no page on any socket neither is sent.
  sent = [];
  box.write('shared/cast/kettle.tsx', comp('Kettle', '', 'The Channelverse\'s own kettle.'));
  await syncVerse('by hand');
  assert.ok(readRegistry(box.verse).entries.some((e) => e.id === 'kettle'));
  await broadcastVerse();
  await assets.assetsSettled();
  assert.equal(sent.length, 0);
  // Asked again, the third video's kettle now stands against another one of that name.
  const kettle = find(await assets.projectAssets('ep3-ab12'), 'kettle')!;
  assert.deepEqual([kettle.state, kettle.reason], ['blocked', 'shared/cast/kettle.tsx differs from the Channelverse file of the same name']);
});

test('a list that cannot be computed is not sent, and the next one is', async () => {
  sent = [];
  watched = new Set(['ep3-ab12']);
  const good = box.read('registry.json');
  box.write('registry.json', '{ not a registry');
  await assert.rejects(assets.projectAssets('ep3-ab12'));
  assets.assetsChanged('ep3-ab12');
  await assets.assetsSettled();
  assert.equal(sent.length, 0);
  assert.equal((await get('/projects/ep3-ab12/assets')).status, 500);

  box.write('registry.json', good);
  assets.assetsChanged('ep3-ab12');
  await assets.assetsSettled();
  assert.deepEqual(sent.map((v) => v.projectId), ['ep3-ab12']);
});

test('the list follows the files of an open project: a change under shared/ sends a new one', async () => {
  // No scene sources, so nothing here has anything to draw.
  const dir = await project('ep4-ab12', 'Episode four', null, {'shared/cast/anvil.tsx': comp('Anvil')});
  sent = [];
  watched = new Set(['ep4-ab12']);
  watchProject('ep4-ab12');
  // The watcher takes a moment to be ready; a file is written until it has seen one.
  const deadline = Date.now() + 15_000;
  for (let n = 1; !sent.some((v) => find(v, 'bucket')) && Date.now() < deadline; n++) {
    writeFile(dir, 'shared/cast/bucket.tsx', comp('Bucket', '', `Take ${n}.`));
    await new Promise((resolve) => setTimeout(resolve, 700));
    await assets.assetsSettled();
  }
  const last = sent.at(-1);
  assert.ok(last, 'a list was sent');
  assert.deepEqual(listOf(last)[1], ['props', 'Props', 'project', 2, ['anvil:pending', 'bucket:pending']]);
});
