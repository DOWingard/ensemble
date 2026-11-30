// The Channelverse commands of the agent CLI, run as an agent runs them: the real script against
// the real routes, through the lock the application puts in front of the server.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import type {Health, Place, Project} from '../shared/types';
import {anchors, comp, makeProject, verseSandbox, writeFile} from './fixtures/verse';

// A port of our own: the server only answers requests addressed to the port it is configured for.
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const {port} = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

// The configuration is read when the server modules load, so the sandbox is set up first.
const box = verseSandbox('verse-cli-test');
const port = await freePort();
process.env.STUDIO_PORT = String(port);
process.env.STUDIO_TOKEN = 'a-test-token';

const {default: express} = await import('express');
const {lockServer} = await import('@ensemble/lock');
const {agentCliEnv, CONFIG} = await import('../server/config');
const {ensureHistory} = await import('../server/history');
const {allowedHosts} = await import('../server/hub');
const store = await import('../server/projects/store');
const {apiRouter} = await import('../server/routes');
const {readRegistry} = await import('../server/verse/registry');
const {lockedVerse, patchEntry, registerVerseBusy, syncVerse, syncVerseHeld} = await import('../server/verse/sync');
const {readBase} = await import('../server/verse/writeback');

const CLI = fileURLToPath(new URL('../bin/studio.mjs', import.meta.url));
const verse = box.verse;
const entry = (id: string) => readRegistry(verse).entries.find((e) => e.id === id);

// ---- what the Channelverse holds
const FOUNDER = comp('Founder', "import {COAT} from './founder.look';\n", 'A founder in a long coat. Faces right.');
const LOOK = 'export const COAT = 1;\n';
const STREET: Place = {id: 'high-street', dimension: '2d', description: 'A row of shops on one ground line', meaning: 'the market', extent: {x0: 0, x1: 3840, groundY: 860}, anchors: [{name: 'shop-door', at: [1300, 860]}]};
box.write('shared/cast/founder.tsx', FOUNDER);
box.write('shared/cast/founder.look.ts', LOOK);
box.write('shared/cast/rival.tsx', comp('Rival'));
box.write('shared/cast/investor.tsx', comp('Investor'));
box.write('shared/cast/logo.tsx', comp('Logo'));
box.write('shared/cast/banner.tsx', comp('Banner', "import {HEIGHT} from './util';\n"));
box.write('shared/cast/util.tsx', 'export const HEIGHT = 300;\n');
box.write('shared/world/high-street.tsx', comp('HighStreet', "import {HIGH_STREET} from './high-street.anchors';\n"));
box.write('shared/world/high-street.anchors.ts', anchors('HIGH_STREET'));
await lockedVerse(() => syncVerseHeld('test', new Map([['high-street', {place: STREET, description: STREET.description}]])));
await patchEntry('founder', {kind: 'figure', description: 'A stubborn founder in a long coat'}, 'user');
await patchEntry('rival', {kind: 'figure', description: 'A rival founder in grey'}, 'user');
await patchEntry('investor', {kind: 'figure', description: 'A tall figure with a briefcase'}, 'user');
await patchEntry('logo', {status: 'retired', description: 'The old founder logo'}, 'user');

/** A saved project, at rest unless `extra` says otherwise. */
const project = async (id: string, files: Record<string, string> = {}, extra: Partial<Project> = {}) => {
  const dir = makeProject(box.projects, id, files, extra);
  await ensureHistory(dir);
  return dir;
};
const second = await project('second-video-cd34');
await project('still-building-ef56', {}, {mode: 'auto', build: {state: 'running'}});

// ---- the server, locked as the application runs it
const app = express();
const server = http.createServer(app);
lockServer(server, {hosts: allowedHosts(), token: CONFIG.token, log: () => undefined});
app.use('/api', apiRouter({health: () => ({ok: true}) as Health}));
await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));

test.after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  box.cleanup();
});

type Ran = {code: number | null; out: Record<string, unknown> | null; err: {level: string; message: string; status?: number}[]};
/** Runs the CLI as an agent of `projectId` does. */
const cli = (projectId: string, args: string[], env: Record<string, string> = {}): Promise<Ran> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {env: {PATH: process.env.PATH ?? '', ...agentCliEnv(projectId), ...env}, stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.once('error', reject);
    child.once('close', (code) =>
      resolve({code, out: stdout.trim() ? JSON.parse(stdout) : null, err: stderr.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l))}),
    );
  });
const ids = (r: Ran) => (r.out!.hits as string[]).map((line) => /^- (\S+) \|/.exec(line)![1]);

