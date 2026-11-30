import { test } from 'node:test';
import assert from 'node:assert/strict';
import { moveItems, groupItems, ungroupItems, removeItem, signature } from '../src/arrange.js';
import { flattenChain } from '../src/chain.js';

const dev = (uid, on = true) => ({ uid, type: 'x', on, params: {} });
const grp = (uid, devices, on = true) => ({ type: 'group', uid, name: uid, on, devices });
const mk = (devs) => grp('G', devs);

test('move a device to the front and to the end', () => {
  const items = [dev('a'), dev('b'), dev('c')];
  assert.equal(signature(moveItems(items, ['c'], { groupUid: null, index: 0 })), 'c|a|b');
  assert.equal(signature(moveItems(items, ['a'], { groupUid: null, index: 3 })), 'b|c|a');
  assert.equal(signature(moveItems(items, ['a'], { groupUid: null, index: 1 })), 'a|b|c'); // gap right after itself
  assert.equal(signature(items), 'a|b|c'); // input untouched
});

test('move several selected devices keeps their order', () => {
  const items = [dev('a'), dev('b'), dev('c'), dev('d')];
  assert.equal(signature(moveItems(items, ['d', 'a'], { groupUid: null, index: 2 })), 'b|a|d|c');
});

test('devices move into and out of groups; empty groups vanish', () => {
  const items = [dev('a'), grp('G', [dev('b')]), dev('c')];
  assert.equal(signature(moveItems(items, ['c'], { groupUid: 'G', index: 0 })), 'a|[G:c,b]');
  assert.equal(signature(moveItems(items, ['b'], { groupUid: null, index: 3 })), 'a|c|b');
  assert.equal(moveItems(items, ['G'], { groupUid: 'G', index: 0 }), null); // no nesting
});

test('moving a group carries its members', () => {
  const items = [dev('a'), grp('G', [dev('b'), dev('c')]), dev('d')];
  assert.equal(signature(moveItems(items, ['G', 'b'], { groupUid: null, index: 0 })), '[G:b,c]|a|d');
});

test('group a selection at the first selected position', () => {
  const items = [dev('a'), dev('b'), dev('c'), dev('d')];
  const r = groupItems(items, ['d', 'b'], (devices) => mk(devices));
  assert.equal(signature(r.items), 'a|[G:b,d]|c');
});

test('grouping pulls members out of other groups and absorbs selected groups', () => {
  const items = [grp('H', [dev('a'), dev('b')]), dev('c'), grp('K', [dev('d')])];
  const r = groupItems(items, ['b', 'K'], (devices) => mk(devices));
  assert.equal(signature(r.items), '[H:a]|[G:b,d]|c');
});

test('ungroup preserves what was audible', () => {
  const items = [grp('G', [dev('a', true), dev('b', false)], false), dev('c')];
  const out = ungroupItems(items, ['G']);
  assert.equal(signature(out), 'a|b|c');
  assert.deepEqual(out.map((d) => d.on), [false, false, true]);
});

test('group power gates members in the flat signal chain', () => {
  const items = [grp('G', [dev('a'), dev('b', false)], false), dev('c')];
  assert.deepEqual(flattenChain(items).map((d) => `${d.uid}:${d.on}`), ['a:false', 'b:false', 'c:true']);
  items[0].on = true;
  assert.deepEqual(flattenChain(items).map((d) => `${d.uid}:${d.on}`), ['a:true', 'b:false', 'c:true']);
});

test('remove a device from a group and drop the group when empty', () => {
  const items = [grp('G', [dev('a')]), dev('b')];
  assert.equal(signature(removeItem(items, 'a')), 'b');
});

test('a saved chain keeps which devices and groups are folded, and nothing else decides it', async () => {
  const { normalizeChain } = await import('../src/chain.js');
  const chain = await normalizeChain([
    { type: 'glue', collapsed: true },
    { type: 'eq8' },
    { type: 'group', name: 'G', collapsed: true, devices: [{ type: 'gate', collapsed: 'yes' }, { type: 'saturator', collapsed: true }] },
    { type: 'group', name: 'H', devices: [{ type: 'eq8' }] },
  ]);
  assert.deepEqual(chain.map((it) => (it.type === 'group' ? it.devices.map((d) => d.collapsed) : it.collapsed)), [true, false, [false, true], [false]]);
  assert.deepEqual(chain.filter((it) => it.type === 'group').map((g) => g.collapsed), [true, false]);
  // Folding is a matter of display: the audio graph sees the same devices either way.
  assert.deepEqual(flattenChain(chain).map((d) => [d.type, d.on]), [['glue', true], ['eq8', true], ['gate', true], ['saturator', true], ['eq8', true]]);
});
