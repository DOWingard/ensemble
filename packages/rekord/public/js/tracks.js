// Channel headers: one beside each lane, scrolling with the lanes. A header carries the channel's
// name (double-click to rename), its level meter, Arm, Mute and FX, and its volume fader with a dB
// read-out. Under the last header is the row that adds a channel. Right-click a header for rename,
// effects, volume reset and delete. Every change goes through the app facade; nothing is stored here.
import { logger } from './log.js';
import { FADER_STEPS, gainToStep, stepToGain, formatDb, parseDb, round1, dbToGain, gainToDb } from './mix.js';
import { MAX_TRACK_NAME } from './format.js';
import { flattenChain } from '../fx/model.js';

const log = logger('tracks');
const METER_W = 56;
const METER_H = 8;
const BAR_H = 3;
/** How much of a meter bar survives each animation frame once the level falls. */
const METER_DECAY = 0.92;
/** Meter scale: -60 dB at the left, 0 dB at the right; white to -12 dB, cream to -3 dB, red above. */
const METER_FLOOR_DB = -60;
const ZONE_WARN = (-12 - METER_FLOOR_DB) / -METER_FLOOR_DB;
const ZONE_OVER = (-3 - METER_FLOOR_DB) / -METER_FLOOR_DB;
const RECORDING = 'Stop recording first';

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

/** Where a linear peak sits on the meter, 0..1. */
export const meterPosition = (peak) => (peak > 0 ? Math.min(1, Math.max(0, (20 * Math.log10(peak) - METER_FLOOR_DB) / -METER_FLOOR_DB)) : 0);

