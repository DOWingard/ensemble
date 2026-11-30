// The package's public surface: every export target exists, each entry exports at run
// time exactly what its declaration file declares, and the development page links only
// files that exist.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function targets(entry) {
  return typeof entry === 'string' ? [entry] : Object.values(entry).flatMap(targets);
}

/** Runtime names a declaration file declares (types and interfaces excluded). */
function declaredValues(dts) {
  const names = new Set();
  for (const m of dts.matchAll(/^export\s+(?:declare\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
  for (const m of dts.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    for (const part of m[1].split(',')) {
      const p = part.trim();
      if (!p || p.startsWith('type ')) continue;
      names.add(p.split(/\s+as\s+/).pop().trim());
    }
  }
  return names;
}

test('every exports target exists', () => {
  const all = Object.values(pkg.exports).flatMap(targets);
  assert.ok(all.length >= 7);
  for (const t of all) assert.ok(existsSync(path.join(ROOT, t)), t);
});

for (const [entry, js, dts] of [
  ['.', 'src/index.js', 'src/index.d.ts'],
  ['./web', 'src/web.js', 'src/web.d.ts'],
  ['./rack', 'src/rack.js', 'src/rack.d.ts'],
]) {
  test(`${entry}: run-time exports equal the declared ones`, async () => {
    assert.deepEqual(pkg.exports[entry], { types: `./${dts}`, default: `./${js}` });
    const runtime = Object.keys(await import(path.join(ROOT, js))).sort();
    const declared = [...declaredValues(readFileSync(path.join(ROOT, dts), 'utf8'))].sort();
    assert.deepEqual(runtime, declared);
  });
}

test('the entries name their exports (no export *), so a missing one fails at load', () => {
  for (const f of ['src/index.js', 'src/web.js']) assert.doesNotMatch(readFileSync(path.join(ROOT, f), 'utf8'), /export \*/, f);
});

test('the development page links only files that exist', () => {
  const html = readFileSync(path.join(ROOT, 'src/harness.html'), 'utf8');
  const refs = [
    ...[...html.matchAll(/\b(?:href|src)="([^"]+)"/g)].map((m) => m[1]),
    ...[...html.matchAll(/\bfrom\s+'([^']+)'/g)].map((m) => m[1]),
    ...[...html.matchAll(/\bimport\(\s*'([^']+)'\s*\)/g)].map((m) => m[1]),
  ];
  assert.ok(refs.length >= 3);
  for (const ref of refs) {
    // Root paths are served by the host application, not by this package.
    if (ref.startsWith('/')) continue;
    assert.ok(existsSync(path.join(ROOT, 'src', ref)), ref);
  }
  assert.match(html, /Run self-test/);
});
