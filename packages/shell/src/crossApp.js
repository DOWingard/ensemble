// Requests between the programs that go through the application: opening the Rekord project a
// Studio voiceover came from, sending a new Rekord export to an existing Studio project as its new
// voiceover, listing the Studio projects an export of a Rekord project can go to, the stage play a
// Rekord project carries to Studio (with its script), Scribe's view of the Channelverse characters and their voices,
// and opening Home's Settings for a program. Everything the flows touch is injected, so they run
// under test without Electron.
import fs from 'node:fs';
import path from 'node:path';

/** A Rekord project's stable id. */
export const REKORD_ID_RE = /^rk-[0-9a-f]{16}$/;
const STUDIO_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** Starting a replacement copies the exported file into the project. */
const START_TIMEOUT_MS = 180_000;
const SAVE_TIMEOUT_MS = 300_000;
/** Scribe waits on the Channelverse calls; Studio answers them from its registry. */
const VERSE_TIMEOUT_MS = 10_000;
/** A Channelverse entry id and a Fish Audio voice id, as Studio checks them. */
const VERSE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_VOICE_TITLE = 120;
/** The parts of Home → Settings a program may open it at, by the id of their section. */
const SETTINGS_ANCHORS = /** @type {const} */ ({roles: 'settings-roles', sound: 'settings-sound', voices: 'settings-voices', claude: 'settings-claude', folders: 'settings-folders'});
/** A Rekord project's folder name (Rekord's own rule). */
const REKORD_NAME_RE = /^[\p{L}\p{N}_][\p{L}\p{N}_ .-]{0,63}$/u;
/** The largest stage play passed to Studio, as a file and as the JSON sent. */
export const STAGEPLAY_MAX_BYTES = 4 * 1024 * 1024;
/** The largest script of a stage play passed to Studio (its text, as UTF-8). */
export const STAGEPLAY_TEXT_MAX_BYTES = 1024 * 1024;

const badRequest = (/** @type {string} */ message) => Object.assign(new Error(message), {code: 'bad-request'});
const since = (/** @type {number} */ t0) => Math.round(performance.now() - t0);
/** A refusal (4xx) is an answer; anything else is a fault. */
const isRefusal = (/** @type {any} */ e) => typeof e?.status === 'number' && e.status >= 400 && e.status < 500;

/**
 * @typedef {'rekord' | 'studio'} Server
 * @typedef {{name: string, draft: boolean, unsaved: boolean, building: boolean, agentBusy: boolean}} Activity
 * @typedef {{id: string, name: string, available: boolean, reason?: string, code?: string, scenes: number, duration: number | null, updatedAt: string}} RevoiceTarget
 */

/**
 * @param {{
 *   log: import('./log.js').Log,
 *   serverFetch: (name: Server, route: string, init?: RequestInit & {timeoutMs?: number}) => Promise<any>,
 *   serverReady: (name: Server) => boolean,
 *   selectTab: (tab: string) => void,
 *   activeTab: () => string,
 *   callPage: (name: Server, hook: string, args: unknown[]) => Promise<unknown>,
 *   showStudioProject: (id: string) => Promise<void>,
 *   studioOpenProject: () => string | null,
 *   leaveStudioProject: () => Promise<'ok' | 'cancel'>,
 *   leaveAnswer: () => null | ((activity: Activity) => 'save' | 'discard' | 'cancel'),
 *   studioStatus: () => Promise<{available: boolean, reason?: string}>,
 *   showHome: (section: string, anchor?: string) => void,
 * }} deps
 * `callPage` calls a host hook of a loaded page (showing its tab) and resolves with its answer;
 * null when the page cannot be asked. `studioStatus` says whether Studio can take a voiceover at
 * all; whether agents can run is Studio's own question, asked only when scenes are rebuilt.
 * `showHome` brings the window forward on a section of Home, scrolled to the element `anchor`.
 */
