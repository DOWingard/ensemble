// Glue Comp: SSL-style stepped bus compressor tuned for vocals. UI shows a gain-reduction
// needle on a flat meter face (spring-mass-damper ballistics) and a scrolling activity
// view: input and output levels with the gain reduction overlaid on the audio.
import { knob, chooser, dropdown, toggle, hiDpiCanvas, palette, fmt } from '../ui-kit.js';
import { defaultParams, RATIOS, ATTACKS_MS, RELEASES_S, SC_HPF_HZ, LIMITS, RANGE_OFF, device } from './dsp.js';

const W = 468;
const METER_W = 204;
const METER_H = 120;
const DISP_W = 120;
const DISP_H = 188;
const DB_LO = -48;
const DB_HI = 6;
const HIST_N = DISP_W;
const GR_FULL = 20; // needle full-scale gain reduction, dB
const STALE_MS = 250; // no meter message for this long: treat as no gain reduction

// VU-like movement: damping 0.81 gives ~1.5 % overshoot, omega 16 rad/s reaches
// 99 % of a step in ~240 ms.
const NEEDLE_W = 16;
const NEEDLE_Z = 0.81;

/** Needle position 0..1 for a gain reduction in dB (square-root law spreads small GR). */
const grToNeedle = (gr) => Math.sqrt(Math.min(Math.max(gr, 0), GR_FULL) / GR_FULL);

export default {
  id: device.type,
  name: device.name,
  width: W,
  processorUrl: new URL('./processor.js', import.meta.url).href,
  processorName: 'fx-glue',
  latency: device.latency,
  defaultParams: device.defaultParams,
  mountUI,
};

