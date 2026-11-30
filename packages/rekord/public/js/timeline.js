// Canvas timeline: draws only the visible window (ruler, lanes, clips, waveforms, playhead) and
// owns pointer interaction (select, move, trim, marquee, scrub, drop-from-sidebar, add a channel).
// The scrollable width grows as the user scrolls right, so the timeline is effectively infinite
// without allocating anything off-screen. There is one lane per channel, however many there are:
// lanes keep a readable height and scroll vertically, together with their headers, once they no
// longer fit. Below the last lane lies the add zone; a click there adds a channel.
import { clipEnd, clipDur, resolveMove, trimLeft, trimRight, leftSourceLimit, rightSourceLimit, neighbourBounds, MIN_DUR, EPS } from './model.js';
import { rangePeak } from './engine.js';
import { logger } from './log.js';

export const RULER_H = 28;
/** Height of the add row under the last channel header and of the words in the add zone. */
export const ADD_H = 36;
export const LANE_MIN_H = 84;
export const LANE_MAX_H = 132;
/** What a sample or folder dragged out of the sidebar carries; the value is its path. */
export const SAMPLE_DRAG_TYPE = 'application/x-rekord-sample';
const EDGE = 7;
const SNAP_PX = 8;
const DRAG_START_PX = 4;
const MIN_PPS = 1;
const MAX_PPS = 6000;
/** Pointer this close to the top or bottom of the lanes while dragging scrolls them. */
const AUTOSCROLL_EDGE = 24;
const AUTOSCROLL_STEP = 12;
const MUTED_ALPHA = 0.45;
const TICK_STEPS = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];

const log = logger('timeline');

// What each part of the timeline is drawn in: a role mapped onto one of the application's theme
// tokens, read from the page's CSS when first drawn. Channels have no colour of their own: content
// is grey (white when selected), lavender is the selection, red and maroon are recording and
// problems, cream is the playhead.
const COLORS = {
  lane: '--en-bg',
  laneAlt: '--en-raised',
  laneArmed: '--en-danger-soft',
  line: '--en-line',
  gridMinor: '--en-line',
  gridMajor: '--en-line-strong',
  ruler: '--en-bg',
  rulerTick: '--en-line-strong',
  rulerText: '--en-text-muted',
  clip: '--en-control',
  clipHead: '--en-hover',
  clipEdge: '--en-line-strong',
  wave: '--en-text-muted',
  text: '--en-text',
  seam: '--en-text-faint',
  selected: '--en-accent',
  selectedFill: '--en-accent-soft',
  danger: '--en-danger',
  dangerSoft: '--en-danger-soft',
  record: '--en-record',
  paused: '--en-warn',
  playhead: '--en-playhead',
  ink: '--en-ink',
};
const RULER_FONT = '500 11px Inter, system-ui, sans-serif';
const CLIP_FONT = '500 11px Inter, system-ui, sans-serif';
const ADD_FONT = '500 12px Inter, system-ui, sans-serif';

const cssCache = new Map();
const css = (name) => {
  if (!cssCache.has(name)) {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    // An empty value means the theme sheet did not load; the canvas then draws nothing in that colour.
    if (!value) log.warn('theme token missing for the timeline canvas', { token: name });
    cssCache.set(name, value);
  }
  return cssCache.get(name);
};
const col = (role) => css(COLORS[role]);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function formatTime(t, precise = true) {
  const sign = t < 0 ? '-' : '';
  t = Math.abs(t);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  const ss = precise ? s.toFixed(3).padStart(6, '0') : String(Math.floor(s)).padStart(2, '0');
  return `${sign}${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${ss}`;
}

/** A sample's name for a clip label or a list row: without its folder, the take prefix and ".wav". */
export function shortName(file) {
  return file
    .slice(file.lastIndexOf('/') + 1)
    .replace(/^recording_/, '')
    .replace(/\.wav$/i, '')
    .replace(/_(\d\d)-(\d\d)-(\d\d)/, ' $1:$2:$3');
}

/** True for a drag that brings files from outside the page (the desktop), not a sample of the sidebar. */
export function isDesktopDrag(dataTransfer) {
  const types = Array.from(dataTransfer?.types ?? []);
  return types.includes('Files') && !types.includes(SAMPLE_DRAG_TYPE);
}

/**
 * Lane geometry for `n` channels in a lane area `viewH` pixels tall (the canvas below the ruler).
 * Lanes share the height above the add zone, within LANE_MIN_H..LANE_MAX_H; what does not fit scrolls.
 * @returns {{ laneH: number, contentH: number, maxScrollY: number, scrollY: number }} `scrollY` is the given one, clamped
 */
export function laneLayout(n, viewH, scrollY = 0) {
  const count = Math.max(1, n);
  const laneH = clamp((viewH - ADD_H) / count, LANE_MIN_H, LANE_MAX_H);
  const contentH = count * laneH + ADD_H;
  const maxScrollY = Math.max(0, contentH - viewH);
  return { laneH, contentH, maxScrollY, scrollY: clamp(Number.isFinite(scrollY) ? scrollY : 0, 0, maxScrollY) };
}

