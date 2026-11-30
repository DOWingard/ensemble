// Saturator device: waveshaping curves for warmth/presence, with a transfer-curve
// display traced by the live input, curve chooser, drive/bias/colour/output/mix
// knobs, DC and soft-clip toggles, and in/out peak meters.
import { knob, dropdown, toggle, hiDpiCanvas, palette, levelBar, levelColor, fmt } from '../ui-kit.js';
import { CURVES, PARAM_RANGES, defaultParams, transfer, device } from './dsp.js';

const DISP_W = 150;
const DISP_H = 143;
const METER_W = 56;
const METER_H = 106;
const DB_MIN = -48;
const DB_MAX = 6;
const TRAIL = 6; // meter frames of input trace kept on screen

const pctSigned = (v) => `${v > 0 ? '+' : ''}${Math.round(v)} %`;
const toDb = (a) => (a > 1e-6 ? 20 * Math.log10(a) : -120);

function mountUI(body, { params, setParams }) {
  body.classList.add('fx-saturator');
  const pal = palette();
  let p = { ...defaultParams(), ...params };
  const R = PARAM_RANGES;
  const D = defaultParams();
  const emit = (partial) => {
    p = { ...p, ...partial };
    dirty = true;
    setParams(partial);
  };

  const drive = knob({ label: 'Drive', ...R.drive, value: p.drive, def: D.drive, format: fmt.db, size: 40, onInput: (v) => emit({ drive: v }) });
  const bias = knob({ label: 'Bias', ...R.bias, value: p.bias, def: D.bias, format: fmt.pct, size: 34, onInput: (v) => emit({ bias: v }) });
  const colour = knob({ label: 'Colour', ...R.colour, value: p.colour, def: D.colour, format: pctSigned, size: 34, onInput: (v) => emit({ colour: v }) });
  const output = knob({ label: 'Output', ...R.output, value: p.output, def: D.output, format: fmt.db, size: 34, onInput: (v) => emit({ output: v }) });
  const mix = knob({ label: 'Dry/Wet', ...R.mix, value: p.mix, def: D.mix, format: fmt.pct, size: 34, onInput: (v) => emit({ mix: v }) });
  const curve = dropdown({ label: '', options: CURVES.map((c) => ({ value: c.id, label: c.name })), value: p.curve, onInput: (v) => emit({ curve: v }) });
  const dc = toggle({ label: 'DC', value: !!p.dc, onInput: (v) => emit({ dc: v }) });
  const sc = toggle({ label: 'Soft Clip', value: !!p.softClip, onInput: (v) => emit({ softClip: v }) });
  dc.el.title = 'DC filter (removes the offset that Bias creates)';
  sc.el.title = 'Soft clip the final output';
  curve.el.title = 'Curve type';

  const screen = document.createElement('canvas');
  screen.className = 'fx-screen sat-screen';
  screen.title = 'Drag vertically to change Drive';
  const g = hiDpiCanvas(screen, DISP_W, DISP_H);
  const meterCv = document.createElement('canvas');
  meterCv.className = 'fx-screen';
  const mg = hiDpiCanvas(meterCv, METER_W, METER_H);

  const colA = document.createElement('div');
  colA.className = 'sat-col';
  colA.append(drive.el, bias.el);
  const mid = document.createElement('div');
  mid.className = 'sat-mid';
  const tg = document.createElement('div');
  tg.className = 'sat-tg';
  tg.append(dc.el, sc.el);
  mid.append(curve.el, screen, tg);
  const colC = document.createElement('div');
  colC.className = 'sat-col';
  colC.append(colour.el, output.el);
  const colD = document.createElement('div');
  colD.className = 'sat-col';
  colD.append(meterCv, mix.el);
  body.append(colA, mid, colC, colD);

  // Dragging on the display rides the drive, like the knob.
  let drag = null;
  const onDown = (e) => {
    e.preventDefault();
    screen.setPointerCapture(e.pointerId);
    drag = { y: e.clientY };
  };
  const onMove = (e) => {
    if (!drag) return;
    const k = e.shiftKey ? 0.02 : 0.2;
    const v = Math.min(R.drive.max, Math.max(R.drive.min, p.drive + (drag.y - e.clientY) * k));
    drag.y = e.clientY;
    if (v !== p.drive) {
      drive.set(v);
      emit({ drive: v });
    }
  };
  const onUp = () => (drag = null);
  screen.addEventListener('pointerdown', onDown);
  screen.addEventListener('pointermove', onMove);
  screen.addEventListener('pointerup', onUp);

  // Live state from meter messages; decays between messages so the display settles.
  const lvl = { inL: 0, inR: 0, outL: 0, outR: 0, holdIn: 0, holdOut: 0 };
  const trail = []; // [{ xs: Float32Array, age }]
  let range = null; // { lo, hi, a }
  let dirty = true;
  let last = performance.now();

  function onMeter(msg) {
    if (msg?.type !== 'meter') return;
    const [iL, iR] = msg.inPeak || [0, 0];
    const [oL, oR] = msg.outPeak || [0, 0];
    lvl.inL = Math.max(lvl.inL, iL);
    lvl.inR = Math.max(lvl.inR, iR);
    lvl.outL = Math.max(lvl.outL, oL);
    lvl.outR = Math.max(lvl.outR, oR);
    if (msg.trace && msg.trace.length) {
      trail.push({ xs: msg.trace, age: 0 });
      if (trail.length > TRAIL) trail.shift();
    }
    if (msg.inRange && msg.inRange[1] - msg.inRange[0] > 1e-4) range = { lo: msg.inRange[0], hi: msg.inRange[1], a: 1 };
    dirty = true;
  }

  // Display mapping: x in [-1, 1] input amplitude; y span widens only when bias pushes
  // the curve past +-1.2, so the drawn curve is never clipped.
  let yMax = 1.2;
  const pad = 6;
  const X = (x) => pad + ((x + 1) / 2) * (DISP_W - 2 * pad);
  const Y = (y) => DISP_H / 2 - (y / yMax) * (DISP_H / 2 - pad);

  function drawDisplay() {
    let m = 0;
    for (let i = 0; i <= 64; i++) m = Math.max(m, Math.abs(transfer(p, -1 + i / 32)));
    yMax = Math.max(1.2, m * 1.06);
    g.clearRect(0, 0, DISP_W, DISP_H);
    g.fillStyle = pal.screen;
    g.fillRect(0, 0, DISP_W, DISP_H);
    g.lineWidth = 1;
    g.strokeStyle = pal.grid;
    g.beginPath();
    for (const v of [-0.5, 0.5]) {
      g.moveTo(X(v) + 0.5, 0);
      g.lineTo(X(v) + 0.5, DISP_H);
      g.moveTo(0, Math.round(Y(v)) + 0.5);
      g.lineTo(DISP_W, Math.round(Y(v)) + 0.5);
    }
    g.stroke();
    g.strokeStyle = pal.gridStrong;
    g.beginPath();
    g.moveTo(X(0) + 0.5, 0);
    g.lineTo(X(0) + 0.5, DISP_H);
    g.moveTo(0, Math.round(Y(0)) + 0.5);
    g.lineTo(DISP_W, Math.round(Y(0)) + 0.5);
    for (const v of [-1, 1]) {
      g.moveTo(X(-1), Math.round(Y(v)) + 0.5);
      g.lineTo(X(1), Math.round(Y(v)) + 0.5);
    }
    g.stroke();
    g.setLineDash([2, 3]);
    g.strokeStyle = pal.dim;
    g.globalAlpha = 0.35;
    g.beginPath();
    g.moveTo(X(-1), Y(-1));
    g.lineTo(X(1), Y(1));
    g.stroke();
    g.setLineDash([]);
    g.globalAlpha = 1;

    const steps = DISP_W - 2 * pad;
    const path = (lo, hi) => {
      g.beginPath();
      const n = Math.max(2, Math.ceil(((hi - lo) / 2) * steps * 2));
      for (let i = 0; i <= n; i++) {
        const x = lo + ((hi - lo) * i) / n;
        const px = X(x);
        const py = Y(transfer(p, x));
        i ? g.lineTo(px, py) : g.moveTo(px, py);
      }
    };
    g.lineJoin = 'round';
    g.strokeStyle = pal.curve;
    g.lineWidth = 1.5;
    path(-1, 1);
    g.stroke();

    if (range && range.a > 0.02) {
      const lo = Math.max(-1, range.lo);
      const hi = Math.min(1, range.hi);
      if (hi > lo) {
        // Where the signal currently sits on the curve: a grey band under the trace.
        g.globalAlpha = 0.25 + 0.6 * range.a;
        g.strokeStyle = pal.dim;
        g.lineWidth = 4;
        g.lineCap = 'round';
        path(lo, hi);
        g.stroke();
        g.lineCap = 'butt';
      }
    }
    for (let k = 0; k < trail.length; k++) {
      const t = trail[k];
      const a = Math.max(0, 1 - t.age / TRAIL);
      if (a <= 0) continue;
      g.fillStyle = k === trail.length - 1 ? pal.text : pal.dim;
      g.globalAlpha = 0.15 + 0.7 * a * a;
      for (let i = 0; i < t.xs.length; i++) {
        const x = Math.max(-1, Math.min(1, t.xs[i]));
        g.fillRect(X(x) - 1, Y(transfer(p, x)) - 1, 2, 2);
      }
    }
    g.globalAlpha = 1;
    g.fillStyle = pal.dim;
    g.font = '9px Inter, system-ui, sans-serif';
    g.fillText('0 dB', 3, Math.round(Y(1)) - 2);
  }

  function drawMeters() {
    mg.clearRect(0, 0, METER_W, METER_H);
    mg.fillStyle = pal.screen;
    mg.fillRect(0, 0, METER_W, METER_H);
    const top = 5;
    const bot = METER_H - 14;
    const yOf = (db) => bot - ((Math.min(DB_MAX, Math.max(DB_MIN, db)) - DB_MIN) / (DB_MAX - DB_MIN)) * (bot - top);
    mg.font = '8px Inter, system-ui, sans-serif';
    mg.textAlign = 'center';
    mg.fillStyle = pal.dim;
    mg.strokeStyle = pal.grid;
    mg.beginPath();
    for (const db of [0, -12, -24, -36]) {
      const y = Math.round(yOf(db)) + 0.5;
      mg.moveTo(4, y);
      mg.lineTo(20, y);
      mg.moveTo(METER_W - 20, y);
      mg.lineTo(METER_W - 4, y);
      mg.fillText(String(db), METER_W / 2, y + 3);
    }
    mg.stroke();
    const bars = [
      [6, lvl.inL, lvl.holdIn],
      [13, lvl.inR, lvl.holdIn],
      [METER_W - 18, lvl.outL, lvl.holdOut],
      [METER_W - 11, lvl.outR, lvl.holdOut],
    ];
    for (const [x, a] of bars) {
      const db = toDb(a);
      mg.fillStyle = pal.grid;
      mg.fillRect(x, top, 5, bot - top);
      if (db > DB_MIN) levelBar(mg, pal, x, 5, db, yOf, bot);
    }
    for (const [x0, hold] of [
      [6, lvl.holdIn],
      [METER_W - 18, lvl.holdOut],
    ]) {
      const db = toDb(hold);
      if (db <= DB_MIN) continue;
      mg.fillStyle = levelColor(pal, db);
      mg.fillRect(x0, Math.round(yOf(db)), 12, 1);
    }
    mg.fillStyle = pal.dim;
    mg.fillText('in', 12, METER_H - 4);
    mg.fillText('out', METER_W - 12, METER_H - 4);
  }

  let raf = 0;
  function frame(now) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    const fall = Math.pow(10, (-24 * dt) / 20); // 24 dB/s release
    let moving = false;
    for (const k of ['inL', 'inR', 'outL', 'outR']) {
      if (lvl[k] > 1e-5) {
        lvl[k] *= fall;
        moving = true;
      } else lvl[k] = 0;
    }
    const hi = Math.max(lvl.inL, lvl.inR);
    const ho = Math.max(lvl.outL, lvl.outR);
    lvl.holdIn = hi > lvl.holdIn ? hi : lvl.holdIn * Math.pow(10, (-8 * dt) / 20);
    lvl.holdOut = ho > lvl.holdOut ? ho : lvl.holdOut * Math.pow(10, (-8 * dt) / 20);
    for (const t of trail) t.age += dt * 50;
    while (trail.length && trail[0].age > TRAIL) trail.shift();
    if (range) {
      range.a -= dt * 3;
      if (range.a <= 0) range = null;
    }
    if (moving || trail.length || range || dirty) {
      drawDisplay();
      drawMeters();
      dirty = false;
    }
  }
  raf = requestAnimationFrame(frame);

  function update(np) {
    p = { ...defaultParams(), ...np };
    drive.set(p.drive);
    bias.set(p.bias);
    colour.set(p.colour);
    output.set(p.output);
    mix.set(p.mix);
    curve.set(p.curve);
    dc.set(!!p.dc);
    sc.set(!!p.softClip);
    dirty = true;
  }

  function destroy() {
    cancelAnimationFrame(raf);
    raf = 0;
    screen.removeEventListener('pointerdown', onDown);
    screen.removeEventListener('pointermove', onMove);
    screen.removeEventListener('pointerup', onUp);
    body.classList.remove('fx-saturator');
    body.replaceChildren();
  }

  drawDisplay();
  drawMeters();
  return { onMeter, update, destroy };
}

export default {
  id: device.type,
  name: device.name,
  width: 354,
  processorUrl: new URL('./processor.js', import.meta.url).href,
  processorName: 'fx-saturator',
  latency: device.latency,
  defaultParams: device.defaultParams,
  mountUI,
};
