// The Channelverse's reserved project id and what stands around it: the id in the project store,
// the gate ahead of the project routes (walked against the router's real route table), the
// closure and version of an entry's files, the references the Channelverse and the sounds validate
// for themselves, and the hooks a job other than a build uses to run in a build's place.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import express from 'express';
import {parseSoundRef, validSoundRef} from '../shared/sound';
import type {Health, Project} from '../shared/types';
import {VERSE_ID, parseVerseRef, validVerseRef} from '../shared/verse';
import type {Tree} from '../server/build/closure';
import type {JobHandle} from '../server/build/pipeline';

// CONFIG reads its folders at import time, so they are set before the modules load.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-verse-gate-'));
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
process.env.STUDIO_VERSE_DIR = path.join(root, 'the-verse');
const store = await import('../server/projects/store');
const {refuseVerse} = await import('../server/projects/errors');
const {ensureHistory} = await import('../server/history');
const {apiRouter} = await import('../server/routes');
const {VERSE_ROUTES, verseGate} = await import('../server/verse/gate');
const {CONFIG} = await import('../server/config');
const closure = await import('../server/build/closure');
const pipeline = await import('../server/build/pipeline');
const {projectToolPolicy} = await import('../server/agent/claude');

const SCENE = (title: string, beat = 0) => `// @scene beat=${beat} title="${title}"\nexport default function S() {\n  return null;\n}\n`;

/** A saved project with one scene, in `dir`. `viewable`: the project's view will be asked for.
 * Computing a view starts the render queue, which renders every scene source it finds and encodes
 * the clip shown for scenes without one; a test must do neither, so such a project has no scene
 * source on disk and that clip in place. */
const makeProjectIn = async (dir: string, id: string, viewable = false) => {
  fs.mkdirSync(path.join(dir, 'scenes'), {recursive: true});
  if (viewable) {
    fs.mkdirSync(path.join(dir, '.studio', 'preview'), {recursive: true});
    fs.writeFileSync(path.join(dir, '.studio', 'preview', 'filler-1920x1080-60.mp4'), 'stand-in');
  } else {
    fs.writeFileSync(path.join(dir, 'scenes', 's01.tsx'), SCENE('s01'));
  }
  const now = new Date().toISOString();
  const project: Project = {
    version: 1,
    id,
    name: 'Working title',
    createdAt: now,
    updatedAt: now,
    fps: 60,
    width: 1920,
    height: 1080,
    audio: null,
    brief: '',
    mode: 'quantitative',
    build: {state: 'done'},
    scenes: [{id: 's01', title: 's01', beat: 0, file: 'scenes/s01.tsx', origin: 'build', createdAt: now}],
    timeline: {slots: [{beat: 0, sceneId: 's01'}]},
    agent: {sessionId: null, sessionStartedAt: null},
    exports: {},
  };
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(project, null, 2));
  await ensureHistory(dir);
  return dir;
};
const makeProject = (id: string, viewable = false) => makeProjectIn(path.join(root, 'projects', id), id, viewable);
const makeVerse = () => makeProjectIn(CONFIG.verseDir, VERSE_ID);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- the reserved id in the store

test('the reserved id resolves to the Channelverse folder, outside the projects folder', () => {
  assert.equal(CONFIG.verseDir, path.join(root, 'the-verse'));
  assert.equal(store.projectDir(VERSE_ID), CONFIG.verseDir);
  assert.equal(store.projectDir('some-video-ab12'), path.join(root, 'projects', 'some-video-ab12'));
  assert.throws(() => store.projectDir('Verse'), {status: 400});
  assert.throws(() => store.projectDir('../verse'), {status: 400});
});

test('the Channelverse never has unsaved changes and is never listed', async () => {
  const verse = await makeVerse();
  const other = await makeProject('plain-aaaa');
  // The same unrecorded change in both: unsaved for the project, nothing to save for the Channelverse.
  fs.writeFileSync(path.join(verse, 'scenes', 's02.tsx'), SCENE('s02', 1));
  fs.writeFileSync(path.join(other, 'scenes', 's02.tsx'), SCENE('s02', 1));
  assert.equal(await store.hasUnsaved(await store.loadProject('plain-aaaa')), true);
  assert.equal(await store.hasUnsaved(await store.loadProject(VERSE_ID)), false);

  // A folder of that name inside the projects folder is no project either.
  await makeProjectIn(path.join(root, 'projects', VERSE_ID), VERSE_ID);
  const listed = (await store.listProjects()).map((p) => p.id);
  assert.ok(listed.includes('plain-aaaa'));
  assert.ok(!listed.includes(VERSE_ID));
});

