// The MCP tool server: the protocol as the SDK's own client speaks it, the refusals a raw request
// gets (token, version, body), dispatch with input validation, one call at a time per launch,
// cancellation, launch life cycle, and the Studio launch handles and sweep.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {hostsFor, lockServer} from '@ensemble/lock';
import {Client} from '@modelcontextprotocol/sdk/client';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import express from 'express';
import {RESULT_TEXT_CAP, ToolError, createMcpServer, type McpLog, type McpTool} from '../server/mcp/registry';
import {schemaProblems, validate, type JsonSchema} from '../server/mcp/schema';

// The Studio modules read their configuration at import time; temporary files go to a private folder.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-mcptest-'));
const privateTmp = path.join(root, 'tmp');
fs.mkdirSync(privateTmp);
process.env.TMPDIR = privateTmp;
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
process.env.STUDIO_TOKEN = 'server-token-for-tests';
const launchMod = await import('../server/mcp/launch');
const {mcpRouter} = await import('../server/mcp/server');
const {MCP_CONFIG_PREFIX} = await import('../server/agent/claude');
const {studioUrl} = await import('../server/config');

// ---------------------------------------------------------------- a core with test tools

type Ctx = {tag: string};
type Line = {level: string; context: string; message: string; extra?: Record<string, unknown>; error?: unknown};

const harness = () => {
  const lines: Line[] = [];
  const log: McpLog = (level, context, message, extra, error) => {
    lines.push({level, context, message, extra, error});
  };
  const core = createMcpServer<Ctx>({name: 'ensemble', version: '9.9.9', log, internalMessage: 'the tool failed; see the log'});
  let active = 0;
  let maxActive = 0;
  const started: string[] = [];
  const gates = new Map<string, () => void>();
  const tools: McpTool<Ctx>[] = [
    {
      name: 'echo',
      description: 'returns its input',
      inputSchema: {type: 'object', additionalProperties: false, required: ['text'], properties: {text: {type: 'string', minLength: 1, maxLength: 20}, times: {type: 'integer', minimum: 1, maximum: 3}}},
      handler: (args: {text: string; times?: number}, ctx) => ({text: args.text.repeat(args.times ?? 1), tag: ctx.launch.tag, role: ctx.launch.role}),
    },
    {
      name: 'refuse',
      description: 'always refuses',
      inputSchema: {type: 'object', additionalProperties: false, properties: {}},
      handler: () => {
        throw new ToolError('no-sample', 'there is no such sample; call sfx_list', {hint: 'list first'});
      },
    },
    {
      name: 'crash',
      description: 'throws an unexpected error',
      inputSchema: {type: 'object', additionalProperties: false, properties: {}},
      handler: () => {
        throw new Error('boom inside the tool');
      },
    },
    {
      name: 'big',
      description: 'returns too much text',
      inputSchema: {type: 'object', additionalProperties: false, properties: {}},
      handler: () => ({text: 'x'.repeat(RESULT_TEXT_CAP + 10)}),
    },
    {
      name: 'slow',
      description: 'holds the call for a while',
      inputSchema: {type: 'object', additionalProperties: false, properties: {ms: {type: 'integer', minimum: 0, maximum: 1000}}},
      handler: async (args: {ms?: number}) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, args.ms ?? 30));
        active--;
        return {ok: true};
      },
    },
    {
      name: 'wait',
      description: 'waits until released or cancelled',
      inputSchema: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: {type: 'string', maxLength: 20}}},
      handler: (args: {id: string}, ctx) =>
        new Promise((resolve, reject) => {
          started.push(args.id);
          gates.set(args.id, () => resolve({released: args.id}));
          ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), {once: true});
        }),
    },
  ];
  core.registerTools(tools);
  return {core, lines, started, gates, maxActive: () => maxActive, resetMax: () => (maxActive = 0)};
};

