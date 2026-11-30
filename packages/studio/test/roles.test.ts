import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// config.ts reads its environment when it is first imported, so the sandbox is set up before it.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-roles-'));
process.env.ENSEMBLE_APP_DATA = root;
for (const name of Object.keys(process.env)) if (/^STUDIO_.*(MODEL|EFFORT)$/.test(name)) delete process.env[name];
const settingsPath = path.join(root, 'settings.json');
const {CONFIG, roleSetting} = await import('../server/config');
const {ROLES} = await import('@ensemble/settings');

/** Writes settings.json with a new modification time, as a save from the application would. */
let tick = Date.now();
const save = (settings: unknown) => {
  fs.writeFileSync(settingsPath, typeof settings === 'string' ? settings : JSON.stringify(settings));
  tick += 2000;
  fs.utimesSync(settingsPath, new Date(tick), new Date(tick));
};

test('without a settings file every role uses the built-in fallback', () => {
  assert.deepEqual(roleSetting('director'), {model: 'opus', effort: 'medium'});
  assert.equal(CONFIG.agentConcurrency, 3);
  assert.equal(CONFIG.whisperModel, 'base');
});

test('a settings file applies to the next read, without a restart', () => {
  save({roles: {director: {model: 'fable', effort: 'high'}}, agentConcurrency: 5, whisperModel: 'small'});
  assert.deepEqual(roleSetting('director'), {model: 'fable', effort: 'high'});
  assert.equal(CONFIG.directorModel, 'fable');
  // Roles the file does not mention start at Sonnet / medium.
  assert.deepEqual(roleSetting('writer'), {model: 'sonnet', effort: 'medium'});
  assert.equal(CONFIG.agentConcurrency, 5);
  assert.equal(CONFIG.whisperModel, 'small');
  save({roles: {director: {model: 'sonnet', effort: 'low'}}});
  assert.deepEqual(roleSetting('director'), {model: 'sonnet', effort: 'low'});
  assert.equal(CONFIG.agentConcurrency, 3);
});

test('a broken settings file keeps the last settings read', () => {
  save({roles: {critic: {model: 'haiku', effort: 'low'}}});
  assert.deepEqual(roleSetting('critic'), {model: 'haiku', effort: 'low'});
  save('{ half written');
  assert.deepEqual(roleSetting('critic'), {model: 'haiku', effort: 'low'});
});

test('development variables win over the settings file, most specific first', () => {
  save({roles: {designer: {model: 'sonnet', effort: 'medium'}, cast: {model: 'sonnet', effort: 'medium'}}});
  process.env.STUDIO_MODEL = 'opus';
  process.env.STUDIO_DESIGNER_MODEL = 'fable';
  process.env.STUDIO_DESIGNER_EFFORT = 'xhigh';
  try {
    assert.deepEqual(roleSetting('designer'), {model: 'fable', effort: 'xhigh'});
    // The cast writer follows the designer's model variable but has no effort variable of its own.
    assert.deepEqual(roleSetting('cast'), {model: 'fable', effort: 'medium'});
    assert.equal(roleSetting('chat').model, 'opus');
  } finally {
    delete process.env.STUDIO_MODEL;
    delete process.env.STUDIO_DESIGNER_MODEL;
    delete process.env.STUDIO_DESIGNER_EFFORT;
  }
});

test('every agent role is known: twelve, the Channelverse and sound designer among them', () => {
  assert.equal(ROLES.length, 12);
  assert.ok(ROLES.some((r) => r.id === 'channelverse'));
  assert.ok(ROLES.some((r) => r.id === 'soundDesigner'));
});

test('the Channelverse role reads the settings file, then STUDIO_VERSE_*, then STUDIO_MODEL / STUDIO_EFFORT', () => {
  save({roles: {channelverse: {model: 'haiku', effort: 'low'}}});
  assert.deepEqual(roleSetting('channelverse'), {model: 'haiku', effort: 'low'});
  assert.equal(CONFIG.verseModel, 'haiku');
  assert.equal(CONFIG.verseEffort, 'low');
  process.env.STUDIO_MODEL = 'opus';
  process.env.STUDIO_EFFORT = 'high';
  try {
    assert.deepEqual(roleSetting('channelverse'), {model: 'opus', effort: 'high'});
    process.env.STUDIO_VERSE_MODEL = 'fable';
    process.env.STUDIO_VERSE_EFFORT = 'max';
    assert.deepEqual(roleSetting('channelverse'), {model: 'fable', effort: 'max'});
  } finally {
    delete process.env.STUDIO_MODEL;
    delete process.env.STUDIO_EFFORT;
    delete process.env.STUDIO_VERSE_MODEL;
    delete process.env.STUDIO_VERSE_EFFORT;
  }
});

test('the sound designer reads the settings file, then STUDIO_SOUND_*, then STUDIO_MODEL / STUDIO_EFFORT', () => {
  save({roles: {soundDesigner: {model: 'sonnet', effort: 'low'}}});
  assert.deepEqual(roleSetting('soundDesigner'), {model: 'sonnet', effort: 'low'});
  assert.equal(CONFIG.soundModel, 'sonnet');
  assert.equal(CONFIG.soundEffort, 'low');
  process.env.STUDIO_MODEL = 'opus';
  process.env.STUDIO_EFFORT = 'high';
  try {
    assert.deepEqual(roleSetting('soundDesigner'), {model: 'opus', effort: 'high'});
    process.env.STUDIO_SOUND_MODEL = 'haiku';
    process.env.STUDIO_SOUND_EFFORT = 'medium';
    assert.deepEqual(roleSetting('soundDesigner'), {model: 'haiku', effort: 'medium'});
    // Neither role follows the other's variables.
    assert.equal(roleSetting('channelverse').model, 'opus');
  } finally {
    delete process.env.STUDIO_MODEL;
    delete process.env.STUDIO_EFFORT;
    delete process.env.STUDIO_SOUND_MODEL;
    delete process.env.STUDIO_SOUND_EFFORT;
  }
});
