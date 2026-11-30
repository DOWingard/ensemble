// Exports that go on to Studio, through the application (Rekord cannot reach Studio itself):
//   - a new Studio project made from an exported WAV (`handoff-to-studio`);
//   - an existing Studio project made from this Rekord project gets the WAV as its new voiceover
//     (`revoice-studio-project`); which projects qualify, and whether each can take it now, is
//     Studio's answer to `handoff-status`.
// The exported WAV is written before any of this and never touched here, so a refusal, a cancel
// or a failure leaves it in place and the export can be sent again. A success is recorded in the
// Rekord project's links, found by its stable id, so a rename or a switch during the call (the
// application may be waiting for the user) cannot lose it.
import path from 'node:path';

/** Studio project ids, as Studio makes them. */
export const STUDIO_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const NO_HOST_REASON = 'This needs Rekord to be running inside Ensemble.';

const httpError = (status, message, code) => Object.assign(new Error(message), { status, ...(code ? { detail: { code } } : {}) });
const text = (v, max = 4000) => (typeof v === 'string' ? v.slice(0, max) : '');

/**
 * @param {{
 *   callHost: (method: string, params?: Record<string, unknown>, opts?: {timeoutMs?: number}) => Promise<any>,
 *   hasHost: () => boolean,
 *   store: {
 *     current: {name: string},
 *     idOf: () => string | null,
 *     links: () => {id: string, studio: {id: string, name: string, export: string, at: string}[]},
 *     recordLink: (rekordId: string, link: {id: string, name: string, export: string, at: string}) => {id: string, studio: object[]} | null,
 *     dropLinks: (rekordId: string, studioIds: string[]) => unknown,
 *   },
 *   log: Record<'debug' | 'info' | 'warn' | 'error', (message: string, extra?: Record<string, unknown>) => void>,
 *   now?: () => Date,
 * }} deps
 */
export function createHandoff({ callHost, hasHost, store, log, now = () => new Date() }) {
  /**
   * Whether an export can go to Studio now, and the Studio projects made from the open Rekord
   * project (`targets`, empty when there are none or Studio cannot say).
   */
  async function status() {
    const rekordId = store.idOf();
    if (!hasHost()) return { available: false, reason: NO_HOST_REASON, targets: [] };
    try {
      const out = await callHost('handoff-status', { rekordId }, { timeoutMs: 10_000 });
      const targets = Array.isArray(out?.targets) ? out.targets : [];
      log.debug('hand-off status', { available: out?.available === true, targets: targets.length });
      return { ...out, targets };
    } catch (err) {
      log.warn('could not ask the application about Studio', { err, code: err.code, rekordId });
      return { available: false, reason: `The application did not answer (${err.message}).`, targets: [] };
    }
  }

  /** The open project's id and the Studio projects recorded as made from it. */
  function links() {
    const l = store.links();
    return { id: l.id, studio: l.studio };
  }

  /**
   * Send an exported WAV to Studio: as a new project, or with `target` as the new voiceover of an
   * existing one. Answers `{ok: true, id, name, replaced?, links}`, `{ok: false, reason, code?}`
   * or `{cancelled: true}`.
   * @param {{path?: unknown, name?: unknown, brief?: unknown, mode?: unknown, visuals?: unknown, fillAudioFx?: unknown, target?: unknown}} body
   */
  async function send(body) {
    const file = body?.path;
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw httpError(400, 'an absolute path is required', 'bad-request');
    const target = body.target ?? null;
    if (target !== null && (typeof target !== 'string' || !STUDIO_ID_RE.test(target))) throw httpError(400, 'That is not a Studio project', 'bad-target');
    if (!hasHost()) throw httpError(501, target ? 'Updating a Studio project needs the Ensemble application' : 'Creating a Studio project needs the Ensemble application', 'no-host');
    const rekordId = store.idOf();
    const rekordName = store.current.name;
    const t0 = performance.now();
    log.info(target ? 'sending a voiceover to a Studio project' : 'sending an export to a new Studio project', { target, rekordId, file });
    let out;
    try {
      // No timeout: the application may be waiting for the user's answer about Studio's open project.
      out = target
        ? await callHost('revoice-studio-project', { path: file, target, rekordId, rekordName }, { timeoutMs: 0 })
        : await callHost(
            'handoff-to-studio',
            { path: file, name: text(body.name, 200), brief: text(body.brief), mode: body.mode, visuals: body.visuals, fillAudioFx: body.fillAudioFx === true, rekordId, rekordName },
            { timeoutMs: 0 },
          );
    } catch (err) {
      log.error('the hand-off to Studio failed; the export is kept', { err, code: err.code, file, target });
      throw httpError(err.code === 'no-host' ? 501 : 502, `Studio could not be reached: ${err.message}`, err.code === 'no-host' ? 'no-host' : 'host-failed');
    }
    const ms = Math.round(performance.now() - t0);
    if (out?.cancelled) {
      log.info('hand-off cancelled; the export is kept', { file, target, ms });
      return { cancelled: true };
    }
    if (!out?.ok) {
      const reason = text(out?.reason, 500) || 'Studio did not take the export.';
      const code = typeof out?.code === 'string' ? out.code : undefined;
      log.warn('Studio refused the export; it is kept', { reason, code, file, target, ms });
      if (target && (code === 'not-found' || code === 'not-linked')) {
        try {
          store.dropLinks(rekordId, [target]);
        } catch (err) {
          log.error('could not forget a Studio link that no longer holds', { err, rekordId, target });
        }
      }
      return { ok: false, reason, ...(code ? { code } : {}) };
    }
    const id = typeof out.id === 'string' && out.id ? out.id : target;
    const known = target ? store.links().studio.find((l) => l.id === target)?.name : undefined;
    const name = text(out.name, 200) || (!target && text(body.name, 200).trim()) || known || rekordName;
    let recorded = null;
    try {
      recorded = store.recordLink(rekordId, { id, name, export: file, at: now().toISOString() });
    } catch (err) {
      // The Studio project exists and records where it came from; only this side's list is short.
      log.error('the Studio link could not be recorded', { err, rekordId, id });
    }
    log.info(target ? 'voiceover sent to a Studio project' : 'Studio project created from an export', { id, target, file, ms });
    return { ok: true, id, name, ...(target ? { replaced: true } : {}), links: recorded ? { id: recorded.id, studio: recorded.studio } : null };
  }

  /** Show a Studio project in the Studio tab (the application may ask about unsaved work first). */
  async function openStudio(id) {
    if (typeof id !== 'string' || !STUDIO_ID_RE.test(id)) throw httpError(400, 'a Studio project id is required', 'bad-request');
    if (!hasHost()) throw httpError(501, 'Opening a Studio project needs the Ensemble application', 'no-host');
    try {
      return await callHost('open-studio-project', { id }, { timeoutMs: 0 });
    } catch (err) {
      log.warn('could not open the Studio project', { err, code: err.code, id });
      throw httpError(err.code === 'no-host' ? 501 : 409, err.message, err.code);
    }
  }

  return { status, links, send, openStudio };
}
