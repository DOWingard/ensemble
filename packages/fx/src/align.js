// Latency alignment of parallel strips. Each strip delays its signal by its chain's
// latency; padding every strip up to the slowest one keeps parallel channels sample
// aligned (live with Strip, offline with OfflineStrip):
//   L_i = strip_i.latency (whole samples),  Lmax = max_i L_i (0 for none),  pad_i = Lmax - L_i
// A change of Lmax re-pads every strip, not only the one that changed.
import { logger } from './log.js';

const log = logger('fx.strip');

/** Pad every strip to the largest latency among them; returns that latency. */
export function alignStrips(strips) {
  let lmax = 0;
  for (const s of strips) if (s.latency > lmax) lmax = s.latency;
  for (const s of strips) s.setPad(lmax - s.latency);
  return lmax;
}

/** A set of parallel strips kept aligned as members come, go and change latency. */
export class StripGroup {
  constructor({ onLatency } = {}) {
    this.members = [];
    this.previous = new Map(); // strip -> its own latency handler, restored on remove
    this.onLatency = typeof onLatency === 'function' ? onLatency : null;
    this.lmax = 0;
  }

  get strips() {
    return [...this.members];
  }

  /** Latency of the group in samples: the slowest member's. */
  get latency() {
    return this.lmax;
  }

  /** Add a strip; its latency changes re-align the group (after its own handler runs). */
  add(strip) {
    if (this.members.includes(strip)) return;
    const previous = typeof strip.onLatency === 'function' ? strip.onLatency : null;
    this.previous.set(strip, previous);
    strip.onLatency = (n) => {
      previous?.(n);
      this.align();
    };
    this.members.push(strip);
    this.align();
  }

  /** Remove a strip: its own handler is put back and its pad set to 0. */
  remove(strip) {
    const i = this.members.indexOf(strip);
    if (i < 0) return;
    this.members.splice(i, 1);
    strip.onLatency = this.previous.get(strip) ?? null;
    this.previous.delete(strip);
    strip.setPad(0);
    this.align();
  }

  /** Set every pad; returns the group latency. The group's onLatency fires only when it changes. */
  align() {
    const before = this.lmax;
    this.lmax = alignStrips(this.members);
    log.debug('strips aligned', { strips: this.members.length, latency: this.lmax });
    if (this.lmax !== before) this.onLatency?.(this.lmax);
    return this.lmax;
  }
}
