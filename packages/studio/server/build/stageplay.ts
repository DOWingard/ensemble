// The stage play a project's voiceover was voiced from: <project>/stageplay.json, written once
// when a Rekord export that carries one becomes a project. The build reads it to add the play's
// characters to the Channelverse before anything is pinned, and to tell the director and the
// designers what the play says happens and when. A project without the file is built exactly as
// any other.
//
// The script the play was written as comes with it when the Rekord project still has it, and is
// kept beside it as <project>/stageplay.md. Nothing of the build reads it: it is what a person
// reads, and the video's episode in the Channelverse keeps a copy.
import fs from 'node:fs';
import path from 'node:path';
import {STAGEPLAY_FORMAT, STAGEPLAY_MAX_BYTES, STAGEPLAY_TEXT_MAX_BYTES, STAGEPLAY_VERSION, type StagePlay} from '../../shared/stageplay';
import {log} from '../log';

export const STAGEPLAY_JSON = 'stageplay.json';
export const STAGEPLAY_MD = 'stageplay.md';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Checks a play as it arrives: an object in this format and version, with a list of scenes and a
 * cast, at most STAGEPLAY_MAX_BYTES as JSON. Returns the play, or why it is refused. What its
 * scenes and cast hold is read defensively wherever it is used.
 */
export const checkStageplay = (raw: unknown): {play: StagePlay} | {reason: string} => {
  if (!isObj(raw)) return {reason: 'the stage play must be an object'};
  if (raw.format !== STAGEPLAY_FORMAT) return {reason: `the stage play's format must be "${STAGEPLAY_FORMAT}"`};
  if (raw.version !== STAGEPLAY_VERSION) return {reason: `the stage play's version must be ${STAGEPLAY_VERSION}`};
  if (!Array.isArray(raw.scenes)) return {reason: 'the stage play needs a list of scenes'};
  if (!Array.isArray(raw.cast)) return {reason: 'the stage play needs a cast list'};
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(raw));
  } catch (e) {
    log('warn', 'stageplay', 'a stage play could not be measured as JSON', {}, e);
    return {reason: 'the stage play cannot be written as JSON'};
  }
  if (bytes > STAGEPLAY_MAX_BYTES) return {reason: `the stage play is larger than ${STAGEPLAY_MAX_BYTES / (1024 * 1024)} MB (${bytes} bytes)`};
  return {play: raw as unknown as StagePlay};
};

/** Writes the play into a project folder being created. Throws (after logging) when it cannot. */
export const writeStageplay = (dir: string, play: StagePlay): void => {
  const file = path.join(dir, STAGEPLAY_JSON);
  try {
    fs.writeFileSync(file, `${JSON.stringify(play, null, 1)}\n`);
  } catch (e) {
    log('error', 'stageplay', 'the stage play could not be written into the project', {file}, e);
    throw e;
  }
  log('info', 'stageplay', 'stage play stored with the project', {file, scenes: play.scenes.length, cast: play.cast.length, voices: Object.keys(play.voices ?? {}).length});
};

/** The project's play; null when it has none. One that cannot be read or is not a play is logged
 * and read as none: the build goes on as for any other project. */
export const readStageplay = (dir: string): StagePlay | null => {
  const file = path.join(dir, STAGEPLAY_JSON);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') log('warn', 'stageplay', 'the stage play of the project cannot be read; the build goes on without it', {file, code}, e);
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    log('warn', 'stageplay', 'the stage play of the project is not JSON; the build goes on without it', {file, bytes: text.length}, e);
    return null;
  }
  const checked = checkStageplay(raw);
  if ('reason' in checked) {
    log('warn', 'stageplay', 'the stage play of the project is not usable; the build goes on without it', {file, reason: checked.reason});
    return null;
  }
  return checked.play;
};

/**
 * Checks the script of a play as it arrives: text, not empty, at most STAGEPLAY_TEXT_MAX_BYTES as
 * UTF-8, and nothing a text file does not hold. Returns the text, or why it is refused.
 */
export const checkStageplayText = (raw: unknown): {text: string} | {reason: string} => {
  if (typeof raw !== 'string') return {reason: 'the script of the stage play must be text'};
  if (!raw.trim()) return {reason: 'the script of the stage play is empty'};
  const bytes = Buffer.byteLength(raw);
  if (bytes > STAGEPLAY_TEXT_MAX_BYTES) return {reason: `the script of the stage play is larger than ${STAGEPLAY_TEXT_MAX_BYTES / (1024 * 1024)} MB (${bytes} bytes)`};
  if (raw.includes('\0')) return {reason: 'the script of the stage play is not text'};
  return {text: raw};
};

/** Writes the play's script into a project folder being created. Throws (after logging) when it cannot. */
export const writeStageplayText = (dir: string, text: string): void => {
  const file = path.join(dir, STAGEPLAY_MD);
  try {
    fs.writeFileSync(file, text);
  } catch (e) {
    log('error', 'stageplay', 'the script of the stage play could not be written into the project', {file}, e);
    throw e;
  }
  log('info', 'stageplay', 'the script of the stage play stored with the project', {file, bytes: Buffer.byteLength(text)});
};

/** The script of the project's play; null when the project holds none. One that cannot be read
 * or is not a script is logged and read as none. */
export const readStageplayText = (dir: string): string | null => {
  const file = path.join(dir, STAGEPLAY_MD);
  let text: string;
  try {
    const size = fs.statSync(file).size;
    if (size > STAGEPLAY_TEXT_MAX_BYTES) {
      log('warn', 'stageplay', 'the script of the stage play is larger than a script may be; it is left out', {file, bytes: size});
      return null;
    }
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') log('warn', 'stageplay', 'the script of the stage play cannot be read; it is left out', {file, code}, e);
    return null;
  }
  const checked = checkStageplayText(text);
  if ('reason' in checked) {
    log('warn', 'stageplay', 'the script of the stage play is not usable; it is left out', {file, reason: checked.reason});
    return null;
  }
  return checked.text;
};
