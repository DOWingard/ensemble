#!/usr/bin/env node
// Stands in for the agent and transcription programs in the smoke test. It answers the version and
// sign-in questions, plays the sign-in command (signed in once any code is typed), and otherwise
// "works" for a while and fails, so a build starts and stays running at no cost. The runs it does
// answer:
//   - the style compiler's (recognised by its output schema): a small fixed set of changes, the
//     first time with one that fails a check so the correcting round is exercised;
//   - the Channelverse plan (its schema names "verseEntries"): one prop, a street lamp;
//   - a Channelverse entry (its prompt starts with "Channelverse entry: "): writes the lamp;
//   - a sound designer's turn (an MCP config and no built-in tools): asks the Studio's sound tools
//     for the scene, renders one cue with the built-in synthesizer and places it in the first pause.
// The smoke checks parse what it prints, so every byte of its output is deliberate.
//
// STUB_CLAUDE_STATE names a file holding the sign-in state: "out" means signed out, anything else
// (or no file) means signed in. A successful sign-in writes "in" to it. STUB_MCP_STATUS, when set,
// is the status the init line reports for the tool server (to play a server that failed to load).
import fs from 'node:fs';
import path from 'node:path';

const stateFile = process.env.STUB_CLAUDE_STATE || '/nonexistent';
const [first, second] = process.argv.slice(2);
const say = (/** @type {string} */ text) => process.stdout.write(text);

/** One line from stdin without its newline; at end of input, whatever arrived before it. */
const readLine = () =>
  new Promise((resolve) => {
    let buffer = '';
    const done = () => {
      process.stdin.pause();
      resolve(buffer.split('\n')[0]);
    };
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.includes('\n')) done();
    });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
  });

if (first === '--version' || first === '-v') {
  say('2.1.328 (stub)\n');
  process.exit(0);
}
if (first === '--help' || first === '-h') {
  say('stub\n');
  process.exit(0);
}

if (first === 'auth' && second === 'status') {
  let state = '';
  try {
    state = fs.readFileSync(stateFile, 'utf8').replace(/\n+$/, '');
  } catch {
    // No state file yet: signed in.
  }
  if (state === 'out') {
    say('{"loggedIn":false,"authMethod":"none","email":"must-not-be-read@example.invalid"}\n');
    process.exit(1);
  }
  say('{"loggedIn":true,"authMethod":"claude.ai","email":"must-not-be-read@example.invalid"}\n');
  process.exit(0);
}

if (first === 'auth' && second === 'login') {
  const link = 'https://example.invalid/oauth?state=stub';
  say('Opening browser to sign in…\n');
  // The link is an OSC 8 terminal hyperlink, as the real command prints it.
  say(`If the browser didn't open, visit: \u001b]8;;${link}\u0007${link}\u001b]8;;\u0007\n`);
  say('Paste code here if prompted > ');
  // Spaces, tabs and newlines around the code are dropped, as a shell's `read` does.
  const code = (await readLine()).replace(/^[ \t\n]+|[ \t\n]+$/g, '');
  if (!code) process.exit(1);
  try {
    fs.writeFileSync(stateFile, 'in\n');
  } catch (e) {
    process.stderr.write(`stub-agent: could not record the sign-in in ${stateFile}: ${/** @type {Error} */ (e).message}\n`);
  }
  say('Login successful.\n');
  process.exit(0);
}

// The style compiler: its structured output names `changes`. A conversation's first run writes
// one value without its quotes, which the run that resumes it puts right, and makes the secondary
// text too faint to read, which the compiler repairs itself.
const schemaArg = process.argv[process.argv.indexOf('--json-schema') + 1] ?? '';
if (process.argv.includes('--json-schema') && schemaArg.includes('"changes"')) {
  process.stdin.resume();
  await new Promise((resolve) => process.stdin.on('end', resolve));
  const resumed = process.argv.includes('--resume');
  const session = process.argv[process.argv.indexOf(resumed ? '--resume' : '--session-id') + 1] ?? 'stub-session';
  const change = (/** @type {string} */ path, /** @type {unknown} */ value) => ({path, json: JSON.stringify(value)});
  const changes = resumed
    ? [change('color.neutrals.panel', '#18283C')]
    : [change('color.neutrals.canvas', '#0F1B2B'), {path: 'color.neutrals.panel', json: '#18283C'}, change('color.neutrals.textSecondary', '#22364E'), change('meta.essence', 'A stub look for the smoke test')];
  say(`${JSON.stringify({type: 'system', subtype: 'init', session_id: session, model: 'stub'})}\n`);
  say(`${JSON.stringify({type: 'result', subtype: 'success', is_error: false, session_id: session, result: '', duration_ms: 5, total_cost_usd: 0, structured_output: {summary: 'A stub look for the smoke test.', changes}})}\n`);
  process.exit(0);
}

/** The session id the caller gave (a new run or a resumed one). */
const sessionArg = () => process.argv[process.argv.indexOf(process.argv.includes('--resume') ? '--resume' : '--session-id') + 1] ?? 'stub-session';
/** Everything on stdin: an agent run's prompt, which the caller always ends. */
const readAll = () =>
  new Promise((resolve) => {
    let text = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => (text += chunk));
    process.stdin.on('end', () => resolve(text));
    process.stdin.on('error', () => resolve(text));
  });
const answer = (/** @type {string} */ session, /** @type {string} */ result, /** @type {Record<string, unknown>} */ extra = {}) => {
  say(`${JSON.stringify({type: 'result', subtype: 'success', is_error: false, session_id: session, result, duration_ms: 5, total_cost_usd: 0, ...extra})}\n`);
};

