// The effects panel: one rack of the effects package that shows the chain of the master or of one
// channel at a time. Which one it shows ("the target") is chosen with a channel's FX button, the
// Master FX button or the selector in the panel's head. An edit made in the rack goes to the app
// as the new chain of that target; undo, a deleted channel or a rename come back through refresh().
import { Rack } from '../fx/rack.js';
import { SAMPLE_RATE } from './engine.js';
import { logger } from './log.js';

const log = logger('fx-host');
const MASTER = 'master';
const ADD_HINT = 'Add one with “+ Add device…”.';

export class RackHost {
  /** @param {{ host: HTMLElement, app: object }} o `host` is the panel the rack is built in. */
  constructor({ host, app }) {
    this.host = host;
    this.app = app;
    /** 'master' or the id of the channel whose chain the rack shows. */
    this.target = MASTER;
    /** Devices whose audio could not start, per target, so the mark survives looking at another rack. */
    this.errors = new Map(); // target -> Map(uid -> message)

    this.rack = new Rack(host, {
      items: [],
      title: 'Master FX',
      sampleRate: SAMPLE_RATE,
      onChange: (items, change) => this.app.setChain(this.target, items, change),
      // Only the devices on screen send meter data, and only those of the chain that shows.
      onMeterTargets: (uids) => this.app.engine.setDeviceMeters(this.target, uids),
    });

    this.select = document.createElement('select');
    this.select.id = 'fx-target';
    this.select.className = 'fx-target';
    this.select.title = 'Show the effects of another channel';
    this.select.setAttribute('aria-label', 'Effects of');
    this.select.addEventListener('change', () => this.app.showRack(this.select.value));
    const grow = this.rack.head.querySelector('.fx-grow');
    if (grow) grow.before(this.select);
    else {
      log.warn('the rack head has no spacer; the channel selector goes to its end');
      this.rack.head.append(this.select);
    }
  }

  /** The target if it still exists, the master otherwise. */
  resolve(target) {
    return target !== MASTER && this.app.trackById(target) ? target : MASTER;
  }

  /**
   * Show the rack of `target`. With `toggle`, hide the panel when that rack is already showing.
   * `open: false` keeps the panel closed and only remembers the target (a project saved that way).
   */
  show(target, { toggle = false, open = true } = {}) {
    const { S } = this.app;
    const next = this.resolve(target);
    if (toggle && S.fx.open && S.fx.target === next) S.fx.open = false;
    else {
      S.fx.target = next;
      S.fx.open = open !== false;
    }
    this.refresh();
    log.debug('rack shown', { target: S.fx.target, open: S.fx.open });
  }

  /** Bring the panel in line with the state: target, its name and chain, the channel list, open or closed. */
  refresh() {
    const { S } = this.app;
    const target = this.resolve(S.fx.target);
    if (target !== S.fx.target) {
      log.warn('the channel whose effects were showing is gone; showing the master', { target: S.fx.target });
      S.fx.target = target;
    }
    const live = new Set([MASTER, ...S.tracks.map((t) => t.id)]);
    for (const key of [...this.errors.keys()]) if (!live.has(key)) this.errors.delete(key);

    const track = target === MASTER ? null : this.app.trackById(target);
    this.target = target;
    this.fillSelect();
    this.rack.setTitle(track ? `FX · ${track.name}` : 'Master FX');
    this.rack.setEmptyText(track ? `No effects on ${track.name}. ${ADD_HINT}` : `No effects on the master channel. ${ADD_HINT}`);
    this.rack.setItems(this.app.chainOf(target) ?? []);
    for (const [uid, message] of this.errors.get(target) ?? []) this.rack.setDeviceError(uid, message);
    this.host.hidden = !S.fx.open;
    this.rack.setVisible(S.fx.open);
  }

  fillSelect() {
    const { S } = this.app;
    const want = [[MASTER, 'Master'], ...S.tracks.map((t) => [t.id, t.name])];
    const have = Array.from(this.select.options, (o) => [o.value, o.textContent]);
    if (JSON.stringify(want) !== JSON.stringify(have)) this.select.replaceChildren(...want.map(([value, text]) => new Option(text, value)));
    this.select.value = this.target;
  }

  /** Meter data of a device in a chain; shown when that chain is the one on screen. */
  onMeter(target, uid, msg) {
    if (target === this.target) this.rack.onMeter(uid, msg);
  }

  /** A device's audio could not start (`message`), or started after all (null). */
  onDeviceError(target, uid, message) {
    const text = typeof message === 'string' && message ? message : null;
    let of = this.errors.get(target);
    if (text) {
      if (!of) this.errors.set(target, (of = new Map()));
      of.set(uid, text);
      log.warn('an effect could not start', { target, uid, message: text });
    } else of?.delete(uid);
    if (target === this.target) this.rack.setDeviceError(uid, text);
  }
}
