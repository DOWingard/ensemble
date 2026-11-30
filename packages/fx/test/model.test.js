import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeChain, sanitizeChain, chainLatency, chainSignature, activeDevices, flattenChain, isGroup, newUid, FX_DSP_VERSION } from '../src/model.js';
import { getDevice } from '../src/devices.js';
import { setLogger } from '../src/log.js';

const dev = (uid, type, extra = {}) => ({ uid, type, on: true, collapsed: false, params: getDevice(type).defaultParams(), ...extra });
const grp = (uid, devices, extra = {}) => ({ type: 'group', uid, name: 'Group 1', on: true, collapsed: false, devices, ...extra });

function quiet(fn) {
  const calls = [];
  setLogger((...a) => calls.push(a));
  try {
    return { value: fn(), calls };
  } finally {
    setLogger(null);
  }
}

test('normalizeChain keeps folding and power, fills params, synchronously and awaitably', async () => {
  const saved = [
    { type: 'glue', collapsed: true },
    { type: 'eq8' },
    { type: 'group', name: 'G', collapsed: true, devices: [{ type: 'gate', collapsed: 'yes' }, { type: 'saturator', collapsed: true, on: false }] },
  ];
  const chain = normalizeChain(saved);
  assert.ok(Array.isArray(chain), 'returns the list itself, not a promise');
  assert.deepEqual(await normalizeChain(saved).map((it) => it.type), ['glue', 'eq8', 'group']);
  assert.deepEqual(chain.map((it) => (isGroup(it) ? it.devices.map((d) => d.collapsed) : it.collapsed)), [true, false, [false, true]]);
  assert.equal(chain[2].devices[1].on, false);
  assert.deepEqual(chain[0].params, getDevice('glue').defaultParams());
  assert.equal(chain[2].name, 'G');
  for (const it of [chain[0], chain[1], chain[2], ...chain[2].devices]) assert.equal(typeof it.uid, 'string');
});

test('normalizeChain drops unknown types and empty groups, with a warning', () => {
  const { value, calls } = quiet(() =>
    normalizeChain([{ type: 'reverb', uid: 'a' }, { type: 'group', uid: 'g', devices: [{ type: 'nope' }] }, null, dev('b', 'gate'), { type: 'constructor' }]),
  );
  assert.deepEqual(
    value.map((d) => d.uid),
    ['b'],
  );
  const warns = calls.filter(([level, context, message]) => level === 'warn' && context === 'fx.model' && message === 'dropping unknown device from saved chain');
  assert.equal(warns.length, 4);
  assert.deepEqual(warns[0][3], { type: 'reverb' });
});

test('normalizeChain: a non-list gives an empty chain, a repeated uid a fresh one', () => {
  for (const bad of [null, undefined, 'x', {}, 3]) assert.deepEqual(normalizeChain(bad), []);
  const chain = normalizeChain([dev('a', 'gate'), dev('a', 'eq8'), grp('a', [dev('a', 'glue')])]);
  const uids = [chain[0].uid, chain[1].uid, chain[2].uid, chain[2].devices[0].uid];
  assert.equal(uids[0], 'a');
  assert.equal(new Set(uids).size, 4);
});

test('normalizeChain keeps values out of range untouched, so loading never changes a sound', () => {
  const chain = normalizeChain([{ uid: 'x', type: 'gate', params: { threshold: -200, lookahead: 4 } }]);
  assert.equal(chain[0].params.threshold, -200);
  assert.equal(chain[0].params.lookahead, 4);
  assert.equal(chain[0].params.release, getDevice('gate').defaultParams().release);
});

test('sanitizeChain repairs params and reports it', () => {
  const r = sanitizeChain([{ uid: 'a', type: 'gate', on: true, params: { threshold: -200, lookahead: 4 } }]);
  assert.equal(r.items[0].params.threshold, -80);
  assert.equal(r.items[0].params.lookahead, 5);
  assert.deepEqual(r.problems, ['params of gate repaired']);
});

test('sanitizeChain dissolves a nested group into its parent, keeping what is audible', () => {
  const r = sanitizeChain([grp('g', [dev('a', 'eq8'), { type: 'group', uid: 'h', name: 'H', on: false, devices: [dev('b', 'gate'), dev('c', 'glue')] }])]);
  assert.equal(r.items.length, 1);
  assert.deepEqual(
    r.items[0].devices.map((d) => [d.uid, d.on]),
    [
      ['a', true],
      ['b', false],
      ['c', false],
    ],
  );
  assert.ok(r.problems.includes('group inside a group dissolved'));
});

test('sanitizeChain trims group names to 1..40 characters', () => {
  const long = `  ${'n'.repeat(39)} tail  `;
  const r = sanitizeChain([grp('g', [dev('a', 'eq8')], { name: long }), grp('h', [dev('b', 'eq8')], { name: '   ' })]);
  assert.equal(r.items[0].name, 'n'.repeat(39));
  assert.equal(r.items[1].name, 'Group');
  assert.equal(r.problems.filter((p) => p === 'group name repaired').length, 2);
});

test('sanitizeChain replaces bad and duplicate uids', () => {
  const r = sanitizeChain([dev('has space', 'eq8'), dev('ok_1', 'gate'), dev('ok_1', 'glue'), dev('x'.repeat(41), 'saturator'), { type: 'limiter' }]);
  const uids = r.items.map((d) => d.uid);
  assert.equal(uids[1], 'ok_1');
  assert.equal(new Set(uids).size, 5);
  for (const u of uids) assert.match(u, /^[A-Za-z0-9_-]{1,40}$/);
  assert.equal(r.problems.length, 4);
});

