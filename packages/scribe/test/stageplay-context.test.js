import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CRAFT_FILE, FORMAT_FILE, MAX_STYLE_CHARS, readChannelStyle, readCraftDoc, readFormatDoc, readStageplayContext, readVoiceModel, renderAnswers } from '../server/stageplay-context.js';
import { parse } from '../public/js/stageplay.js';

const profile = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-style-'));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
};

test('the channel style: DESIGN-SPEC.md, else the answers as key: value lines, plus rules.md', () => {
  assert.deepEqual(readChannelStyle(profile({ 'DESIGN-SPEC.md': '# Spec', 'answers.json': '{"answers":{"a":"b"}}', 'rules.md': 'No neon.' })), { spec: '# Spec', specSource: 'DESIGN-SPEC.md', rules: 'No neon.', truncated: false });
  assert.deepEqual(readChannelStyle(profile({ 'DESIGN-SPEC.md': '  \n', 'answers.json': JSON.stringify({ answers: { channel_type: 'series', palette: ['ink', 'paper'], empty: '', n: 3 } }) })), { spec: 'channel_type: series\npalette: ink, paper\nn: 3', specSource: 'answers.json', rules: null, truncated: false });
  assert.deepEqual(readChannelStyle(profile({ 'rules.md': 'Only rules.' })), { spec: null, specSource: null, rules: 'Only rules.', truncated: false });
  assert.equal(readChannelStyle(profile({ 'answers.json': '{broken' })), null);
  assert.equal(readChannelStyle(profile({})), null);
  assert.equal(readChannelStyle('/no/such/profile'), null);
});

test('the channel style is cut at 40 000 characters, spec first', () => {
  const big = readChannelStyle(profile({ 'DESIGN-SPEC.md': 'x'.repeat(MAX_STYLE_CHARS + 10), 'rules.md': 'r' }));
  assert.equal(big.spec.length, MAX_STYLE_CHARS);
  assert.equal(big.rules, null);
  assert.equal(big.truncated, true);
  const mixed = readChannelStyle(profile({ 'DESIGN-SPEC.md': 'x'.repeat(MAX_STYLE_CHARS - 5), 'rules.md': 'rrrrrrrrrr' }));
  assert.equal(mixed.spec.length + mixed.rules.length, MAX_STYLE_CHARS);
  assert.equal(mixed.truncated, true);
  assert.equal(MAX_STYLE_CHARS, 40_000);
});

test('renderAnswers', () => {
  assert.equal(renderAnswers({ a: ' one ', b: null, c: { d: 1 }, e: [] }), 'a: one\nc: {"d":1}');
  assert.equal(renderAnswers(undefined), '');
});

test('the context: the format document and the craft guide from disk each time, the style of the given profile, the Channelverse with display names', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-profiles-'));
  fs.mkdirSync(path.join(root, 'chan'));
  fs.writeFileSync(path.join(root, 'chan', 'DESIGN-SPEC.md'), 'Paper.');
  const formatFile = path.join(root, 'format.md');
  const craftFile = path.join(root, 'craft.md');
  fs.writeFileSync(formatFile, 'version one');
  fs.writeFileSync(craftFile, 'craft one');
  const host = { hasHost: () => true, callHost: async () => ({ available: true, characters: [{ id: 'drOkafor', stack: 'story', description: 'A doctor', status: 'active', voice: null }] }) };
  const a = await readStageplayContext({ profileId: 'chan', host, formatFile, craftFile, profilesRoot: root, readModel: () => 'drama-3' });
  assert.deepEqual(a, { format: 'version one', craft: 'craft one', style: { spec: 'Paper.', specSource: 'DESIGN-SPEC.md', rules: null, truncated: false }, verse: { available: true, characters: [{ id: 'drOkafor', name: 'Dr Okafor', description: 'A doctor' }] }, voiceModel: 'drama-3' });
  fs.writeFileSync(formatFile, 'version two');
  fs.writeFileSync(craftFile, 'craft two');
  const b = await readStageplayContext({ profileId: 'chan', host: { hasHost: () => false }, formatFile, craftFile, profilesRoot: root, readModel: () => null });
  assert.equal(b.format, 'version two');
  assert.equal(b.craft, 'craft two');
  assert.equal(b.verse.available, false);
  assert.equal(readFormatDoc(path.join(root, 'missing.md')), null);
  assert.match(readFormatDoc(FORMAT_FILE), /^# The stage play format/);
});

test('the craft guide: read whole, null when it is missing or empty, and a turn goes on without it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-craft-'));
  assert.equal(readCraftDoc(path.join(root, 'missing.md')), null);
  const empty = path.join(root, 'empty.md');
  fs.writeFileSync(empty, ' \n\n');
  assert.equal(readCraftDoc(empty), null);
  fs.mkdirSync(path.join(root, 'chan'));
  const formatFile = path.join(root, 'format.md');
  fs.writeFileSync(formatFile, 'format');
  const gone = await readStageplayContext({ profileId: 'chan', host: { hasHost: () => false }, formatFile, craftFile: path.join(root, 'missing.md'), profilesRoot: root, readModel: () => null });
  assert.equal(gone.craft, null);
  assert.equal(gone.format, 'format');
});

test('the craft guide that ships: general, complete, and every play example in it is valid', () => {
  const guide = readCraftDoc(CRAFT_FILE);
  assert.match(guide, /^# Writing the play\n/);
  // Its parts, by heading: a guide cut short or reordered by accident fails here.
  const headings = [...guide.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(headings, ['The standard', 'How to work', 'From idea to story', 'Characters and relationships', 'The chain of events', 'Scenes', 'Dialogue', 'Genre', 'Comedy', 'Time and density', 'What goes wrong', 'Revising']);
  // It is the same for every channel: it names no show, and it stays small enough to read every turn.
  assert.ok(guide.length > 15_000 && guide.length < 60_000, `the guide is ${guide.length} characters`);
  // Every fenced `play` block is the body of a scene, written in the format the agent must use.
  const examples = [...guide.matchAll(/```play\n([\s\S]*?)```/g)].map((m) => m[1]);
  assert.ok(examples.length >= 3, 'the guide shows the format\'s devices in use');
  for (const body of examples) {
    const names = [...new Set([...body.matchAll(/@([A-Z][A-Za-z]*)/g)].map((m) => m[1]))];
    const header = /^(TITLE|CAST|SCENE)\b/m.test(body);
    const text = header ? body : `TITLE: T\n\nCAST:\n${names.map((n) => `@${n}: someone`).join('\n')}\n\nSCENE 1\nSETTING: A room.\nAT RISE: ${names.map((n) => `+@${n}`).join(' and ')} stand.\n\n${body}\n(BLACKOUT)\n(END OF PLAY)\n`;
    assert.deepEqual(parse(text).problems.map((p) => `${p.severity}: ${p.message}`), [], `an example in the guide is not a valid play:\n${body}`);
  }
});

test('the voice model: from the settings, null when they cannot be read', () => {
  assert.equal(readVoiceModel(() => ({ settings: { fishModel: 's2-pro' }, problems: [], error: null })), 's2-pro');
  assert.equal(readVoiceModel(() => ({ settings: { fishModel: 's2.1-pro-free' }, problems: ['fishModel must be one of …'], error: null })), 's2.1-pro-free');
  assert.equal(readVoiceModel(() => ({ settings: {}, problems: [], error: 'EACCES' })), null);
  assert.equal(readVoiceModel(() => { throw new Error('boom'); }), null);
});
