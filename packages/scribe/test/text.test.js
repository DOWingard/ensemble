import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clip, diffRange, editSummary, lineCol, shiftRange, skillRefs, wordCount } from '../public/js/text.js';

test('diffRange finds the one changed region', () => {
  assert.deepEqual(diffRange('abcdef', 'abXYef'), { start: 2, endA: 4, endB: 4 });
  assert.deepEqual(diffRange('abc', 'abc'), { start: 3, endA: 3, endB: 3 });
  assert.deepEqual(diffRange('abc', 'abcde'), { start: 3, endA: 3, endB: 5 });
  // A repeated letter: the common suffix never overlaps the common prefix.
  assert.deepEqual(diffRange('aa', 'aaa'), { start: 2, endA: 2, endB: 3 });
});

test('lineCol is 1-based and clamps', () => {
  assert.deepEqual(lineCol('ab\ncd', 0), { line: 1, column: 1 });
  assert.deepEqual(lineCol('ab\ncd', 3), { line: 2, column: 1 });
  assert.deepEqual(lineCol('ab\ncd', 99), { line: 2, column: 3 });
});

test('wordCount and clip', () => {
  assert.equal(wordCount("It's 3 o’clock — well-known fact."), 5);
  assert.equal(wordCount('  '), 0);
  assert.equal(clip('abcdef', 4), 'abc…');
  assert.equal(clip('abc', 4), 'abc');
});

test('shiftRange: changes before, after and inside a range', () => {
  const before = 'one two three';
  const sel = { start: 4, end: 7 }; // "two"
  assert.deepEqual(shiftRange(sel, before, 'ONE! two three'), { start: 5, end: 8 }, 'an insert before moves it');
  assert.deepEqual(shiftRange(sel, before, 'one two three four'), sel, 'an insert after leaves it');
  assert.deepEqual(shiftRange(sel, before, 'one twenty three'), { start: 4, end: 10 }, 'a change inside stretches it');
  assert.deepEqual(shiftRange({ start: 4, end: 4 }, before, 'one '), { start: 4, end: 4 }, 'a cursor at a deletion stays');
  assert.deepEqual(shiftRange(sel, before, 'three'), { start: 0, end: 0 }, 'a range deleted around collapses');
});

test('editSummary names the lines of the change', () => {
  assert.deepEqual(editSummary('a\nb\nc', 'a\nB\nc'), { fromLine: 2, toLine: 2, removed: 1, added: 1 });
  assert.deepEqual(editSummary('a\nc', 'a\nb\nb2\nc'), { fromLine: 2, toLine: 3, removed: 0, added: 2 });
});

test('skillRefs: /name as a word of its own', () => {
  assert.deepEqual(skillRefs('Use /incredible-writing-skill, then (/language-filter). /End'), ['incredible-writing-skill', 'language-filter', 'End']);
  assert.deepEqual(skillRefs('Use /anthropic-skills:etsa-terra-script-writing. Then /tighten: the opening.'), ['anthropic-skills:etsa-terra-script-writing', 'tighten']);
  assert.deepEqual(skillRefs('/home/x and/or 1/2 http://a.b/c x/y /a/b'), []);
  assert.deepEqual(skillRefs('“/quoted” and\n/next-line'), ['quoted', 'next-line']);
});
