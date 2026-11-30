// Automix: the loudness of every channel, measured only where the channel has clips, and the fader
// gains that make all measured channels as loud as the quietest one:
//
//   L_i = gated integrated loudness (ITU-R BS.1770) of channel i before its fader,
//         before or after its effects (pre-FX / post-FX)
//   g_i = min_j L_j - L_i   dB, rounded to 0.1    (so g_i <= 0 and the quietest channel stays at 0 dB)
//
// Pure: no DOM and no Web Audio. The channel is rendered here block by block from the decoded
// samples (the same 3 ms fades the engine plays), run through the channel's chain with the effects
// package's offline strip (the same DSP the page plays, taken at its pre-fader tap) and pushed into
// its loudness meter. The meter class and the strip class are handed in.
//
// Empty space does not count. The regions a channel's clips cover are pushed back to back, joined
// with the meter's `gap()`; no silence is ever pushed between them, because zeros at a region's
// edges would make short sounds read too quiet. Silence inside a clip is dropped by the meter's
// gates. In post-FX mode the chain still runs through the time between regions (as silence, a few
// seconds at most), so each region meets the chain in the state a listener hears it in; that
// output is not measured.
import { logger } from './log.js';
import { clipEnd } from './model.js';
import { round1, dbToGain, gainToDb } from './mix.js';

const log = logger('automix');

/** De-click ramp at each end of every segment, seconds; the engine plays the same ramp. */
export const SEGMENT_FADE = 0.003;
/** Clips closer together than this are one region (clips that touch, or were split). Seconds. */
export const JOIN_GAP = 0.002;
/** The longest stretch between two regions that is run through a chain as silence. Seconds. */
export const SILENCE_RUN = 6;
/** Frames per processing block. */
export const BLOCK = 8192;
/** Milliseconds of work between two pauses that let the page breathe. */
export const SLICE_MS = 12;
/** Fader moves smaller than this, in dB, are no change: the channels are already level. */
export const LEVEL_EPS = 0.05;

const defaultPause = () => (typeof globalThis.scheduler?.yield === 'function' ? globalThis.scheduler.yield() : new Promise((resolve) => setTimeout(resolve, 0)));
const defaultNow = () => performance.now();

/**
 * The stretches [a, b) of the timeline, in seconds, that the clips of one channel cover: sorted,
 * with clips that touch (or overlap) joined into one.
 * @param {{start: number, segs: {dur: number}[]}[]} clips
 * @returns {{a: number, b: number}[]}
 */
export function intervalsOf(clips, joinGap = JOIN_GAP) {
  const spans = clips
    .map((c) => ({ a: c.start, b: clipEnd(c) }))
    .filter((s) => s.b > s.a)
    .sort((x, y) => x.a - y.a);
  const out = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last && s.a - last.b <= joinGap) last.b = Math.max(last.b, s.b);
    else out.push(s);
  }
  return out;
}

/**
 * What is processed to measure one channel, in order: its regions as frame ranges ('sound') and,
 * when a chain runs (`post`), the silence between them, capped at `silenceRun` seconds.
 * @returns {{ parts: ({kind: 'sound', from: number, frames: number} | {kind: 'silence', frames: number})[], frames: number, measured: number }}
 *   `frames` is everything processed, `measured` the frames that reach the meter.
 */
export function planOf(intervals, { post, sampleRate, silenceRun = SILENCE_RUN }) {
  const parts = [];
  const cap = Math.round(silenceRun * sampleRate);
  let frames = 0;
  let measured = 0;
  let end = null;
  for (const { a, b } of intervals) {
    const from = Math.round(a * sampleRate);
    const n = Math.round(b * sampleRate) - from;
    if (n <= 0) continue;
    if (post && end !== null) {
      const gap = Math.min(from - end, cap);
      if (gap > 0) {
        parts.push({ kind: 'silence', frames: gap });
        frames += gap;
      }
    }
    parts.push({ kind: 'sound', from, frames: n });
    frames += n;
    measured += n;
    end = from + n;
  }
  return { parts, frames, measured };
}

/**
 * The segments of a channel's clips as frame ranges of decoded audio, sorted by where they start.
 * A mono sample plays on both sides. Files `source` does not have are collected in `missing`.
 */
function segmentsOf(clips, source, sampleRate, missing) {
  const segs = [];
  const fadeFrames = Math.round(SEGMENT_FADE * sampleRate);
  for (const c of clips) {
    let t = c.start;
    for (const g of c.segs) {
      const start = Math.round(t * sampleRate);
      const frames = Math.round((t + g.dur) * sampleRate) - start;
      t += g.dur;
      if (frames <= 0) continue;
      const data = source(g.file);
      if (!data || !data.channels?.length) {
        missing.add(g.file);
        continue;
      }
      segs.push({
        start,
        end: start + frames,
        offset: Math.round(g.offset * sampleRate),
        fade: Math.min(fadeFrames, Math.floor(frames / 2)),
        l: data.channels[0],
        r: data.channels[1] ?? data.channels[0],
      });
    }
  }
  return segs.sort((x, y) => x.start - y.start);
}

