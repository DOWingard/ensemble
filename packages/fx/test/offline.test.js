import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChainRunner, ChainRunner, OfflineStrip } from '../src/offline.js';
import { alignStrips } from '../src/align.js';
import { getDevice } from '../src/devices.js';
import { setLogger } from '../src/log.js';
import { bursts, impulse, maxAbsDiff } from './helpers/signals.js';

const SR = 48000;
const dev = (uid, type, params = {}, extra = {}) => ({ uid, type, on: true, collapsed: false, params: { ...getDevice(type).defaultParams(), ...params }, ...extra });
const gate5 = (uid = 'g') => dev(uid, 'gate', { lookahead: 5 });
const lim5 = (uid = 'l') => dev(uid, 'limiter', { lookahead: 5 });

function capture(fn) {
  const calls = [];
  setLogger((level, context, message, data) => calls.push({ level, context, message, data }));
  try {
    fn();
  } finally {
    setLogger(null);
  }
  return calls;
}

const out2 = (n) => [new Float32Array(n), new Float32Array(n)];

test('an empty chain copies input to output, aliased or not', () => {
  const r = createChainRunner([], SR);
  assert.ok(r instanceof ChainRunner);
  assert.equal(r.latency, 0);
  const x = bursts(4096, SR);
  const y = bursts(4096, SR, { seed: 9 });
  const [l, rr] = out2(x.length);
  assert.equal(r.process(x, y, l, rr, x.length), 0);
  assert.deepEqual(l, x);
  assert.deepEqual(rr, y);
  const a = Float32Array.from(x);
  const b = Float32Array.from(y);
  r.process(a, b, a, b, a.length);
  assert.deepEqual(a, x);
  const [ml, mr] = out2(x.length);
  r.process(x, null, ml, mr, x.length);
  assert.deepEqual(mr, x, 'a null right channel is the left one');
});

test('one device gives exactly what its DSP gives', () => {
  for (const type of ['eq8', 'gate', 'glue', 'saturator', 'limiter']) {
    const params = { ...getDevice(type).defaultParams() };
    const x = bursts(SR / 2, SR, { seed: 4 });
    const r = createChainRunner([dev('a', type, params)], SR);
    const [l, rr] = out2(x.length);
    r.process(x, x, l, rr, x.length);
    const dsp = getDevice(type).createDsp(SR, params);
    const [el, er] = out2(x.length);
    dsp.process(x, x, el, er, x.length);
    assert.deepEqual(l, el, type);
    assert.deepEqual(rr, er, type);
  }
});

test('three devices equal sequential processing exactly', () => {
  const items = [dev('a', 'eq8'), dev('b', 'glue', { threshold: -30 }), dev('c', 'saturator', { drive: 12 })];
  const x = bursts(SR / 2, SR, { seed: 6 });
  const r = createChainRunner(items, SR);
  const [l, rr] = out2(x.length);
  r.process(x, x, l, rr, x.length);
  let bl = Float32Array.from(x);
  let br = Float32Array.from(x);
  for (const d of items) {
    const dsp = getDevice(d.type).createDsp(SR, d.params);
    const [ol, or] = out2(x.length);
    dsp.process(bl, br, ol, or, x.length);
    bl = ol;
    br = or;
  }
  assert.deepEqual(l, bl);
  assert.deepEqual(rr, br);
  assert.deepEqual(r.devices.map((d) => d.uid), ['a', 'b', 'c']);
});

test('switched-off devices and members of a switched-off group are left out', () => {
  const items = [dev('a', 'eq8', {}, { on: false }), { type: 'group', uid: 'g', name: 'G', on: false, collapsed: false, devices: [gate5('b')] }, dev('c', 'glue')];
  const r = createChainRunner(items, SR);
  assert.deepEqual(r.devices.map((d) => d.uid), ['c']);
  assert.equal(r.latency, 0);
});

