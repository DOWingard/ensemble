// Pure, immutable edits a rack makes to a chain (devices and one-level groups).
// Every edit returns a new top-level array that shares the items it did not touch;
// an edit that changes nothing (an unknown uid, the value it already has) returns
// the input array itself, so `next === items` means "no change".
// Moving, grouping and ungrouping live in arrange.js.
import { getDevice } from './devices.js';
import { isGroup, newUid, flattenChain } from './model.js';
import { signature } from './arrange.js';

const MAX_NAME = 40;

/** Append a device of `type` with its default params; null for an unknown type. */
export function addDevice(items, type, uid = newUid()) {
  const desc = getDevice(type);
  if (!desc) return null;
  const device = { uid, type, on: true, collapsed: false, params: desc.defaultParams() };
  return { items: [...items, device], device };
}

/** Replace the item with `uid` (top level or inside a group) by `fn(item, group)`. */
function mapItem(items, uid, fn) {
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.uid === uid) {
      const next = fn(it, null);
      if (next === it) return items;
      const out = items.slice();
      out[i] = next;
      return out;
    }
    if (!isGroup(it)) continue;
    const j = it.devices.findIndex((d) => d.uid === uid);
    if (j < 0) continue;
    const d = fn(it.devices[j], it);
    if (d === it.devices[j]) return items;
    const devices = it.devices.slice();
    devices[j] = d;
    const out = items.slice();
    out[i] = { ...it, devices };
    return out;
  }
  return items;
}

/** Merge `partial` into a device's params. */
export function setDeviceParams(items, uid, partial) {
  return mapItem(items, uid, (it) => (isGroup(it) ? it : { ...it, params: { ...it.params, ...partial } }));
}

/** Power of a device or a group. */
export function setItemOn(items, uid, on) {
  const v = Boolean(on);
  return mapItem(items, uid, (it) => (it.on === v ? it : { ...it, on: v }));
}

/** Folding of a device or a group (display only). */
export function setItemCollapsed(items, uid, collapsed) {
  const v = Boolean(collapsed);
  return mapItem(items, uid, (it) => (it.collapsed === v ? it : { ...it, collapsed: v }));
}

/** Rename a group: trimmed and cut to 40 characters; an empty name changes nothing. */
export function renameGroup(items, uid, name) {
  const s = typeof name === 'string' ? name.trim().slice(0, MAX_NAME).trim() : '';
  if (!s) return items;
  return mapItem(items, uid, (it) => (!isGroup(it) || it.name === s ? it : { ...it, name: s }));
}

/** Remove devices and groups by uid; a group left without devices vanishes. */
export function removeItems(items, uids) {
  const gone = new Set(uids);
  if (!gone.size) return items;
  let changed = false;
  const out = [];
  for (const it of items) {
    if (gone.has(it.uid)) {
      changed = true;
      continue;
    }
    if (isGroup(it) && it.devices.some((d) => gone.has(d.uid))) {
      changed = true;
      const devices = it.devices.filter((d) => !gone.has(d.uid));
      if (devices.length) out.push({ ...it, devices });
      continue;
    }
    out.push(it);
  }
  return changed ? out : items;
}

/** Whether a device (or group) is audible: its own power and its group's; false if unknown. */
export function effectiveOn(items, uid) {
  for (const it of items) {
    if (it.uid === uid) return Boolean(it.on);
    if (!isGroup(it)) continue;
    const d = it.devices.find((x) => x.uid === uid);
    if (d) return Boolean(d.on && it.on);
  }
  return false;
}

/** 'Group N' with the smallest N >= 1 that no group uses. */
export function nextGroupName(items) {
  const used = new Set(items.filter(isGroup).map((g) => g.name));
  let n = 1;
  while (used.has(`Group ${n}`)) n++;
  return `Group ${n}`;
}

function index(items) {
  const map = new Map(); // uid -> { item, group }
  for (const it of items) {
    map.set(it.uid, { item: it, group: null });
    if (isGroup(it)) for (const d of it.devices) map.set(d.uid, { item: d, group: it });
  }
  return map;
}

/**
 * What changed from `prev` to `next`, so a view can update without rebuilding:
 * `order` the flat device order, `layout` the order or grouping, `on` devices whose
 * audible state changed, `params` devices whose params changed, `view` items whose
 * folding, group name or own power changed.
 */
export function diffChains(prev, next) {
  const flatPrev = flattenChain(prev);
  const flatNext = flattenChain(next);
  const order = flatPrev.length !== flatNext.length || flatPrev.some((d, i) => d.uid !== flatNext[i].uid);
  const layout = signature(prev) !== signature(next);
  const before = index(prev);
  const on = [];
  const params = [];
  const view = [];
  const wasOn = new Map(flatPrev.map((d) => [d.uid, Boolean(d.on)]));
  for (const d of flatNext) if (wasOn.has(d.uid) && wasOn.get(d.uid) !== Boolean(d.on)) on.push(d.uid);
  for (const [uid, { item }] of index(next)) {
    const was = before.get(uid);
    if (!was || was.item === item) continue;
    const a = was.item;
    if (!isGroup(item) && !isGroup(a) && a.params !== item.params && JSON.stringify(a.params) !== JSON.stringify(item.params)) params.push(uid);
    if (Boolean(a.collapsed) !== Boolean(item.collapsed) || Boolean(a.on) !== Boolean(item.on) || (isGroup(item) && a.name !== item.name)) view.push(uid);
  }
  return { order, layout, on, params, view };
}
