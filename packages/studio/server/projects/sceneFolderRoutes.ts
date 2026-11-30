// The one route of scene folders: a list of folder operations for a project, applied as a whole.
// The answer carries the project as it is afterwards, so the page needs no second request.
import type express from 'express';
import type {RouteKit} from '../routeKit';
import {parseFolderOps, patchSceneFolders} from './sceneFolders';
import {getView} from './store';

export function mountSceneFolderRoutes(r: express.Router, kit: RouteKit): void {
  r.post(
    '/projects/:id/scene-folders',
    kit.h('POST /projects/:id/scene-folders', async (req, res) => {
      const {id} = await kit.existing(req);
      const ops = parseFolderOps(kit.bodyOf(req));
      const {created} = await patchSceneFolders(id, ops, kit.trace(res));
      return {view: await getView(id), created};
    }),
  );
}