export class Timeline {
  /**
   * @param {{ canvas: HTMLCanvasElement, scroller: HTMLElement, spacer: HTMLElement, vscroll: HTMLElement, vspacer: HTMLElement, app: object }} o
   *   `scroller` / `spacer` are the horizontal scrollbar, `vscroll` / `vspacer` the lanes' vertical one.
   */
  constructor({ canvas, scroller, spacer, vscroll, vspacer, app }) {
    this.canvas = canvas;
    this.g = canvas.getContext('2d');
    this.scroller = scroller;
    this.spacer = spacer;
    this.vscroll = vscroll;
    this.vspacer = vspacer;
    this.app = app;
    this.drag = null;
    this.ghost = null;
    this.hover = null;
    this.dirty = false;
    this.w = 0;
    this.h = 0;
    this.laneH = LANE_MIN_H;
    this.contentH = 0;
    this.maxScrollY = 0;
    this.pointer = null; // last pointer position of a drag, for edge scrolling
    this.autoDir = 0;
    this.autoRunning = false;

    new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
    canvas.addEventListener('pointerdown', (e) => this.onDown(e));
    canvas.addEventListener('pointermove', (e) => this.onMove(e));
    canvas.addEventListener('pointerup', (e) => this.onUp(e));
    canvas.addEventListener('pointercancel', () => this.cancelDrag());
    canvas.addEventListener('pointerleave', () => {
      if (!this.drag) this.setHover(null);
    });
    canvas.addEventListener('contextmenu', (e) => this.onContext(e));
    canvas.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    canvas.addEventListener('dragover', (e) => this.onDragOver(e));
    canvas.addEventListener('dragleave', () => {
      this.ghost = null;
      this.redraw();
    });
    canvas.addEventListener('drop', (e) => this.onDrop(e));
    scroller.addEventListener('scroll', () => {
      this.app.S.view.scrollX = scroller.scrollLeft;
      this.updateExtent();
      this.redraw();
      this.app.viewChanged();
    });
    vscroll.addEventListener('scroll', () => {
      // Setting scrollTop from here fires this too; only a scroll the user made moves the lanes.
      if (Math.abs(vscroll.scrollTop - this.S.view.scrollY) < 1) return;
      this.setScrollY(vscroll.scrollTop);
      this.app.viewChanged();
    });
  }

  get S() {
    return this.app.S;
  }
  get pps() {
    return this.S.view.pps;
  }
  get scrollY() {
    return this.S.view.scrollY;
  }
  /** Height of the lane area: the canvas below the ruler. */
  get viewH() {
    return Math.max(0, this.h - RULER_H);
  }
  toX(t) {
    return t * this.pps - this.S.view.scrollX;
  }
  toTime(x) {
    return (x + this.S.view.scrollX) / this.pps;
  }
  /** Lane index of a channel id; -1 when there is no such channel. */
  ix(trackId) {
    return this.app.trackIndex(trackId);
  }
  laneTop(i) {
    return RULER_H + i * this.laneH - this.scrollY;
  }
  /** Lane under canvas y: -1 on the ruler; the channel count or more below the last lane (the add zone). */
  laneAt(y) {
    if (y < RULER_H) return -1;
    return Math.floor((y - RULER_H + this.scrollY) / this.laneH);
  }
  /** The channel lane nearest to canvas y (the ruler counts as the first lane, the add zone as the last). */
  laneClamp(y) {
    return clamp(this.laneAt(Math.max(y, RULER_H)), 0, this.S.tracks.length - 1);
  }

  resize() {
    const r = this.canvas.parentElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.w = Math.max(1, Math.floor(r.width));
    this.h = Math.max(1, Math.floor(r.height));
    this.canvas.width = this.w * dpr;
    this.canvas.height = this.h * dpr;
    this.canvas.style.width = `${this.w}px`;
    this.canvas.style.height = `${this.h}px`;
    this.g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const lay = laneLayout(this.S.tracks.length, this.viewH, this.S.view.scrollY);
    this.laneH = lay.laneH;
    this.contentH = lay.contentH;
    this.maxScrollY = lay.maxScrollY;
    const clamped = lay.scrollY !== this.S.view.scrollY;
    this.S.view.scrollY = lay.scrollY;
    const root = document.documentElement.style;
    root.setProperty('--lane-h', `${this.laneH}px`);
    root.setProperty('--add-h', `${ADD_H}px`);
    root.setProperty('--ruler-h', `${RULER_H}px`);
    this.vspacer.style.height = `${Math.ceil(this.contentH)}px`;
    this.vscroll.hidden = !(this.maxScrollY > 0);
    this.syncScrollY();
    this.updateExtent();
    this.redraw();
    if (clamped) this.app.viewChanged();
  }

  /** The vertical scrollbar and the channel headers follow the lanes. */
  syncScrollY() {
    if (Math.abs(this.vscroll.scrollTop - this.scrollY) >= 1) this.vscroll.scrollTop = this.scrollY;
    this.app.headers?.setScroll(this.scrollY);
  }

