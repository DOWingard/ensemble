// Pure edits on the master chain item list (devices and one-level groups):
// moving items by drag-and-drop, grouping a selection, and ungrouping.
// Every function returns a new top-level array and leaves its input intact.
import { isGroup } from './model.js';

const clone = (items) => items.map((it) => (isGroup(it) ? { ...it, devices: [...it.devices] } : it));
const pruneEmpty = (items) => items.filter((it) => !isGroup(it) || it.devices.length > 0);

/** Every uid in display order with its location. */
export function walk(items) {
  const out = [];
  items.forEach((it, i) => {
    out.push({ item: it, group: null, index: i });
    if (isGroup(it)) it.devices.forEach((d, j) => out.push({ item: d, group: it, index: j }));
  });
  return out;
}

/**
 * Collapse a selection to the items a drag or group action acts on, in display
 * order: a selected group stands for all of its members.
 */
export function resolveSelection(items, uids) {
  const sel = new Set(uids);
  return walk(items)
    .filter(({ item, group }) => sel.has(item.uid) && !(group && sel.has(group.uid)))
    .map(({ item }) => item);
}

/**
 * Move the items with `uids` to `target` = { groupUid | null, index }, where index
 * is a gap position in that container as it was before the move. Groups can only
 * land at the top level. Returns the new list, or null if the move is invalid.
 */
export function moveItems(items, uids, target) {
  const moving = resolveSelection(items, uids);
  if (!moving.length) return null;
  if (target.groupUid && moving.some(isGroup)) return null;
  const next = clone(items);
  const container = target.groupUid ? next.find((it) => it.uid === target.groupUid)?.devices : next;
  if (!container) return null;
  // Anchor on the first item at or after the gap that is not itself moving.
  const movingSet = new Set(moving.map((m) => m.uid));
  let anchor = null;
  for (let i = target.index; i < container.length; i++) {
    if (!movingSet.has(container[i].uid)) {
      anchor = container[i];
      break;
    }
  }
  for (const it of next) if (isGroup(it)) it.devices = it.devices.filter((d) => !movingSet.has(d.uid));
  const top = next.filter((it) => !movingSet.has(it.uid));
  const dest = target.groupUid ? top.find((it) => it.uid === target.groupUid).devices : top;
  const at = anchor ? dest.indexOf(anchor) : dest.length;
  dest.splice(at < 0 ? dest.length : at, 0, ...moving);
  return pruneEmpty(top);
}

/**
 * Put the selected devices (and the members of selected groups) into one new
 * group at the position of the first selected item. Returns { items, group } or null.
 */
export function groupItems(items, uids, makeGroup) {
  const devices = resolveSelection(items, uids).flatMap((it) => (isGroup(it) ? it.devices : [it]));
  if (!devices.length) return null;
  const sel = new Set(uids);
  const firstTop = items.findIndex((it) => sel.has(it.uid) || (isGroup(it) && it.devices.some((d) => sel.has(d.uid))));
  const taken = new Set(devices.map((d) => d.uid));
  let next = clone(items).filter((it) => !(isGroup(it) && sel.has(it.uid)));
  for (const it of next) if (isGroup(it)) it.devices = it.devices.filter((d) => !taken.has(d.uid));
  // Count surviving top-level items before the insertion point.
  const before = items.slice(0, firstTop).filter((it) => !taken.has(it.uid) && !(isGroup(it) && sel.has(it.uid))).length;
  next = next.filter((it) => !taken.has(it.uid));
  // If the first selection came out of a group that still has members, land just after it.
  const first = items[firstTop];
  const after = isGroup(first) && !sel.has(first.uid) && first.devices.some((d) => !taken.has(d.uid)) ? 1 : 0;
  const group = makeGroup(devices);
  next.splice(before + after, 0, group);
  return { items: pruneEmpty(next), group };
}

/** Replace selected groups by their members, keeping what is audible unchanged. */
export function ungroupItems(items, uids) {
  const sel = new Set(uids);
  let changed = false;
  const next = items.flatMap((it) => {
    if (!isGroup(it) || !sel.has(it.uid)) return [it];
    changed = true;
    return it.devices.map((d) => ({ ...d, on: d.on && it.on }));
  });
  return changed ? next : null;
}

/** Remove one device or group by uid. */
export function removeItem(items, uid) {
  const next = clone(items).filter((it) => it.uid !== uid);
  for (const it of next) if (isGroup(it)) it.devices = it.devices.filter((d) => d.uid !== uid);
  return pruneEmpty(next);
}

/** Stable signature of the structure (order and grouping), for no-op detection. */
export const signature = (items) => items.map((it) => (isGroup(it) ? `[${it.uid}:${it.devices.map((d) => d.uid).join(',')}]` : it.uid)).join('|');