export class TrackHeaders {
  /** @param {{ host: HTMLElement, app: object }} o `host` is the list the headers are built in. */
  constructor({ host, app }) {
    this.host = host;
    this.app = app;
    /** @type {Map<string, {root: HTMLElement, name: HTMLElement, meter: HTMLCanvasElement, arm: HTMLButtonElement, mute: HTMLButtonElement, fx: HTMLButtonElement, fader: HTMLInputElement, db: HTMLElement, shown: number[]}>} */
    this.rows = new Map();
    this.metersLive = false;
    this.colors = null;

    const scroll = host.parentElement;
    const column = scroll?.parentElement ?? scroll ?? host;
    // The wheel over the header column scrolls the channels, as the lanes' own scrollbar does.
    column.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        if (this.app.timeline.setScrollY(this.app.S.view.scrollY + (e.deltaY || e.deltaX))) this.app.viewChanged();
      },
      { passive: false },
    );
    // The empty column below the last header adds a channel, like the row above it.
    scroll?.addEventListener('click', (e) => {
      if ((e.target === scroll || e.target === host) && !this.app.S.rec) this.app.addTrack();
    });
  }

  /** Build every header from the channel list. Called when channels come or go and when recording starts or stops. */
  render() {
    const { S } = this.app;
    this.host.replaceChildren();
    this.rows.clear();
    for (const t of S.tracks) {
      const row = this.build(t.id);
      this.rows.set(t.id, row);
      this.host.append(row.root);
    }
    const add = el('button', 'track-add', '+ Add channel');
    add.type = 'button';
    add.id = 'btn-add-track';
    add.disabled = Boolean(S.rec);
    add.title = S.rec ? RECORDING : 'Add a channel (or click below the last lane)';
    add.addEventListener('click', () => this.app.addTrack());
    this.host.append(add);
    this.updateAll();
    // The empty meters show at once; levels are drawn over them while something plays.
    for (const row of this.rows.values()) this.paintMeter(row);
    this.metersLive = false;
    this.setScroll(S.view.scrollY);
  }

  build(id) {
    const app = this.app;
    const root = el('div', 'track-h');
    root.dataset.track = id;
    const trow = el('div', 'trow');
    const name = el('span', 'tname');
    name.title = 'Double-click to rename';
    const meter = el('canvas', 'tmeter');
    const dpr = window.devicePixelRatio || 1;
    meter.width = Math.round(METER_W * dpr);
    meter.height = Math.round(METER_H * dpr);
    trow.append(name, meter);

    const btns = el('div', 'tbtns');
    const arm = el('button', 'arm', '● Arm');
    arm.type = 'button';
    arm.title = 'Record into this channel';
    const mute = el('button', 'mute', 'M');
    mute.type = 'button';
    mute.title = 'Mute this channel';
    const fx = el('button', 'fx', 'FX');
    fx.type = 'button';
    fx.title = "Show this channel's effects";
    btns.append(arm, mute, fx);

    const frow = el('div', 'tfader');
    const fader = el('input', 'fader');
    fader.type = 'range';
    fader.min = '0';
    fader.max = String(FADER_STEPS);
    fader.step = '1';
    fader.title = 'Volume: drag, double-click for 0 dB';
    const db = el('span', 'tdb en-num');
    db.title = 'Double-click to type a level';
    frow.append(fader, db);
    root.append(trow, btns, frow);

    name.addEventListener('dblclick', () => this.startRename(id));
    arm.addEventListener('click', () => app.armTrack(id));
    mute.addEventListener('click', () => {
      const t = app.trackById(id);
      if (t) app.setTrackMuted(id, !t.muted);
    });
    fx.addEventListener('click', () => app.showRack(id, { toggle: true }));
    fader.addEventListener('input', () => app.setTrackGain(id, stepToGain(Number(fader.value))));
    // The end of a drag or of a key press: the next move is a new undo step.
    fader.addEventListener('change', () => app.setTrackGain(id, stepToGain(Number(fader.value)), { final: true }));
    fader.addEventListener('dblclick', () => app.setTrackGain(id, 1, { final: true }));
    // A fader moved with the pointer gives the keyboard back to the page (Space plays again).
    fader.addEventListener('pointerup', () => fader.blur());
    db.addEventListener('dblclick', () => this.startLevelEdit(id));
    root.addEventListener('contextmenu', (e) => this.onContext(e, id));
    return { root, name, meter, arm, mute, fx, fader, db, shown: [0, 0] };
  }

  /** Bring one header in line with its channel: name, armed, mute, effects count, fader, read-out. */
  update(id) {
    const { S } = this.app;
    const row = this.rows.get(id);
    const t = this.app.trackById(id);
    if (!row || !t) return;
    const armed = S.armed === id;
    row.root.classList.toggle('armed', armed);
    row.root.classList.toggle('muted', t.muted);
    if (!row.name.isContentEditable && row.name.tagName === 'SPAN') row.name.textContent = t.name;
    row.arm.classList.toggle('on', armed);
    row.arm.disabled = Boolean(S.rec);
    row.mute.classList.toggle('on', t.muted);
    row.mute.setAttribute('aria-pressed', String(t.muted));
    const devices = flattenChain(t.fx.devices).length;
    row.fx.textContent = devices ? `FX ${devices}` : 'FX';
    row.fx.classList.toggle('on', S.fx.open && S.fx.target === id);
    // The slider is left alone while it already stands for this gain, so a drag is never fought.
    if (stepToGain(Number(row.fader.value)) !== t.gain) row.fader.value = String(gainToStep(t.gain));
    row.fader.setAttribute('aria-label', `${t.name} volume`);
    row.fader.setAttribute('aria-valuetext', formatDb(t.gain));
    if (row.db.tagName === 'SPAN') row.db.textContent = formatDb(t.gain);
  }

  updateAll() {
    for (const id of this.rows.keys()) this.update(id);
  }

  /** The headers move with the lanes: `y` pixels of the channel list are scrolled out at the top. */
  setScroll(y) {
    this.host.style.transform = `translateY(${-Math.round(y)}px)`;
  }

  /** A header that has just appeared flashes once. */
  flash(id) {
    const root = this.rows.get(id)?.root;
    if (!root) return;
    root.classList.add('new');
    root.addEventListener('animationend', () => root.classList.remove('new'), { once: true });
  }

  // ---------------------------------------------------------------- rename, typed level

  /** Edit a channel's name in place: Enter or leaving the field commits, Escape cancels. */
  startRename(id) {
    const row = this.rows.get(id);
    const t = this.app.trackById(id);
    if (!row || !t || row.name.tagName !== 'SPAN') return;
    const span = row.name;
    const input = el('input', 'tname-edit');
    input.type = 'text';
    input.maxLength = MAX_TRACK_NAME;
    input.value = t.name;
    input.setAttribute('aria-label', 'Channel name');
    let done = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      row.name = span;
      input.replaceWith(span);
      if (commit) this.app.renameTrack(id, input.value);
      this.update(id);
    };
    input.addEventListener('keydown', (e) => {
      // Typing a name must not reach the page's shortcuts.
      e.stopPropagation();
      if (e.key === 'Enter') finish(true);
      else if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
    row.name = input;
    span.replaceWith(input);
    input.focus();
    input.select();
  }

  /** Type a level in dB ("-12", "-12 dB", "-inf"): Enter applies it, Escape cancels. */
  startLevelEdit(id) {
    const row = this.rows.get(id);
    const t = this.app.trackById(id);
    if (!row || !t || row.db.tagName !== 'SPAN') return;
    const span = row.db;
    const input = el('input', 'tdb-edit en-num');
    input.type = 'text';
    input.value = t.gain > 0 ? String(round1(gainToDb(t.gain))) : '-inf';
    input.setAttribute('aria-label', `${t.name} volume in dB`);
    let done = false;
    const close = () => {
      if (done) return;
      done = true;
      row.db = span;
      input.replaceWith(span);
      this.update(id);
    };
    const apply = (keepOpen) => {
      const db = parseDb(input.value);
      if (db === null) {
        log.debug('typed level not understood', { text: input.value.slice(0, 40) });
        if (!keepOpen) return close();
        // Not a level: the field stays, and shakes to say so.
        input.classList.remove('shake');
        void input.offsetWidth;
        input.classList.add('shake');
        return;
      }
      close();
      this.app.setTrackGain(id, dbToGain(round1(db)), { final: true });
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') apply(true);
      else if (e.key === 'Escape') close();
    });
    input.addEventListener('blur', () => apply(false));
    row.db = input;
    span.replaceWith(input);
    input.focus();
    input.select();
  }

  // ---------------------------------------------------------------- menu

  onContext(e, id) {
    e.preventDefault();
    const app = this.app;
    const { S } = app;
    if (!app.trackById(id)) return;
    app.startMenu();
    app.menuItem('Rename…', 'dbl-click', () => this.startRename(id));
    app.menuItem('Show effects', '', () => app.showRack(id));
    app.menuItem('Reset volume to 0 dB', '', () => app.setTrackGain(id, 1, { final: true }));
    app.menuSeparator();
    app.menuItem('Delete channel', '', () => app.deleteTrack(id), S.rec ? RECORDING : S.tracks.length <= 1 ? 'A project needs at least one channel' : null);
    app.placeMenu(e.clientX, e.clientY);
  }

  // ---------------------------------------------------------------- meters

  /**
   * Draw every channel's level, once per animation frame. Does nothing while nothing plays and
   * every bar has fallen back to empty.
   */
  drawMeters() {
    const engine = this.app.engine;
    if (!engine.isPlaying && !this.metersLive) return;
    let live = false;
    for (const [id, row] of this.rows) {
      const level = engine.level(id);
      for (let side = 0; side < 2; side++) {
        const v = Math.max(level[side], row.shown[side] * METER_DECAY);
        row.shown[side] = v < 1e-4 ? 0 : v;
      }
      if (row.shown[0] > 0 || row.shown[1] > 0) live = true;
      this.paintMeter(row);
    }
    this.metersLive = live;
  }

  paintMeter(row) {
    const c = (this.colors ??= readColors());
    const g = row.meter.getContext('2d');
    const w = row.meter.width;
    const h = row.meter.height;
    const bar = Math.round((BAR_H / METER_H) * h);
    g.clearRect(0, 0, w, h);
    for (let side = 0; side < 2; side++) {
      const y = side === 0 ? 0 : h - bar;
      g.fillStyle = c.ground;
      g.fillRect(0, y, w, bar);
      const pos = meterPosition(row.shown[side]);
      if (pos <= 0) continue;
      // Hard-edged zones: the colour says which part of the scale the level reached.
      g.fillStyle = c.level;
      g.fillRect(0, y, Math.min(pos, ZONE_WARN) * w, bar);
      if (pos > ZONE_WARN) {
        g.fillStyle = c.warn;
        g.fillRect(ZONE_WARN * w, y, (Math.min(pos, ZONE_OVER) - ZONE_WARN) * w, bar);
      }
      if (pos > ZONE_OVER) {
        g.fillStyle = c.over;
        g.fillRect(ZONE_OVER * w, y, (pos - ZONE_OVER) * w, bar);
      }
    }
  }
}

/** The meter's colours, from the theme. Missing tokens are logged once and draw nothing. */
function readColors() {
  const style = getComputedStyle(document.documentElement);
  const read = (token) => {
    const value = style.getPropertyValue(token).trim();
    if (!value) log.warn('theme token missing for the channel meters', { token });
    return value;
  };
  return { ground: read('--en-line'), level: read('--en-text'), warn: read('--en-warn'), over: read('--en-record') };
}
