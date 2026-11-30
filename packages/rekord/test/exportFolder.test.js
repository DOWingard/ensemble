import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rekord-export-'));
process.env.ENSEMBLE_APP_DATA = path.join(root, 'appdata');
const settingsPath = path.join(root, 'appdata', 'settings.json');
const workspace = path.join(root, 'ws');
fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
fs.mkdirSync(workspace);
const save = (extra = {}) => fs.writeFileSync(settingsPath, JSON.stringify({ workspaceDir: workspace, ...extra }));
save();
const { defaultExportPath, resolveExportTarget, writeExport } = await import('../server/exportFolder.js');
const real = (p) => fs.realpathSync(p);

test('default: <workspace>/exports/audio/<project>, created only on write', async () => {
  const expected = path.join(workspace, 'exports', 'audio', 'My Talk');
  assert.equal(defaultExportPath('My Talk'), expected);
  const check = await resolveExportTarget({ project: 'My Talk', dir: expected });
  assert.deepEqual(check, { ok: true, dir: path.join(real(workspace), 'exports', 'audio', 'My Talk'), isDefault: true });
  assert.equal(fs.existsSync(expected), false, 'a check does not create the project subfolder');
  const write = await resolveExportTarget({ project: 'My Talk', dir: '', create: true });
  assert.equal(write.ok, true);
  assert.equal(fs.statSync(expected).isDirectory(), true);
});

test('a folder named in the dialog is used as given, and never created', async () => {
  const mine = path.join(root, 'mine');
  fs.mkdirSync(mine);
  assert.deepEqual(await resolveExportTarget({ project: 'p', dir: mine, create: true }), { ok: true, dir: real(mine), isDefault: false });
  const typo = path.join(root, 'mien');
  const r = await resolveExportTarget({ project: 'p', dir: typo, create: true });
  assert.deepEqual({ ok: r.ok, code: r.code, isDefault: r.isDefault }, { ok: false, code: 'missing', isDefault: false });
  assert.equal(fs.existsSync(typo), false);
  const file = path.join(root, 'a-file');
  fs.writeFileSync(file, 'x');
  assert.equal((await resolveExportTarget({ project: 'p', dir: file })).code, 'not-a-directory');
  const inProject = path.join(workspace, 'rekord', 'p', 'exports');
  fs.mkdirSync(inProject, { recursive: true });
  assert.equal((await resolveExportTarget({ project: 'p', dir: inProject })).code, 'forbidden');
});

test('a missing custom audio folder stops the export; the default is used only when asked', async () => {
  const custom = path.join(root, 'unplugged');
  save({ exports: { audioDir: custom } });
  const r = await resolveExportTarget({ project: 'p', dir: '', create: true });
  assert.deepEqual({ ok: r.ok, custom: r.custom, isDefault: r.isDefault, folder: r.folder }, { ok: false, custom: true, isDefault: true, folder: custom });
  assert.equal(fs.existsSync(custom), false);
  const once = await resolveExportTarget({ project: 'p', dir: '', useDefault: true, create: true });
  assert.deepEqual(once, { ok: true, dir: path.join(real(workspace), 'exports', 'audio', 'p'), isDefault: true });
  assert.equal(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).exports.audioDir, custom, 'the setting is unchanged');
  save();
});

test('writeExport never overwrites', () => {
  const dir = fs.mkdtempSync(path.join(root, 'out-'));
  assert.equal(writeExport(dir, 'mix.wav', Buffer.from('a')), path.join(dir, 'mix.wav'));
  assert.equal(writeExport(dir, 'mix.wav', Buffer.from('b')), path.join(dir, 'mix_2.wav'));
  assert.equal(writeExport(dir, 'mix.wav', Buffer.from('c')), path.join(dir, 'mix_3.wav'));
  assert.equal(fs.readFileSync(path.join(dir, 'mix.wav'), 'utf8'), 'a');
});
