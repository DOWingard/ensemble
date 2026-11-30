// HTTP routes of the Channelverse's episodes: the list, one episode with its script, its video
// (with range requests, so the player can seek) and poster, showing its file in the file manager,
// and deleting it. Mounted with the other Channelverse routes.
import {callHost, type HostError} from '@ensemble/bridge';
import type express from 'express';
import type {Request, Response} from 'express';
import {PROJECT_ID_RE, type EpisodeDetail, type EpisodeView} from '../../shared/types';
import {log} from '../log';
import {badRequest, conflict, notFound} from '../projects/errors';
import type {RouteKit} from '../routeKit';
import {broadcastEpisodes, deleteEpisode, episodeDetail, episodeFile, episodesView} from './episodes';

/** The episode id a request names (a project id); 400 for anything else. */
const idOf = (req: Request): string => {
  const id = String(req.params.id);
  if (!PROJECT_ID_RE.test(id)) throw badRequest('the id is not an episode id');
  return id;
};

export function mountEpisodeRoutes(r: express.Router, kit: RouteKit): void {
  const {h, trace} = kit;

  r.get(
    '/verse/episodes',
    h('GET /verse/episodes', async (_req, res): Promise<{episodes: EpisodeView[]}> => {
      const t0 = performance.now();
      const episodes = await episodesView();
      log('info', 'api', 'episodes listed', {episodes: episodes.length, ms: Math.round(performance.now() - t0), trace: trace(res)});
      return {episodes};
    }),
  );

  r.get(
    '/verse/episodes/:id',
    h('GET /verse/episodes/:id', (req, res): EpisodeDetail => {
      const detail = episodeDetail(idOf(req));
      log('info', 'api', 'episode shown', {id: detail.episode.id, links: detail.episode.links.length, script: detail.script !== null, trace: trace(res)});
      return detail;
    }),
  );

  const media = (which: 'video' | 'poster') => (req: Request, res: Response) => {
    const route = `GET /verse/episodes/:id/${which}`;
    try {
      const file = episodeFile(idOf(req), which);
      // A poster's address names the export it is of (?v=), so it may be kept; a video is large
      // and is asked for again, in ranges, whenever it is played.
      kit.sendMedia(req, res, route, file, which === 'poster' && typeof req.query.v === 'string' && req.query.v !== '');
    } catch (e) {
      kit.fail(req, res, route, e);
    }
  };
  r.get('/verse/episodes/:id/video', media('video'));
  r.get('/verse/episodes/:id/poster', media('poster'));

  r.post(
    '/verse/episodes/:id/reveal',
    h('POST /verse/episodes/:id/reveal', async (req, res) => {
      const id = idOf(req);
      const target = episodeFile(id, 'video');
      try {
        await callHost('reveal', {path: target});
      } catch (e) {
        const code = (e as HostError)?.code;
        log(code === 'no-host' ? 'warn' : 'error', 'api', 'could not show the episode in its folder', {id, target, code, trace: trace(res)}, e);
        if (code === 'no-host') throw conflict('Showing a file needs the Ensemble application; this server was started on its own');
        if (code === 'missing') throw notFound(`the video is no longer at ${target}`);
        throw conflict(`the episode could not be shown: ${(e as Error).message}`);
      }
      log('info', 'api', 'episode shown in its folder', {id, target, trace: trace(res)});
      res.status(204).end();
    }),
  );

  r.delete(
    '/verse/episodes/:id',
    h('DELETE /verse/episodes/:id', async (req, res): Promise<{episodes: EpisodeView[]}> => {
      const id = idOf(req);
      if (!(await deleteEpisode(id))) throw notFound(`no episode "${id}"`);
      log('info', 'api', 'episode deleted', {id, trace: trace(res)});
      await broadcastEpisodes();
      return {episodes: await episodesView()};
    }),
  );
}
