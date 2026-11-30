// Gate: noise gate for cleaning up vocals between phrases. The display scrolls
// the input level (grey area) and output level (white line) with closed-gate
// spans tinted; the cream threshold line is dragged directly to set the cutoff,
// and the dashed return line below it sets the hysteresis.
import { knob, chooser, dropdown, toggle, hiDpiCanvas, palette, fmt } from '../ui-kit.js';
import { defaultParams, LIMITS, LOOKAHEADS_MS, SC_HPF_HZ, FLOOR_OFF, device } from './dsp.js';

const W = 524;
const DISP_W = 300;
const DISP_H = 188;
const BAR_W = 14;
const PAD_T = 6;
const PAD_B = 12; // strip below -80 dB where silence (-inf) is drawn
const DB_LO = -80;
const DB_HI = 0;
const HIST_N = DISP_W;
const GRAB_PX = 5;
const STALE_MS = 250; // no meter message for this long: show the gate as idle
const DEF = defaultParams();

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round1 = (v) => Math.round(v * 10) / 10;
const PLOT_H = DISP_H - PAD_T - PAD_B;
const dbToY = (db) => (db < DB_LO ? DISP_H - 1 : PAD_T + ((DB_HI - Math.min(db, DB_HI)) / (DB_HI - DB_LO)) * PLOT_H);
const yToDb = (y) => clamp(DB_HI - ((y - PAD_T) / PLOT_H) * (DB_HI - DB_LO), DB_LO, DB_HI);
const DB_PER_PX = (DB_HI - DB_LO) / PLOT_H;
const fmtFloor = (v) => (v <= FLOOR_OFF ? '-∞ dB' : fmt.db(v));
// Hold knob turns over sqrt(hold) so the short holds used on vocals get most of the travel.
const holdToKnob = (ms) => Math.sqrt(clamp(ms, ...LIMITS.hold) / LIMITS.hold[1]);
const knobToHold = (u) => round1(LIMITS.hold[1] * u * u);

export default {
  id: device.type,
  name: device.name,
  width: W,
  processorUrl: new URL('./processor.js', import.meta.url).href,
  processorName: 'fx-gate',
  latency: device.latency,
  defaultParams: device.defaultParams,
  mountUI,
};