/** Render timeline frames [f0, f0 + n) of the segments into l and r. `cursor.i` skips segments already behind. */
function fill(segs, cursor, f0, n, l, r) {
  l.fill(0, 0, n);
  r.fill(0, 0, n);
  const f1 = f0 + n;
  while (cursor.i < segs.length && segs[cursor.i].end <= f0) cursor.i++;
  for (let k = cursor.i; k < segs.length && segs[k].start < f1; k++) {
    const s = segs[k];
    const len = s.end - s.start;
    const fade = s.fade;
    const stop = Math.min(f1, s.end, s.start + (s.l.length - s.offset));
    for (let f = Math.max(f0, s.start); f < stop; f++) {
      const i = f - s.start;
      let gain = 1;
      if (i < fade) gain = i / fade;
      if (len - i < fade) gain = Math.min(gain, (len - i) / fade);
      l[f - f0] += s.l[s.offset + i] * gain;
      r[f - f0] += s.r[s.offset + i] * gain;
    }
  }
}

/**
 * Measure one channel: its clips' regions, before the fader, before (`post: false`) or after its
 * effects chain.
 * @param {{
 *   track: {id: string, fx: {devices: object[]}},
 *   clips: object[],                  the clips of this channel
 *   post: boolean,
 *   source: (file: string) => {channels: Float32Array[]} | null,   decoded audio at `sampleRate`
 *   Meter: new (sampleRate: number, channels: number) => {push(l: Float32Array, r: Float32Array, n: number): void, gap(): void, finish(): {integrated: number | null, blocks: number}},
 *   Strip: new (items: object[], sampleRate: number) => {delay: number, process(inL, inR, outL, outR, n, pre): number},
 *   sampleRate: number,
 *   signal?: AbortSignal,
 *   onFrames?: (framesDone: number) => void,   called before every pause and at the end
 *   pause?: () => Promise<unknown>, now?: () => number,
 * }} o
 * @returns {Promise<{ lufs: number | null, reason: string | null, frames: number, cancelled?: true }>}
 *   `reason` says why there is no level: 'no clips', 'no sound', 'under 0.4 s of sound' or 'samples missing'.
 */
export async function measureTrack({ track, clips, post, source, Meter, Strip, sampleRate, signal, onFrames, pause = defaultPause, now = defaultNow }) {
  if (!clips.length) return { lufs: null, reason: 'no clips', frames: 0 };
  const missing = new Set();
  const segs = segmentsOf(clips, source, sampleRate, missing);
  if (missing.size) log.warn('samples of a channel are not loaded; they are measured as silence', { track: track.id, files: [...missing].slice(0, 20), count: missing.size });
  if (!segs.length) return { lufs: null, reason: missing.size ? 'samples missing' : 'no sound', frames: 0 };

  const strip = post ? new Strip(track.fx.devices, sampleRate) : null;
  const delay = strip ? strip.delay : 0;
  const plan = planOf(intervalsOf(clips), { post, sampleRate });
  const meter = new Meter(sampleRate, 2);
  const l = new Float32Array(BLOCK);
  const r = new Float32Array(BLOCK);
  const outL = strip ? new Float32Array(BLOCK) : null;
  const outR = strip ? new Float32Array(BLOCK) : null;
  const pre = strip ? { l: new Float32Array(BLOCK), r: new Float32Array(BLOCK) } : null;

  // Where the regions lie in the processed stream. What leaves a chain belongs `delay` frames earlier.
  const ranges = [];
  let at = 0;
  for (const p of plan.parts) {
    if (p.kind === 'sound') ranges.push([at, at + p.frames]);
    at += p.frames;
  }
  let ri = 0;
  /** Push the frames of this block that lie inside a region; `pos` is the stream frame of its first sample. */
  const emit = (bl, br, pos, n) => {
    let i = 0;
    while (i < n && ri < ranges.length) {
      const [s, e] = ranges[ri];
      const p = pos + i;
      if (p >= e) {
        ri++;
        if (ri < ranges.length) meter.gap();
      } else if (p < s) i += Math.min(n - i, s - p);
      else {
        const take = Math.min(n - i, e - p);
        meter.push(i ? bl.subarray(i) : bl, i ? br.subarray(i) : br, take);
        i += take;
      }
    }
  };
  const run = (n, stream) => {
    if (!strip) return emit(l, r, stream, n);
    strip.process(l, r, outL, outR, n, pre);
    emit(pre.l, pre.r, stream - delay, n);
  };

  const cursor = { i: 0 };
  let stream = 0;
  let last = now();
  for (const part of plan.parts) {
    for (let done = 0; done < part.frames; ) {
      if (signal?.aborted) return { lufs: null, reason: null, frames: stream, cancelled: true };
      const n = Math.min(BLOCK, part.frames - done);
      if (part.kind === 'sound') fill(segs, cursor, part.from + done, n, l, r);
      else {
        l.fill(0, 0, n);
        r.fill(0, 0, n);
      }
      run(n, stream);
      stream += n;
      done += n;
      if (now() - last >= SLICE_MS) {
        onFrames?.(stream);
        await pause();
        last = now();
      }
    }
  }
  // What the chain still holds of the last region.
  for (let left = delay; left > 0; ) {
    const n = Math.min(BLOCK, left);
    l.fill(0, 0, n);
    r.fill(0, 0, n);
    run(n, stream);
    stream += n;
    left -= n;
  }
  onFrames?.(plan.frames);
  const res = meter.finish();
  const lufs = typeof res.integrated === 'number' && Number.isFinite(res.integrated) ? res.integrated : null;
  const reason = lufs !== null ? null : res.blocks === 0 ? 'under 0.4 s of sound' : missing.size ? 'samples missing' : 'no sound';
  return { lufs, reason, frames: plan.frames };
}