  /** Scroll the lanes (and their headers) vertically. True when the position changed. */
  setScrollY(y) {
    const v = clamp(Number.isFinite(y) ? y : 0, 0, this.maxScrollY);
    const changed = v !== this.S.view.scrollY;
    this.S.view.scrollY = v;
    this.syncScrollY();
    if (changed) this.redraw();
    return changed;
  }

  /**
   * Scroll so lane `i` is fully in view. Showing the last lane scrolls to the very end, so the add
   * zone under it stays in reach.
   */
  revealLane(i) {
    const n = this.S.tracks.length;
    if (i < 0 || i >= n) return;
    const top = i * this.laneH;
    const bottom = i === n - 1 ? this.contentH : top + this.laneH;
    let y = this.scrollY;
    if (bottom > y + this.viewH) y = bottom - this.viewH;
    if (top < y) y = top;
    if (this.setScrollY(y)) this.app.viewChanged();
  }

  contentEnd() {
    let end = 0;
    for (const c of this.S.clips) end = Math.max(end, clipEnd(c));
    if (this.S.rec) end = Math.max(end, this.S.rec.start + this.S.rec.elapsed);
    return Math.max(end, this.S.playhead);
  }

  /** Keep one extra screen of scrollable space beyond the content or the current view. */
  updateExtent() {
    const vw = this.w;
    const width = Math.max(this.contentEnd() * this.pps + vw, this.S.view.scrollX + 2 * vw);
    this.spacer.style.width = `${Math.ceil(width)}px`;
    if (Math.abs(this.scroller.scrollLeft - this.S.view.scrollX) > 1) this.scroller.scrollLeft = this.S.view.scrollX;
  }

  setScroll(x) {
    this.S.view.scrollX = Math.max(0, x);
    this.updateExtent();
    this.scroller.scrollLeft = this.S.view.scrollX;
    this.redraw();
  }

  zoomAt(factor, x = this.w / 2) {
    const t = this.toTime(x);
    this.S.view.pps = Math.min(MAX_PPS, Math.max(MIN_PPS, this.pps * factor));
    this.setScroll(t * this.pps - x);
    this.app.viewChanged();
  }

  /** Scroll so time t is visible (page-style follow during playback). */
  follow(t) {
    const x = this.toX(t);
    if (x > this.w - 40 || x < 0) this.setScroll(t * this.pps - 40);
  }

  redraw() {
    if (this.dirty) return;
    this.dirty = true;
    requestAnimationFrame(() => {
      this.dirty = false;
      this.draw();
    });
  }

  // ---------------------------------------------------------------- drawing

  draw() {
    const g = this.g;
    const { w, h } = this;
    const S = this.S;
    const n = S.tracks.length;
    g.clearRect(0, 0, w, h);
    g.fillStyle = col('lane');
    g.fillRect(0, 0, w, h);

    // Everything that scrolls vertically is drawn under the ruler's lower edge.
    g.save();
    g.beginPath();
    g.rect(0, RULER_H, w, Math.max(0, h - RULER_H));
    g.clip();
    const first = Math.max(0, Math.floor(this.scrollY / this.laneH));
    const last = Math.min(n - 1, Math.floor((this.scrollY + this.viewH) / this.laneH));
    for (let i = first; i <= last; i++) {
      const y = this.laneTop(i);
      g.fillStyle = i % 2 ? col('laneAlt') : col('lane');
      if (S.armed === S.tracks[i].id) g.fillStyle = col('laneArmed');
      g.fillRect(0, y, w, this.laneH);
      g.fillStyle = col('line');
      g.fillRect(0, y + this.laneH - 1, w, 1);
    }
    const ticks = this.ticks();
    this.drawGrid(ticks);
    this.drawAddZone();

    for (const c of this.displayClips()) this.drawClip(c);
    if (S.rec) this.drawRecording();
    if (this.ghost) this.drawGhost();
    if (this.drag?.kind === 'marquee' && this.drag.started) {
      const d = this.drag;
      // The selection box: a faint lavender wash with a lavender edge. Its corners are kept in
      // content coordinates, so it stays on the clips it covers while the lanes scroll under it.
      g.fillStyle = col('selected');
      g.strokeStyle = col('selected');
      g.lineWidth = 1;
      const x = Math.min(d.x0, d.x1);
      const y = Math.min(d.cy0, d.cy1) - this.scrollY;
      const bw = Math.abs(d.x1 - d.x0);
      const bh = Math.abs(d.cy1 - d.cy0);
      g.globalAlpha = 0.1;
      g.fillRect(x, y, bw, bh);
      g.globalAlpha = 1;
      g.strokeRect(x + 0.5, y + 0.5, bw, bh);
    }
    g.restore();

    this.drawRuler(ticks);
    this.drawPlayhead();
  }

  /** The ruler's tick marks for the visible time span. */
  ticks() {
    const pps = this.pps;
    const major = TICK_STEPS.find((s) => s * pps >= 90) ?? 3600;
    const minorDiv = [5, 4, 2].find((d) => (major / d) * pps >= 12) ?? 1;
    const minor = major / minorDiv;
    const t0 = Math.floor(this.toTime(0) / minor) * minor;
    const t1 = this.toTime(this.w);
    const out = [];
    for (let i = Math.round(t0 / minor); i * minor <= t1; i++) {
      const t = i * minor;
      if (t < -EPS) continue;
      out.push({ t, x: Math.round(this.toX(t)) + 0.5, major: i % minorDiv === 0 });
    }
    return { marks: out, precise: major < 1 };
  }

