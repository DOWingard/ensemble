import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// The page imports the effects package as ../fx/<file> (served at /fx/); under Node that path is
// the package's source folder beside this one.
const PAGE_FX = new URL('../public/fx/', import.meta.url).href;
const FX_SRC = new URL('../../fx/src/', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if ((specifier.startsWith('.') || specifier.startsWith('/')) && context.parentURL) {
      const url = new URL(specifier, context.parentURL).href;
      if (url.startsWith(PAGE_FX)) return { url: FX_SRC + url.slice(PAGE_FX.length), shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const M = await import('../public/js/mix.js');
const fx = await import('../../fx/src/gain.js');

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('the taper: 0 dB at the top, -24 dB at a quarter, -inf at the bottom', () => {
  assert.equal(M.posToDb(1), 0);
  assert.equal(M.posToDb(0.25), -24);
  near(M.posToDb(0.001), -71.808);
  assert.equal(M.posToDb(0), -Infinity);
  assert.equal(M.posToDb(-1), -Infinity);
  assert.equal(M.posToDb(2), 0);
  assert.equal(M.posToGain(1), 1, '0 dB is exactly 1');
  assert.equal(M.posToGain(0), 0);
});

test('the fader never goes down as it moves up, and a stored gain never drifts', () => {
  let last = -1;
  for (let s = 0; s <= M.FADER_STEPS; s++) {
    const g = M.stepToGain(s);
    assert.ok(g >= last, `step ${s}`);
    last = g;
    // A stored gain is a whole tenth of a dB, about three steps apart at the top: the knob comes
    // back within two steps, and setting it there again stores the very same gain.
    assert.ok(Math.abs(M.gainToStep(g) - s) <= 2, `step ${s} came back as ${M.gainToStep(g)}`);
    assert.equal(M.stepToGain(M.gainToStep(g)), g, `step ${s} drifts`);
    if (s > 0) {
      const tenth = M.gainToDb(g) * 10;
      near(tenth, Math.round(tenth), 1e-6);
    }
  }
  assert.equal(M.gainToPos(0), 0);
  assert.equal(M.gainToPos(1), 1);
  assert.equal(M.dbToPos(-200), 1 / M.FADER_STEPS, 'a level below the floor sits on the lowest step above 0');
  assert.equal(M.dbToPos(6), 1);
});

test('dB conversions and the read-out are the effects package ones', () => {
  assert.equal(M.dbToGain, fx.dbToGain);
  assert.equal(M.gainToDb, fx.gainToDb);
  assert.equal(M.formatDb(0), '−∞ dB');
  assert.equal(M.formatDb(1), '0.0 dB');
  assert.equal(M.formatDb(M.dbToGain(-6.3)), '−6.3 dB');
  assert.equal(M.formatDb(M.dbToGain(-0.04)), '0.0 dB', 'no minus zero');
  assert.equal(M.round1(-0.04), 0);
  assert.ok(!Object.is(M.round1(-0.04), -0));
  assert.equal(M.round1(-6.25), -6.2);
});

test('typed levels', () => {
  const cases = [['-12', -12], ['-12 dB', -12], ['−6.5dB', -6.5], [' 0 ', 0], ['3', 0], ['-inf', -Infinity], ['-∞', -Infinity], ['−∞ dB', -Infinity], ['inf', -Infinity], ['-300', -144], ['.5', 0], ['-.5', -0.5]];
  for (const [text, db] of cases) assert.equal(M.parseDb(text), db, text);
  for (const bad of ['', 'loud', '-12x', '1e3', '--3', null, 7]) assert.equal(M.parseDb(bad), null, String(bad));
});

test('offline trim is the aligned channels plus the master chain, in whole samples', () => {
  assert.equal(M.trimOf(240, 0.17), 240);
  assert.equal(M.trimOf(240, 0.6), 241);
  assert.equal(M.trimOf(0), 0);
  assert.equal(M.trimOf(-3, Number.NaN), 0);
});
