// Keyframe tracks: values before, at, between and after keys; tweening versus switching; eases.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {EASE, Track} from '../src/engine/anim';

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('a number track holds its initial value before the first key and the last value after it', () => {
  const tr = new Track<number>(0).set(1, 10, 2, 'linear');
  assert.equal(tr.at(0), 0);
  assert.equal(tr.at(0.999), 0);
  assert.equal(tr.at(1), 0);
  close(tr.at(2), 5);
  assert.equal(tr.at(3), 10);
  assert.equal(tr.at(100), 10);
});

test('each key starts from the value earlier keys give at its start', () => {
  const tr = new Track<number>(0).set(0, 10, 2, 'linear').set(1, 0, 1, 'linear');
  // At t = 1 the first key is halfway (5); the second key travels from 5 to 0.
  close(tr.at(1.5), 2.5);
  assert.equal(tr.at(2), 0);
});

test('every ease bends the middle of a tween', () => {
  for (const name of Object.keys(EASE) as (keyof typeof EASE)[]) {
    const tr = new Track<number>(0).set(0, 1, 1, name);
    close(tr.at(0.5), EASE[name](0.5));
  }
  const custom = new Track<number>(0).set(0, 4, 1, (u) => u * u);
  close(custom.at(0.5), 1);
});

test('number arrays tween element by element', () => {
  const tr = new Track<number[]>([0, 0, 0]).set(0, [2, 4, 6], 2, 'linear');
  assert.deepEqual(tr.at(1), [1, 2, 3]);
  assert.deepEqual(tr.at(5), [2, 4, 6]);
});

test('strings and booleans switch at the key time', () => {
  const s = new Track<string>('X').set(1, 'A', 0.5);
  assert.equal(s.at(0.99), 'X');
  assert.equal(s.at(1), 'A');
  assert.equal(s.at(1.2), 'A');
  const b = new Track<boolean>(true).set(2, false);
  assert.equal(b.at(1.99), true);
  assert.equal(b.at(2), false);
});

test('a zero-length key is a cut', () => {
  const tr = new Track<number>(1).set(2, 9);
  assert.equal(tr.at(1.999), 1);
  assert.equal(tr.at(2), 9);
});

test('end and empty', () => {
  const tr = new Track<number>(0);
  assert.equal(tr.empty, true);
  assert.equal(tr.end, 0);
  tr.set(3, 1, 2).set(1, 2, 0.5);
  assert.equal(tr.empty, false);
  assert.equal(tr.end, 5);
});

test('every ease maps 0 to 0 and 1 to 1', () => {
  for (const [name, f] of Object.entries(EASE)) {
    close(f(0), 0, 1e-6);
    close(f(1), 1, 1e-2);
    assert.ok(Number.isFinite(f(0.5)), name);
  }
});