export const makeCrossApp = (deps) => {
  const {log} = deps;

  // ---------------------------------------------------------------- Studio → Rekord

  /**
   * Opens the Rekord project with stable id `id` in the Rekord tab. Rekord's page asks about its
   * own unsaved work first; cancelling there keeps Rekord's project and the Rekord tab.
   * @param {{id?: unknown}} p
   * @returns {Promise<{ok: true, name: string, already: boolean, cancelled?: true} | {ok: false, code: 'gone' | 'refused' | 'unavailable', reason: string}>}
   */
  const openRekordProject = async (p) => {
    const id = p?.id;
    if (typeof id !== 'string' || !REKORD_ID_RE.test(id)) throw badRequest('id must be a Rekord project id');
    const t0 = performance.now();
    log('info', 'open-rekord', 'opening a Rekord project for Studio', {id});
    if (!deps.serverReady('rekord')) {
      log('warn', 'open-rekord', 'refused: Rekord is not running', {id, code: 'unavailable'});
      return {ok: false, code: 'unavailable', reason: 'Rekord is not running.'};
    }
    const gone = () => {
      log('warn', 'open-rekord', 'refused: the Rekord project no longer exists', {id, code: 'gone', ms: since(t0)});
      return /** @type {const} */ ({ok: false, code: 'gone', reason: 'The Rekord project no longer exists.'});
    };
    let found;
    try {
      found = await deps.serverFetch('rekord', `/api/projects/find?${new URLSearchParams({id})}`);
    } catch (e) {
      if (/** @type {any} */ (e)?.status === 404) return gone();
      log('error', 'open-rekord', 'Rekord could not look the project up', {id, status: /** @type {any} */ (e)?.status ?? null}, e);
      return {ok: false, code: 'unavailable', reason: `Rekord could not look the project up: ${/** @type {Error} */ (e).message}`};
    }
    const name = typeof found?.name === 'string' ? found.name : '';
    if (found?.current === true) {
      deps.selectTab('rekord');
      log('info', 'open-rekord', 'the Rekord project was already open', {id, ms: since(t0)});
      return {ok: true, name, already: true};
    }
    const before = deps.activeTab();
    /** @type {any} */
    let answer = null;
    try {
      answer = await deps.callPage('rekord', 'openProjectById', [id]);
    } catch (e) {
      log('warn', 'open-rekord', 'the Rekord page could not open the project; asking its server', {id}, e);
      answer = null;
    }
    if (!answer || typeof answer !== 'object') {
      // The page is not there to ask about unsaved work; Rekord's server refuses if that would lose any.
      try {
        await deps.serverFetch('rekord', '/api/projects/open', {method: 'POST', body: JSON.stringify({id})});
      } catch (e) {
        if (deps.activeTab() !== before) deps.selectTab(before);
        if (/** @type {any} */ (e)?.status === 404) return gone();
        const refused = isRefusal(e);
        log(refused ? 'warn' : 'error', 'open-rekord', 'Rekord did not open the project', {id, code: refused ? 'refused' : 'unavailable', status: /** @type {any} */ (e)?.status ?? null}, e);
        return {ok: false, code: refused ? 'refused' : 'unavailable', reason: /** @type {Error} */ (e).message};
      }
      deps.selectTab('rekord');
      log('info', 'open-rekord', 'Rekord project opened by its server', {id, ms: since(t0)});
      return {ok: true, name, already: false};
    }
    if (answer.ok === true) {
      log('info', 'open-rekord', 'Rekord project opened through its page', {id, ms: since(t0)});
      return {ok: true, name, already: false};
    }
    if (answer.cancelled === true) {
      log('info', 'open-rekord', 'cancelled at the unsaved-work question; Rekord keeps its project', {id, ms: since(t0)});
      return {ok: true, name, already: false, cancelled: true};
    }
    deps.selectTab(before);
    if (answer.code === 'not-found') return gone();
    const reason = typeof answer.reason === 'string' && answer.reason ? answer.reason : 'Rekord did not open the project.';
    log('warn', 'open-rekord', 'refused by Rekord', {id, code: 'refused', page: answer.code ?? null, reason, ms: since(t0)});
    return {ok: false, code: 'refused', reason};
  };

  // ---------------------------------------------------------------- Rekord → Studio

  /**
   * The Studio projects made from Rekord project `rekordId`, newest first, each saying whether it
   * can take a new voiceover now. Empty when there is no id, Studio is not ready or does not answer.
   * @param {unknown} rekordId
   * @returns {Promise<RevoiceTarget[]>}
   */
  const revoiceTargets = async (rekordId) => {
    if (rekordId === undefined || rekordId === null) return [];
    if (typeof rekordId !== 'string' || !REKORD_ID_RE.test(rekordId)) {
      log('warn', 'revoice', 'linked Studio projects asked for with a malformed Rekord id; none listed', {rekordId: String(rekordId).slice(0, 40)});
      return [];
    }
    if (!deps.serverReady('studio')) {
      log('debug', 'revoice', 'Studio is not ready; no linked projects listed', {rekordId});
      return [];
    }
    try {
      const out = await deps.serverFetch('studio', `/api/revoice/targets?${new URLSearchParams({rekordId})}`);
      const targets = Array.isArray(out?.targets) ? out.targets : [];
      log('debug', 'revoice', 'linked Studio projects listed', {rekordId, targets: targets.length});
      return targets;
    } catch (e) {
      log('warn', 'revoice', 'Studio did not list the linked projects; none offered', {rekordId, status: /** @type {any} */ (e)?.status ?? null}, e);
      return [];
    }
  };

  /**
   * The target's own unsaved work is settled in its page, which waits until it has the project
   * open (it may just have been loaded). The smoke test answers in place of the page.
   * @returns {Promise<'ok' | 'cancel' | 'not-ready'>}
   */
  const settleTarget = async (/** @type {string} */ target) => {
    /** @type {Activity} */
    const activity = await deps.serverFetch('studio', `/api/projects/${target}/activity`);
    if (!activity.unsaved) return 'ok';
    const test = deps.leaveAnswer();
    if (test) {
      const answer = test(activity);
      log('info', 'revoice', 'unsaved-work question answered by the test', {target, answer, draft: activity.draft});
      if (answer === 'cancel') return 'cancel';
      await deps.serverFetch('studio', `/api/projects/${target}/${answer}`, {method: 'POST', body: JSON.stringify(answer === 'save' ? {name: activity.name} : {}), timeoutMs: SAVE_TIMEOUT_MS});
      return 'ok';
    }
    const answer = await deps.callPage('studio', 'beforeRevoice', [target]);
    if (answer === 'cancel' || answer === 'not-ready') return answer;
    if (answer !== 'ok') log('warn', 'revoice', 'the Studio page could not ask about unsaved work; Studio decides', {target, answer: answer ?? null});
    return 'ok';
  };

  /**
   * Sends the exported file `path` to Studio project `target` as its new voiceover. Settles what
   * Studio has open first (and the target's own unsaved work); Studio then compares the new
   * voiceover with the old one in the background and shows its progress in the target.
   * @param {{path?: unknown, target?: unknown, rekordId?: unknown, rekordName?: unknown}} p
   * @returns {Promise<{ok: true, id: string, name: string} | {ok: false, code?: string, reason: string} | {cancelled: true}>}
   */
  const revoiceStudioProject = async (p) => {
    const origin = deps.activeTab();
    const {path: file, target, rekordId} = p ?? {};
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw badRequest('path must be an absolute file path');
    if (typeof target !== 'string' || !STUDIO_ID_RE.test(target)) throw badRequest('target must be a Studio project id');
    if (typeof rekordId !== 'string' || !REKORD_ID_RE.test(rekordId)) throw badRequest('rekordId must be a Rekord project id');
    const rekordName = typeof p.rekordName === 'string' ? p.rekordName.trim().slice(0, 200) : '';
    if (!rekordName) throw badRequest('rekordName must name the Rekord project');
    const t0 = performance.now();
    log('info', 'revoice', 'sending a new voiceover to a Studio project', {target, rekordId, file});

    /** Back to where the user pressed the button, so the result reads there. */
    const back = () => {
      if (deps.activeTab() !== origin) deps.selectTab(origin);
    };
    const cancelled = (/** @type {string} */ where) => {
      log('info', 'revoice', 'cancelled at the unsaved-work question; nothing changed in Studio', {target, where, ms: since(t0)});
      back();
      return /** @type {const} */ ({cancelled: true});
    };
    const failed = (/** @type {any} */ e, /** @type {string} */ step) => {
      back();
      if (isRefusal(e)) {
        const code = typeof e.detail?.code === 'string' ? e.detail.code : e.status === 404 ? 'not-found' : undefined;
        log('warn', 'revoice', 'Studio refused the new voiceover; the export is kept', {target, step, status: e.status, code: code ?? null, ms: since(t0)});
        return {ok: /** @type {const} */ (false), ...(code ? {code} : {}), reason: /** @type {string} */ (e.message)};
      }
      log('error', 'revoice', 'the new voiceover could not be sent to Studio; the export is kept', {target, step, status: e?.status ?? null, ms: since(t0)}, e);
      return {ok: /** @type {const} */ (false), reason: `Studio could not take the new voiceover: ${e?.message ?? String(e)}`};
    };

    const status = await deps.studioStatus();
    if (!status.available) {
      log('warn', 'revoice', 'refused: Studio cannot take a voiceover now', {target, reason: status.reason});
      return {ok: false, reason: status.reason ?? 'Studio cannot take a voiceover now.'};
    }

    // Refusals that need no question come first: a project that cannot take it costs no save-or-discard.
    let check;
    try {
      check = await deps.serverFetch('studio', `/api/projects/${target}/revoice/check`, {method: 'POST', body: JSON.stringify({path: file, rekordId})});
    } catch (e) {
      return failed(e, 'check');
    }
    const name = typeof check?.name === 'string' ? check.name : target;

    // Another project open in Studio is saved, discarded, or the hand-off is cancelled.
    if (deps.studioOpenProject() !== target) {
      try {
        if ((await deps.leaveStudioProject()) === 'cancel') return cancelled('open project');
      } catch (e) {
        // A project that no longer exists has nothing to save; anything else stops the hand-off.
        if (/** @type {any} */ (e)?.status !== 404) {
          log('error', 'revoice', 'the open Studio project could not be settled; the voiceover was not sent', {target}, e);
          back();
          return {ok: false, reason: `Studio's open project could not be saved or discarded: ${/** @type {Error} */ (e).message}`};
        }
      }
    }
    try {
      await deps.showStudioProject(target);
    } catch (e) {
      return failed(e, 'show');
    }

    let settled;
    try {
      settled = await settleTarget(target);
    } catch (e) {
      return failed(e, 'unsaved work');
    }
    if (settled === 'cancel') return cancelled('target');
    if (settled === 'not-ready') {
      log('warn', 'revoice', 'refused: Studio did not open the project in time', {target, code: 'not-ready', ms: since(t0)});
      back();
      return {ok: false, code: 'not-ready', reason: `Studio did not open “${name}” in time. Try again.`};
    }

    try {
      await deps.serverFetch('studio', `/api/projects/${target}/revoice`, {method: 'POST', body: JSON.stringify({path: file, rekordId, rekordName}), timeoutMs: START_TIMEOUT_MS});
    } catch (e) {
      return failed(e, 'start');
    }
    log('info', 'revoice', 'new voiceover sent; Studio is checking it', {target, name, ms: since(t0)});
    return {ok: true, id: target, name};
  };

  // ---------------------------------------------------------------- Rekord → Studio, with a stage play

  /**
   * Creates the Studio project for a Rekord export, with the stage play the export was voiced
   * from when there is one, and the play's script when the Rekord project has it. What Studio
   * refuses is left out and the project made without it: a refused script (400
   * `bad-stageplay-text`) leaves the play, a refused play (400 `bad-stageplay`) leaves the audio
   * alone, which must reach Studio whatever the play's state. Any other refusal is about the
   * export itself and would fail again, so it is passed on.
   * @param {Record<string, unknown>} body the from-export request without the play
   * @param {object | null} stageplay
   * @param {string | null} [text] the play's script
   * @returns {Promise<{id: string, stageplay: boolean, script: boolean}>} rejects with Studio's error otherwise
   */
  const createFromExport = async (body, stageplay, text = null) => {
    const post = (/** @type {Record<string, unknown>} */ b) => deps.serverFetch('studio', '/api/projects/from-export', {method: 'POST', body: JSON.stringify(b), timeoutMs: START_TIMEOUT_MS});
    const refusedFor = (/** @type {any} */ e, /** @type {string} */ code) => e?.status === 400 && e.detail?.code === code;
    if (!stageplay) return {id: (await post(body)).id, stageplay: false, script: false};
    if (text !== null) {
      try {
        return {id: (await post({...body, stageplay, stageplayText: text})).id, stageplay: true, script: true};
      } catch (e) {
        if (refusedFor(e, 'bad-stageplay-text')) log('warn', 'handoff', 'Studio refused the script of the stage play; making the project with the play and without its script', {code: 'bad-stageplay-text', bytes: Buffer.byteLength(text)}, e);
        else if (refusedFor(e, 'bad-stageplay')) {
          log('warn', 'handoff', 'Studio refused the project with its stage play; making it from the audio alone', {code: 'bad-stageplay'}, e);
          return {id: (await post(body)).id, stageplay: false, script: false};
        } else throw e;
      }
    }
    try {
      return {id: (await post({...body, stageplay})).id, stageplay: true, script: false};
    } catch (e) {
      if (!refusedFor(e, 'bad-stageplay')) throw e;
      log('warn', 'handoff', 'Studio refused the project with its stage play; making it from the audio alone', {code: /** @type {any} */ (e).detail?.code ?? null}, e);
    }
    return {id: (await post(body)).id, stageplay: false, script: false};
  };

  // ---------------------------------------------------------------- Scribe → the Channelverse

  /** Why Studio cannot be asked now, or null when it can. */
  const studioDown = async () => {
    const status = await deps.studioStatus();
    return status.available ? null : (status.reason ?? 'Studio is not running.');
  };

  /** What a failed Studio request means to Scribe, in words. */
  const studioFailure = (/** @type {any} */ e, /** @type {string} */ what) =>
    e?.name === 'TimeoutError' ? `Studio did not answer within ${VERSE_TIMEOUT_MS / 1000} s.` : e?.code === 'not-running' ? 'Studio is not running.' : `Studio could not ${what}: ${e?.message ?? String(e)}`;

  /**
   * The Channelverse characters, as Studio lists them (its order kept: the stacks the channel
   * prefers come first), or why they cannot be listed now.
   * @returns {Promise<{available: true, characters: unknown[]} | {available: false, reason: string}>}
   */
  const verseCharacters = async () => {
    const t0 = performance.now();
    const down = await studioDown();
    if (down) {
      log('info', 'verse', 'Channelverse characters not listed: Studio cannot be asked now', {reason: down});
      return {available: false, reason: down};
    }
    let out;
    try {
      out = await deps.serverFetch('studio', '/api/verse/characters', {timeoutMs: VERSE_TIMEOUT_MS});
    } catch (e) {
      const err = /** @type {any} */ (e);
      log(isRefusal(err) ? 'warn' : 'error', 'verse', 'Studio did not list the Channelverse characters', {status: err?.status ?? null, code: err?.code ?? null, timedOut: err?.name === 'TimeoutError', ms: since(t0)}, e);
      return {available: false, reason: studioFailure(err, 'list the Channelverse characters')};
    }
    if (!Array.isArray(out?.characters)) {
      log('error', 'verse', 'Studio answered without a list of characters', {keys: out && typeof out === 'object' ? Object.keys(out) : typeof out, ms: since(t0)});
      return {available: false, reason: 'Studio answered without a list of characters.'};
    }
    log('debug', 'verse', 'Channelverse characters listed', {characters: out.characters.length, ms: since(t0)});
    return {available: true, characters: out.characters};
  };

  /**
   * Stores a Fish Audio voice on a Channelverse character, or clears it with `voice: null`.
   * @param {{id?: unknown, voice?: unknown}} p
   * @returns {Promise<{ok: true} | {ok: false, code: 'busy' | 'gone' | 'unavailable' | 'invalid', reason: string}>}
   */
  const verseSetVoice = async (p) => {
    const t0 = performance.now();
    const {id, voice} = p ?? {};
    const invalid = (/** @type {string} */ reason) => {
      log('warn', 'verse', 'voice link refused before it reached Studio', {id: typeof id === 'string' ? id.slice(0, 80) : typeof id, code: 'invalid', reason});
      return /** @type {const} */ ({ok: false, code: 'invalid', reason});
    };
    if (typeof id !== 'string' || !VERSE_ID_RE.test(id)) return invalid('id must be a Channelverse entry id');
    if (voice === undefined) return invalid('voice must be a Fish Audio voice, or null to clear it');
    /** @type {{provider: 'fish', id: string, title: string} | null} */
    let clean = null;
    if (voice !== null) {
      const v = /** @type {any} */ (voice);
      if (!v || typeof v !== 'object' || v.provider !== 'fish') return invalid('voice must be a Fish Audio voice ({provider: "fish", id, title}), or null to clear it');
      if (typeof v.id !== 'string' || !VERSE_ID_RE.test(v.id)) return invalid('voice.id is not a Fish Audio voice id');
      if (typeof v.title !== 'string' || v.title.length > MAX_VOICE_TITLE) return invalid(`voice.title must be text of at most ${MAX_VOICE_TITLE} characters`);
      clean = {provider: 'fish', id: v.id, title: v.title};
    }
    const down = await studioDown();
    if (down) {
      log('info', 'verse', 'voice link not stored: Studio cannot be asked now', {id, code: 'unavailable', reason: down});
      return {ok: false, code: 'unavailable', reason: down};
    }
    try {
      await deps.serverFetch('studio', `/api/verse/entries/${encodeURIComponent(id)}/voice`, {method: 'PUT', body: JSON.stringify({voice: clean}), timeoutMs: VERSE_TIMEOUT_MS});
    } catch (e) {
      const err = /** @type {any} */ (e);
      const code = err?.status === 404 ? 'gone' : err?.status === 409 ? 'busy' : err?.status === 400 ? 'invalid' : 'unavailable';
      const reason =
        code === 'gone'
          ? `The Channelverse has no character “${id}”.`
          : code === 'busy'
            ? 'The Channelverse is being changed by another job. Try again when it is done.'
            : code === 'invalid'
              ? `Studio refused the voice: ${err.message}`
              : studioFailure(err, 'store the voice');
      log(code === 'unavailable' ? 'error' : 'warn', 'verse', 'Studio did not store the voice link', {id, voice: clean?.id ?? null, code, status: err?.status ?? null, studioCode: err?.detail?.code ?? null, ms: since(t0)}, e);
      return {ok: false, code, reason};
    }
    log('info', 'verse', clean ? 'voice linked on a Channelverse character' : 'voice cleared on a Channelverse character', {id, voice: clean?.id ?? null, ms: since(t0)});
    return {ok: true};
  };

  // ---------------------------------------------------------------- a program → Home's Settings

  /**
   * Shows Home → Settings at one of its sections (the Voices section unless another is named).
   * @param {{section?: unknown} | undefined} p
   * @returns {{ok: true}}
   */
  const openSettings = (p) => {
    const section = p?.section ?? 'voices';
    if (typeof section !== 'string' || !Object.hasOwn(SETTINGS_ANCHORS, section)) {
      log('warn', 'open-settings', 'refused: unknown section of Settings', {section: String(section).slice(0, 40)});
      throw badRequest(`section must be one of ${Object.keys(SETTINGS_ANCHORS).join(', ')}`);
    }
    deps.showHome('settings', SETTINGS_ANCHORS[/** @type {keyof typeof SETTINGS_ANCHORS} */ (section)]);
    log('info', 'open-settings', 'Settings opened at a program\'s request', {section});
    return {ok: true};
  };

  return {openRekordProject, revoiceStudioProject, revoiceTargets, createFromExport, verseCharacters, verseSetVoice, openSettings};
};