function mountUI(body, { params, setParams }) {
  let p = { ...defaultParams(), ...params };
  const pal = palette();
  const root = document.createElement('div');
  root.className = 'fx-glue';

  const set = (k) => (v) => {
    p = { ...p, [k]: v };
    setParams({ [k]: v });
    curveDirty = true;
  };

  // Left column: needle meter + stepped choosers.
  const left = document.createElement('div');
  left.className = 'g-left';
  const meterCv = document.createElement('canvas');
  meterCv.className = 'fx-screen';
  const mg = hiDpiCanvas(meterCv, METER_W, METER_H);
  const rowOf = (c) => (c.el.classList.add('g-sel'), c);
  const ratio = rowOf(chooser({ label: 'Ratio', value: p.ratio, onInput: set('ratio'), options: RATIOS.map((r) => ({ value: r, label: `${r}:1` })) }));
  const attack = rowOf(chooser({ label: 'Attack', value: p.attack, onInput: set('attack'), options: ATTACKS_MS.map((a) => ({ value: a, label: String(a) })) }));
  const release = rowOf(
    chooser({
      label: 'Release',
      value: p.release,
      onInput: set('release'),
      options: [...RELEASES_S.map((r) => ({ value: r, label: String(r) })), { value: 'auto', label: 'A' }],
    }),
  );
  attack.el.title = 'Attack time, ms';
  release.el.title = 'Release time, s (A = program-dependent auto release)';
  left.append(meterCv, ratio.el, attack.el, release.el);

  // Middle: knobs.
  const knobs = document.createElement('div');
  knobs.className = 'g-knobs';
  const K = (o) => knob({ size: 30, ...o });
  const threshold = K({ label: 'Threshold', min: LIMITS.threshold[0], max: LIMITS.threshold[1], value: p.threshold, def: defaultParams().threshold, step: 0.1, format: fmt.db, onInput: set('threshold') });
  const makeup = K({ label: 'Makeup', min: LIMITS.makeup[0], max: LIMITS.makeup[1], value: p.makeup, def: defaultParams().makeup, step: 0.1, format: fmt.db, onInput: set('makeup') });
  const knee = K({ label: 'Knee', min: LIMITS.knee[0], max: LIMITS.knee[1], value: p.knee, def: defaultParams().knee, step: 0.5, format: (v) => `${v.toFixed(1)} dB`, onInput: set('knee') });
  const range = K({ label: 'Range', min: LIMITS.range[0], max: LIMITS.range[1], value: p.range, def: RANGE_OFF, step: 0.5, format: (v) => (v >= RANGE_OFF ? '∞' : `${v.toFixed(1)} dB`), onInput: set('range') });
  const mix = K({ label: 'Dry/Wet', min: 0, max: 100, value: p.mix, def: 100, step: 1, format: fmt.pct, onInput: set('mix') });
  const cell = document.createElement('div');
  cell.className = 'g-cell';
  const hpf = dropdown({ label: 'SC HPF', value: p.scHpf, onInput: set('scHpf'), options: SC_HPF_HZ.map((f) => ({ value: f, label: f ? `${f} Hz` : 'Off' })) });
  hpf.el.title = 'Sidechain high-pass: keeps low end and plosives from driving compression';
  const clip = toggle({ label: 'Soft Clip', value: p.softClip, onInput: set('softClip') });
  clip.el.title = 'Output soft clipper (ceiling -0.5 dBFS)';
  cell.append(hpf.el, clip.el);
  threshold.el.title = 'Threshold';
  range.el.title = 'Maximum gain reduction';
  knobs.append(threshold.el, makeup.el, knee.el, range.el, mix.el, cell);

  // Right: activity view (levels with gain reduction overlaid).
  const dispCv = document.createElement('canvas');
  dispCv.className = 'fx-screen';
  const dg = hiDpiCanvas(dispCv, DISP_W, DISP_H);

  root.append(left, knobs, dispCv);
  body.append(root);

  // Live state (preallocated rings; no per-frame allocation).
  const hIn = new Float32Array(HIST_N).fill(-Infinity);
  const hOut = new Float32Array(HIST_N).fill(-Infinity);
  const hGr = new Float32Array(HIST_N);
  let hPos = 0;
  let grNow = 0;
  let lastMsg = -Infinity;
  let dataDirty = true;
  let curveDirty = true;
  let nx = 0; // needle position 0..1
  let nv = 0; // needle velocity
  let lastT = performance.now();
  let raf = 0;
  const face = buildFace(pal);

  function onMeter(m) {
    if (!m || typeof m.gr !== 'number') return;
    lastMsg = performance.now();
    grNow = Number.isFinite(m.gr) ? m.gr : 0;
    hIn[hPos] = m.inPeak;
    hOut[hPos] = m.outPeak;
    hGr[hPos] = grNow;
    hPos = (hPos + 1) % HIST_N;
    dataDirty = true;
  }

  function frame(now) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - lastT) / 1000);
    lastT = now;
    const stale = now - lastMsg > STALE_MS;
    const target = stale ? 0 : grToNeedle(grNow);
    // Semi-implicit Euler in 1 ms substeps keeps the spring stable at any frame rate.
    const steps = Math.max(1, Math.ceil(dt / 0.001));
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      nv += (NEEDLE_W * NEEDLE_W * (target - nx) - 2 * NEEDLE_Z * NEEDLE_W * nv) * h;
      nx += nv * h;
      if (nx < 0) (nx = 0), (nv = Math.max(0, nv) * -0.2); // soft bounce off the end stops
      if (nx > 1.02) (nx = 1.02), (nv = Math.min(0, nv));
    }
    const moving = Math.abs(nv) > 1e-4 || Math.abs(target - nx) > 1e-4;
    if (moving || dataDirty) drawMeter();
    if (dataDirty || curveDirty) drawDisplay();
    dataDirty = false;
    curveDirty = false;
  }

  function drawMeter() {
    const g = mg;
    g.clearRect(0, 0, METER_W, METER_H);
    g.drawImage(face, 0, 0, METER_W, METER_H);
    const { cx, cy, r, a0, a1 } = FACE;
    const a = a0 + (a1 - a0) * nx;
    const tipX = cx + Math.sin(a) * (r + 6);
    const tipY = cy - Math.cos(a) * (r + 6);
    g.save();
    g.beginPath();
    g.rect(0, 0, METER_W, METER_H - 18);
    g.clip();
    g.strokeStyle = pal.text;
    g.lineWidth = 1.4;
    g.beginPath();
    g.moveTo(cx, cy);
    g.lineTo(tipX, tipY);
    g.stroke();
    g.restore();
    g.fillStyle = pal.screen;
    g.fillRect(0, METER_H - 18, METER_W, 18);
    g.fillStyle = pal.grid;
    g.fillRect(0, METER_H - 18, METER_W, 1);
    g.fillStyle = pal.dim;
    g.font = '10px Inter, system-ui, sans-serif';
    g.textAlign = 'left';
    g.fillText('Gain reduction', 8, METER_H - 6);
    g.textAlign = 'right';
    // The reading turns white while the compressor is working, grey when idle.
    g.fillStyle = grNow > 0.05 && performance.now() - lastMsg < STALE_MS ? pal.text : pal.dim;
    g.fillText(`${(-grNow).toFixed(1)} dB`, METER_W - 8, METER_H - 6);
  }

  function drawDisplay() {
    const g = dg;
    const W = DISP_W;
    const H = DISP_H;
    // One dB scale for everything: a level of x dB sits at y(x), and gain
    // reduction hangs from the top with the same px per dB, so its band is
    // exactly as tall as the gap the compressor opens between input and output.
    const pxPerDb = H / (DB_HI - DB_LO);
    const y = (db) => (Number.isFinite(db) ? Math.min(H, Math.max(0, (DB_HI - db) * pxPerDb)) : H);
    const at = (ring, i) => ring[(hPos + i) % HIST_N];
    g.clearRect(0, 0, W, H);

    g.lineWidth = 1;
    g.strokeStyle = pal.grid;
    g.beginPath();
    for (let d = 0; d >= DB_LO + 6; d -= 12) {
      g.moveTo(0, Math.round(y(d)) + 0.5);
      g.lineTo(W, Math.round(y(d)) + 0.5);
    }
    g.stroke();

    // Input level (the fainter grey) and output level (white, filled + outline).
    const area = (ring, fill, alpha) => {
      g.fillStyle = fill;
      g.globalAlpha = alpha;
      g.beginPath();
      g.moveTo(0, H);
      for (let i = 0; i < HIST_N; i++) g.lineTo(i, y(at(ring, i)));
      g.lineTo(HIST_N, H);
      g.closePath();
      g.fill();
      g.globalAlpha = 1;
    };
    area(hIn, pal.faint, 0.38);
    area(hOut, pal.text, 0.18);
    g.strokeStyle = pal.meter;
    g.beginPath();
    for (let i = 0; i < HIST_N; i++) i ? g.lineTo(i + 0.5, y(at(hOut, i))) : g.moveTo(0.5, y(at(hOut, i)));
    g.stroke();

    // Gain reduction overlaid from the top as a tinted band, with its edge drawn as a grey line.
    g.fillStyle = pal.accentSoft;
    for (let i = 0; i < HIST_N; i++) {
      const gr = at(hGr, i);
      if (gr > 0.05) g.fillRect(i, 0, 1, gr * pxPerDb);
    }
    g.strokeStyle = pal.dim;
    g.beginPath();
    for (let i = 0; i < HIST_N; i++) {
      const gy = Math.max(0, at(hGr, i)) * pxPerDb + 0.5;
      i ? g.lineTo(i + 0.5, gy) : g.moveTo(0.5, gy);
    }
    g.stroke();

    // Threshold.
    const ty = Math.round(y(p.threshold)) + 0.5;
    g.strokeStyle = pal.threshold;
    g.setLineDash([3, 3]);
    g.beginPath();
    g.moveTo(0, ty);
    g.lineTo(W, ty);
    g.stroke();
    g.setLineDash([]);

    g.font = '9px Inter, system-ui, sans-serif';
    g.textAlign = 'left';
    g.fillStyle = pal.dim;
    for (let d = -12; d >= DB_LO + 6; d -= 12) g.fillText(String(d), 2, y(d) - 2);
    g.fillStyle = pal.threshold;
    g.fillText('thr', 2, ty < 14 ? ty + 10 : ty - 3);
    g.textAlign = 'right';
    g.fillStyle = pal.dim;
    g.fillText('GR', W - 3, 10);
    g.fillStyle = pal.text;
    g.fillText('out', W - 3, H - 14);
    g.fillStyle = pal.faint;
    g.fillText('in', W - 3, H - 4);
  }

  function update(next) {
    p = { ...defaultParams(), ...next };
    ratio.set(p.ratio);
    attack.set(p.attack);
    release.set(p.release);
    threshold.set(p.threshold);
    makeup.set(p.makeup);
    knee.set(p.knee);
    range.set(p.range);
    mix.set(p.mix);
    hpf.set(p.scHpf);
    clip.set(p.softClip);
    curveDirty = true;
  }

  drawMeter();
  raf = requestAnimationFrame(frame);

  return {
    onMeter,
    update,
    destroy() {
      cancelAnimationFrame(raf);
      raf = 0;
      root.remove();
    },
  };
}

