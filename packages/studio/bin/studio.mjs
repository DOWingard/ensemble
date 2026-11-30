#!/usr/bin/env node
// Video Studio CLI for the project agents (plain Node ESM, no dependencies). It talks to the
// running studio server's REST API: type/contract checks, PNG stills of the current scene source,
// the narration words of a beat with scene-local frames (for cue phrases), timeline placement,
// a project overview, contact sheets of several scenes, validation of an auto project's
// treatment and scene designs, and the Channelverse (the characters, props and sets a profile's
// videos share): looking it up, taking an entry into a project, describing one.
// Results are JSON on stdout; failures are JSON log lines on stderr, exit 1.
import fs from 'node:fs';
import path from 'node:path';

const USAGE = `Video Studio agent CLI

Usage: node studio.mjs <command> [args]

Commands
  info                                 project overview: beats, scenes, timeline, statuses
  words <sceneId> | --beat <n>         narration words of the scene's beat with scene-local frames
  check [--reach] [sceneId …]          type check, scene contract and literal cue phrases (all scenes by default;
                                       --reach: only the files those scenes import, not all of shared/)
  still <sceneId> <frame|1.5s> […] [<sceneId> <frame|1.5s> […] …]
                                       stills of the current source; prints the image paths (Read them).
                                       Several scenes in one call are rendered side by side: ask for
                                       everything you want to look at at once. A still is a draft
                                       render: positions, colours, shadows and timing are those of
                                       the video, card textures are a little softer
  place <sceneId> [--slot <n>]         put a scene into the timeline slot of its beat (or slot n)
  seam <sceneId> […] [--from <sceneId>]
                                       continuity across the cut INTO each scene: one PNG with the
                                       previous scene's last frame, this scene's frame 0 and a map of
                                       every pixel that changes (magenta), plus the changed share in %
  contact [sceneId …] [--at 0.15,0.5,0.9]
                                       one PNG contact sheet per 6 scenes (rows = scenes, frames at
                                       those fractions of each scene); prints the PNG paths (Read them)
  design-check [sNN …]                 validate treatment.json and design/sNN.json (all by default):
                                       schema, narration, cue phrases against the spoken words, registers
  promo-check <assetId>                Short/thumbnail asset (sh01, th02…): header, imports, TypeScript
  promo-still <assetId> <frame|1.5s> […]
                                       PNG stills of a promo asset as it is now (frames of the
                                       Short; thumbnails have only frame 0); prints the PNG paths
  promo-words <from> <to>              narration words between two project times (seconds) with
                                       their start/end in project seconds, for cutting Shorts
  verse search [words…] [--category <id>] [--stack <id>]
                                       the Channelverse (characters, props and sets every video of
                                       this profile may use): the entries the words are found in,
                                       most matched words first; no words lists them all.
                                       Categories: characters, props, sets
  verse show <id>                      one entry: what it is, its variants and version, the files
                                       it is made of and what they export
  verse use <id>                       in a project: copies the entry's files into the project as
                                       they are and prints their paths (not during a build)
  verse describe <id> [--category <id>] [--kind <kind>] [--description "…"]
                                       in the Channelverse folder only: say what an entry is; for
                                       a file just written this registers it and writes its page.
                                       Kinds: figure, crowd, prop, set, object3d
  help, --help                         this text

Frames are scene-local (0 = the cut into the scene); "1.5s" means seconds.
A project whose build is running looks the Channelverse up as it was when the build started.
Environment: STUDIO_URL (default http://127.0.0.1:5170), STUDIO_TOKEN (the request token, when
the server requires one), STUDIO_PROJECT_ID (default: "id" of ./project.json or the nearest
parent project.json). Output is JSON; exit code 1 on failure.`;

const BASE = (process.env.STUDIO_URL || 'http://127.0.0.1:5170').replace(/\/+$/, '');
const TOKEN = process.env.STUDIO_TOKEN || '';
const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SCENE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

class CliError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.extra = extra;
  }
}

const logLine = (level, message, extra = {}, error) => {
  const e = {timestamp: new Date().toISOString(), level, context: 'studio-cli', message, ...extra};
  if (error) {
    e.error = error.message ?? String(error);
    if (!(error instanceof CliError) && error.stack) e.stack = error.stack;
  }
  process.stderr.write(JSON.stringify(e) + '\n');
};
/** Pretty JSON, except that flat objects inside arrays stay on one line (word lists, stills,
 * diagnostics), which keeps the output short for agents reading it. */