  /** Vertical grid lines over the lanes; they end at the last lane, not in the add zone. */
  drawGrid({ marks }) {
    const g = this.g;
    const bottom = Math.min(this.h, this.laneTop(this.S.tracks.length));
    if (bottom <= RULER_H) return;
    for (const m of marks) {
      g.fillStyle = m.major ? col('gridMajor') : col('gridMinor');
      g.fillRect(m.x - 0.5, RULER_H, 1, bottom - RULER_H);
    }
  }

  drawRuler({ marks, precise }) {
    const g = this.g;
    g.fillStyle = col('ruler');
    g.fillRect(0, 0, this.w, RULER_H);
    g.fillStyle = col('line');
    g.fillRect(0, RULER_H - 1, this.w, 1);
    g.font = RULER_FONT;
    g.textBaseline = 'top';
    for (const m of marks) {
      g.fillStyle = col('rulerTick');
      g.fillRect(m.x - 0.5, m.major ? RULER_H - 10 : RULER_H - 5, 1, m.major ? 10 : 5);
      if (m.major) {
        const label = precise ? formatTime(m.t).replace(/0+$/, '').replace(/\.$/, '') : formatTime(m.t, false);
        g.fillStyle = col('rulerText');
        g.fillText(label, m.x + 4, 5);
      }
    }
  }

  /** Below the last lane: plain ground with the words that say what a click there does. */
  drawAddZone() {
    const g = this.g;
    const y = this.laneTop(this.S.tracks.length);
    if (y >= this.h) return;
    // The last lane's own lower hairline is the zone's upper edge.
    g.fillStyle = col('lane');
    g.fillRect(0, y, this.w, this.h - y);
    if (this.S.rec) return;
    g.font = ADD_FONT;
    g.textBaseline = 'middle';
    g.fillStyle = this.hover?.type === 'add' ? col('text') : col('rulerText');
    g.fillText('+ Add channel', 12, y + ADD_H / 2);
  }

  /** Clips as they should be drawn, with any in-progress drag applied. */
  displayClips() {
    const d = this.drag;
    if (!d?.started) return this.S.clips;
    if (d.kind === 'move') {
      const tracks = this.S.tracks;
      return this.S.clips.map((c) =>
        d.ids.has(c.id) ? { ...c, start: c.start + d.delta, trackId: tracks[this.ix(c.trackId) + d.dTrack]?.id ?? c.trackId, _invalid: !d.valid } : c,
      );
    }
    if (d.kind === 'trim') return this.S.clips.map((c) => (c.id === d.orig.id ? d.preview : c));
    return this.S.clips;
  }

  /** Whether lane `i` shows at all in the lane area. */
  laneVisible(i) {
    if (i < 0) return false;
    const y = this.laneTop(i);
    return y + this.laneH > RULER_H && y < this.h;
  }

  clipRect(c) {
    const x0 = this.toX(c.start);
    const x1 = this.toX(clipEnd(c));
    const y = this.laneTop(this.ix(c.trackId)) + 4;
    return { x0, x1, y, h: this.laneH - 8 };
  }

