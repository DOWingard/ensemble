// Keywords that ask the server to do something when the turn starts: the built-in /audioFX is read
// from Studio itself (every profile has it, a profile file cannot replace it), in any letter case,
// and before its turn's agent starts it hands that agent a background channel without clips (one
// that exists, else a new one), reserved for the turn, removed again when the turn placed nothing
// there. Nothing here runs an agent: the turn's runner is a stand-in.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {ClaudeResult, ClaudeRunOptions} from '../server/agent/claude';
import type {ProjectView, Ref} from '../shared/types';

// Warnings are asserted on: they must be written, and they are collected instead of printed.
process.env.STUDIO_LOG_LEVEL = 'warn';
const logLines: {level: string; context: string; message: string}[] = [];
const realErr = process.stderr.write.bind(process.stderr);
process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
  const s = String(chunk);
  if (s.startsWith('{"timestamp"')) {
    for (const line of s.split('\n').filter(Boolean)) {
      try {
        logLines.push(JSON.parse(line));
      } catch {
        return (realErr as (...a: unknown[]) => boolean)(chunk, ...rest);
      }
    }
    return true;
  }
  return (realErr as (...a: unknown[]) => boolean)(chunk, ...rest);
}) as typeof process.stderr.write;
test.after(() => {
  process.stderr.write = realErr;
});

const {sfxSandbox} = await import('./helpers/sfx-sandbox');
const box = await sfxSandbox('kwact');
const profileKeywords = path.join(box.root, 'keywords');
fs.mkdirSync(profileKeywords);
fs.writeFileSync(path.join(profileKeywords, 'tidy.md'), '---\nname: tidy\ndescription: Tidy the scene\nscope: chat\n---\nTidy it.\n');

const {CONFIG} = await import('../server/config');
// The configuration was read when the sandbox loaded the first server module.
(CONFIG as {keywordsDir: string}).keywordsDir = profileKeywords;
const kw = await import('../server/keywords');
const actions = await import('../server/agent/keyword-actions');
const chat = await import('../server/agent/chat');
const {readMix} = box.ops;

test.after(() => box.cleanup());

kw.loadKeywords();

// ---------------------------------------------------------------- the registry

test('the built-in /audioFX is listed beside the profile\'s keywords, with its spelling, in chat and comments', () => {
  const list = kw.listKeywords();
  const fx = list.find((k) => k.name === 'audiofx');
  assert.ok(fx, 'listed');
  assert.equal(fx.label, 'audioFX');
  assert.deepEqual(fx.scope, ['chat', 'comment']);
  assert.equal(fx.description, 'Generate a new sound effect on its own background channel, fitted to the scene');
  assert.ok(list.some((k) => k.name === 'tidy'), 'the profile keyword too');
  assert.equal(fs.existsSync(path.join(profileKeywords, 'audiofx.md')), false, 'nothing is copied into the profile');
});

test('/audioFX resolves in any letter case and carries its action; where actions are not available it is unknown', () => {
  for (const typed of ['/audioFX a door thud', '/AUDIOFX a door thud', 'a door thud /audiofx']) {
    const r = kw.resolveKeywords(typed, 'chat');
    assert.deepEqual(r.used, ['audiofx'], typed);
    assert.deepEqual(r.actions, [{keyword: 'audiofx', action: 'empty-background-channel'}], typed);
    assert.match(r.blocks, /^<keyword name="audiofx">\n[\s\S]*empty background channel[\s\S]*<\/keyword>$/);
  }
  const twice = kw.resolveKeywords('/audioFX and /audiofx again', 'comment');
  assert.deepEqual(twice.actions, [{keyword: 'audiofx', action: 'empty-background-channel'}], 'one action per keyword');
  const verse = kw.resolveKeywords('/audioFX', 'chat', {}, undefined, {actions: false});
  assert.deepEqual(verse.used, []);
  assert.deepEqual(verse.unknown, ['audiofx']);
  assert.deepEqual(kw.resolveKeywords('/audioFX', 'director').unknown, ['audiofx'], 'not a director keyword');
  assert.deepEqual(kw.resolveKeywords('/tidy', 'chat').actions, [], 'a keyword without an action has none');
});

