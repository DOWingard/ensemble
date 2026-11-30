// Effects rack: the editor of one chain (devices and one-level groups). A page may
// hold any number of racks; each builds its DOM inside its host element, with classes
// only (no ids), and reports every edit to its host as a new immutable item list:
//   new Rack(host, { items, onChange(items, change), title })
// The rack never touches audio. The host applies the list to its strip or chain and
// forwards device meter messages with rack.onMeter(uid, msg).
//
// Interaction: click a title bar to select (Ctrl/Cmd/Shift-click toggles), drag title
// bars to reorder (into and out of groups), double-click a title bar to fold, double-
// click a group's name to rename it, right-click for group / ungroup / remove, and
// Ctrl/Cmd+G, Ctrl/Cmd+Shift+G in the rack that was clicked last.
import { logger } from './log.js';
import { deviceFrame } from './host.js';
import { loadModule } from './chain.js';
import { deviceTypes, getDevice } from './devices.js';
import { isGroup, newUid, flattenChain } from './model.js';
import { moveItems, groupItems, ungroupItems, signature, walk, resolveSelection } from './arrange.js';
import { addDevice, setDeviceParams, setItemOn, setItemCollapsed, renameGroup, removeItems, nextGroupName, diffChains } from './rack-state.js';

const log = logger('fx.rack');
const DRAG_START_PX = 5;
const GROUP_EDGE_PX = 14; // within this distance of a group's side, drops go beside the group
const AUTOSCROLL_PX = 40;
const WHEEL_GESTURE_MS = 400; // wheel nudges closer together than this are one gesture
const EMPTY_TEXT = 'No effects. Add one with “+ Add device…”.';
const NOT_LOADED = 'This effect could not be loaded.';
const NOT_SHOWN = 'This effect’s controls could not be shown.';
const DEVICE_TIP = 'Drag to reorder · double-click to fold · Ctrl/Shift-click to select several';
const GROUP_TIP = 'Drag to move the group · double-click the bar to fold it · Ctrl/Shift-click to select · double-click the name to rename';

const countText = (n) => `${n} device${n === 1 ? '' : 's'}`;

// UI modules by type once loaded (null when a module failed to load), so a render
// after the first needs no await.
const uiMods = new Map();

function loadUi(type) {
  return uiMods.has(type) ? Promise.resolve(uiMods.get(type)) : loadModule(type).then((m) => (uiMods.set(type, m ?? null), m ?? null));
}

// ---- shared by every rack of the page --------------------------------------
// One pointerdown and one keydown listener on the document, one blur listener on the
// window: installed with the first rack, removed with the last.

const racks = new Set();
let active = null; // the rack that contains the last pointerdown; shortcuts go to it
let menu = null; // { el, owner } while a context menu is open
let gesture = 0; // a new pointer gesture starts a new undo step for parameter edits

function onDocPointerDown(e) {
  gesture++;
  if (menu && !menu.el.contains(e.target)) closeMenu();
  active = null;
  for (const r of racks) if (r.el.contains(e.target)) active = r;
}

function onDocKeyDown(e) {
  if (e.key === 'Escape' && menu) closeMenu();
  active?.onKey(e);
}

function onWindowBlur() {
  closeMenu();
}

function register(rack) {
  if (racks.size === 0) {
    document.addEventListener('pointerdown', onDocPointerDown, true);
    document.addEventListener('keydown', onDocKeyDown);
    window.addEventListener('blur', onWindowBlur);
  }
  racks.add(rack);
}

function unregister(rack) {
  if (!racks.delete(rack)) return;
  if (active === rack) active = null;
  if (menu?.owner === rack) closeMenu();
  if (racks.size === 0) {
    document.removeEventListener('pointerdown', onDocPointerDown, true);
    document.removeEventListener('keydown', onDocKeyDown);
    window.removeEventListener('blur', onWindowBlur);
  }
}

/** Number of live racks on this page; a self-test checks it returns to where it started. */
export function rackCount() {
  return racks.size;
}

