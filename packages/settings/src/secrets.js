// secrets.json: credentials for outside services, kept apart from settings.json so that file can
// be read, shown and copied freely. The main process is its only writer; the servers read it
// when they need a key, so a key saved while they run applies to their next call. Nothing here
// logs, returns in an error message, or otherwise repeats a key.
import fs from 'node:fs';
import path from 'node:path';
import {appDataDir} from './paths.js';

/** The voice models offered for Fish Audio text to speech; all take free-form `[tag]` voice directions. */
export const FISH_MODELS = /** @type {const} */ (['s2.1-pro', 's2.1-pro-free', 's2-pro', 'drama-3']);

export const secretsFile = (env = process.env) => path.join(appDataDir(env), 'secrets.json');

/** A key as it may be stored: one token of printable characters, nothing around it. */
const clean = (/** @type {unknown} */ v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/**
 * Where the Fish Audio key comes from, for callers that want to report a problem with the file.
 * `error` says why secrets.json could not be used (never containing the key); a missing file is
 * not an error. Never throws.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{key: string | null, fromEnv: boolean, error: string | null}}
 */
export const loadFishKey = (env = process.env) => {
  const fromEnv = clean(env.FISH_AUDIO_API_KEY);
  if (fromEnv) return {key: fromEnv, fromEnv: true, error: null};
  const file = secretsFile(env);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    const code = /** @type {NodeJS.ErrnoException} */ (e).code;
    return {key: null, fromEnv: false, error: code === 'ENOENT' ? null : `the secrets file ${file} cannot be read (${code ?? /** @type {Error} */ (e).message})`};
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    // The parser's message can quote the file's text, so it is not passed on.
    return {key: null, fromEnv: false, error: `the secrets file ${file} is not valid JSON`};
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {key: null, fromEnv: false, error: `the secrets file ${file} does not hold an object`};
  if (raw.fishAudioKey !== undefined && !clean(raw.fishAudioKey)) return {key: null, fromEnv: false, error: `fishAudioKey in ${file} is not a key`};
  return {key: clean(raw.fishAudioKey), fromEnv: false, error: null};
};

/** The Fish Audio key: FISH_AUDIO_API_KEY, else secrets.json; null when neither. Never throws. */
export const readFishKey = (env = process.env) => loadFishKey(env).key;

/** For display: whether a key is set, whether it comes from the environment, and its last four characters. */
export const fishKeyStatus = (env = process.env) => {
  const {key, fromEnv} = loadFishKey(env);
  return {set: key !== null, fromEnv, last4: key ? key.slice(-4) : null};
};

/**
 * Saves the Fish Audio key in secrets.json, or removes it when `key` is null. Atomic (temporary
 * sibling, then rename) and readable by the owner only. Other entries of the file are kept; a
 * file that cannot be parsed is replaced. Main process only. Throws when the file cannot be
 * written, or when `key` is not a single token of printable characters.
 * @param {string | null} key
 * @param {NodeJS.ProcessEnv} [env]
 */
export const writeFishKey = (key, env = process.env) => {
  if (key !== null && (typeof key !== 'string' || !/^[\x21-\x7e]+$/.test(key))) throw new TypeError('the Fish Audio key must be printable characters without spaces');
  const file = secretsFile(env);
  /** @type {Record<string, unknown>} */
  let data = {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) data = raw;
  } catch {
    // Missing or unreadable: the file is written afresh.
  }
  if (key === null) delete data.fishAudioKey;
  else data.fishAudioKey = key;
  if (!Object.keys(data).length) {
    fs.rmSync(file, {force: true});
    return file;
  }
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', {mode: 0o600});
    // A leftover temporary file keeps its old mode through writeFileSync; set it explicitly.
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, {force: true});
    throw e;
  }
  return file;
};
