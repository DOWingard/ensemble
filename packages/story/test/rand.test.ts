// Deterministic randomness: pinned hashes, repeatable generators, noise in range.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fbm2, hash, noise1, noise2, rand, randRange, rng} from '../src/engine/rand';

test('hash gives the pinned values of the original engine', () => {
  assert.equal(hash('paper'), 1836061371);
  assert.equal(hash('grain-fine'), 2828640053);
  assert.equal(hash(''), 535972289);
  assert.equal(hash(42), 959369229);
});

test('rng repeats for a seed, stays in [0, 1) and differs between seeds', () => {
  const a = rng('seed');
  assert.deepEqual([a(), a(), a()], [0.4444721471518278, 0.11638715351000428, 0.5367899255361408]);
  const x = rng('one');
  const y = rng('one');
  const z = rng('two');
  const xs = Array.from({length: 500}, () => x());
  const ys = Array.from({length: 500}, () => y());
  const zs = Array.from({length: 500}, () => z());
  assert.deepEqual(xs, ys);
  assert.notDeepEqual(xs, zs);
  for (const v of [...xs, ...zs]) assert.ok(v >= 0 && v < 1, `${v} out of range`);
});

test('rand and randRange are pure functions of the key', () => {
  assert.equal(rand('k'), 0.3539038884919137);
  assert.equal(rand('k'), rand('k'));
  for (let i = 0; i < 200; i++) {
    const v = randRange(`r${i}`, -2, 3);
    assert.ok(v >= -2 && v < 3);
  }
});

test('noise repeats and stays in [-1, 1]', () => {
  assert.equal(noise1(1.5, 'a'), 0.04706324893049896);
  assert.equal(noise2(0.3, 0.7, 'b'), -0.18274821495804183);
  assert.equal(fbm2(0.3, 0.7, 'c'), -0.08669377266820263);
  for (let i = 0; i < 400; i++) {
    const x = i * 0.137 - 20;
    const y = i * 0.071 - 9;
    for (const v of [noise1(x, 's'), noise2(x, y, 's'), fbm2(x, y, 's')]) assert.ok(v >= -1 && v <= 1, `${v} out of range`);
    assert.equal(noise2(x, y, 7), noise2(x, y, 7));
  }
});