test('search prints one line per entry, the ones with the most matched words first', async () => {
  const r = await cli('second-video-cd34', ['verse', 'search', 'stubborn', 'founder']);
  assert.equal(r.code, 0);
  assert.equal(r.out!.query, 'stubborn founder');
  assert.deepEqual(r.out!.hits, [
    '- founder | Character | math | 2d | A stubborn founder in a long coat',
    '- logo | Prop | math | 2d | The old founder logo | retired',
    '- rival | Character | math | 2d | A rival founder in grey',
  ]);

  const all = await cli('second-video-cd34', ['verse', 'search']);
  assert.deepEqual(ids(all), ['banner', 'founder', 'high-street', 'investor', 'logo', 'rival'], 'no words: everything, by id');
  assert.match((all.out!.hits as string[])[2], /^- high-street \| Set \| math \| 2d \| A row of shops on one ground line \| anchors: shop-door \| 2d 3840 px wide, ground at 860$/, 'a place comes with what a scene needs to stand things in it');

  const none = await cli('second-video-cd34', ['verse', 'search', 'submarine']);
  assert.equal(none.code, 0);
  assert.deepEqual(none.out!.hits, []);
  assert.match(String(none.out!.note), /nothing in the Channelverse matches/);
});

test('search honours --category and --stack; a flag it does not know ends with exit code 2', async () => {
  assert.deepEqual(ids(await cli('second-video-cd34', ['verse', 'search', 'founder', '--category', 'characters'])), ['founder', 'rival']);
  assert.deepEqual(ids(await cli('second-video-cd34', ['verse', 'search', '--category', 'sets'])), ['high-street']);
  assert.deepEqual(ids(await cli('second-video-cd34', ['verse', 'search', '--stack', 'math', 'briefcase'])), ['investor']);

  const unknown = await cli('second-video-cd34', ['verse', 'search', 'x', '--kind', 'figure']);
  assert.equal(unknown.code, 2);
  assert.equal(unknown.out, null);
  assert.match(unknown.err[0].message, /verse search: unknown option --kind \(known: --category, --stack\)/);
  const missing = await cli('second-video-cd34', ['verse', 'search', 'x', '--category']);
  assert.equal(missing.code, 2);
  assert.match(missing.err[0].message, /--category needs a value/);
  const refused = await cli('second-video-cd34', ['verse', 'search', 'x', '--category', 'vehicles']);
  assert.equal(refused.code, 2);
  assert.match(refused.err[0].message, /unknown category "vehicles"; one of: characters, props, sets/);
  assert.equal((await cli('second-video-cd34', ['verse', 'search', 'x', '--stack', 'crayon'])).code, 2);
});

test('show gives one entry with the files it is made of and what they export', async () => {
  const r = await cli('second-video-cd34', ['verse', 'show', 'founder']);
  assert.equal(r.code, 0);
  assert.deepEqual(
    [r.out!.id, r.out!.category, r.out!.stack, r.out!.kind, r.out!.variants, r.out!.description, r.out!.status, r.out!.version],
    ['founder', 'characters', 'math', 'figure', ['2d'], 'A stubborn founder in a long coat', 'active', entry('founder')!.version],
  );
  const files = r.out!.files as {path: string; exports: string[]; doc: string}[];
  assert.deepEqual(files.map((f) => [f.path, f.exports]), [['shared/cast/founder.tsx', ['Founder']]]);
  assert.match(files[0].doc, /A founder in a long coat\. Faces right\./, 'the comment a scene writer reads');

  const place = await cli('second-video-cd34', ['verse', 'show', 'high-street']);
  assert.deepEqual([place.out!.category, place.out!.extent, place.out!.anchors], ['sets', STREET.extent, STREET.anchors], 'a place comes with its geometry');
  assert.deepEqual((place.out!.files as {path: string}[]).map((f) => f.path), ['shared/world/high-street.tsx', 'shared/world/high-street.anchors.ts']);
  assert.equal((await cli('second-video-cd34', ['verse', 'show', 'logo'])).out!.status, 'retired');

  const dog = await cli('second-video-cd34', ['verse', 'show', 'dog']);
  assert.equal(dog.code, 1);
  assert.equal(dog.err[0].status, 404);
  assert.match(dog.err[0].message, /no Channelverse entry "dog"/);
  const bad = await cli('second-video-cd34', ['verse', 'show', 'Not An Id']);
  assert.equal(bad.code, 1);
  assert.match(bad.err[0].message, /needs the id of a Channelverse entry/);
  assert.equal((await cli('never-made-ij90', ['verse', 'search'])).err[0].status, 404, 'a project that does not exist is told so');
});

