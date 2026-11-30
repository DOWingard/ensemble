// Rekord's project format, shared by the page and the server (DOM-free, no imports).
//
//   { version: 2,
//     tracks: [{ id, name, muted, gain, fx: { devices } }],   // >= 1; array order = lane order
//     clips:  [{ id, trackId, start, segs: [{ file, offset, dur }] }],
//     fx: { devices, open, target },                          // master chain; which rack shows
//     automix: { mode: 'pre' | 'post' },
//     armed, playhead, view: { pps, scrollX, scrollY, openFolders }, device, playAlong, exportDir }
//
// A channel's gain is linear in [0, 1]; 0 is minus infinity (the page shows dB). A segment's file
// is a sample path: POSIX, relative to the project's samples/ folder ("sfx/whoosh.wav").
// Effect devices are owned by the effects package and are opaque here.
//
// Only one version is read. A file of any other version opens as a new project (`ok: false`) and
// nothing converts it; the server refuses to write over such a file until it has been converted.

export const FORMAT_VERSION = 2;
export const TRACK_ID_RE = /^[a-z0-9_-]{1,40}$/i;
export const MAX_TRACK_NAME = 80;
export const DEFAULT_CHANNELS = 3;
export const DEFAULT_PPS = 60;

// ---------------------------------------------------------------- sample paths

/** What the user reads when a sample or folder name breaks the rules below. */
export const BAD_PATH_MESSAGE = 'Names cannot contain / or \\, start with a dot or a space, or end with a dot or a space';

export const MAX_SEGMENT = 100;
export const MAX_FOLDER_DEPTH = 8;
export const MAX_SAMPLE_PATH = 512;

/** Why `seg` cannot be one name of a sample path, or null when it can. */
export function segmentProblem(seg) {
  if (typeof seg !== 'string' || !seg) return 'a name is empty';
  if (seg.length > MAX_SEGMENT) return `a name is longer than ${MAX_SEGMENT} characters`;
  if (/[/\\\u0000-\u001f\u007f]/.test(seg)) return 'a name contains / or \\ or a control character';
  if (seg === '.' || seg === '..' || seg.startsWith('.')) return 'a name starts with a dot';
  if (seg.startsWith(' ') || seg.endsWith(' ')) return 'a name starts or ends with a space';
  if (seg.endsWith('.')) return 'a name ends with a dot';
  return null;
}

/**
 * Why `p` is not a valid sample path, or null when it is. `kind` 'file' needs a last name ending
 * in .wav; 'dir' accepts '' (the top level) only when `root` is true; 'any' is either (checked
 * before looking at the disk, which then says which it is).
 */
export function samplePathProblem(p, { kind = 'file', root = false } = {}) {
  if (typeof p !== 'string') return 'the path is not text';
  if (p === '') return kind === 'dir' && root ? null : 'the path is empty';
  if (p.length > MAX_SAMPLE_PATH) return `the path is longer than ${MAX_SAMPLE_PATH} characters`;
  const segs = p.split('/');
  for (const s of segs) {
    const why = segmentProblem(s);
    if (why) return why;
  }
  const folders = kind === 'dir' ? segs.length : segs.length - 1;
  if (folders > MAX_FOLDER_DEPTH) return `folders nest deeper than ${MAX_FOLDER_DEPTH} levels`;
  if (kind === 'file' && !/\.wav$/i.test(segs[segs.length - 1])) return 'a sample file name must end in .wav';
  return null;
}

/**
 * A sample file name from a file's original name: its base name without the extension, characters
 * a name cannot hold replaced by "_", spaces and dots trimmed, runs of spaces collapsed, at most 80
 * characters ("sample" when nothing is left), then ".wav".
 */
export function sanitiseName(original) {
  const base = String(original ?? '').split(/[/\\]/).pop();
  let name = base.replace(/^[\s.]+/, '');
  const dot = name.lastIndexOf('.');
  if (dot > 0) name = name.slice(0, dot);
  name = name
    .replace(/[\u0000-\u001f\u007f/\\]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[ .]+|[ .]+$/g, '')
    .slice(0, 80)
    .replace(/[ .]+$/, '');
  return `${name || 'sample'}.wav`;
}

export const isSamplePath = (p) => samplePathProblem(p, { kind: 'file' }) === null;
export const isFolderPath = (p, root = false) => samplePathProblem(p, { kind: 'dir', root }) === null;

// ---------------------------------------------------------------- defaults

