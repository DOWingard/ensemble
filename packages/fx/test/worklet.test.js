// The device processors under a fake AudioWorklet scope, against the offline runner;
// and the live chain's handling of its worklet nodes under a fake AudioContext.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installWorkletEnv, registered, createProcessor, render, setFrame, QUANTUM } from './helpers/worklet-env.js';
import { bursts, tone, maxAbsDiff } from './helpers/signals.js';

const SR = 48000;
installWorkletEnv(SR);
const TYPES = ['eq8', 'gate', 'glue', 'saturator', 'limiter'];
for (const t of TYPES) await import(`../src/${t}/processor.js`);
const { createChainRunner } = await import('../src/offline.js');
const { getDevice } = await import('../src/devices.js');
const { Chain } = await import('../src/chain.js');
const { setLogger } = await import('../src/log.js');

/** Parameters that make each device work hard on bursts. */
const BUSY = {
  eq8: { bands: [{ on: true, type: 'lc48', freq: 100, gain: 0, q: 0.7 }, { on: true, type: 'bell', freq: 1200, gain: 12, q: 3 }, { on: true, type: 'hc12', freq: 8000, gain: 0, q: 0.7 }] },
  gate: { threshold: -24, lookahead: 5, hold: 10, release: 60 },
  glue: { threshold: -30, ratio: 10, attack: 0.3, release: 'auto', makeup: 8 },
  saturator: { curve: 'analog', drive: 20, bias: 40, mix: 90 },
  limiter: { gain: 12, ceiling: -2, release: 30, lookahead: 5 },
};
const params = (type, p = BUSY[type]) => getDevice(type).sanitizeParams(p);
const dev = (type, p) => ({ uid: type, type, on: true, collapsed: false, params: params(type, p) });

// One second of bursts with two stretches where the input is unconnected (quanta 120..159, 260..309).
const GAPS = [
  [120, 160],
  [260, 310],
];
const inGap = (q) => GAPS.some(([a, b]) => q >= a && q < b);
const N = SR;
const SIGNAL = bursts(N, SR, { seed: 17, peak: 0.9 });
const WITH_ZEROS = Float32Array.from(SIGNAL);
for (const [a, b] of GAPS) WITH_ZEROS.fill(0, a * QUANTUM, b * QUANTUM);

function runnerOutput(items, x, block = 4096) {
  const r = createChainRunner(items, SR);
  const l = new Float32Array(x.length);
  const rr = new Float32Array(x.length);
  for (let s = 0; s < x.length; s += block) {
    const n = Math.min(block, x.length - s);
    r.process(x.subarray(s, s + n), x.subarray(s, s + n), l.subarray(s, s + n), rr.subarray(s, s + n), n);
  }
  return { l, r: rr, runner: r };
}

test('importing each processor registers fx-<type>', () => {
  for (const t of TYPES) assert.ok(registered.has(`fx-${t}`), t);
  assert.equal(registered.size, TYPES.length);
});

for (const type of TYPES) {
  test(`${type}: the processor equals the offline runner, unconnected stretches included`, () => {
    const proc = createProcessor(`fx-${type}`, params(type));
    const live = render(proc, SIGNAL, SIGNAL, { connected: (q) => !inGap(q) });
    const off = runnerOutput([dev(type)], WITH_ZEROS);
    const dl = maxAbsDiff(live.outL, off.l);
    const dr = maxAbsDiff(live.outR, off.r);
    assert.ok(dl <= 1e-6 && dr <= 1e-6, `max |Δ| ${dl} / ${dr}`);
    assert.ok(live.outL.some((v) => v !== 0));
  });
}

test('the whole chain: five processors in series equal one runner, latency 480', () => {
  const types = ['eq8', 'gate', 'glue', 'saturator', 'limiter'];
  const items = types.map((t) => dev(t, t === 'gate' ? { ...BUSY.gate, lookahead: 5 } : BUSY[t]));
  const procs = items.map((d) => createProcessor(`fx-${d.type}`, d.params));
  const live = render(procs, SIGNAL, SIGNAL, { connected: (q) => !inGap(q) });
  const off = runnerOutput(items, WITH_ZEROS);
  assert.equal(off.runner.latency, 480);
  assert.ok(maxAbsDiff(live.outL, off.l) <= 1e-6, `${maxAbsDiff(live.outL, off.l)}`);
  assert.ok(maxAbsDiff(live.outR, off.r) <= 1e-6);
});

