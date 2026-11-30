// The stage play routes: the mode switch, the Voices tab (characters, voice links, the Fish Audio
// library and previews), "Generate voices and export to Rekord", and the way to Settings when the
// Fish Audio key is missing.
import { characters, parse, summary } from '../public/js/stageplay.js';
import { clip } from '../public/js/text.js';
import { FishError, parseVoiceRef } from './fish.js';
import { httpError, Raw, readJson } from './http.js';
import { logger } from './log.js';
import { CAST_KEY_RE, cleanVoice, VOICE_ID_RE } from './meta.js';
import { readVerse, setVerseVoice } from './verse.js';
import { row, speakingVoices, voiceRows } from './voices.js';

const log = logger('stageplay');
export const PREVIEW_MAX = 200;
const PREVIEW_DEFAULT = 'Hello. This is how I sound.';

/** A Fish Audio failure as an HTTP answer the page can show: the message, and its code. */
function asHttp(err) {
  if (!(err instanceof FishError)) return err;
  const status = err.code === 'no-key' ? 409 : err.code === 'no-voice' ? 404 : 502;
  return httpError(status, err.message, err.code);
}

const fishCall = async (fn) => {
  try {
    return await fn();
  } catch (err) {
    throw asHttp(err);
  }
};

/** `text` cut to at most `max` characters, at a word when one is near. */
function previewText(text, max = PREVIEW_MAX) {
  const t = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  if (!t) return PREVIEW_DEFAULT;
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return (space > max * 0.6 ? cut.slice(0, space) : cut).trim();
}

/**
 * @param {{
 *   store: import('./scripts.js').ScriptStore,
 *   chat: {busy: unknown},
 *   fish: ReturnType<typeof import('./fish.js').createFish>,
 *   job: import('./generate.js').VoicesJob,
 *   host: {hasHost: () => boolean, callHost: (method: string, params?: object, o?: {timeoutMs?: number}) => Promise<any>},
 *   keyStatus: () => {set: boolean, fromEnv: boolean},
 *   broadcast: (event: object) => void,
 *   broadcastState: () => void,
 * }} d
 */