// Meter face geometry: pivot below the visible window so the scale is a shallow arc.
const FACE = { cx: METER_W / 2, cy: METER_H + 52, r: 140, a0: (34 * Math.PI) / 180, a1: (-34 * Math.PI) / 180 };

/** Pre-render the static needle-meter face (scale, ticks, labels) once per mount: a flat black
 * face with a grey scale; only the heavy-compression zone is red. */
function buildFace(pal) {
  const cv = document.createElement('canvas');
  const g = hiDpiCanvas(cv, METER_W, METER_H);
  const { cx, cy, r, a0, a1 } = FACE;
  g.fillStyle = pal.screen;
  g.fillRect(0, 0, METER_W, METER_H);
  const at = (n, rr) => {
    const a = a0 + (a1 - a0) * n;
    return [cx + Math.sin(a) * rr, cy - Math.cos(a) * rr];
  };
  g.strokeStyle = pal.dim;
  g.lineWidth = 1.2;
  g.beginPath();
  g.arc(cx, cy, r, -Math.PI / 2 + a1, -Math.PI / 2 + a0);
  g.stroke();
  // Heavy-compression zone.
  g.strokeStyle = pal.over;
  g.lineWidth = 3;
  g.beginPath();
  g.arc(cx, cy, r + 2.5, -Math.PI / 2 + a1, -Math.PI / 2 + a0 + (a1 - a0) * grToNeedle(10));
  g.stroke();
  g.font = '9px Inter, system-ui, sans-serif';
  g.textAlign = 'center';
  g.fillStyle = pal.dim;
  for (const d of [0, 1, 2, 4, 6, 10, 15, 20]) {
    const n = grToNeedle(d);
    const [x0, y0] = at(n, r);
    const [x1, y1] = at(n, r + 8);
    g.lineWidth = 1.2;
    g.strokeStyle = pal.dim;
    g.beginPath();
    g.moveTo(x0, y0);
    g.lineTo(x1, y1);
    g.stroke();
    const [tx, ty] = at(n, r + 17);
    g.fillText(String(d), tx, ty + 3);
  }
  g.strokeStyle = pal.faint;
  g.lineWidth = 1;
  for (const d of [0.5, 3, 5, 8, 12.5, 17.5]) {
    const n = grToNeedle(d);
    const [x0, y0] = at(n, r);
    const [x1, y1] = at(n, r + 4);
    g.beginPath();
    g.moveTo(x0, y0);
    g.lineTo(x1, y1);
    g.stroke();
  }
  g.fillStyle = pal.dim;
  g.fillText('dB', cx, METER_H - 30);
  return cv;
}
