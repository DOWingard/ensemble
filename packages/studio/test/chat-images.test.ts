// Images attached to a chat message: which files are accepted, where they are kept, that a
// message can only name images stored for its own chat, and what the agent is told about them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {ClaudeResult, ClaudeRunOptions} from '../server/agent/claude';
import {CHAT_IMAGE_PATH_RE, MAX_CHAT_IMAGES, MAX_CHAT_IMAGE_BYTES, sniffChatImage} from '../shared/chatImages';
import {statusOf, verseSandbox} from './fixtures/verse';

// The configuration is read when the server modules load, so the sandbox is set up first.
const box = verseSandbox('chat-images-test');
const {checkChatImages, formatChatImages, saveChatImage} = await import('../server/agent/attachments');
const chat = await import('../server/agent/chat');
const {chatSystemPrompt, verseSystemPrompt} = await import('../server/agent/system-prompt');
const {ensureVerse} = await import('../server/verse/project');

test.after(() => box.cleanup());

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]);
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1');
const WEBP = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1');

const idle = async () => {
  for (let i = 0; i < 400 && chat.agentState('verse').busy; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(chat.agentState('verse').busy, false, 'the turn ended');
};

/** An agent that answers at once; what it was started with is collected. */
const standIn = () => {
  const calls: ClaudeRunOptions[] = [];
  chat.chatDeps.runClaude = (async (opts: ClaudeRunOptions): Promise<ClaudeResult> => {
    calls.push(opts);
    const sessionId = opts.sessionId ?? opts.resume ?? 'session';
    opts.onEvent?.({type: 'init', sessionId});
    opts.onEvent?.({type: 'text', text: 'Seen.'});
    return {type: 'result', ok: true, sessionId, text: 'Seen.', durationMs: 1, costUsd: 0.01};
  }) as typeof chat.chatDeps.runClaude;
  return calls;
};

test('an image is told by its first bytes, whatever it is called', () => {
  assert.deepEqual(sniffChatImage(PNG), {ext: 'png', mime: 'image/png'});
  assert.deepEqual(sniffChatImage(JPEG), {ext: 'jpg', mime: 'image/jpeg'});
  assert.deepEqual(sniffChatImage(GIF), {ext: 'gif', mime: 'image/gif'});
  assert.deepEqual(sniffChatImage(WEBP), {ext: 'webp', mime: 'image/webp'});
  assert.equal(sniffChatImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
  assert.equal(sniffChatImage(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1')), null, 'a RIFF file that is not WebP');
  assert.equal(sniffChatImage(Buffer.alloc(0)), null);
});

test('an attached image is stored in the project under a name of its own', async () => {
  const a = await saveChatImage(box.verse, PNG);
  const b = await saveChatImage(box.verse, PNG);
  assert.match(a.path, CHAT_IMAGE_PATH_RE);
  assert.match(a.path, /\.png$/);
  assert.notEqual(a.path, b.path, 'the same picture pasted twice is two files');
  assert.deepEqual(fs.readFileSync(path.join(box.verse, a.path)), PNG);
  assert.match((await saveChatImage(box.verse, JPEG)).path, /\.jpg$/);
  assert.deepEqual(fs.readdirSync(path.join(box.verse, '.studio/attachments')).filter((n) => n.includes('.tmp-')), [], 'nothing half written is left');
});

test('what is not an image, or is too large, is refused', async () => {
  assert.equal(await statusOf(() => saveChatImage(box.verse, Buffer.from('#!/bin/sh\necho hi\n'))), 400);
  assert.equal(await statusOf(() => saveChatImage(box.verse, Buffer.alloc(0))), 400);
  const big = Buffer.concat([PNG, Buffer.alloc(MAX_CHAT_IMAGE_BYTES)]);
  assert.equal(await statusOf(() => saveChatImage(box.verse, big)), 400);
});

test('a message can name only images that were stored for it', async () => {
  const {path: rel} = await saveChatImage(box.verse, PNG);
  assert.deepEqual(checkChatImages(box.verse, undefined), []);
  assert.deepEqual(checkChatImages(box.verse, [rel, rel]), [rel], 'one image named twice is one image');
  for (const bad of [['project.json'], ['.studio/attachments/../../project.json'], [`${rel}/..`], ['.studio/attachments/00000000-0000-4000-8000-000000000000.png'], [7], 'not a list', Array.from({length: MAX_CHAT_IMAGES + 1}, () => rel)]) {
    assert.equal(await statusOf(() => checkChatImages(box.verse, bad)), 400, JSON.stringify(bad).slice(0, 80));
  }
});

test('the agent is told where the images are and to look at them first', () => {
  const one = formatChatImages(['.studio/attachments/a.png']);
  assert.match(one, /^<attached-images>\nThe user attached an image to this message\. Read it with the Read tool/);
  assert.match(one, /\n1\. \.studio\/attachments\/a\.png\n<\/attached-images>$/);
  const two = formatChatImages(['.studio/attachments/a.png', '.studio/attachments/b.jpg']);
  assert.match(two, /attached 2 images/);
  assert.match(two, /\n2\. \.studio\/attachments\/b\.jpg\n/);
  for (const prompt of [chatSystemPrompt(), verseSystemPrompt()]) assert.match(prompt, /<attached-images> block/, 'and each chat agent knows what the block is');
});

test('a message with an image reaches the agent with the image, and keeps it', async () => {
  await ensureVerse();
  const calls = standIn();
  const {path: rel} = await saveChatImage(box.verse, PNG);
  const sent = await chat.sendMessage('verse', 'Make the kettle look like this', [], {}, 'chat', [rel]);
  assert.deepEqual(sent.message.images, [rel]);
  await idle();
  assert.equal(calls.length, 1);
  assert.ok(calls[0].prompt.includes(`<attached-images>\nThe user attached an image to this message.`));
  assert.ok(calls[0].prompt.includes(`\n1. ${rel}\n</attached-images>`));
  assert.ok(calls[0].prompt.indexOf('</attached-images>') < calls[0].prompt.indexOf('Make the kettle look like this'), 'the images come before the words about them');
  assert.ok(calls[0].allowedTools?.includes(`Read(/${box.verse}/**)`), 'and the agent may read where they are');
  const kept = (await chat.getHistory('verse')).messages.find((m) => m.id === sent.message.id);
  assert.deepEqual(kept?.images, [rel], 'the transcript keeps which images went with the message');
});

test('an image is a message on its own; nothing at all is not', async () => {
  const calls = standIn();
  const {path: rel} = await saveChatImage(box.verse, PNG);
  await chat.sendMessage('verse', '', [], {}, 'chat', [rel]);
  await idle();
  assert.match(calls[0].prompt, /\(No text: the attached image is the message\./);
  assert.equal(await statusOf(() => chat.sendMessage('verse', '  ', [], {}, 'chat', [])), 400);
  assert.equal(await statusOf(() => chat.sendMessage('verse', 'look', [], {}, 'chat', ['project.json'])), 400, 'and a message cannot point the agent at another file');
  assert.equal(calls.length, 1);
});
