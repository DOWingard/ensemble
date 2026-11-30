// EQ 8: eight-band parametric EQ device. The display draws the post-EQ spectrum,
// the summed response (computed with the same design code the processor runs,
// so the curve is exactly what is heard) and one draggable node per band.
import { knob, chooser, toggle, hiDpiCanvas, palette, levelBar, levelColor, fmt } from '../ui-kit.js';
import {
  TYPES,
  TYPE_NAMES,
  NBANDS,
  FREQ_MIN,
  FREQ_MAX,
  GAIN_MAX,
  Q_MIN,
  Q_MAX,
  OUT_MIN,
  OUT_MAX,
  SCALE_MIN,
  SCALE_MAX,
  hasGain,
  sanitizeParams,
  bandResponseDb,
  device,
} from './dsp.js';

const WIDTH = 720;
const DISPLAY_W = 512;
const DISPLAY_H = 188;
const METER_W = 8; // output peak meter strip at the right edge of the display
const PLOT_W = DISPLAY_W - METER_W - 2;
const DB_RANGE = 18; // response axis: +-18 dB
const SPEC_TOP = 12; // spectrum axis (dBFS per 1/24 octave)
const SPEC_BOTTOM = -96;
const NODE_R = 7;
const LN_F = Math.log(FREQ_MAX / FREQ_MIN);

