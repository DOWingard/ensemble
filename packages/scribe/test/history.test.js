import assert from 'node:assert/strict';
import { test } from 'node:test';
import { History } from '../public/js/history.js';

test('typing coalesces until a pause or a word break', () => {
  const h = new History();
  h.reset('', 0);
  h.record('a', 1, 1, 'type', 'a', 1000);
  h.record('ab', 2, 2, 'type', 'b', 1200);
  h.record('ab ', 3, 3, 'type', ' ', 1300);
  h.record('ab c', 4, 4, 'type', 'c', 1400);
  h.record('ab cd', 5, 5, 'type', 'd', 5000); // after a pause
  assert.equal(h.undo().text, 'ab c');
  assert.equal(h.undo().text, 'ab ');
  assert.equal(h.undo().text, '');
  assert.equal(h.undo(), null);
  assert.equal(h.redo().text, 'ab ');
});

test('changes from elsewhere are steps of their own, and a new change drops the redo branch', () => {
  const h = new History();
  h.reset('x', 1);
  h.record('xy', 2, 2, 'type', 'y', 1000);
  h.record('xy AGENT', 2, 2, 'agent', '', 1100);
  h.record('xy AGENTz', 9, 9, 'type', 'z', 1200);
  assert.equal(h.undo().text, 'xy AGENT');
  assert.equal(h.undo().text, 'xy');
  h.record('xyq', 3, 3, 'paste', 'q', 1300);
  assert.equal(h.canRedo(), false);
  assert.equal(h.undo().text, 'xy');
});

test('an unchanged text only moves the selection; the history is bounded', () => {
  const h = new History(3);
  h.reset('a', 0);
  h.record('a', 1, 1, 'type', '', 1);
  assert.equal(h.canUndo(), false);
  assert.equal(h.current.selStart, 1);
  for (const t of ['b', 'c', 'd', 'e']) h.record(t, 1, 1, 'paste', t, 10);
  assert.equal(h.states.length, 3);
  assert.equal(h.undo().text, 'd');
  assert.equal(h.undo().text, 'c');
  assert.equal(h.undo(), null);
});
