// HTTP routes of the generated sound effects: the engines and their state, installing an engine
// through the application, and the stage that fills a build with sounds (its state, start, stop).
// The API router mounts them with one call.
import {HostError, callHost, hasHost} from '@ensemble/bridge';
import type express from 'express';
import {SCENE_ID_RE} from '../../shared/types';
import {readMemo} from '../build/scaffold';
import {cancelSound, isSoundRunning, startSound} from '../build/sound';
import {log} from '../log';
import {badRequest, conflict} from '../projects/errors';
import type {RouteKit} from '../routeKit';
import {sfxDeps} from './deps';
import {listEngines} from './engines/index';
import {sandboxMode} from './engines/sandbox';

/** What the application can install, by its dependency id. */
const INSTALLABLE = new Set(['sfx', 'csound']);

export function mountSfxRoutes(r: express.Router, kit: RouteKit): void {
  const {h, existing, bodyOf} = kit;

  r.get(
    '/sfx/engines',
    h('GET /sfx/engines', async () => ({engines: await listEngines(), isolation: await sandboxMode(), canInstall: hasHost()})),
  );

  // Installing runs in the application (it owns the tools folder and the one-install-at-a-time
  // rule); this waits for it to finish, however long that takes.
  r.post(
    '/sfx/engines/:id/install',
    h('POST /sfx/engines/:id/install', async (req, res) => {
      const id = String(req.params.id);
      if (!INSTALLABLE.has(id)) throw badRequest('unknown engine');
      const noHost = () => Object.assign(conflict('Installing a sound engine needs the Ensemble application; this copy of Studio runs outside it.'), {code: 'no-host'});
      if (!hasHost()) throw noHost();
      let out: {ok: true} | {ok: false; reason: string};
      try {
        out = await callHost<{ok: true} | {ok: false; reason: string}>('install-sound-engine', {id}, {timeoutMs: 0});
      } catch (e) {
        if (e instanceof HostError && e.code === 'no-host') throw noHost();
        log('error', 'sfx', 'the application could not be asked to install a sound engine', {engine: id, trace: kit.trace(res)}, e);
        res.status(502).json({error: (e as Error).message});
        return undefined;
      }
      if (!out.ok) {
        log('warn', 'sfx', 'a sound engine install failed', {engine: id, reason: out.reason, trace: kit.trace(res)});
        res.status(502).json({error: out.reason});
        return undefined;
      }
      log('info', 'sfx', 'sound engine installed', {engine: id, trace: kit.trace(res)});
      return {ok: true, engines: await listEngines()};
    }),
  );

  r.get(
    '/projects/:id/sound',
    h('GET /projects/:id/sound', async (req) => {
      const {id, dir, project} = await existing(req);
      const memo = readMemo(dir).sound ?? {};
      const mix = await sfxDeps.audio.readMix(id);
      const live = new Set(mix.channels.flatMap((c) => c.clips.map((k) => k.id)));
      const scenes: Record<string, {state: 'done' | 'failed'; clips: number; silent: boolean; note: string}> = {};
      let designerClips = 0;
      for (const [scene, m] of Object.entries(memo)) {
        const clips = m.clips.filter((k) => live.has(k)).length;
        designerClips += clips;
        scenes[scene] = {state: m.state, clips, silent: m.silent, note: m.note};
      }
      return {progress: project.build.sound ?? null, running: isSoundRunning(id), scenes, designerClips};
    }),
  );

  r.post(
    '/projects/:id/sound/run',
    h('POST /projects/:id/sound/run', async (req, res) => {
      const {id, project} = await existing(req);
      const body = bodyOf(req);
      let scenes: string[] | undefined;
      if (body.scenes !== undefined) {
        if (!Array.isArray(body.scenes) || body.scenes.some((s) => typeof s !== 'string' || !SCENE_ID_RE.test(s))) throw badRequest('scenes must be a list of scene ids');
        const known = new Set(project.scenes.map((s) => s.id));
        const unknown = (body.scenes as string[]).filter((s) => !known.has(s));
        if (unknown.length) throw badRequest(`unknown scene id: ${unknown.join(', ')}`);
        scenes = body.scenes as string[];
      }
      if (body.replace !== undefined && typeof body.replace !== 'boolean') throw badRequest('replace must be true or false');
      const out = await startSound(id, {scenes, replace: body.replace === true, origin: 'manual'});
      res.status(202);
      return {total: out.total};
    }),
  );

  r.post(
    '/projects/:id/sound/stop',
    h('POST /projects/:id/sound/stop', async (req) => {
      const {id} = await existing(req);
      return {stopped: await cancelSound(id, 'stopped by the creator')};
    }),
  );
}
