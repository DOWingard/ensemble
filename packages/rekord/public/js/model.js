// Pure arrangement model, shared by the page and the server. A clip is a run of sample segments
// placed on a channel:
//   { id, trackId, start, segs: [{ file, offset, dur }] }   (times in seconds; file = sample path)
// A freshly dropped sample has one segment; splicing concatenates segment lists, so every edit is
// non-destructive and sample files are never rewritten. Functions return new arrays and keep the
// identity of every clip they did not change.

export const EPS = 1e-6;
export const TOUCH_EPS = 0.002; // clips closer than this count as touching (splice)
export const MIN_DUR = 0.01;

let idCounter = 0;
export const newId = () => `c${Date.now().toString(36)}${(idCounter++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export const clipDur = (c) => c.segs.reduce((s, g) => s + g.dur, 0);
export const clipEnd = (c) => c.start + clipDur(c);
export const overlaps = (a0, a1, b0, b1) => a0 < b1 - EPS && b0 < a1 - EPS;

/** Merge neighbouring segments that are contiguous in the same sample. */
export function mergeSegs(segs) {
  const out = [];
  for (const g of segs) {
    const p = out[out.length - 1];
    if (p && p.file === g.file && Math.abs(p.offset + p.dur - g.offset) < EPS) p.dur += g.dur;
    else out.push({ ...g });
  }
  return out;
}

/** The part of a segment list covering clip-local time [from, to). */
export function cutSegs(segs, from, to) {
  const out = [];
  let t = 0;
  for (const g of segs) {
    const a = Math.max(from, t);
    const b = Math.min(to, t + g.dur);
    if (b - a > EPS) out.push({ file: g.file, offset: g.offset + (a - t), dur: b - a });
    t += g.dur;
  }
  return out;
}

/** Split at absolute time t. Returns [left, right] or null if t is not strictly inside. */
export function splitClip(c, t) {
  const local = t - c.start;
  const d = clipDur(c);
  if (local < MIN_DUR || local > d - MIN_DUR) return null;
  return [
    { id: newId(), trackId: c.trackId, start: c.start, segs: cutSegs(c.segs, 0, local) },
    { id: newId(), trackId: c.trackId, start: t, segs: cutSegs(c.segs, local, d) },
  ];
}

/**
 * Join clips into one. Valid only if all are on one channel and form a chain in which each clip
 * ends where the next begins. Returns { clip } or { error }.
 */
export function spliceClips(clips) {
  if (clips.length < 2) return { error: 'Select at least two clips' };
  if (new Set(clips.map((c) => c.trackId)).size > 1) return { error: 'Clips must be on the same channel' };
  const sorted = [...clips].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i++) {
    if (Math.abs(clipEnd(sorted[i - 1]) - sorted[i].start) > TOUCH_EPS) return { error: 'Clips must all be touching' };
  }
  return {
    clip: { id: newId(), trackId: sorted[0].trackId, start: sorted[0].start, segs: mergeSegs(sorted.flatMap((c) => c.segs)) },
  };
}

/** How far the clip's left edge can extend into its first sample (absolute time). */
export const leftSourceLimit = (c) => c.start - c.segs[0].offset;

/** How far the clip's right edge can extend into its last sample. */
export function rightSourceLimit(c, sourceDur) {
  const g = c.segs[c.segs.length - 1];
  const total = sourceDur(g.file);
  return clipEnd(c) + (total == null ? 0 : Math.max(0, total - g.offset - g.dur));
}

/** Move the left edge to newStart (caller clamps to limits). */
export function trimLeft(c, newStart) {
  const delta = newStart - c.start;
  if (delta >= 0) return { ...c, start: newStart, segs: cutSegs(c.segs, delta, clipDur(c)) };
  const [first, ...rest] = c.segs;
  const ext = Math.min(-delta, first.offset);
  return { ...c, start: c.start - ext, segs: [{ ...first, offset: first.offset - ext, dur: first.dur + ext }, ...rest] };
}

/** Move the right edge to newEnd (caller clamps to limits). */
export function trimRight(c, newEnd) {
  const d = clipDur(c);
  const delta = newEnd - clipEnd(c);
  if (delta <= 0) return { ...c, segs: cutSegs(c.segs, 0, d + delta) };
  const segs = c.segs.map((g) => ({ ...g }));
  segs[segs.length - 1].dur += delta;
  return { ...c, segs };
}

/**
 * The channel `dTrack` lanes away from `trackId` in lane order, or null when that is outside the
 * channel list (or `trackId` is not in it).
 */
export function shiftTrack(trackId, dTrack, order) {
  const i = order.indexOf(trackId);
  const j = i + dTrack;
  return i < 0 || j < 0 || j >= order.length ? null : order[j];
}

/**
 * Find the smallest adjustment of a proposed group move that leaves no overlap with stationary
 * clips. `moving` holds original clips; `delta` (seconds) / `dTrack` (lanes) is the proposed
 * shift; `order` is the channel ids in lane order. Candidates are positions where some moving clip
 * butts against some stationary clip. Returns the resolved delta or null.
 */
export function resolveMove(moving, others, delta, dTrack, order) {
  const tracks = moving.map((m) => shiftTrack(m.trackId, dTrack, order));
  if (tracks.some((t) => t === null)) return null;
  const minStart = Math.min(...moving.map((m) => m.start));
  const valid = (d) => {
    if (minStart + d < -EPS) return false;
    for (let i = 0; i < moving.length; i++) {
      const m = moving[i];
      const s = m.start + d;
      const e = clipEnd(m) + d;
      for (const o of others) if (o.trackId === tracks[i] && overlaps(s, e, o.start, clipEnd(o))) return false;
    }
    return true;
  };
  if (valid(delta)) return delta;
  const cands = [-minStart];
  for (let i = 0; i < moving.length; i++) {
    const m = moving[i];
    for (const o of others) {
      if (o.trackId !== tracks[i]) continue;
      cands.push(clipEnd(o) - m.start, o.start - clipEnd(m));
    }
  }
  cands.sort((a, b) => Math.abs(a - delta) - Math.abs(b - delta));
  return cands.find(valid) ?? null;
}

/** Remove [s, e) from every clip on channel `trackId`, splitting clips that straddle it. */
export function carve(clips, trackId, s, e) {
  const out = [];
  for (const c of clips) {
    const ce = clipEnd(c);
    if (c.trackId !== trackId || !overlaps(s, e, c.start, ce)) {
      out.push(c);
      continue;
    }
    const d = clipDur(c);
    if (s - c.start >= MIN_DUR) out.push({ ...c, segs: cutSegs(c.segs, 0, s - c.start) });
    if (ce - e >= MIN_DUR) out.push({ id: newId(), trackId, start: e, segs: cutSegs(c.segs, e - c.start, d) });
  }
  return out;
}

/** Bounds a clip's edges can be trimmed to without overlapping its neighbours. */
export function neighbourBounds(c, clips) {
  let lo = 0;
  let hi = Infinity;
  for (const o of clips) {
    if (o.id === c.id || o.trackId !== c.trackId) continue;
    const oe = clipEnd(o);
    if (oe <= c.start + EPS) lo = Math.max(lo, oe);
    if (o.start >= clipEnd(c) - EPS) hi = Math.min(hi, o.start);
  }
  return { lo, hi };
}

/** The clips without those on channel `trackId` (a deleted channel takes its clips with it). */
export function removeTrack(clips, trackId) {
  const out = clips.filter((c) => c.trackId !== trackId);
  return out.length === clips.length ? clips : out;
}

/** How many clips play at least one segment of a file for which `gone(file)` is true. */
export function clipsUsing(clips, gone) {
  let n = 0;
  for (const c of clips) if (c.segs.some((g) => gone(g.file))) n++;
  return n;
}

/** Every sample path the clips play. */
export const filesOf = (clips) => new Set(clips.flatMap((c) => c.segs.map((g) => g.file)));

/**
 * Follow a sample move or rename: kind 'file' rewrites segments of `from` to `to`; kind 'dir'
 * rewrites every segment under folder `from` to the same place under `to`. Clips with no such
 * segment keep their identity; when none has one, the same array comes back.
 */
export function renameRefs(clips, from, to, kind) {
  const prefix = `${from}/`;
  const map = kind === 'dir' ? (f) => (f.startsWith(prefix) ? `${to}/${f.slice(prefix.length)}` : f) : (f) => (f === from ? to : f);
  let changed = false;
  const out = clips.map((c) => {
    if (!c.segs.some((g) => map(g.file) !== g.file)) return c;
    changed = true;
    return { ...c, segs: c.segs.map((g) => ({ ...g, file: map(g.file) })) };
  });
  return changed ? out : clips;
}

/**
 * Drop every segment whose file `gone(file)` names. Clips made only of such files disappear;
 * spliced clips keep their other segments at the same timeline positions, split into separate
 * clips wherever a removed segment leaves a gap. When nothing is dropped the same array comes back.
 */
export function removeFiles(clips, gone) {
  if (!clipsUsing(clips, gone)) return clips;
  const out = [];
  for (const c of clips) {
    if (!c.segs.some((g) => gone(g.file))) {
      out.push(c);
      continue;
    }
    let t = c.start;
    let run = null;
    for (const g of c.segs) {
      if (gone(g.file)) run = null;
      else if (run) run.segs.push({ ...g });
      else {
        run = { id: out.some((o) => o.id === c.id) ? newId() : c.id, trackId: c.trackId, start: t, segs: [{ ...g }] };
        out.push(run);
      }
      t += g.dur;
    }
  }
  return out;
}

/** Drop every segment that plays `file` (see removeFiles). */
export const removeFile = (clips, file) => removeFiles(clips, (f) => f === file);
