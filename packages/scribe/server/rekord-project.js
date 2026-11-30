// The Rekord project a stage play's voices become: one channel per speaking character, one clip
// per line at its time on the play's timeline, and the play itself beside it for Studio.
//
//   <rekordProjects>/<name>/project.json            Rekord's arrangement (format version 2)
//   <name>/links.json                               the project's id, no Studio links yet
//   <name>/samples/<Character>/<0001>-<line id>.wav the lines, 48 kHz 24-bit mono
//   <name>/stageplay/play.md                        the script as it was when the voices were made
//   <name>/stageplay/stage.json                     the timed play with its voices (read by Studio)
//   <name>/exports/
//
// The folder is written in full under a hidden name beside the others (Rekord lists no dot
// folders) and renamed into place, so Rekord never sees half a project.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { defaultProject, MAX_TRACK_NAME, segmentProblem, TRACK_ID_RE, validateProject } from '../../rekord/public/js/format.js';
import { SAMPLE_BITS, SAMPLE_RATE, wavHeader } from '../../rekord/server/wav.js';
import { logger } from './log.js';

const log = logger('rekord-project');
/** Rekord's project name rule (its validateName): what a project folder may be called. */
export const REKORD_NAME_RE = /^[\p{L}\p{N}_][\p{L}\p{N}_ .-]{0,63}$/u;
const NAME_MAX = 64;
const MAX_NAME_TRIES = 200;

export const isRekordName = (name) => typeof name === 'string' && REKORD_NAME_RE.test(name) && !name.endsWith('.');

