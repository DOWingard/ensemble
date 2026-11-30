import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dbToGain, gainToDb, faderToGain, gainToFader, formatGainDb, FADER_TAU } from '../src/gain.js';

test('dB and linear gain: -inf is 0, and back', () => {
  assert.equal(dbToGain(-Infinity), 0);
  assert.equal(dbToGain(null), 0);
  assert.equal(dbToGain(NaN), 0);
  assert.equal(dbToGain(0), 1);
  assert.equal(gainToDb(0), -Infinity);
  assert.equal(gainToDb(-1), -Infinity);
  assert.equal(gainToDb(NaN), -Infinity);
  assert.equal(gainToDb(1), 0);
  for (const db of [-96, -60, -12.5, -6, -0.1, 0, 3, 12]) assert.ok(Math.abs(gainToDb(dbToGain(db)) - db) < 1e-12, `${db} dB`);
  for (const g of [1e-6, 0.001, 0.25, 0.5, 1, 2]) assert.ok(Math.abs(dbToGain(gainToDb(g)) - g) < 1e-12 * Math.max(1, g), `${g}`);
});

test('the fader taper is p squared: half way is -12 dB, the bottom is silence', () => {
  assert.equal(faderToGain(0.5), 0.25);
  assert.ok(Math.abs(gainToDb(faderToGain(0.5)) - -12.0412) < 1e-4);
  assert.equal(faderToGain(0), 0);
  assert.equal(faderToGain(1), 1);
  assert.equal(faderToGain(2), 1, 'clamped');
  assert.equal(faderToGain(-1), 0, 'clamped');
  assert.equal(faderToGain(NaN), 0);
  assert.equal(gainToFader(0.25), 0.5);
  assert.equal(gainToFader(4), 1);
  assert.equal(gainToFader(0), 0);
  for (const p of [0, 0.1, 0.33, 0.5, 0.9, 1]) assert.ok(Math.abs(gainToFader(faderToGain(p)) - p) < 1e-12);
});

test('fader labels use a typographic minus and show silence as -inf', () => {
  assert.equal(formatGainDb(0), '−∞ dB');
  assert.equal(formatGainDb(-0.5), '−∞ dB');
  assert.equal(formatGainDb(1), '0.0 dB');
  assert.equal(formatGainDb(dbToGain(-0.04)), '0.0 dB');
  assert.equal(formatGainDb(0.5), '−6.0 dB');
  assert.equal(formatGainDb(dbToGain(-23.46)), '−23.5 dB');
  assert.equal(formatGainDb(2), '6.0 dB');
  assert.ok(!formatGainDb(0.5).includes('-'), 'no hyphen-minus');
});

test('the fader time constant is 20 ms', () => {
  assert.equal(FADER_TAU, 0.02);
});
