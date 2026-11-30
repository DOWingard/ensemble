// Sound requests in the chat: references to a sound and to a moment of an audio channel are taken
// and told to the agent as what the mix holds now, they need no frame capture, a turn's state
// block names the channels the way the user sees them, a sound request sent without words has a
// meaning, and the sound tools reach the agent only through its turn's launch: a private
// configuration file that is gone when the run ends, and a token that stops working with it. The
// agent CLI is a stand-in written by the test; no real agent, render or browser runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {defaultMix, newChannel, type AudioMix, type MixClip} from '../shared/audioMix';
import type {SampleEntry} from '../shared/projectAudio';
import type {ChannelPointRef, SoundRef} from '../shared/sound';
import type {Project, ProjectView, Ref, ResolvedClip} from '../shared/types';

// The stand-in CLI records what it was given (arguments, the token in its environment, the MCP
// configuration file while it exists, the prompt) and answers with one sound tool call.
const standInDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-soundrefs-cli-'));
const standIn = path.join(standInDir, 'stand-in-claude.mjs');
const records = path.join(standInDir, 'records');
fs.mkdirSync(records);
fs.writeFileSync(
  standIn,
  `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const rec = {args, token: process.env.ENSEMBLE_MCP_TOKEN ?? null, prompt: ''};
const i = args.indexOf('--mcp-config');
if (i >= 0) {
  const f = args[i + 1];
  rec.config = {path: f, mode: fs.statSync(f).mode & 0o777, text: fs.readFileSync(f, 'utf8')};
}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (rec.prompt += d));
process.stdin.on('end', () => {
  const dir = process.env.FAKE_CLAUDE_RECORDS;
  fs.writeFileSync(path.join(dir, String(fs.readdirSync(dir).length).padStart(3, '0') + '.json'), JSON.stringify(rec));
  out({type: 'system', subtype: 'init', session_id: 'sess-1', model: 'stand-in', mcp_servers: i >= 0 ? [{name: 'ensemble', status: 'connected'}] : []});
  if (i >= 0) {
    const input = {draft: 'd1', channel: 'a2', at: 1.5, name: 'door thud'};
    out({type: 'assistant', message: {id: 'm1', content: [{type: 'tool_use', id: 'tu1', name: 'mcp__ensemble__sfx_place', input}]}});
    out({type: 'user', message: {content: [{type: 'tool_result', tool_use_id: 'tu1', content: JSON.stringify({clip: {id: 'k0123456789', channel: 'a2', start: 1.5}}), is_error: false}]}});
  }
  out({type: 'assistant', message: {id: 'm2', content: [{type: 'text', text: 'Done.'}]}});
  out({type: 'result', subtype: 'success', is_error: false, session_id: 'sess-1', result: 'Done.', duration_ms: 3});
});
`,
  {mode: 0o755},
);
process.env.STUDIO_CLAUDE_BIN = standIn;
process.env.FAKE_CLAUDE_RECORDS = records;
process.env.STUDIO_LOG_LEVEL ??= 'error';

const {sfxSandbox} = await import('./helpers/sfx-sandbox');
const box = await sfxSandbox('soundrefs');
const chat = await import('../server/agent/chat');
const {captureRefs, formatRefs} = await import('../server/agent/refs');
const {MCP_CONFIG_PREFIX} = await import('../server/agent/claude');
const {validSoundRef} = await import('../shared/sound');
const {SFX_TOOLS} = await import('../shared/sound');

test.after(async () => {
  await box.cleanup();
  fs.rmSync(standInDir, {recursive: true, force: true});
});

// ---------------------------------------------------------------- fixtures

const FPS = 30;
const CLIPS: ResolvedClip[] = [
  {slot: 0, beat: 0, sceneId: 's01', from: 0, frames: 120},
  {slot: 1, beat: 1, sceneId: 's02', from: 120, frames: 120},
];
const project = {
  name: 'Demo', fps: FPS, width: 1920, height: 1080, mode: 'quantitative', build: {state: 'done'},
  scenes: [
    {id: 's01', title: 'The shop', beat: 0, file: 'scenes/s01.tsx'},
    {id: 's02', title: 'Rain', beat: 1, file: 'scenes/s02.tsx'},
  ],
  timeline: {slots: [{beat: 0, sceneId: 's01'}, {beat: 1, sceneId: 's02'}]},
} as unknown as Project;

