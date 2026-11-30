// Cast shards (how the cast stage splits its work) and the server-assembled index files.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {exportsOf, writeBarrel} from '../server/build/barrel';
import {castUnits, planCastShards, samePartition, SHARD_MAX_UNITS} from '../server/build/shards';
import {CAST_PAGE_SIZE} from '../shared/kernel';
import type {CastKind, Dimension, Treatment} from '../shared/types';

const treatment = (cast: [string, CastKind][], places: [string, Dimension][] = []) =>
  ({
    cast: cast.map(([id, kind]) => ({id, kind, description: id, meaning: id})),
    world: {setting: '', metaphor: '', rules: [], places: places.map(([id, dimension]) => ({id, dimension, description: id, meaning: id, extent: {x: 0, z: 0, w: 1, d: 1}, anchors: []}))},
  }) as unknown as Treatment;
const variants = (t: Treatment, both: string[] = []) => new Map(t.cast.map((c) => [c.id, new Set<Dimension>(both.includes(c.id) ? ['2d', '3d'] : ['2d'])]));

test('up to 16 units one writer builds everything', () => {
  const t = treatment(
    Array.from({length: 12}, (_, i) => [`m${i}`, i < 3 ? 'figure' : 'prop'] as [string, CastKind]),
    [['street', '2d']],
  );
  const v = variants(t, ['m0', 'm1', 'm2']);
  assert.equal(castUnits(t, v), 16);
  const plan = planCastShards(t, v);
  assert.equal(plan.length, 1);
  assert.equal(plan[0].pass, 'single');
  assert.deepEqual(plan[0].pages.map((p) => p.id), ['cast', 'cast-2', 'kernel-places']);
});

test('24 units: pass A (figures, crowds) and two shards; every member and place exactly once', () => {
  const cast: [string, CastKind][] = [
    ...Array.from({length: 6}, (_, i) => [`fig${i}`, 'figure'] as [string, CastKind]),
    ['crowd-a', 'crowd'],
    ['crowd-b', 'crowd'],
    ...Array.from({length: 14}, (_, i) => [`prop${i}`, 'prop'] as [string, CastKind]),
  ];
  const t = treatment(cast, [['downtown', '3d'], ['street', '2d']]);
  const v = variants(t);
  assert.equal(castUnits(t, v), 24);
  const plan = planCastShards(t, v);
  assert.deepEqual(plan.map((s) => s.id), ['a', 'b1', 'b2']);
  assert.deepEqual(plan[0].members, cast.slice(0, 8).map(([id]) => id));
  assert.deepEqual(plan.flatMap((s) => s.members).sort(), cast.map(([id]) => id).sort());
  assert.deepEqual(plan.flatMap((s) => s.places).sort(), ['downtown', 'street']);
  for (const s of plan) {
    assert.ok(s.units <= SHARD_MAX_UNITS, `${s.id}: ${s.units} units`);
    assert.ok(s.members.length <= CAST_PAGE_SIZE);
  }
  const pages = plan.flatMap((s) => s.pages.map((p) => p.id));
  assert.deepEqual(pages, ['cast', 'cast-2', 'cast-3', 'kernel-places']);
  assert.equal(new Set(pages).size, pages.length, 'each page has one owner');
  assert.equal(plan.filter((s) => s.pages.some((p) => p.id === 'kernel-places')).length, 1);
  assert.ok(samePartition(plan, planCastShards(t, v)));
});

test('2-unit members pack into the minimum number of shards', () => {
  const cast: [string, CastKind][] = [['hero', 'figure'], ...Array.from({length: 9}, (_, i) => [`p${i}`, 'prop'] as [string, CastKind])];
  const t = treatment(cast);
  const v = variants(t, cast.map(([id]) => id));
  const plan = planCastShards(t, v);
  assert.equal(castUnits(t, v), 20);
  assert.deepEqual(plan.map((s) => s.units), [2, 10, 8]);
});

test('exportsOf: named values and types with their doc comments; default and export * reported', () => {
  const {entries, skipped} = exportsOf(
    'founder.tsx',
    `/** The founder. Props: x, y. */
export const Founder = () => null;
export interface FounderProps { x: number }
export type Pose = 'stand';
const helper = 1;
/** Shared pair. */
export {helper as Helper};
export * from './other';
export default Founder;
`,
  );
  assert.deepEqual(
    entries.map((e) => [e.name, e.type, e.doc.length > 0]),
    [
      ['Founder', false, true],
      ['FounderProps', true, false],
      ['Pose', true, false],
      ['Helper', false, true],
    ],
  );
  assert.equal(skipped.length, 2);
});

test('writeBarrel re-exports every file, keeps the first of a duplicate name, and type-only names as types', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-barrel-'));
  try {
    const cast = path.join(dir, 'shared/cast');
    fs.mkdirSync(cast, {recursive: true});
    fs.writeFileSync(path.join(cast, 'a.tsx'), '/** A thing. */\nexport const A = 1;\nexport type AProps = {x: number};\n');
    fs.writeFileSync(path.join(cast, 'b.3d.tsx'), '/** B in 3D. */\nexport const B3D = 2;\nexport const A = 3;\n');
    fs.writeFileSync(path.join(cast, 'index.ts'), '// stale\n');
    const r = writeBarrel(dir, 'shared/cast');
    assert.deepEqual(r.names, ['A', 'AProps', 'B3D']);
    assert.deepEqual(r.duplicates, [{name: 'A', files: ['a.tsx', 'b.3d.tsx']}]);
    const src = fs.readFileSync(path.join(cast, 'index.ts'), 'utf8');
    assert.match(src, /\/\*\* A thing\. \*\/\nexport \{A\} from '\.\/a';/);
    assert.match(src, /export type \{AProps\} from '\.\/a';/);
    assert.match(src, /export \{B3D\} from '\.\/b\.3d';/);
    assert.doesNotMatch(src, /stale/);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