/** A loopback server with the lock in front, as the Studio server has. */
const serve = async (handle: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>, lockToken: string | null = 'lock-token') => {
  const hosts = new Set<string>();
  const server = http.createServer((req, res) => {
    if ((req.url ?? '').split('?')[0] === '/mcp') void handle(req, res);
    else {
      res.writeHead(404);
      res.end();
    }
  });
  lockServer(server, {hosts, token: lockToken, log: () => {}});
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  for (const h of hostsFor(port)) hosts.add(h);
  return {url: `http://127.0.0.1:${port}/mcp`, close: () => new Promise<void>((r) => server.close(() => r()))};
};

const post = (url: string, body: unknown, headers: Record<string, string> = {}, init: RequestInit = {}) =>
  fetch(url, {method: 'POST', headers: {'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-ensemble-token': 'lock-token', ...headers}, body: typeof body === 'string' ? body : JSON.stringify(body), ...init});

const call = (id: number, name: string, args: unknown) => ({jsonrpc: '2.0', id, method: 'tools/call', params: {name, arguments: args}});

test('the SDK client initialises, lists only the launch tools and calls them through the lock', async () => {
  const h = harness();
  const s = await serve(h.core.handle);
  const {token} = h.core.openLaunch({role: 'chat', tools: ['echo', 'refuse', 'crash'], trace: 't-1', context: {tag: 'A'}, logFields: {projectId: 'p1'}});
  const client = new Client({name: 'test', version: '1'});
  const transport = new StreamableHTTPClientTransport(new URL(s.url), {requestInit: {headers: {Authorization: `Bearer ${token}`, 'x-ensemble-token': 'lock-token'}}});
  try {
    await client.connect(transport);
    assert.deepEqual(client.getServerVersion(), {name: 'ensemble', version: '9.9.9'});
    assert.deepEqual(client.getServerCapabilities(), {tools: {listChanged: false}});

    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((t) => t.name), ['echo', 'refuse', 'crash'], 'only the tools of this launch, in registration order');
    assert.equal(listed.tools[0].inputSchema.type, 'object');

    const ok = await client.callTool({name: 'echo', arguments: {text: 'ab', times: 2}});
    assert.equal(ok.isError, false);
    assert.deepEqual(ok.structuredContent, {text: 'abab', tag: 'A', role: 'chat'});
    assert.deepEqual(JSON.parse((ok.content as {text: string}[])[0].text), ok.structuredContent);

    const bad = await client.callTool({name: 'echo', arguments: {text: '', times: 9, extra: 1}});
    assert.equal(bad.isError, true);
    const err = (bad.structuredContent as {error: {code: string; message: string}}).error;
    assert.equal(err.code, 'invalid-input');
    assert.match(err.message, /text: must have at least 1 character/);
    assert.match(err.message, /times: must be at most 3/);
    assert.match(err.message, /unknown field "extra"/);

    const refused = await client.callTool({name: 'refuse', arguments: {}});
    assert.equal(refused.isError, true);
    assert.deepEqual(refused.structuredContent, {error: {hint: 'list first', code: 'no-sample', message: 'there is no such sample; call sfx_list'}});

    const crashed = await client.callTool({name: 'crash', arguments: {}});
    assert.deepEqual(crashed.structuredContent, {error: {code: 'internal', message: 'the tool failed; see the log'}});
    const failure = h.lines.find((l) => l.message === 'tool failed');
    assert.ok(failure && failure.level === 'error' && (failure.error as Error).message === 'boom inside the tool', 'the unexpected failure is logged with its error');

    // A tool the registry has but this launch was not given does not exist for it.
    await assert.rejects(client.callTool({name: 'slow', arguments: {}}), (e: Error & {code?: number}) => e.code === -32602 && /unknown tool/.test(e.message));
    await assert.rejects(client.callTool({name: 'nope', arguments: {}}), (e: Error & {code?: number}) => e.code === -32602);

    // One info line per call, with identifiers and never the token or the arguments.
    const calls = h.lines.filter((l) => l.message === 'tool call');
    assert.equal(calls.length, 4);
    assert.deepEqual(
      calls.map((l) => [l.extra?.tool, l.extra?.ok, l.extra?.code]),
      [
        ['echo', true, undefined],
        ['echo', false, 'invalid-input'],
        ['refuse', false, 'no-sample'],
        ['crash', false, 'internal'],
      ],
    );
    for (const l of calls) {
      assert.equal(l.level, 'info');
      assert.equal(l.extra?.projectId, 'p1');
      assert.equal(l.extra?.trace, 't-1');
      assert.equal(typeof l.extra?.ms, 'number');
    }
    assert.ok(!JSON.stringify(h.lines).includes(token), 'the token is never logged');
    assert.ok(!JSON.stringify(h.lines).includes('abab'), 'tool arguments and results are not logged');
  } finally {
    await client.close().catch(() => {});
    await s.close();
  }
});

