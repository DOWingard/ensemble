// Canvas drawing for the arrangement view. Canvases only ever cover the visible part of the
// timeline (a full-length canvas would exceed browser size limits at high zoom), so every draw
// takes the timeline x (px, relative to time 0) at the canvas' left edge.
import {clog} from '../../log';
import {fmtMinSec} from '../../time';

/** Left inset of time 0 inside the tracks, so the first clip edge is not flush with the header. */
export const PAD = 12;

const STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200];
const SUBDIV: Record<number, number> = {0.1: 5, 0.2: 4, 0.5: 5, 1: 5, 2: 4, 5: 5, 10: 5, 15: 3, 30: 6, 60: 6, 120: 4, 300: 5, 600: 6, 1200: 4};

/** Major tick spacing (s) that keeps labels at least `minPx` apart, and its subdivision count. */
export const tickStep = (pxPerSec: number, minPx = 72) => {
  const major = STEPS.find((s) => s * pxPerSec >= minPx) ?? STEPS[STEPS.length - 1];
  return {major, minor: major / (SUBDIV[major] ?? 5)};
};

/** Ruler label: m:ss, or m:ss.s when ticks are closer than a second. */
export const fmtTick = (t: number, major: number) => fmtMinSec(t, major < 1 ? 1 : 0);

type Colours = {text: string; tick: string; tickMinor: string; wave: string; waveSel: string; wave2: string; wave2Sel: string; selBand: string; beat: string; clipWave: string; clipWaveSel: string};
export type Palette = Colours & {/** Canvas font of the ruler labels. */ font: string};

/** Where each drawing colour comes from: the timeline's own variable, and the theme token it
 * stands for when the timeline's sheet does not set it. No colour is written in this file. */
const SOURCES: Record<keyof Colours, [own: string, token: string]> = {
  text: ['--tl-ruler-text', '--en-text-muted'],
  tick: ['--tl-ruler-tick', '--en-line-strong'],
  tickMinor: ['--tl-ruler-tick-minor', '--en-line'],
  wave: ['--tl-wave', '--en-text-muted'],
  waveSel: ['--tl-wave-selected', '--en-text'],
  wave2: ['--tl-wave2', '--en-text-faint'],
  wave2Sel: ['--tl-wave2-selected', '--en-text-muted'],
  selBand: ['--tl-ruler-selected', '--en-accent-soft'],
  beat: ['--tl-beat-mark', '--en-line-strong'],
  clipWave: ['--tl-clip-wave', '--en-text-muted'],
  clipWaveSel: ['--tl-clip-wave-selected', '--en-text'],
};

/** Reads the drawing colours and the label font from CSS custom properties on `el` and on the
 * page (so the theme lives in CSS). A colour neither sheet provides is drawn in the element's own
 * text colour, and the gap is logged. */
export const readPalette = (el: Element): Palette => {
  const own = getComputedStyle(el);
  const page = getComputedStyle(document.documentElement);
  const missing: string[] = [];
  const colours = {} as Colours;
  for (const key of Object.keys(SOURCES) as (keyof Colours)[]) {
    const [name, token] = SOURCES[key];
    const value = own.getPropertyValue(name).trim() || page.getPropertyValue(token).trim();
    if (!value) missing.push(name);
    colours[key] = value || 'currentColor';
  }
  const family = page.getPropertyValue('--en-font').trim();
  const size = page.getPropertyValue('--en-fs-xs').trim();
  if (!family || !size) missing.push('--en-font');
  if (missing.length) clog('warn', 'timeline', 'drawing colours or the label font are missing from the style sheets; drawing in the text colour and the system font', {missing});
  // Ruler labels are placed one by one, so the proportional face is fine there.
  return {...colours, font: `500 ${size || '11px'} ${family || 'system-ui, sans-serif'}`};
};

/** Sizes the canvas backing store for devicePixelRatio and returns a context in CSS px. */
export const prepCanvas = (canvas: HTMLCanvasElement, cssW: number, cssH: number): CanvasRenderingContext2D | null => {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(cssW * dpr));
  const h = Math.max(1, Math.round(cssH * dpr));
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  return ctx;
};

