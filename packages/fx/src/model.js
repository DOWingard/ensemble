// The chain model: plain JSON items (devices and one-level groups) as a host stores
// them in its project. Nothing here touches the DOM or Web Audio, so the same rules
// apply in a page, in a worklet, on a server and in tests.
import { getDevice } from './devices.js';
import { logger } from './log.js';

const log = logger('fx.model');

/** Bumped whenever any device's output for the same input and params changes (cache keys depend on it). */
export const FX_DSP_VERSION = 1;

const MAX_NAME = 40;
const UID_RE = /^[A-Za-z0-9_-]{1,40}$/;

let uidCounter = 0;
export const newUid = () => `fx${Date.now().toString(36)}${(uidCounter++).toString(36)}`;

// The saved chain is a list of items: devices, or groups { type: 'group', uid,
// name, on, devices } holding devices (one level, no nesting). A group's power
// gates all of its members; audio processing only ever sees the flat list.
export const isGroup = (it) => it?.type === 'group';

/** Flat device list in signal order, with each device's effective on-state. */
export function flattenChain(items) {
  return items.flatMap((it) => (isGroup(it) ? (Array.isArray(it.devices) ? it.devices : []).map((d) => ({ ...d, on: d.on && it.on })) : [it]));
}

/** The devices the audio path runs: effectively on and known to the registry. */
export function activeDevices(items) {
  return flattenChain(Array.isArray(items) ? items : []).filter((d) => d && d.on && getDevice(d.type));
}

/**
 * Load a saved chain: fill in params added to a device since it was saved, drop
 * unknown types and empty groups, give repeated or missing uids fresh ones. Values
 * are kept exactly as saved (no clamping), so loading never changes a sound.
 * Synchronous; awaiting the result also works.
 */
export function normalizeChain(items) {
  const seen = new Set();
  const uid = (u) => {
    const v = typeof u === 'string' && !seen.has(u) ? u : newUid();
    seen.add(v);
    return v;
  };
  const device = (d) => {
    const desc = d && typeof d === 'object' ? getDevice(d.type) : null;
    if (!desc) {
      log.warn('dropping unknown device from saved chain', { type: d?.type === undefined ? undefined : String(d.type) });
      return null;
    }
    // `collapsed` is how the device is shown in the rack (folded to its title strip); it never reaches the audio graph.
    return { uid: uid(d.uid), type: d.type, on: d.on !== false, collapsed: d.collapsed === true, params: { ...desc.defaultParams(), ...(d.params && typeof d.params === 'object' ? d.params : {}) } };
  };
  const out = [];
  for (const it of Array.isArray(items) ? items : []) {
    if (isGroup(it)) {
      const groupUid = uid(it.uid);
      const devices = (Array.isArray(it.devices) ? it.devices : []).map(device).filter(Boolean);
      if (devices.length) out.push({ type: 'group', uid: groupUid, name: String(it.name || 'Group'), on: it.on !== false, collapsed: it.collapsed === true, devices });
    } else {
      const d = device(it);
      if (d) out.push(d);
    }
  }
  return out;
}

/** JSON with object keys sorted at every level, so equal values give equal strings. */
function stable(v) {
  return JSON.stringify(sortKeys(v));
}

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sortKeys(v[k]);
    return out;
  }
  return v;
}

/**
 * Strict form of `normalizeChain` for untrusted input (HTTP bodies, agent tools):
 * params are sanitised to complete, in-range values; uids must be short tokens; a
 * group inside a group is dissolved into its parent; group names are 1..40
 * characters; at most `maxDevices` devices (flat count) are kept. Every repair adds
 * one line to `problems`. Idempotent: sanitising the result changes nothing and
 * reports nothing.
 */
export function sanitizeChain(items, { maxDevices = 32 } = {}) {
  const problems = [];
  const seen = new Set();
  let count = 0;
  let cut = false;
  if (!Array.isArray(items)) {
    if (items !== undefined && items !== null) problems.push('chain is not a list; emptied');
    return { items: [], problems };
  }
  const uid = (u) => {
    if (typeof u === 'string' && UID_RE.test(u) && !seen.has(u)) {
      seen.add(u);
      return u;
    }
    problems.push(u === undefined ? 'missing uid replaced' : seen.has(u) ? `duplicate uid "${String(u).slice(0, 40)}" replaced` : 'invalid uid replaced');
    let v;
    do v = newUid();
    while (seen.has(v));
    seen.add(v);
    return v;
  };
  const device = (d) => {
    if (!d || typeof d !== 'object') {
      problems.push('an entry that is not a device was dropped');
      return null;
    }
    const desc = getDevice(d.type);
    if (!desc) {
      problems.push(`unknown device type "${String(d.type).slice(0, 40)}" dropped`);
      return null;
    }
    if (count >= maxDevices) {
      if (!cut) problems.push(`chain cut to ${maxDevices} devices`);
      cut = true;
      return null;
    }
    count++;
    const given = { ...desc.defaultParams(), ...(d.params && typeof d.params === 'object' && !Array.isArray(d.params) ? d.params : {}) };
    const params = desc.sanitizeParams(given);
    if (stable(params) !== stable(given) || (d.params !== undefined && (typeof d.params !== 'object' || d.params === null || Array.isArray(d.params)))) problems.push(`params of ${d.type} repaired`);
    return { uid: uid(d.uid), type: d.type, on: d.on !== false, collapsed: d.collapsed === true, params };
  };
  const groupName = (name) => {
    const s = (typeof name === 'string' ? name.trim().slice(0, MAX_NAME).trim() : '') || 'Group';
    if (s !== name) problems.push('group name repaired');
    return s;
  };
  const out = [];
  for (const it of items) {
    if (!isGroup(it)) {
      const d = device(it);
      if (d) out.push(d);
      continue;
    }
    const name = groupName(it.name);
    const groupUid = uid(it.uid);
    const devices = [];
    for (const m of Array.isArray(it.devices) ? it.devices : []) {
      if (isGroup(m)) {
        // One level only: a nested group's members join its parent, keeping what is audible.
        problems.push('group inside a group dissolved');
        for (const inner of Array.isArray(m.devices) ? m.devices : []) {
          const d = device(inner && typeof inner === 'object' ? { ...inner, on: inner.on !== false && m.on !== false } : inner);
          if (d) devices.push(d);
        }
        continue;
      }
      const d = device(m);
      if (d) devices.push(d);
    }
    if (!devices.length) {
      problems.push('empty group dropped');
      continue;
    }
    out.push({ type: 'group', uid: groupUid, name, on: it.on !== false, collapsed: it.collapsed === true, devices });
  }
  return { items: out, problems };
}

/** Latency in samples of the active devices, exact (fractions kept). */
export function chainLatency(items, sampleRate) {
  let total = 0;
  for (const d of activeDevices(items)) total += getDevice(d.type).latency(d.params, sampleRate);
  return total;
}

/**
 * A string that is equal for two chains exactly when they sound the same: uids,
 * folding, group names, switched-off devices and display-only params do not enter
 * it. For cache keys.
 */
export function chainSignature(items) {
  return JSON.stringify({
    v: FX_DSP_VERSION,
    d: activeDevices(items).map((d) => {
      const desc = getDevice(d.type);
      return [d.type, sortKeys(desc.soundParams(desc.sanitizeParams(d.params)))];
    }),
  });
}
