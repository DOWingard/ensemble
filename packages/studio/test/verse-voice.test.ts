// A character's voice in the Channelverse: a declared field the registry keeps across every sync,
// the list of characters Scribe matches a stage play against (in the order the channel prefers its
// stacks), and the route Scribe links a voice through, with its lock, its history step and its
// refusals.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import test from 'node:test';
import type {Health, VerseRegistry} from '../shared/types';
import {comp, verseSandbox} from './fixtures/verse';

const box = verseSandbox('verse-voice-test');
const {default: express} = await import('express');
const {CONFIG} = await import('../server/config');
const {diskTree} = await import('../server/build/closure');
const {lastEntry, nextUndo} = await import('../server/history');
const {apiRouter} = await import('../server/routes');
const {ensureVerse} = await import('../server/verse/project');
const {readRegistry} = await import('../server/verse/registry');
const {deriveRegistry, patchEntry, registerVerseBusy, syncVerse, undoVerse} = await import('../server/verse/sync');
const {charactersOf, parseVoice, setVoices} = await import('../server/verse/voices');

const FISH = {provider: 'fish' as const, id: 'a1b2c3d4e5', title: 'Warm narrator'};
const entry = (id: string) => readRegistry(box.verse).entries.find((e) => e.id === id);
const rig = (id: string, desc: string) => `import {defineRig} from '@story/art';\nexport const ${id} = defineRig({id: '${id}', desc: '${desc}', w: 1, h: 1, params: {}, draw() {}});\n`;

/** Sets the channel the profile's style says it is. */
const channel = (type: 'explainer' | 'storytelling' | 'hybrid') => {
  const style = JSON.parse(fs.readFileSync(box.style, 'utf8')) as {channel: {type: string}};
  style.channel.type = type;
  fs.writeFileSync(box.style, JSON.stringify(style, null, 2));
};

let busy = false;
registerVerseBusy('voice-test', () => busy);

// ---- the routes, on the real router
const app = express();
app.use('/api', apiRouter({health: () => ({ok: true, tools: {claude: false, whisper: false, ffmpeg: true}}) as Health}));
const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as AddressInfo).port;
const call = (method: string, url: string, body?: unknown): Promise<{status: number; body: Record<string, unknown> | null}> =>
  new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({host: '127.0.0.1', port, path: `/api${url}`, method, headers: {host: `127.0.0.1:${CONFIG.port}`, ...(data ? {'content-type': 'application/json', 'content-length': Buffer.byteLength(data)} : {})}}, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({status: res.statusCode ?? 0, body: text ? (JSON.parse(text) as Record<string, unknown>) : null});
      });
    });
    req.on('error', reject);
    req.end(data);
  });

test.after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  box.cleanup();
});

// The Channelverse every test reads: two math figures, a math prop, a retired figure, two story rigs.
await ensureVerse();
box.write('shared/cast/zed.tsx', comp('Zed'));
box.write('shared/cast/ada.tsx', comp('Ada'));
box.write('shared/cast/lamp.tsx', comp('Lamp'));
box.write('shared/cast/old-tom.tsx', comp('OldTom'));
box.write('shared/story/cast/drOkafor.ts', rig('drOkafor', 'A tired doctor.'));
box.write('shared/story/cast/bea.ts', rig('bea', 'A young nurse.'));
await syncVerse('test');
for (const id of ['zed', 'ada', 'old-tom']) await patchEntry(id, {kind: 'figure', description: `the ${id}`}, 'user');
await patchEntry('old-tom', {status: 'retired'}, 'user');

test('a voice parses with only its known fields; anything else is said in a sentence', () => {
  assert.deepEqual(parseVoice({...FISH, extra: 1}), {voice: FISH});
  assert.deepEqual(parseVoice(null), {voice: null});
  for (const bad of [undefined, 'x', [], {...FISH, provider: 'eleven'}, {...FISH, id: 'has space'}, {...FISH, id: ''}, {...FISH, id: 'x'.repeat(65)}, {...FISH, title: 'x'.repeat(121)}, {...FISH, title: 3}]) {
    assert.ok('error' in parseVoice(bad), JSON.stringify(bad));
  }
  assert.deepEqual(parseVoice({...FISH, title: 'x'.repeat(120)}), {voice: {...FISH, title: 'x'.repeat(120)}});
});