  drawClip(c) {
    const lane = this.ix(c.trackId);
    if (!this.laneVisible(lane)) return;
    const { x0, x1, y, h } = this.clipRect(c);
    if (x1 < -2 || x0 > this.w + 2) return;
    const g = this.g;
    const selected = this.S.selection.has(c.id);
    const missing = c.segs.some((s) => this.app.engine.entry(s.file)?.error);
    // A clip whose audio is missing, or one dragged where it cannot go: maroon with a red edge.
    const bad = missing || c._invalid;
    const cx0 = Math.max(x0, -4);
    const cx1 = Math.min(x1, this.w + 4);
    const wd = Math.max(1, cx1 - cx0);

    g.save();
    // The clips of a muted channel are drawn dimmed: they are there, but not heard.
    if (this.S.tracks[lane].muted) g.globalAlpha = MUTED_ALPHA;
    roundRect(g, cx0, y, wd, h, 4);
    g.fillStyle = bad ? col('dangerSoft') : selected ? col('selectedFill') : col('clip');
    g.fill();
    g.clip();

    // header strip, divided from the waveform by a hairline
    g.fillStyle = bad ? col('dangerSoft') : selected ? col('selectedFill') : col('clipHead');
    g.fillRect(cx0, y, wd, 16);
    g.fillStyle = bad ? col('danger') : col('clipEdge');
    g.fillRect(cx0, y + 16, wd, 1);
    g.fillStyle = col('text');
    g.font = CLIP_FONT;
    g.textBaseline = 'middle';
    const name = shortName(c.segs[0].file) + (c.segs.length > 1 ? `  +${c.segs.length - 1}` : '');
    let tx = Math.max(x0, 0) + 6;
    if (missing) tx = this.drawErrorMark(tx, y + 8.5);
    g.fillStyle = col('text');
    g.font = CLIP_FONT;
    g.fillText(missing ? `missing: ${c.segs.find((s) => this.app.engine.entry(s.file)?.error).file}` : name, tx, y + 8.5);

    // waveform
    const top = y + 18;
    const wh = h - 20;
    const mid = top + wh / 2;
    const amp = wh / 2;
    g.fillStyle = selected ? col('text') : col('wave');
    g.fillRect(cx0, mid, wd, 0.5);
    const px0 = Math.max(0, Math.floor(x0));
    const px1 = Math.min(this.w, Math.ceil(x1));
    const spp = 1 / this.pps;
    // walk segments in step with pixels
    let segIdx = 0;
    let segStart = c.start;
    for (let px = px0; px < px1; px++) {
      const t = this.toTime(px);
      while (segIdx < c.segs.length && t >= segStart + c.segs[segIdx].dur) {
        segStart += c.segs[segIdx].dur;
        segIdx++;
      }
      const seg = c.segs[segIdx];
      if (!seg) break;
      const entry = this.app.engine.entry(seg.file);
      if (!entry?.buffer) continue;
      const st = seg.offset + (t - segStart);
      const pk = rangePeak(entry, st, Math.min(st + spp, seg.offset + seg.dur));
      if (!pk) continue;
      const yTop = mid - Math.min(1, pk[1]) * amp;
      const yBot = mid - Math.max(-1, pk[0]) * amp;
      g.fillRect(px, yTop, 1, Math.max(1, yBot - yTop));
    }

    // seams between spliced segments
    if (c.segs.length > 1) {
      g.strokeStyle = col('seam');
      g.setLineDash([3, 3]);
      g.lineWidth = 1;
      let t = c.start;
      for (let i = 0; i < c.segs.length - 1; i++) {
        t += c.segs[i].dur;
        const x = Math.round(this.toX(t)) + 0.5;
        g.beginPath();
        g.moveTo(x, y + 16);
        g.lineTo(x, y + h);
        g.stroke();
      }
      g.setLineDash([]);
    }
    g.restore();

    // outline and trim-edge highlight
    g.save();
    roundRect(g, cx0 + 0.5, y + 0.5, wd - 1, h - 1, 4);
    g.lineWidth = selected && !bad ? 2 : 1;
    g.strokeStyle = bad ? col('danger') : selected ? col('selected') : col('clipEdge');
    g.stroke();
    const hv = this.hover;
    const trimming = this.drag?.kind === 'trim' && this.drag.orig.id === c.id ? this.drag.side : null;
    const edge = trimming || (hv && hv.clip?.id === c.id && hv.type.startsWith('edge') ? hv.type.slice(5) : null);
    if (edge) {
      g.fillStyle = col('text');
      const ex = edge === 'l' ? x0 : x1 - 3;
      g.fillRect(ex, y + 2, 3, h - 4);
    }
    g.restore();
  }

  drawRecording() {
    const r = this.S.rec;
    const lane = this.ix(r.trackId);
    if (!this.laneVisible(lane)) return;
    const g = this.g;
    const x0 = this.toX(r.start);
    const x1 = this.toX(r.start + r.elapsed);
    const y = this.laneTop(lane) + 4;
    const h = this.laneH - 8;
    if (x1 < 0 || x0 > this.w) return;
    // Recording: maroon with a red edge, a red dot and the word. Paused: a cream edge, two cream
    // bars and the word, on the armed lane's own ground (it still hides what the take replaces).
    const paused = r.phase === 'paused';
    const mark = paused ? col('paused') : col('record');
    g.save();
    roundRect(g, x0, y, Math.max(2, x1 - x0), h, 4);
    g.fillStyle = paused ? col('laneArmed') : col('dangerSoft');
    g.fill();
    g.strokeStyle = mark;
    g.lineWidth = 1.5;
    g.stroke();
    g.clip();
    const lx = Math.max(0, x0) + 6;
    const ly = y + 8.5;
    g.fillStyle = mark;
    if (paused) {
      g.fillRect(lx, ly - 4, 2.5, 8);
      g.fillRect(lx + 4.5, ly - 4, 2.5, 8);
    } else {
      g.beginPath();
      g.arc(lx + 3.5, ly, 3.5, 0, Math.PI * 2);
      g.fill();
    }
    g.fillStyle = col('text');
    g.font = CLIP_FONT;
    g.textBaseline = 'middle';
    g.fillText(paused ? 'paused' : 'recording', lx + 12, ly);
    const top = y + 18;
    const mid = top + (h - 20) / 2;
    const amp = (h - 20) / 2;
    g.fillStyle = col('wave');
    const rate = 100; // peaks per second from the server
    for (let px = Math.max(0, Math.floor(x0)); px < Math.min(this.w, x1); px++) {
      const t = this.toTime(px) - r.start;
      const i0 = Math.floor(t * rate);
      const i1 = Math.max(i0 + 1, Math.floor((t + 1 / this.pps) * rate));
      let p = 0;
      for (let i = i0; i < i1 && i < r.peaks.length; i++) p = Math.max(p, r.peaks[i]);
      g.fillRect(px, mid - p * amp, 1, Math.max(1, 2 * p * amp));
    }
    g.restore();
  }