export function stageplayRoutes(d) {
  const { store, chat, fish, job, host } = d;

  const keyStatus = () => {
    try {
      return d.keyStatus();
    } catch (err) {
      log.error('could not tell whether a Fish Audio key is set', { err });
      return { set: false, fromEnv: false };
    }
  };

  /** Why voices cannot be made now for a reason outside the play, or null. */
  const busyReason = () => (chat.busy ? 'The script agent is working; wait for it or stop it first.' : job.running ? 'Voices are already being made.' : null);

  return {
    'PUT /api/stageplay': async (req) => {
      const { key, on } = await readJson(req);
      const stageplay = store.setStageplay(key ?? '', on);
      d.broadcast({ type: 'mode', key: store.current.key, stageplay });
      d.broadcastState();
      return { stageplay };
    },

    'GET /api/voices': async () => {
      const t0 = performance.now();
      const { play } = parse(store.text());
      const verse = await readVerse(host);
      const rows = voiceRows({ play, meta: store.readMeta(), verse });
      const ks = keyStatus();
      log.debug('voices listed', { script: store.current.name, characters: rows.length, verse: verse.available, ms: Math.round(performance.now() - t0) });
      return {
        key: store.current.key,
        characters: rows,
        verse: verse.available ? { available: true } : { available: false, reason: verse.reason },
        fish: { set: ks.set, fromEnv: ks.fromEnv, model: fish.model() },
      };
    },

    'PUT /api/voices/:key': async (req, _url, params) => {
      const castKey = params.key;
      if (!CAST_KEY_RE.test(castKey)) throw httpError(400, 'not a character key');
      const body = await readJson(req);
      if (!Object.hasOwn(body, 'voice')) throw httpError(400, 'voice is required ({id, title} or null)', 'invalid');
      if (body.script !== undefined && body.script !== store.current.key) throw httpError(409, 'That script is no longer open', 'stale');
      const voice = cleanVoice(body.voice);
      const c = characters(parse(store.text()).play).find((x) => x.key === castKey);
      if (!c) throw httpError(404, 'The play has no such character any more', 'gone');
      let meta = store.setVoiceLink(castKey, voice);
      let verse = await readVerse(host);
      const member = row(c, meta, verse).member;
      let verseSaved = false;
      let verseError;
      if (member) {
        const r = await setVerseVoice(host, member.id, voice);
        verseSaved = r.ok;
        if (r.ok && verse.available) verse = { ...verse, characters: verse.characters.map((m) => (m.id === member.id ? { ...m, voice } : m)) };
        else if (!r.ok) verseError = r.reason;
      }
      meta = store.readMeta();
      return { character: row(c, meta, verse), verseSaved, ...(verseError ? { verseError } : {}) };
    },

    'GET /api/fish/voices': (_req, url) =>
      fishCall(() => {
        const page = Number(url.searchParams.get('page') ?? 1);
        return fish.listVoices({ q: url.searchParams.get('q') ?? '', mine: url.searchParams.get('mine') === '1', page: Number.isInteger(page) ? page : 1 });
      }),

    'GET /api/fish/voice': async (_req, url) => {
      const id = parseVoiceRef(url.searchParams.get('ref'));
      if (!id) throw httpError(400, 'Paste a Fish Audio voice id, or a fish.audio link to a voice.', 'invalid');
      return fishCall(() => fish.getVoice(id));
    },

    'POST /api/fish/preview': async (req) => {
      const { voiceId, text } = await readJson(req, 64 * 1024);
      if (typeof voiceId !== 'string' || !VOICE_ID_RE.test(voiceId)) throw httpError(400, 'voiceId must be a Fish Audio voice id', 'invalid');
      const words = previewText(text);
      const t0 = performance.now();
      const audio = await fishCall(() => fish.tts({ text: words, voiceId, format: 'mp3' }));
      log.info('voice preview made', { voiceId, chars: words.length, bytes: audio.length, ms: Math.round(performance.now() - t0) });
      return new Raw(audio, 'audio/mpeg');
    },

    'POST /api/voices/generate': async (req) => {
      // `key` names the script the page shows; without it the request is for the open script.
      const { key } = await readJson(req);
      const checkOpen = () => {
        if (key !== undefined && key !== store.current.key) throw httpError(409, 'That script is no longer open', 'stale');
        const busy = busyReason();
        if (busy) throw httpError(409, busy, 'busy');
      };
      checkOpen();
      try {
        fish.key();
      } catch (err) {
        throw asHttp(err);
      }
      if (!store.readMeta().stageplay) throw httpError(409, 'This script is not a stage play. Switch Stageplay on first.', 'not-stageplay');
      const text = store.text();
      const { play, problems } = parse(text);
      const { errors } = summary(problems);
      if (errors) throw httpError(409, `The play has ${errors} error${errors === 1 ? '' : 's'}. Fix ${errors === 1 ? 'it' : 'them'} before making the voices.`, 'problems', { count: errors });
      const verse = await readVerse(host);
      const rows = voiceRows({ play, meta: store.readMeta(), verse });
      const { voices, missing } = speakingVoices(rows);
      if (!Object.keys(voices).length && !missing.length) throw httpError(409, 'The play has no lines to voice.', 'empty');
      if (missing.length) throw httpError(409, `Choose a voice for ${missing.join(', ')} in the Voices tab.`, 'missing-voices', { names: missing });
      // The Channelverse was asked meanwhile: the script, the agent and the jobs may have moved on.
      checkOpen();
      if (store.text() !== text) throw httpError(409, 'The script changed while the voices were being checked. Try again.', 'stale');
      const speakers = rows.filter((r) => r.lines).map((r) => ({ key: r.key, name: r.name }));
      try {
        job.start({ text, play, scriptName: store.current.untitled ? null : store.current.name, voices, speakers });
      } catch (err) {
        throw asHttp(err);
      }
      log.info('voices job requested', { script: store.current.name, title: clip(play.title ?? '', 60), speakers: speakers.length, lines: rows.reduce((n, r) => n + r.lines, 0) });
      return { ok: true };
    },

    'POST /api/voices/generate/stop': () => job.stop(),

    'POST /api/open-settings': async () => {
      if (!host.hasHost()) throw httpError(501, 'Opening Settings needs the Ensemble application', 'no-host');
      try {
        return await host.callHost('open-settings', { section: 'voices' }, { timeoutMs: 10_000 });
      } catch (err) {
        log.warn('the application did not open Settings', { err, code: err.code });
        throw httpError(502, `Settings could not be opened: ${err.message}`, 'host');
      }
    },
  };
}