test('what a project can do and the Channelverse cannot is refused with a 409 that says why', async () => {
  await makeVerse();
  await makeProject('plain-aaaa');
  assert.doesNotThrow(() => refuseVerse('plain-aaaa', 'is not built'));
  assert.throws(() => refuseVerse(VERSE_ID, 'is not built'), {status: 409, message: 'the channelverse is not built'});
  const notSaved = {status: 409, message: 'the channelverse is not saved: every change to it takes effect at once'};
  await assert.rejects(store.saveProject(VERSE_ID), notSaved);
  await assert.rejects(store.saveProjectAs(VERSE_ID, 'A copy'), notSaved);
  await assert.rejects(store.discardChanges(VERSE_ID), {status: 409, message: 'the channelverse has nothing to discard: use Undo'});
  await assert.rejects(store.updateProjectStyle(VERSE_ID), {status: 409, message: 'the channelverse has no style of its own'});
  assert.throws(() => pipeline.startBuild(VERSE_ID), {status: 409, message: /^the channelverse is not built/});
  assert.throws(() => pipeline.retryBuild(VERSE_ID), {status: 409});
  assert.equal(pipeline.isBuilding(VERSE_ID), false);
  assert.equal(fs.existsSync(path.join(CONFIG.verseDir, '.studio', 'saved-project.json')), false);
});

// ---------------------------------------------------------------- the gate

type Answer = {status: number; body: any};
const request = (port: number, method: string, url: string, body?: unknown): Promise<Answer> =>
  new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    // The API answers only to the studio's own host name, whatever port the test server got.
    const req = http.request({host: '127.0.0.1', port, path: url, method, headers: {host: `127.0.0.1:${CONFIG.port}`, ...(data ? {'content-type': 'application/json', 'content-length': Buffer.byteLength(data)} : {})}}, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null});
        } catch {
          resolve({status: res.statusCode ?? 0, body: text});
        }
      });
    });
    req.on('error', reject);
    req.end(data);
  });
/** A request whose body, and whose answer, are bytes (a file going up, a file coming back). */
const sendBytes = (port: number, method: string, url: string, data?: Buffer, type = 'application/octet-stream'): Promise<{status: number; type: string; body: Buffer}> =>
  new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: url, method, headers: {host: `127.0.0.1:${CONFIG.port}`, ...(data ? {'content-type': type, 'content-length': data.length} : {})}}, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), body: Buffer.concat(chunks)}));
    });
    req.on('error', reject);
    req.end(data);
  });
const listen = async (app: express.Express) => {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {server, port: (server.address() as AddressInfo).port};
};

const router = apiRouter({health: () => ({ok: true}) as Health});
/** Every route of the API as the router registered it: "METHOD path". */
const ROUTES: string[] = (router as unknown as {stack: {route?: {path: string; methods: Record<string, boolean>}}[]}).stack.flatMap((layer) =>
  layer.route ? Object.keys(layer.route.methods).map((m) => `${m.toUpperCase()} ${layer.route!.path}`) : [],
);
const PROJECT_ROUTES = ROUTES.filter((r) => /^[A-Z]+ \/projects\/:id(\/|$)/.test(r));
/** A request that route answers, for one project id. */
const sample = (route: string, id: string) => {
  const [method, pattern] = route.split(' ');
  return {method, url: pattern.replace(':id', id).replace(/:[A-Za-z]+/g, 'x1').replace(/\*[A-Za-z]+/, 'a/b.png')};
};

// The gate alone, with a stand-in for every route behind it: the real handlers of the listed
// routes (the chat among them) never run here.
const gateApp = express();
gateApp.use(verseGate);
gateApp.use((_req, res) => {
  res.json({passed: true});
});
gateApp.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status((err as {status?: number}).status ?? 500).json({error: (err as Error).message});
});
const gate = await listen(gateApp);
const throughGate = (method: string, url: string) => request(gate.port, method, url);

const api = express();
api.use('/api', router);
const real = await listen(api);
const call = (method: string, url: string, body?: unknown) => request(real.port, method, `/api${url}`, body);

test('every listed route exists in the router under exactly that name', () => {
  assert.ok(PROJECT_ROUTES.length > 40, 'the walk found the project routes');
  for (const route of VERSE_ROUTES) assert.ok(ROUTES.includes(route), `${route} is listed for the Channelverse but the router has no such route`);
  assert.equal(new Set(VERSE_ROUTES).size, VERSE_ROUTES.length);
});

test('for the Channelverse only the listed project routes pass; every other one answers 409', async () => {
  for (const route of PROJECT_ROUTES) {
    const {method, url} = sample(route, VERSE_ID);
    const r = await throughGate(method, url);
    if (VERSE_ROUTES.includes(route)) {
      assert.deepEqual(r, {status: 200, body: {passed: true}}, `${route} is listed and must pass`);
    } else {
      assert.equal(r.status, 409, `${route} is not listed and must be refused`);
      assert.match(r.body.error, /^the channelverse /, route);
    }
  }
});

