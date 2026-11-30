// Profiles as the Style page manages them: creating one adds it without making it the one in
// use, a taken name is refused, and deleting removes the profile's folder with its sheet, never
// the last profile, and hands the active role on before the active one goes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, beforeEach, test} from 'node:test';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-profiles-test-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));
// The application data folder is read from the environment each time it is needed.
process.env.ENSEMBLE_APP_DATA = path.join(tmp, 'data');

const {profilesDir} = await import('@ensemble/settings');
const {ensureProfile, profilePaths} = await import('../src/profiles.js');
const {createStyleFlow} = await import('../src/styleFlow.js');

const seed = path.join(tmp, 'seed-keywords');
fs.mkdirSync(seed, {recursive: true});
fs.writeFileSync(path.join(seed, 'graphic.md'), 'keyword');

/** A style flow over the temporary data folder, with the main process's side recorded. */
const flowFor = (active = 'default') => {
  const state = {active, restarts: [], logs: []};
  const log = (level, context, message, extra) => state.logs.push({level, context, message, ...extra});
  const flow = createStyleFlow({
    log,
    activeProfile: () => state.active,
    setActiveProfile: (id) => {
      if (state.refuseSwitch) throw new Error('settings cannot be written');
      state.active = id;
    },
    ensureProfile: (id) => ensureProfile(id, {seedKeywordsFrom: seed, log}),
    studio: async () => {
      throw new Error('not used here');
    },
    studioReady: () => false,
    restartStudio: async (reason) => {
      // What Studio would be restarted on, and whether the deleted folder was still there then.
      state.restarts.push({reason, active: state.active, folders: fs.readdirSync(profilesDir()).sort()});
      return {ok: true};
    },
    studioProjectsDir: () => null,
    changed: () => {},
  });
  return {flow, state};
};

beforeEach(() => {
  fs.rmSync(profilesDir(), {recursive: true, force: true});
  ensureProfile('default', {seedKeywordsFrom: seed, log: () => {}});
});

test('creating a profile adds it to the list with its own empty sheet and leaves the one in use alone', () => {
  const {flow, state} = flowFor();
  flow.setAnswer('channel_name', 'First');
  const made = flow.createProfile('  Night   Sky ');
  assert.deepEqual(made, {ok: true, id: 'night-sky', name: 'Night Sky'});
  assert.equal(state.active, 'default');
  assert.equal(state.restarts.length, 0);
  assert.deepEqual(flow.status().profiles.map((p) => [p.id, p.name, p.active, p.confirmed]), [['default', 'Default', true, false], ['night-sky', 'Night Sky', false, false]]);
  assert.ok(fs.existsSync(path.join(profilePaths('night-sky').keywords, 'graphic.md')), 'keyword files are seeded');
  assert.ok(!fs.existsSync(profilePaths('night-sky').answers), 'the new sheet is empty');
});

test('a name is required, and one already in use is refused whatever its case', () => {
  const {flow} = flowFor();
  assert.equal(flow.createProfile('   ').ok, false);
  assert.equal(flow.createProfile('Night Sky').ok, true);
  const twin = flow.createProfile('night sky');
  assert.equal(twin.ok, false);
  assert.match(twin.reason, /already a profile named “Night Sky”/);
  assert.equal(flow.createProfile('Default').ok, false, 'the first profile\'s shown name counts');
  assert.deepEqual(fs.readdirSync(profilesDir()).sort(), ['default', 'night-sky']);
});

test('deleting a profile that is not in use removes its folder and restarts nothing', async () => {
  const {flow, state} = flowFor();
  const {id} = flow.createProfile('Second');
  fs.writeFileSync(profilePaths(id).answers, JSON.stringify({answers: {channel_name: 'Second'}, comments: ''}));
  const r = await flow.deleteProfile(id);
  assert.deepEqual(r, {ok: true, name: 'Second', switchedTo: null});
  assert.deepEqual(fs.readdirSync(profilesDir()), ['default']);
  assert.equal(state.active, 'default');
  assert.equal(state.restarts.length, 0);
});

