// The parts of the page that draw and take input (timeline, channel headers, effects panel,
// Samples sidebar), run under Node against a small stand-in for the browser's document. It is not
// a browser: nothing is laid out or painted, and the effects rack itself is replaced by a recorder.
// What this proves is that the modules build their elements, react to input and call the app the
// way the app expects; how it looks and sounds needs the application.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// ---------------------------------------------------------------- a stand-in document

const matchesOne = (el, sel) => {
  const m = sel.trim().match(/^([a-z]+)?((?:\.[\w-]+)*)$/i);
  if (!m) throw new Error(`selector not supported by the stand-in document: ${sel}`);
  if (m[1] && el.tagName !== m[1].toUpperCase()) return false;
  return m[2].split('.').filter(Boolean).every((c) => el.classList.contains(c));
};

class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.childNodes = [];
    this.parentNode = null;
    this.dataset = {};
    this.attrs = {};
    this.listeners = {};
    this.classes = new Set();
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.rect = { left: 0, top: 0, width: 0, height: 0 };
    const props = {};
    this.style = new Proxy(props, {
      get: (t, k) => (k === 'setProperty' ? (name, v) => (t[name] = v) : k === 'getPropertyValue' ? (name) => t[name] ?? '' : t[k]),
      set: (t, k, v) => ((t[k] = v), true),
    });
    const el = this;
    this.classList = {
      add: (...c) => c.forEach((x) => el.classes.add(x)),
      remove: (...c) => c.forEach((x) => el.classes.delete(x)),
      contains: (c) => el.classes.has(c),
      toggle: (c, force) => {
        const on = force === undefined ? !el.classes.has(c) : Boolean(force);
        if (on) el.classes.add(c);
        else el.classes.delete(c);
        return on;
      },
    };
  }
  get className() {
    return [...this.classes].join(' ');
  }
  set className(v) {
    this.classes = new Set(String(v).split(/\s+/).filter(Boolean));
  }
  get id() {
    return this.attrs.id ?? '';
  }
  set id(v) {
    this.attrs.id = v;
  }
  get children() {
    return this.childNodes.filter((n) => n instanceof FakeElement);
  }
  get options() {
    return this.children;
  }
  get parentElement() {
    return this.parentNode;
  }
  get isContentEditable() {
    return false;
  }
  get offsetWidth() {
    return 0;
  }
  get textContent() {
    return this.childNodes.map((n) => (typeof n === 'string' ? n : n.textContent)).join('');
  }
  set textContent(v) {
    for (const n of this.children) n.parentNode = null;
    this.childNodes = v === '' ? [] : [String(v)];
  }
  take(nodes) {
    return nodes.map((n) => {
      if (n instanceof FakeElement) {
        n.remove();
        n.parentNode = this;
        return n;
      }
      return String(n);
    });
  }
  append(...nodes) {
    this.childNodes.push(...this.take(nodes));
  }
  prepend(...nodes) {
    this.childNodes.unshift(...this.take(nodes));
  }
  replaceChildren(...nodes) {
    for (const n of this.children) n.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  remove() {
    const p = this.parentNode;
    if (!p) return;
    p.childNodes.splice(p.childNodes.indexOf(this), 1);
    this.parentNode = null;
    if (document.activeElement === this) {
      document.activeElement = null;
      this.fire('blur', {}, false);
    }
  }
  place(nodes, offset) {
    const p = this.parentNode;
    if (!p) return;
    const taken = p.take(nodes);
    p.childNodes.splice(p.childNodes.indexOf(this) + offset, 0, ...taken);
  }
  before(...nodes) {
    this.place(nodes, 0);
  }
  after(...nodes) {
    this.place(nodes, 1);
  }
  replaceWith(node) {
    const p = this.parentNode;
    if (!p) return;
    node.remove();
    const i = p.childNodes.indexOf(this);
    p.childNodes[i] = node;
    node.parentNode = p;
    this.parentNode = null;
    if (document.activeElement === this) {
      document.activeElement = null;
      this.fire('blur', {}, false);
    }
  }
  contains(node) {
    for (let n = node; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  matches(sel) {
    return sel.split(',').some((s) => matchesOne(this, s));
  }
  closest(sel) {
    for (let n = this; n; n = n.parentNode) if (n.matches(sel)) return n;
    return null;
  }
  *descendants() {
    for (const c of this.children) {
      yield c;
      yield* c.descendants();
    }
  }
  querySelectorAll(sel) {
    const scoped = sel.match(/^:scope > (.+)$/);
    if (scoped) return this.children.filter((c) => c.matches(scoped[1]));
    return [...this.descendants()].filter((c) => c.matches(sel));
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  getAttribute(k) {
    return this.attrs[k] ?? null;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }
  /** Deliver an event here and, when it bubbles, to every element above, until one stops it. */
  fire(type, props = {}, bubbles = true) {
    const e = {
      type,
      target: this,
      detail: 1,
      defaultPrevented: false,
      stopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.stopped = true;
      },
      ...props,
    };
    for (let n = this; n && !e.stopped; n = bubbles ? n.parentNode : null) {
      e.currentTarget = n;
      for (const fn of [...(n.listeners[type] ?? [])]) fn(e);
    }
    return e;
  }
  focus() {
    document.activeElement = this;
  }
  blur() {
    if (document.activeElement === this) document.activeElement = null;
    this.fire('blur', {}, false);
  }
  select() {}
  setPointerCapture() {}
  getBoundingClientRect() {
    const r = this.rect;
    return { ...r, right: r.left + r.width, bottom: r.top + r.height };
  }
  getContext() {
    // A drawing surface that takes every call and keeps every setting.
    return (this.ctx ??= new Proxy({ calls: 0 }, { get: (t, k) => (k in t ? t[k] : () => t.calls++), set: (t, k, v) => ((t[k] = v), true) }));
  }
}

const frames = [];
const root = new FakeElement('html');
globalThis.document = {
  documentElement: root,
  body: root,
  activeElement: null,
  createElement: (tag) => new FakeElement(tag),
  getElementById: (id) => [...root.descendants()].find((n) => n.id === id) ?? null,
};
globalThis.window = { devicePixelRatio: 1, innerWidth: 1280, innerHeight: 800, addEventListener() {} };
globalThis.getComputedStyle = () => ({ getPropertyValue: () => '#fff' });
globalThis.requestAnimationFrame = (fn) => frames.push(fn);
globalThis.ResizeObserver = class {
  observe() {}
};
globalThis.Option = function Option(text, value) {
  const o = new FakeElement('option');
  o.textContent = text;
  o.value = value;
  return o;
};
/** Run what was scheduled for the next animation frames. */
const runFrames = (max = 50) => {
  for (let i = 0; i < max && frames.length; i++) frames.shift()(0);
};
const make = (tag, { id, cls, parent = root } = {}) => {
  const n = new FakeElement(tag);
  if (id) n.id = id;
  if (cls) n.className = cls;
  parent.append(n);
  return n;
};

// ---------------------------------------------------------------- the modules, with a recorder for the rack

const PAGE_FX = new URL('../public/fx/', import.meta.url).href;
const FX_SRC = new URL('../../fx/src/', import.meta.url).href;
const racks = (globalThis.testRacks = []);
const RACK = `data:text/javascript,${encodeURIComponent(`
export class Rack {
  constructor(host, opts) {
    this.opts = opts; this.items = opts.items; this.title = opts.title; this.visible = true; this.errors = []; this.meters = [];
    this.el = document.createElement('section');
    this.head = document.createElement('div');
    const title = document.createElement('span'); title.className = 'fx-racktitle';
    const grow = document.createElement('span'); grow.className = 'fx-grow';
    const add = document.createElement('select'); add.className = 'fx-rackadd';
    this.head.append(title, grow, add); this.el.append(this.head); host.append(this.el);
    globalThis.testRacks.push(this);
  }
  setItems(items) { this.items = items; }
  setTitle(text) { this.title = text; }
  setEmptyText(text) { this.emptyText = text; }
  setVisible(v) { this.visible = v; }
  onMeter(uid, msg) { this.meters.push([uid, msg]); }
  setDeviceError(uid, message) { this.errors.push([uid, message]); }
}`)}`;
registerHooks({
  resolve(specifier, context, next) {
    if ((specifier.startsWith('.') || specifier.startsWith('/')) && context.parentURL) {
      const url = new URL(specifier, context.parentURL).href;
      if (url === `${PAGE_FX}rack.js`) return { url: RACK, shortCircuit: true };
      if (url.startsWith(PAGE_FX)) return { url: FX_SRC + url.slice(PAGE_FX.length), shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { Timeline, SAMPLE_DRAG_TYPE, RULER_H, ADD_H } = await import('../public/js/timeline.js');
const { TrackHeaders } = await import('../public/js/tracks.js');
const { RackHost } = await import('../public/js/fx-host.js');
const { SamplesPanel } = await import('../public/js/sidebar.js');
const { SamplePlayer } = await import('../public/js/player.js');
const { defaultProject } = await import('../public/js/format.js');
const { dbToGain, gainToStep, stepToGain } = await import('../public/js/mix.js');
const { clipEnd } = await import('../public/js/model.js');

/** A recorder: `calls.name` lists the arguments of every call of `name`. */
function spies(names, results = {}) {
  const calls = Object.fromEntries(names.map((n) => [n, []]));
  const fns = Object.fromEntries(names.map((n) => [n, (...args) => (calls[n].push(args), typeof results[n] === 'function' ? results[n](...args) : results[n])]));
  return { calls, fns };
}

/** The menu as the modules fill it: labels, with '—' for a separator; `why` holds the reasons of disabled items. */
function menuRecorder() {
  const items = [];
  return {
    items,
    labels: () => items.map((i) => i.label),
    why: () => Object.fromEntries(items.filter((i) => i.disabled).map((i) => [i.label, i.disabled])),
    run: (label) => items.find((i) => i.label === label).fn(),
    fns: {
      startMenu: () => (items.length = 0),
      menuItem: (label, kbd, fn, disabled) => items.push({ label, kbd, fn, disabled: disabled || null }),
      menuSeparator: () => items.push({ label: '—' }),
      placeMenu() {},
      closeMenu() {},
    },
  };
}

const key = (k) => ({ key: k });
const clip = (id, trackId, start, dur, file = 'take.wav') => ({ id, trackId, start, segs: [{ file, offset: 0, dur }] });

// ---------------------------------------------------------------- channel headers

function headersFixture() {
  const column = make('div', { cls: 'tracks-head' });
  const scroll = make('div', { cls: 'tracks-scroll', parent: column });
  const host = make('div', { id: 'track-headers', parent: scroll });
  const tracks = defaultProject().tracks;
  const S = { tracks, armed: tracks[0].id, rec: null, fx: { devices: [], open: true, target: 'master' }, view: { scrollY: 0 } };
  const menu = menuRecorder();
  const spy = spies(['armTrack', 'setTrackMuted', 'showRack', 'setTrackGain', 'renameTrack', 'deleteTrack', 'addTrack', 'viewChanged']);
  const level = { value: [0, 0], playing: false };
  const scrolled = [];
  const app = {
    S,
    trackById: (id) => S.tracks.find((t) => t.id === id),
    engine: {
      get isPlaying() {
        return level.playing;
      },
      level: () => level.value,
    },
    timeline: { setScrollY: (y) => (scrolled.push(y), true) },
    ...menu.fns,
    ...spy.fns,
  };
  const headers = new TrackHeaders({ host, app });
  return { column, scroll, host, S, app, headers, menu, calls: spy.calls, level, scrolled };
}

test('channel headers: one per channel with name, Arm, Mute, FX, fader and read-out, then the add row', () => {
  const { host, S, headers } = headersFixture();
  headers.render();
  assert.equal(host.children.length, S.tracks.length + 1);
  const rows = host.children.slice(0, -1);
  assert.deepEqual(rows.map((r) => r.dataset.track), S.tracks.map((t) => t.id));
  const first = headers.rows.get(S.tracks[0].id);
  assert.equal(first.name.textContent, S.tracks[0].name);
  assert.deepEqual([first.arm.textContent, first.mute.textContent, first.fx.textContent], ['● Arm', 'M', 'FX']);
  assert.deepEqual([first.fader.min, first.fader.max, first.fader.value], ['0', '1000', '1000']);
  assert.equal(first.db.textContent, '0.0 dB');
  assert.ok(first.root.classList.contains('armed') && first.arm.classList.contains('on'), 'the armed channel is marked');
  assert.ok(!headers.rows.get(S.tracks[1].id).root.classList.contains('armed'));
  for (const cls of ['trow', 'tbtns', 'tfader']) assert.equal(first.root.children.filter((c) => c.classList.contains(cls)).length, 1, cls);
  assert.ok(first.meter.ctx.calls > 0, 'the empty meter is painted at once');
  const add = host.children.at(-1);
  assert.deepEqual([add.id, add.textContent, add.disabled], ['btn-add-track', '+ Add channel', false]);
});

test('channel headers show what the channel is: gain, mute, effects, which rack is open', () => {
  const { S, headers } = headersFixture();
  headers.render();
  const id = S.tracks[1].id;
  const row = headers.rows.get(id);
  const gain = dbToGain(-6.3);
  S.tracks = S.tracks.map((t) => (t.id === id ? { ...t, gain, muted: true, fx: { devices: [{ uid: 'a', type: 'gate', on: true, params: {} }, { type: 'group', uid: 'g', devices: [{ uid: 'b', type: 'limiter', on: true, params: {} }] }] } } : t));
  S.fx = { devices: [], open: true, target: id };
  headers.update(id);
  assert.equal(row.db.textContent, '−6.3 dB');
  assert.equal(row.fader.value, String(gainToStep(gain)));
  assert.equal(row.fader.getAttribute('aria-valuetext'), '−6.3 dB');
  assert.ok(row.root.classList.contains('muted') && row.mute.classList.contains('on'));
  assert.equal(row.mute.getAttribute('aria-pressed'), 'true');
  assert.equal(row.fx.textContent, 'FX 2', 'devices inside a group count');
  assert.ok(row.fx.classList.contains('on'), 'the button of the rack that shows is lit');
  // Silence reads as minus infinity and sits at the far left.
  S.tracks = S.tracks.map((t) => (t.id === id ? { ...t, gain: 0 } : t));
  headers.updateAll();
  assert.deepEqual([row.db.textContent, row.fader.value], ['−∞ dB', '0']);
  // While recording a channel cannot be armed and none can be added.
  S.rec = { trackId: id };
  headers.render();
  assert.equal(headers.rows.get(id).arm.disabled, true);
  assert.equal(headers.host.children.at(-1).disabled, true);
});

test('channel headers pass input on: fader, double-click reset, Mute, Arm, FX, the add row', () => {
  const { host, scroll, S, headers, calls, column, scrolled } = headersFixture();
  headers.render();
  const id = S.tracks[2].id;
  const row = headers.rows.get(id);
  row.fader.value = '500';
  row.fader.fire('input');
  assert.deepEqual(calls.setTrackGain.at(-1), [id, stepToGain(500)]);
  row.fader.fire('change');
  assert.deepEqual(calls.setTrackGain.at(-1), [id, stepToGain(500), { final: true }], 'the end of a drag ends the undo step');
  row.fader.fire('dblclick');
  assert.deepEqual(calls.setTrackGain.at(-1), [id, 1, { final: true }]);
  row.mute.fire('click');
  assert.deepEqual(calls.setTrackMuted.at(-1), [id, true]);
  row.arm.fire('click');
  assert.deepEqual(calls.armTrack.at(-1), [id]);
  row.fx.fire('click');
  assert.deepEqual(calls.showRack.at(-1), [id, { toggle: true }]);
  host.children.at(-1).fire('click');
  assert.equal(calls.addTrack.length, 1);
  scroll.fire('click');
  assert.equal(calls.addTrack.length, 2, 'the empty column below the headers adds a channel too');
  row.root.fire('click');
  assert.equal(calls.addTrack.length, 2, 'a click on a header does not');
  S.rec = { trackId: id };
  scroll.fire('click');
  assert.equal(calls.addTrack.length, 2, 'nor does the empty column while recording');
  S.rec = null;
  // The wheel over the header column scrolls the channels.
  S.view.scrollY = 40;
  const e = column.fire('wheel', { deltaY: 30, deltaX: 0 });
  assert.deepEqual([scrolled.at(-1), e.defaultPrevented, calls.viewChanged.length], [70, true, 1]);
  headers.setScroll(70);
  assert.equal(host.style.transform, 'translateY(-70px)');
  headers.flash(id);
  assert.ok(row.root.classList.contains('new'));
});

test('channel headers: rename in place, a typed level, and the right-click menu', () => {
  const { S, headers, calls, menu } = headersFixture();
  headers.render();
  const id = S.tracks[0].id;
  const row = headers.rows.get(id);
  // Rename: Enter commits, Escape does not.
  row.name.fire('dblclick');
  assert.equal(row.name.tagName, 'INPUT');
  assert.equal(row.name.value, S.tracks[0].name);
  row.name.value = 'Voice';
  const typed = row.name.fire('keydown', key('Enter'));
  assert.ok(typed.stopped, 'typing does not reach the page shortcuts');
  assert.deepEqual(calls.renameTrack, [[id, 'Voice']]);
  assert.equal(row.name.tagName, 'SPAN', 'the name is back');
  headers.startRename(id);
  row.name.value = 'Other';
  row.name.fire('keydown', key('Escape'));
  assert.equal(calls.renameTrack.length, 1);
  assert.equal(row.name.tagName, 'SPAN');
  // A typed level.
  row.db.fire('dblclick');
  assert.equal(row.db.tagName, 'INPUT');
  assert.equal(row.db.value, '0');
  row.db.value = 'loud';
  const field = row.db;
  field.fire('keydown', key('Enter'));
  assert.equal(calls.setTrackGain.length, 0);
  assert.ok(field.classList.contains('shake') && row.db === field, 'not a level: the field stays and says so');
  field.value = '-12 dB';
  field.fire('keydown', key('Enter'));
  assert.deepEqual(calls.setTrackGain.at(-1), [id, dbToGain(-12), { final: true }]);
  assert.equal(row.db.tagName, 'SPAN');
  headers.startLevelEdit(id);
  row.db.value = '-inf';
  row.db.fire('keydown', key('Enter'));
  assert.deepEqual(calls.setTrackGain.at(-1), [id, 0, { final: true }]);
  // The menu.
  row.root.fire('contextmenu', { clientX: 5, clientY: 5 });
  assert.deepEqual(menu.labels(), ['Rename…', 'Show effects', 'Reset volume to 0 dB', '—', 'Delete channel']);
  assert.deepEqual(menu.why(), {});
  menu.run('Show effects');
  assert.deepEqual(calls.showRack.at(-1), [id]);
  menu.run('Reset volume to 0 dB');
  assert.deepEqual(calls.setTrackGain.at(-1), [id, 1, { final: true }]);
  menu.run('Delete channel');
  assert.deepEqual(calls.deleteTrack, [[id]]);
  menu.run('Rename…');
  assert.equal(row.name.tagName, 'INPUT');
  row.name.fire('keydown', key('Escape'));
  S.rec = { trackId: id };
  row.root.fire('contextmenu', {});
  assert.deepEqual(menu.why(), { 'Delete channel': 'Stop recording first' });
  S.rec = null;
  S.tracks = [S.tracks[0]];
  headers.render();
  headers.rows.get(id).root.fire('contextmenu', {});
  assert.deepEqual(menu.why(), { 'Delete channel': 'A project needs at least one channel' });
});

test('channel meters rise at once and fall back by themselves', () => {
  const { S, headers, level } = headersFixture();
  headers.render();
  const row = headers.rows.get(S.tracks[0].id);
  const painted = row.meter.ctx.calls;
  headers.drawMeters();
  assert.equal(row.meter.ctx.calls, painted, 'nothing is drawn while nothing plays');
  level.playing = true;
  level.value = [0.5, 0.25];
  headers.drawMeters();
  assert.deepEqual(row.shown, [0.5, 0.25]);
  assert.ok(row.meter.ctx.calls > painted);
  level.playing = false;
  level.value = [0, 0];
  headers.drawMeters();
  assert.ok(row.shown[0] > 0.45 && row.shown[0] < 0.5, 'the bar falls, it does not drop');
  for (let i = 0; i < 200; i++) headers.drawMeters();
  assert.deepEqual(row.shown, [0, 0]);
  assert.equal(headers.metersLive, false);
});

// ---------------------------------------------------------------- the effects panel

function rackFixture() {
  const host = make('section', { id: 'fx-panel' });
  const tracks = defaultProject().tracks.map((t, i) => ({ ...t, fx: { devices: i === 1 ? [{ uid: 'u1', type: 'gate', on: true, params: {} }] : [] } }));
  const S = { tracks, fx: { devices: [{ uid: 'm1', type: 'limiter', on: true, params: {} }], open: true, target: 'master' } };
  const spy = spies(['setChain', 'showRack', 'setDeviceMeters']);
  const app = {
    S,
    trackById: (id) => S.tracks.find((t) => t.id === id),
    chainOf: (target) => (target === 'master' ? S.fx.devices : (S.tracks.find((t) => t.id === target)?.fx.devices ?? null)),
    setChain: spy.fns.setChain,
    showRack: spy.fns.showRack,
    engine: { setDeviceMeters: spy.fns.setDeviceMeters },
  };
  const rackHost = new RackHost({ host, app });
  return { host, S, app, rackHost, rack: racks.at(-1), calls: spy.calls };
}

test('the effects panel shows one chain at a time: the master`s or a channel`s', () => {
  const { host, S, rackHost, rack, calls } = rackFixture();
  // The channel selector sits in the rack's own head, before its spacer.
  const head = rack.head.children;
  assert.deepEqual(head.map((n) => n.className), ['fx-racktitle', 'fx-target', 'fx-grow', 'fx-rackadd']);
  const select = head[1];
  assert.equal(select.id, 'fx-target');

  rackHost.show('master', { open: true });
  assert.deepEqual([rack.title, rack.items, rack.visible, host.hidden], ['Master FX', S.fx.devices, true, false]);
  assert.equal(rack.emptyText, 'No effects on the master channel. Add one with “+ Add device…”.');
  assert.deepEqual(select.options.map((o) => [o.value, o.textContent]), [['master', 'Master'], ...S.tracks.map((t) => [t.id, t.name])]);
  assert.equal(select.value, 'master');

  const id = S.tracks[1].id;
  rackHost.show(id);
  assert.deepEqual([S.fx.target, S.fx.open, rackHost.target], [id, true, id]);
  assert.deepEqual([rack.title, rack.items, select.value], [`FX · ${S.tracks[1].name}`, S.tracks[1].fx.devices, id]);
  assert.equal(rack.emptyText, `No effects on ${S.tracks[1].name}. Add one with “+ Add device…”.`);
  // An edit made in the rack is the new chain of the channel that shows; its meters are that channel's.
  const next = [...S.tracks[1].fx.devices, { uid: 'u2', type: 'limiter', on: true, params: {} }];
  const change = { kind: 'add', uids: ['u2'], label: 'Add Limiter', coalesce: null };
  rack.opts.onChange(next, change);
  assert.deepEqual(calls.setChain, [[id, next, change]]);
  rack.opts.onMeterTargets(['u1', 'u2']);
  assert.deepEqual(calls.setDeviceMeters.at(-1), [id, ['u1', 'u2']]);
  // The button of the rack that shows hides the panel; another target opens it again.
  rackHost.show(id, { toggle: true });
  assert.deepEqual([S.fx.open, host.hidden, rack.visible, S.fx.target], [false, true, false, id]);
  rackHost.show('master', { toggle: true });
  assert.deepEqual([S.fx.open, host.hidden, rack.visible, S.fx.target, rack.title], [true, false, true, 'master', 'Master FX']);
  // A project saved with the panel closed opens with it closed.
  rackHost.show(id, { open: false });
  assert.deepEqual([S.fx.open, host.hidden, S.fx.target], [false, true, id]);
  // The selector asks the app, which also lights the buttons.
  select.value = S.tracks[2].id;
  select.fire('change');
  assert.deepEqual(calls.showRack, [[S.tracks[2].id]]);
});

test('the effects panel follows renames, deleted channels, meters and device errors', () => {
  const { S, rackHost, rack } = rackFixture();
  const id = S.tracks[1].id;
  rackHost.show(id);
  S.tracks = S.tracks.map((t) => (t.id === id ? { ...t, name: 'Voice' } : t));
  rackHost.refresh();
  assert.equal(rack.title, 'FX · Voice');
  assert.ok(rack.head.children[1].options.some((o) => o.textContent === 'Voice'));
  // Meter data reaches the rack only for the chain it shows.
  rackHost.onMeter('master', 'm1', { gr: 1 });
  rackHost.onMeter(id, 'u1', { gr: 2 });
  assert.deepEqual(rack.meters, [['u1', { gr: 2 }]]);
  // A device that could not start is marked, also after looking at another rack and back.
  rackHost.onDeviceError(id, 'u1', 'the gate could not start');
  rackHost.onDeviceError('master', 'm1', 'the limiter could not start');
  assert.deepEqual(rack.errors, [['u1', 'the gate could not start']]);
  rackHost.show('master');
  assert.deepEqual(rack.errors.at(-1), ['m1', 'the limiter could not start']);
  rackHost.show(id);
  assert.deepEqual(rack.errors.at(-1), ['u1', 'the gate could not start']);
  rackHost.onDeviceError(id, 'u1', null);
  assert.deepEqual(rack.errors.at(-1), ['u1', null]);
  const marks = rack.errors.length;
  rackHost.show('master');
  rackHost.show(id);
  assert.equal(rack.errors.length, marks + 1, 'only the master`s mark is shown again; the cleared one is gone');
  // The channel is deleted (or its creation undone): the rack shows the master.
  S.tracks = S.tracks.filter((t) => t.id !== id);
  rackHost.refresh();
  assert.deepEqual([S.fx.target, rackHost.target, rack.title, rack.items], ['master', 'master', 'Master FX', S.fx.devices]);
  assert.equal(rack.head.children[1].options.length, S.tracks.length + 1);
  rackHost.show('no-such-channel');
  assert.equal(S.fx.target, 'master');
});

// ---------------------------------------------------------------- the timeline

function timelineFixture({ channels = 3, width = 1000, height = 400 } = {}) {
  const hostEl = make('div', { cls: 'canvas-host' });
  hostEl.rect = { left: 0, top: 0, width, height };
  const canvas = make('canvas', { id: 'timeline', parent: hostEl });
  const scroller = make('div');
  scroller.scrollLeft = 0;
  const spacer = make('div', { parent: scroller });
  const vscroll = make('div');
  vscroll.scrollTop = 0;
  const vspacer = make('div', { parent: vscroll });
  const base = defaultProject().tracks;
  const tracks = Array.from({ length: channels }, (_, i) => ({ ...base[i % base.length], id: `t${i + 1}`, name: `Channel ${i + 1}` }));
  const S = { clips: [], selection: new Set(), playhead: 0, tracks, armed: 't1', rec: null, view: { pps: 100, scrollX: 0, scrollY: 0, openFolders: [] }, dragFile: null };
  const spy = spies(['viewChanged', 'closeMenu', 'setPlayhead', 'addTrack', 'commit', 'openMenu', 'addClip']);
  const headerScroll = [];
  const app = {
    S,
    trackIndex: (id) => S.tracks.findIndex((t) => t.id === id),
    currentTime: () => S.playhead,
    sourceDuration: () => 10,
    select: (ids) => (S.selection = new Set(ids)),
    engine: { entry: () => undefined },
    headers: { setScroll: (y) => headerScroll.push(y) },
    ...spy.fns,
  };
  const timeline = new Timeline({ canvas, scroller, spacer, vscroll, vspacer, app });
  timeline.resize();
  const at = (x, y, more = {}) => ({ button: 0, pointerId: 1, clientX: x, clientY: y, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, preventDefault() {}, ...more });
  /** The y of the middle of lane `i` on the canvas. */
  const laneY = (i) => RULER_H + (i + 0.5) * timeline.laneH - S.view.scrollY;
  const drag = (x0, y0, x1, y1, more) => {
    timeline.onDown(at(x0, y0, more));
    timeline.onMove(at((x0 + x1) / 2, (y0 + y1) / 2, more));
    timeline.onMove(at(x1, y1, more));
    timeline.onUp(at(x1, y1, more));
  };
  return { timeline, canvas, scroller, vscroll, vspacer, S, app, calls: spy.calls, at, laneY, drag, headerScroll };
}

test('timeline: lanes for every channel, sized from the canvas, drawn without a hitch', () => {
  const { timeline, canvas, vscroll, vspacer, S } = timelineFixture();
  assert.deepEqual([timeline.w, timeline.h], [1000, 400]);
  assert.equal(timeline.laneH, (400 - RULER_H - ADD_H) / 3);
  assert.equal(vscroll.hidden, true, 'three channels fit: no vertical scrollbar');
  assert.equal(vspacer.style.height, '372px');
  assert.equal(document.documentElement.style.getPropertyValue('--lane-h'), `${timeline.laneH}px`);
  S.clips = [clip('a', 't1', 1, 2), clip('b', 't2', 0.5, 1), { id: 'c', trackId: 't3', start: 2, segs: [{ file: 'x.wav', offset: 0, dur: 1 }, { file: 'y.wav', offset: 1, dur: 1 }] }];
  S.selection = new Set(['a']);
  S.tracks = S.tracks.map((t, i) => (i === 1 ? { ...t, muted: true } : t));
  S.rec = { file: 'r.wav', trackId: 't1', start: 4, elapsed: 1.5, peaks: [0.1, 0.5, 0.2], phase: 'recording' };
  timeline.ghost = { file: 'x.wav', trackId: 't2', dur: 1, start: 5, valid: false };
  timeline.draw();
  S.rec.phase = 'paused';
  timeline.hover = { type: 'add' };
  timeline.draw();
  assert.ok(canvas.ctx.calls > 100, 'the canvas was drawn on');
  timeline.redraw();
  timeline.redraw();
  assert.equal(frames.length, 1, 'redraws are batched into one frame');
  runFrames();
});

test('timeline: what lies under the pointer', () => {
  const { timeline, S, laneY } = timelineFixture();
  S.clips = [clip('a', 't1', 1, 2), clip('b', 't2', 5, 1)];
  assert.equal(timeline.hit(100, 10).type, 'ruler');
  assert.deepEqual([timeline.hit(200, laneY(0)).type, timeline.hit(200, laneY(0)).clip.id], ['clip', 'a']);
  assert.equal(timeline.hit(101, laneY(0)).type, 'edge-l');
  assert.equal(timeline.hit(299, laneY(0)).type, 'edge-r');
  assert.equal(timeline.hit(303, laneY(0)).type, 'edge-r', 'a little outside the edge still grabs it');
  assert.deepEqual([timeline.hit(200, laneY(1)).type, timeline.hit(200, laneY(1)).lane], ['empty', 1]);
  assert.equal(timeline.hit(200, laneY(3) - timeline.laneH / 2 + 5).type, 'add', 'below the last lane');
  assert.equal(timeline.laneAt(10), -1);
  assert.equal(timeline.laneAt(laneY(2)), 2);
  assert.equal(timeline.laneClamp(399), 2, 'the add zone counts as the last lane for drops');
  assert.equal(timeline.laneClamp(5), 0);
});

test('timeline: a click below the last lane adds a channel; a drag from there selects', () => {
  const { timeline, S, calls, at, laneY, drag } = timelineFixture();
  S.clips = [clip('a', 't3', 1, 2)];
  const y = laneY(2) + timeline.laneH / 2 + 12;
  timeline.onDown(at(300, y));
  timeline.onUp(at(300, y));
  assert.equal(calls.addTrack.length, 1);
  assert.equal(calls.setPlayhead.length, 0, 'the playhead stays where it was');
  // A drag from the add zone up into the lanes is a selection box.
  drag(350, y, 150, laneY(2));
  assert.equal(calls.addTrack.length, 1);
  assert.deepEqual([...S.selection], ['a']);
  // While recording the arrangement is locked.
  S.rec = { trackId: 't1', start: 0, elapsed: 0, peaks: [], phase: 'recording' };
  timeline.onDown(at(300, y));
  timeline.onUp(at(300, y));
  assert.equal(calls.addTrack.length, 1);
});

test('timeline: clips are selected, moved between channels, kept apart and trimmed', () => {
  const { timeline, S, calls, at, laneY, drag } = timelineFixture();
  S.clips = [clip('a', 't1', 1, 2), clip('b', 't2', 5, 1), clip('c', 't1', 6, 1)];
  // A plain click selects the clip and puts the playhead there.
  timeline.onDown(at(200, laneY(0)));
  timeline.onUp(at(200, laneY(0)));
  assert.deepEqual([...S.selection], ['a']);
  assert.deepEqual(calls.setPlayhead.at(-1), [2]);
  assert.equal(calls.commit.length, 0);
  // Drag it one lane down and 1.37 s to the right.
  drag(200, laneY(0), 337, laneY(1), { altKey: true });
  assert.equal(calls.commit.length, 1);
  let [clips, label] = calls.commit.at(-1);
  assert.equal(label, 'move');
  const moved = clips.find((c) => c.id === 'a');
  assert.equal(moved.trackId, 't2');
  assert.ok(Math.abs(moved.start - 2.37) < 1e-9);
  assert.deepEqual(clips.filter((c) => c.id !== 'a'), S.clips.filter((c) => c.id !== 'a'), 'the other clips are the same objects');
  // Dragged left past the start, it stops at zero.
  drag(200, laneY(0), -400, laneY(0), { altKey: true });
  [clips] = calls.commit.at(-1);
  assert.equal(clips.find((c) => c.id === 'a').start, 0);
  // Dropped onto another clip, it lands beside it, never on it.
  drag(200, laneY(0), 650, laneY(1), { altKey: true });
  [clips] = calls.commit.at(-1);
  const beside = clips.find((c) => c.id === 'a');
  assert.equal(beside.trackId, 't2');
  assert.ok(clipEnd(beside) <= 5 + 1e-9 || beside.start >= 6 - 1e-9, 'no overlap with the clip that was there');
  // There is no channel above the first: the move is not made.
  const before = calls.commit.length;
  timeline.onDown(at(200, laneY(0)));
  timeline.onMove(at(260, laneY(0) - 200));
  timeline.onUp(at(260, laneY(0) - 200));
  assert.ok(calls.commit.length === before || calls.commit.at(-1)[0].find((c) => c.id === 'a').trackId === 't1');
  // Trim the right edge half a second in.
  drag(299, laneY(0), 250, laneY(0), { altKey: true });
  [clips, label] = calls.commit.at(-1);
  assert.equal(label, 'trim');
  const trimmed = clips.find((c) => c.id === 'a');
  assert.ok(Math.abs(clipEnd(trimmed) - 2.5) < 1e-9 && trimmed.start === 1);
  // Ctrl-click adds to the selection; a box over two lanes selects what it touches.
  timeline.onDown(at(550, laneY(1), { ctrlKey: true }));
  timeline.onUp(at(550, laneY(1), { ctrlKey: true }));
  assert.deepEqual([...S.selection].sort(), ['a', 'b']);
  drag(450, laneY(1) + 30, 720, laneY(0) - 20);
  assert.deepEqual([...S.selection].sort(), ['b', 'c']);
  // The ruler scrubs the playhead.
  timeline.onDown(at(420, 10));
  timeline.onUp(at(420, 10));
  assert.deepEqual(calls.setPlayhead.at(-1), [4.2]);
  // Right-click hands the hit to the app's menu.
  timeline.onContext(at(650, laneY(0), { button: 2 }));
  assert.equal(calls.openMenu.at(-1)[2].clip.id, 'c');
  timeline.onContext(at(100, 395, { button: 2 }));
  assert.equal(calls.openMenu.at(-1)[2].type, 'add');
});

test('timeline: a sample dragged from the sidebar lands on the lane under the pointer; desktop files do not', () => {
  const { timeline, S, calls, at, laneY } = timelineFixture();
  S.clips = [clip('a', 't2', 1, 2)];
  const over = (x, y, types) => {
    const e = at(x, y, { dataTransfer: { types, dropEffect: '' }, defaultPrevented: false });
    e.preventDefault = () => (e.defaultPrevented = true);
    timeline.onDragOver(e);
    return e;
  };
  // Files from the desktop are not taken by the timeline.
  S.dragFile = null;
  assert.equal(over(400, laneY(2), ['Files']).defaultPrevented, false);
  assert.equal(timeline.ghost, null);
  // A folder of the sidebar carries the same type but is no sample.
  assert.equal(over(400, laneY(2), [SAMPLE_DRAG_TYPE]).defaultPrevented, false);
  S.dragFile = 'sfx/hit.wav';
  const e = over(400, laneY(2), [SAMPLE_DRAG_TYPE]);
  assert.equal(e.defaultPrevented, true);
  assert.equal(e.dataTransfer.dropEffect, 'copy');
  assert.deepEqual([timeline.ghost.trackId, timeline.ghost.valid, timeline.ghost.dur], ['t3', true, 10]);
  timeline.onDrop(at(400, laneY(2)));
  assert.deepEqual(calls.addClip, [['sfx/hit.wav', 't3', 4, 10]]);
  assert.equal(S.dragFile, null);
  // Over a clip the ghost moves beside it.
  S.dragFile = 'sfx/hit.wav';
  over(150, laneY(1), [SAMPLE_DRAG_TYPE, 'text/plain']);
  assert.equal(timeline.ghost.trackId, 't2');
  assert.ok(timeline.ghost.start >= 3 - 1e-9 || timeline.ghost.start + 10 <= 1 + 1e-9);
  // Below the last lane it goes to the last channel.
  over(150, 395, [SAMPLE_DRAG_TYPE]);
  assert.equal(timeline.ghost.trackId, 't3');
  // Not while recording.
  S.rec = { trackId: 't1', start: 0, elapsed: 0, peaks: [], phase: 'recording' };
  assert.equal(over(400, laneY(2), [SAMPLE_DRAG_TYPE]).defaultPrevented, false);
});

test('timeline: more channels than fit scroll vertically, with their headers', () => {
  const { timeline, vscroll, vspacer, S, calls, at, headerScroll } = timelineFixture({ channels: 12 });
  assert.equal(timeline.laneH, 84);
  assert.equal(vscroll.hidden, false);
  assert.equal(timeline.contentH, 12 * 84 + ADD_H);
  assert.equal(vspacer.style.height, `${12 * 84 + ADD_H}px`);
  assert.equal(timeline.maxScrollY, 12 * 84 + ADD_H - (400 - RULER_H));
  // Shift+wheel scrolls the channels; the plain wheel scrolls time; Ctrl+wheel zooms.
  timeline.onWheel(at(100, 100, { shiftKey: true, deltaY: 150, deltaX: 0 }));
  assert.deepEqual([S.view.scrollY, vscroll.scrollTop, headerScroll.at(-1)], [150, 150, 150]);
  timeline.onWheel(at(100, 100, { deltaY: 80, deltaX: 0 }));
  assert.equal(S.view.scrollX, 80);
  timeline.onWheel(at(100, 100, { ctrlKey: true, deltaY: -100, deltaX: 0 }));
  assert.ok(S.view.pps > 100);
  assert.ok(calls.viewChanged.length >= 3);
  // Lanes are found where they are drawn.
  assert.equal(timeline.laneAt(RULER_H + 1), Math.floor(151 / 84));
  // The last channel is shown together with the add zone under it; the first by scrolling back.
  timeline.revealLane(11);
  assert.equal(S.view.scrollY, timeline.maxScrollY);
  assert.equal(timeline.hit(100, 399).type, 'add');
  timeline.revealLane(0);
  assert.equal(S.view.scrollY, 0);
  timeline.revealLane(99);
  assert.equal(S.view.scrollY, 0);
  // The scrollbar moves the lanes.
  vscroll.scrollTop = 300;
  vscroll.fire('scroll');
  assert.deepEqual([S.view.scrollY, headerScroll.at(-1)], [300, 300]);
  assert.equal(timeline.setScrollY(1e9), true);
  assert.equal(S.view.scrollY, timeline.maxScrollY, 'never past the end');
  // A channel removed: the position is brought back inside.
  S.tracks = S.tracks.slice(0, 5);
  timeline.resize();
  assert.equal(S.view.scrollY, timeline.maxScrollY);
  assert.equal(timeline.maxScrollY, 5 * 84 + ADD_H - (400 - RULER_H));
  // Dragging a clip to the bottom edge scrolls on by itself.
  S.tracks = Array.from({ length: 12 }, (_, i) => ({ ...S.tracks[0], id: `t${i + 1}` }));
  timeline.resize();
  timeline.setScrollY(0);
  S.clips = [clip('a', 't1', 1, 2)];
  runFrames(1000);
  timeline.onDown(at(200, RULER_H + 40));
  timeline.onMove(at(200, 200));
  timeline.onMove(at(200, 395));
  // Each frame at the edge scrolls a step (drawing takes the frames in between).
  runFrames(20);
  assert.ok(S.view.scrollY >= 12 * 8, `the lanes scrolled while the pointer rested at the edge (${S.view.scrollY})`);
  timeline.onUp(at(200, 395));
  const [clips] = calls.commit.at(-1);
  assert.ok(Number(clips[0].trackId.slice(1)) > 4, 'the clip landed on a channel that was out of sight');
  runFrames();
});

// ---------------------------------------------------------------- the Samples sidebar

function sidebarFixture() {
  const list = make('ul', { id: 'samples', cls: 'smp-list' });
  const count = make('span', { id: 'sample-count' });
  for (const id of ['pl-name', 'pl-seek', 'pl-time', 'pl-dur', 'pl-back', 'pl-play', 'pl-skip']) if (!document.getElementById(id)) make(id === 'pl-seek' ? 'input' : 'div', { id });
  const tracks = defaultProject().tracks;
  const S = { clips: [], tracks, view: { openFolders: [] }, rec: null, importing: null, dragFile: null, dragFolder: null, fileManager: 'Files', canPickDir: true };
  const menu = menuRecorder();
  const spy = spies(['addAtPlayhead', 'toast', 'scheduleSave', 'api']);
  const engine = { sources: new Map(), entry: (f) => engine.sources.get(f), load: async () => {}, rename() {}, forget() {}, ensureCtx() {}, ctx: { currentTime: 0 } };
  const app = { S, history: { busy: false }, engine, timeline: { ghost: null, redraw() {} }, ...menu.fns, ...spy.fns };
  const player = new SamplePlayer({ engine, order: () => panel.order(), onChange: () => panel.updatePlayer(), onError() {} });
  const panel = new SamplesPanel({ list, count, app, player });
  const store = spies(['move', 'makeFolder', 'remove', 'reveal']);
  Object.assign(panel, store.fns);
  const imports = [];
  panel.importer.add = (dropped, dir) => imports.push([dropped, dir]);
  const file = (path, more = {}) => ({ file: path, duration: 1.25, channels: 1, rate: 48000, bits: 24, size: 180044, mtime: 1, ...more });
  const listing = {
    dirs: ['sfx', 'sfx/hits', 'empty'],
    files: [file('new.wav'), file('sfx/whoosh.wav', { channels: 2 }), file('sfx/hits/kick.wav'), file('old.wav')],
  };
  const row = (path) => list.children.find((li) => li.dataset.file === path || li.dataset.dir === path);
  const text = () => list.children.map((li) => `${'  '.repeat(Number(li.style['--depth'] ?? 0))}${li.dataset.dir !== undefined ? `[${li.querySelector('.name').textContent}]` : li.querySelector('.name').textContent}`);
  return { list, count, S, app, panel, player, menu, calls: spy.calls, store: store.calls, imports, listing, row, text, file };
}

test('sidebar: empty at first, then the tree of folders and samples', () => {
  const { list, count, panel, listing, row, text, S } = sidebarFixture();
  panel.setListing({ files: [], dirs: [] }, new Set());
  assert.equal(list.children.length, 1);
  assert.equal(list.children[0].textContent, 'No samples yet.Press Record to make a take, or drop audio files here.');
  assert.equal(count.textContent, '');
  assert.equal(document.getElementById('pl-name').textContent, 'No sample loaded');
  assert.equal(document.getElementById('pl-play').disabled, true);

  panel.setListing(listing, new Set());
  assert.deepEqual(text(), ['[empty]', '[sfx]', 'new', 'old']);
  assert.equal(count.textContent, '4');
  assert.equal(row('sfx').querySelector('.count').textContent, '2');
  assert.equal(row('sfx').getAttribute('aria-expanded'), 'false');
  const sample = row('new.wav');
  assert.ok(sample.draggable && sample.classList.contains('smp-item'));
  assert.deepEqual(sample.querySelector('.meta').children.map((c) => c.textContent), ['0:01.2', 'mono', 'in use']);
  assert.equal(sample.querySelector('.used').hidden, true);
  assert.equal(sample.querySelector('.pv').textContent, '▶');
  assert.ok(sample.classList.contains('new'), 'samples that were not there before flash');
  assert.deepEqual(panel.order(), ['new.wav', 'old.wav']);
  assert.equal(panel.info('sfx/hits/kick.wav').duration, 1.25);
  assert.equal(panel.info('nope.wav'), null);
  assert.equal(document.getElementById('pl-play').disabled, false);

  // A click opens a folder; the second click of a double-click does not close it again.
  row('sfx').fire('click');
  assert.deepEqual(S.view.openFolders, ['sfx']);
  row('sfx').fire('click', { detail: 2 });
  assert.deepEqual(text(), ['[empty]', '[sfx]', '  [hits]', '  whoosh', 'new', 'old']);
  row('sfx/hits').fire('click');
  assert.deepEqual(text(), ['[empty]', '[sfx]', '  [hits]', '    kick', '  whoosh', 'new', 'old']);
  assert.equal(row('sfx/whoosh.wav').querySelector('.meta').children[1].textContent, 'stereo');
  assert.deepEqual(panel.order(), ['sfx/hits/kick.wav', 'sfx/whoosh.wav', 'new.wav', 'old.wav']);
  row('sfx').fire('click');
  assert.deepEqual(text(), ['[empty]', '[sfx]', 'new', 'old']);
  assert.deepEqual(S.view.openFolders, ['sfx/hits'], 'what was open inside stays open for the next time');
});

test('sidebar: new samples flash, used ones are marked, folders that are gone are forgotten', () => {
  const { panel, listing, row, S, file } = sidebarFixture();
  panel.setListing(listing, new Set());
  assert.ok(!row('new.wav').classList.contains('new'), 'nothing flashes when the project is first shown');
  S.view.openFolders = ['sfx', 'gone'];
  const next = { dirs: listing.dirs, files: [file('take.wav'), ...listing.files] };
  panel.setListing(next, new Set(listing.files.map((f) => f.file)));
  assert.ok(row('take.wav').classList.contains('new'));
  assert.ok(!row('new.wav').classList.contains('new'));
  assert.deepEqual(S.view.openFolders, ['sfx']);
  S.clips = [clip('a', S.tracks[0].id, 0, 1, 'take.wav'), clip('b', S.tracks[0].id, 2, 1, 'sfx/whoosh.wav')];
  panel.updateUsage();
  assert.equal(row('take.wav').querySelector('.used').hidden, false);
  assert.equal(row('sfx/whoosh.wav').querySelector('.used').hidden, false);
  assert.equal(row('old.wav').querySelector('.used').hidden, true);
  panel.render();
  assert.ok(!row('take.wav').classList.contains('new'), 'a row flashes once');
  assert.equal(row('take.wav').querySelector('.used').hidden, false);
});

test('sidebar: play, place at the playhead, and the right-click menus', () => {
  const { list, panel, player, listing, row, S, menu, calls, store } = sidebarFixture();
  panel.setListing(listing, new Set());
  const toggled = [];
  player.toggle = (f) => toggled.push(f);
  row('new.wav').querySelector('.pv').fire('click');
  assert.deepEqual(toggled, ['new.wav']);
  row('new.wav').querySelector('.pv').fire('dblclick');
  assert.equal(calls.addAtPlayhead.length, 0, 'a double-click on the play button places nothing');
  row('new.wav').querySelector('.name').fire('dblclick');
  assert.deepEqual(calls.addAtPlayhead, [['new.wav']]);

  S.clips = [clip('a', S.tracks[0].id, 0, 1, 'new.wav'), clip('b', S.tracks[1].id, 0, 1, 'new.wav'), clip('c', S.tracks[0].id, 3, 1, 'sfx/hits/kick.wav')];
  row('new.wav').fire('contextmenu', { clientX: 1, clientY: 1 });
  assert.deepEqual(menu.labels(), ['Play', 'Place at playhead', 'Rename…', 'Show in Files', '—', 'Delete (and 2 clips)']);
  assert.equal(menu.items[1].kbd, 'dbl-click');
  assert.deepEqual(menu.why(), {});
  menu.run('Delete (and 2 clips)');
  assert.deepEqual(store.remove, [['new.wav', 'file']]);
  menu.run('Show in Files');
  assert.deepEqual(store.reveal, [['new.wav']]);
  row('old.wav').fire('contextmenu', {});
  assert.equal(menu.labels().at(-1), 'Delete');

  row('sfx').fire('contextmenu', {});
  assert.deepEqual(menu.labels(), ['New folder…', 'Rename…', 'Show in Files', '—', 'Delete folder (2 samples)']);
  menu.run('Delete folder (2 samples)');
  assert.deepEqual(store.remove.at(-1), ['sfx', 'dir']);
  row('empty').fire('contextmenu', {});
  assert.equal(menu.labels().at(-1), 'Delete folder');
  list.fire('contextmenu', {});
  assert.deepEqual(menu.labels(), ['New folder…', 'Show in Files']);
  menu.run('Show in Files');
  assert.deepEqual(store.reveal.at(-1), ['']);

  // While a take records, nothing in the store can change; showing a file needs the application.
  S.rec = { trackId: S.tracks[0].id };
  S.canPickDir = false;
  row('new.wav').fire('contextmenu', {});
  assert.deepEqual(menu.why(), { 'Place at playhead': 'Stop recording first', 'Rename…': 'Stop recording first', 'Show in Files': 'Needs the Ensemble application', 'Delete (and 2 clips)': 'Stop recording first' });
  row('sfx').fire('contextmenu', {});
  assert.deepEqual(Object.keys(menu.why()), ['New folder…', 'Rename…', 'Show in Files', 'Delete folder (2 samples)']);
  S.rec = null;
  S.importing = { done: 0, total: 2, name: 'x' };
  list.fire('contextmenu', {});
  assert.equal(menu.why()['New folder…'], 'Wait for the import to finish');
});

test('sidebar: names are typed in place for a rename and for a new folder', () => {
  const { list, panel, listing, row, store, calls, text } = sidebarFixture();
  panel.setListing(listing, new Set());
  // Rename a sample: the field holds the name without ".wav".
  panel.startRename('old.wav', 'file');
  let field = row('old.wav').querySelector('.smp-name-edit');
  assert.equal(field.value, 'old');
  assert.equal(document.activeElement, field);
  assert.equal(row('old.wav').draggable, false);
  // A new listing arriving meanwhile does not take the field away.
  panel.setListing(listing, new Set());
  assert.equal(row('old.wav').querySelector('.smp-name-edit'), field);
  field.value = 'Older take';
  const typed = field.fire('keydown', key('Enter'));
  assert.ok(typed.stopped);
  assert.deepEqual(store.move, [['old.wav', 'Older take.wav', 'rename old']]);
  assert.equal(row('old.wav').querySelector('.smp-name-edit'), null, 'the field closed and the list was drawn again');
  // A name that cannot be: the field stays on Enter and says why.
  panel.startRename('old.wav', 'file');
  field = row('old.wav').querySelector('.smp-name-edit');
  field.value = 'a/b';
  field.fire('keydown', key('Enter'));
  assert.equal(store.move.length, 1);
  assert.ok(field.classList.contains('shake'));
  assert.match(calls.toast.at(-1)[0], /Names cannot contain/);
  field.fire('keydown', key('Escape'));
  assert.equal(row('old.wav').querySelector('.smp-name-edit'), null);
  // Leaving the field applies the name; an unchanged name does nothing.
  panel.startRename('sfx', 'dir');
  field = row('sfx').querySelector('.smp-name-edit');
  assert.equal(field.value, 'sfx');
  field.blur();
  assert.equal(store.move.length, 1);
  panel.startRename('sfx', 'dir');
  field = row('sfx').querySelector('.smp-name-edit');
  field.value = 'effects';
  field.blur();
  assert.deepEqual(store.move.at(-1), ['sfx', 'effects', 'rename sfx']);

  // New folder at the top level: an editable row first in the list, with a free name.
  panel.startNewFolder('');
  field = list.children[0].querySelector('.smp-name-edit');
  assert.ok(list.children[0].classList.contains('smp-folder'));
  assert.equal(field.value, 'New folder');
  field.fire('keydown', key('Enter'));
  assert.deepEqual(store.makeFolder, [['New folder']]);
  assert.deepEqual(text(), ['[empty]', '[sfx]', 'new', 'old']);
  // Inside a folder: the folder opens and the row sits under it.
  panel.startNewFolder('sfx');
  assert.deepEqual(list.children.map((li) => li.dataset.dir ?? li.dataset.file ?? '(field)').slice(0, 4), ['empty', 'sfx', '(field)', 'sfx/hits']);
  field = list.children[2].querySelector('.smp-name-edit');
  field.value = ' loops ';
  field.fire('keydown', key('Enter'));
  assert.deepEqual(store.makeFolder.at(-1), ['sfx/loops']);
  // Escape drops it.
  panel.startNewFolder('');
  list.children[0].querySelector('.smp-name-edit').fire('keydown', key('Escape'));
  assert.equal(store.makeFolder.length, 2);
});

test('sidebar: samples and folders are dragged onto folders; desktop files are imported where they are dropped', () => {
  const { list, panel, listing, row, S, store, imports, calls } = sidebarFixture();
  panel.setListing(listing, new Set());
  row('sfx').fire('click');
  const transfer = (types = []) => {
    const data = {};
    const dt = { types: [...types], dropEffect: '', effectAllowed: '', files: [], items: [], setData: (type, v) => ((data[type] = v), dt.types.includes(type) || dt.types.push(type)) };
    return dt;
  };
  // A sample is picked up.
  const dt = transfer();
  row('new.wav').fire('dragstart', { dataTransfer: dt });
  assert.equal(S.dragFile, 'new.wav');
  assert.deepEqual(dt.types, [SAMPLE_DRAG_TYPE]);
  assert.equal(dt.effectAllowed, 'copyMove');
  // Over a folder: it can go there, and the folder is outlined.
  let e = row('sfx').fire('dragover', { dataTransfer: dt });
  assert.deepEqual([e.defaultPrevented, dt.dropEffect], [true, 'move']);
  assert.ok(row('sfx').classList.contains('drop-target'));
  // Over a sample inside a folder: that sample's folder.
  e = row('sfx/whoosh.wav').fire('dragover', { dataTransfer: dt });
  assert.ok(row('sfx').classList.contains('drop-target'));
  // Over empty space or a sample at the top level: it is already there.
  e = list.fire('dragover', { dataTransfer: dt });
  assert.equal(dt.dropEffect, 'none');
  assert.ok(!row('sfx').classList.contains('drop-target') && !list.classList.contains('drop-target'));
  row('sfx/hits').fire('drop', { dataTransfer: dt });
  assert.deepEqual(store.move, [['new.wav', 'sfx/hits/new.wav', 'move new']]);
  assert.equal(S.dragFile, null);
  // A folder is picked up: not into itself or its inside, but to the top level.
  const fd = transfer();
  row('sfx').fire('dragstart', { dataTransfer: fd });
  assert.deepEqual([S.dragFolder, S.dragFile, fd.effectAllowed], ['sfx', null, 'move']);
  row('sfx/hits').fire('dragover', { dataTransfer: fd });
  assert.equal(fd.dropEffect, 'none');
  row('empty').fire('dragover', { dataTransfer: fd });
  assert.equal(fd.dropEffect, 'move');
  row('empty').fire('drop', { dataTransfer: fd });
  assert.deepEqual(store.move.at(-1), ['sfx', 'empty/sfx', 'move sfx']);
  row('sfx').fire('dragstart', { dataTransfer: fd });
  list.fire('dragend', {});
  assert.deepEqual([S.dragFolder, S.dragFile], [null, null]);
  // A sample inside a folder dropped on empty space goes to the top level.
  row('sfx/whoosh.wav').fire('dragstart', { dataTransfer: transfer() });
  const top = transfer([SAMPLE_DRAG_TYPE]);
  list.fire('dragover', { dataTransfer: top });
  assert.equal(top.dropEffect, 'move');
  assert.ok(list.classList.contains('drop-target'));
  list.fire('drop', { dataTransfer: top });
  assert.deepEqual(store.move.at(-1), ['sfx/whoosh.wav', 'whoosh.wav', 'move whoosh']);
  assert.ok(!list.classList.contains('drop-target'));
  // Files from the desktop: taken here (the page refuses them everywhere else), into the folder under the pointer.
  const desk = transfer(['Files']);
  desk.files = [{ name: 'a.mp3' }];
  e = row('sfx').fire('dragover', { dataTransfer: desk });
  assert.deepEqual([e.defaultPrevented, e.stopped, desk.dropEffect], [true, true, 'copy']);
  e = row('sfx').fire('drop', { dataTransfer: desk });
  assert.ok(e.defaultPrevented && e.stopped);
  assert.deepEqual(imports, [[{ entries: [], files: [{ name: 'a.mp3' }] }, 'sfx']]);
  list.fire('drop', { dataTransfer: desk });
  assert.equal(imports.at(-1)[1], '');
  // Not while a take records; moves also wait for a running import.
  S.rec = { trackId: 't1' };
  e = list.fire('dragover', { dataTransfer: desk });
  assert.equal(desk.dropEffect, 'none');
  list.fire('drop', { dataTransfer: desk });
  assert.equal(imports.length, 2);
  assert.deepEqual(calls.toast.at(-1), ['Stop recording first', 'error']);
  S.rec = null;
  S.importing = { done: 0, total: 1, name: 'x' };
  row('old.wav').fire('dragstart', { dataTransfer: transfer() });
  const blockedMove = transfer([SAMPLE_DRAG_TYPE]);
  row('empty').fire('dragover', { dataTransfer: blockedMove });
  assert.equal(blockedMove.dropEffect, 'none');
  // Dragged text is none of the list's business.
  const textDrag = transfer(['text/plain']);
  e = list.fire('dragover', { dataTransfer: textDrag });
  assert.deepEqual([e.defaultPrevented, e.stopped], [false, false]);
});

test('sidebar: the player panel follows the player', () => {
  const { panel, player, listing, row } = sidebarFixture();
  panel.setListing(listing, new Set());
  const $ = (id) => document.getElementById(id);
  assert.deepEqual([$('pl-name').textContent, $('pl-back').disabled, $('pl-seek').disabled], ['No sample loaded', true, true]);
  player.file = 'old.wav';
  player.engine.sources.set('old.wav', { buffer: { duration: 12.5 } });
  panel.updatePlayer();
  assert.deepEqual([$('pl-name').textContent, $('pl-name').title, $('pl-back').disabled, $('pl-seek').disabled, $('pl-seek').max, $('pl-dur').textContent], ['old', 'old.wav', false, false, '12.5', '0:12.5']);
  assert.ok(row('old.wav').classList.contains('current'));
  assert.equal(row('old.wav').querySelector('.pv').title, 'Resume');
  // The seek bar moves the player; while it is held the page does not move it back.
  $('pl-seek').fire('pointerdown');
  $('pl-seek').value = '3';
  $('pl-seek').fire('input');
  assert.equal(player.position(), 3);
  assert.equal($('pl-time').textContent, '0:03.0');
  player.offset = 5;
  panel.updatePlayerPosition();
  assert.equal($('pl-seek').value, '3');
  $('pl-seek').fire('change');
  panel.updatePlayerPosition();
  assert.deepEqual([$('pl-seek').value, $('pl-time').textContent], ['5', '0:05.0']);
  // The sample is renamed: the panel shows the new name.
  player.rename('old.wav', 'sfx/Older.wav', 'file');
  assert.equal($('pl-name').textContent, 'Older');
  player.rename('sfx', 'fx', 'dir');
  assert.equal(player.file, 'fx/Older.wav');
  player.release('fx/Older.wav');
  assert.equal($('pl-name').textContent, 'No sample loaded');
});
