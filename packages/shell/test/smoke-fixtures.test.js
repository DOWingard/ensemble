// The smoke runner's generated fixtures and its stand-in agent, whose output the smoke checks parse.
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {MISSING_REKORD_ID, pythonJson, shadowTools, toneWav, unreachableLock, writeRekordProject, writeSettings, writeStudioProject} from './smoke/fixtures.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUB = path.join(HERE, 'smoke', 'stub-agent.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-smoke-test-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));

test('the tone is a 2 s, 48 kHz, mono, 16-bit PCM WAV of a 220 Hz sine at amplitude 8000', () => {
  const wav = toneWav();
  assert.equal(wav.length, 44 + 96_000 * 2);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.deepEqual([wav.readUInt16LE(20), wav.readUInt16LE(22), wav.readUInt32LE(24), wav.readUInt16LE(34)], [1, 1, 48_000, 16]);
  assert.equal(wav.toString('ascii', 36, 40), 'data');
  assert.equal(wav.readUInt32LE(40), 96_000 * 2);
  // A quarter period of 220 Hz is 54.5 samples: sample 54 is just below the peak, truncated.
  assert.equal(wav.readInt16LE(44 + 54 * 2), Math.trunc(8000 * Math.sin((2 * Math.PI * 220 * 54) / 48_000)));
  assert.equal(Math.max(...Array.from({length: 96_000}, (_, i) => wav.readInt16LE(44 + i * 2))), 8000);
});

test('the Rekord project is written as Python writes it, in format 2, and opened', () => {
  assert.equal(pythonJson({a: 1, b: [{c: 'x'}, 2]}), '{"a": 1, "b": [{"c": "x"}, 2]}');
  const ws = path.join(tmp, 'ws');
  const dir = writeRekordProject(ws);
  assert.equal(
    fs.readFileSync(path.join(dir, 'project.json'), 'utf8'),
    '{"version": 2, "clips": [{"id": "c1", "trackId": "t1", "start": 0, "segs": [{"file": "tone.wav", "offset": 0, "dur": 2}]}, {"id": "c2", "trackId": "t2", "start": 0, "segs": [{"file": "tone-quiet.wav", "offset": 0, "dur": 2}]}]}',
  );
  assert.equal(fs.readFileSync(path.join(ws, 'rekord', '.current'), 'utf8'), 'untitled\n');
  // Both tones are 2 s of 16-bit mono at 48 kHz; the second at half the amplitude.
  for (const name of ['tone.wav', 'tone-quiet.wav']) assert.equal(fs.statSync(path.join(dir, 'samples', name)).size, 44 + 96_000 * 2);
  const quiet = fs.readFileSync(path.join(dir, 'samples', 'tone-quiet.wav'));
  assert.equal(Math.max(...Array.from({length: 96_000}, (_, i) => quiet.readInt16LE(44 + i * 2))), 4000);
  assert.ok(!fs.existsSync(path.join(dir, 'recordings')));
});

test('the Rekord fixture is a project the page opens: format 2 with clips on its default channels', async () => {
  const {normalizeProject, validateProject} = await import('../../rekord/public/js/format.js');
  const raw = JSON.parse(fs.readFileSync(path.join(writeRekordProject(path.join(tmp, 'ws-format')), 'project.json'), 'utf8'));
  const {project, ok, droppedClips} = normalizeProject(raw);
  assert.equal(ok, true);
  assert.equal(droppedClips, 0);
  assert.deepEqual(project.tracks.map((t) => t.id), ['t1', 't2', 't3']);
  assert.equal(validateProject(project), null);
});

test('the Studio fixture records the Rekord recording it came from, which does not exist', () => {
  const projects = path.join(tmp, 'studio');
  const style = path.join(tmp, 'fixture-style.json');
  fs.writeFileSync(style, '{"version": "4.0.0"}');
  const id = writeStudioProject(projects, {styleFile: style});
  const project = JSON.parse(fs.readFileSync(path.join(projects, id, 'project.json'), 'utf8'));
  assert.deepEqual(project.source, {rekordId: MISSING_REKORD_ID, rekordName: 'Smoke recording', export: path.join(projects, id, 'assets', 'original.wav')});
  assert.match(MISSING_REKORD_ID, /^rk-[0-9a-f]{16}$/);
  // The voice timings carry the aligned words, without which the server reads none.
  const timings = JSON.parse(fs.readFileSync(path.join(projects, id, 'voice', 'timings.json'), 'utf8'));
  assert.equal(timings.words.length, 6);
  assert.ok(timings.words.every((w) => w.beat === 0 && w.end > w.start && w.matched === true));
});