test('deleting the profile in use makes another the active one and restarts Studio before the folder goes', async () => {
  const {flow, state} = flowFor();
  const {id} = flow.createProfile('Second');
  assert.equal((await flow.switchProfile(id)).ok, true);
  state.restarts.length = 0;
  const r = await flow.deleteProfile(id);
  assert.deepEqual(r, {ok: true, name: 'Second', switchedTo: {id: 'default', name: 'Default'}});
  assert.equal(state.active, 'default');
  assert.deepEqual(state.restarts, [{reason: 'the active profile was deleted', active: 'default', folders: ['default', 'second']}]);
  assert.deepEqual(fs.readdirSync(profilesDir()), ['default']);
  assert.equal(flow.status().profile.id, 'default');
});

test('the only profile, an unknown one and a name that is not an id are refused with nothing removed', async () => {
  const {flow} = flowFor();
  const only = await flow.deleteProfile('default');
  assert.equal(only.ok, false);
  assert.match(only.reason, /only profile/);
  assert.equal((await flow.deleteProfile('nowhere')).ok, false);
  assert.equal((await flow.deleteProfile('../default')).ok, false);
  assert.equal((await flow.deleteProfile(undefined)).ok, false);
  assert.deepEqual(fs.readdirSync(profilesDir()), ['default']);
});

test('when no other profile can be made the active one, the profile in use is kept', async () => {
  const {flow, state} = flowFor();
  flow.createProfile('Second');
  state.refuseSwitch = true;
  const r = await flow.deleteProfile('default');
  assert.equal(r.ok, false);
  assert.match(r.reason, /was not deleted/);
  assert.equal(state.active, 'default');
  assert.deepEqual(fs.readdirSync(profilesDir()).sort(), ['default', 'second']);
  assert.ok(state.logs.some((l) => l.level === 'error' && /could be made the active one/.test(l.message)));
});

test('what is left of a profile deleted earlier is removed when the flow starts, and is never listed', () => {
  const left = path.join(profilesDir(), '.deleting-old-1');
  fs.mkdirSync(path.join(left, 'keywords'), {recursive: true});
  fs.writeFileSync(path.join(left, 'style.json'), '{}');
  const {flow} = flowFor();
  assert.ok(!fs.existsSync(left));
  assert.deepEqual(flow.status().profiles.map((p) => p.id), ['default']);
});

test("each profile has its own Channelverse folder, and Studio is started with it and the sound engines' folders", async () => {
  const p = profilePaths('night-sky');
  assert.equal(p.verse, path.join(profilesDir(), 'night-sky', 'verse'));
  const {serverSpecs, soundEngineEnv} = await import('../src/servers.js');
  const names = ['STUDIO_VERSE_DIR', 'STUDIO_SFX_DIR', 'STUDIO_PYTHON_DIR', 'STUDIO_CSOUND_DIR'];
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  for (const n of names) delete process.env[n];
  try {
    const data = path.join(tmp, 'data');
    const folders = {appData: data, workspace: data, workspaceIsDefault: true, scribeScripts: data, studioProjects: data, rekordProjects: data, audioLibrary: data, exports: {audio: {dir: data, custom: false}, video: {dir: data, custom: false}}};
    const spec = (tools) => serverSpecs({nodeBin: process.execPath, toolsBin: data, ports: {scribe: 1, studio: 2, rekord: 3}, tokens: {scribe: 'a', studio: 'b', rekord: 'c'}, folders, profile: p, handlers: {}, tools}).studio.env;
    const bare = spec(undefined);
    assert.equal(bare.STUDIO_VERSE_DIR, p.verse);
    assert.ok(!('STUDIO_SFX_DIR' in bare) && !('STUDIO_PYTHON_DIR' in bare) && !('STUDIO_CSOUND_DIR' in bare), 'unknown engine folders are left out');
    const tools = {sfxDir: path.join(data, 'tools', 'sfx'), pythonDir: path.join(data, 'tools', 'python'), csoundDir: null};
    const withTools = spec(tools);
    assert.equal(withTools.STUDIO_SFX_DIR, tools.sfxDir);
    assert.equal(withTools.STUDIO_PYTHON_DIR, tools.pythonDir);
    assert.ok(!('STUDIO_CSOUND_DIR' in withTools));
    // A development variable wins over the computed location.
    assert.deepEqual(soundEngineEnv({STUDIO_CSOUND_DIR: '/dev/csound'}, tools), {STUDIO_SFX_DIR: tools.sfxDir, STUDIO_PYTHON_DIR: tools.pythonDir, STUDIO_CSOUND_DIR: path.resolve('/dev/csound')});
    process.env.STUDIO_VERSE_DIR = path.join(tmp, 'elsewhere');
    assert.equal(spec(undefined).STUDIO_VERSE_DIR, path.join(tmp, 'elsewhere'));
  } finally {
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
  }
});