test('use copies an entry into the project as it is, and the project remembers what it took', async () => {
  const r = await cli('second-video-cd34', ['verse', 'use', 'founder']);
  assert.equal(r.code, 0);
  assert.deepEqual([r.out!.id, r.out!.category, r.out!.version, r.out!.files, r.out!.written], ['founder', 'characters', entry('founder')!.version, ['shared/cast/founder.look.ts', 'shared/cast/founder.tsx'], ['shared/cast/founder.look.ts', 'shared/cast/founder.tsx']]);
  assert.match(String(r.out!.note), /use it unchanged/);
  assert.equal(fs.readFileSync(path.join(second, 'shared/cast/founder.tsx'), 'utf8'), FOUNDER);
  assert.equal(fs.readFileSync(path.join(second, 'shared/cast/founder.look.ts'), 'utf8'), LOOK, 'with the helper it is made of');
  const base = readBase(second);
  assert.deepEqual([base.reused, base.shared, Object.keys(base.files)], [['founder'], ['founder'], ['shared/cast/founder.look.ts', 'shared/cast/founder.tsx']]);
  assert.equal(await store.hasUnsaved(await store.loadProject('second-video-cd34')), true, 'the copy is an unsaved change like any other');
  assert.equal(fs.existsSync(path.join(second, '.studio/saved-verse-base.json')), false, 'and so is what the project remembers, until it is saved');

  const again = await cli('second-video-cd34', ['verse', 'use', 'founder']);
  assert.deepEqual([again.code, again.out!.written], [0, []]);
  assert.match(String(again.out!.note), /already holds it/);

  // Saved, the project holds the entry as the Channelverse has it: nothing to give, one more use.
  assert.equal((await store.saveProject('second-video-cd34')).verse, null);
  assert.deepEqual(readBase(second, '.studio/saved-verse-base.json').shared, ['founder']);

  // The Channelverse moves on; the project left its copy alone, so it can take the newer one.
  box.write('shared/cast/founder.look.ts', 'export const COAT = 2;\n');
  await syncVerse('repainted');
  const newer = await cli('second-video-cd34', ['verse', 'use', 'founder']);
  assert.deepEqual(newer.out!.written, ['shared/cast/founder.look.ts']);
  assert.equal(fs.readFileSync(path.join(second, 'shared/cast/founder.look.ts'), 'utf8'), 'export const COAT = 2;\n');
});

test('use never replaces what the project made, and refuses what cannot be copied', async () => {
  // The project has its own rival: the Channelverse's is not copied over it.
  writeFile(second, 'shared/cast/rival.tsx', comp('Rival', '', 'this video\'s own'));
  const clash = await cli('second-video-cd34', ['verse', 'use', 'rival']);
  assert.equal(clash.code, 1);
  assert.equal(clash.err[0].status, 409);
  assert.match(clash.err[0].message, /shared\/cast\/rival\.tsx is in this project with other content; rival is not copied over it/);
  assert.equal(fs.readFileSync(path.join(second, 'shared/cast/rival.tsx'), 'utf8'), comp('Rival', '', 'this video\'s own'));

  const retired = await cli('second-video-cd34', ['verse', 'use', 'logo']);
  assert.deepEqual([retired.code, retired.err[0].status], [1, 409]);
  assert.match(retired.err[0].message, /logo cannot be used: it is retired/);
  const leaky = await cli('second-video-cd34', ['verse', 'use', 'banner']);
  assert.match(leaky.err[0].message, /banner cannot be used: it is not self-contained \(shared\/cast\/banner\.tsx imports \.\/util\)/);
  assert.equal(fs.existsSync(path.join(second, 'shared/cast/banner.tsx')), false, 'not one file of it is copied');
  assert.equal((await cli('second-video-cd34', ['verse', 'use', 'nobody'])).err[0].status, 404);

  const building = await cli('still-building-ef56', ['verse', 'use', 'founder']);
  assert.deepEqual([building.code, building.err[0].status], [1, 409]);
  assert.match(building.err[0].message, /a build takes what its treatment marks for reuse from the Channelverse by itself/);
  const self = await cli('verse', ['verse', 'use', 'founder']);
  assert.deepEqual([self.code, self.err[0].status], [1, 400]);

  // While the Channelverse agent writes, what is on disk there is half its work.
  let writing = true;
  registerVerseBusy('cli-test-agent', () => writing);
  const busy = await cli('second-video-cd34', ['verse', 'use', 'investor']);
  assert.deepEqual([busy.code, busy.err[0].status], [1, 409]);
  assert.match(busy.err[0].message, /the Channelverse agent is working/);
  writing = false;
  assert.equal((await cli('second-video-cd34', ['verse', 'use', 'investor'])).code, 0);
});