test('settings point at the sandbox workspace and skip the first-launch roles dialog', () => {
  const file = writeSettings(path.join(tmp, 'appdata'), {workspace: '/sandbox/ws', whisperModel: 'tiny'});
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(s.workspaceDir, '/sandbox/ws');
  assert.equal(s.whisperModel, 'tiny');
  assert.deepEqual(s.onboarding, {rolesShown: true, styleSkipped: true});
  assert.equal(Object.keys(s.roles).length, 12);
  // Only a run that asks for it leaves the style offer to be made.
  const offered = JSON.parse(fs.readFileSync(writeSettings(path.join(tmp, 'appdata-offer'), {workspace: '/sandbox/ws', styleOffer: true}), 'utf8'));
  assert.deepEqual(offered.onboarding, {rolesShown: true, styleSkipped: false});
});

test('every download address of the lock points at a closed port, keeping the file name', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(HERE, '..', '..', 'deps', 'deps.lock.json'), 'utf8'));
  const out = unreachableLock(lock);
  assert.equal(out.node['linux-x64'].url, `http://127.0.0.1:9/node-v${lock.node.version}-linux-x64.tar.gz`);
  assert.equal(out.uv['linux-x64'].url, 'http://127.0.0.1:9/uv-x86_64-unknown-linux-gnu.tar.gz');
  assert.equal(out.whisperModelsUrl, 'http://127.0.0.1:9/models');
  assert.equal(out.node['linux-x64'].sha256, lock.node['linux-x64'].sha256);
  assert.equal(out.claude.installer, lock.claude.installer);
  const addresses = JSON.stringify(out).match(/"(url|\w+Url)":"[^"]*"/g) ?? [];
  assert.ok(addresses.length >= 5);
  for (const a of addresses) assert.match(a, /"http:\/\/127\.0\.0\.1:9\/[^/"]+"$/);
});

test('a shadow tools folder links the installed one and never writes into it', () => {
  const real = path.join(tmp, 'tools-real');
  for (const d of ['bin', 'downloads', 'uv/1', 'python', 'whisper/venv/bin', 'whisper/models']) fs.mkdirSync(path.join(real, d), {recursive: true});
  for (const f of ['stamp.json', 'bin/ffmpeg', 'whisper/installed.json', 'whisper/models/base.pt', 'whisper/models/tiny.pt']) fs.writeFileSync(path.join(real, f), f);
  const before = fs.readdirSync(real, {recursive: true}).sort();

  const full = path.join(tmp, 'shadow-full');
  shadowTools(real, full);
  assert.ok(fs.lstatSync(path.join(full, 'bin')).isDirectory() && fs.readdirSync(path.join(full, 'bin')).length === 0);
  assert.ok(!fs.existsSync(path.join(full, 'stamp.json')));
  assert.ok(fs.lstatSync(path.join(full, 'whisper')).isSymbolicLink());

  const repair = path.join(tmp, 'shadow-repair');
  const r = shadowTools(real, repair, {withoutModel: 'tiny.pt'});
  assert.equal(r.omitted, path.join('whisper', 'models', 'tiny.pt'));
  assert.ok(fs.lstatSync(path.join(repair, 'whisper', 'models')).isDirectory());
  assert.ok(fs.lstatSync(path.join(repair, 'whisper', 'models', 'base.pt')).isSymbolicLink());
  assert.ok(!fs.existsSync(path.join(repair, 'whisper', 'models', 'tiny.pt')));
  assert.ok(fs.lstatSync(path.join(repair, 'whisper', 'venv')).isSymbolicLink());

  fs.writeFileSync(path.join(repair, 'whisper', 'models', 'tiny.pt'), 'downloaded');
  fs.rmSync(full, {recursive: true});
  fs.rmSync(repair, {recursive: true});
  assert.deepEqual(fs.readdirSync(real, {recursive: true}).sort(), before);
  assert.equal(fs.readFileSync(path.join(real, 'whisper', 'models', 'tiny.pt'), 'utf8'), 'whisper/models/tiny.pt');
});

const stub = (/** @type {string[]} */ args, /** @type {string} */ state, input = '') => spawnSync(process.execPath, [STUB, ...args], {env: {...process.env, STUB_CLAUDE_STATE: state}, input, encoding: 'utf8', timeout: 10_000});

test('the stand-in agent answers the version and sign-in questions', () => {
  const state = path.join(tmp, 'stub-state');
  assert.deepEqual([stub(['--version'], state).stdout, stub(['-h'], state).stdout], ['2.1.328 (stub)\n', 'stub\n']);
  let r = stub(['auth', 'status'], state);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '{"loggedIn":true,"authMethod":"claude.ai","email":"must-not-be-read@example.invalid"}\n');
  fs.writeFileSync(state, 'out');
  r = stub(['auth', 'status'], state);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /"loggedIn":false/);
});