test('an unknown device type is skipped, listed and logged', () => {
  let r;
  const calls = capture(() => {
    r = createChainRunner([{ uid: 'x', type: 'reverb', on: true, params: {} }, dev('a', 'eq8')], SR);
  });
  assert.deepEqual(r.skipped, [{ uid: 'x', type: 'reverb', reason: 'unknown device type' }]);
  assert.deepEqual(r.devices.map((d) => d.type), ['eq8']);
  assert.ok(calls.some((c) => c.level === 'warn' && c.context === 'fx.offline' && c.message === 'skipping unknown device type'));
  assert.ok(calls.some((c) => c.level === 'debug' && c.message === 'chain runner created' && c.data.devices === 1));
});

test('an invalid sample rate is refused', () => {
  for (const sr of [0, -1, NaN, undefined]) assert.throws(() => createChainRunner([], sr), RangeError);
});

test('an impulse through gate 5 ms and limiter 5 ms comes out at the latency, 480', () => {
  const r = createChainRunner([gate5(), lim5()], SR);
  assert.equal(r.latency, 480);
  assert.equal(r.latencyExact, 480);
  const x = impulse(2000, 0, 0.5);
  const [l, rr] = out2(x.length);
  r.process(x, x, l, rr, x.length);
  assert.equal(l[480], 0.5);
  assert.equal(rr[480], 0.5);
  let others = 0;
  for (let i = 0; i < l.length; i++) if (i !== 480) others = Math.max(others, Math.abs(l[i]));
  assert.equal(others, 0);
});

test('fractional latencies are summed exactly and rounded once', () => {
  const r = createChainRunner([gate5(), dev('s', 'saturator'), lim5()], SR);
  assert.ok(Math.abs(r.latencyExact - (480 + 1 / 6)) < 1e-12);
  assert.equal(r.latency, 480);
});

test('flush returns the tail: what was fed in the last latency frames', () => {
  const r = createChainRunner([gate5(), lim5()], SR);
  const n = 1000;
  const x = impulse(n, n - 100, 0.5);
  const [l, rr] = out2(n);
  r.process(x, x, l, rr, n);
  assert.equal(Math.max(...l.map(Math.abs)), 0, 'not out yet');
  const [tl, tr] = out2(480);
  assert.equal(r.flush(tl, tr), 480);
  assert.equal(tl[380], 0.5);
  assert.equal(tr[380], 0.5);
});

test('reset reproduces the first run', () => {
  const r = createChainRunner([dev('a', 'glue', { threshold: -30 }), gate5(), lim5()], SR);
  const x = bursts(SR / 4, SR, { seed: 12 });
  const [a1, a2] = out2(x.length);
  r.process(x, x, a1, a2, x.length);
  r.reset();
  const [b1, b2] = out2(x.length);
  r.process(x, x, b1, b2, x.length);
  assert.deepEqual(b1, a1);
  assert.deepEqual(b2, a2);
});

test('non-finite input is counted and logged once per device', () => {
  const r = createChainRunner([dev('a', 'gate'), dev('b', 'limiter')], SR);
  const x = bursts(4096, SR);
  x[10] = NaN;
  const [l, rr] = out2(x.length);
  let events = 0;
  const calls = capture(() => {
    events += r.process(x, x, l, rr, x.length);
    events += r.process(x, x, l, rr, x.length);
  });
  assert.equal(events, 4, 'gate zeroes one NaN per channel per block');
  const warns = calls.filter((c) => c.message === 'non-finite samples in offline chain');
  assert.equal(warns.length, 1);
  assert.deepEqual(warns[0].data, { type: 'gate', uid: 'a', events: 2 });
  assert.ok(l.every(Number.isFinite));
});

