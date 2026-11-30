import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AgentRunError } from '../server/agent.js';
import { Chat } from '../server/chat.js';
import { ScriptStore } from '../server/scripts.js';

/** A chat over a fresh store whose agent runs are `script(o, call)`. */
function setup(script, { text = 'one\ntwo\nthree', instructions = 'Be brief.' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-chat-'));
  const skillsDir = path.join(dir, 'skills');
  for (const name of ['ear', 'tone']) {
    fs.mkdirSync(path.join(skillsDir, name), { recursive: true });
    fs.writeFileSync(path.join(skillsDir, name, 'SKILL.md'), `---\nname: ${name}\n---\nThe ${name} skill text.`);
  }
  fs.writeFileSync(path.join(dir, 'S.md'), text);
  const store = new ScriptStore({ scriptsDir: dir });
  store.open('S');
  const calls = [];
  const docs = [];
  const chat = new Chat({
    store,
    agentDir: path.join(dir, 'agent'),
    skillsDir,
    broadcast: () => {},
    docChanged: (origin, extra) => docs.push({ origin, ...extra }),
    role: () => ({ model: 'haiku', effort: 'low' }),
    instructions: () => ({ text: instructions, profile: { id: 'p', name: 'P' } }),
    run: async (o) => {
      calls.push(o);
      return script(o, calls.length);
    },
  });
  const send = async (message, where, images) => {
    await chat.send({ key: store.current.key, rev: store.docRev, message, where, images });
    await chat.turnDone;
    return chat.data.messages.at(-1);
  };
  return { dir, store, chat, calls, docs, send };
}

const edits = (replace) => (o) => {
  const file = path.join(o.cwd, 'script.md');
  fs.writeFileSync(file, replace(fs.readFileSync(file, 'utf8')));
  o.onEvent({ type: 'text-delta', text: 'Changed it.', block: 'b0' });
  return { ok: true, text: 'Changed it.', sessionId: 'sess-1' };
};

test('a successful turn applies its edit as one undoable step and resumes the conversation next time', async () => {
  const t = setup(edits((s) => s.replace('two', 'TWO')));
  const msg = await t.send('capitalise this', { start: 4, end: 7 });
  assert.equal(t.store.text(), 'one\nTWO\nthree');
  assert.equal(msg.status, 'done');
  assert.equal(msg.text, 'Changed it.');
  assert.deepEqual({ state: msg.edit.state, fromLine: msg.edit.fromLine, toLine: msg.edit.toLine }, { state: 'applied', fromLine: 2, toLine: 2 });
  assert.deepEqual(t.docs, [{ origin: 'agent', editId: msg.edit.id }]);
  assert.match(t.calls[0].prompt, /<selection>\ntwo\n<\/selection>/);
  assert.match(t.calls[0].systemPrompt, /Be brief\./);
  assert.ok(t.calls[0].sessionId && !t.calls[0].resume);
  assert.equal(t.chat.data.messages.at(-2).where.label, 'Selection on line 2');

  t.chat.step(msg.edit.id, 'undo');
  assert.equal(t.store.text(), 'one\ntwo\nthree');
  assert.equal(msg.edit.state, 'undone');
  t.chat.step(msg.edit.id, 'redo');
  assert.equal(t.store.text(), 'one\nTWO\nthree');
  t.store.write('S', 'one\nTWO\nthree!', t.store.docRev);
  assert.throws(() => t.chat.step(msg.edit.id, 'undo'), (err) => err.detail.code === 'changed');

  // Nothing left to replace: the agent's file is unchanged, so the turn is an answer, not an edit.
  const again = await t.send('and again');
  assert.equal(again.edit, undefined);
  assert.equal(t.calls[1].resume, 'sess-1');
  const saved = JSON.parse(fs.readFileSync(t.store.current.chat, 'utf8'));
  assert.equal(saved.sessionId, 'sess-1');
  assert.equal(saved.edits.length, 1);
});

test('an answer without an edit, a failure and a stop leave the script alone', async () => {
  const t = setup((o, n) => {
    if (n === 1) return { ok: true, text: 'It reads well.', sessionId: 's' };
    if (n === 2) {
      fs.writeFileSync(path.join(o.cwd, 'script.md'), 'half-done edit');
      return { ok: false, error: 'the agent hit a limit.' };
    }
    throw new AgentRunError('stopped', 'aborted');
  });
  const answer = await t.send('how is it?');
  assert.equal(answer.text, 'It reads well.');
  assert.equal(answer.edit, undefined);
  const failed = await t.send('fix everything');
  assert.equal(failed.status, 'error');
  assert.match(failed.error, /limit\. The script was not changed\./);
  const stopped = await t.send('again');
  assert.equal(stopped.status, 'stopped');
  assert.equal(t.store.text(), 'one\ntwo\nthree');
  assert.deepEqual(t.docs, []);
});

test('sends are refused while busy, for a stale script or an outdated text', async () => {
  let release;
  const t = setup(() => new Promise((r) => (release = () => r({ ok: true, text: 'ok', sessionId: 's' }))));
  const rev = t.store.docRev;
  await assert.rejects(t.chat.send({ key: 'S', rev: rev - 1, message: 'x' }), (e) => e.detail.code === 'conflict');
  await assert.rejects(t.chat.send({ key: 'Other', rev, message: 'x' }), (e) => e.detail.code === 'stale');
  await assert.rejects(t.chat.send({ key: 'S', rev, message: '  ' }), (e) => e.status === 400);
  await t.chat.send({ key: 'S', rev, message: 'first' });
  await assert.rejects(t.chat.send({ key: 'S', rev, message: 'second' }), (e) => e.detail.code === 'busy');
  assert.throws(() => t.chat.clear(), (e) => e.detail.code === 'busy');
  while (!release) await new Promise((r) => setImmediate(r));
  release();
  await t.chat.turnDone;
  assert.equal(t.chat.busy, null);
});

test('a lost conversation starts over once; a copied chat forks; a crash mid-turn reads as interrupted', async () => {
  const t = setup((o, n) => (n === 1 ? { ok: false, error: 'No conversation found with session ID: old' } : { ok: true, text: 'fresh', sessionId: 'new' }));
  fs.writeFileSync(t.store.current.chat, JSON.stringify({ sessionId: 'old', fork: false, messages: [{ id: 'a', role: 'agent', text: '', status: 'running' }], edits: [] }));
  t.chat.data = t.chat.load();
  assert.equal(t.chat.data.messages[0].status, 'stopped');
  assert.match(t.chat.data.messages[0].error, /Interrupted/);
  const msg = await t.send('hello');
  assert.equal(msg.text, 'fresh');
  assert.equal(t.calls[0].resume, 'old');
  assert.ok(t.calls[1].sessionId && !t.calls[1].resume);
  assert.equal(t.chat.data.sessionId, 'new');

  t.store.saveAs('S copy');
  assert.equal(t.chat.data.fork, true, 'the copy loads its own chat on the switch');
  await t.send('in the copy');
  assert.deepEqual([t.calls[2].resume, t.calls[2].fork], ['new', true]);
  assert.equal(t.chat.data.fork, false, 'after one forked turn the copy has a conversation of its own');
});

test('skills named in the instructions apply to every turn, those in a message to that turn', async () => {
  const t = setup(() => ({ ok: true, text: 'ok', sessionId: 's' }), { instructions: 'Always use /ear.' });
  const first = await t.send('tighten it, /tone please, and /missing');
  assert.deepEqual(first.skills, ['ear', 'tone']);
  const sys = t.calls[0].systemPrompt;
  assert.match(sys, /# Skill \/ear \(named in the standing instructions[\s\S]*The ear skill text\./);
  assert.match(sys, /# Skill \/tone \(named in this message[\s\S]*The tone skill text\./);
  assert.deepEqual(t.calls[0].readDirs, [fs.realpathSync(path.join(t.dir, 'skills', 'ear')), fs.realpathSync(path.join(t.dir, 'skills', 'tone'))]);
  await t.send('again');
  assert.doesNotMatch(t.calls[1].systemPrompt, /tone skill/, 'a message skill does not carry over');
  assert.match(t.calls[1].systemPrompt, /The ear skill text/);
  const r = await t.chat.send({ key: t.store.current.key, rev: t.store.docRev, message: 'use /nothing' });
  assert.deepEqual(r.unknownSkills, ['nothing']);
  await t.chat.turnDone;
});

const PLAY = 'TITLE: T\n\nCAST:\n@Ada: a founder\n\nSCENE 1\nSETTING: A room.\nAT RISE: +@Ada stands.\n\n@Ada{Hello.}\n@Bob{Hi.}\n(END OF PLAY)\n';

test('stage play mode: the turn carries the format, style and Channelverse, and the checks of the play', async () => {
  const contexts = [];
  const t = setup(() => ({ ok: true, text: 'ok', sessionId: 's' }), { text: PLAY });
  t.chat.stageplayContext = async (profileId) => {
    contexts.push(profileId);
    return { format: 'THE FORMAT DOC', style: { spec: 'Cut paper.', specSource: 'DESIGN-SPEC.md', rules: null, truncated: false }, verse: { available: true, characters: [{ id: 'ada', name: 'Ada', description: 'Founder' }] } };
  };
  await t.send('plain mode first');
  assert.doesNotMatch(t.calls[0].systemPrompt, /THE FORMAT DOC/);
  assert.doesNotMatch(t.calls[0].prompt, /checks|<measures>/);
  assert.deepEqual(contexts, [], 'nothing extra is read for a Markdown script');

  t.store.setStageplay('S', true);
  await t.send('add a scene');
  const sys = t.calls[1].systemPrompt;
  assert.match(sys, /writes a stage play/);
  assert.match(sys, /<format>\nTHE FORMAT DOC\n<\/format>/);
  assert.match(sys, /Cut paper\./);
  assert.match(sys, /@Ada — ada — Founder/);
  assert.match(sys, /Be brief\./);
  assert.deepEqual(contexts, ['p'], 'the active profile of the turn');
  assert.match(t.calls[1].prompt, /^add a scene\n\nThe script's checks report 1 error/);
  assert.match(t.calls[1].prompt, /11:1 error: @Bob is not in CAST/);
  assert.match(t.calls[1].prompt, /<\/checks>\nFix these when your change touches them\.\n\nThe play as it stands, measured[^\n]*\n<measures>\nRuns 0:0\d\. 1 scene, 2 speaking voices, 2 speeches, 2 spoken words/);

  // A context that cannot be read does not stop the turn.
  t.chat.stageplayContext = async () => {
    throw new Error('disk gone');
  };
  const msg = await t.send('again');
  assert.equal(msg.status, 'done');
  assert.match(t.calls[2].systemPrompt, /format document could not be read/);
});

test('a turn is refused while voices are being made', async () => {
  let why = 'Voices are being made; wait for them or stop them first.';
  const t = setup(() => ({ ok: true, text: 'ok', sessionId: 's' }));
  t.chat.o.blocked = () => why;
  await assert.rejects(t.chat.send({ key: 'S', rev: t.store.docRev, message: 'x' }), (e) => e.detail.code === 'busy' && e.message === why);
  assert.equal(t.chat.busy, null);
  why = null;
  await t.send('now');
  assert.equal(t.calls.length, 1);
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const answers = (o) => {
  o.onEvent({ type: 'text-delta', text: 'Seen.', block: 'b0' });
  return { ok: true, text: 'Seen.', sessionId: 'sess-1' };
};

test('a message with an image gives the agent the image to read, and the chat keeps it', async () => {
  const t = setup(answers);
  const name = t.chat.images.save(PNG);
  await t.send('make the opening match this page', { start: 0, end: 3 }, [name]);
  const file = path.join(t.chat.images.dir, name);
  assert.deepEqual(t.chat.data.messages.at(-2).images, [name]);
  assert.match(t.calls[0].prompt, /^Where: /, 'the place in the script still comes first');
  assert.ok(t.calls[0].prompt.includes(`Images: the user attached an image to this message. Read it with the Read tool before anything else:\n<images>\n${file}\n</images>\n\nMessage:\nmake the opening match this page`));
  assert.ok(t.calls[0].readDirs.includes(t.chat.images.dir), 'the agent may read where the images are');
  assert.match(t.calls[0].systemPrompt, /A message may list images the user attached/);
  assert.deepEqual(JSON.parse(fs.readFileSync(t.store.current.chat, 'utf8')).messages[0].images, [name], 'and the chat file names it');

  // A later turn without an image can still look at the earlier one.
  await t.send('and the second paragraph?');
  assert.ok(!t.calls[1].prompt.includes('<images>'));
  assert.ok(t.calls[1].readDirs.includes(t.chat.images.dir));
});

test('an image is a message on its own; a message cannot name a file that is not a stored image', async () => {
  const t = setup(answers);
  assert.deepEqual(t.calls, []);
  const sendRaw = (message, images) => t.chat.send({ key: t.store.current.key, rev: t.store.docRev, message, images });
  await assert.rejects(sendRaw('   ', []), (err) => err.status === 400 && /Write a message first/.test(err.message));
  await assert.rejects(sendRaw('look', ['../chats/S.json']), (err) => err.status === 400);
  await assert.rejects(sendRaw('look', ['00000000-0000-4000-8000-000000000000.png']), (err) => err.status === 400);
  assert.equal(t.chat.busy, null, 'a refused message starts no turn');
  assert.ok(!t.calls.length);

  const name = t.chat.images.save(PNG);
  const msg = await t.send('', undefined, [name]);
  assert.equal(msg.status, 'done');
  assert.match(t.calls[0].prompt, /Message:\n\(No text: the attached image is the message\./);
});

test('before any image is attached the agent is given no image folder', async () => {
  const t = setup(answers);
  await t.send('hello');
  assert.deepEqual(t.calls[0].readDirs, []);
  assert.equal(t.calls[0].prompt, 'hello');
});

test('clearing a chat removes its images unless another chat still names them', async () => {
  const t = setup(answers);
  const [mine, shared] = [t.chat.images.save(PNG), t.chat.images.save(PNG)];
  await t.send('first', undefined, [mine, shared]);
  // Another script's chat (a copy made by Save As) names one of them too.
  fs.writeFileSync(path.join(path.dirname(t.store.current.chat), 'Copy.json'), JSON.stringify({ version: 1, messages: [{ id: 'x', role: 'user', text: 'first', images: [shared] }], edits: [] }));
  const old = new Date(Date.now() - 2 * 60 * 60_000);
  for (const name of [mine, shared]) fs.utimesSync(t.chat.images.file(name), old, old);
  t.chat.clear();
  assert.equal(t.chat.images.file(mine), null);
  assert.ok(t.chat.images.file(shared), 'the copy still shows it');
});

// ---------------------------------------------------------------- the second step of a stage play turn

const HEAD = 'CAST:\n@Ada: a founder\n@Theo: an engineer\n\nSCENE 1\nSETTING: A room.\nAT RISE: +@Ada and +@Theo.\n\n';
const TEN = Array.from({ length: 10 }, (_, i) => `@${i % 2 ? 'Theo' : 'Ada'}{Line number ${i + 1} of the play.}`).join('\n');
const DRAFT = `${HEAD}${TEN}\n(END OF PLAY)\n`;
const TUNED = DRAFT.replace('Line number 3 of the play.', '[a little tired] Line three, said the way people say it.');

/** An agent that writes DRAFT, then does `second` in its fine-tuning pass. */
const twoSteps = (second) => (o, call) => {
  const file = path.join(o.cwd, 'script.md');
  if (call === 1) {
    fs.writeFileSync(file, DRAFT);
    o.onEvent({ type: 'text-delta', text: 'Wrote the play.', block: 'b0' });
    return { ok: true, text: 'Wrote the play.', sessionId: 'sess-1' };
  }
  return second(o, file);
};

test('a stage play turn that writes a play fine-tunes it in a second step, as one edit', async () => {
  const t = setup(twoSteps((o, file) => {
    fs.writeFileSync(file, TUNED);
    o.onEvent({ type: 'tool', name: 'Edit', input: { file_path: file } });
    o.onEvent({ type: 'text-delta', text: 'Loosened one line.', block: 'b0' });
    return { ok: true, text: 'Loosened one line.', sessionId: 'sess-1' };
  }), { text: `${HEAD}(END OF PLAY)\n` });
  t.chat.stageplayContext = async () => ({ format: 'F', craft: 'C', style: null, verse: { available: false, reason: 'test' } });
  t.store.setStageplay('S', true);
  const msg = await t.send('write the play');
  assert.equal(t.calls.length, 2, 'the agent ran twice');
  const [first, second] = t.calls;
  // The same agent, in the same conversation, with the same instructions.
  assert.equal(second.resume, 'sess-1');
  assert.equal(second.fork, false);
  assert.equal(second.model, first.model);
  assert.equal(second.effort, first.effort);
  assert.equal(second.systemPrompt, first.systemPrompt);
  assert.match(second.label, /^tune:/);
  // It is told what it wrote and given the measures of that, which the first step could not have.
  assert.match(second.prompt, /^Second pass: fine-tune what you have just written \(10 spoken lines are new or changed in script\.md\)\./);
  assert.match(second.prompt, /<measures>\nRuns 0:\d\d\. 1 scene, 2 speaking voices, 10 speeches/);
  assert.doesNotMatch(first.prompt, /<measures>/);
  // One turn, one edit: the script is the fine-tuned one, and undo goes back to before the turn.
  assert.equal(msg.status, 'done');
  assert.equal(msg.tune, 'done');
  assert.equal(t.store.text(), TUNED);
  assert.equal(t.docs.length, 1);
  assert.equal(msg.text, 'Wrote the play.\n\n**Second pass: fine-tuning**\n\nLoosened one line.');
  t.chat.step(msg.edit.id, 'undo');
  assert.equal(t.store.text(), `${HEAD}(END OF PLAY)\n`);
});

test('a small change to a play, or any change to a Markdown script, has no second step', async () => {
  const small = setup(edits((s) => s.replace('Line number 2 of the play.', 'A different second line.')), { text: DRAFT });
  small.chat.stageplayContext = async () => ({ format: 'F', craft: 'C', style: null, verse: { available: false, reason: 'test' } });
  small.store.setStageplay('S', true);
  const msg = await small.send('change line two');
  assert.equal(small.calls.length, 1);
  assert.equal(msg.tune, undefined);
  assert.equal(msg.text, 'Changed it.');

  const markdown = setup(edits(() => DRAFT));
  await markdown.send('write it all');
  assert.equal(markdown.calls.length, 1);
});

test('a second step that fails, is stopped or breaks the play leaves the script as the first step wrote it', async () => {
  const run = async (second) => {
    const t = setup(twoSteps(second), { text: `${HEAD}(END OF PLAY)\n` });
    t.chat.stageplayContext = async () => ({ format: 'F', craft: 'C', style: null, verse: { available: false, reason: 'test' } });
    t.store.setStageplay('S', true);
    const msg = await t.send('write the play');
    return { t, msg };
  };
  // It half-edits the script and then fails: the half edit is dropped.
  const failed = await run((o, file) => {
    fs.writeFileSync(file, 'half an edit');
    o.onEvent({ type: 'text-delta', text: 'Starting on scene', block: 'b0' });
    return { ok: false, error: 'Claude Code exited with code 1.' };
  });
  assert.equal(failed.msg.status, 'done');
  assert.equal(failed.msg.tune, 'failed');
  assert.equal(failed.t.store.text(), DRAFT);
  assert.equal(failed.msg.text, 'Wrote the play.\n\n**Second pass: fine-tuning**\n\nThis pass failed (Claude Code exited with code 1.). The script is as the first pass left it.');
  assert.equal(failed.msg.edit.state, 'applied');

  const stopped = await run(() => {
    throw new AgentRunError('Stopped', 'aborted');
  });
  assert.equal(stopped.msg.status, 'done');
  assert.equal(stopped.msg.tune, 'stopped');
  assert.equal(stopped.t.store.text(), DRAFT);
  assert.match(stopped.msg.text, /Stopped\. The script is as the first pass left it\.$/);

  const thrown = await run(() => {
    throw new AgentRunError('The script agent took too long', 'timeout');
  });
  assert.equal(thrown.msg.tune, 'failed');
  assert.equal(thrown.t.store.text(), DRAFT);

  // It leaves a speech unclosed: a play with more errors than before is not kept.
  const broken = await run((o, file) => {
    fs.writeFileSync(file, DRAFT.replace('{Line number 4 of the play.}', '{Line number 4 of the play.'));
    return { ok: true, text: 'Done.', sessionId: 'sess-1' };
  });
  assert.equal(broken.msg.tune, 'reverted');
  assert.equal(broken.t.store.text(), DRAFT);
  assert.match(broken.msg.text, /left the play with \d+ more errors? than it had, so its changes were not kept/);

  // It finds nothing to change: the first step's play stands.
  const same = await run(() => ({ ok: true, text: 'Nothing needed changing.', sessionId: 'sess-1' }));
  assert.equal(same.msg.tune, 'unchanged');
  assert.equal(same.t.store.text(), DRAFT);
  assert.match(same.msg.text, /Nothing needed changing\.$/);
});