test('the stand-in sign-in prints a hyperlinked address and succeeds once a code is typed', () => {
  const state = path.join(tmp, 'stub-login');
  fs.writeFileSync(state, 'out');
  assert.equal(stub(['auth', 'login', '--claudeai'], state, '\n').status, 1);
  assert.equal(fs.readFileSync(state, 'utf8'), 'out');
  const r = stub(['auth', 'login', '--claudeai'], state, '  a-code \n');
  const link = 'https://example.invalid/oauth?state=stub';
  assert.equal(r.status, 0);
  assert.equal(r.stdout, `Opening browser to sign in…\nIf the browser didn't open, visit: \u001b]8;;${link}\u0007${link}\u001b]8;;\u0007\nPaste code here if prompted > Login successful.\n`);
  assert.equal(fs.readFileSync(state, 'utf8'), 'in\n');
});

test('the stand-in agent answers the Channelverse plan with the one lamp', () => {
  const schema = JSON.stringify({type: 'object', required: ['verseEntries'], properties: {verseEntries: {type: 'array'}}});
  const r = spawnSync(process.execPath, [STUB, '-p', '--output-format', 'stream-json', '--session-id', 'plan-1', '--json-schema', schema], {input: 'Plan the Channelverse.', encoding: 'utf8', timeout: 10_000});
  assert.equal(r.status, 0);
  const [init, result] = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual([init.type, init.subtype, init.session_id], ['system', 'init', 'plan-1']);
  assert.equal(result.type, 'result');
  assert.equal(result.session_id, 'plan-1');
  assert.deepEqual(result.structured_output.verseEntries.map((e) => [e.id, e.category, e.stack, e.form, e.kind, e.variants.join()]), [['smoke-lamp', 'props', 'math', 'member', 'prop', '2d']]);
});

test('the stand-in agent writes the lamp for a Channelverse entry, in its working folder', () => {
  const cwd = fs.mkdtempSync(path.join(tmp, 'entry-'));
  const r = spawnSync(process.execPath, [STUB, '-p', '--session-id', 'entry-1'], {cwd, input: 'Channelverse entry: smoke-lamp\nWrite this one Prop for the Math stack and nothing else.\n', encoding: 'utf8', timeout: 10_000});
  assert.equal(r.status, 0);
  const lines = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.at(-1).type, 'result');
  assert.equal(lines.at(-1).is_error, false);
  const source = fs.readFileSync(path.join(cwd, 'shared', 'cast', 'smoke-lamp.tsx'), 'utf8');
  assert.match(source, /^import React from 'react';\nimport \{C\} from '@stack\/style';/);
  assert.match(source, /export const SmokeLamp = /);
});

/** Runs the stand-in without blocking this process, so a server in it can answer. */
const stubAsync = (/** @type {string[]} */ args, /** @type {{env?: NodeJS.ProcessEnv, input?: string}} */ o = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [STUB, ...args], {env: {...process.env, ...o.env}, stdio: ['pipe', 'pipe', 'pipe']});
    let stdout = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.stdout.on('data', (d) => (stdout += d));
    child.on('error', reject);
    child.on('exit', (status) => {
      clearTimeout(timer);
      resolve({status, stdout});
    });
    child.stdin.end(o.input ?? '');
  });

/** A tool server that answers the four calls of a sound turn, and records what it was asked. */
const fakeToolServer = async (/** @type {{renderFails?: boolean}} */ o = {}) => {
  /** @type {{auth: string | undefined, token: string | undefined, method: string, params: any}[]} */
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const msg = JSON.parse(raw);
      calls.push({auth: req.headers.authorization, token: req.headers['x-ensemble-token'], method: msg.method, params: msg.params});
      const tool = (/** @type {Record<string, unknown>} */ payload, isError = false) => ({content: [{type: 'text', text: JSON.stringify(payload)}], structuredContent: payload, isError});
      let result;
      if (msg.method === 'initialize') result = {protocolVersion: '2025-06-18', capabilities: {tools: {}}, serverInfo: {name: 'fake', version: '1'}};
      else if (msg.method === 'tools/list') result = {tools: []};
      else if (msg.params?.name === 'sfx_context') result = tool({gaps: [{from: 1.25, to: 2, dur: 0.75, phrase: true}]});
      else if (msg.params?.name === 'sfx_render') result = o.renderFails ? tool({error: 'the engine is not available', code: 'engine-unavailable'}, true) : tool({draft: 'd1'});
      else if (msg.params?.name === 'sfx_place') result = tool({clip: 'k1'});
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({jsonrpc: '2.0', id: msg.id, result}));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const url = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}/mcp`;
  const config = path.join(tmp, `mcp-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(config, JSON.stringify({mcpServers: {ensemble: {type: 'http', url, headers: {Authorization: 'Bearer ${ENSEMBLE_MCP_TOKEN}', 'x-ensemble-token': '${STUDIO_TOKEN}'}}}}));
  return {calls, config, close: () => new Promise((r) => server.close(() => r(undefined)))};
};