export function defaultTracks() {
  return Array.from({ length: DEFAULT_CHANNELS }, (_, i) => ({ id: `t${i + 1}`, name: `Channel ${i + 1}`, muted: false, gain: 1, fx: { devices: [] } }));
}

/** A new project; also what a missing file or `null` means. */
export function defaultProject() {
  return {
    version: FORMAT_VERSION,
    tracks: defaultTracks(),
    clips: [],
    fx: { devices: [], open: true, target: 'master' },
    automix: { mode: 'post' },
    armed: 't1',
    playhead: 0,
    view: { pps: DEFAULT_PPS, scrollX: 0, scrollY: 0, openFolders: [] },
    device: null,
    playAlong: true,
    exportDir: null,
  };
}

let trackCounter = 0;
/** An id for a channel added by the user; unique within this page's lifetime and time-ordered. */
export const newTrackId = () => `t${Date.now().toString(36)}${(trackCounter++).toString(36)}`;

/** The smallest "Channel N" no channel is called yet. */
export function nextChannelName(tracks) {
  const names = new Set((Array.isArray(tracks) ? tracks : []).map((t) => t?.name));
  let n = 1;
  while (names.has(`Channel ${n}`)) n++;
  return `Channel ${n}`;
}

// ---------------------------------------------------------------- normalising

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/**
 * The channel list as the page and the content test use it. Not a non-empty array: the three
 * default channels. Per channel: a valid, unused id (else `t<i+1>`, made unique), a non-empty
 * name (else `Channel <i+1>`), `muted === true`, a finite gain clamped to [0, 1] (else 1), and the
 * device list (else empty).
 */
