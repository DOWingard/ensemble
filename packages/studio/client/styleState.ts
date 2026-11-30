// Which style this page holds. It is fixed for the life of the page (see client/boot.ts); showing a
// project whose style differs means loading the page again for that project.
import {clog} from './log';

/** Content hash of the style the page was started with. */
export const loadedStyleHash = (): string | null => (globalThis as {__ENSEMBLE_STYLE_HASH__?: string}).__ENSEMBLE_STYLE_HASH__ ?? null;

/** Loads the page again for `projectId` (or the one in the address), which fetches that project's style first. */
export const reloadForStyle = (projectId: string | null, why: string): void => {
  const url = new URL(location.href);
  if (projectId) url.searchParams.set('project', projectId);
  clog('info', 'style', 'loading the page again for another style', {projectId, why, loaded: loadedStyleHash()?.slice(0, 12) ?? null});
  location.assign(url);
};
