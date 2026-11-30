// The Fish Audio key as the Settings page sees it: its status, saving or removing it, and a test
// against Fish Audio's account endpoint. The key itself never leaves the main process: the page
// gets only whether one is set, where it comes from and its last four characters, and no log
// line or answer carries it.
import {loadFishKey, writeFishKey} from '@ensemble/settings';

export const FISH_CREDIT_URL = 'https://api.fish.audio/wallet/self/api-credit';
export const NO_KEY_MESSAGE = 'No Fish Audio API key set. Add one in Home → Settings → Voices.';
const TEST_TIMEOUT_MS = 10_000;

/** Why `key` (already trimmed) cannot be a Fish Audio key, or null when it can. */
export const fishKeyProblem = (/** @type {string} */ key) => {
  if (key.length < 8 || key.length > 200) return 'A Fish Audio key is 8 to 200 characters long.';
  if (!/^[\x21-\x7e]+$/.test(key)) return 'A Fish Audio key has only printable ASCII characters and no spaces.';
  return null;
};

/**
 * @typedef {{set: boolean, fromEnv: boolean, last4: string | null}} FishStatus
 * @param {{log: import('./log.js').Log, fetch?: typeof fetch, env?: NodeJS.ProcessEnv, timeoutMs?: number}} deps
 */
export const makeFishKey = (deps) => {
  const {log} = deps;
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? TEST_TIMEOUT_MS;

  /** The key and its source; a secrets file that cannot be used is logged and reads as no key. */
  const load = () => {
    const r = loadFishKey(env);
    if (r.error) log('warn', 'secrets', 'the secrets file cannot be used; the Fish Audio key reads as not set', {error: r.error});
    return r;
  };

  /** @returns {FishStatus} */
  const status = () => {
    const {key, fromEnv} = load();
    return {set: key !== null, fromEnv, last4: key ? key.slice(-4) : null};
  };

  /**
   * Saves a key, or removes the saved one when `raw` is null. A key from FISH_AUDIO_API_KEY still wins
   * over the saved one; the status returned says so.
   * @param {unknown} raw
   * @returns {{ok: true, status: FishStatus} | {ok: false, reason: string}}
   */
  const set = (raw) => {
    if (raw !== null) {
      if (typeof raw !== 'string') {
        log('warn', 'secrets', 'Fish Audio key refused: not text', {type: typeof raw});
        return {ok: false, reason: 'Paste the key as text.'};
      }
      const why = fishKeyProblem(raw.trim());
      if (why) {
        log('warn', 'secrets', 'Fish Audio key refused before saving', {length: raw.trim().length, reason: why});
        return {ok: false, reason: why};
      }
    }
    const key = raw === null ? null : raw.trim();
    try {
      writeFishKey(key, env);
    } catch (e) {
      log('error', 'secrets', key === null ? 'the Fish Audio key could not be removed' : 'the Fish Audio key could not be saved', {}, e);
      return {ok: false, reason: `${key === null ? 'The key could not be removed' : 'The key could not be saved'}: ${/** @type {Error} */ (e).message}`};
    }
    const now = status();
    log('info', 'secrets', key === null ? 'Fish Audio key removed' : 'Fish Audio key saved', {environmentWins: now.fromEnv});
    return {ok: true, status: now};
  };

  /**
   * Asks Fish Audio for the account's API credit with the key in effect.
   * @returns {Promise<{ok: true, credit: string | number | null} | {ok: false, code?: 'no-key', reason: string}>}
   */
  const test = async () => {
    const {key, fromEnv} = load();
    if (!key) {
      log('warn', 'secrets', 'Fish Audio key test refused: no key is set', {code: 'no-key'});
      return {ok: false, code: 'no-key', reason: NO_KEY_MESSAGE};
    }
    const t0 = performance.now();
    const ms = () => Math.round(performance.now() - t0);
    log('info', 'secrets', 'testing the Fish Audio key', {fromEnv});
    /** @type {Response} */
    let res;
    try {
      res = await fetchImpl(FISH_CREDIT_URL, {headers: {Authorization: `Bearer ${key}`}, signal: AbortSignal.timeout(timeoutMs)});
    } catch (e) {
      const err = /** @type {any} */ (e);
      const timedOut = err?.name === 'TimeoutError';
      const cause = err?.cause?.code ?? err?.cause?.message ?? null;
      log('warn', 'secrets', 'Fish Audio could not be reached to test the key', {fromEnv, timedOut, cause, ms: ms()}, e);
      return {ok: false, reason: timedOut ? `Fish Audio did not answer within ${Math.round(timeoutMs / 1000)} s.` : `Fish Audio could not be reached (${cause ?? err?.message ?? String(e)}).`};
    }
    let body = null;
    try {
      const text = await res.text();
      body = text ? JSON.parse(text) : null;
    } catch (e) {
      log('warn', 'secrets', 'Fish Audio answered the key test with something other than JSON', {status: res.status, ms: ms()}, e);
    }
    if (res.status === 200) {
      const credit = typeof body?.credit === 'string' || typeof body?.credit === 'number' ? body.credit : null;
      if (credit === null) log('warn', 'secrets', 'Fish Audio accepted the key but did not say the credit', {ms: ms()});
      log('info', 'secrets', 'Fish Audio accepted the key', {fromEnv, ms: ms()});
      return {ok: true, credit};
    }
    if (res.status === 401) {
      log('warn', 'secrets', 'Fish Audio refused the key', {fromEnv, status: 401, ms: ms()});
      return {ok: false, reason: 'Fish Audio refused this key.'};
    }
    const said = typeof body?.message === 'string' ? body.message.slice(0, 200) : typeof body?.detail === 'string' ? body.detail.slice(0, 200) : '';
    log('warn', 'secrets', 'Fish Audio answered the key test with an error', {fromEnv, status: res.status, message: said || null, ms: ms()});
    return {ok: false, reason: `Fish Audio answered ${res.status}${said ? `: ${said}` : ''}.`};
  };

  return {status, set, test};
};
