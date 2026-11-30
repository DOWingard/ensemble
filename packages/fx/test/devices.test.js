import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEVICES, deviceTypes, getDevice } from '../src/devices.js';
import { bursts, tone, maxAbsDiff } from './helpers/signals.js';
import { installWorkletEnv, registered } from './helpers/worklet-env.js';

const SR = 48000;
const TYPES = ['eq8', 'gate', 'glue', 'saturator', 'limiter'];

/** Parameters that make each device do audible work on the test signals. */
const BUSY = {
  eq8: { bands: [{ on: true, type: 'lc12', freq: 120, gain: 0, q: 0.7 }, { on: true, type: 'bell', freq: 900, gain: 9, q: 2 }, { on: true, type: 'highshelf', freq: 6000, gain: -6, q: 0.7 }] },
  gate: { threshold: -30, lookahead: 5, hold: 5, release: 40 },
  glue: { threshold: -30, ratio: 10, attack: 0.1, release: 'auto', makeup: 6, softClip: true },
  saturator: { curve: 'hard', drive: 18, bias: 30, colour: 40, mix: 80 },
  limiter: { gain: 9, ceiling: -3, release: 50, lookahead: 1 },
};

/** Run `x` (mono, as both channels) through a fresh DSP in blocks of `block` frames. */
function runBlocks(type, params, x, block) {
  const dsp = getDevice(type).createDsp(SR, params);
  const outL = new Float32Array(x.length);
  const outR = new Float32Array(x.length);
  for (let s = 0; s < x.length; s += block) {
    const n = Math.min(block, x.length - s);
    dsp.process(x.subarray(s, s + n), x.subarray(s, s + n), outL.subarray(s, s + n), outR.subarray(s, s + n), n);
  }
  return { outL, outR };
}

test('the registry holds the five devices in add-menu order with their names', () => {
  assert.deepEqual(deviceTypes(), TYPES);
  assert.deepEqual(TYPES.map((t) => getDevice(t).name), ['EQ 8', 'Gate', 'Glue Comp', 'Saturator', 'Limiter']);
  for (const t of TYPES) assert.equal(DEVICES[t].type, t);
  assert.ok(Object.isFrozen(DEVICES));
});

test('names inherited from Object are not devices', () => {
  for (const bad of ['constructor', 'toString', '__proto__', 'hasOwnProperty', '', 'group', 5, null, undefined, {}]) assert.equal(getDevice(bad), null, String(bad));
});