test('a params message reaches the DSP', () => {
  const x = tone(SR / 2, SR, { freq: 1000, amp: 0.5 });
  for (const type of TYPES) {
    const a = createProcessor(`fx-${type}`, getDevice(type).defaultParams());
    const b = createProcessor(`fx-${type}`, getDevice(type).defaultParams());
    b.port.receive({ type: 'params', params: params(type) });
    const ya = render(a, x, x);
    const yb = render(b, x, x);
    assert.ok(maxAbsDiff(ya.outL, yb.outL) > 1e-3, `${type} output changed`);
  }
});

test('meter messages come only while enabled, at most 60 per second', () => {
  const x = bursts(SR, SR, { seed: 2 });
  for (const type of TYPES) {
    const p = createProcessor(`fx-${type}`, params(type));
    render(p, x, x);
    assert.equal(p.port.sent.filter((m) => m.type === 'meter').length, 0, `${type} silent while disabled`);
    p.port.receive({ type: 'meters', enabled: true });
    render(p, x, x, { startFrame: SR });
    const meters = p.port.sent.filter((m) => m.type === 'meter');
    assert.ok(meters.length > 0 && meters.length <= 60, `${type}: ${meters.length} per second`);
    p.port.receive({ type: 'meters', enabled: false });
    const before = p.port.sent.length;
    render(p, x, x, { startFrame: 2 * SR });
    assert.equal(p.port.sent.length, before, `${type} stops when disabled`);
  }
});

test('meter payloads carry each device’s fields', () => {
  const x = bursts(SR / 2, SR, { seed: 8 });
  const want = {
    eq8: ['spectrum', 'fMin', 'bandsPerOct', 'peak'],
    gate: ['inPeak', 'outPeak', 'env', 'gain', 'open'],
    glue: ['gr', 'grMax', 'inPeak', 'outPeak', 'scPeak'],
    saturator: ['inPeak', 'outPeak', 'inRange', 'trace'],
    limiter: ['inPeak', 'outPeak', 'gr'],
  };
  for (const type of TYPES) {
    const p = createProcessor(`fx-${type}`, params(type));
    p.port.receive({ type: 'meters', enabled: true });
    render(p, x, x);
    const m = p.port.sent.find((msg) => msg.type === 'meter');
    assert.ok(m, type);
    for (const k of want[type]) assert.ok(k in m, `${type}.${k}`);
  }
});

test('non-finite input yields one log message per second of audio', () => {
  for (const type of TYPES) {
    const p = createProcessor(`fx-${type}`, params(type));
    const x = tone(Math.round(2.5 * SR), SR, { freq: 440, amp: 0.5 });
    for (let s = 0; s < x.length; s += QUANTUM) x[s + 3] = NaN;
    render(p, x, x);
    const logs = p.port.sent.filter((m) => m.type === 'log');
    assert.equal(logs.length, 3, `${type}: ${logs.length} messages in 2.5 s`);
    assert.equal(logs[0].level, 'warn');
    assert.equal(logs[0].message, `${type}: non-finite input or state; affected samples zeroed`);
    assert.ok(logs[1].data.suppressed > 0 && logs[1].data.events > 0);
    assert.ok(typeof logs[0].data.frame === 'number');
  }
});

test('invalid params are replaced and reported by key; a failing message is reported as an error', () => {
  const p = createProcessor('fx-gate', { threshold: 'loud', lookahead: 4 });
  const first = p.port.sent.filter((m) => m.type === 'log');
  assert.equal(first.length, 1);
  assert.equal(first[0].message, 'gate: invalid params replaced');
  assert.deepEqual(first[0].data.keys, ['threshold', 'lookahead']);
  setFrame(SR * 5);
  p.dsp.setParams = () => {
    throw new Error('boom');
  };
  p.port.receive({ type: 'params', params: {} });
  const last = p.port.sent.at(-1);
  assert.equal(last.level, 'error');
  assert.equal(last.message, 'gate: message handling failed');
  assert.equal(last.data.error, 'boom');
  assert.equal(last.data.type, 'params');
});

