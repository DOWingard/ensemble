// A character, prop or set is copied between videos on its own, so its files must be
// self-contained: what the cast-portable rule accepts and reports, and what the version of an
// entry depends on.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {verseSandbox} from './fixtures/verse';

// The configuration is read when the server modules load, so the sandbox is set up first.
const box = verseSandbox('portable-test');
const {identityDiagnostics, importFactsOf, importsShared, portableDiagnostics} = await import('../server/check');
const {closureOf, diskTree, mathAllowed, memberClosure, placeClosure, versionOf} = await import('../server/build/closure');
const {entryClosure, mathAdapter} = await import('../server/verse/adapters');

test.after(() => box.cleanup());

let n = 0;
const project = (files: Record<string, string>) => {
  const dir = path.join(box.root, `p${++n}`);
  for (const [rel, src] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), {recursive: true});
    fs.writeFileSync(path.join(dir, rel), src);
  }
  return dir;
};
const write = (dir: string, rel: string, src: string) => fs.writeFileSync(path.join(dir, rel), src);
const comp = (name: string, imports = '') => `${imports}export const ${name} = () => null;\n`;

const BASE = {
  'shared/palette.ts': "export const FOUNDER = '#123456';\n",
  'shared/ui.tsx': comp('Label'),
  'scenes/s01.tsx': '// @scene beat=0 title="One"\nexport default function One() {\n  return null;\n}\n',
  'shared/cast/util.tsx': 'export const HEIGHT = 300;\n',
  'shared/cast/shop.tsx': comp('Shop'),
  'shared/cast/founder.look.ts': 'export const COAT = 1;\n',
};

test('cast-portable reports the palette, the helpers and a scene, each once, with the rule name', async () => {
  const dir = project({
    ...BASE,
    'shared/cast/founder.tsx': comp('Founder', "import React from 'react';\nimport {C} from '@stack/style';\nimport {COAT} from './founder.look';\nimport {FOUNDER} from '../palette';\nimport {Label} from '../ui';\nimport One from '../../scenes/s01';\n"),
  });
  const found = await portableDiagnostics(dir, 'shared/cast/founder.tsx');
  assert.deepEqual(found.map((d) => d.line), [4, 5, 6], 'the three imports that belong to one video, and none of the others');
  assert.ok(found.every((d) => d.rule === 'cast-portable' && d.file === 'shared/cast/founder.tsx'));
  assert.match(found[0].message, /"\.\.\/palette" belongs to this video/);
  assert.match(found[0].message, /prop whose default is a style token/, 'the palette finding says what to do instead');
  assert.match(found[1].message, /"\.\.\/ui"/);
  assert.match(found[2].message, /scenes\/s01/);
});

test('cast-portable accepts packages, the stack and the entry\'s own files', async () => {
  const dir = project({
    ...BASE,
    'shared/cast/founder.tsx': comp('Founder', "import React from 'react';\nimport {useCurrentFrame} from 'remotion';\nimport {C, W} from '@stack/style';\nimport {Figure} from '@stack/primitives/Figure';\nimport {COAT} from './founder.look';\n"),
    'shared/cast/founder.3d.tsx': comp('Founder3D', "import {Figure3D} from '@stack/three/Figure3D';\nimport {COAT} from './founder.look';\nimport type {Founder} from './founder';\n"),
  });
  assert.deepEqual(await portableDiagnostics(dir, 'shared/cast/founder.tsx'), []);
  assert.deepEqual(await portableDiagnostics(dir, 'shared/cast/founder.3d.tsx'), []);
  assert.deepEqual(await portableDiagnostics(dir, 'shared/cast/founder.look.ts'), []);
});

