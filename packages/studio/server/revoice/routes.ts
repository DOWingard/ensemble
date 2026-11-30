// HTTP routes of the voiceover replacement: which projects can take a new voiceover, starting one,
// answering its question, cancelling and retrying it, and opening the Rekord project a Studio
// project was made from. The API router mounts them with one call.
import type express from 'express';
import type {Response} from 'express';
import {REKORD_ID_RE} from '../../shared/revoice';
import {log} from '../log';
import {StudioError, badRequest, conflict} from '../projects/errors';
import type {RouteKit} from '../routeKit';
import {answerRevoice, cancelRevoice, checkRevoice, dismissRevoice, openRekordFor, refuseUnlinked, retryRevoice, revoiceTargets, startRevoice} from './job';
import {revoiceView} from './snapshot';

const coded = <E extends Error>(e: E, code: string): E & {code: string} => Object.assign(e, {code});

export function mountRevoiceRoutes(r: express.Router, kit: RouteKit): void {
  const {h, existing, bodyOf, trace} = kit;

  /** The exported file a request names; a refusal of the file itself carries the code bad-file. */
  const fileOf = async (raw: unknown, res: Response): Promise<string> => {
    try {
      return await kit.exportedFile(raw, res);
    } catch (e) {
      if (e instanceof StudioError && (e as {code?: unknown}).code === undefined) throw coded(e, 'bad-file');
      throw e;
    }
  };

  /** Rebuilding scenes needs the agent; replacing the voiceover alone does not. */
  const needClaude = (what: string) => {
    if (kit.health().tools.claude) return;
    log('warn', 'api', 'refused: Claude Code is not available to rebuild scenes', {what});
    throw coded(conflict('Claude Code is not available, so the changed scenes cannot be rebuilt. Install it and sign in, then try again.'), 'no-claude');
  };

  r.get(
    '/revoice/targets',
    h('GET /revoice/targets', async (req) => {
      const rekordId = req.query.rekordId;
      if (typeof rekordId !== 'string' || !REKORD_ID_RE.test(rekordId)) throw coded(badRequest('rekordId must be a Rekord project id'), 'bad-request');
      return {targets: await revoiceTargets(rekordId)};
    }),
  );

  r.post(
    '/projects/:id/revoice/check',
    h('POST /projects/:id/revoice/check', async (req, res) => {
      const {id, project} = await existing(req);
      const body = bodyOf(req);
      refuseUnlinked(project, body.rekordId);
      await fileOf(body.path, res);
      return checkRevoice(id, 'check');
    }),
  );

  r.post(
    '/projects/:id/revoice',
    h('POST /projects/:id/revoice', async (req, res) => {
      const {id, project} = await existing(req);
      const body = bodyOf(req);
      const rekordId = refuseUnlinked(project, body.rekordId);
      const rekordName = typeof body.rekordName === 'string' ? body.rekordName.trim().slice(0, 200) : '';
      if (!rekordName) throw coded(badRequest('rekordName must name the Rekord project'), 'bad-request');
      const file = await fileOf(body.path, res);
      const {job} = await startRevoice(id, {file, rekordId, rekordName});
      log('info', 'api', 'voiceover replacement started', {id, job, trace: trace(res)});
      res.status(202).json({ok: true, id, job});
    }),
  );

  r.get(
    '/projects/:id/revoice',
    h('GET /projects/:id/revoice', async (req) => {
      const {dir} = await existing(req);
      return {revoice: revoiceView(dir)};
    }),
  );

  r.post(
    '/projects/:id/revoice/answer',
    h('POST /projects/:id/revoice/answer', async (req, res) => {
      const {id} = await existing(req);
      const body = bodyOf(req);
      const choice = body.choice;
      if (choice !== 'scoped' && choice !== 'new-project' && choice !== 'cancel') throw coded(badRequest('choice must be scoped, new-project or cancel'), 'bad-choice');
      // Keeping every changed scene as it is takes the new voiceover without an agent.
      if (choice === 'scoped' && !(Array.isArray(body.beats) && body.beats.length === 0)) needClaude('answer');
      const out = await answerRevoice(id, choice, body.beats);
      log('info', 'api', 'voiceover replacement answered', {id, choice, trace: trace(res)});
      if (choice === 'scoped') {
        res.status(202).json({ok: true});
        return undefined;
      }
      return {ok: true, ...out};
    }),
  );

  r.post(
    '/projects/:id/revoice/cancel',
    h('POST /projects/:id/revoice/cancel', async (req, res) => {
      const {id} = await existing(req);
      const out = await cancelRevoice(id);
      log('info', 'api', 'voiceover replacement cancelled', {id, ...out, trace: trace(res)});
      return {ok: true, ...out};
    }),
  );

  r.post(
    '/projects/:id/revoice/retry',
    h('POST /projects/:id/revoice/retry', async (req, res) => {
      const {id} = await existing(req);
      needClaude('retry');
      await retryRevoice(id);
      log('info', 'api', 'voiceover replacement retried', {id, trace: trace(res)});
      res.status(202).json({ok: true});
      return undefined;
    }),
  );

  r.post(
    '/projects/:id/revoice/dismiss',
    h('POST /projects/:id/revoice/dismiss', async (req) => {
      const {id} = await existing(req);
      await dismissRevoice(id);
      return {ok: true};
    }),
  );

  // Waits while Rekord asks about its own unsaved work, so the page sends it without a time limit.
  r.post(
    '/projects/:id/host/open-rekord',
    h('POST /projects/:id/host/open-rekord', async (req, res) => {
      const {id} = await existing(req);
      const out = await openRekordFor(id);
      if (out.ok) return out;
      log('warn', 'api', 'Open in Rekord refused', {id, code: out.code, status: out.status, trace: trace(res)});
      res.status(out.status).json({error: out.error, code: out.code});
      return undefined;
    }),
  );
}
