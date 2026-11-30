// Limiter device: a look-ahead peak limiter for the end of a chain. Gain drives the
// signal into the ceiling; the meters show the input level, the gain reduction (growing
// downward from the top) and the output level, which never passes the ceiling.
import { knob, chooser, hiDpiCanvas, palette, levelBar, levelColor, fmt } from '../ui-kit.js';
import { LIMITS, LOOKAHEADS_MS, defaultParams, device } from './dsp.js';

const W = 300;
const METER_W = 156;
const METER_H = 188;
const DB_MIN = -48;
const DB_MAX = 6;
const GR_MAX = 24;
const BAR_W = 14;
const FALL_DB_S = 24; // level display release
const GR_FALL_DB_S = 48; // gain reduction display release
const HOLD_FALL_DB_S = 8;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const finite = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

function mountUI(body, { params, setParams }) {
  let p = { ...defaultParams(), ...params };
  const D = defaultParams();
  const pal = palette();
  const root = document.createElement('div');
  root.className = 'fx-limiter';

  let dirty = true;
  const emit = (partial) => {
    p = { ...p, ...partial };
    dirty = true;
    setParams(partial);
  };

  const gain = knob({ label: 'Gain', min: LIMITS.gain[0], max: LIMITS.gain[1], value: p.gain, def: D.gain, step: 0.1, format: fmt.db, onInput: (v) => emit({ gain: v }) });
  const ceiling = knob({ label: 'Ceiling', min: LIMITS.ceiling[0], max: LIMITS.ceiling[1], value: p.ceiling, def: D.ceiling, step: 0.1, format: fmt.db, onInput: (v) => emit({ ceiling: v }) });
  const release = knob({ label: 'Release', min: LIMITS.release[0], max: LIMITS.release[1], value: p.release, def: D.release, scale: 'log', step: 0.1, format: fmt.ms, onInput: (v) => emit({ release: v }) });
  const lookahead = chooser({ label: 'Lookahead', options: LOOKAHEADS_MS.map((ms) => ({ value: ms, label: `${ms} ms` })), value: p.lookahead, vertical: true, onInput: (v) => emit({ lookahead: v }) });
  gain.el.title = 'Drives the signal into the ceiling';
  ceiling.el.title = 'The output never goes above this level';
  release.el.title = 'How fast the gain recovers after a peak';
  lookahead.el.title = 'Delays the audio so the limiter acts before each peak (adds latency)';

  const ctl = document.createElement('div');
  ctl.className = 'lim-ctl';
  const cell = document.createElement('div');
  cell.className = 'lim-cell';
  cell.append(lookahead.el);
  ctl.append(gain.el, ceiling.el, release.el, cell);

  const meterCv = document.createElement('canvas');
  meterCv.className = 'fx-screen';
  const mg = hiDpiCanvas(meterCv, METER_W, METER_H);
  root.append(ctl, meterCv);
  body.append(root);

  // Display state in dB, fed by meter messages and released between them.
  const lvl = { in: -Infinity, out: -Infinity, gr: 0, holdIn: -Infinity, holdOut: -Infinity };

  function onMeter(msg) {
    if (msg?.type !== 'meter') return;
    lvl.in = Math.max(lvl.in, finite(msg.inPeak, -Infinity));
    lvl.out = Math.max(lvl.out, finite(msg.outPeak, -Infinity));
    lvl.gr = Math.max(lvl.gr, clamp(finite(msg.gr, 0), 0, GR_MAX));
    lvl.holdIn = Math.max(lvl.holdIn, lvl.in);
    lvl.holdOut = Math.max(lvl.holdOut, lvl.out);
    dirty = true;
  }

  const top = 6;
  const bot = METER_H - 16;
  const xIn = 26;
  const xGr = (METER_W - BAR_W) / 2;
  const xOut = METER_W - 26 - BAR_W;
  const yOf = (db) => bot - ((clamp(db, DB_MIN, DB_MAX) - DB_MIN) / (DB_MAX - DB_MIN)) * (bot - top);
  const grY = (gr) => top + (clamp(gr, 0, GR_MAX) / GR_MAX) * (bot - top);

  function draw() {
    mg.clearRect(0, 0, METER_W, METER_H);
    mg.fillStyle = pal.screen;
    mg.fillRect(0, 0, METER_W, METER_H);
    mg.font = '8px Inter, system-ui, sans-serif';
    mg.textAlign = 'center';
    mg.lineWidth = 1;
    mg.strokeStyle = pal.grid;
    mg.fillStyle = pal.dim;
    mg.beginPath();
    for (const db of [0, -12, -24, -36]) {
      const y = Math.round(yOf(db)) + 0.5;
      mg.moveTo(xIn - 4, y);
      mg.lineTo(xIn + BAR_W + 4, y);
      mg.moveTo(xOut - 4, y);
      mg.lineTo(xOut + BAR_W + 4, y);
      mg.fillText(String(db), 11, y + 3);
      mg.fillText(String(db), METER_W - 11, y + 3);
    }
    for (const gr of [6, 12, 24]) {
      const y = Math.round(grY(gr)) + 0.5;
      mg.moveTo(xGr - 4, y);
      mg.lineTo(xGr + BAR_W + 4, y);
      mg.fillText(String(gr), xGr + BAR_W + 13, y + 3);
    }
    mg.stroke();
    for (const x of [xIn, xGr, xOut]) {
      mg.fillStyle = pal.grid;
      mg.fillRect(x, top, BAR_W, bot - top);
    }
    if (lvl.in > DB_MIN) levelBar(mg, pal, xIn, BAR_W, lvl.in, yOf, bot);
    if (lvl.out > DB_MIN) levelBar(mg, pal, xOut, BAR_W, lvl.out, yOf, bot);
    if (lvl.gr > 0.05) {
      mg.fillStyle = pal.meter;
      mg.fillRect(xGr, top, BAR_W, grY(lvl.gr) - top);
    }
    for (const [x, hold] of [
      [xIn, lvl.holdIn],
      [xOut, lvl.holdOut],
    ]) {
      if (!(hold > DB_MIN)) continue;
      mg.fillStyle = levelColor(pal, hold);
      mg.fillRect(x, Math.round(yOf(hold)), BAR_W, 1);
    }
    // The ceiling, on the output meter's scale.
    mg.fillStyle = pal.dim;
    mg.fillRect(xOut - 4, Math.round(yOf(p.ceiling)), BAR_W + 8, 1);
    mg.fillStyle = pal.dim;
    mg.fillText('In', xIn + BAR_W / 2, METER_H - 4);
    mg.fillText('GR', xGr + BAR_W / 2, METER_H - 4);
    mg.fillText('Out', xOut + BAR_W / 2, METER_H - 4);
  }

  let raf = 0;
  let last = performance.now();
  function frame(now) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    let moving = false;
    for (const k of ['in', 'out']) {
      if (lvl[k] > DB_MIN) {
        lvl[k] -= FALL_DB_S * dt;
        moving = true;
      } else lvl[k] = -Infinity;
    }
    if (lvl.gr > 0) {
      lvl.gr = Math.max(0, lvl.gr - GR_FALL_DB_S * dt);
      moving = true;
    }
    for (const k of ['holdIn', 'holdOut']) {
      if (lvl[k] > DB_MIN) {
        lvl[k] -= HOLD_FALL_DB_S * dt;
        moving = true;
      } else lvl[k] = -Infinity;
    }
    if (moving || dirty) {
      draw();
      dirty = false;
    }
  }
  raf = requestAnimationFrame(frame);

  function update(next) {
    p = { ...defaultParams(), ...next };
    gain.set(p.gain);
    ceiling.set(p.ceiling);
    release.set(p.release);
    lookahead.set(p.lookahead);
    dirty = true;
  }

  function destroy() {
    cancelAnimationFrame(raf);
    raf = 0;
    root.remove();
  }

  draw();
  return { onMeter, update, destroy };
}

export default {
  id: device.type,
  name: device.name,
  width: W,
  processorUrl: new URL('./processor.js', import.meta.url).href,
  processorName: 'fx-limiter',
  latency: device.latency,
  defaultParams: device.defaultParams,
  mountUI,
};