// Tiny curve glyphs for the filter-type chooser (16x12 viewBox).
const ICONS = {
  lc48: 'M2 11 C5 11 5.5 3 8 3 L15 3',
  lc12: 'M1 11 C5 10 5.5 3 10 3 L15 3',
  lowshelf: 'M1 3.5 L4.5 3.5 C8 3.5 8 8.5 11.5 8.5 L15 8.5',
  bell: 'M1 9 L4 9 C6 9 6.5 2.5 8 2.5 C9.5 2.5 10 9 12 9 L15 9',
  notch: 'M1 3.5 L6 3.5 C7.2 3.5 7.4 11 8 11 C8.6 11 8.8 3.5 10 3.5 L15 3.5',
  highshelf: 'M1 8.5 L4.5 8.5 C8 8.5 8 3.5 11.5 3.5 L15 3.5',
  hc12: 'M1 3 L6 3 C10.5 3 11 10 15 11',
  hc48: 'M1 3 L8 3 C10.5 3 11 11 14 11',
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export default {
  id: device.type,
  name: device.name,
  width: WIDTH,
  processorUrl: new URL('./processor.js', import.meta.url).href,
  processorName: 'fx-eq8',
  latency: device.latency,
  defaultParams: device.defaultParams,
  mountUI,
};

function mountUI(body, { params: initial, setParams, sampleRate = 48000 }) {
  let params = sanitizeParams(initial);
  let sel = Math.max(0, params.bands.findIndex((b) => b.on));
  let hover = -1;
  let drag = null;
  let spectrum = null;
  let specFMin = FREQ_MIN;
  let specBpo = 24;
  let peakDb = [-Infinity, -Infinity];
  let peakHold = [-Infinity, -Infinity];
  let dirty = true;
  let raf = 0;
  const pal = palette();

  const root = document.createElement('div');
  root.className = 'fx-eq8';
  body.append(root);

  // ---- display -------------------------------------------------------------
  const canvas = document.createElement('canvas');
  canvas.className = 'fx-screen';
  root.append(canvas);
  const g = hiDpiCanvas(canvas, DISPLAY_W, DISPLAY_H);

  const xOf = (f) => (PLOT_W * Math.log(f / FREQ_MIN)) / LN_F;
  const fOf = (x) => FREQ_MIN * Math.exp((x / PLOT_W) * LN_F);
  const yOf = (db) => DISPLAY_H / 2 - (db / DB_RANGE) * (DISPLAY_H / 2 - 8);
  const dbOf = (y) => ((DISPLAY_H / 2 - y) / (DISPLAY_H / 2 - 8)) * DB_RANGE;
  const ySpec = (db) => DISPLAY_H * (1 - (db - SPEC_BOTTOM) / (SPEC_TOP - SPEC_BOTTOM));

  const colFreq = new Float64Array(PLOT_W);
  for (let i = 0; i < PLOT_W; i++) colFreq[i] = fOf(i + 0.5);
  const cache = Array.from({ length: NBANDS }, () => ({ key: '', db: new Float64Array(PLOT_W) }));
  const sum = new Float64Array(PLOT_W);
  const effGain = (b) => (b.gain * params.scale) / 100;
  function bandCurve(i) {
    const b = params.bands[i];
    const key = `${b.type}|${b.freq}|${effGain(b)}|${b.q}`;
    const c = cache[i];
    if (c.key !== key) {
      bandResponseDb(b, sampleRate, colFreq, c.db, effGain(b));
      c.key = key;
    }
    return c.db;
  }

  function nodePos(i) {
    const b = params.bands[i];
    return { x: xOf(b.freq), y: hasGain(b.type) ? clamp(yOf(effGain(b)), NODE_R, DISPLAY_H - NODE_R) : yOf(0) };
  }

  function hit(x, y) {
    let best = -1;
    let bd = (NODE_R + 3) ** 2;
    // The selected band wins ties so stacked nodes stay grabbable.
    const order = [sel, ...[...Array(NBANDS).keys()].filter((i) => i !== sel)];
    for (const i of order) {
      const p = nodePos(i);
      const d = (p.x - x) ** 2 + (p.y - y) ** 2;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    return best;
  }

  function drawGrid() {
    g.fillStyle = pal.screen;
    g.fillRect(0, 0, DISPLAY_W, DISPLAY_H);
    g.lineWidth = 1;
    for (let dec = 10; dec <= 10000; dec *= 10) {
      for (let m = 1; m <= 9; m++) {
        const f = dec * m;
        if (f > FREQ_MAX) break;
        const x = Math.round(xOf(f)) + 0.5;
        g.strokeStyle = m === 1 ? pal.gridStrong : pal.grid;
        g.beginPath();
        g.moveTo(x, 0);
        g.lineTo(x, DISPLAY_H);
        g.stroke();
      }
    }
    for (let db = -DB_RANGE + 6; db < DB_RANGE; db += 6) {
      const y = Math.round(yOf(db)) + 0.5;
      g.strokeStyle = db === 0 ? pal.gridStrong : pal.grid;
      g.beginPath();
      g.moveTo(0, y);
      g.lineTo(PLOT_W, y);
      g.stroke();
    }
    g.font = '9px Inter, system-ui, sans-serif';
    g.fillStyle = pal.dim;
    g.textBaseline = 'bottom';
    g.textAlign = 'center';
    for (const [f, l] of [[20, '20'], [50, '50'], [100, '100'], [200, '200'], [500, '500'], [1000, '1k'], [2000, '2k'], [5000, '5k'], [10000, '10k']]) g.fillText(l, xOf(f), DISPLAY_H - 1);
    g.textAlign = 'right';
    g.textBaseline = 'middle';
    for (let db = -12; db <= 12; db += 6) g.fillText(db > 0 ? `+${db}` : String(db), PLOT_W - 3, yOf(db) - 6);
  }

  function drawSpectrum() {
    if (!spectrum || !params.analyzer) return;
    g.beginPath();
    g.moveTo(0, DISPLAY_H);
    let started = false;
    for (let i = 0; i < spectrum.length; i++) {
      const f = specFMin * Math.pow(2, (i + 0.5) / specBpo);
      const x = xOf(f);
      if (x < 0) continue;
      if (x > PLOT_W) break;
      const y = clamp(ySpec(spectrum[i]), 0, DISPLAY_H);
      if (!started) {
        g.lineTo(0, y);
        started = true;
      }
      g.lineTo(x, y);
    }
    g.lineTo(PLOT_W, DISPLAY_H);
    g.closePath();
    // The spectrum is the fainter grey, under the curves.
    g.fillStyle = pal.faint;
    g.strokeStyle = pal.faint;
    g.lineWidth = 1;
    g.globalAlpha = 0.16;
    g.fill();
    g.globalAlpha = 0.38;
    g.stroke();
    g.globalAlpha = 1;
  }

  function drawCurves() {
    sum.fill(0);
    for (let i = 0; i < NBANDS; i++) {
      if (!params.bands[i].on) continue;
      const c = bandCurve(i);
      for (let k = 0; k < PLOT_W; k++) sum[k] += c[k];
    }
    // Selected band: shaded between 0 dB and its own curve.
    const sb = params.bands[sel];
    const sc = bandCurve(sel);
    const y0 = yOf(0);
    g.beginPath();
    g.moveTo(0, y0);
    for (let k = 0; k < PLOT_W; k++) g.lineTo(k + 0.5, clamp(yOf(sc[k]), -2, DISPLAY_H + 2));
    g.lineTo(PLOT_W, y0);
    g.closePath();
    // The selected band: a lavender wash and edge; dashed grey while the band is off.
    g.fillStyle = sb.on ? pal.accent : pal.faint;
    g.globalAlpha = sb.on ? 0.14 : 0.1;
    g.fill();
    g.globalAlpha = 1;
    g.save();
    if (!sb.on) g.setLineDash([3, 3]);
    g.strokeStyle = sb.on ? pal.accent : pal.faint;
    g.globalAlpha = sb.on ? 0.6 : 0.45;
    g.lineWidth = 1;
    g.beginPath();
    for (let k = 0; k < PLOT_W; k++) g.lineTo(k + 0.5, clamp(yOf(sc[k]), -2, DISPLAY_H + 2));
    g.stroke();
    g.restore();
    // Summed response.
    g.strokeStyle = pal.curve;
    g.lineWidth = 1.6;
    g.beginPath();
    for (let k = 0; k < PLOT_W; k++) g.lineTo(k + 0.5, clamp(yOf(sum[k]), -2, DISPLAY_H + 2));
    g.stroke();
  }

  function drawNodes() {
    g.font = '600 9px Inter, system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const order = [...Array(NBANDS).keys()].filter((i) => i !== sel).concat(sel);
    for (const i of order) {
      const b = params.bands[i];
      const { x, y } = nodePos(i);
      const isSel = i === sel;
      g.beginPath();
      g.arc(x, y, NODE_R, 0, Math.PI * 2);
      // A band that is on is a filled disc (lavender when selected, grey otherwise, white under
      // the pointer); a band that is off is an outlined ring.
      if (b.on) {
        g.fillStyle = isSel ? pal.accent : i === hover ? pal.text : pal.dim;
        g.fill();
      } else {
        g.fillStyle = pal.screen;
        g.globalAlpha = 0.85;
        g.fill();
        g.globalAlpha = 1;
        g.strokeStyle = isSel ? pal.accent : i === hover ? pal.text : pal.gridStrong;
        g.lineWidth = 1.2;
        g.stroke();
      }
      if (isSel && b.on) {
        g.strokeStyle = pal.text;
        g.lineWidth = 1;
        g.stroke();
      }
      g.fillStyle = b.on ? pal.ink : isSel ? pal.accent : pal.dim;
      g.fillText(String(i + 1), x, y + 0.5);
    }
  }

  function drawInfo() {
    const i = drag ? drag.band : hover >= 0 ? hover : sel;
    const b = params.bands[i];
    const parts = [`${i + 1}`, TYPE_NAMES[b.type], fmt.hz(b.freq)];
    if (hasGain(b.type)) parts.push(fmt.db(effGain(b)));
    parts.push(`Q ${b.q.toFixed(2)}`);
    if (!b.on) parts.push('(off)');
    g.font = '10px Inter, system-ui, sans-serif';
    g.textAlign = 'left';
    g.textBaseline = 'top';
    g.fillStyle = b.on ? pal.text : pal.dim;
    g.fillText(parts.join('  '), 5, 4);
  }

  function drawMeter() {
    const x0 = DISPLAY_W - METER_W;
    g.fillStyle = pal.screen;
    g.fillRect(x0 - 1, 0, METER_W + 1, DISPLAY_H);
    g.fillStyle = pal.grid;
    g.fillRect(x0 - 2, 0, 1, DISPLAY_H);
    const yM = (db) => DISPLAY_H * (1 - (clamp(db, -60, 6) + 60) / 66);
    for (let c = 0; c < 2; c++) {
      const xc = x0 + c * (METER_W / 2);
      const w = METER_W / 2 - 1;
      const db = peakDb[c];
      if (db > -60) levelBar(g, pal, xc, w, db, yM, DISPLAY_H);
      if (peakHold[c] > -60) {
        g.fillStyle = levelColor(pal, peakHold[c]);
        g.fillRect(xc, yM(peakHold[c]), w, 1);
      }
    }
  }

  function draw() {
    drawGrid();
    drawSpectrum();
    drawCurves();
    drawNodes();
    drawInfo();
    drawMeter();
  }

  const frame = () => {
    raf = requestAnimationFrame(frame);
    if (!dirty) return;
    dirty = false;
    draw();
  };
  raf = requestAnimationFrame(frame);

  // ---- side panel ----------------------------------------------------------
  const side = document.createElement('div');
  side.className = 'eq-side';
  root.append(side);

  const strip = document.createElement('div');
  strip.className = 'eq-bands';
  side.append(strip);
  const pwrBtns = [];
  const numBtns = [];
  for (let i = 0; i < NBANDS; i++) {
    const p = document.createElement('button');
    p.type = 'button';
    p.className = 'eq-pwr';
    p.title = `Band ${i + 1} on/off`;
    p.addEventListener('click', () => {
      select(i);
      setBand(i, { on: !params.bands[i].on });
    });
    pwrBtns.push(p);
  }
  for (let i = 0; i < NBANDS; i++) {
    const n = document.createElement('button');
    n.type = 'button';
    n.className = 'eq-num';
    n.textContent = String(i + 1);
    n.title = `Edit band ${i + 1} (double-click: on/off)`;
    n.addEventListener('click', () => select(i));
    n.addEventListener('dblclick', () => setBand(i, { on: !params.bands[i].on }));
    numBtns.push(n);
  }
  strip.append(...pwrBtns, ...numBtns);

  const typeCh = chooser({
    options: TYPES.map((t) => ({ value: t, label: t })),
    value: params.bands[sel].type,
    onInput: (t) => setBand(sel, { type: t }),
  });
  typeCh.el.classList.add('eq-types');
  typeCh.el.querySelectorAll('button').forEach((btn, i) => {
    btn.title = TYPE_NAMES[TYPES[i]];
    btn.innerHTML = `<svg viewBox="0 0 16 12"><path d="${ICONS[TYPES[i]]}"/></svg>`;
  });
  side.append(typeCh.el);

  const knobRow = document.createElement('div');
  knobRow.className = 'eq-knobs';
  side.append(knobRow);
  const kFreq = knob({ label: 'Freq', min: FREQ_MIN, max: FREQ_MAX, value: params.bands[sel].freq, def: 1000, scale: 'log', format: fmt.hz, size: 34, onInput: (v) => setBand(sel, { freq: v }) });
  const kGain = knob({ label: 'Gain', min: -GAIN_MAX, max: GAIN_MAX, value: params.bands[sel].gain, def: 0, format: fmt.db, size: 34, onInput: (v) => setBand(sel, { gain: v }) });
  const kQ = knob({ label: 'Q', min: Q_MIN, max: Q_MAX, value: params.bands[sel].q, def: Math.SQRT1_2, scale: 'log', format: fmt.num, size: 34, onInput: (v) => setBand(sel, { q: v }) });
  knobRow.append(kFreq.el, kGain.el, kQ.el);

  const globalRow = document.createElement('div');
  globalRow.className = 'eq-knobs';
  side.append(globalRow);
  const kScale = knob({ label: 'Scale', min: SCALE_MIN, max: SCALE_MAX, value: params.scale, def: 100, format: fmt.pct, size: 34, onInput: (v) => setGlobal({ scale: v }) });
  const kOut = knob({ label: 'Output', min: OUT_MIN, max: OUT_MAX, value: params.output, def: 0, format: fmt.db, size: 34, onInput: (v) => setGlobal({ output: v }) });
  const last = document.createElement('div');
  last.className = 'eq-last';
  const tSpec = toggle({ label: 'Spectrum', value: params.analyzer, onInput: (v) => setGlobal({ analyzer: v }) });
  tSpec.el.title = 'Show the post-EQ spectrum';
  last.append(tSpec.el);
  globalRow.append(kScale.el, kOut.el, last);

  // ---- state flow ----------------------------------------------------------
  function refresh() {
    const b = params.bands[sel];
    for (let i = 0; i < NBANDS; i++) {
      pwrBtns[i].classList.toggle('on', params.bands[i].on);
      numBtns[i].classList.toggle('on', params.bands[i].on);
      numBtns[i].classList.toggle('sel', i === sel);
    }
    typeCh.set(b.type);
    kFreq.set(b.freq);
    kGain.set(b.gain);
    kQ.set(b.q);
    kGain.el.classList.toggle('disabled', !hasGain(b.type));
    kScale.set(params.scale);
    kOut.set(params.output);
    tSpec.set(params.analyzer);
    dirty = true;
  }

  function select(i) {
    if (i === sel) return;
    sel = i;
    refresh();
  }

  function setBand(i, patch) {
    const bands = params.bands.map((b, j) => (j === i ? { ...b, ...patch } : b));
    params = sanitizeParams({ ...params, bands });
    setParams({ bands: params.bands.map((b) => ({ ...b })) });
    refresh();
  }

  function setGlobal(patch) {
    params = sanitizeParams({ ...params, ...patch });
    setParams(patch);
    refresh();
  }

  // ---- display interaction -------------------------------------------------
  const local = (e) => {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const logQStep = Math.log(Q_MAX / Q_MIN) / 160; // per pixel of vertical drag

  // Drag deltas are measured from an anchor; re-anchoring when Alt/Shift change
  // mid-drag keeps the node from jumping.
  function anchor(i, x, y, e) {
    const b = params.bands[i];
    drag = { band: i, x, y, lf: Math.log(b.freq), gain: b.gain, lq: Math.log(b.q), alt: e.altKey, shift: e.shiftKey };
  }

  function onDown(e) {
    if (e.button !== 0) return;
    const { x, y } = local(e);
    const i = hit(x, y);
    if (i < 0) return;
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    select(i);
    anchor(i, x, y, e);
    dirty = true;
  }

  function onMove(e) {
    const { x, y } = local(e);
    if (!drag) {
      const h = hit(x, y);
      if (h !== hover) {
        hover = h;
        canvas.style.cursor = h >= 0 ? 'grab' : 'default';
        dirty = true;
      }
      return;
    }
    canvas.style.cursor = 'grabbing';
    if (e.altKey !== drag.alt || e.shiftKey !== drag.shift) anchor(drag.band, x, y, e);
    const fine = e.shiftKey ? 0.2 : 1;
    const dx = (x - drag.x) * fine;
    const dy = (y - drag.y) * fine;
    const b = params.bands[drag.band];
    const patch = { freq: clamp(Math.exp(drag.lf + (dx / PLOT_W) * LN_F), FREQ_MIN, FREQ_MAX) };
    if (e.altKey || !hasGain(b.type)) {
      patch.q = clamp(Math.exp(drag.lq - dy * logQStep), Q_MIN, Q_MAX);
    } else if (Math.abs(params.scale) >= 1) {
      const dDb = (dbOf(drag.y + dy) - dbOf(drag.y)) / (params.scale / 100);
      patch.gain = clamp(drag.gain + dDb, -GAIN_MAX, GAIN_MAX);
    }
    setBand(drag.band, patch);
  }

  function onUp() {
    if (!drag) return;
    drag = null;
    canvas.style.cursor = hover >= 0 ? 'grab' : 'default';
    dirty = true;
  }

  function onWheel(e) {
    const { x, y } = local(e);
    const h = hit(x, y);
    const i = h >= 0 ? h : sel;
    e.preventDefault();
    if (h >= 0) select(h);
    const k = (e.shiftKey ? 0.02 : 0.08) * -Math.sign(e.deltaY);
    setBand(i, { q: clamp(params.bands[i].q * Math.exp(k), Q_MIN, Q_MAX) });
  }

  function onDbl(e) {
    const { x, y } = local(e);
    const i = hit(x, y);
    if (i < 0) return;
    setBand(i, { on: !params.bands[i].on });
  }

  function onLeave() {
    if (hover !== -1 && !drag) {
      hover = -1;
      dirty = true;
    }
  }

  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerup', onUp);
  canvas.addEventListener('pointercancel', onUp);
  canvas.addEventListener('pointerleave', onLeave);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('dblclick', onDbl);

  refresh();

  return {
    onMeter(msg) {
      if (!msg || msg.type !== 'meter') return;
      if (msg.spectrum) {
        spectrum = msg.spectrum;
        specFMin = msg.fMin || FREQ_MIN;
        specBpo = msg.bandsPerOct || 24;
      }
      if (msg.peak) {
        for (let c = 0; c < 2; c++) {
          const db = msg.peak[c] > 0 ? 20 * Math.log10(msg.peak[c]) : -Infinity;
          // Fast attack, ~20 dB/s release on the bar; slowly falling hold line.
          peakDb[c] = Math.max(db, peakDb[c] - 0.45);
          peakHold[c] = db >= peakHold[c] ? db : peakHold[c] - 0.12;
        }
      }
      dirty = true;
    },
    update(p) {
      params = sanitizeParams(p);
      refresh();
    },
    destroy() {
      cancelAnimationFrame(raf);
      raf = 0;
      canvas.removeEventListener('pointerdown', onDown);
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerup', onUp);
      canvas.removeEventListener('pointercancel', onUp);
      canvas.removeEventListener('pointerleave', onLeave);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('dblclick', onDbl);
      root.remove();
    },
  };
}