const THUD = 's0123456789ab';
const HUM = 's00000000beef';
const clip = (id: string, sample: string, start: number, len: number): MixClip => ({id, sample, start, in: 0, out: len, gain: 0.5, fadeIn: 0, fadeOut: 0}) as MixClip;
/** Voiceover, A2 (id a2) with the thud at 1.25 s, A3 (id a4: a3 was deleted) empty. */
const mixWithGap = (): AudioMix => {
  const mix = defaultMix();
  mix.channels.push({...newChannel('a2'), clips: [clip('k0123456789', THUD, 1.25, 0.5)]}, newChannel('a4'));
  mix.nextChannel = 5;
  return mix;
};
const entry = (id: string, name: string, generated: boolean): SampleEntry =>
  ({
    id, path: `audio/${name}.wav`, folder: '', name, hash: '0'.repeat(16), frames: 24000, channels: 1, encoding: 's16', duration: 0.5, bytes: 48044, addedAt: '2026-11-23T00:00:00.000Z',
    origin: generated ? 'generated' : 'import',
    ...(generated ? {recipe: {v: 1, engine: 'python', code: 'def render():\n    return tone()\n', seed: 11, class: 'foley', request: 'a door thud', origin: {role: 'chat', trace: 't'}}} : {}),
  }) as SampleEntry;
const WORDS = [
  {text: 'The', start: 0.5, end: 0.7},
  {text: 'shop', start: 0.75, end: 1.0},
  {text: 'door', start: 1.05, end: 1.3},
  {text: 'closes', start: 1.35, end: 1.8},
  {text: 'rain', start: 4.4, end: 4.8},
];
const soundCtx = (samples: Record<string, SampleEntry | null>) => ({clips: CLIPS, sound: {mix: mixWithGap(), samples, words: WORDS}});

// ---------------------------------------------------------------- references

test('sound and channel-point references are taken, with only their known fields; malformed ones are refused', async () => {
  const sound = {kind: 'sound', sample: THUD, clip: {id: 'k0123456789', channel: 'a2', start: 1.25}, name: '  door thud  ', generated: true, extra: 'dropped'};
  assert.deepEqual(validSoundRef(sound), {kind: 'sound', sample: THUD, clip: {id: 'k0123456789', channel: 'a2', start: 1.25}, name: 'door thud', generated: true});
  assert.deepEqual(validSoundRef({kind: 'channel-point', channel: 'a1', time: 2, sceneId: 's01'}), {kind: 'channel-point', channel: 'a1', time: 2, sceneId: 's01'});
  assert.equal(validSoundRef({kind: 'sound', sample: '../etc', name: 'x', generated: true}), null);
  assert.equal(validSoundRef({kind: 'channel-point', channel: 'a1', time: -1}), null);

  // The chat refuses what it cannot act on before anything is stored or queued.
  const {id} = box.makeProject();
  await assert.rejects(chat.sendMessage(id, 'x', [{kind: 'sound', sample: 'nope', name: 'x', generated: true} as unknown as Ref]), chat.ChatInputError);
  await assert.rejects(chat.sendMessage(id, 'x', [{kind: 'scene', sceneId: 's01', source: 'sidebar', want: 'everything'} as unknown as Ref]), chat.ChatInputError);
});

test('a reference to a sound or a moment of a channel needs no frame capture', async () => {
  const {id} = box.makeProject();
  const refs: Ref[] = [
    {kind: 'sound', sample: THUD, name: 'door thud', generated: true},
    {kind: 'channel-point', channel: 'a1', time: 1.2},
  ];
  assert.deepEqual(await captureRefs(id, refs), [null, null]);
});

test('a moment of a background channel names the lane as the user sees it and where to place the sound', () => {
  const ref: ChannelPointRef = {kind: 'channel-point', channel: 'a4', time: 1.2};
  const text = formatRefs(project, [ref], [null], soundCtx({}));
  assert.match(text, /^<studio-ref n="1" kind="channel-point" channel="a4" time="1\.200">/);
  assert.match(text, /a moment on channel A3 \(id a4\) Background \(no clip there\)/);
  assert.match(text, /in scene s01 "The shop"/);
  assert.match(text, /sfx_place \{"channel": "a4", "alignTransientTo": 1\.200\}/);
  const onClip = formatRefs(project, [{kind: 'channel-point', channel: 'a2', time: 1.5}], [null], soundCtx({[THUD]: entry(THUD, 'door thud', true)}));
  assert.match(onClip, /A2 \(id a2\) Background \(clip k0123456789 "door thud" plays there\)/);
  const gone = formatRefs(project, [{kind: 'channel-point', channel: 'a9', time: 1}], [null], soundCtx({}));
  assert.match(gone, /which no longer exists/);
});