// ---------- keyword seeding ----------

const {createHash} = await import('node:crypto');
const sha = (text) => createHash('sha256').update(text).digest('hex');

/** A profile's keywords folder and a folder of shipped files, both empty, with the log kept. */
const seeding = (name) => {
  const from = path.join(tmp, `shipped-${name}`);
  fs.rmSync(from, {recursive: true, force: true});
  fs.mkdirSync(from, {recursive: true});
  const logs = [];
  const log = (level, context, message, extra, error) => logs.push({level, context, message, ...extra, error: error?.message});
  const id = `seed-${name}`;
  const dir = profilePaths(id).keywords;
  const ship = (file, text) => fs.writeFileSync(path.join(from, file), text);
  const own = (file) => (fs.existsSync(path.join(dir, file)) ? fs.readFileSync(path.join(dir, file), 'utf8') : null);
  const manifest = () => JSON.parse(fs.readFileSync(path.join(dir, '.shipped.json'), 'utf8')).files;
  const run = () => ensureProfile(id, {seedKeywordsFrom: from, log});
  return {from, dir, logs, ship, own, manifest, run};
};

test('a new profile gets every shipped keyword file and a manifest of what was copied', () => {
  const s = seeding('new');
  s.ship('2d.md', 'two');
  s.ship('story.md', 'story');
  s.ship('notes.txt', 'not a keyword');
  s.run();
  assert.equal(s.own('2d.md'), 'two');
  assert.equal(s.own('story.md'), 'story');
  assert.equal(s.own('notes.txt'), null);
  assert.deepEqual(s.manifest(), {'2d.md': sha('two'), 'story.md': sha('story')});
  assert.ok(s.logs.some((l) => l.level === 'info' && l.message === 'profile keywords seeded' && l.copied === 2));
});

test('a shipped file that changes follows into a profile that left it alone, and a new shipped file is added', () => {
  const s = seeding('update');
  s.ship('2d.md', 'two');
  s.run();
  s.ship('2d.md', 'two, improved');
  s.ship('explainer.md', 'new');
  s.run();
  assert.equal(s.own('2d.md'), 'two, improved');
  assert.equal(s.own('explainer.md'), 'new');
  assert.deepEqual(s.manifest(), {'2d.md': sha('two, improved'), 'explainer.md': sha('new')});
});

