// The Fish Audio client: text to speech for the stage play's voices, and the voice library the
// Voices tab searches. The key is read when a call is made (a key saved in Settings while Scribe
// runs applies at once) and goes nowhere but the Authorization header: no log line, error message
// or answer to the page ever contains it.
import { logger } from './log.js';

const log = logger('fish');
export const FISH_API = 'https://api.fish.audio';
export const NO_KEY_MESSAGE = 'No Fish Audio API key set. Add one in Home → Settings → Voices.';
export const DEFAULT_MODEL = 's2.1-pro-free';
export const FISH_CONCURRENCY = 3;
export const FISH_TIMEOUT_MS = 60_000;
/** Waits before the 2nd to 5th try of a request Fish Audio answered with 429 or 5xx. */
export const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];
export const PAGE_SIZE = 20;
const BODY_LOG_MAX = 300;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export class FishError extends Error {
  /**
   * @param {string} message what the user reads
   * @param {'no-key' | 'bad-key' | 'no-credit' | 'no-voice' | 'refused' | 'unavailable' | 'timeout' | 'stopped'} code
   * @param {{status?: number}} [o]
   */
  constructor(message, code, o = {}) {
    super(message);
    this.name = 'FishError';
    this.code = code;
    this.httpStatus = o.status ?? null;
  }
}

