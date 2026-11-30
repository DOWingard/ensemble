// The 3D closed-look rules against one file that trips each rule and one that must stay clean.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {lint3d, type Lint3dRule} from '../server/lint3d';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/lint3d');

const lintFixture = (name: string) => {
  const file = path.join(FIXTURES, name);
  return lint3d(ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
};

const cases: {rule: Lint3dRule; fixture: string; lines: number[]}[] = [
  {rule: 'no-raw-material', fixture: 'material', lines: [5, 11]},
  {rule: 'no-raw-light', fixture: 'light', lines: [6, 7]},
  {rule: 'no-raw-canvas', fixture: 'canvas', lines: [2, 4, 7]},
];

for (const c of cases) {
  test(`${c.rule} trips on ${c.fixture}.trips.tsx`, () => {
    const found = lintFixture(`${c.fixture}.trips.tsx`);
    assert.deepEqual(
      found.map((f) => [f.rule, f.line]),
      c.lines.map((l) => [c.rule, l]),
    );
    for (const f of found) assert.match(f.message, /Stage3D|look3d/, 'each finding names the stack replacement');
  });
  test(`${c.rule} stays quiet on ${c.fixture}.clean.tsx`, () => {
    assert.deepEqual(lintFixture(`${c.fixture}.clean.tsx`), []);
  });
}