test('a moment of the voiceover quotes what is said there and asks for sounds that fit', () => {
  const text = formatRefs(project, [{kind: 'channel-point', channel: 'a1', time: 1.2, sceneId: 's01'}], [null], soundCtx({}));
  assert.match(text, /a moment on the voiceover · project 0:01\.200 · in scene s01/);
  assert.match(text, /spoken there: "The shop door closes …"/);
  assert.match(text, /the voiceover holds no effects, so place it with sfx_place on channel "auto"/);
});

test('a placed sound is described from the mix as it is now, with how it was made and how to change it', () => {
  const ref: SoundRef = {kind: 'sound', sample: THUD, clip: {id: 'k0123456789', channel: 'a2', start: 9}, name: 'old label', generated: true};
  const text = formatRefs(project, [ref], [null], soundCtx({[THUD]: entry(THUD, 'door thud', true)}));
  assert.match(text, /^<studio-ref n="1" kind="sound" sample="s0123456789ab" clip="k0123456789">/);
  assert.match(text, /a placed sound · "door thud" · channel A2 \(id a2\) Background · project 0:01\.250–0:01\.750 \(0\.500 s\) · gain −6\.0 dB/);
  assert.match(text, /generated: python · seed 11 · class foley · asked for: "a door thud"/);
  assert.match(text, /sfx_change \{"clip": "k0123456789"\}/);

  const stored = formatRefs(project, [{kind: 'sound', sample: HUM, name: 'hum', generated: false}], [null], soundCtx({[HUM]: entry(HUM, 'hum', false)}));
  assert.match(stored, /a stored sound · "hum" · not placed \(Audio list\)/);
  assert.match(stored, /not generated \(imported audio\): it has no code to remix/);

  const deleted = formatRefs(project, [{kind: 'sound', sample: HUM, name: 'hum', generated: true}], [null], soundCtx({[HUM]: null}));
  assert.match(deleted, /no longer exists in the project \(it was deleted\)/);
  const removed = formatRefs(project, [{kind: 'sound', sample: THUD, clip: {id: 'k9999999999', channel: 'a2', start: 1}, name: 'door thud', generated: true}], [null], soundCtx({[THUD]: entry(THUD, 'door thud', true)}));
  assert.match(removed, /the clip k9999999999 no longer exists in the mix \(it was removed\)/);
});

test('a scene reference that asks for sound says so', () => {
  const text = formatRefs(project, [{kind: 'scene', sceneId: 's02', source: 'timeline', want: 'sound'}], [null], {clips: CLIPS});
  assert.match(text, /the request is about sound for this scene/);
  assert.doesNotMatch(formatRefs(project, [{kind: 'scene', sceneId: 's02', source: 'timeline'}], [null], {clips: CLIPS}), /about sound/);
});

// ---------------------------------------------------------------- the state block

test('the state block lists the channels by tag and id, the voice level, the sounds near the playhead and the engines', () => {
  const mix = mixWithGap();
  mix.channels[1].clips.push(clip('k0000000002', HUM, 40, 2));
  mix.duck = {...mix.duck, amount: 0.5};
  const lines = chat.formatSoundState(project, mix, {
    samples: new Map([[THUD, entry(THUD, 'door thud', true)], [HUM, entry(HUM, 'hum', false)]]),
    engines: [{id: 'python', available: true}, {id: 'tone', available: true}, {id: 'pd', available: false, reason: 'not found'}],
    voiceLufs: -17.5,
    at: 1,
  });
  assert.equal(lines[0], 'audio: voiceover A1 (id a1) · L_vo −17.5 LUFS · background A2 (id a2) (2 clips), A3 (id a4) (empty) · ducking on (the background dips by up to 6 dB under the voice)');
  assert.match(lines[1], /^sounds near 0:01\.000 \(±15 s\): k0123456789 "door thud" A2 \(id a2\) 0:01\.250–0:01\.750 generated foley$/, 'the clip at 40 s is too far away');
  assert.equal(lines[2], 'sound engines: python, tone (not available: pd)');
  const quiet = chat.formatSoundState(project, defaultMix(), {samples: new Map(), engines: null, voiceLufs: 'pending', at: null});
  assert.deepEqual(quiet.length, 1);
  assert.match(quiet[0], /L_vo being measured .* background \(none yet\) · ducking off$/);
});

// ---------------------------------------------------------------- a whole turn