test('an unconnected input is processed as zeros, never a reset', () => {
  // A resonant EQ rings on after its input disconnects, exactly as offline when fed zeros.
  const p = createProcessor('fx-eq8', params('eq8', { bands: [{ on: true, type: 'bell', freq: 200, gain: 15, q: 18 }] }));
  const x = tone(4 * QUANTUM, SR, { freq: 200, amp: 0.5 });
  const y = render(p, x, x, { connected: (q) => q < 2 });
  assert.ok(Math.abs(y.outL[3 * QUANTUM]) > 1e-3, 'still ringing in the unconnected quanta');
});

// ---- the live chain and its nodes -------------------------------------------

class FakeParam {
  constructor(v) {
    this.value = v;
    this.events = [];
  }
  cancelScheduledValues(t) {
    this.events.push(['cancel', t]);
  }
  setValueAtTime(v, t) {
    this.value = v;
    this.events.push(['set', v, t]);
  }
  linearRampToValueAtTime(v, t) {
    this.value = v;
    this.events.push(['ramp', v, t]);
  }
  setTargetAtTime(v, t, tau) {
    this.value = v;
    this.events.push(['target', v, t, tau]);
  }
}
class FakeNode {
  constructor() {
    this.outs = [];
    this.disconnected = 0;
  }
  connect(n) {
    this.outs.push(n);
    return n;
  }
  disconnect() {
    this.outs = [];
    this.disconnected++;
  }
}
class FakeGain extends FakeNode {
  constructor() {
    super();
    this.gain = new FakeParam(1);
  }
}
const nodes = [];
let failNodes = 0;
globalThis.AudioWorkletNode = class extends FakeNode {
  constructor(ctx, name, opts) {
    super();
    if (failNodes > 0) {
      failNodes--;
      throw new Error('node refused');
    }
    this.name = name;
    this.opts = opts;
    this.port = {
      sent: [],
      onmessage: null,
      postMessage(m) {
        this.sent.push(structuredClone(m));
      },
    };
    nodes.push(this);
  }
};

/**
 * A fake context. Worklet modules load at once, or, with `hold`, only when the test
 * calls release(); `calledOnce` resolves when the first module is requested.
 */
function fakeCtx({ hold = false } = {}) {
  const waiting = [];
  let held = hold;
  let called;
  const calledOnce = new Promise((r) => (called = r));
  const ctx = {
    sampleRate: SR,
    currentTime: 0,
    createGain: () => new FakeGain(),
    createDelay: (max) => Object.assign(new FakeNode(), { maxDelayTime: max, delayTime: new FakeParam(0) }),
    audioWorklet: {
      addModule: (url) => {
        called(url);
        return held ? new Promise((resolve) => waiting.push(resolve)) : Promise.resolve();
      },
    },
  };
  return {
    ctx,
    calledOnce,
    release: () => {
      held = false;
      waiting.splice(0).forEach((r) => r());
    },
  };
}
const quietLog = () => setLogger(() => {});

test('the latest params and power win over what was asked before the node existed', async () => {
  quietLog();
  const { ctx, calledOnce, release } = fakeCtx({ hold: true });
  const chain = new Chain(ctx);
  const d = dev('gate');
  const p2 = params('gate', { threshold: -10 });
  const done = chain.sync([d]);
  await calledOnce;
  chain.setParams('gate', p2);
  chain.setOn('gate', false);
  release();
  await done;
  const node = nodes.at(-1);
  assert.equal(node.name, 'fx-gate');
  assert.deepEqual(node.opts.processorOptions.params, d.params, 'created with what was known when creation began');
  const posted = node.port.sent.filter((m) => m.type === 'params');
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].params, p2, 'then given the edit made meanwhile');
  const slot = chain.slots.get('gate');
  assert.equal(slot.wet.gain.value, 0);
  assert.equal(slot.dry.gain.value, 1);
  setLogger(null);
});

