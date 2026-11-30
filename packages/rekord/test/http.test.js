// The server as a process, over HTTP. Audio tools are stubs on PATH, and every folder it would
// read or write (projects, settings, home) is a temporary one, so the user's own files are never
// seen. Started without the application, so everything that needs it answers "no host".
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { wavHeader } from '../server/wav.js';
import { defaultProject } from '../public/js/format.js';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RK_ID_RE = /^rk-[0-9a-f]{16}$/;
let root;
let port;
let proc;
let output = '';

const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });

/** A raw request: the path is sent exactly as given (no URL normalisation), so `..` reaches the server. */
function request(method, rawPath, { body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: rawPath, headers: { Host: `127.0.0.1:${port}`, ...(body ? { 'Content-Length': body.length } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        if ((res.headers['content-type'] ?? '').startsWith('application/json')) json = JSON.parse(buf.toString('utf8'));
        resolve({ status: res.statusCode, headers: res.headers, buf, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
const get = (p) => request('GET', p);
const post = (p, data) => request('POST', p, { body: Buffer.from(JSON.stringify(data ?? {})), headers: { 'Content-Type': 'application/json' } });
const put = (p, data) => request('PUT', p, { body: Buffer.from(JSON.stringify(data)), headers: { 'Content-Type': 'application/json' } });
const wav = (frames, { rate = 48000, bits = 24, channels = 1 } = {}) => {
  const dataBytes = frames * channels * (bits / 8);
  const body = Buffer.alloc(dataBytes);
  for (let i = 0; i < dataBytes; i++) body[i] = i % 251;
  return Buffer.concat([wavHeader({ rate, channels, bits, dataBytes }), body]);
};
const importWav = (key, dir, name, bytes) => request('POST', `/api/samples/import?project=${encodeURIComponent(key)}&dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(name)}`, { body: bytes, headers: { 'Content-Type': 'audio/wav' } });

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rekord-http-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'pactl'), '#!/bin/sh\nif [ "$1" = "-f" ]; then echo "[]"; else echo ""; fi\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'parec'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  for (const d of ['home', 'config', 'appdata', 'projects']) fs.mkdirSync(path.join(root, d));
  port = await freePort();
  const env = {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HOME: path.join(root, 'home'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    ENSEMBLE_APP_DATA: path.join(root, 'appdata'),
    REKORD_PROJECTS_DIR: path.join(root, 'projects'),
    REKORD_PORT: String(port),
    REKORD_LOG_LEVEL: 'warn',
  };
  proc = spawn(process.execPath, [path.join(PKG, 'server', 'index.js')], { cwd: PKG, env, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', (d) => (output += d));
  proc.stderr.on('data', (d) => (output += d));
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`the server exited (${proc.exitCode}):\n${output}`);
    try {
      if ((await get('/api/status')).status === 200) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`the server did not start:\n${output}`);
    await new Promise((r) => setTimeout(r, 100));
  }
});

after(() => {
  proc?.kill('SIGTERM');
});

test('status names the project id, the samples folder and the unsaved samples', async () => {
  const { status, json } = await get('/api/status');
  assert.equal(status, 200);
  assert.match(json.id, RK_ID_RE);
  assert.equal(json.samplesDir, path.join(root, 'projects', '.untitled', 'samples'));
  assert.deepEqual([json.untitled, json.dirty, json.unsavedSamples, json.canPickDir], [true, false, 0, false]);
  assert.ok(!('recordingsDir' in json));
  assert.ok(json.exportsDir.startsWith(path.join(root, 'home')), 'export paths come from the temporary home');
});

test('the arrangement is stored only in format 2', async () => {
  const v1 = await put('/api/project?project=', { version: 1, clips: [] });
  assert.deepEqual([v1.status, v1.json.code], [400, 'bad-project']);
  const ok = await put('/api/project?project=', defaultProject());
  assert.deepEqual([ok.status, ok.json], [200, { ok: true, dirty: false }]);
  const stale = await put('/api/project?project=Other', defaultProject());
  assert.deepEqual([stale.status, stale.json.code], [409, 'stale-project']);
});

test('import, list and play back a sample in a folder; refusals leave nothing behind', async () => {
  const made = await post('/api/samples/mkdir?project=', { dir: 'sfx' });
  assert.deepEqual([made.status, made.json], [200, { dir: 'sfx' }]);
  const bytes = wav(4800, { channels: 2 });
  const r = await importWav('', 'sfx', 'Hit (take 2).flac', bytes);
  assert.equal(r.status, 200, r.buf.toString());
  assert.deepEqual(r.json, { file: 'sfx/Hit (take 2).wav', duration: 0.1, channels: 2, rate: 48000, bits: 24, size: bytes.length });
  const second = await importWav('', 'sfx', 'Hit (take 2).flac', wav(480));
  assert.equal(second.json.file, 'sfx/Hit (take 2)_2.wav');

  const bad = await importWav('', '', 'x.wav', wav(480, { bits: 16 }));
  assert.deepEqual([bad.status, bad.json.code], [400, 'not-wav']);
  const nowhere = await importWav('', 'gone', 'x.wav', wav(480));
  assert.deepEqual([nowhere.status, nowhere.json.code], [404, 'no-such-folder']);
  const stale = await importWav('Other', '', 'x.wav', wav(480));
  assert.deepEqual([stale.status, stale.json.code], [409, 'stale-project']);
  const samplesDir = path.join(root, 'projects', '.untitled', 'samples');
  assert.deepEqual(fs.readdirSync(samplesDir).filter((f) => f.startsWith('.')), [], 'no part file is left');

  const list = (await get('/api/samples')).json;
  assert.deepEqual(list.dirs, ['sfx']);
  assert.deepEqual(list.files.map((f) => f.file).sort(), ['sfx/Hit (take 2).wav', 'sfx/Hit (take 2)_2.wav']);
  const back = await get(`/samples/sfx/${encodeURIComponent('Hit (take 2).wav')}`);
  assert.deepEqual([back.status, back.headers['content-type']], [200, 'audio/wav']);
  assert.ok(back.buf.equals(bytes));
  const st = (await get('/api/status')).json;
  assert.deepEqual([st.dirty, st.unsavedSamples], [true, 2]);
});

test('sample URLs cannot reach past the samples folder', async () => {
  fs.writeFileSync(path.join(root, 'projects', '.untitled', 'samples', '.import-0123456789abcdef.part'), 'half');
  for (const p of ['/samples/.import-0123456789abcdef.part', '/samples/../project.json', '/samples/%2e%2e/links.json', '/samples/sfx%2F..%2F..%2Flinks.json', '/samples/a//b.wav', '/samples/notes.txt']) {
    const r = await get(p);
    assert.equal(r.status, 400, p);
  }
  assert.equal((await get('/samples/missing.wav')).status, 404);
  fs.rmSync(path.join(root, 'projects', '.untitled', 'samples', '.import-0123456789abcdef.part'));
});

test('a move rewrites the clips in the arrangement; discard puts the saved layout back', async () => {
  const saved = await post('/api/projects/save-as', { name: 'Song' });
  assert.equal(saved.status, 200, saved.buf.toString());
  const clip = { id: 'c1', trackId: 't1', start: 0, segs: [{ file: 'sfx/Hit (take 2).wav', offset: 0, dur: 0.1 }] };
  await put('/api/project?project=Song', { ...defaultProject(), clips: [clip] });
  await post('/api/projects/save');

  const moved = await post('/api/samples/move?project=Song', { from: 'sfx', to: 'hits' });
  assert.deepEqual([moved.status, moved.json.kind, moved.json.moved.length], [200, 'dir', 2]);
  assert.equal((await get('/api/project')).json.clips[0].segs[0].file, 'hits/Hit (take 2).wav');
  const taken = await post('/api/samples/move?project=Song', { from: 'hits/Hit (take 2)_2.wav', to: 'hits/Hit (take 2).wav' });
  assert.deepEqual([taken.status, taken.json.code], [409, 'exists']);
  const del = await post('/api/samples/trash?project=Song', { path: 'hits/Hit (take 2)_2.wav' });
  assert.equal(del.json.kind, 'file');
  assert.equal((await get('/api/status')).json.dirty, true);

  const discarded = await post('/api/projects/discard');
  assert.deepEqual([discarded.status, discarded.json.dirty], [200, false]);
  const list = (await get('/api/samples')).json;
  assert.deepEqual([list.dirs, list.files.map((f) => f.file).sort()], [['sfx'], ['sfx/Hit (take 2).wav', 'sfx/Hit (take 2)_2.wav']]);
  assert.equal((await get('/api/project')).json.clips[0].segs[0].file, 'sfx/Hit (take 2).wav');
});

test('projects are found and opened by their stable id', async () => {
  const { json: st } = await get('/api/status');
  const listing = (await get('/api/projects')).json;
  assert.equal(listing.currentId, st.id);
  assert.deepEqual(listing.projects.map((p) => [p.name, p.id, p.samples]), [['Song', st.id, 2]]);
  const found = await get(`/api/projects/find?id=${st.id}`);
  assert.deepEqual(found.json, { name: 'Song', key: 'Song', untitled: false, current: true });
  for (const id of ['rk-0000000000000000', 'rk_missing', '']) {
    const r = await get(`/api/projects/find?id=${id}`);
    assert.deepEqual([r.status, r.json.code], [404, 'no-such-project'], id);
  }
  await post('/api/projects/new');
  assert.equal((await get('/api/status')).json.untitled, true);
  const opened = await post('/api/projects/open', { id: st.id });
  assert.deepEqual([opened.status, opened.json.name, opened.json.id], [200, 'Song', st.id]);
  const gone = await post('/api/projects/open', { id: 'rk-0000000000000000' });
  assert.deepEqual([gone.status, gone.json.code], [404, 'no-such-project']);
  const links = (await get('/api/links')).json;
  assert.deepEqual(links, { id: st.id, studio: [] });
});

test('without the application, Studio is unavailable and says why', async () => {
  const { json } = await get('/api/handoff/status');
  assert.deepEqual(json, { available: false, reason: 'This needs Rekord to be running inside Ensemble.', targets: [] });
  const sent = await post('/api/handoff', { path: '/tmp/x.wav' });
  assert.deepEqual([sent.status, sent.json.code], [501, 'no-host']);
  assert.equal((await post('/api/handoff', { path: 'x.wav' })).status, 400);
});

test('the effects package is served under /fx/; the old recordings routes are gone; foreign hosts are refused', async () => {
  const fx = await get('/fx/chain.js');
  assert.deepEqual([fx.status, fx.headers['content-type']], [200, 'text/javascript']);
  assert.equal((await get('/api/recordings')).status, 404);
  assert.equal((await post('/api/recordings/trash', { file: 'a.wav' })).status, 404);
  assert.equal((await request('GET', '/api/status', { headers: { Host: 'evil.example' } })).status, 403);
});
