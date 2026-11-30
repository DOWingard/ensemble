import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// The settings sandbox must exist before config.ts is imported.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-export-'));
process.env.ENSEMBLE_APP_DATA = path.join(root, 'appdata');
const settingsPath = path.join(root, 'appdata', 'settings.json');
const workspace = path.join(root, 'ws');
fs.mkdirSync(path.dirname(settingsPath), {recursive: true});
fs.mkdirSync(workspace);
const save = (extra: Record<string, unknown> = {}) => fs.writeFileSync(settingsPath, JSON.stringify({workspaceDir: workspace, ...extra}));
save();
const {ExportFolderError, checkVideoExportFolder, copyAtomic, projectExportDir, removeStaleTemps} = await import('../server/export/folder');

test('with no folder set, exports go to <workspace>/exports/video/<project id>', async () => {
  const dir = await projectExportDir('my-project');
  assert.equal(dir, path.join(fs.realpathSync(workspace), 'exports', 'video', 'my-project'));
  assert.equal(fs.statSync(dir).isDirectory(), true);
});

test('a missing custom folder stops the export; it is never created and never replaced by the default', async () => {
  const custom = path.join(root, 'unplugged');
  save({exports: {videoDir: custom}});
  const r = await checkVideoExportFolder();
  assert.equal(r.ok, false);
  assert.equal(r.custom, true);
  await assert.rejects(projectExportDir('my-project'), (e: unknown) => e instanceof ExportFolderError && e.folder === custom && e.custom && e.status === 409);
  assert.equal(fs.existsSync(custom), false);
  // "The default folder this once" is an explicit choice, and leaves the setting alone.
  assert.equal((await projectExportDir('my-project', {useDefault: true})).includes(path.join('exports', 'video')), true);
  assert.equal(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).exports.videoDir, custom);
});

test('a valid custom folder receives the export; one inside a Studio project is refused', async () => {
  const custom = path.join(root, 'videos');
  fs.mkdirSync(custom);
  save({exports: {videoDir: custom}});
  assert.equal(await projectExportDir('p1'), path.join(fs.realpathSync(custom), 'p1'));
  const inside = path.join(workspace, 'studio', 'p1', 'out');
  fs.mkdirSync(inside, {recursive: true});
  save({exports: {videoDir: inside}});
  const r = await checkVideoExportFolder();
  assert.equal(r.ok === false && r.code, 'forbidden');
});

test('stale temporary files: only our own names, only when their writer is gone', () => {
  const dir = fs.mkdtempSync(path.join(root, 'out-'));
  const dead = `.tmp-999999999-abc-video.mp4`;
  const mine = `.tmp-${process.pid}-old-video.mp4`;
  const current = path.join(dir, `.tmp-${process.pid}-now-video.mp4`);
  const live = `.tmp-${process.ppid}-abc-video.mp4`;
  for (const name of [dead, mine, live, 'video.mp4', '.tmp-notes.txt', 'holiday.mov']) fs.writeFileSync(path.join(dir, name), 'x');
  fs.writeFileSync(current, 'x');
  removeStaleTemps(dir, current);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.tmp-notes.txt', path.basename(current), live, 'holiday.mov', 'video.mp4'].sort());
});

test('copyAtomic replaces the target and leaves no temporary file', () => {
  const dir = fs.mkdtempSync(path.join(root, 'copy-'));
  fs.writeFileSync(path.join(dir, 'src'), 'new');
  fs.writeFileSync(path.join(dir, 'dest'), 'old');
  copyAtomic(path.join(dir, 'src'), path.join(dir, 'dest'));
  assert.equal(fs.readFileSync(path.join(dir, 'dest'), 'utf8'), 'new');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['dest', 'src']);
});