function mountUI(body, { params, setParams }) {
  let p = { ...defaultParams(), ...params };
  const pal = palette();
  const root = document.createElement('div');
  root.className = 'fx-gate';

  let dirty = true;
  const set = (k) => (v) => {
    p = { ...p, [k]: v };
    setParams({ [k]: v });
    dirty = true;
  };

  // Display + gain bar.
  const dispCv = document.createElement('canvas');
  dispCv.className = 'fx-screen gt-disp';
  dispCv.title = 'Drag the solid line to set the threshold, the dashed line to set the return (Shift = fine, double-click = reset)';
  const dg = hiDpiCanvas(dispCv, DISP_W, DISP_H);
  const barCv = document.createElement('canvas');
  barCv.className = 'fx-screen';
  barCv.title = 'Gate state and current gain';
  const bg = hiDpiCanvas(barCv, BAR_W, DISP_H);

  // Controls.
  const ctl = document.createElement('div');
  ctl.className = 'gt-ctl';
  const knobs = document.createElement('div');
  knobs.className = 'gt-knobs';
  const K = (o) => knob({ size: 30, ...o });
  const setThreshold = (v) => {
    threshold.set(v);
    set('threshold')(v);
  };
  const threshold = K({ label: 'Threshold', min: LIMITS.threshold[0], max: LIMITS.threshold[1], value: p.threshold, def: DEF.threshold, step: 0.1, format: fmt.db, onInput: set('threshold') });
  const ret = K({ label: 'Return', min: LIMITS.return[0], max: LIMITS.return[1], value: p.return, def: DEF.return, step: 0.1, format: (v) => `${v.toFixed(1)} dB`, onInput: set('return') });
  const floor = K({ label: 'Floor', min: LIMITS.floor[0], max: LIMITS.floor[1], value: p.floor, def: DEF.floor, step: 0.5, format: fmtFloor, onInput: set('floor') });
  const attack = K({ label: 'Attack', min: LIMITS.attack[0], max: LIMITS.attack[1], scale: 'log', value: p.attack, def: DEF.attack, format: fmt.ms, onInput: (v) => set('attack')(Number(v.toPrecision(3))) });
  const hold = K({ label: 'Hold', min: 0, max: 1, value: holdToKnob(p.hold), def: holdToKnob(DEF.hold), format: (u) => fmt.ms(knobToHold(u)), onInput: (u) => set('hold')(knobToHold(u)) });
  const release = K({ label: 'Release', min: LIMITS.release[0], max: LIMITS.release[1], scale: 'log', value: p.release, def: DEF.release, format: fmt.ms, onInput: (v) => set('release')(Number(v.toPrecision(3))) });
  threshold.el.title = 'Gate opens when the level rises above this';
  ret.el.title = 'Hysteresis: the gate closes only when the level falls this far below the threshold';
  floor.el.title = 'Gain while closed (-∞ = silence)';
  attack.el.title = 'Fade-in time when the gate opens';
  hold.el.title = 'Minimum time the gate stays open after the level drops';
  release.el.title = 'Fade-out time when the gate closes';
  knobs.append(threshold.el, ret.el, floor.el, attack.el, hold.el, release.el);

  const look = chooser({ label: 'Lookahead', value: p.lookahead, onInput: set('lookahead'), options: LOOKAHEADS_MS.map((v) => ({ value: v, label: v ? `${v} ms` : '0' })) });
  look.el.title = 'Delays the audio so the gate opens before each onset (adds latency)';
  const rowA = document.createElement('div');
  rowA.className = 'gt-row';
  rowA.append(look.el);
  const hpf = dropdown({ label: 'SC HPF', value: p.scHpf, onInput: set('scHpf'), options: SC_HPF_HZ.map((f) => ({ value: f, label: f ? `${f} Hz` : 'Off' })) });
  hpf.el.title = 'Sidechain high-pass: keeps rumble and hum from opening the gate';
  const flip = toggle({ label: 'Flip', value: p.flip, onInput: set('flip') });
  flip.el.title = 'Invert: pass only what is below the threshold';
  const rowB = document.createElement('div');
  rowB.className = 'gt-row';
  rowB.append(hpf.el, flip.el);
  ctl.append(knobs, rowA, rowB);

  root.append(dispCv, barCv, ctl);
  body.append(root);

  // Live state (preallocated rings; no per-frame allocation).
  const hIn = new Float32Array(HIST_N).fill(-Infinity);
  const hOut = new Float32Array(HIST_N).fill(-Infinity);
  const hGain = new Float32Array(HIST_N).fill(1); // linear
  let hPos = 0;
  let gainNow = 0;
  let openNow = false;
  let envNow = -Infinity;
  let lastMsg = -Infinity;
  let wasStale = true;
  let raf = 0;

  function onMeter(m) {
    if (!m || typeof m.inPeak !== 'number') return;
    lastMsg = performance.now();
    hIn[hPos] = m.inPeak;
    hOut[hPos] = m.outPeak;
    gainNow = Number.isFinite(m.gain) ? 10 ** (m.gain / 20) : 0;
    hGain[hPos] = gainNow;
    hPos = (hPos + 1) % HIST_N;
    openNow = !!m.open;
    envNow = typeof m.env === 'number' ? m.env : -Infinity;
    dirty = true;
  }

  // Threshold / return line interaction.
  const yOf = (e) => e.clientY - dispCv.getBoundingClientRect().top;
  const retDb = () => p.threshold - p.return;
  /** Which line a pointer at y is on: 'thr', 'ret' or null. */
  function hit(y) {
    const dT = Math.abs(y - dbToY(p.threshold));
    const dR = Math.abs(y - dbToY(retDb()));
    if (dT <= GRAB_PX && dR <= GRAB_PX) return y > dbToY(p.threshold) + 1 ? 'ret' : 'thr'; // lines overlap: below picks return
    if (dT <= GRAB_PX) return 'thr';
    if (dR <= GRAB_PX) return 'ret';
    return null;
  }
  let drag = null;
  const onDown = (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const y = yOf(e);
    const h = hit(y);
    if (h === 'ret') drag = { kind: 'ret', y: e.clientY, val: p.return };
    else {
      if (h !== 'thr') setThreshold(round1(yToDb(y)));
      drag = { kind: 'thr', y: e.clientY, val: p.threshold };
    }
    dispCv.setPointerCapture(e.pointerId);
    dispCv.style.cursor = 'ns-resize';
  };
  const onMove = (e) => {
    if (!drag) {
      dispCv.style.cursor = hit(yOf(e)) ? 'ns-resize' : 'default';
      return;
    }
    const ddb = -(e.clientY - drag.y) * DB_PER_PX * (e.shiftKey ? 0.1 : 1);
    drag.y = e.clientY;
    if (drag.kind === 'thr') {
      drag.val = clamp(drag.val + ddb, ...LIMITS.threshold);
      const v = round1(drag.val);
      if (v !== p.threshold) setThreshold(v);
    } else {
      // Dragging the return line down widens the hysteresis.
      drag.val = clamp(drag.val - ddb, ...LIMITS.return);
      const v = round1(drag.val);
      if (v !== p.return) {
        ret.set(v);
        set('return')(v);
      }
    }
  };
  const onUp = () => (drag = null);
  const onDbl = (e) => {
    if (hit(yOf(e)) === 'ret') {
      ret.set(DEF.return);
      set('return')(DEF.return);
    } else setThreshold(DEF.threshold);
  };
  const onWheel = (e) => {
    e.preventDefault();
    const v = round1(clamp(p.threshold - Math.sign(e.deltaY) * (e.shiftKey ? 0.1 : 0.5), ...LIMITS.threshold));
    if (v !== p.threshold) setThreshold(v);
  };
  dispCv.addEventListener('pointerdown', onDown);
  dispCv.addEventListener('pointermove', onMove);
  dispCv.addEventListener('pointerup', onUp);
  dispCv.addEventListener('pointercancel', onUp);
  dispCv.addEventListener('lostpointercapture', onUp);
  dispCv.addEventListener('dblclick', onDbl);
  dispCv.addEventListener('wheel', onWheel, { passive: false });

  function frame(now) {
    raf = requestAnimationFrame(frame);
    const stale = now - lastMsg > STALE_MS;
    if (stale !== wasStale) (wasStale = stale), (dirty = true);
    if (!dirty) return;
    dirty = false;
    drawDisplay();
    drawBar(stale);
  }

  function drawDisplay() {
    const g = dg;
    g.clearRect(0, 0, DISP_W, DISP_H);
    g.font = '9px Inter, system-ui, sans-serif';

    // Grid.
    g.lineWidth = 1;
    g.strokeStyle = pal.grid;
    g.beginPath();
    for (let d = 0; d >= -72; d -= 12) {
      const y = Math.round(dbToY(d)) + 0.5;
      g.moveTo(0, y);
      g.lineTo(DISP_W, y);
    }
    g.stroke();

    // Attenuation tint: a soft lift of the black where the gate was pulling the level down.
    g.fillStyle = pal.accentSoft;
    for (let i = 0; i < HIST_N; i++) {
      const a = 1 - hGain[(hPos + i) % HIST_N];
      if (a > 0.02) {
        g.globalAlpha = a;
        g.fillRect(i, 0, 1, DISP_H);
      }
    }
    g.globalAlpha = 1;

    // Input peak (filled) and output peak (line), newest at the right.
    const bottom = DISP_H;
    g.fillStyle = pal.faint;
    g.globalAlpha = 0.42;
    g.beginPath();
    g.moveTo(0, bottom);
    for (let i = 0; i < HIST_N; i++) g.lineTo(i, dbToY(hIn[(hPos + i) % HIST_N]));
    g.lineTo(HIST_N, bottom);
    g.closePath();
    g.fill();
    g.globalAlpha = 1;
    g.strokeStyle = pal.meter;
    g.lineWidth = 1.2;
    g.beginPath();
    for (let i = 0; i < HIST_N; i++) {
      const y = dbToY(hOut[(hPos + i) % HIST_N]);
      i ? g.lineTo(i + 0.5, y) : g.moveTo(0.5, y);
    }
    g.stroke();

    // Axis labels.
    g.fillStyle = pal.dim;
    g.textAlign = 'left';
    for (let d = -12; d >= -72; d -= 12) g.fillText(String(d), 3, dbToY(d) - 2);
    g.fillText('0', 3, dbToY(0) + 9);
    g.fillText('-∞', 3, DISP_H - 2);

    // Return line (dashed, fainter) and threshold line (cream, a setting dragged here) with value tab.
    const yR = Math.round(dbToY(retDb())) + 0.5;
    const yT = Math.round(dbToY(p.threshold)) + 0.5;
    if (p.return > 0) {
      g.strokeStyle = pal.threshold;
      g.globalAlpha = 0.55;
      g.lineWidth = 1;
      g.setLineDash([4, 3]);
      g.beginPath();
      g.moveTo(0, yR);
      g.lineTo(DISP_W, yR);
      g.stroke();
      g.setLineDash([]);
      g.globalAlpha = 0.8;
      g.fillStyle = pal.threshold;
      g.textAlign = 'right';
      // Below the dashed line, clear of the threshold tab; above it near the bottom edge.
      const below = Math.max(yR, yT + 7) + 10;
      g.fillText(`return −${p.return.toFixed(1)}`, DISP_W - 4, below <= DISP_H - 2 ? below : yR - 3);
      g.globalAlpha = 1;
    }
    g.strokeStyle = pal.threshold;
    g.lineWidth = 1.5;
    g.beginPath();
    g.moveTo(0, yT);
    g.lineTo(DISP_W, yT);
    g.stroke();
    const label = fmt.db(p.threshold);
    g.font = '600 9.5px Inter, system-ui, sans-serif';
    const tw = g.measureText(label).width + 8;
    const ty = clamp(yT - 7, 0, DISP_H - 14);
    g.fillStyle = pal.threshold;
    g.fillRect(DISP_W - tw - 10, ty, tw + 6, 14);
    g.fillStyle = pal.ink;
    g.textAlign = 'right';
    g.fillText(label, DISP_W - 8, ty + 10);
    // Grip marks on the tab's left so the line reads as draggable.
    g.fillRect(DISP_W - tw - 7, ty + 4, 1, 6);
    g.fillRect(DISP_W - tw - 5, ty + 4, 1, 6);
  }

  function drawBar(stale) {
    const g = bg;
    g.clearRect(0, 0, BAR_W, DISP_H);
    const live = !stale;
    // Current gain on the display's dB axis; empty = fully closed at -inf floor.
    const top = dbToY(DB_HI);
    const bot = dbToY(DB_LO);
    const gDb = live ? (gainNow > 1e-6 ? 20 * Math.log10(gainNow) : -Infinity) : 0;
    const y = Math.max(top, Math.min(bot, dbToY(gDb)));
    g.fillStyle = pal.grid;
    g.fillRect(3, top, BAR_W - 6, bot - top);
    // Open: white; closing or closed: the fainter grey; idle: a quiet grey.
    g.fillStyle = live ? (openNow ? pal.meter : pal.faint) : pal.gridStrong;
    g.fillRect(3, y, BAR_W - 6, bot - y);
    // Gate-state lamp in the -inf strip below the scale: white while open.
    g.fillStyle = live && openNow ? pal.meter : pal.gridStrong;
    g.beginPath();
    g.arc(BAR_W / 2, DISP_H - PAD_B / 2, 3.5, 0, Math.PI * 2);
    g.fill();
    // Detector level tick.
    if (live && Number.isFinite(envNow) && envNow >= DB_LO) {
      g.fillStyle = pal.text;
      g.fillRect(0, Math.round(dbToY(envNow)), BAR_W, 1);
    }
    // Threshold tick.
    g.fillStyle = pal.threshold;
    g.fillRect(0, Math.round(dbToY(p.threshold)) - 1, 3, 2);
    g.fillRect(BAR_W - 3, Math.round(dbToY(p.threshold)) - 1, 3, 2);
  }

  function update(next) {
    p = { ...defaultParams(), ...next };
    threshold.set(p.threshold);
    ret.set(p.return);
    floor.set(p.floor);
    attack.set(p.attack);
    hold.set(holdToKnob(p.hold));
    release.set(p.release);
    look.set(p.lookahead);
    hpf.set(p.scHpf);
    flip.set(p.flip);
    dirty = true;
  }

  raf = requestAnimationFrame(frame);

  return {
    onMeter,
    update,
    destroy() {
      cancelAnimationFrame(raf);
      raf = 0;
      dispCv.removeEventListener('pointerdown', onDown);
      dispCv.removeEventListener('pointermove', onMove);
      dispCv.removeEventListener('pointerup', onUp);
      dispCv.removeEventListener('pointercancel', onUp);
      dispCv.removeEventListener('lostpointercapture', onUp);
      dispCv.removeEventListener('dblclick', onDbl);
      dispCv.removeEventListener('wheel', onWheel);
      root.remove();
    },
  };
}