/** The one entry the Channelverse plan names. */
const LAMP_ENTRY = {id: 'smoke-lamp', category: 'props', stack: 'math', form: 'member', kind: 'prop', variants: ['2d'], description: 'A street lamp that stands at the edge of a scene.', brief: 'A thin post with a round lamp on top, in the secondary text colour.'};

/** The lamp as an entry writer leaves it: one component, every prop with a default. */
const LAMP_SOURCE = `import React from 'react';
import {C} from '@stack/style';

/** A street lamp. Props: x, y (px, the base centre), scale. 260 px tall at scale 1. \`<SmokeLamp x={960} y={780} />\` */
export const SmokeLamp = ({x = 960, y = 780, scale = 1}: {x?: number; y?: number; scale?: number}) => (
  <g transform={\`translate(\${x} \${y}) scale(\${scale})\`}>
    <rect x={-6} y={-220} width={12} height={220} fill={C.textSecondary} />
    <circle cx={0} cy={-240} r={28} fill={C.textSecondary} />
  </g>
);
`;

// The Channelverse plan: one prop.
if (process.argv.includes('--json-schema') && schemaArg.includes('"verseEntries"')) {
  await readAll();
  const session = sessionArg();
  say(`${JSON.stringify({type: 'system', subtype: 'init', session_id: session, model: 'stub'})}\n`);
  answer(session, '', {structured_output: {verseEntries: [LAMP_ENTRY]}});
  process.exit(0);
}

/** The value after `flag`, or null when the flag is absent. */
const flagValue = (/** @type {string} */ flag) => (process.argv.includes(flag) ? (process.argv[process.argv.indexOf(flag) + 1] ?? null) : null);

/**
 * A sound designer's turn against the Studio's tool server, spoken over plain HTTP JSON-RPC: the
 * scene's context, one render with the built-in synthesizer, one placement in the first pause.
 * @returns {Promise<string>} the report's first line
 */
const soundTurn = async (/** @type {string} */ configFile) => {
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  const server = Object.values(config.mcpServers ?? {})[0];
  if (!server?.url) return 'SOUND: none — the tools answered no-server';
  // The config holds ${VAR} placeholders; the caller puts their values in the environment.
  const fill = (/** @type {string} */ v) => v.replace(/\$\{(\w+)\}/g, (_, name) => process.env[name] ?? '');
  const headers = Object.fromEntries(Object.entries(server.headers ?? {}).map(([k, v]) => [k, fill(String(v))]));
  let id = 0;
  const call = async (/** @type {string} */ method, /** @type {unknown} */ params) => {
    const res = await fetch(server.url, {method: 'POST', headers: {...headers, 'content-type': 'application/json', accept: 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: ++id, method, params})});
    const body = /** @type {any} */ (await res.json().catch(() => null));
    if (!res.ok || !body || body.error) throw Object.assign(new Error(body?.error?.message ?? `HTTP ${res.status}`), {code: String(body?.error?.code ?? res.status)});
    return body.result;
  };
  const tool = async (/** @type {string} */ name, /** @type {Record<string, unknown>} */ args) => {
    const result = await call('tools/call', {name, arguments: args});
    if (result?.isError) throw Object.assign(new Error(`${name} refused`), {code: String(result.structuredContent?.code ?? name)});
    return result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text ?? '{}');
  };
  try {
    await call('initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'stub-agent', version: '1'}});
    await call('tools/list', {});
    const context = await tool('sfx_context', {});
    const gap = context?.gaps?.[0] ?? {from: 0};
    const code = 'const synth = new Tone.Synth().toDestination();\nsynth.triggerAttackRelease("C5", 0.08, 0);\nsynth.triggerAttackRelease("G5", 0.08, 0.1);';
    const rendered = await tool('sfx_render', {engine: 'tone', code, durationSec: 0.4, seed: 1, name: 'Smoke blip', class: 'ui'});
    await tool('sfx_place', {draft: rendered.draft, channel: 'auto', alignTransientTo: Math.round((gap.from + 0.1) * 1000) / 1000});
    return 'SOUND: 1 cues';
  } catch (e) {
    return `SOUND: none — the tools answered ${/** @type {any} */ (e).code ?? 'error'}`;
  }
};

const mcpConfig = flagValue('--mcp-config');
if (mcpConfig && flagValue('--tools') === '') {
  await readAll();
  const session = sessionArg();
  say(`${JSON.stringify({type: 'system', subtype: 'init', session_id: session, model: 'stub', mcp_servers: [{name: 'ensemble', status: process.env.STUB_MCP_STATUS || 'connected'}]})}\n`);
  answer(session, await soundTurn(mcpConfig));
  process.exit(0);
}

// A Channelverse entry: the lamp, written where the plan's adapter expects a 2D member.
if (process.argv.includes('-p')) {
  const prompt = /** @type {string} */ (await readAll());
  const entry = /^Channelverse entry: ([a-z0-9-]+)/.exec(prompt);
  if (entry) {
    const session = sessionArg();
    const file = path.join(process.cwd(), 'shared', 'cast', `${entry[1]}.tsx`);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, LAMP_SOURCE);
    say(`${JSON.stringify({type: 'system', subtype: 'init', session_id: session, model: 'stub'})}\n`);
    answer(session, `Wrote ${path.relative(process.cwd(), file)}.`);
    process.exit(0);
  }
}

await new Promise((resolve) => setTimeout(resolve, 40_000));
process.stderr.write('stub: no real work is done in the smoke test\n');
process.exit(1);