  drawGhost() {
    const gh = this.ghost;
    const lane = this.ix(gh.trackId);
    if (!this.laneVisible(lane)) return;
    const g = this.g;
    const x0 = this.toX(gh.start);
    const x1 = this.toX(gh.start + gh.dur);
    const y = this.laneTop(lane) + 4;
    g.save();
    g.setLineDash([5, 4]);
    roundRect(g, x0 + 0.5, y + 0.5, Math.max(2, x1 - x0) - 1, this.laneH - 9, 4);
    // Where the drop would land: a white wash and edge if it fits, maroon with a red edge if not.
    if (gh.valid) {
      g.fillStyle = col('text');
      g.globalAlpha = 0.08;
      g.fill();
      g.globalAlpha = 1;
      g.strokeStyle = col('text');
    } else {
      g.fillStyle = col('dangerSoft');
      g.fill();
      g.strokeStyle = col('danger');
    }
    g.stroke();
    g.restore();
  }

  drawPlayhead() {
    const g = this.g;
    const x = Math.round(this.toX(this.app.currentTime())) + 0.5;
    if (x < -10 || x > this.w + 10) return;
    const color = this.S.rec ? col('record') : col('playhead');
    g.fillStyle = color;
    g.fillRect(x - 0.5, 0, 1.5, this.h);
    g.beginPath();
    g.moveTo(x - 6, 0);
    g.lineTo(x + 6, 0);
    g.lineTo(x + 6, 8);
    g.lineTo(x, 14);
    g.lineTo(x - 6, 8);
    g.closePath();
    g.fill();
  }