// ---------------------------------------------------------------- the stage play of a Rekord project

/**
 * The stage play a Rekord project was voiced from (`<project>/stageplay/stage.json`, written by
 * Scribe), checked as Studio checks it, for the Studio project made from the project's export.
 * Null when there is none; a play that cannot be read or is not valid is logged and left out, so
 * the export still reaches Studio. The folder is matched to the project that sent the export by
 * its id, so the untitled project never picks up the play of a saved project called "Untitled".
 * @param {{rekordProjects: string | null, rekordName: unknown, rekordId: unknown, log: import('./log.js').Log}} o
 * @returns {object | null}
 */
export const readStageplay = ({rekordProjects, rekordName, rekordId, log}) => {
  if (!rekordProjects) {
    log('warn', 'handoff', 'the Rekord projects folder is not known; no stage play is looked for', {});
    return null;
  }
  const name = typeof rekordName === 'string' ? rekordName.trim() : '';
  if (!REKORD_NAME_RE.test(name) || name.endsWith('.')) {
    log('warn', 'handoff', 'the Rekord project name breaks Rekord\'s name rule; no stage play is looked for', {rekordName: String(rekordName ?? '').slice(0, 80)});
    return null;
  }
  const dir = path.join(rekordProjects, name);
  const file = path.join(dir, 'stageplay', 'stage.json');
  const skip = (/** @type {string} */ why, /** @type {Record<string, unknown>} */ extra = {}, /** @type {unknown} */ e = undefined) => {
    log('warn', 'handoff', `the stage play is left out: ${why}; the export is handed off without it`, {file, ...extra}, e);
    return null;
  };
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (e) {
    const code = /** @type {NodeJS.ErrnoException} */ (e).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      log('debug', 'handoff', 'the Rekord project has no stage play', {project: name});
      return null;
    }
    return skip('it cannot be read', {code}, e);
  }
  if (!stat.isFile()) return skip('it is not a file');
  if (stat.size > STAGEPLAY_MAX_BYTES) return skip('it is larger than 4 MB', {bytes: stat.size});
  if (typeof rekordId !== 'string' || !REKORD_ID_RE.test(rekordId)) return skip('the export did not say which Rekord project it came from', {rekordId: String(rekordId ?? '').slice(0, 40)});
  let folderId;
  try {
    folderId = JSON.parse(fs.readFileSync(path.join(dir, 'links.json'), 'utf8'))?.id ?? null;
  } catch (e) {
    return skip('the Rekord project\'s links.json cannot be read', {}, e);
  }
  if (folderId !== rekordId) return skip('the folder of that name is another Rekord project', {rekordId, folderId: typeof folderId === 'string' ? folderId : null});
  let play;
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (Buffer.byteLength(text) > STAGEPLAY_MAX_BYTES) return skip('it is larger than 4 MB', {bytes: Buffer.byteLength(text)});
    play = JSON.parse(text);
  } catch (e) {
    return skip(/** @type {Error} */ (e).name === 'SyntaxError' ? 'it is not valid JSON' : 'it cannot be read', {}, e);
  }
  if (!play || typeof play !== 'object' || Array.isArray(play)) return skip('it is not an object');
  if (play.format !== 'ensemble-stageplay') return skip('it is not an Ensemble stage play', {format: typeof play.format === 'string' ? play.format.slice(0, 40) : typeof play.format});
  if (play.version !== 1) return skip('it is of another format version', {version: play.version ?? null});
  if (!Array.isArray(play.scenes) || !Array.isArray(play.cast)) return skip('it has no scenes or no cast');
  const bytes = Buffer.byteLength(JSON.stringify(play));
  if (bytes > STAGEPLAY_MAX_BYTES) return skip('it is larger than 4 MB', {bytes});
  log('info', 'handoff', 'the Rekord project\'s stage play goes to Studio with the export', {project: name, scenes: play.scenes.length, cast: play.cast.length, bytes});
  return play;
};

