import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDevice, setDeviceParams, setItemOn, setItemCollapsed, renameGroup, removeItems, effectiveOn, nextGroupName, diffChains } from '../src/rack-state.js';
import { moveItems, groupItems, ungroupItems } from '../src/arrange.js';
import { getDevice } from '../src/devices.js';

function freeze(v) {
  if (v && typeof v === 'object') {
    for (const k of Object.keys(v)) freeze(v[k]);
    Object.freeze(v);
  }
  return v;
}

const dev = (uid, type = 'eq8', extra = {}) => ({ uid, type, on: true, collapsed: false, params: getDevice(type).defaultParams(), ...extra });
const grp = (uid, devices, extra = {}) => ({ type: 'group', uid, name: 'Group 1', on: true, collapsed: false, devices, ...extra });
const chain = () => freeze([dev('a', 'gate'), grp('g', [dev('b', 'glue'), dev('c', 'saturator')]), dev('d', 'limiter')]);
const snapshot = (v) => JSON.parse(JSON.stringify(v));

test('addDevice appends a device with defaults, or returns null for an unknown type', () => {
  const items = chain();
  const before = snapshot(items);
  const r = addDevice(items, 'eq8', 'new1');
  assert.deepEqual(r.device, { uid: 'new1', type: 'eq8', on: true, collapsed: false, params: getDevice('eq8').defaultParams() });
  assert.equal(r.items.length, 4);
  assert.equal(r.items[3], r.device);
  assert.equal(r.items[0], items[0], 'untouched items are shared');
  assert.deepEqual(items, before, 'input untouched');
  assert.equal(addDevice(items, 'reverb'), null);
  assert.equal(addDevice(items, 'constructor'), null);
  assert.equal(typeof addDevice([], 'gate').device.uid, 'string');
});

test('setDeviceParams merges into a device, top level or grouped; a group or unknown uid is a no-op', () => {
  const items = chain();
  const before = snapshot(items);
  const next = setDeviceParams(items, 'b', { threshold: -30 });
  assert.equal(next[1].devices[0].params.threshold, -30);
  assert.equal(next[1].devices[0].params.ratio, items[1].devices[0].params.ratio);
  assert.equal(next[0], items[0]);
  assert.equal(next[2], items[2]);
  assert.equal(next[1].devices[1], items[1].devices[1]);
  assert.deepEqual(items, before);
  assert.equal(setDeviceParams(items, 'zz', { a: 1 }), items);
  assert.equal(setDeviceParams(items, 'g', { a: 1 }), items);
  assert.equal(setDeviceParams(items, 'a', { threshold: -10 })[0].params.threshold, -10);
});

test('setItemOn and setItemCollapsed act on devices and groups; same value or unknown uid gives the same array', () => {
  const items = chain();
  const off = setItemOn(items, 'g', false);
  assert.equal(off[1].on, false);
  assert.equal(off[1].devices, items[1].devices, 'members shared');
  assert.equal(setItemOn(items, 'c', false)[1].devices[1].on, false);
  assert.equal(setItemOn(items, 'a', true), items);
  assert.equal(setItemOn(items, 'zz', false), items);
  const folded = setItemCollapsed(items, 'd', true);
  assert.equal(folded[2].collapsed, true);
  assert.equal(setItemCollapsed(items, 'g', true)[1].collapsed, true);
  assert.equal(setItemCollapsed(items, 'a', false), items);
  assert.equal(setItemCollapsed(items, 'zz', true), items);
});

test('renameGroup trims and cuts to 40; empty or a device uid changes nothing', () => {
  const items = chain();
  assert.equal(renameGroup(items, 'g', '  Vocals  ')[1].name, 'Vocals');
  assert.equal(renameGroup(items, 'g', 'x'.repeat(50))[1].name, 'x'.repeat(40));
  assert.equal(renameGroup(items, 'g', '   '), items);
  assert.equal(renameGroup(items, 'g', 'Group 1'), items);
  assert.equal(renameGroup(items, 'a', 'Name'), items);
  assert.equal(renameGroup(items, 'zz', 'Name'), items);
});

test('removeItems removes devices and groups; an emptied group vanishes', () => {
  const items = chain();
  const before = snapshot(items);
  assert.deepEqual(removeItems(items, ['a']).map((it) => it.uid), ['g', 'd']);
  assert.deepEqual(removeItems(items, ['g']).map((it) => it.uid), ['a', 'd']);
  const one = removeItems(items, ['b']);
  assert.deepEqual(one[1].devices.map((d) => d.uid), ['c']);
  assert.deepEqual(removeItems(items, ['b', 'c']).map((it) => it.uid), ['a', 'd']);
  assert.equal(removeItems(items, ['zz']), items);
  assert.equal(removeItems(items, []), items);
  assert.equal(removeItems(items, ['a'])[1], items[2], 'untouched items are shared');
  assert.deepEqual(items, before);
});

