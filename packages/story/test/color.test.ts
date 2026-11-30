// Colour helpers: hex round trip, mixing, and shade toward the look's end points.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {alpha, hex, hsl, mix, rgb, shade} from '../src/engine/color';
import {useNeutralLook} from './helpers';

test('rgb and hex round trip, short hex expands', () => {
  for (const c of ['#000000', '#ffffff', '#14161a', '#c9837f']) assert.equal(hex(rgb(c)), c);
  assert.deepEqual(rgb('#abc'), [0xaa, 0xbb, 0xcc]);
  assert.equal(hex([300, -4, 127.6]), '#ff0080');
});

test('mix end points and midpoint', () => {
  assert.equal(mix('#000000', '#ffffff', 0), '#000000');
  assert.equal(mix('#000000', '#ffffff', 1), '#ffffff');
  assert.equal(mix('#000000', '#fefefe', 0.5), '#7f7f7f');
});

test('shade moves toward the look shade end points', () => {
  const look = useNeutralLook();
  const c = '#8c9099';
  assert.equal(shade(c, 0), c);
  assert.equal(shade(c, -1), look.shade.dark);
  assert.equal(shade(c, 1), look.shade.light);
  assert.equal(shade(c, -5), look.shade.dark);
  assert.equal(shade(c, -0.5), mix(c, look.shade.dark, 0.5));
});

test('alpha and hsl', () => {
  assert.equal(alpha('#102030', 0.5), 'rgba(16,32,48,0.5)');
  assert.equal(hsl(0, 1, 0.5), '#ff0000');
  assert.equal(hsl(120, 1, 0.5), '#00ff00');
  assert.equal(hsl(0, 0, 1), '#ffffff');
});