test('sanitizeChain cuts the chain at maxDevices (flat count) with one problem line', () => {
  const many = Array.from({ length: 40 }, (_, i) => dev(`d${i}`, 'eq8'));
  const r = sanitizeChain(many);
  assert.equal(r.items.length, 32);
  assert.deepEqual(r.problems, ['chain cut to 32 devices']);
  const g = sanitizeChain([grp('g', [dev('a', 'eq8'), dev('b', 'gate'), dev('c', 'glue')]), dev('d', 'limiter')], { maxDevices: 2 });
  assert.deepEqual(flattenChain(g.items).map((d) => d.uid), ['a', 'b']);
  assert.deepEqual(g.problems, ['chain cut to 2 devices']);
});

test('sanitizeChain drops what is not a device and unknown types', () => {
  const r = sanitizeChain([null, 'x', { type: 'reverb' }, dev('a', 'eq8'), grp('g', [])]);
  assert.deepEqual(r.items.map((d) => d.uid), ['a']);
  assert.deepEqual(r.problems, ['an entry that is not a device was dropped', 'an entry that is not a device was dropped', 'unknown device type "reverb" dropped', 'empty group dropped']);
  assert.deepEqual(sanitizeChain('nope'), { items: [], problems: ['chain is not a list; emptied'] });
  assert.deepEqual(sanitizeChain(undefined), { items: [], problems: [] });
});

test('sanitizeChain is idempotent', () => {
  const messy = [
    { uid: 'bad uid', type: 'gate', on: 'yes', params: { threshold: 'x', lookahead: 2 } },
    { type: 'group', uid: 'g', name: ' G ', devices: [{ type: 'group', devices: [{ type: 'eq8', params: { bands: 7, output: 99 } }] }, { type: 'saturator', params: { curve: 'warm' } }] },
    { type: 'limiter', uid: 'g', params: [] },
    ...Array.from({ length: 40 }, (_, i) => ({ type: 'glue', uid: `c${i}` })),
  ];
  const first = sanitizeChain(messy);
  assert.ok(first.problems.length > 5);
  const second = sanitizeChain(first.items);
  assert.deepEqual(second.items, first.items);
  assert.deepEqual(second.problems, []);
  assert.deepEqual(JSON.parse(JSON.stringify(first.items)), first.items);
});

test('chainLatency sums the active devices exactly', () => {
  const items = [dev('a', 'gate', { params: { ...getDevice('gate').defaultParams(), lookahead: 5 } }), dev('b', 'saturator'), dev('c', 'limiter'), dev('d', 'eq8')];
  assert.equal(chainLatency(items, 48000), 240 + 1 / 6 + 240);
  const off = [...items, dev('e', 'gate', { on: false, params: { ...getDevice('gate').defaultParams(), lookahead: 5 } }), grp('g', [dev('f', 'limiter')], { on: false })];
  assert.equal(chainLatency(off, 48000), 240 + 1 / 6 + 240, 'switched-off devices and groups do not count');
  assert.equal(chainLatency([], 48000), 0);
});

test('activeDevices: effectively on and known', () => {
  const items = [dev('a', 'eq8'), dev('b', 'eq8', { on: false }), grp('g', [dev('c', 'gate')], { on: false }), grp('h', [dev('d', 'glue')]), { uid: 'x', type: 'reverb', on: true }];
  assert.deepEqual(activeDevices(items).map((d) => d.uid), ['a', 'd']);
});

test('chainSignature changes exactly when the sound changes', () => {
  const base = [dev('a', 'gate'), grp('g', [dev('b', 'eq8'), dev('c', 'glue')], { name: 'One' })];
  const sig = chainSignature(base);
  assert.equal(JSON.parse(sig).v, FX_DSP_VERSION);
  const same = [
    dev('z', 'gate', { collapsed: true }),
    grp('y', [dev('x', 'eq8', { params: { ...getDevice('eq8').defaultParams(), analyzer: false } }), dev('w', 'glue')], { name: 'Other', collapsed: true }),
    dev('v', 'limiter', { on: false }),
  ];
  assert.equal(chainSignature(same), sig, 'uid, folding, group name, analyzer and a switched-off device do not count');
  const louder = [dev('a', 'gate', { params: { ...getDevice('gate').defaultParams(), threshold: -20 } }), base[1]];
  assert.notEqual(chainSignature(louder), sig, 'a param');
  assert.notEqual(chainSignature([base[1], base[0]]), sig, 'the order');
  const keyOrder = [dev('a', 'gate', { params: Object.fromEntries(Object.entries(getDevice('gate').defaultParams()).reverse()) }), base[1]];
  assert.equal(chainSignature(keyOrder), sig, 'the key order of params does not count');
});

test('chainSignature carries the DSP version', () => {
  const sig = JSON.parse(chainSignature([dev('a', 'eq8')]));
  assert.equal(sig.v, 1);
  assert.equal(sig.d.length, 1);
  assert.equal(sig.d[0][0], 'eq8');
  assert.equal('analyzer' in sig.d[0][1], false);
});

test('newUid is unique and a valid token', () => {
  const set = new Set(Array.from({ length: 1000 }, newUid));
  assert.equal(set.size, 1000);
  for (const u of set) assert.match(u, /^[A-Za-z0-9_-]{1,40}$/);
});

test('flattenChain tolerates a group without a device list', () => {
  assert.deepEqual(flattenChain([{ type: 'group', uid: 'g', on: true }]), []);
});