function openMenu(owner, x, y, entries) {
  closeMenu();
  const el = document.createElement('div');
  el.className = 'fx-menu';
  el.setAttribute('role', 'menu');
  el.tabIndex = -1;
  for (const it of entries) {
    if (!it) {
      const hr = document.createElement('hr');
      hr.setAttribute('role', 'separator');
      el.append(hr);
      continue;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    const label = document.createElement('span');
    label.textContent = it.label;
    const kbd = document.createElement('span');
    kbd.className = 'kbd';
    kbd.textContent = it.kbd || '';
    b.append(label, kbd);
    b.disabled = Boolean(it.disabled);
    b.addEventListener('click', () => {
      closeMenu();
      it.run();
    });
    el.append(b);
  }
  document.body.append(el);
  menu = { el, owner };
  const r = el.getBoundingClientRect();
  el.style.left = `${Math.max(0, Math.min(x, window.innerWidth - r.width - 6))}px`;
  el.style.top = `${Math.max(0, Math.min(y, window.innerHeight - r.height - 6))}px`;
  el.focus({ preventScroll: true });
}

function closeMenu() {
  if (!menu) return;
  menu.el.remove();
  menu = null;
}

function isTextTarget(t) {
  if (!t) return false;
  return t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || t.isContentEditable === true;
}

export class Rack {
  /**
   * @param {HTMLElement} host
   * @param {{items?: object[], onChange: (items: object[], change: object) => void, title?: string,
   *   emptyText?: string, sampleRate?: number, types?: string[], onMeterTargets?: (uids: string[]) => void,
   *   disabled?: boolean}} opts
   */
  constructor(host, opts) {
    if (!host || typeof host.append !== 'function') throw new TypeError('a rack needs a host element');
    if (!opts || typeof opts.onChange !== 'function') throw new TypeError('a rack needs an onChange callback');
    this.changeHandler = opts.onChange;
    this.targetsHandler = typeof opts.onMeterTargets === 'function' ? opts.onMeterTargets : null;
    this.sampleRate = Number.isFinite(opts.sampleRate) && opts.sampleRate > 0 ? opts.sampleRate : 48000;
    this.types = (Array.isArray(opts.types) ? opts.types : deviceTypes()).filter((t) => getDevice(t));
    this.emptyText = typeof opts.emptyText === 'string' ? opts.emptyText : EMPTY_TEXT;
    this.list = Array.isArray(opts.items) ? opts.items : [];
    this.selection = new Set();
    this.uis = new Map(); // device uid -> mounted device UI
    this.views = new Map(); // item uid -> what render drew for it
    this.errors = new Map(); // device uid -> message of a device whose audio did not start
    this.meterFailed = new Set();
    this.visible = true;
    this.disabled = false;
    this.destroyed = false;
    this.renderSeq = 0;
    this.lastTargets = null;
    this.lastWheel = 0;

    const el = document.createElement('section');
    el.className = 'fx-rackpanel';
    el.innerHTML = '<div class="fx-rackhead"><span class="fx-racktitle"></span><span class="fx-grow"></span><select class="fx-rackadd" title="Add an effect to this chain"></select></div><div class="fx-rack"></div>';
    this.el = el;
    this.head = el.querySelector('.fx-rackhead');
    this.titleEl = el.querySelector('.fx-racktitle');
    this.addSelect = el.querySelector('.fx-rackadd');
    this.rackEl = el.querySelector('.fx-rack');
    this.indicator = document.createElement('div');
    this.indicator.className = 'fx-drop-ind';

    this.addSelect.add(new Option('+ Add device…', ''));
    for (const t of this.types) this.addSelect.add(new Option(getDevice(t).name, t));
    this.addSelect.addEventListener('change', () => {
      const type = this.addSelect.value;
      this.addSelect.value = '';
      if (type && !this.disabled) this.add(type);
    });
    this.rackEl.addEventListener('contextmenu', (e) => this.onContext(e));
    this.rackEl.addEventListener('pointerdown', (e) => {
      if (e.target === this.rackEl || e.target.classList?.contains('fx-empty')) this.select([]);
    });
    this.rackEl.addEventListener(
      'wheel',
      (e) => {
        if (e.timeStamp - this.lastWheel > WHEEL_GESTURE_MS) gesture++;
        this.lastWheel = e.timeStamp;
      },
      { capture: true, passive: true },
    );

    host.append(el);
    register(this);
    for (const t of this.types) loadUi(t);
    this.setTitle(opts.title ?? '');
    this.setDisabled(opts.disabled === true);
    this.render();
  }

  get items() {
    return this.list;
  }

  // ---------------------------------------------------------------- host API

  /** Show another state of the chain (undo, discard, another target): rebuilds only what changed. */
  setItems(items) {
    if (this.destroyed) return;
    const next = Array.isArray(items) ? items : [];
    if (next === this.list) return;
    const prev = this.list;
    this.list = next;
    this.reconcile(prev, next, null);
  }

  setTitle(text) {
    const s = typeof text === 'string' ? text : String(text ?? '');
    this.titleEl.textContent = s;
    this.titleEl.hidden = s === '';
  }

  setEmptyText(text) {
    this.emptyText = typeof text === 'string' ? text : EMPTY_TEXT;
    const empty = this.rackEl.querySelector(':scope > .fx-empty');
    if (empty) empty.textContent = this.emptyText;
  }

  setSampleRate(sampleRate) {
    if (!(Number.isFinite(sampleRate) && sampleRate > 0) || sampleRate === this.sampleRate) return;
    this.sampleRate = sampleRate;
    if (!this.destroyed) this.render();
  }

  setDisabled(disabled) {
    this.disabled = disabled === true;
    this.el.classList.toggle('fx-disabled', this.disabled);
    this.addSelect.disabled = this.disabled;
    if (this.disabled && menu?.owner === this) closeMenu();
  }

  /** A hidden rack builds no device controls and wants no meters. */
  setVisible(visible) {
    const v = visible !== false;
    if (v === this.visible || this.destroyed) return;
    this.visible = v;
    this.el.hidden = !v;
    if (v) {
      this.render();
      return;
    }
    if (menu?.owner === this) closeMenu();
    this.renderSeq++;
    this.teardown();
    this.reportTargets();
  }

  onMeter(uid, msg) {
    const ui = this.uis.get(uid);
    if (!ui || this.meterFailed.has(uid)) return;
    try {
      ui.onMeter(msg);
    } catch (err) {
      // Meters arrive up to 60 times a second: report once and stop feeding that display.
      this.meterFailed.add(uid);
      log.error('device meter display failed; disabling its meter updates', { err, uid });
    }
  }

  /** Mark a device whose audio could not start (null clears the mark). */
  setDeviceError(uid, message) {
    const text = typeof message === 'string' && message ? message : null;
    if (text) this.errors.set(uid, text);
    else this.errors.delete(uid);
    this.views.get(uid)?.frame?.setError(text);
  }

  focus() {
    if (!this.destroyed) active = this;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.renderSeq++;
    this.teardown();
    this.el.remove();
    unregister(this);
  }

  // ---------------------------------------------------------------- edits

  /** Commit an edit made in this rack: state, then DOM, then the host. */
  apply(next, change, select) {
    if (this.destroyed || next === this.list) return false;
    const prev = this.list;
    this.list = next;
    if (select) this.selection = new Set(select);
    this.reconcile(prev, next, change.kind === 'params' ? change.uids : null);
    try {
      this.changeHandler(next, change);
    } catch (err) {
      log.error('change handler failed', { err, kind: change.kind });
    }
    return true;
  }

  reconcile(prev, next, editedParams) {
    const d = diffChains(prev, next);
    if (d.layout) {
      this.render();
      return;
    }
    const skip = new Set(editedParams ?? []);
    for (const uid of d.params) {
      if (skip.has(uid)) continue;
      const ui = this.uis.get(uid);
      const item = this.find(uid);
      if (ui && item) this.safe(() => ui.update(item.params), 'update', item.type);
    }
    for (const uid of d.view) this.refreshView(uid);
    if (d.view.length) this.reportTargets();
  }

  add(type) {
    const r = addDevice(this.list, type);
    if (!r) return;
    log.info('device added', { type });
    this.apply(r.items, { kind: 'add', uids: [r.device.uid], label: `Add ${getDevice(type).name}`, coalesce: null }, [r.device.uid]);
  }

  remove(uids) {
    const devices = resolveSelection(this.list, uids).flatMap((it) => (isGroup(it) ? it.devices : [it]));
    const next = removeItems(this.list, uids);
    if (next === this.list) return;
    const label = devices.length === 1 ? `Remove ${this.nameOf(devices[0])}` : `Remove ${devices.length} effects`;
    log.info(devices.length === 1 ? 'device removed' : 'devices removed', { count: devices.length });
    this.apply(next, { kind: 'remove', uids: [...uids], label, coalesce: null }, []);
  }

  group(uids = [...this.selection]) {
    const name = nextGroupName(this.list);
    const r = groupItems(this.list, uids, (devices) => ({ type: 'group', uid: newUid(), name, on: true, collapsed: false, devices }));
    if (!r) return;
    log.info('devices grouped', { group: name, devices: r.group.devices.length });
    this.apply(r.items, { kind: 'group', uids: [r.group.uid], label: 'Group effects', coalesce: null }, [r.group.uid]);
  }

  /** Groups affected by Ungroup: selected groups and the groups holding selected devices. */
  groupsFor(uids) {
    const sel = new Set(uids);
    return this.list.filter((it) => isGroup(it) && (sel.has(it.uid) || it.devices.some((d) => sel.has(d.uid)))).map((g) => g.uid);
  }

  ungroup(sel = [...this.selection]) {
    const groups = this.groupsFor(sel);
    const next = ungroupItems(this.list, groups);
    if (!next) return;
    const members = this.list.filter((it) => isGroup(it) && groups.includes(it.uid)).flatMap((g) => g.devices.map((d) => d.uid));
    log.info('groups dissolved', { groups: groups.length });
    this.apply(next, { kind: 'ungroup', uids: groups, label: 'Ungroup effects', coalesce: null }, members);
  }

  setOn(uid, on) {
    const item = this.find(uid);
    if (!item) return;
    if (isGroup(item)) log.info('group power toggled', { group: item.name, on });
    this.apply(setItemOn(this.list, uid, on), { kind: 'power', uids: [uid], label: on ? 'Effect on' : 'Effect off', coalesce: null });
  }

  fold(uid, collapsed) {
    const item = this.find(uid);
    if (!item) return;
    log.info(isGroup(item) ? 'group folded' : 'device folded', { type: item.type, collapsed });
    this.apply(setItemCollapsed(this.list, uid, collapsed), { kind: 'fold', uids: [uid], label: collapsed ? 'Fold effect' : 'Unfold effect', coalesce: null });
  }

  editParams(uid, partial) {
    const item = this.find(uid);
    if (!item || isGroup(item)) return;
    this.apply(setDeviceParams(this.list, uid, partial), { kind: 'params', uids: [uid], label: `Change ${this.nameOf(item)}`, coalesce: `params:${uid}:${gesture}` });
  }

  find(uid) {
    for (const it of this.list) {
      if (it.uid === uid) return it;
      if (isGroup(it)) for (const d of it.devices) if (d.uid === uid) return d;
    }
    return null;
  }

  nameOf(d) {
    return uiMods.get(d.type)?.name ?? getDevice(d.type)?.name ?? String(d.type);
  }

  // ---------------------------------------------------------------- rendering

  render() {
    if (this.destroyed) return;
    const seq = ++this.renderSeq;
    if (!this.visible) return;
    const missing = [...new Set(flattenChain(this.list).map((d) => d.type))].filter((t) => !uiMods.has(t));
    if (!missing.length) {
      this.renderNow();
      return;
    }
    Promise.all(missing.map(loadUi)).then(() => {
      if (seq === this.renderSeq && !this.destroyed && this.visible) this.renderNow();
    });
  }

  teardown() {
    for (const [uid, ui] of this.uis) this.safe(() => ui.destroy(), 'destroy', this.find(uid)?.type);
    this.uis.clear();
    this.views.clear();
    this.meterFailed.clear();
    this.rackEl.replaceChildren();
  }

  renderNow() {
    this.teardown();
    const live = new Set(walk(this.list).map((w) => w.item.uid));
    this.selection = new Set([...this.selection].filter((u) => live.has(u)));
    for (const uid of [...this.errors.keys()]) if (!live.has(uid)) this.errors.delete(uid);
    if (!this.list.length) {
      const empty = document.createElement('div');
      empty.className = 'fx-empty';
      empty.textContent = this.emptyText;
      this.rackEl.append(empty);
    } else {
      for (const it of this.list) this.rackEl.append(isGroup(it) ? this.renderGroup(it) : this.renderDevice(it));
      this.rackEl.append(this.indicator);
      this.paintSelection();
    }
    this.reportTargets();
  }

  renderDevice(d) {
    const uid = d.uid;
    const mod = uiMods.get(d.type) ?? null;
    const name = this.nameOf(d);
    const width = mod?.width ?? 200;
    const frame = deviceFrame(
      { name, width },
      {
        on: d.on,
        onToggle: (on) => this.setOn(uid, on),
        onRemove: () => this.remove([uid]),
      },
    );
    frame.el.dataset.uid = uid;
    const head = frame.el.querySelector('.fx-head');
    const view = { kind: 'device', uid, el: frame.el, head, frame, mod, name, width };
    this.views.set(uid, view);
    if (this.errors.has(uid)) frame.setError(this.errors.get(uid));
    this.attachHead(head, uid);
    head.addEventListener('dblclick', (e) => {
      if (e.target.closest('button, input, select')) return;
      const cur = this.find(uid);
      if (cur) this.fold(uid, !cur.collapsed);
    });
    this.showDevice(view, d);
    return frame.el;
  }

  /** Draw a device folded (title bar on end, no controls) or open (controls mounted). */
  showDevice(view, d) {
    const collapsed = d.collapsed === true;
    view.frame.setOn(d.on);
    view.el.classList.toggle('collapsed', collapsed);
    view.el.style.width = collapsed ? '' : `${view.width}px`;
    view.head.title = collapsed ? `${view.name} · double-click to unfold · drag to reorder` : DEVICE_TIP;
    if (collapsed) {
      this.unmount(view.uid);
      view.frame.body.replaceChildren();
    } else if (!this.uis.has(view.uid) && !view.frame.body.childElementCount) this.mount(view, d);
  }

  mount(view, d) {
    const body = view.frame.body;
    const say = (text) => {
      const p = document.createElement('div');
      p.className = 'fx-missing';
      p.textContent = text;
      body.replaceChildren(p);
    };
    if (!view.mod) {
      say(NOT_LOADED);
      return;
    }
    const uid = view.uid;
    try {
      const ui = view.mod.mountUI(body, { params: d.params, sampleRate: this.sampleRate, setParams: (partial) => this.editParams(uid, partial) });
      if (!ui || typeof ui.destroy !== 'function') throw new TypeError('mountUI returned no handle');
      this.uis.set(uid, ui);
    } catch (err) {
      log.error('device UI mountUI failed', { err, type: d.type, uid });
      say(NOT_SHOWN);
    }
  }

  unmount(uid) {
    const ui = this.uis.get(uid);
    if (!ui) return;
    this.uis.delete(uid);
    this.meterFailed.delete(uid);
    this.safe(() => ui.destroy(), 'destroy', this.find(uid)?.type);
  }

  renderGroup(g) {
    const uid = g.uid;
    const el = document.createElement('div');
    el.className = 'fx-group';
    el.dataset.uid = uid;
    el.innerHTML = `<div class="fx-group-head">
        <button class="fx-power" title="Turn every device in this group on/off"></button>
        <span class="fx-group-name"></span><span class="fx-group-count"></span><span class="grow"></span>
        <button class="fx-mini" data-act="ungroup" title="Ungroup (Ctrl+Shift+G)">⊟</button>
        <button class="fx-mini" data-act="remove" title="Remove the group and its devices">✕</button>
      </div><div class="fx-group-body"></div>`;
    const head = el.querySelector('.fx-group-head');
    const view = { kind: 'group', uid, el, head, body: el.querySelector('.fx-group-body'), nameEl: el.querySelector('.fx-group-name'), countEl: el.querySelector('.fx-group-count'), power: el.querySelector('.fx-power') };
    this.views.set(uid, view);
    view.power.addEventListener('click', () => {
      const cur = this.find(uid);
      if (cur) this.setOn(uid, !cur.on);
    });
    el.querySelector('[data-act="ungroup"]').addEventListener('click', () => this.ungroup([uid]));
    el.querySelector('[data-act="remove"]').addEventListener('click', () => this.remove([uid]));
    this.attachHead(head, uid);
    head.addEventListener('dblclick', (e) => {
      // The bar captures the pointer for dragging, so the event names the bar whatever was under
      // the pointer: ask the document what was.
      const under = document.elementFromPoint(e.clientX, e.clientY) ?? e.target;
      if (under.closest('button, input, select')) return;
      const cur = this.find(uid);
      if (!cur) return;
      // Open, a double-click on the name renames the group; folded, the name is part of the strip.
      if (!cur.collapsed && view.nameEl.contains(under)) {
        this.rename(uid, view.nameEl);
        return;
      }
      this.fold(uid, !cur.collapsed);
    });
    this.showGroup(view, g);
    return el;
  }

  /** Draw a group's power, name and folding; its members are drawn only while it is open. */
  showGroup(view, g) {
    const collapsed = g.collapsed === true;
    view.power.classList.toggle('on', g.on);
    view.el.classList.toggle('off', !g.on);
    view.el.classList.toggle('collapsed', collapsed);
    view.nameEl.textContent = g.name;
    view.countEl.textContent = countText(g.devices.length);
    view.head.title = collapsed ? `${g.name} · ${countText(g.devices.length)} · double-click to unfold · drag to move the group` : GROUP_TIP;
    if (collapsed) {
      for (const d of g.devices) {
        this.unmount(d.uid);
        this.views.delete(d.uid);
      }
      view.body.replaceChildren();
    } else if (!view.body.childElementCount) {
      for (const d of g.devices) view.body.append(this.renderDevice(d));
      this.paintSelection();
    }
  }

  refreshView(uid) {
    const view = this.views.get(uid);
    const item = this.find(uid);
    if (!view || !item) return;
    if (view.kind === 'group') this.showGroup(view, item);
    else this.showDevice(view, item);
  }

  rename(uid, nameEl) {
    const g = this.find(uid);
    if (!g) return;
    const input = document.createElement('input');
    input.className = 'fx-group-rename';
    input.value = g.name;
    input.maxLength = 40;
    nameEl.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      if (input.isConnected) input.replaceWith(nameEl);
      if (commit) this.apply(renameGroup(this.list, uid, input.value), { kind: 'rename', uids: [uid], label: 'Rename group', coalesce: null });
    };
    // Typing a name must not reach the page's shortcuts.
    for (const type of ['keyup', 'keypress']) input.addEventListener(type, (e) => e.stopPropagation());
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') finish(true);
      else if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
  }

  reportTargets() {
    const uids = this.visible ? flattenChain(this.list).map((d) => d.uid).filter((u) => this.uis.has(u)) : [];
    const key = uids.join(',');
    if (key === this.lastTargets) return;
    this.lastTargets = key;
    if (!this.targetsHandler) return;
    try {
      this.targetsHandler(uids);
    } catch (err) {
      log.error('meter targets handler failed', { err });
    }
  }

  safe(fn, what, type) {
    try {
      return fn();
    } catch (err) {
      log.error(`device UI ${what} failed`, { err, type });
      return null;
    }
  }

  // ---------------------------------------------------------------- selection and menu

  select(uids) {
    this.selection = new Set(uids);
    this.paintSelection();
  }

  paintSelection() {
    for (const [uid, view] of this.views) view.el.classList.toggle('selected', this.selection.has(uid));
  }

  onKey(e) {
    if (this.disabled || !this.visible || this.destroyed) return;
    if (!(e.ctrlKey || e.metaKey) || e.altKey || String(e.key).toLowerCase() !== 'g') return;
    if (isTextTarget(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.shiftKey) this.ungroup();
    else this.group();
  }

  onContext(e) {
    const el = e.target.closest('.fx-device, .fx-group');
    if (!el || !this.rackEl.contains(el) || this.disabled) return;
    e.preventDefault();
    // A device inside a group is a target in its own right, not the group.
    const uid = el.dataset.uid;
    if (!this.selection.has(uid)) this.select([uid]);
    const sel = [...this.selection];
    const n = resolveSelection(this.list, sel).flatMap((it) => (isGroup(it) ? it.devices : [it])).length;
    const groups = this.groupsFor(sel);
    openMenu(this, e.clientX, e.clientY, [
      { label: n > 1 ? `Group ${n} devices` : 'Group', kbd: 'Ctrl+G', run: () => this.group(sel), disabled: !n },
      { label: groups.length > 1 ? `Ungroup ${groups.length} groups` : 'Ungroup', kbd: 'Ctrl+Shift+G', run: () => this.ungroup(sel), disabled: !groups.length },
      null,
      { label: sel.length > 1 ? `Remove ${sel.length} items` : 'Remove', kbd: '', run: () => this.remove(sel) },
    ]);
  }

  // ---------------------------------------------------------------- dragging

  attachHead(head, uid) {
    head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || this.disabled || e.target.closest('button, input, select')) return;
      e.preventDefault();
      e.stopPropagation(); // a device head inside a group must not also grab the group
      if (e.ctrlKey || e.metaKey || e.shiftKey) {
        const s = new Set(this.selection);
        if (s.has(uid)) s.delete(uid);
        else s.add(uid);
        this.select([...s]);
        return;
      }
      if (!this.selection.has(uid)) this.select([uid]);
      this.startDrag(e, uid, head);
    });
  }

  startDrag(e, uid, head) {
    const st = { x0: e.clientX, y0: e.clientY, started: false, target: null, uids: null, hasGroup: false };
    head.setPointerCapture?.(e.pointerId);
    const move = (ev) => {
      if (!st.started) {
        if (Math.hypot(ev.clientX - st.x0, ev.clientY - st.y0) < DRAG_START_PX) return;
        st.started = true;
        st.uids = [...this.selection];
        const moving = new Set(st.uids);
        st.hasGroup = this.list.some((it) => isGroup(it) && moving.has(it.uid));
        for (const u of st.uids) this.views.get(u)?.el.classList.add('dragging');
        document.body.classList.add('fx-dragging');
      }
      this.autoscroll(ev.clientX);
      st.target = this.findGap(ev.clientX, ev.clientY, !st.hasGroup);
      this.showIndicator(st.target);
    };
    const up = () => {
      head.removeEventListener('pointermove', move);
      head.removeEventListener('pointerup', up);
      head.removeEventListener('pointercancel', up);
      document.body.classList.remove('fx-dragging');
      for (const view of this.views.values()) view.el.classList.remove('dragging');
      this.indicator.style.display = 'none';
      if (!st.started) {
        this.select([uid]); // a plain click narrows a multi-selection to this item
        return;
      }
      if (!st.target || this.destroyed) return;
      const next = moveItems(this.list, st.uids, st.target);
      if (!next) {
        log.warn('drop rejected', { uids: st.uids, target: st.target.groupUid ? 'group' : 'top level' });
        return;
      }
      if (signature(next) === signature(this.list)) return;
      const n = resolveSelection(this.list, st.uids).flatMap((it) => (isGroup(it) ? it.devices : [it])).length;
      log.info('devices moved', { count: n, into: st.target.groupUid ? 'group' : 'top level', index: st.target.index });
      this.apply(next, { kind: 'move', uids: st.uids, label: n === 1 ? 'Move effect' : `Move ${n} effects`, coalesce: null }, st.uids);
    };
    head.addEventListener('pointermove', move);
    head.addEventListener('pointerup', up);
    head.addEventListener('pointercancel', up);
  }

  autoscroll(x) {
    const r = this.rackEl.getBoundingClientRect();
    if (x < r.left + AUTOSCROLL_PX) this.rackEl.scrollLeft -= 12;
    else if (x > r.right - AUTOSCROLL_PX) this.rackEl.scrollLeft += 12;
  }

  /** Nearest insertion gap to the pointer: inside a group when well within it, else top level. */
  findGap(x, y, allowInner) {
    const gapsOf = (els) => {
      const gaps = els.map((el, i) => ({ i, x: el.getBoundingClientRect().left }));
      if (els.length) gaps.push({ i: els.length, x: els[els.length - 1].getBoundingClientRect().right });
      return gaps;
    };
    const nearest = (gaps) => gaps.reduce((best, g) => (Math.abs(g.x - x) < Math.abs(best.x - x) ? g : best), gaps[0]);
    if (allowInner) {
      for (const g of this.list.filter(isGroup)) {
        const view = this.views.get(g.uid);
        const r = view?.el.getBoundingClientRect();
        // A folded group shows no members to drop between: a drop on it lands beside it.
        if (g.collapsed || !r || x < r.left + GROUP_EDGE_PX || x > r.right - GROUP_EDGE_PX || y < r.top || y > r.bottom) continue;
        const devEls = g.devices.map((d) => this.views.get(d.uid)?.el).filter(Boolean);
        const gap = nearest(gapsOf(devEls));
        const body = view.body.getBoundingClientRect();
        return gap && { groupUid: g.uid, index: gap.i, x: gap.x, top: body.top, bottom: body.bottom };
      }
    }
    const topEls = this.list.map((it) => this.views.get(it.uid)?.el).filter(Boolean);
    const gap = nearest(gapsOf(topEls));
    const r = this.rackEl.getBoundingClientRect();
    return gap && { groupUid: null, index: gap.i, x: gap.x, top: r.top + 6, bottom: r.bottom - 6 };
  }

  showIndicator(t) {
    const ind = this.indicator;
    if (!t) {
      ind.style.display = 'none';
      return;
    }
    const r = this.rackEl.getBoundingClientRect();
    ind.style.display = 'block';
    ind.style.left = `${t.x - r.left + this.rackEl.scrollLeft - 3}px`;
    ind.style.top = `${t.top - r.top}px`;
    ind.style.height = `${t.bottom - t.top}px`;
  }
}