export function normalizeTracks(tracks) {
  if (!Array.isArray(tracks) || !tracks.length) return defaultTracks();
  const used = new Set();
  const unique = (base) => {
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}_${n}`;
    return id;
  };
  return tracks.map((t, i) => {
    const raw = typeof t?.id === 'string' && TRACK_ID_RE.test(t.id) && !used.has(t.id) ? t.id : unique(`t${i + 1}`);
    used.add(raw);
    const name = typeof t?.name === 'string' && t.name.trim() ? t.name.trim().slice(0, MAX_TRACK_NAME) : `Channel ${i + 1}`;
    return {
      id: raw,
      name,
      muted: t?.muted === true,
      gain: finite(t?.gain) ? clamp01(t.gain) : 1,
      fx: { devices: Array.isArray(t?.fx?.devices) ? [...t.fx.devices] : [] },
    };
  });
}

/** Why `seg` is not a playable segment, or null. */
function segProblem(g) {
  if (!g || typeof g !== 'object') return 'is not an object';
  const why = samplePathProblem(g.file, { kind: 'file' });
  if (why) return `.file is not a sample path (${why})`;
  if (!finite(g.offset) || g.offset < 0) return '.offset must be a number of seconds from 0';
  if (!finite(g.dur) || g.dur <= 0) return '.dur must be a positive number of seconds';
  return null;
}

/** Why `c` is not a clip on one of `trackIds`, or null. */
function clipProblem(c, trackIds) {
  if (!c || typeof c !== 'object') return 'is not an object';
  if (typeof c.id !== 'string' || !c.id) return '.id must be text';
  if (typeof c.trackId !== 'string' || !trackIds.has(c.trackId)) return '.trackId must name a channel of the project';
  if (!finite(c.start) || c.start < 0) return '.start must be a number of seconds from 0';
  if (!Array.isArray(c.segs) || !c.segs.length) return '.segs must be a non-empty list';
  for (let i = 0; i < c.segs.length; i++) {
    const why = segProblem(c.segs[i]);
    if (why) return `.segs[${i}]${why}`;
  }
  return null;
}

/**
 * The project the page works on, from what the server sent. `null` is a new project. A file of
 * another version gives a new project with `ok: false` (the page says so and keeps it out of the
 * working copy). Clips that are not valid or sit on an unknown channel are dropped and counted.
 * @returns {{ project: object, ok: boolean, droppedClips: number, version?: unknown }}
 */
export function normalizeProject(p) {
  if (p === null || p === undefined) return { project: defaultProject(), ok: true, droppedClips: 0 };
  if (typeof p !== 'object' || p.version !== FORMAT_VERSION) return { project: defaultProject(), ok: false, droppedClips: 0, version: p?.version };
  const tracks = normalizeTracks(p.tracks);
  const ids = new Set(tracks.map((t) => t.id));
  const rawClips = Array.isArray(p.clips) ? p.clips : [];
  const clips = rawClips.filter((c) => clipProblem(c, ids) === null);
  const view = p.view && typeof p.view === 'object' ? p.view : {};
  const project = {
    version: FORMAT_VERSION,
    tracks,
    clips,
    fx: {
      devices: Array.isArray(p.fx?.devices) ? [...p.fx.devices] : [],
      open: p.fx?.open !== false,
      target: typeof p.fx?.target === 'string' && ids.has(p.fx.target) ? p.fx.target : 'master',
    },
    automix: { mode: p.automix?.mode === 'pre' ? 'pre' : 'post' },
    armed: typeof p.armed === 'string' && ids.has(p.armed) ? p.armed : tracks[0].id,
    playhead: finite(p.playhead) && p.playhead > 0 ? p.playhead : 0,
    view: {
      pps: finite(view.pps) && view.pps > 0 ? view.pps : DEFAULT_PPS,
      scrollX: finite(view.scrollX) && view.scrollX > 0 ? view.scrollX : 0,
      scrollY: finite(view.scrollY) && view.scrollY > 0 ? view.scrollY : 0,
      openFolders: Array.isArray(view.openFolders) ? [...new Set(view.openFolders.filter((d) => isFolderPath(d)))] : [],
    },
    device: typeof p.device === 'string' && p.device ? p.device : null,
    playAlong: p.playAlong !== false,
    exportDir: typeof p.exportDir === 'string' && p.exportDir ? p.exportDir : null,
  };
  return { project, ok: true, droppedClips: rawClips.length - clips.length };
}

// ---------------------------------------------------------------- validating

/**
 * Why the server must refuse `p` as a working arrangement, as "<path> <problem>", or null when it
 * may be stored. Checks what makes the arrangement playable; the view, the input and the effect
 * devices themselves are opaque.
 */
export function validateProject(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return 'project must be an object';
  if (p.version !== FORMAT_VERSION) return `version must be ${FORMAT_VERSION}`;
  if (!Array.isArray(p.tracks) || !p.tracks.length) return 'tracks must be a non-empty list';
  const ids = new Set();
  for (let i = 0; i < p.tracks.length; i++) {
    const t = p.tracks[i];
    const at = `tracks[${i}]`;
    if (!t || typeof t !== 'object') return `${at} is not an object`;
    if (typeof t.id !== 'string' || !TRACK_ID_RE.test(t.id)) return `${at}.id must be 1-40 letters, digits, _ or -`;
    if (ids.has(t.id)) return `${at}.id repeats "${t.id}"`;
    ids.add(t.id);
    if (typeof t.name !== 'string' || !t.name.trim() || t.name.length > MAX_TRACK_NAME) return `${at}.name must be 1-${MAX_TRACK_NAME} characters`;
    if (typeof t.muted !== 'boolean') return `${at}.muted must be true or false`;
    if (!finite(t.gain) || t.gain < 0 || t.gain > 1) return `${at}.gain must be a number from 0 to 1`;
    if (!Array.isArray(t.fx?.devices)) return `${at}.fx.devices must be a list`;
  }
  if (!Array.isArray(p.clips)) return 'clips must be a list';
  for (let i = 0; i < p.clips.length; i++) {
    const why = clipProblem(p.clips[i], ids);
    if (why) return `clips[${i}]${why.startsWith('.') ? '' : ' '}${why}`;
  }
  if (!Array.isArray(p.fx?.devices)) return 'fx.devices must be a list';
  return null;
}

// ---------------------------------------------------------------- content

const sorted = (v) => {
  if (Array.isArray(v)) return v.map(sorted);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])]));
  return v;
};

/**
 * What of an arrangement is the project, as a string to compare: the channel list and order,
 * each channel's name, mute, gain and effects, the clips, and the master effects. The view, the
 * playhead, the armed channel, the rack shown, the Automix mode, the input and the export folder
 * are not part of it, so changing them never leaves a project unsaved.
 */
export function contentOf(p) {
  return JSON.stringify(
    sorted({
      tracks: normalizeTracks(p?.tracks).map((t) => ({ id: t.id, name: t.name, muted: t.muted, gain: t.gain, fx: t.fx.devices })),
      clips: Array.isArray(p?.clips) ? p.clips : [],
      fx: Array.isArray(p?.fx?.devices) ? p.fx.devices : [],
    }),
  );
}
