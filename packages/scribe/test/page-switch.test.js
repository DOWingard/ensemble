import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSwitch } from '../public/js/switch.js';

/** A switch whose reloads are counted and whose timer is run by hand. */
const make = () => {
  const timers = [];
  const seen = { reloads: 0 };
  const sw = createSwitch({ reload: () => seen.reloads++, delayMs: 150, schedule: (fn, ms) => timers.push({ fn, ms }) });
  return { sw, seen, timers, run: () => timers.splice(0).forEach((t) => t.fn()) };
};

test('a page that holds for a request still loads again once the server answered', () => {
  const { sw, seen, timers, run } = make();
  assert.equal(sw.active, false);
  // What every action that changes the open script does: hold, ask the server, reload.
  sw.hold();
  assert.equal(sw.active, true);
  assert.equal(sw.reload(), true);
  assert.deepEqual(timers.map((t) => t.ms), [150]);
  assert.equal(seen.reloads, 0, 'the answer of the request reaches its caller first');
  run();
  assert.equal(seen.reloads, 1);
});

test('the page loads again once, however many ask', () => {
  const { sw, seen, timers, run } = make();
  assert.equal(sw.reload(), true);
  assert.equal(sw.reload(), false);
  sw.hold();
  assert.equal(sw.reload(), false);
  assert.equal(timers.length, 1);
  run();
  assert.equal(seen.reloads, 1);
});

test('a failed request lets go of the hold, and the page can still be told to load again', () => {
  const { sw, seen, run } = make();
  sw.hold();
  sw.release();
  assert.equal(sw.active, false);
  assert.equal(sw.reload(), true);
  run();
  assert.equal(seen.reloads, 1);
});

test('nothing is sent any more once the page is about to load again, whatever is released', () => {
  const { sw } = make();
  sw.reload();
  assert.equal(sw.active, true);
  sw.release();
  assert.equal(sw.active, true);
});