test('OfflineStrip: gain scales, mute and gain 0 give exact zeros', () => {
  const x = bursts(4096, SR, { seed: 2 });
  const half = new OfflineStrip([], SR, { gain: 0.5 });
  const [l, r] = out2(x.length);
  half.process(x, x, l, r, x.length);
  for (let i = 0; i < x.length; i++) assert.equal(l[i], x[i] * 0.5);
  for (const opts of [{ muted: true }, { gain: 0 }]) {
    const s = new OfflineStrip([dev('a', 'glue')], SR, opts);
    const [ml, mr] = out2(x.length);
    s.process(x, x, ml, mr, x.length);
    assert.ok(ml.every((v) => Object.is(v, 0)) && mr.every((v) => Object.is(v, 0)), JSON.stringify(opts));
  }
  half.gain = 1;
  half.process(x, x, l, r, x.length);
  assert.deepEqual(l, x, 'a gain change applies from the next call');
});

test('OfflineStrip: the pad delays by exactly that many frames, and pre gets the padded pre-fader signal', () => {
  const s = new OfflineStrip([], SR, { gain: 0.25, pad: 37 });
  assert.equal(s.pad, 37);
  assert.equal(s.delay, 37);
  const x = impulse(200, 5, 1);
  const [l, r] = out2(200);
  const pre = { l: new Float32Array(200), r: new Float32Array(200) };
  s.process(x, x, l, r, 200, pre);
  assert.equal(l[42], 0.25);
  assert.equal(pre.l[42], 1);
  assert.equal(pre.r[42], 1);
  assert.equal(l.filter((v) => v !== 0).length, 1);
  // The delay line carries across calls.
  const s2 = new OfflineStrip([], SR, { pad: 300 });
  const [a, b] = out2(200);
  s2.process(x, x, a, b, 200);
  assert.equal(Math.max(...a), 0);
  const [c, d] = out2(200);
  s2.process(new Float32Array(200), new Float32Array(200), c, d, 200);
  assert.equal(c[105], 1);
});

test('OfflineStrip: latency, delay and flush', () => {
  const s = new OfflineStrip([gate5(), lim5()], SR, { pad: 20 });
  assert.equal(s.latency, 480);
  assert.equal(s.delay, 500);
  const x = impulse(600, 550, 0.5);
  const [l, r] = out2(600);
  s.process(x, x, l, r, 600);
  const [tl, tr] = out2(500);
  assert.equal(s.flush(tl, tr), 500);
  assert.equal(tl[450], 0.5);
  s.setPad(0);
  assert.equal(s.delay, 480);
});

test('two strips (gate 5 ms / empty) aligned: pads [0, 240], both impulses at 240', () => {
  const strips = [new OfflineStrip([gate5()], SR), new OfflineStrip([], SR)];
  assert.equal(alignStrips(strips), 240);
  assert.deepEqual(strips.map((s) => s.pad), [0, 240]);
  const x = impulse(1000, 0, 0.5);
  for (const s of strips) {
    const [l, r] = out2(1000);
    s.process(x, x, l, r, 1000);
    assert.equal(l[240], 0.5);
    assert.equal(r[240], 0.5);
  }
});

test('an OfflineStrip in blocks equals one call', () => {
  const items = [dev('a', 'eq8'), gate5(), dev('c', 'saturator')];
  const x = bursts(SR / 2, SR, { seed: 30 });
  const whole = new OfflineStrip(items, SR, { gain: 0.7, pad: 100 });
  const [wl, wr] = out2(x.length);
  whole.process(x, x, wl, wr, x.length);
  const blocks = new OfflineStrip(items, SR, { gain: 0.7, pad: 100 });
  const [bl, br] = out2(x.length);
  for (let s = 0; s < x.length; s += 999) {
    const n = Math.min(999, x.length - s);
    blocks.process(x.subarray(s, s + n), x.subarray(s, s + n), bl.subarray(s, s + n), br.subarray(s, s + n), n);
  }
  assert.ok(maxAbsDiff(wl, bl) <= 1e-6);
  assert.ok(maxAbsDiff(wr, br) <= 1e-6);
});