test('raw requests: token, method, version, body and batch handling', async () => {
  const h = harness();
  const s = await serve(h.core.handle);
  const {launch, token} = h.core.openLaunch({role: 'soundDesigner', tools: ['echo'], trace: 't-2', context: {tag: 'B'}});
  const auth = {authorization: `Bearer ${token}`};
  try {
    // The lock is in front: without the server token nothing reaches the tool server.
    const locked = await fetch(s.url, {method: 'POST', headers: {authorization: `Bearer ${token}`}, body: '{}'});
    assert.equal(locked.status, 401);
    const foreign = await post(s.url, call(1, 'echo', {text: 'a'}), {...auth, origin: 'http://evil.example'});
    assert.equal(foreign.status, 403);

    for (const headers of [{}, {authorization: 'Bearer not-a-launch'}, {authorization: `Basic ${token}`}] as Record<string, string>[]) {
      const r = await post(s.url, call(1, 'echo', {text: 'a'}), headers);
      assert.equal(r.status, 401);
      assert.equal(r.headers.get('www-authenticate'), 'Bearer');
      assert.deepEqual(await r.json(), {jsonrpc: '2.0', id: null, error: {code: -32001, message: 'unknown or closed launch'}});
    }

    for (const method of ['GET', 'DELETE']) {
      const r = await fetch(s.url, {method, headers: {...auth, 'x-ensemble-token': 'lock-token'}});
      assert.equal(r.status, 405);
      assert.equal(r.headers.get('allow'), 'POST');
    }

    const version = await post(s.url, call(1, 'echo', {text: 'a'}), {...auth, 'mcp-protocol-version': '1999-01-01'});
    assert.equal(version.status, 400);
    assert.equal(((await version.json()) as {error: {code: number}}).error.code, -32600);
    const known = await post(s.url, call(1, 'echo', {text: 'a'}), {...auth, 'mcp-protocol-version': '2025-06-18'});
    assert.equal(known.status, 200);

    const garbage = await post(s.url, '{"jsonrpc": "2.0", ', auth);
    assert.equal(garbage.status, 400);
    assert.equal(((await garbage.json()) as {error: {code: number}}).error.code, -32700);
    for (const body of ['[]', '42', '"x"', '[1]']) {
      const r = await post(s.url, body, auth);
      assert.equal(r.status, 400, body);
      assert.equal(((await r.json()) as {error: {code: number}}).error.code, -32600, body);
    }

    const huge = await post(s.url, JSON.stringify({jsonrpc: '2.0', id: 1, method: 'ping', params: {pad: 'x'.repeat(2 * 1024 * 1024)}}), auth);
    assert.equal(huge.status, 413);

    const initialized = await post(s.url, {jsonrpc: '2.0', method: 'notifications/initialized'}, auth);
    assert.equal(initialized.status, 202);
    assert.equal(await initialized.text(), '');

    const init = (await (await post(s.url, {jsonrpc: '2.0', id: 'i', method: 'initialize', params: {protocolVersion: '2025-03-26', capabilities: {}, clientInfo: {name: 'x', version: '1'}}}, auth)).json()) as {result: {protocolVersion: string}};
    assert.equal(init.result.protocolVersion, '2025-03-26', 'a supported version is echoed');
    const newer = (await (await post(s.url, {jsonrpc: '2.0', id: 'j', method: 'initialize', params: {protocolVersion: '2099-01-01'}}, auth)).json()) as {result: {protocolVersion: string}};
    assert.equal(newer.result.protocolVersion, '2025-11-25', 'an unknown version gets the newest');

    const batch = await post(s.url, [{jsonrpc: '2.0', id: 1, method: 'ping'}, {jsonrpc: '2.0', method: 'notifications/initialized'}, {jsonrpc: '2.0', id: 2, method: 'resources/list'}, call(3, 'echo', {text: 'hi'})], auth);
    assert.equal(batch.status, 200);
    const answers = (await batch.json()) as {id: number; result?: {structuredContent?: unknown}; error?: {code: number}}[];
    assert.deepEqual(
      answers.map((a) => a.id),
      [1, 2, 3],
      'no response entry for the notification',
    );
    assert.deepEqual(answers[0].result, {});
    assert.equal(answers[1].error?.code, -32601);
    assert.deepEqual(answers[2].result?.structuredContent, {text: 'hi', tag: 'B', role: 'soundDesigner'});

    // A closed launch's token is refused like an unknown one.
    h.core.closeLaunch(launch);
    assert.equal(launch.closed, true);
    assert.equal(h.core.launchOf(token), undefined);
    const closed = await post(s.url, call(1, 'echo', {text: 'a'}), auth);
    assert.equal(closed.status, 401);
  } finally {
    await s.close();
  }
});

