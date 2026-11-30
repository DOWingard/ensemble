// Shared control kit for effect devices: knobs, choosers, toggles and hi-DPI
// canvases, styled by fx.css so every device in every rack looks alike.
//
// Device UI module contract (src/<type>/index.js default export):
//   {
//     id, name,                           // the registry's type and name (src/<type>/dsp.js `device`)
//     width,                              // width in px of the device body
//     processorUrl, processorName,        // AudioWorklet module + registered name, 'fx-<type>'
//     latency,                            // the descriptor's latency(params, sampleRate): samples, may be fractional
//     defaultParams(): object,            // the descriptor's defaults; plain JSON, saved by the host
//     mountUI(body, { params, setParams, sampleRate }) -> { onMeter(msg), update(params), destroy() }
//   }
// Its CSS lives in fx.css; a device creates no <style> element.
// Processor contract (AudioWorkletProcessor registered as processorName, built on worklet-kit.js):
//   - constructed with processorOptions: { params }; runs descriptor.createDsp(sampleRate, params)
//   - stereo in / stereo out (host forces channelCount 2, explicit, speakers)
//   - an unconnected input is processed as a block of zeros (never a reset), exactly as
//     the offline runner feeds zeros, so a filter's ring-out sounds the same live and offline
//   - port in:  { type: 'params', params }      full params object, sanitised and smoothed
//               { type: 'meters', enabled }     meter messages only while enabled
//   - port out: { type: 'meter', ... }          device-specific, at most 60 Hz
//               { type: 'log', level, message, data }  failure modes, at most one per second
//   - denormal and NaN safe

import { logger } from './log.js';

const log = logger('fx.ui');
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Map value <-> 0..1 for linear or logarithmic (min > 0) ranges. */
export function makeScale(min, max, scale = 'lin') {
  if (scale === 'log') {
    const a = Math.log(min);
    const b = Math.log(max);
    return { toNorm: (v) => (Math.log(clamp(v, min, max)) - a) / (b - a), fromNorm: (n) => Math.exp(a + clamp(n, 0, 1) * (b - a)) };
  }
  return { toNorm: (v) => (clamp(v, min, max) - min) / (max - min), fromNorm: (n) => min + clamp(n, 0, 1) * (max - min) };
}