/**
 * The fader gains that level the measured channels to the quietest one.
 * @param {{id: string, lufs: number | null, reason?: string | null}[]} levels one entry per channel; `lufs` null = not measured
 * @param {Map<string, number>} current the channels' linear gains now
 * @returns {{ target: number | null, gains: Map<string, {db: number, gain: number}>, measured: string[], skipped: {id: string, reason: string}[], level: boolean }}
 *   With fewer than two measured channels there is nothing to level: `gains` is empty and
 *   `target` null. `level` is true when no fader would move by LEVEL_EPS dB or more.
 */
export function gainsFrom(levels, current = new Map()) {
  const ok = (v) => typeof v === 'number' && Number.isFinite(v);
  const measured = levels.filter((x) => ok(x.lufs));
  const out = {
    target: null,
    gains: new Map(),
    measured: measured.map((x) => x.id),
    skipped: levels.filter((x) => !ok(x.lufs)).map((x) => ({ id: x.id, reason: x.reason || 'no sound' })),
    level: false,
  };
  if (measured.length < 2) return out;
  const target = Math.min(...measured.map((x) => x.lufs));
  let moved = 0;
  for (const x of measured) {
    const db = Math.min(0, round1(target - x.lufs));
    out.gains.set(x.id, { db, gain: dbToGain(db) });
    const g = current.get(x.id);
    const was = ok(g) ? (g > 0 ? round1(gainToDb(g)) : -Infinity) : 0;
    moved = Math.max(moved, Math.abs(db - was));
  }
  out.target = target;
  out.level = moved < LEVEL_EPS;
  return out;
}

/**
 * Measure every channel, one after another, and work out the gains.
 * @param {{
 *   tracks: {id: string, name?: string, gain: number, fx: {devices: object[]}}[],
 *   clips: {trackId: string, start: number, segs: object[]}[],
 *   post: boolean,
 *   source: (file: string) => {channels: Float32Array[]} | null,
 *   Meter: Function, Strip: Function, sampleRate: number,
 *   signal?: AbortSignal,
 *   onProgress?: (p: {fraction: number, track: object, index: number, count: number}) => void,
 *   pause?: () => Promise<unknown>, now?: () => number,
 * }} o `index` of `count` numbers the channels that hold clips, from 1.
 * @returns {Promise<{ cancelled: boolean, levels: {id: string, lufs: number | null, reason: string | null}[] } & ReturnType<typeof gainsFrom>>}
 */
export async function runAutomix({ tracks, clips, post, source, Meter, Strip, sampleRate, signal, onProgress, pause = defaultPause, now = defaultNow }) {
  const t0 = now();
  const own = new Map(tracks.map((t) => [t.id, []]));
  for (const c of clips) own.get(c.trackId)?.push(c);
  const planned = new Map(tracks.map((t) => [t.id, planOf(intervalsOf(own.get(t.id)), { post, sampleRate }).frames]));
  const total = [...planned.values()].reduce((a, b) => a + b, 0);
  const count = tracks.filter((t) => own.get(t.id).length).length;
  const levels = [];
  let before = 0;
  let index = 0;
  for (const track of tracks) {
    const mine = own.get(track.id);
    if (!mine.length) {
      levels.push({ id: track.id, lufs: null, reason: 'no clips' });
      continue;
    }
    index++;
    const report = (frames) => onProgress?.({ fraction: total ? Math.min(1, (before + Math.min(frames, planned.get(track.id))) / total) : 1, track, index, count });
    report(0);
    const res = await measureTrack({ track, clips: mine, post, source, Meter, Strip, sampleRate, signal, onFrames: report, pause, now });
    if (res.cancelled) {
      log.info('automix measurement cancelled', { track: track.id, ms: Math.round(now() - t0) });
      return { cancelled: true, levels, ...gainsFrom([], new Map()) };
    }
    before += planned.get(track.id);
    levels.push({ id: track.id, lufs: res.lufs, reason: res.reason });
  }
  log.debug('automix measured', { mode: post ? 'post' : 'pre', levels, seconds: Math.round(total / sampleRate), ms: Math.round(now() - t0) });
  return { cancelled: false, levels, ...gainsFrom(levels, new Map(tracks.map((t) => [t.id, t.gain]))) };
}