test('a result over the text cap is refused, and the tool is logged as needing shorter lists', async () => {
  const h = harness();
  const s = await serve(h.core.handle);
  const {token} = h.core.openLaunch({role: 'chat', tools: ['big'], trace: 't-3', context: {tag: 'C'}});
  try {
    const r = (await (await post(s.url, call(1, 'big', {}), {authorization: `Bearer ${token}`})).json()) as {result: {isError: boolean; structuredContent: {error: {code: string}}}};
    assert.equal(r.result.isError, true);
    assert.equal(r.result.structuredContent.error.code, 'too-large');
    assert.ok(h.lines.some((l) => l.level === 'error' && /text cap/.test(l.message)));
  } finally {
    await s.close();
  }
});

test('calls of one launch run one at a time; different launches run side by side', async () => {
  const h = harness();
  const s = await serve(h.core.handle);
  const a = h.core.openLaunch({role: 'chat', tools: ['slow'], trace: 'a', context: {tag: 'A'}});
  const b = h.core.openLaunch({role: 'chat', tools: ['slow'], trace: 'b', context: {tag: 'B'}});
  try {
    await Promise.all([1, 2, 3].map((i) => post(s.url, call(i, 'slow', {ms: 40}), {authorization: `Bearer ${a.token}`}).then((r) => r.json())));
    assert.equal(h.maxActive(), 1);
    h.resetMax();
    await Promise.all([a.token, b.token].map((t, i) => post(s.url, call(i, 'slow', {ms: 80}), {authorization: `Bearer ${t}`}).then((r) => r.json())));
    assert.equal(h.maxActive(), 2);
  } finally {
    await s.close();
  }
});

