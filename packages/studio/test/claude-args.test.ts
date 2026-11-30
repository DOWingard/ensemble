// The agent runner's MCP side: every run is strict about MCP servers, a run without servers denies
// every mcp__ tool, a run with servers gets a private configuration file that holds placeholders
// instead of secrets and is gone when the run ends (success, abort, or tools that did not connect).
// A stand-in CLI written by the test records what it was given; no real agent runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-claudeargs-'));
const privateTmp = path.join(root, 'tmp');
fs.mkdirSync(privateTmp);
const fake = path.join(root, 'fake-claude.mjs');
const record = path.join(root, 'record.json');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
const rec = {args, env: {mcpToken: process.env.ENSEMBLE_MCP_TOKEN ?? null}};
const i = args.indexOf('--mcp-config');
if (i >= 0) {
  const f = args[i + 1];
  rec.config = {path: f, mode: fs.statSync(f).mode & 0o777, text: fs.readFileSync(f, 'utf8')};
}
fs.writeFileSync(process.env.FAKE_CLAUDE_RECORD, JSON.stringify(rec));
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
process.stdin.resume();
process.stdin.on('end', () => {
  const init = {type: 'system', subtype: 'init', session_id: 'sess-1', model: 'stand-in'};
  if (process.env.FAKE_CLAUDE_MCP) init.mcp_servers = JSON.parse(process.env.FAKE_CLAUDE_MCP);
  out(init);
  const result = (ok) => out({type: 'result', subtype: ok ? 'success' : 'error_during_execution', is_error: !ok, session_id: 'sess-1', result: ok ? 'done' : '', duration_ms: 3});
  if (process.env.FAKE_CLAUDE_MODE === 'hang') {
    process.on('SIGINT', () => {
      result(false);
      process.exit(130);
    });
    setInterval(() => {}, 1000);
    return;
  }
  result(true);
});
`,
  {mode: 0o755},
);
process.env.TMPDIR = privateTmp;
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
process.env.STUDIO_CLAUDE_BIN = fake;
process.env.FAKE_CLAUDE_RECORD = record;
const {ClaudeRunError, MCP_CONFIG_PREFIX, StreamNormalizer, buildArgs, projectToolPolicy, runClaude} = await import('../server/agent/claude');
type ClaudeEvent = import('../server/agent/claude').ClaudeEvent;

const SERVERS = {
  ensemble: {type: 'http' as const, url: 'http://127.0.0.1:5170/mcp', headers: {Authorization: 'Bearer ${ENSEMBLE_MCP_TOKEN}', 'x-ensemble-token': '${STUDIO_TOKEN}'}, alwaysLoad: true, timeout: 240_000},
};
const base = {label: 'test', cwd: root, prompt: 'hello', model: 'stand-in', effort: 'low' as const};
const leftovers = () => fs.readdirSync(privateTmp).filter((n) => n.startsWith(MCP_CONFIG_PREFIX));
const recorded = () => JSON.parse(fs.readFileSync(record, 'utf8')) as {args: string[]; env: {mcpToken: string | null}; config?: {path: string; mode: number; text: string}};
const after = (args: string[], flag: string) => args.slice(args.indexOf(flag) + 1);

test('buildArgs: always strict; servers only through the file; mcp__* denied when there are none', () => {
  const none = buildArgs({...base, disallowedTools: ['WebFetch']}, null);
  assert.ok(none.includes('--strict-mcp-config'));
  assert.ok(!none.includes('--mcp-config'));
  assert.deepEqual(after(none, '--disallowedTools').slice(0, 2), ['WebFetch', 'mcp__*']);
  assert.ok(!none.includes('--no-session-persistence'));

  const bare = buildArgs(base, null);
  assert.deepEqual(after(bare, '--disallowedTools').slice(0, 1), ['mcp__*'], 'denied even when nothing else is');

  const withServers = buildArgs({...base, mcpServers: SERVERS, disallowedTools: ['WebFetch'], noSessionPersistence: true}, null, '/tmp/studio-mcp-x.json');
  assert.deepEqual(after(withServers, '--mcp-config').slice(0, 2), ['/tmp/studio-mcp-x.json', '--strict-mcp-config']);
  assert.ok(!withServers.includes('mcp__*'));
  assert.ok(withServers.includes('--no-session-persistence'));
});

test('a run with servers gets a private file with placeholders, removed when the run ends', async () => {
  const events: ClaudeEvent[] = [];
  delete process.env.FAKE_CLAUDE_MODE;
  process.env.FAKE_CLAUDE_MCP = JSON.stringify([{name: 'ensemble', status: 'connected'}]);
  const result = await runClaude({...base, mcpServers: SERVERS, env: {ENSEMBLE_MCP_TOKEN: 'launch-token-1'}, noSessionPersistence: true, onEvent: (e) => events.push(e)});
  assert.equal(result.ok, true);
  const rec = recorded();
  assert.ok(rec.config, 'the CLI was given a configuration file');
  assert.equal(rec.config.mode, 0o600);
  assert.equal(path.dirname(rec.config.path), privateTmp);
  assert.ok(path.basename(rec.config.path).startsWith(MCP_CONFIG_PREFIX));
  assert.deepEqual(JSON.parse(rec.config.text), {mcpServers: SERVERS});
  assert.ok(!rec.config.text.includes('launch-token-1'), 'the secret stays in the environment');
  assert.ok(!rec.args.some((a) => a.includes('launch-token-1')), 'and off the command line');
  assert.equal(rec.env.mcpToken, 'launch-token-1');
  assert.ok(rec.args.includes('--strict-mcp-config'));
  assert.ok(rec.args.includes('--no-session-persistence'));
  assert.deepEqual(leftovers(), [], 'the file is gone once the run settled');
  const init = events.find((e) => e.type === 'init');
  assert.deepEqual(init && init.type === 'init' ? init.mcp : null, [{name: 'ensemble', status: 'connected'}]);
});

test('a run without servers gets no file and denies every MCP tool', async () => {
  delete process.env.FAKE_CLAUDE_MCP;
  await runClaude(base);
  const rec = recorded();
  assert.equal(rec.config, undefined);
  assert.ok(rec.args.includes('--strict-mcp-config'));
  assert.ok(after(rec.args, '--disallowedTools').includes('mcp__*'));
  assert.deepEqual(leftovers(), []);
});

test('the file is removed after an abort too', async () => {
  process.env.FAKE_CLAUDE_MODE = 'hang';
  process.env.FAKE_CLAUDE_MCP = JSON.stringify([{name: 'ensemble', status: 'connected'}]);
  const stop = new AbortController();
  const run = runClaude({...base, mcpServers: SERVERS, signal: stop.signal});
  fs.rmSync(record, {force: true});
  // Wait until the stand-in is running (it has written its record) while the file exists.
  for (let i = 0; i < 400 && !fs.existsSync(record); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(leftovers().length, 1, 'the file exists while the agent runs');
  stop.abort();
  await assert.rejects(run, (e: unknown) => e instanceof ClaudeRunError && e.kind === 'aborted');
  assert.deepEqual(leftovers(), []);
  delete process.env.FAKE_CLAUDE_MODE;
});

test('servers that did not connect stop the run with kind "mcp"', async () => {
  for (const status of [[{name: 'ensemble', status: 'failed'}], [{name: 'other', status: 'connected'}]]) {
    process.env.FAKE_CLAUDE_MODE = 'hang';
    process.env.FAKE_CLAUDE_MCP = JSON.stringify(status);
    await assert.rejects(
      runClaude({...base, mcpServers: SERVERS}),
      (e: unknown) => e instanceof ClaudeRunError && e.kind === 'mcp' && /could not reach its tools \(ensemble: (failed|missing)\)/.test(e.message),
    );
    assert.deepEqual(leftovers(), []);
  }
  delete process.env.FAKE_CLAUDE_MODE;
  delete process.env.FAKE_CLAUDE_MCP;
});

test('an init message without server status is accepted', async () => {
  delete process.env.FAKE_CLAUDE_MCP;
  const r = await runClaude({...base, mcpServers: SERVERS});
  assert.equal(r.ok, true);
  assert.deepEqual(leftovers(), []);
});

test('the stream normaliser copies the server status of the init message', () => {
  const events: ClaudeEvent[] = [];
  const n = new StreamNormalizer('t', (e) => events.push(e));
  n.handle({type: 'system', subtype: 'init', session_id: 's', mcp_servers: [{name: 'ensemble', status: 'connected'}, 'junk']});
  n.handle({type: 'system', subtype: 'init', session_id: 's'});
  assert.deepEqual(events, [
    {type: 'init', sessionId: 's', model: undefined, mcp: [{name: 'ensemble', status: 'connected'}]},
    {type: 'init', sessionId: 's', model: undefined},
  ]);
});

test('the project tool policy keeps stored audio out of reach of file edits', () => {
  const project = path.join(root, 'projects', 'p1');
  fs.mkdirSync(project, {recursive: true});
  const policy = projectToolPolicy(project);
  assert.ok(policy.disallowedTools?.includes(`Edit(/${path.resolve(project)}/audio/**)`));
});

test.after(() => {
  fs.rmSync(root, {recursive: true, force: true});
});