/** What the project is called before a free name is found: the script's name, or "Play <date>". */
export function baseName(scriptName, now = new Date()) {
  if (scriptName && isRekordName(scriptName)) return scriptName;
  const pad = (n) => String(n).padStart(2, '0');
  return `Play ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** `base`, else `base 2`, `base 3`… : the first that `taken` says is free, cut to Rekord's 64 characters. */
export function freeName(base, taken) {
  for (let n = 1; n <= MAX_NAME_TRIES; n++) {
    const suffix = n === 1 ? '' : ` ${n}`;
    const name = `${base.slice(0, NAME_MAX - suffix.length).replace(/[ .]+$/, '')}${suffix}`;
    if (isRekordName(name) && !taken(name)) return name;
  }
  throw new Error(`no free Rekord project name for “${base}”`);
}

/** A channel id for a character: `v-<key>` in Rekord's id characters, made unique. */
function trackId(key, used) {
  const base = `v-${key.replace(/[^a-z0-9_-]/g, '')}`.slice(0, 40);
  let id = base.length > 2 ? base : `v-${used.size + 1}`;
  for (let n = 2; used.has(id) || !TRACK_ID_RE.test(id); n++) id = `${base.slice(0, 40 - String(n).length - 1)}-${n}`;
  used.add(id);
  return id;
}

/** A samples sub-folder for a character: its name where Rekord allows it, else its key. */
function folderName(name, key) {
  const s = name.replace(/[\u0000-\u001f\u007f/\\]+/g, ' ').replace(/^[\s.]+|[\s.]+$/g, '').slice(0, 100).trim();
  return s && !segmentProblem(s) ? s : key;
}

/**
 * The arrangement and the samples it plays.
 * @param {{
 *   lines: ReturnType<typeof import('../public/js/stageplay.js').voiceLines>,
 *   times: ReturnType<typeof import('../public/js/stageplay.js').timeline>,
 *   durations: Map<string, number>,            how long each line's clip plays
 *   trims?: Map<string, {offset: number, total: number}>,   where each clip starts in its sample, and the sample's whole length (left out: the sample is played whole from its start)
 *   speakers: {key: string, name: string}[],   the speaking characters, in channel order
 * }} o
 * @returns {{project: object, samples: {lineId: string, file: string, tailFrames?: number}[]}}
 *   tailFrames: frames of silence the sample gets after its audio
 */
export function buildProject({ lines, times, durations, trims = new Map(), speakers }) {
  const project = defaultProject();
  const used = new Set();
  const byKey = new Map();
  project.tracks = speakers.map((s) => {
    const t = { id: trackId(s.key, used), name: s.name.slice(0, MAX_TRACK_NAME), muted: false, gain: 1, fx: { devices: [] } };
    byKey.set(s.key, { track: t, folder: folderName(s.name, s.key), n: 0, end: 0 });
    return t;
  });
  project.armed = project.tracks[0]?.id ?? project.armed;
  const samples = [];
  for (const l of lines) {
    const ch = byKey.get(l.key);
    const dur = durations.get(l.id);
    const at = times.at.get(l.id);
    if (!ch || !(dur > 0) || !at) throw new Error(`line ${l.id} has no channel, length or time`);
    const file = `${ch.folder}/${String(++ch.n).padStart(4, '0')}-${l.id}.wav`;
    // One character's lines never overlap on their channel: a clip waits for the one before it.
    const start = Math.max(at.start, ch.end);
    if (start > at.start) log.debug('a clip moved to the end of the one before it on its channel', { line: l.id, from: at.start, to: start });
    ch.end = start + dur;
    const trim = trims.get(l.id);
    const offset = trim?.offset ?? 0;
    project.clips.push({ id: `c-${l.id}`, trackId: ch.track.id, start: Math.round(start * 1000) / 1000, segs: [{ file, offset, dur }] });
    // What the sample still holds after the clip's end: the voice's own trailing near-silence.
    samples.push({ lineId: l.id, file, spare: Math.max(0, (trim?.total ?? dur) - offset - dur) });
  }
  // The recording runs as long as the play. What follows the last line (a closing fade, a held
  // silence) becomes silence at the end of the clip that ends last, so nothing made from the
  // recording is cut short of the play's end.
  const endOf = (c) => c.start + c.segs[0].dur;
  const last = project.clips.reduce((a, c) => (a && endOf(a) >= endOf(c) ? a : c), null);
  const moreFrames = last ? Math.round((times.total - endOf(last)) * SAMPLE_RATE) : 0;
  if (moreFrames > 0) {
    const sample = samples.find((x) => x.file === last.segs[0].file);
    last.segs[0].dur += moreFrames / SAMPLE_RATE;
    // The clip first plays on through what its sample has left, and silence is added for the rest.
    const tailFrames = Math.max(0, moreFrames - Math.floor(sample.spare * SAMPLE_RATE));
    if (tailFrames > 0) sample.tailFrames = tailFrames;
    log.debug('the last clip is lengthened to the end of the play', { clip: last.id, seconds: Math.round((moreFrames / SAMPLE_RATE) * 1000) / 1000, silenceAdded: Math.round((tailFrames / SAMPLE_RATE) * 1000) / 1000 });
  }
  for (const x of samples) delete x.spare;
  const why = validateProject(project);
  if (why) {
    log.error('the Rekord project made from the play is not valid', { why, tracks: project.tracks.length, clips: project.clips.length });
    throw new Error(`the Rekord project is not valid: ${why}`);
  }
  return { project, samples };
}

const json = (data) => JSON.stringify(data, null, 1);

const HEADER_BYTES = 44;
/** A canonical sample (44-byte header, mono) with `frames` of silence after its audio. */
export function withSilence(wav, frames) {
  const pcm = wav.subarray(HEADER_BYTES);
  const silence = Buffer.alloc(frames * (SAMPLE_BITS / 8));
  return Buffer.concat([wavHeader({ rate: SAMPLE_RATE, channels: 1, bits: SAMPLE_BITS, dataBytes: pcm.length + silence.length }), pcm, silence]);
}

/**
 * Writes the project folder and returns where it went.
 * @param {{
 *   projectsDir: string,
 *   base: string,
 *   project: object,
 *   samples: {file: string, source: string, tailFrames?: number}[],   source: the canonical WAV to copy
 *   playText: string,
 *   stage: object,
 * }} o
 * @returns {{name: string, id: string, dir: string}}
 */
export function writeProject({ projectsDir, base, project, samples, playText, stage }) {
  const t0 = performance.now();
  fs.mkdirSync(projectsDir, { recursive: true });
  const id = `rk-${crypto.randomBytes(8).toString('hex')}`;
  const tmp = path.join(projectsDir, `.scribe-${crypto.randomBytes(6).toString('hex')}`);
  try {
    for (const sub of ['samples', 'exports', 'stageplay']) fs.mkdirSync(path.join(tmp, sub), { recursive: true });
    for (const s of samples) {
      const to = path.join(tmp, 'samples', ...s.file.split('/'));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      if (s.tailFrames > 0) fs.writeFileSync(to, withSilence(fs.readFileSync(s.source), s.tailFrames));
      else fs.copyFileSync(s.source, to);
    }
    fs.writeFileSync(path.join(tmp, 'project.json'), json(project));
    fs.writeFileSync(path.join(tmp, 'links.json'), json({ version: 1, id, studio: [] }));
    fs.writeFileSync(path.join(tmp, 'stageplay', 'play.md'), playText);
    fs.writeFileSync(path.join(tmp, 'stageplay', 'stage.json'), json(stage));
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    log.error('could not write the Rekord project', { err, dir: tmp, samples: samples.length });
    throw err;
  }
  const exists = (name) => fs.existsSync(path.join(projectsDir, name));
  for (let tries = 0; ; tries++) {
    const name = freeName(base, exists);
    const dir = path.join(projectsDir, name);
    try {
      fs.renameSync(tmp, dir);
      log.info('Rekord project written', { name, id, dir, samples: samples.length, ms: Math.round(performance.now() - t0) });
      return { name, id, dir };
    } catch (err) {
      // Another writer took the name between the check and the rename: try the next one.
      if ((err.code === 'EEXIST' || err.code === 'ENOTEMPTY') && tries < 5) {
        log.warn('the Rekord project name was taken meanwhile; trying the next', { name });
        continue;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
      log.error('could not move the Rekord project into place', { err, from: tmp, to: dir });
      throw err;
    }
  }
}