test('a call sees its request closed, its cancellation and its launch closing through the signal', async () => {
  const h = harness();
  const s = await serve(h.core.handle);
  const {launch, token} = h.core.openLaunch({role: 'chat', tools: ['wait'], trace: 't-4', context: {tag: 'D'}, onClose: (_l, reason) => closes.push(reason)});
  const closes: string[] = [];
  const auth = {authorization: `Bearer ${token}`};
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(cond(), 'condition reached');
  };
  try {
    // The client gives up: the handler's signal aborts and no response is written.
    const gone = new AbortController();
    const first = post(s.url, call(1, 'wait', {id: 'left'}), auth, {signal: gone.signal}).catch((e: Error) => e.name);
    await until(() => h.started.includes('left'));
    gone.abort();
    assert.equal(await first, 'AbortError');
    await until(() => h.lines.some((l) => l.message === 'tool call cancelled'));
    assert.match(String(h.lines.find((l) => l.message === 'tool call cancelled')?.extra?.why), /request closed/);

    // The client cancels by notification.
    const second = post(s.url, call(7, 'wait', {id: 'cancel'}), auth).then((r) => r.json());
    await until(() => h.started.includes('cancel'));
    const note = await post(s.url, {jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 7, reason: 'timeout'}}, auth);
    assert.equal(note.status, 202);
    const answer = (await second) as {result: {structuredContent: {error: {code: string}}}};
    assert.equal(answer.result.structuredContent.error.code, 'cancelled');

    // A released call answers normally.
    const third = post(s.url, call(8, 'wait', {id: 'free'}), auth).then((r) => r.json());
    await until(() => h.gates.has('free'));
    h.gates.get('free')?.();
    assert.deepEqual(((await third) as {result: {structuredContent: unknown}}).result.structuredContent, {released: 'free'});

    // Closing the launch stops its running call and runs the close hook once.
    const fourth = post(s.url, call(9, 'wait', {id: 'closing'}), auth).then((r) => r.json());
    await until(() => h.started.includes('closing'));
    h.core.closeLaunch(launch, 'run ended');
    h.core.closeLaunch(launch, 'again');
    assert.equal(((await fourth) as {result: {structuredContent: {error: {code: string}}}}).result.structuredContent.error.code, 'cancelled');
    assert.deepEqual(closes, ['run ended']);
  } finally {
    await s.close();
  }
});

test('launches: unknown tools are refused at open, old launches are swept, closeAll closes the rest', () => {
  const h = harness();
  assert.throws(() => h.core.openLaunch({role: 'chat', tools: ['echo', 'ghost'], trace: 'x', context: {tag: 'x'}}), /unregistered tools: ghost/);
  const old = h.core.openLaunch({role: 'chat', tools: ['echo'], trace: 'old', context: {tag: 'o'}});
  const fresh = h.core.openLaunch({role: 'chat', tools: ['echo'], trace: 'new', context: {tag: 'n'}});
  assert.equal(h.core.openLaunches(), 2);
  assert.equal(h.core.sweepAged(60_000, old.launch.createdAt + 30_000), 0);
  fresh.launch.createdAt += 120_000;
  assert.equal(h.core.sweepAged(60_000, old.launch.createdAt + 90_000), 1);
  assert.equal(old.launch.closed, true);
  assert.ok(h.lines.some((l) => l.level === 'warn' && /outlived/.test(l.message)));
  assert.equal(h.core.closeAll(), 1);
  assert.equal(fresh.launch.closed, true);
  assert.equal(h.core.openLaunches(), 0);
});

test('registration refuses schemas the validator does not understand, bad names and duplicates', () => {
  const h = harness();
  const tool = (name: string, inputSchema: object): McpTool<Ctx> => ({name, description: 'd', inputSchema: inputSchema as McpTool<Ctx>['inputSchema'], handler: () => ({})});
  assert.throws(() => h.core.registerTools([tool('echo', {type: 'object'})]), /registered twice/);
  assert.throws(() => h.core.registerTools([tool('has space', {type: 'object'})]), /not 1-64/);
  assert.throws(() => h.core.registerTools([tool('p', {type: 'object', properties: {a: {type: 'string', pattern: '^x'}}})]), /keyword "pattern" is not supported/);
  assert.throws(() => h.core.registerTools([tool('q', {type: 'array'})]), /type must be "object"/);
  assert.throws(() => h.core.registerTools([tool('r', {type: 'object', properties: {a: {type: 'text'}}})]), /unknown type/);
});

