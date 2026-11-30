import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {defaultGl, defaultSettings, documentsDir, exportDir, forbiddenRoots, normalizeSettings, readSettings, resolveFolders, roleProblem, safeSegment, validateDir, writeSettings} from '../src/index.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-settings-'));
/** An environment whose app data and Documents live under a temporary folder. */
const sandbox = () => {
  const root = tmp();
  const config = path.join(root, 'config');
  fs.mkdirSync(config);
  fs.writeFileSync(path.join(config, 'user-dirs.dirs'), `XDG_DOCUMENTS_DIR="${root}/Dokumente"\n`);
  return {root, env: {XDG_CONFIG_HOME: config, ENSEMBLE_APP_DATA: path.join(root, 'appdata')}};
};

test('validateDir: each refusal has its own reason, in order', async () => {
  const dir = tmp();
  const file = path.join(dir, 'a-file');
  fs.writeFileSync(file, 'x');
  assert.equal((await validateDir('')).code, 'empty');
  assert.equal((await validateDir('relative/path')).code, 'not-absolute');
  assert.equal((await validateDir(path.join(dir, 'nope'))).code, 'missing');
  assert.equal((await validateDir(file)).code, 'not-a-directory');
  assert.deepEqual(await validateDir(dir), {ok: true, path: fs.realpathSync(dir)});
  assert.deepEqual(fs.readdirSync(dir), ['a-file'], 'the probe file is removed');
});

test('validateDir: a read-only folder is refused by the probe, and accepted without it', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root ignores permission bits');
  const dir = tmp();
  fs.chmodSync(dir, 0o555);
  t.after(() => fs.chmodSync(dir, 0o755));
  assert.equal((await validateDir(dir)).code, 'not-writable');
  assert.equal((await validateDir(dir, {probe: false})).ok, true);
});

test('validateDir: a symlink is followed, and its target decides', async () => {
  const dir = tmp();
  const real = path.join(dir, 'real');
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(real);
  fs.mkdirSync(path.join(projects, 'p1'), {recursive: true});
  fs.symlinkSync(real, path.join(dir, 'link'));
  fs.symlinkSync(path.join(projects, 'p1'), path.join(dir, 'sneaky'));
  fs.symlinkSync(path.join(dir, 'gone'), path.join(dir, 'dangling'));
  const forbidden = [{path: projects, what: 'the Studio projects folder'}];
  assert.deepEqual(await validateDir(path.join(dir, 'link'), {forbidden}), {ok: true, path: fs.realpathSync(real)});
  const v = await validateDir(path.join(dir, 'sneaky'), {forbidden});
  assert.equal(v.code, 'forbidden');
  assert.match(v.reason, /Studio projects folder/);
  assert.equal((await validateDir(path.join(dir, 'dangling'))).code, 'missing');
  assert.equal((await validateDir(projects, {forbidden})).code, 'forbidden');
});

test('validateDir: ~ expands to the home folder', async () => {
  const v = await validateDir('~', {probe: false});
  assert.deepEqual(v, {ok: true, path: fs.realpathSync(os.homedir())});
});

test('documentsDir comes from the desktop setting; folders follow the workspace', () => {
  const {root, env} = sandbox();
  assert.equal(documentsDir(env), path.join(root, 'Dokumente'));
  const s = defaultSettings();
  const f = resolveFolders(s, env);
  assert.equal(f.workspace, path.join(root, 'Dokumente', 'Ensemble'));
  assert.equal(f.exports.audio.dir, path.join(f.workspace, 'exports', 'audio'));
  assert.equal(f.exports.video.custom, false);
  s.workspaceDir = path.join(root, 'elsewhere');
  s.exports.videoDir = path.join(root, 'videos');
  const g = resolveFolders(s, env);
  assert.equal(g.exports.audio.dir, path.join(root, 'elsewhere', 'exports', 'audio'), 'a default export folder moves with the workspace');
  assert.deepEqual(g.exports.video, {dir: path.join(root, 'videos'), custom: true});
  assert.equal(g.studioProjects, path.join(root, 'elsewhere', 'studio'));
});