const sleepFor = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new FishError('Stopped.', 'stopped'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new FishError('Stopped.', 'stopped'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/**
 * The voice id in what the user pasted: an id, or a fish.audio link that names one (`?modelId=<id>`
 * or `/m/<id>`). Null when there is none.
 */
export function parseVoiceRef(ref) {
  const s = typeof ref === 'string' ? ref.trim() : '';
  if (!s) return null;
  if (ID_RE.test(s)) return s;
  let url;
  try {
    url = new URL(s);
  } catch {
    return null;
  }
  if (!/(^|\.)fish\.audio$/i.test(url.hostname)) return null;
  const q = url.searchParams.get('modelId');
  if (q && ID_RE.test(q)) return q;
  const m = /\/m\/([A-Za-z0-9_-]{1,64})(?:\/|$)/.exec(url.pathname);
  return m ? m[1] : null;
}

/** A library entry as the page shows it. */
function voiceItem(m) {
  return {
    id: String(m?._id ?? m?.id ?? ''),
    title: typeof m?.title === 'string' ? m.title : '',
    description: typeof m?.description === 'string' ? m.description.slice(0, 400) : '',
    languages: Array.isArray(m?.languages) ? m.languages.filter((l) => typeof l === 'string') : [],
    author: typeof m?.author?.nickname === 'string' ? m.author.nickname : null,
  };
}

/**
 * @param {{
 *   readKey: () => string | null,        the key now (readFishKey from @ensemble/settings)
 *   readModel: () => unknown,            the model now (settings.json fishModel)
 *   fetch?: typeof globalThis.fetch,
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
 *   timeoutMs?: number,
 * }} o
 */
export function createFish(o) {
  const doFetch = o.fetch ?? globalThis.fetch;
  const sleep = o.sleep ?? sleepFor;
  const timeoutMs = o.timeoutMs ?? FISH_TIMEOUT_MS;

  /** The key now; throws the no-key error when there is none. */
  const key = () => {
    let k = null;
    try {
      k = o.readKey();
    } catch (err) {
      log.error('reading the Fish Audio key failed; treating it as not set', { err });
    }
    if (typeof k !== 'string' || !k) throw new FishError(NO_KEY_MESSAGE, 'no-key');
    return k;
  };

  const model = () => {
    let m;
    try {
      m = o.readModel();
    } catch (err) {
      log.error('reading the Fish Audio model setting failed; using the default', { err, model: DEFAULT_MODEL });
    }
    if (typeof m === 'string' && m) return m;
    log.warn('no Fish Audio model in the settings; using the default', { model: DEFAULT_MODEL });
    return DEFAULT_MODEL;
  };

  const statusError = (status, { what, model: m, voiceId }) => {
    if (status === 401) return new FishError('Fish Audio refused the API key.', 'bad-key', { status });
    if (status === 402) return new FishError(`No Fish Audio credit for ${m ?? model()}. Add credit, or choose s2.1-pro-free in Settings.`, 'no-credit', { status });
    if ((status === 400 || status === 404) && voiceId) return new FishError(`Fish Audio has no voice ${voiceId}.`, 'no-voice', { status });
    if (status === 429 || status >= 500) return new FishError(`Fish Audio is not answering ${what} (HTTP ${status}). Try again in a while.`, 'unavailable', { status });
    return new FishError(`Fish Audio refused ${what} (HTTP ${status}).`, 'refused', { status });
  };

  /**
   * One request with the retries: 429 and 5xx (and a failed or timed-out connection) are tried
   * again after 1, 2, 4 and 8 s; any other answer is final. Resolves with the ok Response.
   */
  async function request(pathAndQuery, { method = 'GET', body, headers = {}, what, voiceId, model: m, signal, apiKey }) {
    const k = apiKey ?? key();
    const url = `${FISH_API}${pathAndQuery}`;
    const tries = RETRY_DELAYS_MS.length + 1;
    for (let attempt = 1; ; attempt++) {
      if (signal?.aborted) throw new FishError('Stopped.', 'stopped');
      const t0 = performance.now();
      const timeout = AbortSignal.timeout(timeoutMs);
      let res = null;
      let failure = null;
      try {
        res = await doFetch(url, {
          method,
          headers: { Authorization: `Bearer ${k}`, ...headers },
          body,
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch (err) {
        if (signal?.aborted) throw new FishError('Stopped.', 'stopped');
        failure = timeout.aborted ? new FishError(`Fish Audio did not answer ${what} within ${Math.round(timeoutMs / 1000)} s.`, 'timeout') : new FishError(`Could not reach Fish Audio (${err.cause?.code ?? err.code ?? err.message}).`, 'unavailable');
        log.warn('a Fish Audio request did not get an answer', { what, method, path: pathAndQuery.split('?')[0], attempt, tries, ms: Math.round(performance.now() - t0), code: failure.code, err });
      }
      if (res?.ok) {
        log.debug('Fish Audio answered', { what, method, path: pathAndQuery.split('?')[0], attempt, ms: Math.round(performance.now() - t0) });
        return res;
      }
      if (res) {
        let detail = '';
        try {
          detail = (await res.text()).slice(0, BODY_LOG_MAX);
        } catch (err) {
          log.debug('could not read the body of a Fish Audio refusal', { err });
        }
        failure = statusError(res.status, { what, model: m, voiceId });
        const retryable = res.status === 429 || res.status >= 500;
        log[retryable ? 'warn' : 'error']('Fish Audio refused a request', { what, method, path: pathAndQuery.split('?')[0], status: res.status, attempt, tries, code: failure.code, detail, voiceId, model: m });
        if (!retryable) throw failure;
      }
      if (attempt >= tries) {
        log.error('Fish Audio request failed after every try', { what, tries, code: failure.code, status: failure.httpStatus });
        throw failure;
      }
      const delay = RETRY_DELAYS_MS[attempt - 1];
      log.warn('trying the Fish Audio request again', { what, attempt: attempt + 1, tries, delayMs: delay, backoff: 'exponential' });
      await sleep(delay, signal);
    }
  }

  return {
    key,
    model,

    /**
     * Speaks `text` in voice `voiceId`. Resolves with the audio bytes (WAV at 44.1 kHz, or MP3).
     * `apiKey` and `model` let a job use the values it read once at its start.
     */
    async tts({ text, voiceId, format = 'wav', signal, apiKey, model: m }) {
      const useModel = m ?? model();
      const body = format === 'mp3' ? { text, reference_id: voiceId, format: 'mp3', normalize: true, latency: 'normal', chunk_length: 200 } : { text, reference_id: voiceId, format: 'wav', sample_rate: 44100, normalize: true, latency: 'normal', chunk_length: 200 };
      const res = await request('/v1/tts', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', model: useModel }, what: 'a voice line', voiceId, model: useModel, signal, apiKey });
      const audio = Buffer.from(await res.arrayBuffer());
      if (!audio.length) {
        log.error('Fish Audio sent no audio', { voiceId, model: useModel, chars: text.length });
        throw new FishError('Fish Audio sent no audio for a line.', 'unavailable');
      }
      return audio;
    },

    /** One page of the voice library, or of the user's own voices. */
    async listVoices({ q = '', mine = false, page = 1 } = {}) {
      const n = Number.isInteger(page) && page >= 1 && page <= 1000 ? page : 1;
      const params = new URLSearchParams({ page_size: String(PAGE_SIZE), page_number: String(n) });
      const title = String(q ?? '').trim().slice(0, 100);
      if (title) params.set('title', title);
      if (mine) params.set('self', 'true');
      const res = await request(`/model?${params}`, { what: 'the voice search' });
      let data;
      try {
        data = await res.json();
      } catch (err) {
        log.error('the Fish Audio voice list is not JSON', { err });
        throw new FishError('Fish Audio sent a voice list Scribe cannot read.', 'unavailable');
      }
      const items = (Array.isArray(data?.items) ? data.items : []).map(voiceItem).filter((v) => ID_RE.test(v.id));
      const total = Number.isFinite(data?.total) ? data.total : items.length;
      log.debug('voice list read', { mine, page: n, query: Boolean(title), items: items.length, total });
      return { items, total, hasMore: n * PAGE_SIZE < total };
    },

    /** The voice `id` names, as `{id, title}`. */
    async getVoice(id) {
      if (typeof id !== 'string' || !ID_RE.test(id)) throw new FishError(`Fish Audio has no voice ${String(id).slice(0, 80)}.`, 'no-voice');
      const res = await request(`/model/${encodeURIComponent(id)}`, { what: 'the voice lookup', voiceId: id });
      let data;
      try {
        data = await res.json();
      } catch (err) {
        log.error('the Fish Audio voice is not JSON', { err, voiceId: id });
        throw new FishError('Fish Audio sent a voice Scribe cannot read.', 'unavailable');
      }
      const v = voiceItem(data);
      return { id: v.id || id, title: v.title || id };
    },
  };
}