test('schema: the supported subset, with problems that name the field', () => {
  const s: JsonSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['engine', 'code'],
    properties: {
      engine: {enum: ['python', 'tone']},
      code: {type: 'string', minLength: 1, maxLength: 5},
      seed: {type: 'integer', minimum: 0},
      gain: {type: 'number', maximum: 12},
      tags: {type: 'array', minItems: 1, maxItems: 2, items: {type: 'string'}},
      target: {oneOf: [{type: 'object', required: ['clip'], additionalProperties: false, properties: {clip: {type: 'string'}}}, {type: 'object', required: ['sample'], additionalProperties: false, properties: {sample: {type: 'string'}}}]},
    },
  };
  assert.deepEqual(validate(s, {engine: 'python', code: 'x', seed: 3, gain: 1.5, tags: ['a'], target: {clip: 'k1'}}), []);
  assert.deepEqual(validate(s, {engine: 'pd', code: 'x'}), ['engine: must be one of "python", "tone"']);
  assert.deepEqual(validate(s, {code: 'x'}), ['engine: is required']);
  assert.deepEqual(validate(s, {engine: 'tone', code: 'abcdef'}), ['code: must have at most 5 characters']);
  assert.deepEqual(validate(s, {engine: 'tone', code: '😀😀😀😀😀'}), [], 'length counts characters, not UTF-16 units');
  assert.deepEqual(validate(s, {engine: 'tone', code: 'x', seed: 1.5}), ['seed: must be a whole number']);
  assert.deepEqual(validate(s, {engine: 'tone', code: 'x', gain: 13}), ['gain: must be at most 12']);
  assert.deepEqual(validate(s, {engine: 'tone', code: 'x', tags: []}), ['tags: must have at least 1 item']);
  assert.deepEqual(validate(s, {engine: 'tone', code: 'x', tags: ['a', 2]}), ['tags[1]: must be a string']);
  assert.deepEqual(validate(s, {engine: 'tone', code: 'x', target: {clip: 'a', sample: 'b'}}), ['target: must match exactly one of 2 forms (it matches 0)']);
  assert.deepEqual(validate(s, {engine: 'tone', code: 'x', zzz: 1}), ['the arguments: unknown field "zzz"']);
  assert.deepEqual(validate(s, null), ['the arguments: must be an object']);
  assert.deepEqual(validate(s, {engine: 'tone', code: 'x', gain: Number.NaN}), ['gain: must be a number']);
  assert.deepEqual(validate({type: 'object', properties: {}}, {constructor: 1, __proto__: 2}), [], 'inherited names are not mistaken for declared fields');
  assert.deepEqual(validate({type: 'object', additionalProperties: false, properties: {}}, JSON.parse('{"toString": 1}')), ['the arguments: unknown field "toString"']);
  assert.deepEqual(schemaProblems(s), []);
});

// ---------------------------------------------------------------- the Studio instance

test('Studio launch handles: config with placeholders, environment, allowed names, close, hooks', () => {
  const closed: string[] = [];
  launchMod.onLaunchClose((l, reason) => closed.push(`${l.trace}:${reason}`));
  launchMod.mcp.registerTools([{name: 'sfx_probe', description: 'test tool', inputSchema: {type: 'object', additionalProperties: false, properties: {}}, handler: (_a, ctx) => ({project: ctx.launch.projectId})}]);
  const handle = launchMod.openMcpLaunch({projectId: 'p-7', role: 'soundDesigner', tools: ['sfx_probe'], scope: {sceneId: 's04', ownOnly: true, limits: {renders: 12, clips: 8}}, trace: 'sound-1'});
  try {
    assert.deepEqual(handle.mcpServers, {
      ensemble: {
        type: 'http',
        url: `${studioUrl()}/mcp`,
        headers: {Authorization: 'Bearer ${ENSEMBLE_MCP_TOKEN}', 'x-ensemble-token': '${STUDIO_TOKEN}'},
        alwaysLoad: true,
        timeout: launchMod.MCP_TOOL_TIMEOUT_MS,
      },
    });
    assert.ok(launchMod.MCP_TOOL_TIMEOUT_MS >= 240_000, 'longer than a render that waits its turn and runs to its limit');
    assert.equal(handle.env.STUDIO_TOKEN, 'server-token-for-tests');
    assert.match(handle.env.ENSEMBLE_MCP_TOKEN, /^[A-Za-z0-9_-]{43}$/, '32 random bytes, base64url');
    assert.deepEqual(handle.allowedTools, ['mcp__ensemble__sfx_probe']);
    assert.ok(!JSON.stringify(handle.mcpServers).includes(handle.env.ENSEMBLE_MCP_TOKEN), 'no secret in the configuration');
    assert.equal(launchMod.launchOf(handle.env.ENSEMBLE_MCP_TOKEN), handle.launch);
    assert.deepEqual(handle.launch.scope.limits, {renders: 12, clips: 8});
    assert.deepEqual(handle.launch.ledger, []);
  } finally {
    handle.close();
    handle.close();
  }
  assert.equal(launchMod.launchOf(handle.env.ENSEMBLE_MCP_TOKEN), undefined);
  assert.deepEqual(closed, ['sound-1:run ended'], 'the hook runs once');
});