const compact = (v, indent = '') => {
  const isFlat = (o) => o && typeof o === 'object' && !Array.isArray(o) && Object.values(o).every((x) => x === null || typeof x !== 'object');
  if (Array.isArray(v)) {
    if (!v.length) return '[]';
    const inner = indent + '  ';
    return `[\n${v.map((x) => inner + (isFlat(x) ? JSON.stringify(x) : compact(x, inner))).join(',\n')}\n${indent}]`;
  }
  if (v && typeof v === 'object') {
    const entries = Object.entries(v);
    if (!entries.length) return '{}';
    const inner = indent + '  ';
    return `{\n${entries.map(([k, x]) => `${inner}${JSON.stringify(k)}: ${compact(x, inner)}`).join(',\n')}\n${indent}}`;
  }
  return JSON.stringify(v) ?? 'null';
};
const out = (data) => process.stdout.write(compact(data) + '\n');

// ---------- project + HTTP ----------

const projectId = () => {
  const env = process.env.STUDIO_PROJECT_ID;
  if (env) {
    if (!PROJECT_ID_RE.test(env)) throw new CliError(`STUDIO_PROJECT_ID "${env}" is not a valid project id`);
    return env;
  }
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    const file = path.join(dir, 'project.json');
    if (fs.existsSync(file)) {
      let id;
      try {
        id = JSON.parse(fs.readFileSync(file, 'utf8')).id;
      } catch (e) {
        throw new CliError(`${file} is not valid JSON: ${e.message}`);
      }
      if (typeof id !== 'string' || !PROJECT_ID_RE.test(id)) throw new CliError(`${file} has no valid "id"`);
      return id;
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  throw new CliError('no project: set STUDIO_PROJECT_ID or run inside a project folder (one with project.json)');
};

const UNREACHABLE = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);

const api = async (method, route, body, timeoutMs = 30_000) => {
  const url = `${BASE}/api${route}`;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {...(TOKEN ? {'x-ensemble-token': TOKEN} : {}), ...(body === undefined ? {} : {'content-type': 'application/json'})},
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (e.name === 'TimeoutError') throw new CliError(`the studio did not answer within ${Math.round(timeoutMs / 1000)} s: ${method} ${route}`, {url});
    const code = e.cause?.code ?? e.code;
    if (UNREACHABLE.has(code))
      throw new CliError(`the studio server is not running or not reachable at ${BASE} (${code}). Start it with "npm start" in the studio folder, or set STUDIO_URL.`, {url, code});
    throw new CliError(`request failed: ${method} ${route}: ${e.message}`, {url, code});
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg = data && typeof data === 'object' && data.error ? data.error : String(text).slice(0, 300);
    throw new CliError(`${method} ${route} failed (${res.status}): ${msg}`, {status: res.status, url});
  }
  return data;
};

const getView = (id) => api('GET', `/projects/${id}`);
const getTimings = async (id) => {
  try {
    return await api('GET', `/projects/${id}/timings`);
  } catch (e) {
    if (e instanceof CliError && e.extra.status === 404) return null;
    throw e;
  }
};

// ---------- timing (same maths as the stack's voiceTimeline and useScene) ----------
// The frames are the ones stored with the timings (the frame grid) when they were stored for this
// frame rate and tile the video; otherwise they follow from the seconds.

const whole = (v) => typeof v === 'number' && Number.isInteger(v);
/** True when the frame grid stored in `t` was made for `fps` and is consistent (the stack's rules). */
const hasStoredGrid = (t, fps) => {
  const g = t.grid;
  if (!g || typeof g !== 'object' || g.fps !== fps || !(fps > 0) || !t.beats.length) return false;
  let at = 0;
  for (const b of t.beats) {
    if (!whole(b.from) || !whole(b.frames) || b.from !== at || b.frames < 1) return false;
    at += b.frames;
  }
  if (g.total !== at) return false;
  const last = new Array(t.beats.length).fill(0);
  for (const w of t.words ?? []) {
    if (!whole(w.beat) || w.beat < 0 || w.beat >= t.beats.length || !whole(w.frame) || !whole(w.endFrame)) return false;
    if (w.frame < 0 || w.endFrame < w.frame || w.endFrame > t.beats[w.beat].frames || w.frame < last[w.beat]) return false;
    last[w.beat] = w.frame;
  }
  return true;
};

