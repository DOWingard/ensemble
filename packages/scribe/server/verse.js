// The channel's Channelverse, as far as a stage play needs it: its characters (to match the
// play's @Names and prefill their voices) and the voice stored on each. Studio owns the
// Channelverse; Scribe reaches it only through the application, so without the application it is
// unavailable. Characters are matched by name alone: nothing here knows a Studio stack.
import { nameKey } from '../public/js/stageplay.js';
import { logger } from './log.js';
import { VOICE_ID_RE } from './meta.js';

const log = logger('verse');
/** The application asks Studio with a 10 s limit of its own; this covers the round trip. */
const HOST_TIMEOUT_MS = 15_000;
export const NO_APP_REASON = 'The Channelverse needs the Ensemble application.';

/** A Channelverse voice as Scribe keeps it, or null when the entry has none Scribe can use. */
const fishVoice = (v) => (v && v.provider === 'fish' && typeof v.id === 'string' && VOICE_ID_RE.test(v.id) ? { id: v.id, title: typeof v.title === 'string' && v.title.trim() ? v.title.trim() : v.id } : null);

/**
 * The Channelverse characters, in the order Studio gives them (the stacks the channel prefers
 * first), or why there are none to see.
 * @param {{hasHost: () => boolean, callHost: (method: string, params?: object, o?: {timeoutMs?: number}) => Promise<any>}} host
 * @returns {Promise<{available: true, characters: {id: string, stack: string | null, description: string, voice: {id: string, title: string} | null}[]} | {available: false, reason: string}>}
 */
export async function readVerse(host) {
  if (!host.hasHost()) return { available: false, reason: NO_APP_REASON };
  const t0 = performance.now();
  let r;
  try {
    r = await host.callHost('verse-characters', {}, { timeoutMs: HOST_TIMEOUT_MS });
  } catch (err) {
    log.warn('could not ask the application for the Channelverse characters', { err, code: err.code });
    return { available: false, reason: `The Channelverse could not be reached: ${err.message}` };
  }
  if (!r || r.available !== true) {
    const reason = typeof r?.reason === 'string' && r.reason ? r.reason : 'The Channelverse is unavailable.';
    log.info('the Channelverse is unavailable', { reason });
    return { available: false, reason };
  }
  if (!Array.isArray(r.characters)) {
    log.error('the Channelverse answer has no character list', { keys: Object.keys(r) });
    return { available: false, reason: 'The Channelverse sent an answer Scribe cannot read.' };
  }
  const characters = [];
  for (const c of r.characters) {
    if (!c || typeof c.id !== 'string' || !c.id || c.status === 'retired') continue;
    characters.push({ id: c.id, stack: typeof c.stack === 'string' ? c.stack : null, description: typeof c.description === 'string' ? c.description : '', voice: fishVoice(c.voice) });
  }
  log.debug('Channelverse characters read', { count: characters.length, dropped: r.characters.length - characters.length, ms: Math.round(performance.now() - t0) });
  return { available: true, characters };
}

/** The Channelverse character a play's character is: the first whose id has the same name key. */
export function matchMember(castKey, characters) {
  return characters.find((c) => nameKey(c.id) === castKey) ?? null;
}

/**
 * Stores `voice` (or none) on a Channelverse character.
 * @returns {Promise<{ok: true} | {ok: false, code: string, reason: string}>}
 */
export async function setVerseVoice(host, id, voice) {
  if (!host.hasHost()) return { ok: false, code: 'unavailable', reason: NO_APP_REASON };
  try {
    const r = await host.callHost('verse-set-voice', { id, voice: voice ? { provider: 'fish', id: voice.id, title: voice.title } : null }, { timeoutMs: HOST_TIMEOUT_MS });
    if (r?.ok === true) {
      log.info('voice stored in the Channelverse', { member: id, voice: voice?.id ?? null });
      return { ok: true };
    }
    const reason = typeof r?.reason === 'string' && r.reason ? r.reason : 'The Channelverse did not store the voice.';
    log.warn('the Channelverse did not store a voice', { member: id, code: r?.code, reason });
    return { ok: false, code: typeof r?.code === 'string' ? r.code : 'refused', reason };
  } catch (err) {
    log.warn('could not ask the application to store a voice in the Channelverse', { err, code: err.code, member: id });
    return { ok: false, code: 'unavailable', reason: `The Channelverse could not be reached: ${err.message}` };
  }
}

/** A Channelverse id as a name: split at - and _ and between camelCase words, each word capitalised. */
export function displayName(id) {
  return String(id ?? '')
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');
}