test('a profile file named like a built-in keyword is ignored with a warning, and an unknown action is dropped', () => {
  fs.writeFileSync(path.join(profileKeywords, 'audiofx.md'), '---\nname: audiofx\ndescription: Something else\nscope: chat\n---\nDo something else.\n');
  fs.writeFileSync(path.join(profileKeywords, 'odd.md'), '---\nname: odd\ndescription: Odd\nscope: chat\naction: no-such-action\n---\nOdd.\n');
  logLines.length = 0;
  try {
    kw.loadKeywords();
    const fx = kw.listKeywords().find((k) => k.name === 'audiofx');
    assert.equal(fx?.description, 'Generate a new sound effect on its own background channel, fitted to the scene');
    assert.ok(logLines.some((l) => l.level === 'warn' && /name of a built-in one/.test(l.message)), 'the shadowing file is reported');
    assert.deepEqual(kw.resolveKeywords('/odd', 'chat').actions, [], 'the unknown action is not carried');
    assert.deepEqual(kw.resolveKeywords('/odd', 'chat').used, ['odd'], 'the keyword itself still works');
    assert.ok(logLines.some((l) => l.level === 'warn' && /action the server does not have/.test(l.message)));
  } finally {
    fs.rmSync(path.join(profileKeywords, 'audiofx.md'));
    fs.rmSync(path.join(profileKeywords, 'odd.md'));
    kw.loadKeywords();
  }
});

test('a label must spell the name, and an action must be an action name', () => {
  const f = (extra: string) => `---\nname: audiofx\ndescription: d\nscope: chat\n${extra}---\nBody.\n`;
  assert.equal(kw.parseKeywordFile('/k/audiofx.md', f('label: audioFX\n')).ok, true);
  const wrong = kw.parseKeywordFile('/k/audiofx.md', f('label: soundFX\n'));
  assert.equal(wrong.ok, false);
  assert.match(!wrong.ok ? wrong.error : '', /must spell the name/);
  assert.equal(kw.parseKeywordFile('/k/audiofx.md', f('action: Make Channel\n')).ok, false);
  const same = kw.parseKeywordFile('/k/audiofx.md', f('label: audiofx\n'));
  assert.ok(same.ok && same.def.label === undefined, 'a label equal to the name is not kept');
});

// ---------------------------------------------------------------- the action

const ctx = (projectId: string) => ({projectId, launch: null, trace: 'kw-test'});
const fx = [{keyword: 'audiofx', action: 'empty-background-channel'}];
const bgIds = async (id: string) => (await readMix(id)).channels.slice(1).map((c) => c.id);

test('without a background channel one is made, reserved for the turn, and removed again when the turn placed nothing', async () => {
  const {id} = box.makeProject();
  assert.deepEqual(await bgIds(id), []);
  const r = await actions.runKeywordActions(fx, ctx(id));
  assert.deepEqual(await bgIds(id), ['a2']);
  assert.equal(r.blocks.length, 1);
  assert.match(r.blocks[0], /^<keyword-action keyword="audiofx" channel="a2" created="true">/);
  assert.match(r.blocks[0], /the user sees it as A2 Background/);
  assert.match(r.blocks[0], /pass "a2" as "channel" to sfx_place/);
  assert.deepEqual([...actions.reservedChannels(id)], ['a2']);
  await r.cleanup([{op: 'render', draft: 'd1', engine: 'python', ms: 3, ok: true}]);
  assert.deepEqual(await bgIds(id), [], 'the empty channel it made is gone');
  assert.deepEqual([...actions.reservedChannels(id)], [], 'the reservation ends with the turn');
  await r.cleanup([]);
  assert.deepEqual(await bgIds(id), [], 'a second cleanup does nothing');
});

test('an empty background channel is reused and left alone afterwards; channels with clips are not used', async () => {
  const {id} = box.makeProject();
  await box.ops.addChannel(id, {by: 'user', trace: 't'});
  const r = await actions.runKeywordActions(fx, ctx(id));
  assert.match(r.blocks[0], /channel="a2" created="false"/);
  await r.cleanup([]);
  assert.deepEqual(await bgIds(id), ['a2'], 'a channel the user had stays');

  // Fill a2: the action now makes a3.
  const h = box.open(id);
  const rendered = await box.call(h, 'sfx_render', box.renderArgs());
  assert.ok(rendered.ok);
  const placed = await box.call(h, 'sfx_place', {draft: rendered.result.draft, channel: 'a2', at: 1});
  assert.ok(placed.ok, JSON.stringify(placed));
  h.close();
  const r2 = await actions.runKeywordActions(fx, ctx(id));
  assert.match(r2.blocks[0], /channel="a3" created="true"/);
  // The turn placed its sound there: the channel stays.
  await r2.cleanup([{op: 'place', clip: 'k0000000001', sample: 's000000000001', channel: 'a3', start: 2, createdChannel: false}]);
  assert.deepEqual(await bgIds(id), ['a2', 'a3']);
});

