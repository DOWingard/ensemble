// A Rekord export that carries its stage play becoming a project: the play is checked before
// anything is made (a refusal names it, so the application can send the export again without it),
// and a good one is kept beside the project as stageplay.json before its build starts. The play's
// script travels with it under the same terms, refused under a name of its own, and is kept as
// stageplay.md.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import path from 'node:path';
import test from 'node:test';
import type {Health} from '../shared/types';
import {wavBytes, silence} from './helpers/audio';
import {verseSandbox} from './fixtures/verse';

const box = verseSandbox('stageplay-handoff-test');
// The application's settings: a workspace in the sandbox, so the audio export folder is there.
const appData = path.join(box.root, 'app-data');
const workspace = path.join(box.root, 'workspace');
fs.mkdirSync(appData, {recursive: true});
fs.writeFileSync(path.join(appData, 'settings.json'), JSON.stringify({workspaceDir: workspace}));
process.env.ENSEMBLE_APP_DATA = appData;

const {default: express} = await import('express');
const {CONFIG} = await import('../server/config');
const {apiRouter} = await import('../server/routes');
const {buildSettled} = await import('../server/build/pipeline');
const {STAGEPLAY_MD, checkStageplayText, readStageplayText} = await import('../server/build/stageplay');
const {STAGEPLAY_TEXT_MAX_BYTES} = await import('../shared/stageplay');
const {unwatchAll} = await import('../server/projects/watch');

const exportsDir = path.join(workspace, 'exports', 'audio');
fs.mkdirSync(exportsDir, {recursive: true});
const take = path.join(exportsDir, 'take-1.wav');
// Too short to build: the build that starts stops at its first stage, with no agent.
fs.writeFileSync(take, wavBytes({frames: 4800, rate: 48000}, silence));

const PLAY = {
  format: 'ensemble-stageplay',
  version: 1,
  title: 'The Last Pivot',
  subtitle: null,
  by: null,
  place: 'A garage',
  time: 'Now',
  cast: [{name: 'Ada', key: 'ada', description: 'A founder.', lines: 0}],
  acts: [],
  scenes: [{id: 's1', act: null, label: '1', title: null, setting: 'A garage.', atRise: null, time: null, onStageAtRise: [], start: 0, end: 1, events: []}],
  duration: 1,
  voices: {},
};

const SCRIPT = '# The Last Pivot\n\nCAST\n@Ada — a founder.\n\nSCENE 1\nA garage.\n\n@Ada{We pivot.}[She closes the laptop.]\n';

