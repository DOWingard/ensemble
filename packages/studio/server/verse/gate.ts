// The Channelverse is reached by a project id, so every project route can be asked for it. It is
// no project, though: it is not saved, built, exported or arranged. This middleware stands ahead
// of the project routes and lets only the listed ones answer for it. Everything else is refused,
// so a project route added later does nothing to the Channelverse until it is listed here.
import type {RequestHandler} from 'express';
import {VERSE_ID} from '../../shared/verse';
import {log} from '../log';
import {refuseVerse} from '../projects/errors';

/**
 * The project routes that answer for the Channelverse, written as the router registers them
 * ("METHOD path"): its view, the stand-in timings and the style its pages are drawn with; its
 * chat (with the images attached to a message) and undo; the stills and thumbnails of its pages; a still of a page on request; and what
 * its agents run from the command line (the check, a still, the view and the timings).
 */
export const VERSE_ROUTES: readonly string[] = [
  'GET /projects/:id',
  'GET /projects/:id/timings',
  'GET /projects/:id/style',
  'GET /projects/:id/chat',
  'POST /projects/:id/chat',
  'POST /projects/:id/chat/images',
  'POST /projects/:id/chat/stop',
  'POST /projects/:id/chat/clear',
  'POST /projects/:id/undo',
  'GET /projects/:id/files/*path',
  'POST /projects/:id/render',
  'POST /projects/:id/stills',
  'POST /projects/:id/check',
];

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A listed route as a test of a request path: `:name` stands for one segment, `*name` for the
 * rest of the path. Like the router, it ignores case and a trailing slash. */
const compile = (route: string): {method: string; path: RegExp} => {
  const [method, pattern] = route.split(' ');
  const segments = pattern
    .split('/')
    .filter(Boolean)
    .map((seg) => (seg.startsWith(':') ? '[^/]+' : seg.startsWith('*') ? '.+' : escapeRe(seg)));
  return {method, path: new RegExp(`^/${segments.join('/')}/?$`, 'i')};
};
const ALLOWED = VERSE_ROUTES.map(compile);

/** Why the Channelverse does not answer, by the first word of the route below the project. */
const WHY: Record<string, string> = {
  save: 'is not saved: every change to it takes effect at once',
  'save-as': 'is not saved: every change to it takes effect at once',
  discard: 'has nothing to discard: use Undo',
  build: 'is not built',
  review: 'is not built',
  'kernel-sheets': 'is not built',
  style: 'has no style of its own',
  export: 'cannot be exported',
  'reveal-export': 'cannot be exported',
};

const whyNot = (method: string, rest: string): string => {
  const noun = rest.split('/').filter(Boolean)[0]?.toLowerCase();
  if (noun === undefined) return method === 'GET' ? 'does not answer this request' : 'cannot be renamed or deleted';
  if (WHY[noun]) return WHY[noun];
  // The word comes from the request, so only a plain one is repeated in the answer.
  return /^[a-z0-9-]{1,40}$/.test(noun) ? `has no ${noun.replace(/-/g, ' ')}` : 'does not answer this request';
};

export const verseGate: RequestHandler = (req, res, next) => {
  const m = /^\/projects\/([^/]+)(\/.*)?$/i.exec(req.path);
  if (!m) return next();
  let id: string;
  try {
    id = decodeURIComponent(m[1]);
  } catch {
    // Not a readable id: the route itself answers 400.
    return next();
  }
  if (id !== VERSE_ID) return next();
  // The router answers HEAD with the GET route.
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  if (ALLOWED.some((a) => a.method === method && a.path.test(req.path))) return next();
  log('warn', 'http', 'request refused for the verse', {method: req.method, route: req.path, trace: res.locals.trace});
  try {
    refuseVerse(VERSE_ID, whyNot(method, m[2] ?? ''));
  } catch (e) {
    next(e);
  }
};
