// What Scribe keeps about a script beside its text: whether it is a stage play, and the voice
// linked to each of its characters. Both change the moment the user changes them, outside the
// text's Save/Discard model, so a discard of the text never loses a voice link.
//
//   .scribe/meta/<name>.json   {version: 1, stageplay: boolean, voices: {[castKey]: {id, title}}}
//   .scribe/prefs.json         {stageplay: boolean}: the mode last chosen, which a new script starts in
import fs from 'node:fs';
import path from 'node:path';
import { logger } from './log.js';

const log = logger('meta');
export const META_VERSION = 1;
/** A Fish Audio voice (model) id as Scribe and Studio accept it. */
export const VOICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_VOICE_TITLE = 120;
/** What nameKey() makes of a character name: lower-case letters and digits. */
export const CAST_KEY_RE = /^[\p{L}\p{N}]{1,80}$/u;

const httpError = (status, message, code) => Object.assign(new Error(message), { status, detail: code ? { code } : {} });

/** The JSON in `file`, or null when there is none. Unreadable or malformed files are reported and read as none. */
function readJsonFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') log.error('could not read a script settings file; using the defaults', { err, file });
    return null;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    log.error('a script settings file is not valid JSON; using the defaults', { err, file });
    return null;
  }
}

function writeJsonFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    log.error('could not write a script settings file', { err, file });
    throw err;
  }
}

/**
 * A voice link as stored: `{id, title}`. null stays null. The title is trimmed and cut to fit (the
 * Channelverse refuses longer ones); an empty title becomes the id. Throws 400 for anything else.
 */
export function cleanVoice(v) {
  if (v === null) return null;
  if (!v || typeof v !== 'object' || typeof v.id !== 'string' || !VOICE_ID_RE.test(v.id)) throw httpError(400, 'A voice is {id, title} with a Fish Audio voice id', 'invalid');
  const title = typeof v.title === 'string' ? v.title.replace(/\s+/g, ' ').trim().slice(0, MAX_VOICE_TITLE).trim() : '';
  return { id: v.id, title: title || v.id };
}

/** A meta object from whatever was read; `stageplay` is the default when the file says nothing usable. */
export function normalizeMeta(raw, stageplay = false) {
  const out = { version: META_VERSION, stageplay, voices: {} };
  if (raw === null || raw === undefined) return out;
  if (typeof raw !== 'object' || raw.version !== META_VERSION) {
    log.warn('a script settings file is not of this version; using the defaults', { version: raw?.version });
    return out;
  }
  if (typeof raw.stageplay === 'boolean') out.stageplay = raw.stageplay;
  if (raw.voices && typeof raw.voices === 'object') {
    for (const [key, v] of Object.entries(raw.voices)) {
      if (!CAST_KEY_RE.test(key)) continue;
      try {
        const voice = cleanVoice(v);
        if (voice) out.voices[key] = voice;
      } catch {
        log.warn('a stored voice link is not valid; it is dropped', { key });
      }
    }
  }
  return out;
}

export const readMetaFile = (file, stageplay = false) => normalizeMeta(readJsonFile(file), stageplay);
export const writeMetaFile = (file, meta) => writeJsonFile(file, normalizeMeta(meta, meta?.stageplay === true));

/** The mode last chosen; off when never chosen. */
export function readPrefs(file) {
  const raw = readJsonFile(file);
  return { stageplay: raw?.stageplay === true };
}

export const writePrefs = (file, prefs) => writeJsonFile(file, { stageplay: prefs.stageplay === true });