for (const type of TYPES) {
  const d = getDevice(type);

  test(`${type}: defaults survive JSON and are a fixed point of the sanitiser`, () => {
    const def = d.defaultParams();
    assert.deepEqual(JSON.parse(JSON.stringify(def)), def);
    assert.deepEqual(d.sanitizeParams(def), def);
    assert.notEqual(d.defaultParams(), d.defaultParams(), 'a fresh object each call');
  });

  test(`${type}: the sanitiser completes and repairs anything, idempotently`, () => {
    const keys = Object.keys(d.defaultParams()).sort();
    const garbage = [null, undefined, {}, 'x', 42, [], { threshold: 'loud', gain: NaN, ceiling: Infinity, drive: 1e9, curve: 'nope', bands: 'x', lookahead: -3, release: {} }];
    for (const g of garbage) {
      const s = d.sanitizeParams(g);
      assert.deepEqual(Object.keys(s).sort(), keys, JSON.stringify(g));
      assert.deepEqual(d.sanitizeParams(s), s, `idempotent for ${JSON.stringify(g)}`);
      assert.deepEqual(JSON.parse(JSON.stringify(s)), s, 'JSON-safe');
    }
    assert.deepEqual(d.sanitizeParams(d.sanitizeParams(BUSY[type])), d.sanitizeParams(BUSY[type]));
  });

  test(`${type}: latency is finite and >= 0 at common rates`, () => {
    for (const sr of [44100, 48000, 96000]) {
      for (const p of [undefined, {}, d.defaultParams(), BUSY[type]]) {
        const l = d.latency(p, sr);
        assert.ok(Number.isFinite(l) && l >= 0, `${sr} ${JSON.stringify(p)} -> ${l}`);
      }
    }
  });

  test(`${type}: createDsp refuses an invalid sample rate`, () => {
    for (const sr of [0, NaN, -1, Infinity, undefined, '48000']) assert.throws(() => d.createDsp(sr), RangeError, String(sr));
    const dsp = d.createDsp(SR, BUSY[type]);
    assert.equal(dsp.type, type);
    assert.ok(dsp.core && typeof dsp.core === 'object');
  });

  test(`${type}: separate, in-place and mono buffers give the same output`, () => {
    const n = 4096;
    const x = bursts(n, SR, { seed: 11 });
    const run = (setup) => {
      const dsp = d.createDsp(SR, BUSY[type]);
      const b = setup(Float32Array.from(x));
      dsp.process(b.inL, b.inR, b.outL, b.outR, n);
      return [Float32Array.from(b.outL), Float32Array.from(b.outR)];
    };
    const ref = run((a) => ({ inL: a, inR: Float32Array.from(a), outL: new Float32Array(n), outR: new Float32Array(n) }));
    const variants = {
      'in place': (a) => {
        const r = Float32Array.from(a);
        return { inL: a, inR: r, outL: a, outR: r };
      },
      mono: (a) => ({ inL: a, inR: a, outL: new Float32Array(n), outR: new Float32Array(n) }),
      'mono in place': (a) => ({ inL: a, inR: a, outL: a, outR: new Float32Array(n) }),
    };
    for (const [name, setup] of Object.entries(variants)) {
      const [l, r] = run(setup);
      assert.ok(maxAbsDiff(l, ref[0]) <= 1e-7, `${name} L`);
      assert.ok(maxAbsDiff(r, ref[1]) <= 1e-7, `${name} R`);
    }
  });

  test(`${type}: silence in gives exact zeros out`, () => {
    for (const p of [undefined, BUSY[type]]) {
      const dsp = d.createDsp(SR, p);
      const z = new Float32Array(8192);
      const outL = new Float32Array(8192).fill(9);
      const outR = new Float32Array(8192).fill(9);
      assert.equal(dsp.process(z, z, outL, outR, z.length), 0);
      assert.ok(outL.every((v) => v === 0) && outR.every((v) => v === 0), JSON.stringify(p));
    }
  });

  test(`${type}: a NaN sample is reported, the output stays finite and the next block is normal`, () => {
    const dsp = d.createDsp(SR, BUSY[type]);
    const n = 512;
    const x = tone(n, SR, { freq: 440, amp: 0.3 });
    const bad = Float32Array.from(x);
    bad[100] = NaN;
    const oL = new Float32Array(n);
    const oR = new Float32Array(n);
    assert.ok(dsp.process(bad, bad, oL, oR, n) > 0);
    assert.ok(oL.every(Number.isFinite) && oR.every(Number.isFinite));
    const next = tone(n, SR, { freq: 440, amp: 0.3, phase: 1 });
    assert.equal(dsp.process(next, next, oL, oR, n), 0);
    assert.ok(oL.every(Number.isFinite) && oR.every(Number.isFinite));
    assert.ok(oL.some((v) => v !== 0), 'sound passes again');
  });

  test(`${type}: the output does not depend on the block size`, () => {
    const x = bursts(SR, SR, { seed: 3 });
    const a = runBlocks(type, BUSY[type], x, 128);
    for (const block of [1000, 8192]) {
      const b = runBlocks(type, BUSY[type], x, block);
      assert.ok(maxAbsDiff(a.outL, b.outL) <= 1e-6, `${block} L: ${maxAbsDiff(a.outL, b.outL)}`);
      assert.ok(maxAbsDiff(a.outR, b.outR) <= 1e-6, `${block} R`);
    }
    assert.ok(a.outL.some((v) => v !== 0));
  });

  test(`${type}: reset clears the signal state`, () => {
    const x = bursts(8192, SR, { seed: 5 });
    const dsp = d.createDsp(SR, BUSY[type]);
    const first = [new Float32Array(x.length), new Float32Array(x.length)];
    dsp.process(x, x, first[0], first[1], x.length);
    dsp.reset();
    const again = [new Float32Array(x.length), new Float32Array(x.length)];
    dsp.process(x, x, again[0], again[1], x.length);
    assert.ok(maxAbsDiff(first[0], again[0]) <= 1e-7);
  });

  test(`${type}: setParams takes effect and survives garbage`, () => {
    const x = tone(8192, SR, { freq: 1000, amp: 0.5 });
    const dsp = d.createDsp(SR, d.defaultParams());
    const a = [new Float32Array(x.length), new Float32Array(x.length)];
    dsp.process(x, x, a[0], a[1], x.length);
    dsp.setParams(BUSY[type]);
    const b = [new Float32Array(x.length), new Float32Array(x.length)];
    dsp.process(x, x, b[0], b[1], x.length);
    assert.ok(maxAbsDiff(a[0], b[0]) > 1e-3, 'output changed');
    assert.doesNotThrow(() => dsp.setParams({ bands: 3, threshold: 'x', curve: 1 }));
    assert.doesNotThrow(() => dsp.setParams(null));
    dsp.process(x, x, b[0], b[1], x.length);
    assert.ok(b[0].every(Number.isFinite));
  });
}

