// The profile's files as the Style page edits them: each profile has its own, a save is refused
// when it would land on another profile or over a file that changed since it was opened, style
// tokens are checked before they are written, and the version a save replaces is kept.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, beforeEach, test} from 'node:test';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-style-files-test-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));
// The application data folder is read from the environment each time it is needed.
process.env.ENSEMBLE_APP_DATA = path.join(tmp, 'data');

const {profilesDir} = await import('@ensemble/settings');
const {ensureProfile, profilePaths} = await import('../src/profiles.js');
const {NEUTRAL_STYLE} = await import('../src/servers.js');
const {createStyleFlow} = await import('../src/styleFlow.js');

const seed = path.join(tmp, 'seed-keywords');
fs.mkdirSync(seed, {recursive: true});
const neutral = fs.readFileSync(NEUTRAL_STYLE, 'utf8');

const flowFor = (active = 'default') => {
  const state = {active, restarts: []};
  const flow = createStyleFlow({
    log: () => {},
    activeProfile: () => state.active,
    setActiveProfile: (id) => (state.active = id),
    ensureProfile: (id) => ensureProfile(id, {seedKeywordsFrom: seed, log: () => {}}),
    studio: async () => {
      throw new Error('not used here');
    },
    studioReady: () => false,
    restartStudio: async (reason) => {
      state.restarts.push(reason);
      return {ok: true};
    },
    studioProjectsDir: () => null,
    changed: () => {},
  });
  return {flow, state};
};
const opened = (file) => ({profile: file.profile, hash: file.hash});

beforeEach(() => {
  fs.rmSync(profilesDir(), {recursive: true, force: true});
  ensureProfile('default', {seedKeywordsFrom: seed, log: () => {}});
});

test('a file the profile does not have opens empty, and saving creates it and restarts Studio', async () => {
  const {flow, state} = flowFor();
  const file = flow.readFile('rules');
  assert.deepEqual([file.ok, file.present, file.text, file.starter, file.name, file.profile], [true, false, '', null, 'rules.md', 'default']);
  assert.deepEqual(await flow.saveFile('rules', '# Rules\n', opened(file)), {ok: true});
  assert.equal(fs.readFileSync(profilePaths('default').rules, 'utf8'), '# Rules\n');
  assert.ok(!fs.existsSync(`${profilePaths('default').rules}.previous`), 'there was nothing to keep');
  assert.deepEqual(state.restarts, ['the profile\'s house rules changed']);
  assert.equal(flow.status().files.find((f) => f.kind === 'rules').present, true);
});

test('saving over a file keeps the version it replaces, and saving it unchanged does nothing', async () => {
  const {flow, state} = flowFor();
  await flow.saveFile('spec', 'one', opened(flow.readFile('spec')));
  const again = flow.readFile('spec');
  assert.equal(again.text, 'one');
  assert.deepEqual(await flow.saveFile('spec', 'one', opened(again)), {ok: true, unchanged: true});
  assert.equal(state.restarts.length, 1);
  assert.deepEqual(await flow.saveFile('spec', 'two', opened(again)), {ok: true});
  assert.equal(fs.readFileSync(profilePaths('default').spec, 'utf8'), 'two');
  assert.equal(fs.readFileSync(`${profilePaths('default').spec}.previous`, 'utf8'), 'one');
});

test('each profile has its own files, and a file opened for one profile is not saved into another', async () => {
  const {flow, state} = flowFor();
  await flow.saveFile('rules', 'first profile', opened(flow.readFile('rules')));
  const {id} = flow.createProfile('Second');
  const stale = flow.readFile('rules');
  await flow.switchProfile(id);
  assert.deepEqual([flow.readFile('rules').text, flow.readFile('rules').profile], ['', id]);
  const refused = await flow.saveFile('rules', 'wrong place', opened(stale));
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /active profile changed/);
  assert.ok(!fs.existsSync(profilePaths(id).rules));
  await flow.saveFile('rules', 'second profile', opened(flow.readFile('rules')));
  await flow.switchProfile('default');
  assert.equal(flow.readFile('rules').text, 'first profile');
  assert.equal(fs.readFileSync(profilePaths(id).rules, 'utf8'), 'second profile');
  assert.equal(state.active, 'default');
});

test('a save is refused when the file changed since it was opened', async () => {
  const {flow} = flowFor();
  const file = flow.readFile('spec');
  fs.writeFileSync(profilePaths('default').spec, 'written elsewhere');
  const refused = await flow.saveFile('spec', 'mine', opened(file));
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /changed since you opened it/);
  assert.equal(fs.readFileSync(profilePaths('default').spec, 'utf8'), 'written elsewhere');
});

test('a profile without style tokens is offered the base style, and only a valid style is saved', async () => {
  const {flow, state} = flowFor();
  const file = flow.readFile('style');
  assert.deepEqual([file.present, file.text, file.starter], [false, '', neutral]);
  const notJson = await flow.saveFile('style', '[1, 2', opened(file));
  assert.match(notJson.reason, /not a style tokens file/);
  const broken = JSON.parse(neutral);
  delete broken.color.neutrals.canvas;
  const invalid = await flow.saveFile('style', JSON.stringify(broken), opened(file));
  assert.match(invalid.reason, /not a valid style: .*color\.neutrals\.canvas is missing/);
  assert.ok(!fs.existsSync(profilePaths('default').style));
  assert.equal(state.restarts.length, 0);
  assert.equal(flow.status().confirmed, false);
  assert.deepEqual(await flow.saveFile('style', file.starter, opened(file)), {ok: true});
  assert.equal(fs.readFileSync(profilePaths('default').style, 'utf8'), neutral);
  assert.equal(flow.status().confirmed, true);
});

test('an unknown file is refused outright', async () => {
  const {flow} = flowFor();
  assert.throws(() => flow.readFile('answers'), /unknown style file/);
  await assert.rejects(flow.saveFile('keywords', 'x', {profile: 'default', hash: ''}), /unknown style file/);
});