test('an entry imports neither another entry nor what the whole folder shares', async () => {
  const dir = project({
    ...BASE,
    'shared/cast/index.ts': "export {Shop} from './shop';\n",
    'shared/cast/founder.tsx': comp('Founder', "import {HEIGHT} from './util';\nimport {Shop} from './shop';\nimport {Shop as S} from './index';\nimport {SIGN} from './shop.sign';\nimport {GONE} from './founder.gone';\n"),
    'shared/cast/shop.sign.ts': 'export const SIGN = 1;\n',
  });
  const found = await portableDiagnostics(dir, 'shared/cast/founder.tsx');
  assert.deepEqual(found.map((d) => d.line), [1, 2, 3, 4], 'a file that does not exist is the type check\'s to report');
  assert.match(found[0].message, /"\.\/util" is shared by this video's whole folder and stays with this video/);
  assert.match(found[0].message, /\.\/founder\.<part>/, 'it names where the entry keeps what it needs');
  assert.match(found[1].message, /"\.\/shop" belongs to "shop", and "founder" is copied into other videos on its own/);
  assert.match(found[2].message, /"\.\/index" is shared by this video's whole folder/);
  assert.match(found[3].message, /belongs to "shop"/, 'another entry\'s helper is that entry\'s');
  // What belongs to no entry is not copied anywhere and may import what it likes.
  assert.deepEqual(await portableDiagnostics(dir, 'shared/cast/index.ts'), []);
  write(dir, 'shared/cast/util.tsx', "import {FOUNDER} from '../palette';\nexport const HEIGHT = 300;\n");
  assert.deepEqual(await portableDiagnostics(dir, 'shared/cast/util.tsx'), []);
  assert.deepEqual(await portableDiagnostics(dir, 'shared/ui.tsx'), [], 'the rule is about the folders the Channelverse keeps');
});

test('a place may import its own anchors, and nothing else of the video', async () => {
  const dir = project({
    ...BASE,
    'shared/world/street.anchors.ts': 'export const STREET = {extent: {x0: 0, x1: 1920, groundY: 900}};\n',
    'shared/world/plaza.anchors.ts': 'export const PLAZA = {extent: {x0: 0, x1: 1920, groundY: 900}};\n',
    'shared/world/street.tsx': comp('Street', "import {STREET} from './street.anchors';\n"),
    'shared/world/plaza.3d.tsx': comp('Plaza3D', "import {PLAZA} from './plaza.anchors';\nimport {STREET} from './street.anchors';\nimport {Shop} from '../cast/shop';\nimport {FOUNDER} from '../palette';\n"),
  });
  assert.deepEqual(await portableDiagnostics(dir, 'shared/world/street.tsx'), []);
  const found = await portableDiagnostics(dir, 'shared/world/plaza.3d.tsx');
  assert.deepEqual(found.map((d) => d.line), [2, 3, 4], 'another place\'s anchors, a cast member and the palette');
  assert.match(found[0].message, /belongs to "street", and "plaza" is copied/);
  assert.match(found[1].message, /belongs to "shop"/);
  assert.match(found[2].message, /belongs to this video/);
});

test('the rule is what a closure follows: what it reports is exactly what a copy would leave behind', async () => {
  const dir = project({
    ...BASE,
    'shared/cast/founder.tsx': comp('Founder', "import {COAT} from './founder.look';\nimport {HEIGHT} from './util';\nimport {Shop} from './shop';\n"),
  });
  const c = entryClosure(diskTree(dir), {id: 'founder', form: 'member', stack: 'math'});
  assert.deepEqual(c.files.map((f) => f.path), ['shared/cast/founder.look.ts', 'shared/cast/founder.tsx']);
  assert.deepEqual(c.outside, ['shared/cast/founder.tsx imports ./shop', 'shared/cast/founder.tsx imports ./util']);
  assert.deepEqual((await portableDiagnostics(dir, 'shared/cast/founder.tsx')).map((d) => d.line), [2, 3]);
  assert.equal(mathAdapter.allowed, mathAllowed);
});

test('an entry\'s version follows the files it is made of, and nothing else', () => {
  const dir = project({
    ...BASE,
    'shared/cast/founder.tsx': comp('Founder', "import {COAT} from './founder.look';\n"),
    'shared/cast/founder.3d.tsx': comp('Founder3D', "import {COAT} from './founder.look';\n"),
    'shared/cast/desk.tsx': comp('Desk'),
  });
  const tree = diskTree(dir);
  const before = memberClosure(tree, 'founder');
  assert.deepEqual(before.files.map((f) => f.path), ['shared/cast/founder.3d.tsx', 'shared/cast/founder.look.ts', 'shared/cast/founder.tsx']);
  assert.deepEqual(before.outside, []);
  assert.match(before.version, /^[0-9a-f]{64}$/);
  assert.equal(entryClosure(tree, {id: 'founder', form: 'member', stack: 'math'}).version, before.version);

  write(dir, 'shared/cast/desk.tsx', comp('Desk', '// repainted\n'));
  write(dir, 'shared/cast/util.tsx', 'export const HEIGHT = 320;\n');
  assert.equal(memberClosure(tree, 'founder').version, before.version, 'a cast file it is not made of leaves it alone');

  write(dir, 'shared/cast/founder.look.ts', 'export const COAT = 2;\n');
  const after = memberClosure(tree, 'founder');
  assert.notEqual(after.version, before.version, 'a helper of its own is part of what it is');
  assert.deepEqual(after.files.map((f) => f.path), before.files.map((f) => f.path));
});

test('the version does not depend on the order the files are met in', () => {
  const dir = project({
    ...BASE,
    'shared/cast/founder.tsx': comp('Founder', "import {COAT} from './founder.look';\nimport {POSE} from './founder.pose';\n"),
    'shared/cast/founder.3d.tsx': comp('Founder3D', "import {POSE} from './founder.pose';\nimport {COAT} from './founder.look';\n"),
    'shared/cast/founder.pose.ts': 'export const POSE = 1;\n',
  });
  const tree = diskTree(dir);
  const roots = ['shared/cast/founder.tsx', 'shared/cast/founder.3d.tsx'];
  const a = closureOf(tree, roots, mathAllowed);
  const b = closureOf(tree, [...roots].reverse(), mathAllowed);
  assert.equal(a.version, b.version);
  assert.equal(a.version, versionOf([...a.files]), 'it is the hash of the sorted (path, sha256) list');
});

test('a closure names what it cannot take along', () => {
  const dir = project({
    ...BASE,
    'shared/world/street.anchors.ts': 'export const STREET = {};\n',
    'shared/world/street.tsx': comp('Street', "import {STREET} from './street.anchors';\nimport {Shop} from '../cast/shop';\nimport {FOUNDER} from '../palette';\n"),
  });
  const c = placeClosure(diskTree(dir), {id: 'street', dimension: '2d'});
  assert.deepEqual(c.files.map((f) => f.path), ['shared/world/street.anchors.ts', 'shared/world/street.tsx']);
  assert.deepEqual(c.outside, ['shared/world/street.tsx imports ../cast/shop', 'shared/world/street.tsx imports ../palette']);
});

test('what a file imports is read from its syntax; a project with no build under way has nothing to compare with the Channelverse', async () => {
  const dir = project({
    ...BASE,
    'shared/world/street.tsx': comp('Street'),
    'shared/world/index.ts': "export {Street} from './street';\n",
    'scenes/s02.tsx': "// @scene beat=0 title=\"Two\"\nimport React from 'react';\nimport {Shop} from '../shared/cast/shop';\nimport {StreetWide} from '../shared/world/index';\nexport default function Two() {\n  return null;\n}\n",
  });
  const facts = await importFactsOf(path.join(dir, 'scenes/s02.tsx'));
  assert.deepEqual(facts.map((f) => [f.target === null ? null : path.relative(dir, f.target), f.names]), [[null, ['React']], ['shared/cast/shop.tsx', ['Shop']], ['shared/world/index.ts', ['StreetWide']]]);
  assert.equal(importsShared(dir, 'shared/cast', 'shop', facts), true);
  assert.equal(importsShared(dir, 'shared/world', 'street', facts), true, 'by name through the folder\'s index');
  assert.equal(importsShared(dir, 'shared/cast', 'founder', facts), false);
  assert.deepEqual(identityDiagnostics(dir), []);
});