test('the stand-in sound designer renders one cue and places it in the first pause, through the tool server', async () => {
  const fake = await fakeToolServer();
  try {
    const r = /** @type {{status: number, stdout: string}} */ (await stubAsync(['-p', '--mcp-config', fake.config, '--strict-mcp-config', '--tools', '', '--no-session-persistence'], {env: {ENSEMBLE_MCP_TOKEN: 'launch-token', STUDIO_TOKEN: 'lock-token', STUB_MCP_STATUS: ''}, input: 'Scene s01: add sound.'}));
    assert.equal(r.status, 0);
    const [init, result] = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(init.mcp_servers, [{name: 'ensemble', status: 'connected'}]);
    assert.equal(result.result, 'SOUND: 1 cues');
    assert.deepEqual(fake.calls.map((c) => c.params?.name ?? c.method), ['initialize', 'tools/list', 'sfx_context', 'sfx_render', 'sfx_place']);
    assert.ok(fake.calls.every((c) => c.auth === 'Bearer launch-token' && c.token === 'lock-token'));
    const render = fake.calls[3].params.arguments;
    assert.deepEqual([render.engine, render.seed, render.class], ['tone', 1, 'ui']);
    assert.equal(render.code.split('\n').length, 3);
    assert.deepEqual(fake.calls[4].params.arguments, {draft: 'd1', channel: 'auto', alignTransientTo: 1.35});
  } finally {
    await fake.close();
  }
});

test('the stand-in sound designer reports the refusal of a tool, and the status of a server that did not load', async () => {
  const fake = await fakeToolServer({renderFails: true});
  try {
    const r = /** @type {{status: number, stdout: string}} */ (await stubAsync(['-p', '--mcp-config', fake.config, '--tools', ''], {env: {ENSEMBLE_MCP_TOKEN: 't', STUB_MCP_STATUS: 'failed'}}));
    const [init, result] = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(init.mcp_servers[0].status, 'failed');
    assert.equal(result.result, 'SOUND: none — the tools answered engine-unavailable');
    assert.equal(fake.calls.some((c) => c.params?.name === 'sfx_place'), false);
  } finally {
    await fake.close();
  }
});

test('the Rekord checks read the fader read-out as a number of dB', async () => {
  const {readDb} = await import('../src/smoke-rekord.js');
  assert.equal(readDb('0.0 dB'), 0);
  assert.equal(readDb('−6.0 dB'), -6);
  assert.equal(readDb('−12.3 dB'), -12.3);
  assert.equal(readDb('−∞ dB'), -Infinity);
  assert.equal(readDb(''), null);
  assert.equal(readDb('loud'), null);
});

test('the page check modules load outside the application, and the frame checks pass as skipped without a project', async () => {
  const [rekord, verse, frame] = await Promise.all([import('../src/smoke-rekord.js'), import('../src/smoke-verse.js'), import('../src/smoke-frame.js')]);
  assert.equal(typeof rekord.rekordChecks, 'function');
  assert.equal(typeof verse.verseChecks, 'function');
  /** @type {{name: string, ok: boolean, detail: unknown}[]} */
  const checks = [];
  const saved = process.env.ENSEMBLE_SMOKE_PROJECT;
  delete process.env.ENSEMBLE_SMOKE_PROJECT;
  try {
    await frame.frameChecks({check: (name, ok, detail) => checks.push({name, ok, detail}), ctx: {views: {}, servers: {}}, until: async () => true});
  } finally {
    if (saved !== undefined) process.env.ENSEMBLE_SMOKE_PROJECT = saved;
  }
  assert.deepEqual(checks, [{name: 'frame: the Studio frame checks were skipped because no Studio project was given', ok: true, detail: 'ENSEMBLE_SMOKE_PROJECT is not set'}]);
  // Without a ready Rekord the Rekord checks report nothing and touch nothing.
  const none = [];
  await rekord.rekordChecks({check: (/** @type {string} */ name) => none.push(name), ctx: {views: {}, servers: {}}});
  assert.deepEqual(none, []);
});