export type RulerArgs = {
  x0: number;
  width: number;
  height: number;
  pxPerSec: number;
  duration: number;
  palette: Palette;
  /** Selected scene range (s), drawn as a band. */
  selected?: {start: number; end: number} | null;
  /** Clip boundaries (s), drawn as small notches. */
  cuts: number[];
};

export const drawRuler = (ctx: CanvasRenderingContext2D, a: RulerArgs) => {
  const {x0, width, height, pxPerSec, palette} = a;
  const tx = (t: number) => PAD + t * pxPerSec - x0;
  if (a.selected) {
    const l = Math.max(0, tx(a.selected.start));
    const r = Math.min(width, tx(a.selected.end));
    if (r > l) {
      ctx.fillStyle = palette.selBand;
      ctx.fillRect(l, 0, r - l, height);
    }
  }
  const {major, minor} = tickStep(pxPerSec);
  const tStart = Math.max(0, (x0 - PAD) / pxPerSec);
  const tEnd = (x0 + width - PAD) / pxPerSec;
  const end = Math.min(tEnd, Math.max(a.duration, tEnd));
  // Minor ticks
  ctx.fillStyle = palette.tickMinor;
  for (let i = Math.floor(tStart / minor); i * minor <= end; i++) {
    const t = i * minor;
    const x = Math.round(tx(t)) + 0.5;
    ctx.fillRect(x - 0.5, height - 5, 1, 5);
  }
  // Major ticks and labels
  ctx.fillStyle = palette.tick;
  ctx.font = palette.font;
  ctx.textBaseline = 'top';
  for (let i = Math.floor(tStart / major); i * major <= end; i++) {
    const t = i * major;
    const x = Math.round(tx(t));
    ctx.fillStyle = palette.tick;
    ctx.fillRect(x, height - 10, 1, 10);
    ctx.fillStyle = palette.text;
    ctx.fillText(fmtTick(t, major), x + 4, 4);
  }
  ctx.fillStyle = palette.beat;
  for (const c of a.cuts) {
    const x = Math.round(tx(c));
    if (x >= 0 && x <= width) ctx.fillRect(x, 0, 1, height);
  }
};

export type WaveArgs = {
  x0: number;
  width: number;
  height: number;
  pxPerSec: number;
  peaks: number[];
  /** Seconds the peaks span. */
  duration: number;
  palette: Palette;
  selected?: {start: number; end: number} | null;
  /** Channel gain at time t (volume and fades), drawn into the peak heights; absent = 1. */
  gain?: (t: number) => number;
  /** Colours for this track (default: the voiceover's). */
  colors?: {wave: string; waveSel: string};
};

/** Mirrored peak waveform; each device-pixel column shows the max peak of the buckets under it. */
export const drawWaveform = (ctx: CanvasRenderingContext2D, a: WaveArgs) => {
  const {x0, width, height, pxPerSec, peaks, duration, palette} = a;
  const n = peaks.length;
  if (!n || duration <= 0) return;
  const dpr = window.devicePixelRatio || 1;
  const cols = Math.ceil(width * dpr);
  const mid = height / 2;
  const amp = Math.max(1, mid - 3);
  const bucketsPerSec = n / duration;
  const colSec = 1 / (pxPerSec * dpr);
  const sel = a.selected;
  const wave = a.colors?.wave ?? palette.wave;
  const waveSel = a.colors?.waveSel ?? palette.waveSel;
  for (let c = 0; c < cols; c++) {
    const t0 = (x0 + c / dpr - PAD) / pxPerSec;
    if (t0 + colSec < 0 || t0 >= duration) continue;
    let i0 = Math.floor(Math.max(0, t0) * bucketsPerSec);
    let i1 = Math.ceil((t0 + colSec) * bucketsPerSec);
    i0 = Math.min(n - 1, i0);
    i1 = Math.min(n, Math.max(i0 + 1, i1));
    let peak = 0;
    for (let i = i0; i < i1; i++) if (peaks[i] > peak) peak = peaks[i];
    const g = a.gain ? a.gain(Math.max(0, t0)) : 1;
    const h = Math.max(1 / dpr, Math.min(1, peak) * g * amp);
    ctx.fillStyle = sel && t0 >= sel.start && t0 < sel.end ? waveSel : wave;
    ctx.fillRect(c / dpr, mid - h, 1 / dpr, h * 2);
  }
  // Centre line keeps silent stretches readable.
  ctx.fillStyle = wave;
  ctx.globalAlpha = 0.35;
  const l = Math.max(0, PAD - x0);
  const r = Math.min(width, PAD + duration * pxPerSec - x0);
  if (r > l) ctx.fillRect(l, Math.round(mid), r - l, 1);
  ctx.globalAlpha = 1;
};

