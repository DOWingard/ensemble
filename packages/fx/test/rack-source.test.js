// Static guarantees that let a page hold many racks: no element is looked up or
// marked by id, and the document listeners live only in the rack's shared manager.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const read = (rel) => readFileSync(path.join(SRC, rel), 'utf8');
const deviceUis = readdirSync(SRC)
  .filter((d) => statSync(path.join(SRC, d)).isDirectory())
  .map((d) => `${d}/index.js`)
  .filter((f) => {
    try {
      statSync(path.join(SRC, f));
      return true;
    } catch {
      return false;
    }
  });

test('the device UIs are found', () => {
  assert.deepEqual(deviceUis.sort(), ['eq8/index.js', 'gate/index.js', 'glue/index.js', 'limiter/index.js', 'saturator/index.js']);
});

for (const file of ['rack.js', 'host.js', ...deviceUis]) {
  test(`${file} neither uses nor sets element ids`, () => {
    const src = read(file);
    for (const [re, what] of [
      [/getElementById/, 'getElementById'],
      [/\.id\s*=/, '.id ='],
      [/\bid\s*=\s*["'`]/, 'an id attribute'],
      [/\bid\s*=\s*\\["']/, 'an escaped id attribute'],
      [/querySelector(All)?\(\s*['"`]#/, "querySelector('#"],
      [/setAttribute\(\s*['"`]id['"`]/, "setAttribute('id'"],
    ]) assert.doesNotMatch(src, re, `${file} contains ${what}`);
  });
  test(`${file} creates no style element`, () => {
    assert.doesNotMatch(read(file), /createElement\(\s*['"`]style['"`]\s*\)/);
  });
}

test('rack.js adds document listeners only in its shared manager: exactly two', () => {
  const src = read('rack.js');
  const calls = src.match(/document\.addEventListener\(/g) ?? [];
  assert.equal(calls.length, 2);
  const manager = src.slice(src.indexOf('function register('), src.indexOf('function unregister('));
  assert.equal((manager.match(/document\.addEventListener\(/g) ?? []).length, 2, 'both inside register()');
  assert.equal((src.match(/document\.removeEventListener\(/g) ?? []).length, 2, 'and both removed with the last rack');
  assert.equal((src.match(/window\.addEventListener\(/g) ?? []).length, 1);
});

test('rack.js, web.js and strip.js import in Node, and the rack count starts at zero', async () => {
  const rack = await import('../src/rack.js');
  await import('../src/web.js');
  await import('../src/strip.js');
  assert.equal(typeof rack.Rack, 'function');
  assert.equal(rack.rackCount(), 0);
});

test('a rack refuses a missing host or change handler before touching the page', async () => {
  const { Rack, rackCount } = await import('../src/rack.js');
  assert.throws(() => new Rack(null, { onChange() {} }), TypeError);
  assert.throws(() => new Rack({ append() {} }, {}), TypeError);
  assert.equal(rackCount(), 0);
});