test('the registry keeps a voice when the files of its entry change, go and come back', () => {
  const prev: VerseRegistry = readRegistry(box.verse);
  const voiced: VerseRegistry = {version: 1, entries: prev.entries.map((e) => (e.id === 'ada' ? {...e, voice: FISH} : e))};
  const tree = diskTree(box.verse);
  const changed = {...tree, read: (rel: string) => (rel === 'shared/cast/ada.tsx' ? Buffer.from(comp('Ada', '', 'redrawn')) : tree.read(rel))};
  const next = deriveRegistry(changed, voiced, {at: 'T', cause: 'test'});
  assert.deepEqual(next.change.updated, ['ada']);
  assert.deepEqual(next.registry.entries.find((e) => e.id === 'ada')?.voice, FISH, 'a new version keeps the voice');
  const gone = {...tree, read: (rel: string) => (rel === 'shared/cast/ada.tsx' ? null : tree.read(rel))};
  const missing = deriveRegistry(gone, voiced, {at: 'T', cause: 'test'}).registry;
  assert.equal(missing.entries.find((e) => e.id === 'ada')?.missing, true);
  assert.deepEqual(missing.entries.find((e) => e.id === 'ada')?.voice, FISH, 'a missing entry keeps it');
  const back = deriveRegistry(tree, missing, {at: 'T', cause: 'test'}).registry;
  assert.deepEqual(back.entries.find((e) => e.id === 'ada')?.voice, FISH, 'and so does one that comes back');
  const forced = deriveRegistry(tree, voiced, {at: 'T', cause: 'test', declare: new Map([['ada', {description: 'redeclared'}]]), force: true}).registry;
  assert.deepEqual(forced.entries.find((e) => e.id === 'ada')?.voice, FISH, 'a declaration that says nothing of the voice leaves it');
});

test('the characters are the active ones a channel can use, its lead stack first, then by id', async () => {
  const r = readRegistry(box.verse);
  const ids = (type: 'explainer' | 'storytelling' | 'hybrid') => charactersOf(r, type).map((c) => c.id);
  assert.deepEqual(ids('explainer'), ['ada', 'zed'], 'no prop, no retired figure, no story rig on a math-only channel');
  assert.deepEqual(ids('hybrid'), ['ada', 'zed', 'bea', 'drOkafor']);
  assert.deepEqual(ids('storytelling'), ['bea', 'drOkafor', 'ada', 'zed']);
  assert.deepEqual(charactersOf(r, 'storytelling')[1], {id: 'drOkafor', stack: 'story', description: 'A tired doctor.', status: 'active', voice: null});

  channel('storytelling');
  const out = await call('GET', '/verse/characters');
  assert.equal(out.status, 200);
  assert.deepEqual((out.body!.characters as {id: string}[]).map((c) => c.id), ['bea', 'drOkafor', 'ada', 'zed']);
  channel('explainer');
});

test('the list follows files put in the folder since the last look', async () => {
  box.write('shared/story/cast/cy.ts', rig('cy', 'A porter.'));
  channel('hybrid');
  const out = await call('GET', '/verse/characters');
  assert.ok((out.body!.characters as {id: string}[]).some((c) => c.id === 'cy'));
  box.remove('shared/story/cast/cy.ts');
  await syncVerse('test');
  channel('explainer');
});