test('describe is the Channelverse agent\'s alone, and registers a file it has just written', async () => {
  const refused = await cli('second-video-cd34', ['verse', 'describe', 'rival', '--description', 'someone else']);
  assert.equal(refused.code, 1);
  assert.equal(refused.err[0].status, 403);
  assert.match(refused.err[0].message, /only the Channelverse agent may describe entries/);
  assert.equal(entry('rival')!.description, 'A rival founder in grey');

  box.write('shared/cast/dog.tsx', comp('Dog'));
  const done = await cli('verse', ['verse', 'describe', 'dog', '--kind', 'crowd', '--description', 'A pack of small dogs']);
  assert.equal(done.code, 0);
  assert.deepEqual(done.out, {id: 'dog', line: '- dog | Character | math | 2d | A pack of small dogs', category: 'characters', kind: 'crowd', description: 'A pack of small dogs', pages: ['m-dog']});
  const dog = entry('dog')!;
  assert.deepEqual([dog.kind, dog.category, dog.description, dog.createdIn], ['crowd', 'characters', 'A pack of small dogs', 'verse']);
  assert.ok(box.exists('scenes/m-dog.tsx'), 'it has its page at once');
  assert.equal((await cli('verse', ['verse', 'describe', 'dog', '--category', 'props'])).out!.category, 'props');

  // Whether an entry is retired is the creator's to set, not an agent's.
  const status = await cli('verse', ['verse', 'describe', 'dog', '--status', 'retired']);
  assert.equal(status.code, 1);
  assert.match(status.err[0].message, /unknown option --status/);
  const raw = await fetch(`http://127.0.0.1:${port}/api/verse/entries/dog/describe?project=verse`, {method: 'POST', headers: {'content-type': 'application/json', 'x-ensemble-token': 'a-test-token'}, body: JSON.stringify({status: 'retired'})});
  assert.equal(raw.status, 400);
  assert.match(((await raw.json()) as {error: string}).error, /unknown field "status"/);
  assert.equal(entry('dog')!.status, 'active');

  assert.equal((await cli('verse', ['verse', 'describe', 'dog'])).code, 1, 'with nothing to say it is refused');
  const kind = await cli('verse', ['verse', 'describe', 'dog', '--kind', 'animal']);
  assert.equal(kind.code, 1);
  assert.match(kind.err[0].message, /kind must be one of figure, crowd, prop, set, object3d/);
  assert.equal((await cli('verse', ['verse', 'describe', 'nobody', '--description', 'x'])).err[0].status, 404);
  assert.match((await cli('verse', ['verse', 'rename', 'dog'])).err[0].message, /verse: use `verse search/);
});

test('the creator\'s edit goes through the tab\'s route: reword, file elsewhere, retire', async () => {
  const patch = (id: string, body: unknown) => fetch(`http://127.0.0.1:${port}/api/verse/entries/${id}`, {method: 'PATCH', headers: {'content-type': 'application/json', 'x-ensemble-token': 'a-test-token'}, body: JSON.stringify(body)});
  const ok = await patch('investor', {status: 'retired', description: 'Money looking for a founder'});
  assert.equal(ok.status, 200);
  const view = (await ok.json()) as {cards: {id: string; status: string; description: string}[]};
  assert.deepEqual(view.cards.filter((c) => c.id === 'investor').map((c) => [c.status, c.description]), [['retired', 'Money looking for a founder']]);
  assert.equal((await patch('investor', {})).status, 400);
  assert.equal((await patch('investor', {status: 'flagged'})).status, 400);
  assert.equal((await patch('investor', {tier: 'recurring'})).status, 400);
  assert.equal((await patch('investor', {description: 7})).status, 400);
  assert.equal((await patch('nobody', {status: 'retired'})).status, 404);

  const got = await fetch(`http://127.0.0.1:${port}/api/verse`, {headers: {'x-ensemble-token': 'a-test-token'}});
  assert.equal(got.status, 200);
  assert.ok(((await got.json()) as {cards: unknown[]}).cards.length >= 7);
});

test('the commands pass the server\'s lock with the agent\'s token, and are refused without it', async () => {
  const r = await cli('second-video-cd34', ['verse', 'search', 'founder'], {STUDIO_TOKEN: ''});
  assert.equal(r.code, 1);
  assert.equal(r.out, null);
  const raw = await fetch(`http://127.0.0.1:${port}/api/verse/search?project=second-video-cd34&q=founder`);
  assert.equal(raw.status, 401);
});