const idle = async (id: string) => {
  for (let i = 0; i < 600 && chat.agentState(id).busy; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(chat.agentState(id).busy, false, 'the turn ended');
};
type Record_ = {args: string[]; token: string | null; prompt: string; config?: {path: string; mode: number; text: string}};
const readRecords = (): Record_[] => fs.readdirSync(records).sort().map((n) => JSON.parse(fs.readFileSync(path.join(records, n), 'utf8')));
const leftovers = () => fs.readdirSync(box.tmpRoot).filter((n) => n.startsWith(MCP_CONFIG_PREFIX));
const captures: Ref[][] = [];

const useProject = (id: string, edit: (p: Record<string, unknown>) => void = () => undefined) => {
  const file = path.join(box.projectsDir, id, 'project.json');
  const p = JSON.parse(fs.readFileSync(file, 'utf8'));
  edit(p);
  fs.writeFileSync(file, JSON.stringify(p, null, 2));
  // A view without computing one: that would start the render queue.
  chat.chatDeps.getView = (async () => ({project: p, clips: CLIPS, channel: undefined}) as unknown as ProjectView) as typeof chat.chatDeps.getView;
};
chat.chatDeps.captureRefs = (async (_id: string, refs: Ref[]) => {
  captures.push(refs);
  return refs.map(() => null);
}) as typeof chat.chatDeps.captureRefs;
chat.chatDeps.setSceneStatus = (async () => undefined) as unknown as typeof chat.chatDeps.setSceneStatus;

test('a turn gets the sound tools only through its launch, whose file and token are gone when it ends; an empty sound request has a meaning', async () => {
  for (const n of fs.readdirSync(records)) fs.rmSync(path.join(records, n));
  const {id} = box.makeProject();
  useProject(id);
  const ref: Ref = {kind: 'channel-point', channel: 'a1', time: 1.2, sceneId: 's01'};
  await chat.sendMessage(id, '', [ref], {playheadFrame: 36});
  await idle(id);

  const [rec] = readRecords();
  assert.ok(rec, 'the stand-in ran');
  const at = rec.args.indexOf('--mcp-config');
  assert.ok(at >= 0, 'the run got a tool configuration');
  assert.equal(rec.args[at + 2], '--strict-mcp-config', 'and only that one');
  assert.ok(path.basename(rec.config!.path).startsWith(MCP_CONFIG_PREFIX));
  assert.equal(rec.config!.mode, 0o600);
  const config = JSON.parse(rec.config!.text) as {mcpServers: Record<string, {url: string; headers: Record<string, string>}>};
  assert.deepEqual(Object.keys(config.mcpServers), ['ensemble']);
  assert.equal(config.mcpServers.ensemble.headers.Authorization, 'Bearer ${ENSEMBLE_MCP_TOKEN}', 'a placeholder, never the token');
  assert.ok(rec.token && !rec.config!.text.includes(rec.token), 'the token is in the environment only');
  const allowed = rec.args.slice(rec.args.indexOf('--allowedTools') + 1);
  for (const t of SFX_TOOLS) assert.ok(allowed.includes(`mcp__ensemble__${t}`), `${t} allowed by name`);
  assert.ok(!rec.args.includes('mcp__*'), 'the tools of this launch are not denied');

  assert.deepEqual(leftovers(), [], 'the configuration file is gone');
  assert.equal(box.launchMod.launchOf(rec.token!), undefined, 'the token stopped working');
  assert.deepEqual(captures, [], 'no frame was captured');

  // What the agent was told.
  assert.match(rec.prompt, /\naudio: voiceover A1 \(id a1\) · L_vo /);
  assert.match(rec.prompt, /\nsound engines: [^\n]*python/);
  assert.match(rec.prompt, /<studio-ref n="1" kind="channel-point" channel="a1" time="1\.200">/);
  assert.ok(rec.prompt.trimEnd().endsWith(chat.EMPTY_SOUND_REQUEST), 'an empty sound request asks for sounds that fit');

  const {messages} = await chat.getHistory(id);
  const user = messages.find((m) => m.role === 'user');
  assert.deepEqual(user?.parts, [{type: 'text', text: ''}], 'the stored message keeps no text');
  const tool = messages.flatMap((m) => m.parts).find((p) => p.type === 'tool');
  assert.equal(tool && 'summary' in tool ? tool.summary : null, 'Placed a sound · door thud · a2 @ 0:01.50');
});

test('while a treatment waits for review the turn has no sound tools at all', async () => {
  for (const n of fs.readdirSync(records)) fs.rmSync(path.join(records, n));
  const {id} = box.makeProject();
  useProject(id, (p) => {
    p.mode = 'auto';
    p.build = {state: 'review'};
  });
  await chat.sendMessage(id, 'Make the opening calmer', []);
  await idle(id);
  const [rec] = readRecords();
  assert.ok(rec);
  assert.equal(rec.args.includes('--mcp-config'), false);
  assert.equal(rec.token, null);
  assert.ok(rec.args.includes('mcp__*'), 'every MCP tool is denied');
  assert.doesNotMatch(rec.prompt, /\naudio: voiceover/);
  assert.deepEqual(leftovers(), []);
});