/**
 * The script of the stage play a Rekord project was voiced from (`<project>/stageplay/play.md`,
 * written by Scribe beside `stage.json`), for the Studio project made from the project's export.
 * It is read under the rule the play itself is read under: only from the folder Rekord's name
 * rule allows, and only when that folder is the project that sent the export, by its id. Null
 * when there is none; a script that cannot be read or is not one is logged and left out, and the
 * play and the export still reach Studio.
 * @param {{rekordProjects: string | null, rekordName: unknown, rekordId: unknown, log: import('./log.js').Log}} o
 * @returns {string | null}
 */
export const readStageplayText = ({rekordProjects, rekordName, rekordId, log}) => {
  if (!rekordProjects) {
    log('warn', 'handoff', 'the Rekord projects folder is not known; no script of a stage play is looked for', {});
    return null;
  }
  const name = typeof rekordName === 'string' ? rekordName.trim() : '';
  if (!REKORD_NAME_RE.test(name) || name.endsWith('.')) {
    log('warn', 'handoff', 'the Rekord project name breaks Rekord\'s name rule; no script of a stage play is looked for', {rekordName: String(rekordName ?? '').slice(0, 80)});
    return null;
  }
  const dir = path.join(rekordProjects, name);
  const file = path.join(dir, 'stageplay', 'play.md');
  const skip = (/** @type {string} */ why, /** @type {Record<string, unknown>} */ extra = {}, /** @type {unknown} */ e = undefined) => {
    log('warn', 'handoff', `the script of the stage play is left out: ${why}; the play is handed off without it`, {file, ...extra}, e);
    return null;
  };
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (e) {
    const code = /** @type {NodeJS.ErrnoException} */ (e).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      log('debug', 'handoff', 'the Rekord project has no script of its stage play', {project: name});
      return null;
    }
    return skip('it cannot be read', {code}, e);
  }
  if (!stat.isFile()) return skip('it is not a file');
  if (stat.size > STAGEPLAY_TEXT_MAX_BYTES) return skip('it is larger than 1 MB', {bytes: stat.size});
  if (typeof rekordId !== 'string' || !REKORD_ID_RE.test(rekordId)) return skip('the export did not say which Rekord project it came from', {rekordId: String(rekordId ?? '').slice(0, 40)});
  let folderId;
  try {
    folderId = JSON.parse(fs.readFileSync(path.join(dir, 'links.json'), 'utf8'))?.id ?? null;
  } catch (e) {
    return skip('the Rekord project\'s links.json cannot be read', {}, e);
  }
  if (folderId !== rekordId) return skip('the folder of that name is another Rekord project', {rekordId, folderId: typeof folderId === 'string' ? folderId : null});
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return skip('it cannot be read', {}, e);
  }
  if (Buffer.byteLength(text) > STAGEPLAY_TEXT_MAX_BYTES) return skip('it is larger than 1 MB', {bytes: Buffer.byteLength(text)});
  if (text.includes('\0')) return skip('it is not text');
  if (!text.trim()) return skip('it is empty');
  log('info', 'handoff', 'the script of the Rekord project\'s stage play goes to Studio with it', {project: name, bytes: Buffer.byteLength(text)});
  return text;
};