const beatSlots = (t, fps, tail = 0.6) => {
  const b = t.beats;
  if (!b.length) return [];
  if (hasStoredGrid(t, fps)) return b.map((x, i) => ({beat: i, start: x.from / fps, frames: x.frames, text: x.text}));
  const cuts = [0, ...b.slice(1).map((x, i) => (b[i].end + x.start) / 2), Math.max(t.audio.duration, b[b.length - 1].end) + tail];
  const frameAt = cuts.map((c) => Math.round(c * fps));
  return b.map((x, i) => ({beat: i, start: frameAt[i] / fps, frames: frameAt[i + 1] - frameAt[i], text: x.text}));
};

/** Scene-local frames of the words of a beat: {frame, endFrame, word, text}. */
const beatWords = (t, fps, beat) => {
  const ws = (t.words ?? []).filter((w) => w.beat === beat);
  if (hasStoredGrid(t, fps)) return ws.map((w) => ({frame: w.frame, endFrame: w.endFrame, word: w.word, text: w.text}));
  const slot = beatSlots(t, fps)[beat];
  if (!slot) return [];
  return ws.map((w) => ({frame: Math.round((w.start - slot.start) * fps), endFrame: Math.round((w.end - slot.start) * fps), word: w.word, text: w.text}));
};

const cueTokens = (phrase) =>
  phrase
    .toLowerCase()
    .replace(/[’']/g, '')
    .split(/[\s-]+/)
    .map((w) => w.replace(/[^a-z0-9]/g, ''))
    .filter(Boolean);
const findRun = (hay, needle) => {
  if (!needle.length) return -1;
  for (let i = 0; i + needle.length <= hay.length; i++) if (needle.every((w, k) => hay[i + k] === w)) return i;
  return -1;
};

// The rules of the studio's scene-header parser (shared/sceneHeader.ts), which this dependency-free
// script cannot import; a studio test keeps the two in step. null for a missing or invalid header.
// The stack name is not checked against the registry here: the server's contract check reports an
// unknown one, and a header without one is on the default stack.
const parseHeader = (src) => {
  const first = src.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0]?.trim() ?? '';
  const m = first.match(/^\/\/\s*@scene\b(.*)$/);
  if (!m) return null;
  const attrs = new Map();
  for (const a of m[1].matchAll(/([A-Za-z][\w-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s"]+))/g)) attrs.set(a[1], a[2] !== undefined ? a[2].replace(/\\(.)/g, '$1') : a[3]);
  if ([...attrs.keys()].some((k) => !['beat', 'title', 'stack', 'frameless'].includes(k))) return null;
  const beat = attrs.get('beat');
  const title = attrs.get('title')?.trim();
  const frameless = attrs.get('frameless');
  if (beat === undefined || !/^\d+$/.test(beat) || !title || (frameless !== undefined && frameless !== 'true' && frameless !== 'false')) return null;
  return {beat: Number.parseInt(beat, 10), title: title.slice(0, 200), frameless: frameless === 'true', stack: attrs.get('stack') ?? 'math'};
};

/** The scene's beat: from the library, else from the scene file header (not yet synced). */
const sceneBeat = (view, sceneId) => {
  const meta = view.project.scenes.find((s) => s.id === sceneId);
  if (meta) return meta.beat;
  const file = path.join(view.dir, 'scenes', `${sceneId}.tsx`);
  if (fs.existsSync(file)) {
    const h = parseHeader(fs.readFileSync(file, 'utf8'));
    if (h) return h.beat;
    throw new CliError(`scenes/${sceneId}.tsx has no valid header on line 1 (// @scene beat=<n> title="…")`);
  }
  throw new CliError(`scene "${sceneId}" not found (no scenes/${sceneId}.tsx); see "info" for the scene ids`);
};

const requireSceneId = (id, cmd) => {
  if (!id) throw new CliError(`${cmd}: missing <sceneId>`);
  const clean = id.replace(/^scenes\//, '').replace(/\.tsx$/, '');
  if (!SCENE_ID_RE.test(clean)) throw new CliError(`${cmd}: "${id}" is not a valid scene id (lowercase letters, digits, dashes)`);
  return clean;
};

// ---------- literal cue phrase check (cue('…') must be words of the scene's own beat) ----------

const CUE_CALL = /\b(cue|at)\(\s*(['"`])((?:\\.|(?!\2)[^\\])*)\2/g;
const cueDiagnostics = (dir, sceneIds, timings) => {
  const diags = [];
  for (const id of sceneIds) {
    const rel = `scenes/${id}.tsx`;
    const file = path.join(dir, rel);
    if (!fs.existsSync(file)) continue;
    const src = fs.readFileSync(file, 'utf8');
    const h = parseHeader(src);
    if (!h) continue;
    const words = timings.words.filter((w) => w.beat === h.beat).map((w) => w.word);
    if (!words.length) {
      diags.push({file: rel, line: 1, col: 1, sceneId: id, message: `beat ${h.beat} does not exist (the recording has ${timings.beats.length} beats, 0–${timings.beats.length - 1})`});
      continue;
    }
    for (const m of src.matchAll(CUE_CALL)) {
      if (m[2] === '`' && m[3].includes('${')) continue;
      if (findRun(words, cueTokens(m[3])) >= 0) continue;
      const before = src.slice(0, m.index);
      const line = before.split('\n').length;
      const col = m.index - before.lastIndexOf('\n');
      diags.push({
        file: rel,
        line,
        col,
        sceneId: id,
        message: `${m[1]}("${m[3]}"): these words are not spoken in beat ${h.beat}; it would throw at render time. Use consecutive words from "words ${id}".`,
      });
    }
  }
  return diags;
};

// ---------- commands ----------

const cmdInfo = async () => {
  const id = projectId();
  const [view, timings] = await Promise.all([getView(id), getTimings(id)]);
  const p = view.project;
  const slots = timings ? beatSlots(timings, p.fps) : [];
  const placedAt = new Map((p.timeline?.slots ?? []).map((s, i) => [s.sceneId, i]));
  out({
    project: {id: p.id, name: p.name, dir: view.dir, fps: p.fps, width: p.width, height: p.height, duration: p.audio?.duration ?? null, totalFrames: view.totalFrames},
    build: p.build,
    beats: slots.map((s) => ({beat: s.beat, startSeconds: Math.round(s.start * 1000) / 1000, frames: s.frames, seconds: Math.round((s.frames / p.fps) * 100) / 100, text: s.text})),
    timeline: view.clips.map((c) => ({slot: c.slot, beat: c.beat, sceneId: c.sceneId, from: c.from, frames: c.frames})),
    scenes: p.scenes.map((s) => {
      const rt = view.runtime?.[s.id];
      return {
        id: s.id,
        title: s.title,
        beat: s.beat,
        file: s.file,
        frameless: !!s.frameless,
        slot: placedAt.has(s.id) ? placedAt.get(s.id) : null,
        status: rt?.status ?? 'idle',
        ...(rt?.error ? {error: rt.error} : {}),
        ...(rt?.render ? {renderFresh: rt.render.fresh} : {}),
      };
    }),
    agent: view.agent,
    ...(timings ? {} : {note: 'no voice timings yet (the build has not aligned the narration)'}),
  });
};

const cmdWords = async (args) => {
  const id = projectId();
  const [view, timings] = await Promise.all([getView(id), getTimings(id)]);
  if (!timings) throw new CliError('no voice timings yet: the narration has not been aligned (build still running?)');
  let sceneId = null;
  let beat;
  const bi = args.indexOf('--beat');
  if (bi >= 0) {
    beat = Number(args[bi + 1]);
    if (!Number.isInteger(beat)) throw new CliError('words: --beat needs an integer');
  } else {
    sceneId = requireSceneId(args[0], 'words');
    beat = sceneBeat(view, sceneId);
  }
  const fps = view.project.fps;
  const slot = beatSlots(timings, fps)[beat];
  if (!slot) throw new CliError(`beat ${beat} does not exist (the recording has ${timings.beats.length} beats, 0–${timings.beats.length - 1})`);
  out({
    ...(sceneId ? {sceneId} : {}),
    beat,
    fps,
    frames: slot.frames,
    text: slot.text,
    words: beatWords(timings, fps, beat),
  });
};

const cmdCheck = async (args) => {
  const id = projectId();
  const reach = args.includes('--reach');
  const sceneIds = args.filter((a) => a !== '--reach').map((a) => requireSceneId(a, 'check'));
  if (reach && !sceneIds.length) throw new CliError('check --reach needs scene ids: it checks only what those scenes import');
  const result = await api('POST', `/projects/${id}/check`, sceneIds.length ? {sceneIds, ...(reach ? {reach} : {})} : {}, 5 * 60_000);
  let cue = [];
  try {
    const [view, timings] = await Promise.all([getView(id), getTimings(id)]);
    if (timings) {
      const ids = sceneIds.length
        ? sceneIds
        : fs.existsSync(path.join(view.dir, 'scenes'))
          ? fs.readdirSync(path.join(view.dir, 'scenes')).filter((f) => f.endsWith('.tsx')).map((f) => f.slice(0, -4))
          : [];
      cue = cueDiagnostics(view.dir, ids, timings);
    }
  } catch (e) {
    logLine('warn', 'cue phrase check skipped', {}, e);
  }
  const diagnostics = [...(result?.diagnostics ?? []), ...cue];
  const ok = !!result?.ok && cue.length === 0;
  out({ok, diagnostics});
  return ok ? 0 : 1;
};

/** How long a render request may take. It stays under the ten minutes after which an agent's
 * shell moves a command to the background, where its output is never read. */
const RENDER_WAIT_MS = 8 * 60_000;

const parseFrame = (s, fps) => {
  const m = String(s).trim().match(/^(\d+(?:\.\d+)?)\s*(s|f)?$/i);
  if (!m) throw new CliError(`still: "${s}" is not a frame (120) or a time in seconds (1.5s)`);
  const v = Number(m[1]);
  if (m[2]?.toLowerCase() === 's') return Math.round(v * fps);
  if (!Number.isInteger(v)) throw new CliError(`still: frame "${s}" must be a whole number (or add "s" for seconds)`);
  return v;
};

/** True for a token that names a frame (120) or a time (1.5s), not a scene. */
const isFrameSpec = (s) => /^\d+(?:\.\d+)?\s*(?:s|f)?$/i.test(String(s).trim());

/** `still s09 0 300 s10 0 200`: the frames after a scene id belong to that scene; any token that
 * is no frame starts the next scene. */
const stillGroups = (args) => {
  const groups = [];
  for (const [i, a] of args.entries()) {
    if (i > 0 && isFrameSpec(a)) groups[groups.length - 1].specs.push(a);
    else groups.push({sceneId: requireSceneId(a, 'still'), specs: []});
  }
  if (!groups.length) throw new CliError('still: give a scene and at least one frame (120) or time (1.5s), e.g. still s07 0 2.5s 400');
  const empty = groups.filter((g) => !g.specs.length).map((g) => g.sceneId);
  if (empty.length) throw new CliError(`still: give at least one frame (120) or time (1.5s) for ${empty.join(', ')}`);
  return groups;
};

const cmdStill = async (args) => {
  const id = projectId();
  const groups = stillGroups(args);
  const [view, timings] = await Promise.all([getView(id), getTimings(id)]);
  const fps = view.project.fps;
  const slots = timings ? beatSlots(timings, fps) : [];
  const shots = [];
  const slotOf = new Map();
  for (const g of groups) {
    const slot = slots[sceneBeat(view, g.sceneId)] ?? null;
    slotOf.set(g.sceneId, slot);
    const frames = [...new Set(g.specs.map((s) => parseFrame(s, fps)))];
    if (slot) {
      const max = slot.frames + fps; // the clip carries a 1 s tail handle after the cut
      const bad = frames.filter((f) => f < 0 || f >= max);
      if (bad.length) throw new CliError(`still: frame(s) ${bad.join(', ')} outside scene ${g.sceneId} (0–${slot.frames - 1}; the scene is ${slot.frames} frames at ${fps} fps)`);
    }
    for (const frame of frames) shots.push({sceneId: g.sceneId, frame});
  }
  // One request for every scene and frame: the server bundles them together, mounts each scene
  // once and renders scenes side by side.
  const r = await api('POST', `/projects/${id}/stills`, {shots, quality: 'draft'}, RENDER_WAIT_MS);
  const stills = r.stills.map((s) => {
    const slot = slotOf.get(s.sceneId);
    const base = {sceneId: s.sceneId, frame: s.frame, seconds: Math.round((s.frame / fps) * 1000) / 1000};
    if (s.error) {
      logLine('error', 'still failed', {sceneId: s.sceneId, frame: s.frame, error: s.error});
      return {...base, error: s.error};
    }
    return {...base, path: s.path, ...(slot && s.frame >= slot.frames ? {note: 'after the cut (tail handle)'} : {})};
  });
  const only = groups.length === 1 ? groups[0].sceneId : null;
  out({...(only ? {sceneId: only, ...(slotOf.get(only) ? {frames: slotOf.get(only).frames} : {})} : {}), fps, stills});
  return stills.some((s) => s.error) ? 1 : 0;
};

const cmdPlace = async (args) => {
  const id = projectId();
  const sceneId = requireSceneId(args[0], 'place');
  const view = await getView(id);
  const beat = sceneBeat(view, sceneId);
  const si = args.indexOf('--slot');
  const slots = view.project.timeline?.slots ?? [];
  const slot = si >= 0 ? Number(args[si + 1]) : slots.findIndex((s) => s.beat === beat);
  if (!Number.isInteger(slot) || slot < 0) throw new CliError(si >= 0 ? 'place: --slot needs a non-negative integer' : `place: no timeline slot for beat ${beat}`);
  const next = await api('PUT', `/projects/${id}/timeline/slots/${slot}`, {sceneId});
  const placed = next?.project?.timeline?.slots?.[slot];
  out({placed: sceneId, slot, beat, timeline: (next?.project?.timeline?.slots ?? []).map((s, i) => ({slot: i, beat: s.beat, sceneId: s.sceneId})), ok: placed?.sceneId === sceneId});
};

const cmdDesignCheck = async (args) => {
  const id = projectId();
  const scenes = args.map((a) => {
    const m = /^s?(\d{1,3})$/.exec(a);
    if (!m || Number(m[1]) < 1) throw new CliError(`design-check: "${a}" is not a scene like s03`);
    return Number(m[1]);
  });
  const r = await api('POST', `/projects/${id}/review/check`, scenes.length ? {scenes} : {}, 60_000);
  out({ok: r.ok, problems: r.problems});
  return r.ok ? 0 : 1;
};

/** The scene that cuts into `sceneId`: the timeline's scene for the previous beat, else the build's
 * canonical id for that beat when its file exists. */
const previousScene = (view, sceneId) => {
  const beat = sceneBeat(view, sceneId);
  if (beat <= 0) throw new CliError(`seam: ${sceneId} is on the first beat; no scene cuts into it`);
  const slot = (view.project.timeline?.slots ?? []).find((s) => s.beat === beat - 1 && s.sceneId);
  if (slot) return slot.sceneId;
  const canonical = `s${String(beat).padStart(2, '0')}`;
  if (fs.existsSync(path.join(view.dir, 'scenes', `${canonical}.tsx`))) return canonical;
  throw new CliError(`seam: no scene for beat ${beat - 1} (the one before ${sceneId}); pass --from <sceneId>`);
};

const cmdSeam = async (args) => {
  const id = projectId();
  const fi = args.indexOf('--from');
  const from = fi >= 0 ? requireSceneId(args[fi + 1], 'seam --from') : null;
  const ids = args.filter((_, i) => fi < 0 || (i !== fi && i !== fi + 1)).map((a) => requireSceneId(a, 'seam'));
  if (!ids.length) throw new CliError('seam: give the scene whose incoming cut to check, e.g. seam s07');
  if (from && ids.length > 1) throw new CliError('seam: --from works with one scene only');
  const view = await getView(id);
  const pairs = ids.map((to) => ({from: from ?? previousScene(view, to), to}));
  const r = await api('POST', `/projects/${id}/seams`, {pairs}, RENDER_WAIT_MS);
  const seams = r.seams.map((s) => ('error' in s ? {from: s.from, to: s.to, error: s.error} : {from: s.from, fromFrame: s.fromFrame, to: s.to, changedPct: s.changedPct, path: s.path}));
  out({
    seams,
    note: 'Read each PNG. Top: the outgoing last frame and the incoming frame 0. Bottom: magenta = pixels that change at the cut. Inside an act, anything magenta that the design does not change on purpose is a continuity break. Thin magenta outlines around living figures are their idle motion and are fine.',
  });
  return seams.some((s) => s.error) ? 1 : 0;
};

const cmdContact = async (args) => {
  const id = projectId();
  const ai = args.indexOf('--at');
  const at = ai >= 0 ? String(args[ai + 1] ?? '').split(',').map(Number) : [0.15, 0.5, 0.9];
  if (!at.length || at.some((f) => !(f >= 0 && f <= 1))) throw new CliError('contact: --at takes comma-separated fractions between 0 and 1, e.g. 0.1,0.5,0.9');
  const rest = args.filter((_, i) => ai < 0 || (i !== ai && i !== ai + 1));
  const [view, timings] = await Promise.all([getView(id), getTimings(id)]);
  if (!timings) throw new CliError('contact: no voice timings yet');
  const fps = view.project.fps;
  const slots = beatSlots(timings, fps);
  const ids = rest.length ? rest.map((a) => requireSceneId(a, 'contact')) : view.project.timeline.slots.map((s) => s.sceneId).filter(Boolean);
  if (!ids.length) throw new CliError('contact: no scenes given and none placed on the timeline');
  const rows = ids.map((sceneId) => {
    const slot = slots[sceneBeat(view, sceneId)];
    const frames = slot ? [...new Set(at.map((f) => Math.min(slot.frames - 1, Math.round(slot.frames * f))))] : [0];
    return {sceneId, frames};
  });
  const r = await api('POST', `/projects/${id}/contact`, {rows}, RENDER_WAIT_MS);
  out({sheets: r.sheets.map((s) => ({path: s.path, scenes: s.scenes.join(' ')})), rows: rows.map((x) => ({sceneId: x.sceneId, frames: x.frames.join(' ')}))});
  return 0;
};

// ---------- promo assets (Assets tab) ----------

const ASSET_ID_RE = /^(sh|th)[0-9]{2,4}$/;
const requireAssetId = (raw, cmd) => {
  const m = String(raw ?? '').match(/(?:^|\/)((?:sh|th)[0-9]{2,4})(?:\/|$)/);
  const id = m ? m[1] : String(raw ?? '');
  if (!ASSET_ID_RE.test(id)) throw new CliError(`${cmd}: "${raw ?? ''}" is not an asset id (sh01… for Shorts, th01… for thumbnails)`);
  return id;
};

const cmdPromoCheck = async (args) => {
  const id = projectId();
  const asset = requireAssetId(args[0], 'promo-check');
  const r = await api('POST', `/projects/${id}/promo/check`, {asset}, 5 * 60_000);
  out({asset, ok: r.ok, diagnostics: r.diagnostics});
  return r.ok ? 0 : 1;
};

const cmdPromoStill = async (args) => {
  const id = projectId();
  const asset = requireAssetId(args[0], 'promo-still');
  const specs = args.slice(1);
  if (!specs.length) throw new CliError('promo-still: give at least one frame (120) or time (1.5s); thumbnails: 0');
  const view = await getView(id);
  const frames = specs.map((s) => parseFrame(s, view.project.fps));
  const r = await api('POST', `/projects/${id}/promo/stills`, {asset, frames}, 20 * 60_000);
  out({asset, fps: r.fps, stills: r.stills.map((s) => ({frame: s.frame, seconds: Math.round((s.frame / r.fps) * 1000) / 1000, ...(s.path ? {path: s.path} : {error: s.error})}))});
  return r.stills.some((s) => s.error) ? 1 : 0;
};

const cmdPromoWords = async (args) => {
  const id = projectId();
  const from = Number(args[0]);
  const to = Number(args[1]);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw new CliError('promo-words: give two project times in seconds, <from> <to> (to > from)');
  const timings = await getTimings(id);
  if (!timings) throw new CliError('promo-words: no voice timings yet');
  const words = timings.words.filter((w) => w.end > from && w.start < to);
  const r3 = (n) => Math.round(n * 1000) / 1000;
  const rows = words.map((w, i) => ({text: w.text, start: r3(w.start), end: r3(w.end), beat: w.beat, ...(i + 1 < words.length && words[i + 1].start - w.end >= 0.25 ? {pauseAfter: r3(words[i + 1].start - w.end)} : {})}));
  out({from, to, words: rows, note: 'Times are project seconds. Start a Short just before a word that begins a sentence and end just after a word followed by a pause (pauseAfter).'});
  return 0;
};

// ---------- the Channelverse ----------

const VERSE_ENTRY_RE = /^[a-z][a-zA-Z0-9-]{0,31}$/;

/** Splits `args` into the values of the named flags and what is left. */
const splitFlags = (args, names, cmd) => {
  const flags = {};
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (!names.includes(args[i])) {
      if (args[i].startsWith('--')) throw new CliError(`${cmd}: unknown option ${args[i]} (known: ${names.join(', ')})`);
      rest.push(args[i]);
      continue;
    }
    const v = args[i + 1];
    if (v === undefined || names.includes(v)) throw new CliError(`${cmd}: ${args[i]} needs a value`);
    flags[args[i].slice(2)] = v;
    i++;
  }
  return {flags, rest};
};

const requireEntryId = (v, cmd) => {
  if (!v || !VERSE_ENTRY_RE.test(v)) throw new CliError(`${cmd}: needs the id of a Channelverse entry (e.g. "founder")`);
  return v;
};

const cmdVerse = async (args) => {
  const [sub, ...rest] = args;
  // Every lookup says which project asks: a building project is answered from the copy of the
  // Channelverse its build started with.
  const q = `project=${encodeURIComponent(projectId())}`;
  switch (sub) {
    case 'search': {
      // A flag the command does not know, or a value the server refuses, ends with exit code 2:
      // the search itself did not run, which is not the same as finding nothing.
      let parsed;
      try {
        parsed = splitFlags(rest, ['--category', '--stack'], 'verse search');
      } catch (e) {
        if (!(e instanceof CliError)) throw e;
        logLine('error', e.message);
        return 2;
      }
      const {flags, rest: words} = parsed;
      const text = words.join(' ').trim();
      const filter = `${flags.category ? `&category=${encodeURIComponent(flags.category)}` : ''}${flags.stack ? `&stack=${encodeURIComponent(flags.stack)}` : ''}`;
      let r;
      try {
        r = await api('GET', `/verse/search?${q}&q=${encodeURIComponent(text)}${filter}`);
      } catch (e) {
        if (!(e instanceof CliError) || e.extra.status !== 400 || !Object.keys(flags).length) throw e;
        logLine('error', `verse search: ${e.message}`, e.extra);
        return 2;
      }
      out({
        query: text,
        ...(flags.category ? {category: flags.category} : {}),
        ...(flags.stack ? {stack: flags.stack} : {}),
        hits: r.hits.map((h) => h.line),
        ...(r.hits.length ? {} : {note: 'nothing in the Channelverse matches: what you need is new, under an id of your own'}),
      });
      return 0;
    }
    case 'show': {
      const id = requireEntryId(rest[0], 'verse show');
      const r = await api('GET', `/verse/entries/${id}?${q}`);
      const e = r.entry;
      out({
        id: e.id,
        category: e.category,
        stack: e.stack,
        ...(e.kind ? {kind: e.kind} : {}),
        variants: e.variants,
        description: e.description,
        status: e.missing ? 'files missing' : e.status,
        version: e.version,
        ...(e.place ? {extent: e.place.extent, anchors: e.place.anchors} : {}),
        ...(e.marks ? {marks: e.marks} : {}),
        ...(e.cams ? {cams: e.cams} : {}),
        files: r.files,
      });
      return 0;
    }
    case 'use': {
      const id = requireEntryId(rest[0], 'verse use');
      const r = await api('POST', `/verse/entries/${id}/use?${q}`, {});
      out({...r, note: r.written.length ? 'copied into this project as it is: import it from these files and use it unchanged' : 'this project already holds it as it is'});
      return 0;
    }
    case 'describe': {
      const {flags, rest: ids} = splitFlags(rest, ['--category', '--kind', '--description'], 'verse describe');
      const id = requireEntryId(ids[0], 'verse describe');
      if (!Object.keys(flags).length) throw new CliError('verse describe: give at least one of --category, --kind, --description');
      out(await api('POST', `/verse/entries/${id}/describe?${q}`, flags));
      return 0;
    }
    default:
      throw new CliError('verse: use `verse search [words…] [--category <id>] [--stack <id>]`, `verse show <id>`, `verse use <id>` or `verse describe <id> …`');
  }
};

const main = async () => {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd) {
    process.stderr.write(USAGE + '\n');
    return 1;
  }
  switch (cmd) {
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(USAGE + '\n');
      return 0;
    case 'info':
      await cmdInfo();
      return 0;
    case 'words':
      await cmdWords(args);
      return 0;
    case 'check':
      return cmdCheck(args);
    case 'still':
    case 'stills':
      return cmdStill(args);
    case 'place':
      await cmdPlace(args);
      return 0;
    case 'design-check':
      return cmdDesignCheck(args);
    case 'seam':
    case 'seams':
      return cmdSeam(args);
    case 'contact':
      return cmdContact(args);
    case 'promo-check':
      return cmdPromoCheck(args);
    case 'promo-still':
    case 'promo-stills':
      return cmdPromoStill(args);
    case 'promo-words':
      return cmdPromoWords(args);
    case 'verse':
      return cmdVerse(args);
    default:
      throw new CliError(`unknown command "${cmd}" (try --help)`);
  }
};

main().then(
  (code) => {
    process.exitCode = code ?? 0;
  },
  (e) => {
    logLine('error', e instanceof CliError ? e.message : 'unexpected failure', e instanceof CliError ? e.extra : {}, e instanceof CliError ? undefined : e);
    process.exitCode = 1;
  },
);
