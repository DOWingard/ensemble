// The bundler's cache has no size limit of its own; the studio empties it once it is too large.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// CONFIG reads its environment at import time, so the sandbox is set up before the modules load.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-bundle-cache-'));
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
process.env.CHANNEL_STYLE = fs.realpathSync(path.join(here, '..', '..', 'stack', 'style', 'neutral.style.json'));

const {emptyFolderOver} = await import('../server/render/bundle');

const fill = (dir: string, files: Record<string, number>) => {
  for (const [rel, bytes] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), {recursive: true});
    fs.writeFileSync(path.join(dir, rel), Buffer.alloc(bytes));
  }
};

test('a cache folder within its limit is left alone', () => {
  const dir = path.join(root, 'small');
  fill(dir, {'a/0.pack': 400, 'a/index.pack': 100, 'b/1.pack': 500});
  assert.equal(emptyFolderOver(dir, 1000), null, 'exactly at the limit is within it');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['a', 'b']);
});

test('a cache folder over its limit is removed, whatever it is nested in, and its size reported', () => {
  const dir = path.join(root, 'large');
  fill(dir, {'a/0.pack': 400, 'a/deep/er/1.pack': 601});
  assert.equal(emptyFolderOver(dir, 1000), 1001);
  assert.equal(fs.existsSync(dir), false);
});

test('a folder that is not there is nothing to empty', () => {
  assert.equal(emptyFolderOver(path.join(root, 'missing'), 1), null);
});