test('a file the user edited or deleted is left as it is, whatever is shipped later', () => {
  const s = seeding('edited');
  s.ship('2d.md', 'two');
  s.ship('3d.md', 'three');
  s.run();
  fs.writeFileSync(path.join(s.dir, '2d.md'), 'my own two');
  fs.rmSync(path.join(s.dir, '3d.md'));
  s.ship('2d.md', 'two, improved');
  s.ship('3d.md', 'three, improved');
  s.run();
  assert.equal(s.own('2d.md'), 'my own two', 'an edited file is not overwritten');
  assert.equal(s.own('3d.md'), null, 'a deleted file does not come back');
  assert.deepEqual(s.manifest(), {'2d.md': sha('two'), '3d.md': sha('three')}, 'the manifest still names what was last copied');
});

test('a file that was already there is the user\'s: kept, recorded as kept, and never replaced', () => {
  const s = seeding('kept');
  fs.mkdirSync(s.dir, {recursive: true});
  fs.writeFileSync(path.join(s.dir, 'graphic.md'), 'mine');
  fs.writeFileSync(path.join(s.dir, 'story.md'), 'story');
  s.ship('graphic.md', 'shipped graphic');
  s.ship('story.md', 'story');
  s.ship('3d.md', 'three');
  s.run();
  assert.equal(s.own('graphic.md'), 'mine');
  assert.equal(s.own('3d.md'), 'three', 'a shipped name the folder lacks is copied');
  assert.deepEqual(s.manifest(), {'3d.md': sha('three'), 'graphic.md': 'kept', 'story.md': sha('story')}, 'a file equal to the shipped text counts as copied');
  s.ship('graphic.md', 'shipped graphic, improved');
  s.ship('story.md', 'story, improved');
  s.run();
  assert.equal(s.own('graphic.md'), 'mine');
  assert.equal(s.own('story.md'), 'story, improved');
});

test('nothing shipped has changed: no file and no manifest is written again', () => {
  const s = seeding('idle');
  s.ship('2d.md', 'two');
  s.run();
  const stamp = (f) => fs.statSync(path.join(s.dir, f)).mtimeMs;
  const before = [stamp('2d.md'), stamp('.shipped.json')];
  s.logs.length = 0;
  s.run();
  assert.deepEqual([stamp('2d.md'), stamp('.shipped.json')], before);
  assert.deepEqual(s.logs.filter((l) => l.level !== 'debug'), []);
});

test('a manifest that cannot be read is started again: present files are kept, missing ones copied', () => {
  for (const text of ['{not json', '[1, 2]', '{"files": [1]}']) {
    const s = seeding(`corrupt-${sha(text).slice(0, 6)}`);
    fs.mkdirSync(s.dir, {recursive: true});
    fs.writeFileSync(path.join(s.dir, '.shipped.json'), text);
    fs.writeFileSync(path.join(s.dir, '2d.md'), 'edited two');
    s.ship('2d.md', 'two');
    s.ship('3d.md', 'three');
    s.run();
    assert.equal(s.own('2d.md'), 'edited two');
    assert.equal(s.own('3d.md'), 'three');
    assert.deepEqual(s.manifest(), {'2d.md': 'kept', '3d.md': sha('three')});
    assert.ok(s.logs.some((l) => l.level === 'warn' && /keyword manifest/.test(l.message)), text);
  }
});

test('a file that cannot be copied is logged and the others are still seeded; no shipped folder is a warning', () => {
  const s = seeding('failing');
  s.ship('2d.md', 'two');
  // A folder where a keyword file is expected cannot be read as one.
  fs.mkdirSync(path.join(s.from, 'broken.md'));
  s.run();
  assert.equal(s.own('2d.md'), 'two');
  assert.deepEqual(s.manifest(), {'2d.md': sha('two')});
  assert.ok(s.logs.some((l) => l.level === 'error' && l.file === 'broken.md' && l.error));

  const none = seeding('nowhere');
  fs.rmSync(none.from, {recursive: true});
  const made = none.run();
  assert.ok(fs.existsSync(none.dir), 'the keywords folder exists all the same');
  assert.equal(made.hasStyle, false);
  assert.ok(none.logs.some((l) => l.level === 'warn' && /could not seed the keyword files/.test(l.message)));
});