test('meters are posted to a node only when its state changes; new nodes get the current state', async () => {
  quietLog();
  const { ctx } = fakeCtx();
  const chain = new Chain(ctx, { meters: true });
  await chain.sync([dev('eq8'), dev('glue')]);
  const sent = (uid) => chain.slots.get(uid).node.port.sent.filter((m) => m.type === 'meters');
  assert.deepEqual(sent('eq8'), [{ type: 'meters', enabled: true }]);
  chain.setMeters(true);
  assert.equal(sent('eq8').length, 1, 'no repeat');
  chain.setMeters(['glue']);
  assert.deepEqual(sent('eq8').at(-1), { type: 'meters', enabled: false });
  assert.equal(sent('glue').length, 1, 'glue unchanged');
  chain.setMeters(new Set(['eq8', 'glue']));
  assert.deepEqual(sent('eq8').at(-1), { type: 'meters', enabled: true });
  chain.setMeters(false);
  assert.deepEqual(sent('glue').at(-1), { type: 'meters', enabled: false });
  await chain.sync([dev('eq8'), dev('glue'), dev('saturator')]);
  assert.equal(sent('saturator').length, 0, 'a new node starts with meters off when they are off');
  setLogger(null);
});

test('destroy disconnects everything and makes pending and later syncs do nothing', async () => {
  const calls = [];
  setLogger((level, context, message) => calls.push([level, context, message]));
  const { ctx, calledOnce, release } = fakeCtx({ hold: true });
  const chain = new Chain(ctx);
  const first = chain.sync([dev('glue')]);
  await calledOnce;
  release();
  await first;
  const slotNode = chain.slots.get('glue').node;
  const held = fakeCtx({ hold: true });
  ctx.audioWorklet.addModule = held.ctx.audioWorklet.addModule;
  const pending = chain.sync([dev('glue'), dev('saturator')]);
  await held.calledOnce;
  chain.destroy();
  held.release();
  await pending;
  assert.equal(chain.slots.size, 0);
  assert.equal(slotNode.port.onmessage, null);
  assert.ok(slotNode.disconnected > 0);
  assert.ok(chain.input.disconnected > 0 && chain.output.disconnected > 0);
  const created = nodes.length;
  await chain.sync([dev('eq8')]);
  assert.equal(nodes.length, created, 'no node after destroy');
  assert.ok(calls.some(([level, context, message]) => level === 'debug' && context === 'fx.chain' && message === 'chain destroyed'));
  setLogger(null);
});

test('a device whose node cannot be created is reported, and cleared once it starts', async () => {
  quietLog();
  const errors = [];
  const { ctx } = fakeCtx();
  const chain = new Chain(ctx, { onDeviceError: (uid, msg) => errors.push([uid, msg]) });
  failNodes = 1;
  await chain.sync([dev('glue')]);
  assert.deepEqual(errors, [['glue', 'This effect could not be started; the sound passes through unchanged.']]);
  assert.equal(chain.slots.size, 0);
  await chain.sync([dev('glue')]);
  assert.deepEqual(errors.at(-1), ['glue', null]);
  assert.equal(chain.slots.size, 1);
  setLogger(null);
});

test('a device whose UI module fails to load still runs its processor', async () => {
  const calls = [];
  setLogger((level, context, message) => calls.push([level, context, message]));
  const { DEVICE_TYPES } = await import('../src/chain.js');
  DEVICE_TYPES.limiter = () => Promise.reject(new Error('broken controls'));
  const errors = [];
  const { ctx } = fakeCtx();
  const chain = new Chain(ctx, { onDeviceError: (uid, msg) => errors.push([uid, msg]) });
  const d = dev('limiter');
  await chain.sync([d]);
  assert.equal(nodes.at(-1).name, 'fx-limiter');
  assert.ok(nodes.at(-1).opts.processorOptions.params, 'created with its params');
  assert.equal(chain.latency([d]), 240, 'latency from the registry');
  assert.deepEqual(errors, []);
  assert.ok(calls.some(([level, context, message]) => level === 'error' && context === 'fx.chain' && message === 'failed to load effect module'));
  assert.ok(calls.some(([level, , message]) => level === 'warn' && message === 'effect controls missing; running its processor alone'));
  setLogger(null);
});

