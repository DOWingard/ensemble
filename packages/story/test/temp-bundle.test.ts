// The sample-stills scripts of both stacks bundle into a folder the bundler makes in the system's
// temporary folder. The folder is removed when a script ends; what removes it must not be able to
// remove anything else.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
// @ts-expect-error a plain script module without types
import {removeTempBundle, TEMP_BUNDLE_PREFIX} from '../../stack/scripts/temp-bundle.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
type Entry = {level: string; message: string};
const logTo = (entries: Entry[]) => (level: string, message: string) => void entries.push({level, message});

test('a bundle folder the bundler made in the temporary folder is removed, with the links inside it', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'temp-bundle-test-'));
  const kept = path.join(tmp, 'renderer');
  fs.mkdirSync(kept);
  fs.writeFileSync(path.join(kept, 'renderer.js'), 'x');
  const bundle = fs.mkdtempSync(path.join(tmp, TEMP_BUNDLE_PREFIX));
  fs.writeFileSync(path.join(bundle, 'index.html'), '<html></html>');
  // The scripts place the equation renderer beside the page as a link to its folder.
  fs.symlinkSync(kept, path.join(bundle, 'mathjax'), 'dir');
  const entries: Entry[] = [];
  assert.equal(removeTempBundle(bundle, logTo(entries), tmp), true);
  assert.equal(fs.existsSync(bundle), false);
  assert.equal(fs.readFileSync(path.join(kept, 'renderer.js'), 'utf8'), 'x', 'what a link pointed at is untouched');
  assert.deepEqual(entries, [{level: 'debug', message: 'bundle folder removed'}]);
  fs.rmSync(tmp, {recursive: true, force: true});
});

test('anything else is left in place: a folder of another name, a folder elsewhere, no folder at all', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'temp-bundle-test-'));
  const entries: Entry[] = [];
  const log = logTo(entries);

  const other = path.join(tmp, 'a-chosen-out-folder');
  fs.mkdirSync(other);
  assert.equal(removeTempBundle(other, log, tmp), false);
  assert.ok(fs.existsSync(other), 'a folder the caller chose is not the bundler\'s to lose');

  const nested = path.join(tmp, 'deeper', `${TEMP_BUNDLE_PREFIX}abc123`);
  fs.mkdirSync(nested, {recursive: true});
  assert.equal(removeTempBundle(nested, log, tmp), false);
  assert.ok(fs.existsSync(nested), 'only a folder directly inside the temporary folder is removed');

  assert.deepEqual(entries.map((e) => e.level), ['warn', 'warn']);
  assert.equal(removeTempBundle(null, log, tmp), false);
  assert.equal(removeTempBundle(undefined, log, tmp), false);
  assert.equal(removeTempBundle(path.join(tmp, `${TEMP_BUNDLE_PREFIX}gone`), log, tmp), false);
  assert.equal(entries.at(-1)?.message, 'no bundle folder to remove');
  fs.rmSync(tmp, {recursive: true, force: true});
});

test('both sample-stills scripts remove their bundle when they finish and when they are stopped', () => {
  for (const file of [path.join(HERE, '..', 'scripts', 'style-preview.mjs'), path.join(HERE, '..', '..', 'stack', 'scripts', 'style-preview.mjs')]) {
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /bundleDir = serveUrl;/, `${file} remembers the folder it bundled into`);
    assert.equal(text.match(/removeTempBundle\(bundleDir, log\)/g)?.length, 2, `${file} removes it in both ways out`);
    assert.match(text, /\} finally \{[\s\S]*removeTempBundle\(bundleDir, log\);\n\}\s*$/, `${file} removes it after the browser is closed`);
  }
});