// ---------------------------------------------------------------- audio clips

export type ClipWaveArgs = {
  x0: number;
  width: number;
  pxPerSec: number;
  /** Vertical extent of the wave inside the lane, px. */
  top: number;
  bottom: number;
  /** Timeline seconds the clip starts at, seconds into the sample it starts from, its length. */
  start: number;
  in: number;
  len: number;
  /** Peak amplitude of the sample's content, `rate` values a second. */
  peaks: Float32Array;
  rate: number;
  /** Everything that scales the clip at timeline time t: its gain and fades, the channel's fader,
   * broadband ducking. */
  gain: (t: number) => number;
  color: string;
};

/** A clip's waveform, mirrored, over the part of it that is in view. */
export const drawClipWave = (ctx: CanvasRenderingContext2D, a: ClipWaveArgs) => {
  const dpr = window.devicePixelRatio || 1;
  const left = PAD + a.start * a.pxPerSec - a.x0;
  const right = left + a.len * a.pxPerSec;
  const c0 = Math.max(0, Math.floor(left * dpr));
  const c1 = Math.min(Math.ceil(a.width * dpr), Math.ceil(right * dpr));
  if (c1 <= c0 || !a.peaks.length) return;
  const mid = (a.top + a.bottom) / 2;
  const amp = Math.max(1, (a.bottom - a.top) / 2 - 1);
  const colSec = 1 / (a.pxPerSec * dpr);
  const n = a.peaks.length;
  ctx.fillStyle = a.color;
  for (let c = c0; c < c1; c++) {
    const t = (a.x0 + c / dpr - PAD) / a.pxPerSec;
    const s0 = a.in + Math.max(0, t - a.start);
    let i0 = Math.floor(s0 * a.rate);
    let i1 = Math.ceil((s0 + colSec) * a.rate);
    if (i0 >= n) break;
    i0 = Math.max(0, i0);
    i1 = Math.min(n, Math.max(i0 + 1, i1));
    let peak = 0;
    for (let i = i0; i < i1; i++) if (a.peaks[i] > peak) peak = a.peaks[i];
    const h = Math.max(0.5 / dpr, Math.min(1, peak * a.gain(t)) * amp);
    ctx.fillRect(c / dpr, mid - h, 1 / dpr, h * 2);
  }
};

/** A clip being edited on the timeline, in seconds. */
export type ClipSpan = {start: number; in: number; out: number; fadeIn: number; fadeOut: number};

/** Pointer distance (px) within which a dragged edge snaps. */
export const SNAP_PX = 8;
/** Width (px) of the zone at each end of a clip that trims instead of moving. */
export const EDGE_PX = 6;
/** Narrowest clip (px) that shows fade handles. */
export const FADE_HANDLE_MIN_PX = 40;
/** Shortest clip, seconds. */
export const CLIP_MIN_S = 0.01;

/** Where a dragged edge may snap: the playhead, the beat cuts (0 among them), the edges of the
 * other clips. On equal distance the playhead wins, then a beat cut, then a clip edge. */
export type SnapTargets = {playhead: number | null; beats: readonly number[]; edges: readonly number[]};

