// The scene header has one parser: the library sync, the contract check, render bundles, clip
// hashes and the build read line 1 of a scene file the same way, and the agent CLI (which cannot
// import it) follows the same rules.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {parseSceneHeader} from '../shared/sceneHeader';
import {DEFAULT_STACK, STACK_IDS, parseStackAttr} from '../shared/stacks';

// CONFIG reads the projects folder at import time, so it is set before the modules load.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-header-'));
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
const sources = await import('../server/render/sources');
const scaffold = await import('../server/build/scaffold');
const store = await import('../server/projects/store');
const {stackOfFile, stackOfScene} = await import('../server/stacks');

const ok = (src: string) => {
  const h = parseSceneHeader(src);
  assert.ok(h.ok, `expected a valid header: ${src.split('\n')[0]} (${h.ok ? '' : h.error})`);
  return h;
};
const fails = (src: string, re: RegExp) => {
  const h = parseSceneHeader(src);
  assert.ok(!h.ok, `expected an invalid header: ${src.split('\n')[0]}`);
  assert.match(h.error, re);
};

test('a header without stack= is on the default stack', () => {
  const h = ok('// @scene beat=3 title="The offer"\nexport default function A() {}\n');
  assert.deepEqual(h.header, {beat: 3, title: 'The offer', frameless: false, stack: DEFAULT_STACK});
  assert.equal(h.stackGiven, false);
  assert.equal(DEFAULT_STACK, 'math');
});

test('stack=math names the stack', () => {
  const h = ok('// @scene beat=0 title="One" stack=math');
  assert.equal(h.header.stack, 'math');
  assert.equal(h.stackGiven, true);
});

test('an unknown stack is rejected with the registry list', () => {
  fails('// @scene beat=0 title="One" stack=watercolour', new RegExp(`^@scene stack must be one of ${STACK_IDS.join(', ')}, got "watercolour"$`));
  const r = parseStackAttr('watercolour');
  assert.ok(!r.ok);
  assert.ok(STACK_IDS.every((id) => r.error.includes(id)));
  assert.deepEqual(parseStackAttr(undefined), {ok: true, stack: DEFAULT_STACK});
});

test('stack and frameless together, in any order', () => {
  const a = ok('// @scene beat=2 title="Two" stack=math frameless=true');
  const b = ok('// @scene frameless=true stack=math title="Two" beat=2');
  assert.deepEqual(a.header, {beat: 2, title: 'Two', frameless: true, stack: 'math'});
  assert.deepEqual(b.header, a.header);
  assert.equal(ok('// @scene beat=2 title="Two" frameless=false').header.frameless, false);
});

test('byte-order mark, CRLF, surrounding whitespace, spaced attributes and escaped quotes', () => {
  assert.equal(ok('﻿// @scene beat=1 title="Bom"\r\nrest').header.title, 'Bom');
  assert.equal(ok('   //  @scene   beat = 4  title = "Spaced"  ').header.beat, 4);
  assert.equal(ok('// @scene beat=1 title="Say \\"when\\" \\\\ now"').header.title, 'Say "when" \\ now');
  assert.equal(ok('// @scene beat=1 title=Bare').header.title, 'Bare');
});

test('titles are trimmed and kept to 200 characters', () => {
  assert.equal(ok('// @scene beat=1 title="  padded  "').header.title, 'padded');
  assert.equal(ok(`// @scene beat=1 title="${'x'.repeat(260)}"`).header.title.length, 200);
});

test('invalid headers name what is wrong', () => {
  fails('export default function A() {}', /^missing @scene header: line 1 must be/);
  fails('\n// @scene beat=0 title="Second line"', /^missing @scene header/);
  fails('// @scene title="No beat"', /needs beat=<non-negative integer>/);
  fails('// @scene beat=-1 title="Negative"', /needs beat=<non-negative integer>/);
  fails('// @scene beat=1e1 title="Exponent"', /needs beat=<non-negative integer>/);
  fails('// @scene beat=1', /needs a non-empty title/);
  fails('// @scene beat=1 title="   "', /needs a non-empty title/);
  fails('// @scene beat=1 title="One" frameless=yes', /^@scene frameless must be true or false, got "yes"$/);
  fails('// @scene beat=1 title="One" framless=true', /^unknown @scene header attribute\(s\) framless: /);
});