test('effectiveOn includes the group power', () => {
  const items = freeze([dev('a', 'gate', { on: false }), grp('g', [dev('b'), dev('c', 'eq8', { on: false })], { on: false }), grp('h', [dev('e')])]);
  assert.equal(effectiveOn(items, 'a'), false);
  assert.equal(effectiveOn(items, 'b'), false, 'on device in an off group');
  assert.equal(effectiveOn(items, 'c'), false);
  assert.equal(effectiveOn(items, 'e'), true);
  assert.equal(effectiveOn(items, 'g'), false);
  assert.equal(effectiveOn(items, 'h'), true);
  assert.equal(effectiveOn(items, 'zz'), false);
});

test('nextGroupName fills gaps', () => {
  assert.equal(nextGroupName([]), 'Group 1');
  assert.equal(nextGroupName(freeze([grp('g', [dev('a')]), grp('h', [dev('b')], { name: 'Group 3' })])), 'Group 2');
  assert.equal(nextGroupName(freeze([grp('g', [dev('a')]), grp('h', [dev('b')], { name: 'Group 2' })])), 'Group 3');
  assert.equal(nextGroupName(freeze([grp('g', [dev('a')], { name: 'Drums' })])), 'Group 1');
});

const EMPTY = { order: false, layout: false, on: [], params: [], view: [] };

test('diffChains: identical lists and equal copies are empty', () => {
  const items = chain();
  assert.deepEqual(diffChains(items, items), EMPTY);
  assert.deepEqual(diffChains(items, snapshot(items)), EMPTY);
});

test('diffChains: a param edit is only params', () => {
  const items = chain();
  assert.deepEqual(diffChains(items, setDeviceParams(items, 'c', { drive: 9 })), { ...EMPTY, params: ['c'] });
  const same = setDeviceParams(items, 'c', {});
  assert.deepEqual(diffChains(items, same), EMPTY, 'a new params object with equal values is no change');
});

test('diffChains: a fold or a rename is only view', () => {
  const items = chain();
  assert.deepEqual(diffChains(items, setItemCollapsed(items, 'b', true)), { ...EMPTY, view: ['b'] });
  assert.deepEqual(diffChains(items, setItemCollapsed(items, 'g', true)), { ...EMPTY, view: ['g'] });
  assert.deepEqual(diffChains(items, renameGroup(items, 'g', 'Bus')), { ...EMPTY, view: ['g'] });
});

test('diffChains: a move is order and layout', () => {
  const items = chain();
  const moved = moveItems(items, ['d'], { groupUid: null, index: 0 });
  const d = diffChains(items, moved);
  assert.equal(d.order, true);
  assert.equal(d.layout, true);
  assert.deepEqual([d.on, d.params, d.view], [[], [], []]);
});

test('diffChains: regrouping without reordering is layout only', () => {
  const items = chain();
  const regrouped = groupItems(items, ['a'], (devices) => ({ type: 'group', uid: 'h', name: 'Group 2', on: true, collapsed: false, devices })).items;
  assert.deepEqual(diffChains(items, regrouped), { ...EMPTY, layout: true });
  const ungrouped = ungroupItems(items, ['g']);
  assert.deepEqual(diffChains(items, ungrouped), { ...EMPTY, layout: true });
});

test('diffChains: group power changes on for every member, and view for the group', () => {
  const items = chain();
  assert.deepEqual(diffChains(items, setItemOn(items, 'g', false)), { ...EMPTY, on: ['b', 'c'], view: ['g'] });
  assert.deepEqual(diffChains(items, setItemOn(items, 'a', false)), { ...EMPTY, on: ['a'], view: ['a'] });
  const memberOff = setItemOn(setItemOn(items, 'b', false), 'g', false);
  assert.deepEqual(diffChains(setItemOn(items, 'b', false), memberOff).on, ['c'], 'a member already off does not change');
});

test('diffChains: added and removed devices are layout and order, not on or params', () => {
  const items = chain();
  const added = addDevice(items, 'gate', 'n').items;
  assert.deepEqual(diffChains(items, added), { ...EMPTY, order: true, layout: true });
  assert.deepEqual(diffChains(items, removeItems(items, ['a'])), { ...EMPTY, order: true, layout: true });
});