test('the gate stands in nobody else\'s way', async () => {
  for (const route of PROJECT_ROUTES) {
    const {method, url} = sample(route, 'plain-aaaa');
    assert.equal((await throughGate(method, url)).status, 200, `${route} for a project`);
  }
  for (const route of ROUTES.filter((r) => !PROJECT_ROUTES.includes(r))) {
    const {method, url} = sample(route, VERSE_ID);
    assert.equal((await throughGate(method, url)).status, 200, route);
  }
  // Not the reserved id: the route itself says what is wrong with it.
  assert.equal((await throughGate('POST', '/projects/Verse/save')).status, 200);
  assert.equal((await throughGate('POST', '/projects/verse-ab12/save')).status, 200);
  assert.equal((await throughGate('POST', '/projects/%E0%A4%A/save')).status, 200);
});

test('the gate reads a request the way the router does', async () => {
  const refused = [
    ['POST', '/projects/%76erse/save'],
    ['POST', '/PROJECTS/verse/save'],
    ['POST', '/projects/verse/save/'],
    ['POST', '/projects/verse//save'],
    ['PUT', '/projects/verse/chat'],
    ['POST', '/projects/verse'],
    ['DELETE', '/projects/verse'],
    ['GET', '/projects/verse/files'],
    ['POST', '/projects/verse/a-route-added-later'],
  ];
  for (const [method, url] of refused) assert.equal((await throughGate(method, url)).status, 409, `${method} ${url}`);
  const passed = [
    ['GET', '/projects/verse'],
    ['GET', '/projects/verse/'],
    ['HEAD', '/projects/verse'],
    ['GET', '/projects/%76erse'],
    ['POST', '/projects/verse/chat/'],
    ['POST', '/Projects/verse/Chat/Stop'],
    ['GET', '/projects/verse/files/.studio/stills/m-founder-f30-0a1b2c.png'],
    ['HEAD', '/projects/verse/files/.studio/thumbs/m-founder.jpg'],
  ];
  for (const [method, url] of passed) assert.equal((await throughGate(method, url)).status, 200, `${method} ${url}`);
});

test('a refusal says what the Channelverse does not have or do', async () => {
  const why = async (method: string, url: string) => (await throughGate(method, url)).body.error;
  assert.equal(await why('POST', '/projects/verse/save'), 'the channelverse is not saved: every change to it takes effect at once');
  assert.equal(await why('POST', '/projects/verse/save-as'), 'the channelverse is not saved: every change to it takes effect at once');
  assert.equal(await why('POST', '/projects/verse/discard'), 'the channelverse has nothing to discard: use Undo');
  assert.equal(await why('POST', '/projects/verse/build/retry'), 'the channelverse is not built');
  assert.equal(await why('POST', '/projects/verse/review/approve'), 'the channelverse is not built');
  assert.equal(await why('POST', '/projects/verse/style/update'), 'the channelverse has no style of its own');
  assert.equal(await why('POST', '/projects/verse/export/mp4'), 'the channelverse cannot be exported');
  assert.equal(await why('PUT', '/projects/verse/audio-mix'), 'the channelverse has no audio mix');
  assert.equal(await why('GET', '/projects/verse/assets'), 'the channelverse has no assets');
  assert.equal(await why('DELETE', '/projects/verse'), 'the channelverse cannot be renamed or deleted');
  // Only a plain word of the request is repeated in the answer.
  assert.equal(await why('POST', '/projects/verse/%3Cscript%3E'), 'the channelverse does not answer this request');
});

// What the agents working in the Channelverse run from the command line, and the route each
// command asks.
const CLI_ROUTES: Record<string, string> = {
  info: 'GET /projects/:id',
  words: 'GET /projects/:id/timings',
  check: 'POST /projects/:id/check',
  still: 'POST /projects/:id/stills',
  stills: 'POST /projects/:id/stills',
};

test('the commands the Channelverse agents run pass the gate', () => {
  for (const [command, route] of Object.entries(CLI_ROUTES)) assert.ok(VERSE_ROUTES.includes(route), `studio ${command} asks ${route}`);
  // The command line tool asks exactly these paths.
  const cli = fs.readFileSync(path.join(CONFIG.studioDir, 'bin', 'studio.mjs'), 'utf8');
  for (const part of ["api('GET', `/projects/${id}`)", "api('GET', `/projects/${id}/timings`)", "api('POST', `/projects/${id}/check`", "api('POST', `/projects/${id}/stills`"]) {
    assert.ok(cli.includes(part), `bin/studio.mjs no longer contains ${part}; the table above needs another look`);
  }
});