// ---- the channel strip ------------------------------------------------------

const { Strip } = await import('../src/strip.js');
const gateDev = (uid, lookahead = 5, extra = {}) => ({ uid, type: 'gate', on: true, collapsed: false, params: params('gate', { ...BUSY.gate, lookahead }), ...extra });
const nodeOf = (strip, uid) => strip.chain.slots.get(uid)?.node;
const paramsSent = (node) => node.port.sent.filter((m) => m.type === 'params');

test('a strip applies a chain, reports its latency, and touches only what changed', async () => {
  quietLog();
  const { ctx } = fakeCtx();
  const latencies = [];
  const strip = new Strip(ctx, { onLatency: (n) => latencies.push(n), label: 'Channel 1' });
  const a = gateDev('a');
  const b = dev('glue');
  await strip.setDevices([a, { type: 'group', uid: 'g', name: 'G', on: true, collapsed: false, devices: [b] }]);
  assert.equal(strip.latency, 240);
  assert.deepEqual(latencies, [240]);
  assert.deepEqual(strip.devices.map((d) => d.uid), ['a', 'glue']);
  const na = nodeOf(strip, 'a');
  const nb = nodeOf(strip, 'glue');
  // Equal params in a new object: nothing is sent.
  await strip.setDevices([{ ...a, params: { ...a.params } }, b]);
  assert.equal(paramsSent(na).length, 0);
  // One param changed: one message to that node only.
  const a2 = { ...a, params: { ...a.params, threshold: -12 } };
  await strip.setDevices([a2, b]);
  assert.equal(paramsSent(na).length, 1);
  assert.equal(paramsSent(na)[0].params.threshold, -12);
  assert.equal(paramsSent(nb).length, 0);
  // Group power off switches its member, no node is rebuilt.
  await strip.setDevices([a2, { type: 'group', uid: 'g', name: 'G', on: false, collapsed: false, devices: [b] }]);
  assert.equal(strip.chain.slots.get('glue').wet.gain.value, 0);
  assert.equal(nodeOf(strip, 'glue'), nb);
  // Reorder: same nodes, new wiring; a param changed at the same time still arrives.
  const a3 = { ...a2, params: { ...a2.params, threshold: -6 } };
  await strip.setDevices([b, a3]);
  assert.equal(nodeOf(strip, 'a'), na);
  assert.deepEqual(strip.chain.order, ['glue', 'a']);
  assert.equal(paramsSent(na).at(-1).params.threshold, -6);
  // Switching the gate's look-ahead off changes the latency once.
  await strip.setDevices([b, { ...a3, params: { ...a3.params, lookahead: 0 } }]);
  assert.equal(strip.latency, 0);
  assert.deepEqual(latencies, [240, 0]);
  await strip.ready();
  setLogger(null);
});

test('a strip never rejects: a failing chain is logged', async () => {
  const calls = [];
  setLogger((level, context, message) => calls.push([level, context, message]));
  const { ctx } = fakeCtx();
  const strip = new Strip(ctx);
  strip.chain.sync = () => Promise.reject(new Error('worklet gone'));
  await strip.setDevices([gateDev('x')]);
  assert.ok(calls.some(([level, context, message]) => level === 'error' && context === 'fx.strip' && message === 'applying devices failed'));
  setLogger(null);
});