test('sound params drop what only the display uses', () => {
  const eq = getDevice('eq8').defaultParams();
  assert.equal('analyzer' in getDevice('eq8').soundParams(eq), false);
  assert.deepEqual(getDevice('eq8').soundParams(eq).bands, eq.bands);
  for (const t of ['gate', 'glue', 'saturator', 'limiter']) {
    const p = getDevice(t).defaultParams();
    assert.deepEqual(getDevice(t).soundParams(p), p);
  }
});

test('latencies match each device: gate and limiter look-ahead, saturator kernel, none for eq8 and glue', () => {
  assert.equal(getDevice('gate').latency({ lookahead: 5 }, SR), 240);
  assert.equal(getDevice('gate').latency(undefined, SR), 0);
  assert.equal(getDevice('limiter').latency({ lookahead: 5 }, SR), 240);
  assert.equal(getDevice('limiter').latency({ lookahead: 1 }, SR), 48);
  assert.equal(getDevice('limiter').latency(undefined, SR), 240, 'missing look-ahead means the default');
  assert.ok(Math.abs(getDevice('saturator').latency(undefined, SR) - 1 / 6) < 1e-12);
  assert.equal(getDevice('eq8').latency(BUSY.eq8, SR), 0);
  assert.equal(getDevice('glue').latency(BUSY.glue, SR), 0);
});

test('the saturator sanitiser falls back to defaults and clamps ranges', () => {
  const s = getDevice('saturator');
  assert.deepEqual(s.sanitizeParams({ curve: 'fold', drive: 99, bias: -5, colour: 'x', output: 3, mix: 50, dc: 'yes', softClip: true }), {
    curve: 'fold',
    drive: 36,
    bias: 0,
    colour: 15,
    output: 0,
    mix: 50,
    dc: true,
    softClip: true,
  });
});

test('each device UI names the processor its processor module registers', async () => {
  installWorkletEnv(SR);
  for (const type of ['eq8', 'gate', 'glue', 'saturator']) {
    await import(`../src/${type}/processor.js`);
    const ui = (await import(`../src/${type}/index.js`)).default;
    assert.equal(ui.processorName, `fx-${type}`);
    assert.ok(registered.has(ui.processorName), `${type} registers ${ui.processorName}`);
  }
  await import('../src/limiter/processor.js');
  assert.ok(registered.has('fx-limiter'));
});

test('every UI module loads in Node and agrees with the registry', async () => {
  installWorkletEnv(SR);
  const { DEVICE_TYPES, loadModule } = await import('../src/chain.js');
  assert.deepEqual(Object.keys(DEVICE_TYPES), deviceTypes(), 'the UI loader map and the registry list the same types in the same order');
  for (const type of deviceTypes()) {
    const ui = await loadModule(type);
    assert.ok(ui, `${type} UI module loads`);
    const desc = getDevice(type);
    assert.equal(ui.id, type);
    assert.equal(ui.name, desc.name);
    assert.equal(ui.processorName, `fx-${type}`);
    assert.equal(typeof ui.mountUI, 'function');
    assert.ok(ui.width > 0);
    assert.deepEqual(ui.defaultParams(), desc.defaultParams());
    const defaults = desc.defaultParams();
    const latency = typeof ui.latency === 'function' ? ui.latency(defaults, SR) : ui.latency;
    assert.equal(latency, desc.latency(defaults, SR), `${type} latency`);
    assert.ok(new URL(ui.processorUrl).pathname.endsWith(`/src/${type}/processor.js`));
    await import(new URL(ui.processorUrl).href);
    assert.ok(registered.has(ui.processorName), `${type} registers ${ui.processorName}`);
  }
  assert.equal(await loadModule('constructor'), null);
  assert.equal(await loadModule('reverb'), null);
});