test('settings: first launch defaults, round trip, and repair of invalid values', () => {
  const {env} = sandbox();
  const first = readSettings({env});
  assert.equal(first.existed, false);
  assert.deepEqual(first.settings.roles.director, {model: 'sonnet', effort: 'medium'});
  assert.equal(Object.keys(first.settings.roles).length, 12);
  const s = first.settings;
  s.roles.director = {model: 'opus', effort: 'high'};
  s.onboarding.rolesShown = true;
  const file = writeSettings(s, {env});
  assert.deepEqual(readSettings({env}).settings, s);
  fs.writeFileSync(file, JSON.stringify({roles: {director: {model: 'opus', effort: 'ludicrous'}, critic: {model: 'claude-opus-5-5', effort: 'max'}}, gl: 'metal', exports: {audioDir: 'not/absolute'}, agentConcurrency: 99, junk: 1}));
  const repaired = readSettings({env});
  assert.equal(repaired.error, null);
  assert.equal(repaired.problems.length, 4);
  assert.deepEqual(repaired.settings.roles.director, {model: 'sonnet', effort: 'medium'});
  assert.deepEqual(repaired.settings.roles.critic, {model: 'claude-opus-5-5', effort: 'max'});
  assert.equal(repaired.settings.exports.audioDir, null);
  assert.equal('junk' in repaired.settings, false);
  fs.writeFileSync(file, '{broken');
  const broken = readSettings({env});
  assert.match(broken.error ?? '', /not valid JSON/);
  assert.equal(normalizeSettings(null).problems.length, 1);
});

test('defaultGl: vulkan on Linux, angle on macOS and Windows; first launch uses it', () => {
  assert.equal(defaultGl('linux'), 'vulkan');
  assert.equal(defaultGl('darwin'), 'angle');
  assert.equal(defaultGl('win32'), 'angle');
  assert.equal(defaultSettings().gl, defaultGl());
});

test('roleProblem: aliases and model names pass; bad values say why', () => {
  assert.equal(roleProblem({model: 'haiku', effort: 'max'}), null);
  assert.equal(roleProblem({model: 'claude-fable-5-2', effort: 'xhigh'}), null);
  assert.match(roleProblem({model: 'gpt 5', effort: 'low'}) ?? '', /neither a model alias/);
  assert.match(roleProblem({model: 'sonnet', effort: 'extreme'}) ?? '', /effort must be one of/);
  assert.match(roleProblem({model: 'claude-opus-4-6', effort: 'xhigh'}) ?? '', /not available/);
  assert.match(roleProblem({model: '', effort: 'low'}) ?? '', /model is missing/);
});

test('exportDir: the default is created; a custom folder never is, and never falls back', async () => {
  const {root, env} = sandbox();
  const s = defaultSettings();
  const d = await exportDir('audio', {settings: s, env});
  assert.equal(d.ok, true);
  assert.equal(fs.existsSync(path.join(root, 'Dokumente', 'Ensemble', 'exports', 'audio')), true);
  s.exports.videoDir = path.join(root, 'unplugged');
  const missing = await exportDir('video', {settings: s, env});
  assert.deepEqual({ok: missing.ok, custom: missing.custom, code: missing.code, dir: missing.dir}, {ok: false, custom: true, code: 'missing', dir: path.join(root, 'unplugged')});
  assert.equal(fs.existsSync(path.join(root, 'unplugged')), false);
  // A folder inside a Studio project is refused.
  const inProject = path.join(resolveFolders(s, env).studioProjects, 'p1', 'out');
  fs.mkdirSync(inProject, {recursive: true});
  s.exports.videoDir = inProject;
  assert.equal((await exportDir('video', {settings: s, env})).code, 'forbidden');
  // So is one inside the application data folder.
  fs.mkdirSync(path.join(root, 'appdata', 'x'), {recursive: true});
  s.exports.videoDir = path.join(root, 'appdata', 'x');
  assert.equal((await exportDir('video', {settings: s, env})).code, 'forbidden');
  // Both settings may point at one folder.
  const shared = path.join(root, 'shared');
  fs.mkdirSync(shared);
  s.exports.videoDir = shared;
  s.exports.audioDir = shared;
  assert.equal((await exportDir('video', {settings: s, env})).ok, true);
  assert.equal((await exportDir('audio', {settings: s, env})).ok, true);
});

test('forbiddenRoots: a workspace check does not forbid its own project trees', () => {
  const {env} = sandbox();
  const f = resolveFolders(defaultSettings(), env);
  assert.equal(forbiddenRoots(f).length, 3);
  assert.equal(forbiddenRoots(f, {forWorkspace: true, appFiles: '/opt/app'}).length, 2);
});

test('safeSegment: one path segment, never empty or hidden', () => {
  assert.equal(safeSegment('a/b\\c'), 'a-b-c');
  assert.equal(safeSegment('..'), 'untitled');
  assert.equal(safeSegment('.hidden'), 'hidden');
  assert.equal(safeSegment('My Talk — take 2'), 'My Talk — take 2');
});