test('Studio router: mounted on Express behind the lock, a launch token reaches its tools', async () => {
  const app = express();
  app.use('/mcp', mcpRouter());
  const hosts = new Set<string>();
  const server = http.createServer(app);
  lockServer(server, {hosts, token: 'lock-token', log: () => {}});
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  for (const x of hostsFor(port)) hosts.add(x);
  const url = `http://127.0.0.1:${port}/mcp`;
  const handle = launchMod.openMcpLaunch({projectId: 'p-8', role: 'chat', tools: ['sfx_probe'], scope: {ownOnly: false, limits: {renders: 40, clips: 40}}, trace: 'chat-1'});
  try {
    const r = await post(url, call(1, 'sfx_probe', {}), {authorization: `Bearer ${handle.env.ENSEMBLE_MCP_TOKEN}`});
    assert.equal(r.status, 200);
    assert.deepEqual(((await r.json()) as {result: {structuredContent: unknown}}).result.structuredContent, {project: 'p-8'});
    const get = await fetch(url, {headers: {'x-ensemble-token': 'lock-token'}});
    assert.equal(get.status, 405);
    handle.close();
    assert.equal((await post(url, call(2, 'sfx_probe', {}), {authorization: `Bearer ${handle.env.ENSEMBLE_MCP_TOKEN}`})).status, 401);
  } finally {
    handle.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('Studio sweep: stale configuration files go, fresh ones and other files stay; old launches close', async () => {
  const stale = path.join(privateTmp, `${MCP_CONFIG_PREFIX}old.json`);
  const fresh = path.join(privateTmp, `${MCP_CONFIG_PREFIX}new.json`);
  const other = path.join(privateTmp, 'unrelated.json');
  for (const f of [stale, fresh, other]) fs.writeFileSync(f, '{}');
  const hourAgo = new Date(Date.now() - 60 * 60_000);
  fs.utimesSync(stale, hourAgo, hourAgo);
  fs.utimesSync(other, hourAgo, hourAgo);
  const handle = launchMod.openMcpLaunch({projectId: 'p-9', role: 'chat', tools: ['sfx_probe'], scope: {ownOnly: false, limits: {renders: 40, clips: 40}}, trace: 'chat-old'});
  const r = await launchMod.sweepStale(Date.now() + launchMod.LAUNCH_MAX_AGE_MS + 1000);
  // The clock moved past the launch's age limit, so the fresh file is old by then too; check the
  // files with the real clock.
  assert.equal(handle.launch.closed, true, 'a launch older than the limit is closed');
  assert.ok(r.expired >= 1);
  for (const f of [stale, fresh]) fs.rmSync(f, {force: true});
  fs.writeFileSync(stale, '{}');
  fs.writeFileSync(fresh, '{}');
  fs.utimesSync(stale, hourAgo, hourAgo);
  const r2 = await launchMod.sweepStale();
  assert.equal(r2.removed, 1);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(fresh), true);
  assert.equal(fs.existsSync(other), true);
  launchMod.closeAllLaunches();
});

test.after(() => {
  launchMod.closeAllLaunches();
  fs.rmSync(root, {recursive: true, force: true});
});