export const fmt = {
  db: (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`,
  hz: (v) => (v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 1 : 2)} kHz` : `${v.toFixed(v < 100 ? 1 : 0)} Hz`),
  ms: (v) => (v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${v.toFixed(v < 10 ? 2 : v < 100 ? 1 : 0)} ms`),
  pct: (v) => `${Math.round(v)} %`,
  ratio: (v) => `${v.toFixed(1)}:1`,
  num: (v) => v.toFixed(2),
};

/**
 * Rotary knob. Drag vertically (Shift = fine), wheel to nudge, double-click to reset.
 * Returns { el, set(value), get() }. onInput fires on every change.
 */
export function knob({ label, min, max, value, def = value, scale = 'lin', step = 0, format = fmt.num, size = 38, onInput }) {
  const s = makeScale(min, max, scale);
  const el = document.createElement('div');
  el.className = 'fx-knob';
  el.innerHTML = `<div class="fx-label"></div><svg width="${size}" height="${size}" viewBox="0 0 40 40">
    <path class="track" d="${arc(0, 1)}"/><path class="fill" d=""/><line class="ptr" x1="20" y1="20" x2="20" y2="7"/></svg>
    <div class="fx-value" tabindex="0"></div>`;
  el.querySelector('.fx-label').textContent = label;
  const fill = el.querySelector('.fill');
  const ptr = el.querySelector('.ptr');
  const val = el.querySelector('.fx-value');
  let v = value;
  const quant = (x) => (step ? Math.round(x / step) * step : x);
  const render = () => {
    const n = s.toNorm(v);
    const bipolar = min < 0 && max > 0;
    const n0 = bipolar ? s.toNorm(0) : 0;
    fill.setAttribute('d', arc(Math.min(n0, n), Math.max(n0, n)));
    ptr.setAttribute('transform', `rotate(${-135 + n * 270} 20 20)`);
    val.textContent = format(v);
  };
  const set = (x, emit = false) => {
    const nx = clamp(quant(x), min, max);
    if (nx === v && !emit) return render();
    v = nx;
    render();
    if (emit) onInput?.(v);
  };
  let drag = null;
  el.querySelector('svg').addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag = { y: e.clientY, n: s.toNorm(v) };
  });
  el.querySelector('svg').addEventListener('pointermove', (e) => {
    if (!drag) return;
    const k = e.shiftKey ? 0.1 : 1;
    drag.n = clamp(drag.n + ((drag.y - e.clientY) / 200) * k, 0, 1);
    drag.y = e.clientY;
    set(s.fromNorm(drag.n), true);
  });
  el.querySelector('svg').addEventListener('pointerup', () => (drag = null));
  el.addEventListener('dblclick', () => set(def, true));
  el.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      set(s.fromNorm(s.toNorm(v) - Math.sign(e.deltaY) * (e.shiftKey ? 0.002 : 0.02)), true);
    },
    { passive: false },
  );
  render();
  return { el, set: (x) => set(x, false), get: () => v };
}

function arc(n0, n1) {
  const a0 = ((-225 + n0 * 270) * Math.PI) / 180;
  const a1 = ((-225 + n1 * 270) * Math.PI) / 180;
  const r = 15;
  const p = (a) => `${20 + r * Math.cos(a)} ${20 + r * Math.sin(a)}`;
  if (n1 - n0 < 1e-4) return `M ${p(a0)}`;
  return `M ${p(a0)} A ${r} ${r} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${p(a1)}`;
}

/** Segmented single-choice control. options: [{ value, label }]. */
export function chooser({ label, options, value, onInput, vertical = false }) {
  const el = document.createElement('div');
  el.className = `fx-chooser${vertical ? ' vertical' : ''}`;
  if (label) {
    const l = document.createElement('div');
    l.className = 'fx-label';
    l.textContent = label;
    el.append(l);
  }
  const row = document.createElement('div');
  row.className = 'fx-seg';
  el.append(row);
  const btns = options.map((o) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = o.label;
    b.addEventListener('click', () => {
      set(o.value);
      onInput?.(o.value);
    });
    row.append(b);
    return b;
  });
  const set = (x) => options.forEach((o, i) => btns[i].classList.toggle('on', o.value === x));
  set(value);
  return { el, set };
}

/** Dropdown chooser for long option lists. */
export function dropdown({ label, options, value, onInput }) {
  const el = document.createElement('label');
  el.className = 'fx-dropdown';
  el.innerHTML = '<div class="fx-label"></div><select></select>';
  el.querySelector('.fx-label').textContent = label || '';
  const sel = el.querySelector('select');
  for (const o of options) sel.add(new Option(o.label, o.value));
  sel.value = String(value);
  sel.addEventListener('change', () => {
    const o = options.find((x) => String(x.value) === sel.value);
    onInput?.(o.value);
  });
  return { el, set: (x) => (sel.value = String(x)) };
}

/** Latching toggle button. */
export function toggle({ label, value, onInput }) {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'fx-toggle';
  el.textContent = label;
  let v = value;
  const set = (x) => {
    v = x;
    el.classList.toggle('on', v);
  };
  el.addEventListener('click', () => {
    set(!v);
    onInput?.(v);
  });
  set(v);
  return { el, set, get: () => v };
}

/** Size a canvas for the device pixel ratio; returns a 2D context in CSS pixels. */
export function hiDpiCanvas(canvas, w, h) {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  canvas.style.width = `${w}px`;
  canvas.style.height = `${h}px`;
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  return g;
}

/** Device display colours, read once from the fx.css roles (which point at the theme's tokens). */
export function palette() {
  const cs = getComputedStyle(document.documentElement);
  const get = (n) => {
    const v = cs.getPropertyValue(n).trim();
    // Empty when the theme sheet did not load: that colour is then not drawn at all.
    if (!v) log.warn('device display colour missing', { property: n });
    return v;
  };
  return {
    screen: get('--fx-screen'),
    grid: get('--fx-grid'),
    gridStrong: get('--fx-grid-strong'),
    text: get('--fx-text'),
    dim: get('--fx-text-dim'),
    faint: get('--fx-text-faint'),
    ink: get('--fx-ink'),
    accent: get('--fx-accent'),
    accentSoft: get('--fx-accent-soft'),
    curve: get('--fx-curve'),
    threshold: get('--fx-threshold'),
    meter: get('--fx-meter'),
    meterHot: get('--fx-meter-hot'),
    over: get('--fx-over'),
  };
}

/** Upper edges (dB) of the level zones: white below the first, cream below the second, red above. */
export const LEVEL_ZONES = [-12, -3];

/** The colour of a level in dB: the zone it falls in. */
export function levelColor(pal, db) {
  return db > LEVEL_ZONES[1] ? pal.over : db > LEVEL_ZONES[0] ? pal.meterHot : pal.meter;
}

/**
 * Fills a vertical level bar from `bottom` up to `db`, each zone in its own colour with hard
 * edges. `yOf(db)` maps a level to a y coordinate on the device's own scale.
 */
export function levelBar(g, pal, x, w, db, yOf, bottom) {
  const [hot, over] = LEVEL_ZONES;
  const bands = [
    [-Infinity, hot, pal.meter],
    [hot, over, pal.meterHot],
    [over, Infinity, pal.over],
  ];
  for (const [lo, hi, colour] of bands) {
    if (!(db > lo)) break;
    const yTop = yOf(Math.min(db, hi));
    const yBot = lo === -Infinity ? bottom : yOf(lo);
    if (yBot - yTop <= 0) continue;
    g.fillStyle = colour;
    g.fillRect(x, yTop, w, yBot - yTop);
  }
}