const VERSE_DOC = path.join(CONFIG.studioDir, 'server', 'prompts', 'verse-CLAUDE.md');
test('every command the Channelverse document names passes the gate', {skip: fs.existsSync(VERSE_DOC) ? false : 'the Channelverse document is not written yet'}, () => {
  const doc = fs.readFileSync(VERSE_DOC, 'utf8');
  // Commands as the document writes them: "- `check [pageId…]`" or "`studio check`".
  const named = new Set([...doc.matchAll(/`(?:studio )?(info|words|check|stills?|place|design-check|seams?|contact|promo-check|promo-stills?|promo-words)\b/g)].map((m) => m[1]));
  for (const command of named) {
    assert.ok(CLI_ROUTES[command], `the document names \`${command}\`, which the Channelverse does not answer`);
    assert.ok(VERSE_ROUTES.includes(CLI_ROUTES[command]));
  }
});

test('through the real router: a listed route answers for the Channelverse, the others refuse', async () => {
  await makeVerse();
  await makeProject('plain-aaaa');
  const chat = await call('GET', '/projects/verse/chat');
  assert.deepEqual(chat, {status: 200, body: {sessionId: null, messages: []}});

  const save = await call('POST', '/projects/verse/save', {});
  assert.deepEqual(save, {status: 409, body: {error: 'the channelverse is not saved: every change to it takes effect at once'}});
  assert.equal((await call('PUT', '/projects/verse/audio-mix', {})).status, 409);
  assert.equal((await call('GET', '/projects/verse/assets')).status, 409);
  assert.equal((await call('POST', '/projects/verse/scene-folders', {ops: []})).status, 409);
  assert.equal((await call('POST', '/projects/%76erse/discard', {})).status, 409);

  // An image for a chat message goes up as the bytes of the file, to the Channelverse's chat as
  // to a project's, and is served back from where it was stored.
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  const upload = (id: string, data: Buffer) => sendBytes(real.port, 'POST', `/api/projects/${id}/chat/images`, data, 'image/png');
  for (const id of ['verse', 'plain-aaaa']) {
    const up = await upload(id, png);
    assert.equal(up.status, 200, id);
    const {path: rel} = JSON.parse(up.body.toString('utf8')) as {path: string};
    assert.match(rel, /^\.studio\/attachments\/[0-9a-f-]{36}\.png$/);
    const back = await sendBytes(real.port, 'GET', `/api/projects/${id}/files/${rel}`);
    assert.deepEqual([back.status, back.type], [200, 'image/png']);
    assert.deepEqual(back.body, png);
  }
  assert.equal((await upload('verse', Buffer.from('not an image'))).status, 400, 'what the sender calls it does not make it an image');
  assert.equal((await upload('verse', Buffer.alloc(0))).status, 400);
  assert.equal((await upload('verse', Buffer.concat([png, Buffer.alloc(10 * 1024 * 1024)]))).status, 413, 'too large is refused before it is stored');
  assert.equal((await upload('no-such-aaaa', png)).status, 404);

  const listed = (await call('GET', '/projects')).body as {id: string}[];
  assert.ok(!listed.some((p) => p.id === VERSE_ID));
  // A project's own routes are untouched.
  assert.equal((await call('GET', '/projects/plain-aaaa/assets')).status, 200);
});

// ---------------------------------------------------------------- references

test('a Channelverse reference is read with only its known fields, or not at all', () => {
  assert.deepEqual(parseVerseRef({kind: 'member', member: 'founder', extra: 1}), {kind: 'member', member: 'founder'});
  assert.deepEqual(parseVerseRef({kind: 'member', member: 'deskLamp'}), {kind: 'member', member: 'deskLamp'});
  const point = {kind: 'member-point', member: 'founder', variant: '3d', frame: 30, x: 10, y: 20.5, hits: [{tag: 'g'}]};
  assert.deepEqual(parseVerseRef({...point, note: 'dropped'}), point);
  const region = {kind: 'member-region', member: 'old-harbour', variant: '2d', frame: 0, polygon: [[0, 0], [10, 0], [10, 10]], bbox: {x: 0, y: 0, w: 10, h: 10}, hits: []};
  assert.deepEqual(parseVerseRef(region), region);

  const bad: unknown[] = [
    null,
    'member',
    {kind: 'member'},
    {kind: 'member', member: 'Founder'},
    {kind: 'member', member: '../founder'},
    {kind: 'member', member: 'a'.repeat(33)},
    {kind: 'scene', member: 'founder'},
    {...point, variant: '3D'},
    {...point, frame: '30'},
    {...point, x: Number.NaN},
    {...point, hits: 'none'},
    {...region, polygon: [[0, 0], [1, 1]]},
    {...region, polygon: [[0, 0], [1, 1], [2]]},
    {...region, bbox: {x: 0, y: 0, w: 10}},
  ];
  for (const raw of bad) assert.equal(parseVerseRef(raw), null, JSON.stringify(raw));
});

test('a sound reference is read with only its known fields, or not at all', () => {
  const sound = {kind: 'sound', sample: 's0123456789ab', name: 'Door slam', generated: true};
  assert.deepEqual(parseSoundRef({...sound, extra: 1}), sound);
  const placed = {...sound, clip: {id: 'k0123456789', channel: 'a3', start: 12.5}};
  assert.deepEqual(parseSoundRef(placed), placed);
  assert.equal(parseSoundRef({...sound, name: `  ${'n'.repeat(300)}  `})?.kind, 'sound');
  assert.equal((parseSoundRef({...sound, name: `  ${'n'.repeat(300)}  `}) as {name: string}).name.length, 120);
  assert.deepEqual(parseSoundRef({kind: 'channel-point', channel: 'a3', time: 4, sceneId: 's02', extra: 1}), {kind: 'channel-point', channel: 'a3', time: 4, sceneId: 's02'});
  assert.deepEqual(parseSoundRef({kind: 'channel-point', channel: 'a3', time: 4, sceneId: 'not a scene'}), {kind: 'channel-point', channel: 'a3', time: 4});

  const bad: unknown[] = [
    null,
    {kind: 'sound'},
    {...sound, sample: 'S0123456789ab'},
    {...sound, sample: 's0123'},
    {...sound, name: 7},
    {...sound, generated: 'yes'},
    {...placed, clip: {id: 'clip-1', channel: 'a3', start: 0}},
    {...placed, clip: {id: 'k0123456789', channel: '', start: 0}},
    {...placed, clip: {id: 'k0123456789', channel: 'a3', start: -1}},
    {kind: 'channel-point', channel: 'a3', time: 90_000},
    {kind: 'channel-point', channel: 'a\u0000b', time: 1},
    {kind: 'member', member: 'founder'},
  ];
  for (const raw of bad) assert.equal(parseSoundRef(raw), null, JSON.stringify(raw));
});

test('Channelverse, sound and channel-point references pass the chat route; malformed scene references do not', async () => {
  const member = {kind: 'member', member: 'founder'};
  const sound = {kind: 'sound', sample: 's0123456789ab', name: 'Door slam', generated: true};
  assert.notEqual(parseVerseRef(member), null);
  assert.notEqual(parseSoundRef(sound), null);
  // References to a Channelverse entry and to a sound are both ones the chat acts on.
  assert.deepEqual(validVerseRef(member), parseVerseRef(member));
  assert.deepEqual(validSoundRef(sound), parseSoundRef(sound));

  // Through the chat route. Every request also carries a source the route refuses after it has
  // looked at the references, so none of them can start a turn.
  await makeProject('plain-aaaa');
  const send = (ref: unknown) => call('POST', '/projects/plain-aaaa/chat', {text: 'look at this', refs: [ref], source: 'not-a-source'});
  const notARef = {status: 400, body: {error: 'refs[0] is not a valid scene, point, region or asset reference'}};
  const passedRefs = {status: 400, body: {error: 'source must be "chat" or "comment"'}};
  assert.deepEqual(await send({kind: 'scene', sceneId: 's01', source: 'sidebar', want: 'everything'}), notARef);
  // A sound, a point on a channel and a scene asking for sound all pass; the route moves on to the next check.
  assert.deepEqual(await send(sound), passedRefs);
  assert.deepEqual(await send({kind: 'channel-point', channel: 'a3', time: 4}), passedRefs);
  assert.deepEqual(await send({kind: 'scene', sceneId: 's01', source: 'sidebar', want: 'sound'}), passedRefs);
  assert.deepEqual(await send({kind: 'scene', sceneId: 's01', source: 'timeline', slot: 0}), passedRefs);
  // So does a reference to a Channelverse entry: it is a reference the chat knows. (Which agent
  // it may be sent to is decided when the message is taken, after these checks.)
  assert.deepEqual(await send(member), passedRefs);
});

// ---------------------------------------------------------------- closures and versions

/** A tree held in memory: path → source. */
const memTree = (files: Record<string, string>): Tree => ({
  read: (rel) => (rel in files ? Buffer.from(files[rel]) : null),
  list: (dir) =>
    Object.keys(files)
      .filter((f) => path.posix.dirname(f) === dir)
      .map((f) => path.posix.basename(f))
      .sort(),
});
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const paths = (c: {files: {path: string}[]}) => c.files.map((f) => f.path);

const FOUNDER = `import React from 'react';\nimport {C} from '@stack/style';\nimport {UNIT} from './founder.look';\nexport const Founder = () => <g data-unit={UNIT} fill={C.text} />;\n`;
const FOUNDER_3D = `import {UNIT} from './founder.look';\nexport type {Pose} from './founder.pose';\nexport const Founder3D = () => null;\n`;

test('an entry is its own files: variants and the helpers named after it', () => {
  const tree = memTree({
    'shared/cast/founder.tsx': FOUNDER,
    'shared/cast/founder.3d.tsx': FOUNDER_3D,
    'shared/cast/founder.look.ts': 'export const UNIT = 180;\n',
    'shared/cast/founder.pose.ts': 'export type Pose = "stand" | "walk";\n',
    'shared/cast/lamp.tsx': 'export const Lamp = () => null;\n',
  });
  const c = closure.memberClosure(tree, 'founder');
  assert.deepEqual(paths(c), ['shared/cast/founder.3d.tsx', 'shared/cast/founder.look.ts', 'shared/cast/founder.pose.ts', 'shared/cast/founder.tsx']);
  assert.deepEqual(c.outside, []);
  assert.equal(c.bytes.get('shared/cast/founder.look.ts')?.toString(), 'export const UNIT = 180;\n');
  assert.deepEqual(closure.memberVariants(tree, 'founder'), ['2d', '3d']);
  assert.deepEqual(closure.memberVariants(tree, 'lamp'), ['2d']);
  // The version is one hash over the paths and the content hashes, in path order.
  assert.equal(c.version, sha(JSON.stringify(c.files.map((f) => [f.path, f.sha256]))));
  assert.equal(c.files[1].sha256, sha('export const UNIT = 180;\n'));
  assert.equal(closure.versionOf(c.files), c.version);
});

test('what a whole video shares never joins a closure: an entry that imports it is not self-contained', () => {
  const files: Record<string, string> = {
    'shared/cast/founder.tsx': `import {W} from './util';\nimport {ACCENT} from '../palette';\nexport const Founder = () => null;\n`,
    'shared/cast/lamp.tsx': `import {Founder} from './founder';\nimport * as cast from './index';\nimport {Label} from '../ui';\nexport const Lamp = () => null;\n`,
    'shared/cast/clerk.tsx': `import {UNIT} from './clerk.look';\nexport const Clerk = () => null;\n`,
    'shared/cast/clerk.look.ts': 'export const UNIT = 170;\n',
    'shared/cast/util.tsx': 'export const W = 4;\n',
    'shared/cast/index.ts': "export * from './founder';\n",
    'shared/palette.ts': 'export const ACCENT = "#000";\n',
    'shared/ui.tsx': 'export const Label = () => null;\n',
  };
  const founder = closure.memberClosure(memTree(files), 'founder');
  assert.deepEqual(paths(founder), ['shared/cast/founder.tsx']);
  assert.deepEqual(founder.outside, ['shared/cast/founder.tsx imports ../palette', 'shared/cast/founder.tsx imports ./util']);
  // Another entry and the generated index are not the entry's own either.
  const lamp = closure.memberClosure(memTree(files), 'lamp');
  assert.deepEqual(paths(lamp), ['shared/cast/lamp.tsx']);
  assert.deepEqual(lamp.outside, ['shared/cast/lamp.tsx imports ../ui', 'shared/cast/lamp.tsx imports ./founder', 'shared/cast/lamp.tsx imports ./index']);

  // So a video that writes its own shared constants moves no entry's version, and one entry's
  // helper moves only that entry.
  const clerk = closure.memberClosure(memTree(files), 'clerk');
  assert.deepEqual(clerk.outside, []);
  const elsewhere = {...files, 'shared/cast/util.tsx': 'export const W = 9;\n', 'shared/palette.ts': 'export const ACCENT = "#fff";\n'};
  assert.equal(closure.memberClosure(memTree(elsewhere), 'founder').version, founder.version);
  assert.equal(closure.memberClosure(memTree(elsewhere), 'clerk').version, clerk.version);
  const changed = {...files, 'shared/cast/clerk.look.ts': 'export const UNIT = 171;\n'};
  assert.notEqual(closure.memberClosure(memTree(changed), 'clerk').version, clerk.version);
  assert.equal(closure.memberClosure(memTree(changed), 'founder').version, founder.version);
});

test('which entry a file belongs to is read from its name', () => {
  const owner = closure.mathOwner;
  assert.deepEqual(owner('shared/cast/founder.tsx'), {dir: 'shared/cast', id: 'founder'});
  assert.deepEqual(owner('shared/cast/founder.3d.tsx'), {dir: 'shared/cast', id: 'founder'});
  assert.deepEqual(owner('shared/cast/night-clerk.look.ts'), {dir: 'shared/cast', id: 'night-clerk'});
  assert.deepEqual(owner('shared/world/old-harbour.anchors.ts'), {dir: 'shared/world', id: 'old-harbour'});
  for (const rel of ['shared/cast/util.tsx', 'shared/cast/util.colors.ts', 'shared/cast/index.ts', 'shared/world/index.ts', 'shared/cast/Founder.tsx', 'shared/cast/parts/founder.tsx', 'shared/palette.ts', 'scenes/s01.tsx', 'shared/cast/founder.json']) {
    assert.equal(owner(rel), null, rel);
  }
  assert.equal(closure.mathAllowed('shared/cast/founder.tsx', 'shared/cast/founder.look.ts'), true);
  assert.equal(closure.mathAllowed('shared/cast/founder.3d.tsx', 'shared/cast/founder.tsx'), true);
  assert.equal(closure.mathAllowed('shared/cast/founder.tsx', 'shared/cast/founder-two.tsx'), false);
  assert.equal(closure.mathAllowed('shared/cast/founder.tsx', 'shared/world/founder.anchors.ts'), false);
  assert.equal(closure.mathAllowed('scenes/s01.tsx', 'shared/cast/founder.tsx'), false);
});

test('a place is its component and its anchors, in the medium it lives in', () => {
  const tree = memTree({
    'shared/world/old-harbour.tsx': `import {EXTENT} from './old-harbour.anchors';\nimport {Founder} from '../cast/founder';\nexport const OldHarbour = () => null;\n`,
    'shared/world/old-harbour.anchors.ts': 'export const EXTENT = {w: 4000, h: 1080};\n',
    'shared/world/rooftop.3d.tsx': `import {ANCHORS} from './rooftop.anchors';\nimport {tiles} from './rooftop.tiles';\nexport const Rooftop = () => null;\n`,
    'shared/world/rooftop.anchors.ts': 'export const ANCHORS = {};\n',
    'shared/world/rooftop.tiles.ts': 'export const tiles = [];\n',
    'shared/cast/founder.tsx': 'export const Founder = () => null;\n',
  });
  const harbour = closure.placeClosure(tree, {id: 'old-harbour', dimension: '2d'});
  assert.deepEqual(paths(harbour), ['shared/world/old-harbour.anchors.ts', 'shared/world/old-harbour.tsx']);
  assert.deepEqual(harbour.outside, ['shared/world/old-harbour.tsx imports ../cast/founder']);
  const rooftop = closure.placeClosure(tree, {id: 'rooftop', dimension: '3d'});
  assert.deepEqual(paths(rooftop), ['shared/world/rooftop.3d.tsx', 'shared/world/rooftop.anchors.ts', 'shared/world/rooftop.tiles.ts']);
  assert.deepEqual(rooftop.outside, []);
  assert.equal(closure.placeFile({id: 'rooftop', dimension: '3d'}), 'shared/world/rooftop.3d.tsx');
  assert.equal(closure.anchorsFile('rooftop'), 'shared/world/rooftop.anchors.ts');
});

test('a closure follows what its rule allows and reports the rest', () => {
  const tree = memTree({
    'a/root.ts': `import fs from 'node:fs';\nimport x from 'some-package/sub';\nimport type {T} from './types';\nexport * from './more';\nimport './gone';\nimport {y} from '../b/other';\nconst lazy = () => import('./lazy');\n`,
    'a/types.ts': 'export type T = 1;\n',
    'a/more/index.ts': "import './deep';\nexport const more = 1;\n",
    'a/more/deep.tsx': 'export {};\n',
    'a/lazy.ts': 'export {};\n',
    'b/other.ts': 'export const y = 1;\n',
  });
  const inA = (_from: string, to: string) => to.startsWith('a/');
  const c = closure.closureOf(tree, ['a/root.ts', 'a/absent.ts'], inA);
  // Packages are not files of the tree; a type-only import and a re-export are followed; an
  // import() call is not; a root the tree does not have is left out.
  assert.deepEqual(paths(c), ['a/more/deep.tsx', 'a/more/index.ts', 'a/root.ts', 'a/types.ts']);
  assert.deepEqual(c.outside, ['a/root.ts imports ../b/other', 'a/root.ts imports ./gone, which does not exist']);
  assert.deepEqual(closure.moduleSpecifiers('x.ts', "import a from './a';\nexport {b} from \"./b\";\nexport const c = 1;\n"), ['./a', './b']);

  // An entry whose files are gone has no files, and the version of nothing.
  const gone = closure.memberClosure(tree, 'founder');
  assert.deepEqual(gone.files, []);
  assert.equal(gone.version, sha('[]'));
});

test('a folder on disk reads as a tree', () => {
  const dir = path.join(root, 'tree');
  fs.mkdirSync(path.join(dir, 'shared', 'cast', 'parts'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'shared', 'cast', 'lamp.tsx'), 'export const Lamp = () => null;\n');
  fs.writeFileSync(path.join(dir, 'shared', 'cast', 'clerk.tsx'), 'export const Clerk = () => null;\n');
  const tree = closure.diskTree(dir);
  assert.equal(tree.read('shared/cast/lamp.tsx')?.toString(), 'export const Lamp = () => null;\n');
  assert.equal(tree.read('shared/cast/absent.tsx'), null);
  assert.equal(tree.read('shared/cast'), null);
  assert.equal(tree.read('shared/cast/lamp.tsx/below'), null);
  assert.deepEqual(tree.list('shared/cast'), ['clerk.tsx', 'lamp.tsx']);
  assert.deepEqual(tree.list('shared/world'), []);
  assert.deepEqual(paths(closure.memberClosure(tree, 'lamp')), ['shared/cast/lamp.tsx']);
});

// ---------------------------------------------------------------- hooks other areas build on

test('a save says what it gave the Channelverse, and the view carries the channel, the audio revision and the voiceover replacement', async () => {
  const id = 'seam-view1';
  const dir = await makeProject(id, true);
  const saved = await store.saveProject(id);
  assert.equal(saved.verse, null);
  assert.equal(saved.deferred, false);
  const view = await store.getView(id);
  assert.equal(view.audioRev, 0);
  assert.equal(view.revoice, null);
  assert.ok(view.channel && view.channel.stacks.length > 0);
  assert.equal(view.unsaved, false);

  // An agent may read the stored audio and whatever else a caller protects, and edit neither.
  const policy = projectToolPolicy(dir, {protect: ['registry.json', 'scenes/**']});
  const abs = `/${path.resolve(dir)}`;
  for (const glob of ['audio/**', 'registry.json', 'scenes/**', 'project.json']) assert.ok(policy.disallowedTools?.includes(`Edit(${abs}/${glob})`), glob);
  assert.ok(!projectToolPolicy(dir).disallowedTools?.includes(`Edit(${abs}/scenes/**)`));
});

test('the voiceover address changes when its file is replaced, so the page fetches the new one', async () => {
  const id = 'seam-voice1';
  const dir = await makeProject(id, true);
  fs.mkdirSync(path.join(dir, 'assets'), {recursive: true});
  const file = path.join(dir, 'assets', 'voiceover.wav');
  fs.writeFileSync(file, 'first take');
  fs.utimesSync(file, new Date(1_000_000), new Date(1_000_000));
  const first = await store.voiceoverUrl(id, 'assets/voiceover.wav');
  assert.equal(first, `/api/projects/${id}/files/assets/voiceover.wav?v=1000000`);
  fs.writeFileSync(file, 'second take');
  fs.utimesSync(file, new Date(2_000_000), new Date(2_000_000));
  assert.equal(await store.voiceoverUrl(id, 'assets/voiceover.wav'), `/api/projects/${id}/files/assets/voiceover.wav?v=2000000`);
  // Mid-swap the file can be missing for a moment: the plain address, never a failure.
  fs.rmSync(file);
  assert.equal(await store.voiceoverUrl(id, 'assets/voiceover.wav'), `/api/projects/${id}/files/assets/voiceover.wav`);
});

test('a job runs in the place of a build: one at a time, and it ends like one', async () => {
  const id = 'seam-job1';
  await makeProject(id);
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  let atWork = () => {};
  const working = new Promise<void>((r) => (atWork = r));
  let handle: JobHandle | null = null;
  const started = pipeline.launchJob(id, 'test-job', async (h) => {
    handle = h;
    await h.setBuild({state: 'running', detail: 'working'});
    atWork();
    await held;
    await h.setBuild({state: 'done', detail: 'finished'});
  });
  assert.equal(started, true);
  assert.equal(pipeline.isBuilding(id), true);
  // Nothing else starts beside it.
  assert.equal(pipeline.launchJob(id, 'test-job', async () => assert.fail('a second job ran')), false);
  await working;
  assert.equal((handle as JobHandle | null)?.cancelled(), false);
  assert.equal((await store.loadProject(id)).build.detail, 'working');
  release();
  await pipeline.buildSettled(id);
  assert.equal(pipeline.isBuilding(id), false);
  assert.equal((await store.loadProject(id)).build.detail, 'finished');

  // A job that throws lets go of the project too.
  assert.equal(pipeline.launchJob(id, 'test-job', async () => Promise.reject(new Error('the job failed'))), true);
  await pipeline.buildSettled(id);
  assert.equal(pipeline.isBuilding(id), false);
});

test('cancelling stops a job: it is told, and its agent runner refuses to start anything more', async () => {
  const id = 'seam-job2';
  await makeProject(id);
  assert.equal(await pipeline.cancelBuild(id), false, 'nothing is running');

  let runs = 0;
  const fakeRun = async () => {
    runs++;
    return {} as never;
  };
  let refusedAfterCancel = false;
  let atWork = () => {};
  const working = new Promise<void>((r) => (atWork = r));
  pipeline.launchJob(id, 'test-job', async (h) => {
    const run = h.guard(fakeRun);
    await run({} as never);
    atWork();
    while (!h.cancelled()) await sleep(5);
    await run({} as never).catch(() => (refusedAfterCancel = true));
  });
  await working;
  assert.equal(await pipeline.cancelBuild(id), true);
  assert.equal(pipeline.isBuilding(id), false);
  assert.equal(runs, 1);
  assert.equal(refusedAfterCancel, true);
  // The next job starts clean.
  let cancelledAtStart: boolean | null = null;
  pipeline.launchJob(id, 'test-job', async (h) => {
    cancelledAtStart = h.cancelled();
  });
  await pipeline.buildSettled(id);
  assert.equal(cancelledAtStart, false);
});

test.after(() => {
  for (const s of [gate.server, real.server]) {
    s.close();
    s.closeAllConnections();
  }
  fs.rmSync(root, {recursive: true, force: true});
});