// Inputs every reader must agree on; null = invalid.
const TABLE: [string, {beat: number; title: string; frameless: boolean; stack: string} | null][] = [
  ['// @scene beat=0 title="Plain"', {beat: 0, title: 'Plain', frameless: false, stack: 'math'}],
  ['// @scene beat=7 title="Framed" frameless=true', {beat: 7, title: 'Framed', frameless: true, stack: 'math'}],
  ['// @scene beat=7 title="Named" stack=math', {beat: 7, title: 'Named', frameless: false, stack: 'math'}],
  ['// @scene frameless=true stack=math beat=1 title="Order"', {beat: 1, title: 'Order', frameless: true, stack: 'math'}],
  ['﻿  // @scene beat = 2 title = "Spaced \\"quote\\""', {beat: 2, title: 'Spaced "quote"', frameless: false, stack: 'math'}],
  ['// @scene beat=1 title="Typo" framless=true', null],
  ['// @scene beat=x title="Bad beat"', null],
  ['// @scene beat=1', null],
  ['// @scene beat=1 title="Bad frame" frameless=1', null],
  ['import React from "react";', null],
];

test('the library sync, the build, the renderer and the CLI read headers alike', () => {
  const cliSource = fs.readFileSync(fileURLToPath(new URL('../bin/studio.mjs', import.meta.url)), 'utf8');
  const block = /^const parseHeader = \(src\) => \{\n[\s\S]*?\n\};\n/m.exec(cliSource);
  assert.ok(block, 'bin/studio.mjs defines parseHeader');
  const cliParse = new Function(`${block[0]}\nreturn parseHeader;`)() as (src: string) => {beat: number; title: string; frameless: boolean; stack: string} | null;
  for (const [line, want] of TABLE) {
    const src = `${line}\nexport default function S() {\n  return null;\n}\n`;
    const shared = parseSceneHeader(src);
    assert.deepEqual(shared.ok ? shared.header : null, want, `shared: ${line}`);
    const viaSources = sources.parseSceneHeader(src);
    assert.deepEqual(viaSources.ok ? viaSources.header : null, want, `render/sources: ${line}`);
    assert.deepEqual(scaffold.parseSceneHeader(src), want, `build/scaffold: ${line}`);
    const viaStore = store.parseSceneHeader(src);
    assert.deepEqual(viaStore.ok ? {beat: viaStore.beat, title: viaStore.title, frameless: viaStore.frameless, stack: viaStore.stack} : null, want, `projects/store: ${line}`);
    assert.deepEqual(cliParse(src), want, `bin/studio.mjs: ${line}`);
  }
});

test('the stack of a project file', () => {
  assert.equal(stackOfFile('scenes/s01.tsx'), 'math');
  assert.equal(stackOfFile('scenes/s01.tsx', {stack: 'math'}), 'math');
  assert.equal(stackOfFile('scenes/s01.tsx', null), DEFAULT_STACK);
  assert.equal(stackOfFile('shared/world/city.ts'), 'math');
  assert.equal(stackOfFile(path.join('shared', 'util.ts')), 'math');
  const dir = path.join(root, 'projects', 'stack-of-scene');
  fs.mkdirSync(path.join(dir, 'scenes'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'scenes', 's01.tsx'), '// @scene beat=0 title="One" stack=math\n');
  fs.writeFileSync(path.join(dir, 'scenes', 's02.tsx'), '// @scene beat=0 title="Broken" stack=nosuch\n');
  assert.equal(stackOfScene(dir, 's01'), 'math');
  assert.equal(stackOfScene(dir, 's02'), DEFAULT_STACK, 'an invalid header falls back to the default stack');
  assert.equal(stackOfScene(dir, 's99'), DEFAULT_STACK, 'a missing scene falls back to the default stack');
});

test.after(() => fs.rmSync(root, {recursive: true, force: true}));