const app = express();
app.use('/api', apiRouter({health: () => ({ok: true, tools: {claude: false, whisper: false, ffmpeg: true}}) as Health}));
const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as AddressInfo).port;
const post = (url: string, body: unknown): Promise<{status: number; body: Record<string, unknown> | null}> =>
  new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({host: '127.0.0.1', port, path: `/api${url}`, method: 'POST', headers: {host: `127.0.0.1:${CONFIG.port}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data)}}, (res) => {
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

const projectFolders = () => fs.readdirSync(box.projects).filter((n) => !n.startsWith('.') && n !== 'verse');
const uploads = () => (fs.existsSync(path.join(box.projects, '.uploads')) ? fs.readdirSync(path.join(box.projects, '.uploads')) : []);
const created: string[] = [];

test.after(async () => {
  for (const id of created) await buildSettled(id);
  // A new project is opened, and an open project is watched.
  await unwatchAll();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  box.cleanup();
});

test('a stage play that is not one is refused with bad-stageplay before anything is made', async () => {
  const before = projectFolders();
  const bad: [string, unknown][] = [
    ['not an object', [PLAY]],
    ['another format', {...PLAY, format: 'fountain'}],
    ['another version', {...PLAY, version: 2}],
    ['no scenes', {...PLAY, scenes: undefined}],
    ['scenes not a list', {...PLAY, scenes: {}}],
    ['no cast', {...PLAY, cast: null}],
    ['larger than 4 MB', {...PLAY, padding: 'x'.repeat(4 * 1024 * 1024)}],
  ];
  for (const [why, stageplay] of bad) {
    const out = await post('/projects/from-export', {path: take, name: 'Pivot', stageplay});
    assert.equal(out.status, 400, why);
    assert.equal(out.body!.code, 'bad-stageplay', why);
  }
  assert.deepEqual(projectFolders(), before, 'no project folder');
  assert.deepEqual(uploads(), [], 'no copy of the recording');
  assert.ok(fs.existsSync(take), 'the export is where it was');
});

test('a good stage play is kept with the new project as stageplay.json', async () => {
  const out = await post('/projects/from-export', {path: take, name: 'Pivot', rekordId: 'rk-0123456789abcdef', rekordName: 'Pivot', stageplay: PLAY});
  assert.equal(out.status, 201, JSON.stringify(out.body));
  const id = String(out.body!.id);
  created.push(id);
  const file = path.join(box.projects, id, 'stageplay.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), PLAY);
});

test('an export without a stage play makes a project without the file', async () => {
  const out = await post('/projects/from-export', {path: take, name: 'Plain'});
  assert.equal(out.status, 201, JSON.stringify(out.body));
  const id = String(out.body!.id);
  created.push(id);
  assert.equal(fs.existsSync(path.join(box.projects, id, 'stageplay.json')), false);
});

test('the play\'s script is kept with the new project as stageplay.md, exactly as it was sent', async () => {
  const out = await post('/projects/from-export', {path: take, name: 'Scripted', rekordId: 'rk-0123456789abcdef', rekordName: 'Pivot', stageplay: PLAY, stageplayText: SCRIPT});
  assert.equal(out.status, 201, JSON.stringify(out.body));
  const id = String(out.body!.id);
  created.push(id);
  const dir = path.join(box.projects, id);
  assert.equal(STAGEPLAY_MD, 'stageplay.md');
  assert.equal(fs.readFileSync(path.join(dir, STAGEPLAY_MD), 'utf8'), SCRIPT);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'stageplay.json'), 'utf8')), PLAY);
  assert.equal(readStageplayText(dir), SCRIPT);
  // A script of the largest size allowed arrives whole.
  const large = `${SCRIPT}${'x'.repeat(STAGEPLAY_TEXT_MAX_BYTES - Buffer.byteLength(SCRIPT))}`;
  const big = await post('/projects/from-export', {path: take, name: 'Long', stageplay: PLAY, stageplayText: large});
  assert.equal(big.status, 201, JSON.stringify(big.body));
  created.push(String(big.body!.id));
  assert.equal(fs.statSync(path.join(box.projects, String(big.body!.id), STAGEPLAY_MD)).size, STAGEPLAY_TEXT_MAX_BYTES);
});

test('a script that is not one is refused with bad-stageplay-text before anything is made; the play is not blamed', async () => {
  const before = projectFolders();
  const bad: [string, unknown, RegExp][] = [
    ['not text', {text: SCRIPT}, /must be text/],
    ['a number', 7, /must be text/],
    ['null', null, /must be text/],
    ['empty', '  \n', /is empty/],
    ['larger than 1 MB', 'x'.repeat(STAGEPLAY_TEXT_MAX_BYTES + 1), /larger than 1 MB/],
    ['binary', `# Title\n\0\n`, /is not text/],
  ];
  for (const [why, stageplayText, reason] of bad) {
    const out = await post('/projects/from-export', {path: take, name: 'Pivot', stageplay: PLAY, stageplayText});
    assert.equal(out.status, 400, why);
    assert.equal(out.body!.code, 'bad-stageplay-text', why);
    assert.match(String(out.body!.error), reason, why);
  }
  // A script never comes without its play.
  const alone = await post('/projects/from-export', {path: take, name: 'Pivot', stageplayText: SCRIPT});
  assert.deepEqual([alone.status, alone.body!.code], [400, 'bad-stageplay-text']);
  assert.match(String(alone.body!.error), /comes with its play/);
  // A play that is refused is refused as the play, whatever the script is.
  const both = await post('/projects/from-export', {path: take, name: 'Pivot', stageplay: {...PLAY, version: 2}, stageplayText: 7});
  assert.deepEqual([both.status, both.body!.code], [400, 'bad-stageplay']);
  assert.deepEqual(projectFolders(), before, 'no project folder');
  assert.deepEqual(uploads(), [], 'no copy of the recording');
});

test('a play sent without its script makes a project without stageplay.md, and none is read from it', async () => {
  const out = await post('/projects/from-export', {path: take, name: 'Unscripted', stageplay: PLAY});
  assert.equal(out.status, 201, JSON.stringify(out.body));
  const id = String(out.body!.id);
  created.push(id);
  const dir = path.join(box.projects, id);
  assert.equal(fs.existsSync(path.join(dir, 'stageplay.json')), true);
  assert.equal(fs.existsSync(path.join(dir, STAGEPLAY_MD)), false);
  assert.equal(readStageplayText(dir), null);
  // A file there that is not a script is read as none, and the project is not disturbed.
  fs.writeFileSync(path.join(dir, STAGEPLAY_MD), Buffer.from([0x23, 0x00, 0x41]));
  assert.equal(readStageplayText(dir), null);
  fs.writeFileSync(path.join(dir, STAGEPLAY_MD), '');
  assert.equal(readStageplayText(dir), null);
  fs.rmSync(path.join(dir, STAGEPLAY_MD));
  assert.deepEqual(checkStageplayText(SCRIPT), {text: SCRIPT});
});
