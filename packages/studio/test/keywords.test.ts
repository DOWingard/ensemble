// Keywords bound to stacks: a keyword file may name the stacks its instruction needs, and it then
// exists only where the channel allows every one of them (the menu leaves it out, a `/name` in a
// message is reported as unknown). The shipped keyword files are read as they are.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'keywords-test-'));
const shipped = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'keywords');
const dir = path.join(sandbox, 'keywords');
fs.cpSync(shipped, dir, {recursive: true});
process.env.STUDIO_KEYWORDS_DIR = dir;
process.env.STUDIO_PROJECTS_DIR = path.join(sandbox, 'projects');
process.env.STUDIO_LOG_LEVEL ??= 'error';

const {listKeywords, loadKeywords, parseKeywordFile, resolveKeywords} = await import('../server/keywords');
const {STACK_IDS} = await import('../shared/stacks');

test.after(() => fs.rmSync(sandbox, {recursive: true, force: true}));

const file = (name: string, extra: string) => `---\nname: ${name}\ndescription: A keyword\n${extra}---\nDo the thing.\n`;
const names = (stacks?: readonly ('math' | 'story')[]) => listKeywords(stacks).map((k) => k.name).sort();

test('the stacks line is parsed into the registry\'s order; without it a keyword is bound to no stack', () => {
  const bound = parseKeywordFile('/k/both.md', file('both', 'stacks: story, math\n'));
  assert.ok(bound.ok);
  assert.deepEqual(bound.def.stacks, ['math', 'story']);
  const spaced = parseKeywordFile('/k/one.md', file('one', 'stacks: [story]\n'));
  assert.ok(spaced.ok);
  assert.deepEqual(spaced.def.stacks, ['story']);
  const free = parseKeywordFile('/k/free.md', file('free', ''));
  assert.ok(free.ok);
  assert.equal('stacks' in free.def, false);
});

test('a stacks line that names no known stack, or an unknown one, refuses the file with the list of stacks', () => {
  for (const text of ['clay', 'math, clay', 'explainer', '']) {
    const r = parseKeywordFile('/k/bad.md', file('bad', `stacks: ${text}\n`));
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.error, `stacks must list some of ${STACK_IDS.join(', ')} (got "${text}")`);
  }
});

test('the shipped keywords: the four math ones need that stack, /math and /story need both', () => {
  loadKeywords();
  const all = Object.fromEntries(listKeywords().map((k) => [k.name, k.stacks]));
  assert.deepEqual(Object.keys(all).sort(), ['2d', '3d', 'audiofx', 'graphic', 'math', 'mathematical', 'story']);
  for (const n of ['2d', '3d', 'graphic', 'mathematical']) assert.deepEqual(all[n], ['math'], n);
  assert.deepEqual(all.math, ['math', 'story']);
  assert.deepEqual(all.story, ['math', 'story']);
});

test('the menu lists a keyword only for a channel that allows every stack it names', () => {
  loadKeywords();
  assert.deepEqual(names(['math']), ['2d', '3d', 'audiofx', 'graphic', 'mathematical'], 'an explainer channel has no keyword to change stack');
  assert.deepEqual(names(['math', 'story']), ['2d', '3d', 'audiofx', 'graphic', 'math', 'mathematical', 'story']);
  assert.deepEqual(names(['story']), ['audiofx'], 'a story-only channel has only the keywords bound to no stack');
  assert.equal(names().length, 7, 'no channel given: nothing is filtered');
  fs.writeFileSync(path.join(dir, 'free.md'), file('free', ''));
  loadKeywords();
  assert.deepEqual(names(['story']), ['audiofx', 'free'], 'a keyword bound to no stack is everywhere');
  fs.rmSync(path.join(dir, 'free.md'));
  loadKeywords();
});

test('a keyword the channel does not have is reported as unknown when a message uses it', () => {
  loadKeywords();
  const explainerOnly = resolveKeywords('make it /story and /graphic', 'chat', {}, ['math']);
  assert.deepEqual(explainerOnly.used, ['graphic']);
  assert.deepEqual(explainerOnly.unknown, ['story']);
  assert.match(explainerOnly.blocks, /<keyword name="graphic">/);
  assert.doesNotMatch(explainerOnly.blocks, /name="story"/);
  const both = resolveKeywords('make it /story and /graphic', 'chat', {}, ['math', 'story']);
  assert.deepEqual(both.used, ['story', 'graphic']);
  assert.deepEqual(both.unknown, []);
  const unfiltered = resolveKeywords('/story', 'chat');
  assert.deepEqual(unfiltered.used, ['story'], 'no channel given: nothing is filtered');
});

test('a file with an invalid stacks line is skipped and the rest of the folder still loads', () => {
  fs.writeFileSync(path.join(dir, 'broken.md'), file('broken', 'stacks: clay\n'));
  loadKeywords();
  assert.ok(!names().includes('broken'));
  assert.equal(names().length, 7);
  fs.rmSync(path.join(dir, 'broken.md'));
  loadKeywords();
});