/** `t` moved onto the nearest target within SNAP_PX (none with `free`), then onto the sample grid. */
export const snapEdge = (t: number, targets: SnapTargets, pxPerSec: number, free = false, rate = 48000): number => {
  let best = t;
  if (!free && pxPerSec > 0) {
    let bestPx = SNAP_PX + 1e-9;
    const consider = (x: number) => {
      const d = Math.abs(x - t) * pxPerSec;
      // Strictly nearer: an earlier group keeps a tie.
      if (d < bestPx) {
        bestPx = d;
        best = x;
      }
    };
    if (targets.playhead !== null) consider(targets.playhead);
    for (const b of targets.beats) consider(b);
    for (const e of targets.edges) consider(e);
  }
  return Math.round(Math.max(0, best) * rate) / rate;
};

/** Seconds on the sample grid (what the mix stores, without float noise from the arithmetic). */
const grid = (t: number) => Math.round(t * 48000) / 48000;
const onGrid = (c: ClipSpan): ClipSpan => ({start: grid(c.start), in: grid(c.in), out: grid(c.out), fadeIn: grid(c.fadeIn), fadeOut: grid(c.fadeOut)});

/** Fades kept inside the clip after its length changed. */
export const clampFades = (c: ClipSpan): ClipSpan => {
  const len = c.out - c.in;
  const fadeIn = Math.min(Math.max(0, c.fadeIn), len);
  return onGrid({...c, fadeIn, fadeOut: Math.min(Math.max(0, c.fadeOut), len - fadeIn)});
};

/** A clip moved by `dt` seconds, its start snapped. */
export const moveClip = (c: ClipSpan, dt: number, snap: (t: number) => number): ClipSpan => ({...c, start: snap(Math.max(0, c.start + dt))});

/** The left edge dragged by `dt`: the clip starts later in its sample and later on the timeline,
 * so the audio stays in place. */
export const trimLeft = (c: ClipSpan, dt: number, snap: (t: number) => number): ClipSpan => {
  const wanted = snap(c.start + dt) - c.start;
  const inN = Math.min(Math.max(c.in + wanted, 0, c.in - c.start), c.out - CLIP_MIN_S);
  return clampFades({...c, in: inN, start: c.start + (inN - c.in)});
};

/** The right edge dragged by `dt`, up to the end of the sample. */
export const trimRight = (c: ClipSpan, dt: number, duration: number, snap: (t: number) => number): ClipSpan => {
  const end = c.start + (c.out - c.in);
  const wanted = snap(end + dt) - end;
  const out = Math.min(Math.max(c.out + wanted, c.in + CLIP_MIN_S), duration);
  return clampFades({...c, out});
};

/** A fade handle dragged by `dt` (a fade-out handle moves left to lengthen the fade). */
export const dragFade = (c: ClipSpan, which: 'fadeIn' | 'fadeOut', dt: number): ClipSpan => {
  const len = c.out - c.in;
  if (which === 'fadeIn') return onGrid({...c, fadeIn: Math.min(Math.max(0, c.fadeIn + dt), len - c.fadeOut)});
  return onGrid({...c, fadeOut: Math.min(Math.max(0, c.fadeOut - dt), len - c.fadeIn)});
};

export type ClipGrip = 'move' | 'trim-left' | 'trim-right' | 'fade-in' | 'fade-out';

/** What a press at `x` px inside a clip `width` px wide grabs. Fade handles sit at the top corners
 * of a selected clip wide enough to show them, at the fades' ends. */
export const gripAt = (x: number, y: number, width: number, c: ClipSpan, pxPerSec: number, selected: boolean): ClipGrip => {
  if (selected && width >= FADE_HANDLE_MIN_PX && y <= 10) {
    const fi = c.fadeIn * pxPerSec;
    const fo = width - c.fadeOut * pxPerSec;
    if (Math.abs(x - fi) <= 5 && x > EDGE_PX / 2) return 'fade-in';
    if (Math.abs(x - fo) <= 5 && x < width - EDGE_PX / 2) return 'fade-out';
  }
  const edge = Math.min(EDGE_PX, width / 3);
  if (x <= edge) return 'trim-left';
  if (x >= width - edge) return 'trim-right';
  return 'move';
};