test('the fader: a time constant, exact zero after ten of them, an immediate set with ramp 0', () => {
  quietLog();
  const { ctx } = fakeCtx();
  ctx.currentTime = 2;
  const strip = new Strip(ctx, { gain: 0.5 });
  assert.equal(strip.fader.value, 0.5);
  assert.equal(strip.gain, 0.5);
  strip.setGain(0.25);
  assert.deepEqual(strip.fader.events.slice(-2), [
    ['cancel', 2],
    ['target', 0.25, 2, 0.02],
  ]);
  strip.setGain(0);
  assert.deepEqual(strip.fader.events.slice(-2), [
    ['target', 0, 2, 0.02],
    ['set', 0, 2.2],
  ]);
  strip.setGain(1.5, { ramp: 0 });
  assert.deepEqual(strip.fader.events.at(-1), ['set', 1.5, 2]);
  assert.equal(strip.gain, 1.5, 'above 1 is not clamped');
  for (const bad of [-1, NaN, Infinity, undefined]) {
    strip.setGain(bad, { ramp: 0 });
    assert.equal(strip.gain, 0, String(bad));
  }
  assert.equal(new Strip(ctx, { gain: -3 }).fader.value, 0);
  strip.setMuted(true);
  assert.equal(strip.muted, true);
  assert.deepEqual(strip.muteNode.gain.events.at(-1), ['ramp', 0, 2.01]);
  setLogger(null);
});

test('the pad: whole samples, clamped to one second with a warning', () => {
  const calls = [];
  setLogger((level, context, message, data) => calls.push([level, message, data]));
  const { ctx } = fakeCtx();
  const strip = new Strip(ctx);
  assert.equal(strip.padNode.maxDelayTime, 1);
  strip.setPad(240.4);
  assert.equal(strip.pad, 240);
  assert.equal(strip.padNode.delayTime.value, 240 / SR);
  assert.equal(strip.delay, 240);
  strip.setPad(SR * 2);
  assert.equal(strip.pad, SR);
  assert.ok(calls.some(([level, message, data]) => level === 'warn' && message === 'latency pad exceeds the delay line; clamped' && data.max === SR));
  strip.setPad(-5);
  assert.equal(strip.pad, 0);
  setLogger(null);
});

test('the strip meter: one fx-meter node on the chosen tap, levels to the listener, removed with stop', async () => {
  quietLog();
  const { ctx } = fakeCtx();
  const strip = new Strip(ctx);
  const levels = [];
  await strip.setMeter((l) => levels.push(l), { point: 'pre', rate: 20, loudness: true });
  const node = nodes.at(-1);
  assert.equal(node.name, 'fx-meter');
  assert.deepEqual(node.opts.processorOptions, { rate: 20, loudness: true });
  assert.ok(strip.preFader.outs.includes(node), 'fed from the pre-fader tap');
  node.port.onmessage({ data: { type: 'level', peak: [0.5, 0.25], rms: [0.3, 0.2], clipped: 0, momentary: -20 } });
  assert.deepEqual(levels, [{ peak: [0.5, 0.25], rms: [0.3, 0.2], clipped: 0, momentary: -20 }]);
  await strip.setMeter((l) => levels.push(l));
  assert.deepEqual(node.port.sent.at(-1), { type: 'stop' }, 'the old meter is stopped');
  const post = nodes.at(-1);
  assert.notEqual(post, node);
  assert.ok(strip.muteNode.outs.includes(post), 'post-fader by default');
  await strip.setMeter(null);
  assert.deepEqual(post.port.sent.at(-1), { type: 'stop' });
  assert.equal(strip.meter, null);
  setLogger(null);
});

test('destroying a strip stops its meter and chain and disconnects its nodes', async () => {
  quietLog();
  const { ctx } = fakeCtx();
  const strip = new Strip(ctx, { items: [gateDev('a')] });
  await strip.ready();
  await strip.setMeter(() => {});
  const meter = nodes.at(-1);
  strip.destroy();
  assert.deepEqual(meter.port.sent.at(-1), { type: 'stop' });
  assert.equal(strip.chain.slots.size, 0);
  for (const n of [strip.input, strip.padNode, strip.preFader, strip.faderNode, strip.muteNode, strip.output]) assert.ok(n.disconnected > 0);
  const created = nodes.length;
  await strip.setDevices([gateDev('b')]);
  assert.equal(nodes.length, created, 'nothing after destroy');
  setLogger(null);
});