  /** A red disc with a black "!" centred on the line at `cy`; returns where text may start. */
  drawErrorMark(x, cy) {
    const g = this.g;
    g.fillStyle = col('danger');
    g.beginPath();
    g.arc(x + 5.5, cy, 5.5, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = col('ink');
    g.font = '800 9px Inter, system-ui, sans-serif';
    g.textAlign = 'center';
    g.fillText('!', x + 5.5, cy + 0.5);
    g.textAlign = 'left';
    return x + 16;
  }

  // ---------------------------------------------------------------- hit testing

  hit(x, y) {
    const t = this.toTime(x);
    if (y < RULER_H) return { type: 'ruler', t };
    const lane = this.laneAt(y);
    const track = this.S.tracks[lane];
    if (!track) return { type: 'add', t };
    const inLane = this.S.clips.filter((c) => c.trackId === track.id);
    for (const c of inLane) {
      const { x0, x1 } = this.clipRect(c);
      if (x >= x0 && x < x1) {
        const e = Math.min(EDGE, (x1 - x0) / 4);
        if (x - x0 <= e) return { type: 'edge-l', clip: c, lane, t };
        if (x1 - x <= e) return { type: 'edge-r', clip: c, lane, t };
        return { type: 'clip', clip: c, lane, t };
      }
    }
    for (const c of inLane) {
      const { x0, x1 } = this.clipRect(c);
      if (x >= x0 - EDGE && x < x0) return { type: 'edge-l', clip: c, lane, t };
      if (x >= x1 && x < x1 + EDGE) return { type: 'edge-r', clip: c, lane, t };
    }
    return { type: 'empty', lane, t };
  }

  setHover(h) {
    const prev = this.hover;
    this.hover = h;
    const cursor = !h ? 'default' : h.type.startsWith('edge') ? 'ew-resize' : h.type === 'clip' ? 'grab' : h.type === 'ruler' ? 'col-resize' : h.type === 'add' ? 'pointer' : 'crosshair';
    this.canvas.style.cursor = this.S.rec && h?.type !== 'ruler' ? 'default' : cursor;
    if (prev?.type !== h?.type || prev?.clip?.id !== h?.clip?.id) this.redraw();
  }

  /** Snap time t to nearby clip edges / playhead / zero; returns adjusted delta. */
  snapDelta(times, excludeIds, altKey) {
    if (altKey) return 0;
    const targets = [0, this.S.playhead];
    for (const c of this.S.clips) {
      if (excludeIds?.has(c.id)) continue;
      targets.push(c.start, clipEnd(c));
    }
    const thresh = SNAP_PX / this.pps;
    let best = 0;
    let bestAbs = thresh;
    for (const t of times) {
      for (const s of targets) {
        const d = s - t;
        if (Math.abs(d) < bestAbs) {
          bestAbs = Math.abs(d);
          best = d;
        }
      }
    }
    return best;
  }

  // ---------------------------------------------------------------- pointer handling

  local(e) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  onDown(e) {
    if (e.button !== 0) return;
    this.app.closeMenu();
    const { x, y } = this.local(e);
    const h = this.hit(x, y);
    const S = this.S;
    const additive = e.ctrlKey || e.metaKey || e.shiftKey;
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch (err) {
      // A synthetic or already released pointer cannot be captured; the drag still works inside the canvas.
      log.debug('pointer capture refused', { message: err.message });
    }

    if (h.type === 'ruler') {
      if (S.rec) return;
      this.drag = { kind: 'scrub', started: true };
      this.app.setPlayhead(Math.max(0, h.t), { scrubbing: true });
      return;
    }
    if (S.rec) return; // arrangement is locked while recording

    if (h.type === 'add') {
      // A click adds a channel; a drag from here is a selection box. Playhead and selection stay.
      this.drag = { kind: 'add', x0: x, y0: y, started: false, additive };
      return;
    }
    if (h.type === 'edge-l' || h.type === 'edge-r') {
      const c = h.clip;
      const nb = neighbourBounds(c, S.clips);
      const srcDur = (f) => this.app.sourceDuration(f);
      this.drag = {
        kind: 'trim',
        side: h.type.slice(5),
        orig: c,
        preview: c,
        x0: x,
        started: false,
        lo: Math.max(nb.lo, leftSourceLimit(c), 0),
        hi: Math.min(nb.hi, rightSourceLimit(c, srcDur)),
      };
      if (!S.selection.has(c.id) && !additive) this.app.select([c.id]);
      return;
    }
    if (h.type === 'clip') {
      const c = h.clip;
      if (additive) {
        const sel = new Set(S.selection);
        sel.has(c.id) ? sel.delete(c.id) : sel.add(c.id);
        this.app.select([...sel]);
        this.drag = { kind: 'none' };
        return;
      }
      const wasSelected = S.selection.has(c.id);
      if (!wasSelected) this.app.select([c.id]);
      const ids = new Set(S.selection);
      this.drag = {
        kind: 'move',
        ids,
        clickId: c.id,
        wasSelected,
        orig: S.clips.filter((k) => ids.has(k.id)),
        others: S.clips.filter((k) => !ids.has(k.id)),
        grabT: h.t,
        grabLane: h.lane,
        x0: x,
        y0: y,
        clickT: h.t,
        started: false,
        delta: 0,
        dTrack: 0,
        valid: true,
      };
      return;
    }
    // empty lane: place playhead, start marquee
    if (!additive) this.app.select([]);
    this.app.setPlayhead(Math.max(0, h.t));
    this.drag = this.marquee(x, y, false);
  }

  /** A selection box from canvas point (x, y); its vertical corners are kept in content coordinates. */
  marquee(x, y, started) {
    const cy = y + this.scrollY;
    return { kind: 'marquee', x0: x, y0: y, x1: x, cy0: cy, cy1: cy, started, base: new Set(this.S.selection) };
  }

  onMove(e) {
    const { x, y } = this.local(e);
    if (!this.drag) {
      this.setHover(this.hit(x, y));
      return;
    }
    this.pointer = { x, y, alt: e.altKey };
    this.dragTo(x, y, e.altKey);
    this.edgeScroll(y);
  }

  /** Carry the drag in progress to canvas point (x, y). Also called while the lanes scroll under a still pointer. */
  dragTo(x, y, altKey) {
    let d = this.drag;
    if (!d) return;
    if (d.kind === 'scrub') {
      this.app.setPlayhead(Math.max(0, this.toTime(x)), { scrubbing: true });
      return;
    }
    if (!d.started && d.x0 !== undefined) {
      if (Math.hypot(x - d.x0, y - (d.y0 ?? y)) < DRAG_START_PX) return;
      d.started = true;
      if (d.kind === 'add') {
        if (!d.additive) this.app.select([]);
        d = this.drag = this.marquee(d.x0, d.y0, true);
      }
    }
    if (d.kind === 'move') {
      this.canvas.style.cursor = 'grabbing';
      let delta = this.toTime(x) - d.grabT;
      const dTrack = this.laneClamp(y) - d.grabLane;
      const edges = d.orig.flatMap((c) => [c.start + delta, clipEnd(c) + delta]);
      delta += this.snapDelta(edges, d.ids, altKey);
      const resolved = resolveMove(d.orig, d.others, delta, dTrack, this.S.tracks.map((t) => t.id));
      d.dTrack = dTrack;
      d.valid = resolved !== null;
      d.delta = resolved ?? delta;
    } else if (d.kind === 'trim') {
      let t = this.toTime(x);
      t += this.snapDelta([t], new Set([d.orig.id]), altKey);
      if (d.side === 'l') {
        const s = Math.min(Math.max(t, d.lo), clipEnd(d.orig) - MIN_DUR);
        d.preview = trimLeft(d.orig, s);
      } else {
        const en = Math.max(Math.min(t, d.hi), d.orig.start + MIN_DUR);
        d.preview = trimRight(d.orig, en);
      }
    } else if (d.kind === 'marquee') {
      d.x1 = x;
      d.cy1 = Math.max(y, RULER_H) + this.scrollY;
      const t0 = this.toTime(Math.min(d.x0, d.x1));
      const t1 = this.toTime(Math.max(d.x0, d.x1));
      const laneOf = (cy) => Math.floor((cy - RULER_H) / this.laneH);
      const l0 = laneOf(Math.min(d.cy0, d.cy1));
      const l1 = laneOf(Math.max(d.cy0, d.cy1));
      const sel = new Set(d.base);
      for (const c of this.S.clips) {
        const lane = this.ix(c.trackId);
        if (lane >= l0 && lane <= l1 && c.start < t1 && clipEnd(c) > t0) sel.add(c.id);
      }
      this.app.select([...sel]);
    }
    this.redraw();
  }

  /** While a clip move or a selection box is dragged near the top or bottom of the lanes, they scroll. */
  edgeScroll(y) {
    const d = this.drag;
    const wants = d?.started && (d.kind === 'move' || d.kind === 'marquee');
    this.autoDir = !wants ? 0 : y < RULER_H + AUTOSCROLL_EDGE ? -1 : y > this.h - AUTOSCROLL_EDGE ? 1 : 0;
    if (!this.autoDir || this.autoRunning) return;
    this.autoRunning = true;
    const stepOn = () => {
      if (!this.autoDir || !this.drag || !this.setScrollY(this.scrollY + this.autoDir * AUTOSCROLL_STEP)) {
        this.autoRunning = false;
        return;
      }
      this.app.viewChanged();
      if (this.pointer) this.dragTo(this.pointer.x, this.pointer.y, this.pointer.alt);
      requestAnimationFrame(stepOn);
    };
    requestAnimationFrame(stepOn);
  }

  onUp(e) {
    const d = this.drag;
    this.drag = null;
    this.autoDir = 0;
    this.pointer = null;
    if (!d) return;
    const { x, y } = this.local(e);
    if (d.kind === 'scrub') this.app.setPlayhead(Math.max(0, this.toTime(x)));
    if (d.kind === 'add' && !d.started) this.app.addTrack();
    if (d.kind === 'move') {
      if (d.started && d.valid && (Math.abs(d.delta) > EPS || d.dTrack)) {
        const tracks = this.S.tracks;
        this.app.commit(
          this.S.clips.map((c) => (d.ids.has(c.id) ? { ...c, start: Math.max(0, c.start + d.delta), trackId: tracks[this.ix(c.trackId) + d.dTrack].id } : c)),
          'move',
        );
      } else if (!d.started) {
        // plain click on a clip: select just it and drop the playhead at the click
        this.app.select([d.clickId]);
        this.app.setPlayhead(Math.max(0, d.clickT));
      }
    }
    const trimChanged =
      d.kind === 'trim' &&
      (Math.abs(d.preview.start - d.orig.start) > EPS || Math.abs(clipEnd(d.preview) - clipEnd(d.orig)) > EPS);
    if (d.started && trimChanged) {
      this.app.commit(this.S.clips.map((c) => (c.id === d.orig.id ? d.preview : c)), 'trim');
    }
    this.setHover(this.hit(x, y));
    this.redraw();
  }

  cancelDrag() {
    this.drag = null;
    this.autoDir = 0;
    this.pointer = null;
    this.redraw();
  }

  onContext(e) {
    e.preventDefault();
    if (this.S.rec) return;
    const { x, y } = this.local(e);
    const h = this.hit(x, y);
    if (h.clip && !this.S.selection.has(h.clip.id)) this.app.select([h.clip.id]);
    this.app.openMenu(e.clientX, e.clientY, h);
  }

  onWheel(e) {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {
      this.zoomAt(Math.exp(-e.deltaY * 0.0015), this.local(e).x);
    } else if (e.shiftKey) {
      // Shift+wheel arrives as either axis, depending on the platform.
      if (this.setScrollY(this.scrollY + (e.deltaY || e.deltaX))) this.app.viewChanged();
    } else {
      this.setScroll(this.S.view.scrollX + (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY));
      this.app.viewChanged();
    }
  }

  /** A sample dragged out of the sidebar: show where it would land. Files from the desktop are not taken here. */
  onDragOver(e) {
    const file = this.S.dragFile;
    if (!file || this.S.rec || !Array.from(e.dataTransfer?.types ?? []).includes(SAMPLE_DRAG_TYPE)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    const { x, y } = this.local(e);
    // These events repeat while the pointer rests, so each one near an edge scrolls a step.
    const dir = y < RULER_H + AUTOSCROLL_EDGE ? -1 : y > this.h - AUTOSCROLL_EDGE ? 1 : 0;
    if (dir && this.setScrollY(this.scrollY + dir * AUTOSCROLL_STEP)) this.app.viewChanged();
    const trackId = this.S.tracks[this.laneClamp(y)].id;
    const dur = this.app.sourceDuration(file) ?? 1;
    let start = Math.max(0, this.toTime(x));
    start += this.snapDelta([start, start + dur], null, e.altKey);
    const temp = { id: '_ghost', trackId, start, segs: [{ file, offset: 0, dur }] };
    const d = resolveMove([temp], this.S.clips, 0, 0, this.S.tracks.map((t) => t.id));
    this.ghost = { file, trackId, dur, start: Math.max(0, start + (d ?? 0)), valid: d !== null };
    this.redraw();
  }

  onDrop(e) {
    const gh = this.ghost;
    this.ghost = null;
    if (!gh) return;
    e.preventDefault();
    this.S.dragFile = null;
    if (gh.valid) this.app.addClip(gh.file, gh.trackId, gh.start, gh.dur);
    this.redraw();
  }
}

function roundRect(g, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

export { clipDur };