test('when no channel can be prepared the agent is told to make a new one; a failing action is reported, never thrown', async () => {
  const {id} = box.makeProject();
  const real = actions.keywordActionDeps.ensureEmptyChannel;
  actions.keywordActionDeps.ensureEmptyChannel = async () => {
    throw new Error('the mix is locked');
  };
  try {
    const r = await actions.runKeywordActions(fx, ctx(id));
    assert.match(r.blocks[0], /error="no channel could be prepared"/);
    assert.match(r.blocks[0], /pass "new" as "channel" to sfx_place/);
    assert.deepEqual([...actions.reservedChannels(id)], []);
    await r.cleanup([]);
  } finally {
    actions.keywordActionDeps.ensureEmptyChannel = real;
  }
  actions.registerKeywordAction('always-fails', async () => {
    throw new Error('broken on purpose');
  });
  const r = await actions.runKeywordActions([{keyword: 'odd', action: 'always-fails'}, {keyword: 'odd', action: 'not-registered'}], ctx(id));
  assert.equal(r.blocks.length, 1);
  assert.match(r.blocks[0], /error="the action failed"/);
});

// ---------------------------------------------------------------- in a chat turn

const idle = async (id: string) => {
  for (let i = 0; i < 400 && chat.agentState(id).busy; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(chat.agentState(id).busy, false, 'the turn ended');
};

test('the action runs when its turn starts, not when the message is queued, and the agent gets its channel', async () => {
  const {id} = box.makeProject();
  const project = JSON.parse(fs.readFileSync(path.join(box.projectsDir, id, 'project.json'), 'utf8'));
  // A view without asking for one: computing a view would start the render queue.
  chat.chatDeps.getView = (async () => ({project, clips: [], channel: undefined}) as unknown as ProjectView) as typeof chat.chatDeps.getView;
  chat.chatDeps.captureRefs = (async (_id: string, refs: Ref[]) => refs.map(() => null)) as typeof chat.chatDeps.captureRefs;
  chat.chatDeps.setSceneStatus = (async () => undefined) as unknown as typeof chat.chatDeps.setSceneStatus;

  let release!: () => void;
  const first = new Promise<void>((r) => (release = r));
  const seen: {prompt: string; channels: string[]; token?: string}[] = [];
  chat.chatDeps.runClaude = (async (opts: ClaudeRunOptions): Promise<ClaudeResult> => {
    const sessionId = opts.sessionId ?? opts.resume ?? 'session';
    opts.onEvent?.({type: 'init', sessionId});
    seen.push({prompt: opts.prompt, channels: await bgIds(id), token: opts.env?.ENSEMBLE_MCP_TOKEN});
    if (seen.length === 1) await first;
    if (seen.length === 2) {
      // The agent puts its sound on the prepared channel, through the tools of its own launch.
      const launch = box.launchMod.launchOf(opts.env!.ENSEMBLE_MCP_TOKEN!)!;
      const rendered = await box.call({launch} as never, 'sfx_render', box.renderArgs());
      assert.ok(rendered.ok);
      const placed = await box.call({launch} as never, 'sfx_place', {draft: rendered.result.draft, channel: 'a2', at: 1});
      assert.ok(placed.ok, JSON.stringify(placed));
    }
    opts.onEvent?.({type: 'text', text: 'Done.'});
    return {type: 'result', ok: true, sessionId, text: 'Done.', durationMs: 1, costUsd: 0};
  }) as typeof chat.chatDeps.runClaude;

  await chat.sendMessage(id, 'Tighten the first scene', []);
  for (let i = 0; i < 200 && seen.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
  await chat.sendMessage(id, '/audioFX a door thud when the shop closes', []);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(await bgIds(id), [], 'queued: nothing prepared yet');
  release();
  await idle(id);

  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1].channels, ['a2'], 'the channel exists when the agent starts');
  assert.match(seen[1].prompt, /<keyword name="audiofx">/);
  assert.match(seen[1].prompt, /<keyword-action keyword="audiofx" channel="a2" created="true">/);
  assert.ok(seen[1].prompt.indexOf('<keyword name="audiofx">') < seen[1].prompt.indexOf('<keyword-action'), 'the action block follows the instruction');
  assert.equal((await readMix(id)).channels.find((c) => c.id === 'a2')?.clips.length, 1, 'its sound is there and the channel stays');
  assert.deepEqual([...actions.reservedChannels(id)], []);
  assert.equal(box.launchMod.launchOf(seen[1].token!), undefined, 'the turn\'s tools stopped working when it ended');

  // A turn that places nothing leaves no channel behind.
  await chat.sendMessage(id, '/audiofx something for the rain', []);
  await idle(id);
  assert.deepEqual(seen[2].channels, ['a2', 'a3']);
  assert.deepEqual(await bgIds(id), ['a2'], 'the unused channel was removed again');
});