test('a voice is linked and cleared through the route, each as one step of the history that undo takes back', async () => {
  const n0 = await lastEntry(box.verse);
  const put = await call('PUT', '/verse/entries/ada/voice', {voice: FISH});
  assert.deepEqual(put, {status: 200, body: {ok: true}});
  assert.deepEqual(entry('ada')?.voice, FISH);
  assert.equal(await lastEntry(box.verse), n0 + 1);
  assert.equal((await nextUndo(box.verse))?.subject, 'channelverse: ada: voice');
  const listed = await call('GET', '/verse/characters');
  assert.deepEqual((listed.body!.characters as {id: string; voice: unknown}[]).find((c) => c.id === 'ada')?.voice, FISH);

  const again = await call('PUT', '/verse/entries/ada/voice', {voice: FISH});
  assert.equal(again.status, 200);
  assert.equal(await lastEntry(box.verse), n0 + 1, 'the same voice again changes nothing');

  await syncVerse('test');
  assert.deepEqual(entry('ada')?.voice, FISH, 'a sync keeps it');

  assert.deepEqual(await call('PUT', '/verse/entries/ada/voice', {voice: null}), {status: 200, body: {ok: true}});
  assert.equal(entry('ada')?.voice, undefined, 'null clears it');
  assert.equal(await undoVerse(), 'channelverse: ada: voice');
  assert.deepEqual(entry('ada')?.voice, FISH, 'undo brings the cleared voice back');
});

test('an unknown id is 404, a malformed request 400, and a busy Channelverse 409 with the code the shell reads', async () => {
  assert.equal((await call('PUT', '/verse/entries/nobody/voice', {voice: FISH})).status, 404);
  const bad = async (url: string, body: unknown) => {
    const out = await call('PUT', url, body);
    assert.equal(out.status, 400, JSON.stringify(body));
    return String(out.body!.error);
  };
  assert.match(await bad('/verse/entries/ada/voice', {}), /voice is missing/);
  assert.match(await bad('/verse/entries/ada/voice', {voice: FISH, colour: 'red'}), /unknown field "colour"/);
  assert.match(await bad('/verse/entries/ada/voice', {voice: {...FISH, id: 'no/slashes'}}), /voice\.id must match/);
  assert.match(await bad('/verse/entries/ada/voice', {voice: {...FISH, title: 'x'.repeat(121)}}), /at most 120 characters/);
  assert.match(await bad('/verse/entries/ada/voice', {voice: {id: 'abc', title: 't'}}), /Fish Audio voice/);
  assert.match(await bad('/verse/entries/lamp/voice', {voice: FISH}), /only a character has a voice; "lamp" is filed under props/);
  assert.match(await bad('/verse/entries/Not_An_Id/voice', {voice: FISH}), /not a Channelverse entry id/);

  const before = await lastEntry(box.verse);
  busy = true;
  try {
    const out = await call('PUT', '/verse/entries/zed/voice', {voice: FISH});
    assert.equal(out.status, 409);
    assert.equal(out.body!.code, 'busy');
    await assert.rejects(setVoices([{id: 'zed', voice: FISH}], 'stage play of p'), {status: 409});
  } finally {
    busy = false;
  }
  assert.equal(entry('zed')?.voice, undefined);
  assert.equal(await lastEntry(box.verse), before, 'a refused link leaves no step');
});

test('several voices set together are one step, and an id that is not there sets none of them', async () => {
  const before = await lastEntry(box.verse);
  const other = {...FISH, id: 'zzz999'};
  await assert.rejects(setVoices([{id: 'zed', voice: other}, {id: 'gone', voice: other}], 'stage play of p'), {status: 404});
  assert.equal(entry('zed')?.voice, undefined);
  const changed = await setVoices([{id: 'zed', voice: other}, {id: 'bea', voice: FISH}], 'stage play of p');
  assert.deepEqual(changed, ['zed', 'bea']);
  assert.equal(await lastEntry(box.verse), before + 1);
  assert.equal((await nextUndo(box.verse))?.subject, 'channelverse: voices (stage play of p)');
  assert.deepEqual([entry('zed')?.voice, entry('bea')?.voice], [other, FISH]);
});
