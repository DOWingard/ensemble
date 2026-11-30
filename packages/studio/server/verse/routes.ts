// HTTP routes of the Channelverse: its view, search and entries, its episodes, and a project's
// own assets. The API router mounts them with one call.
import type express from 'express';
import type {Request} from 'express';
import {PROJECT_ID_RE, VERSE_ENTRY_ID_RE, VERSE_ID, type VersePatchBody} from '../../shared/types';
import {profileChannel} from '../channel';
import {log} from '../log';
import {StudioError, badRequest} from '../projects/errors';
import type {RouteKit} from '../routeKit';
import {mountAssetRoutes} from './assets';
import {mountEpisodeRoutes} from './episode-routes';
import {kernelJobView, resumeKernelBuild, startKernelBuild, stopKernelBuild} from './kernel-build';
import {entryLine, parseCategory, parseStack, searchVerse, showVerse, verseSourceFor} from './search';
import {patchEntry, syncVerse, verseBusy, verseView} from './sync';
import {listCharacters, parseVoice, setVoices} from './voices';
import {useInProject} from './writeback';

/** The project a lookup is made for (the id an agent's command line was started with), when the
 * request names one. */
const lookupProject = (req: Request): string | undefined => {
  const raw = req.query.project;
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string' || !PROJECT_ID_RE.test(raw)) throw badRequest('"project" must be a project id');
  return raw;
};

/** The fields of an entry a request may set, as it gave them. Anything else in the body is
 * refused by name, so a misspelt field is not silently dropped. */
const patchBody = (raw: Record<string, unknown>, allowed: readonly (keyof VersePatchBody)[]): VersePatchBody => {
  const unknown = Object.keys(raw).filter((k) => !(allowed as readonly string[]).includes(k));
  if (unknown.length) throw badRequest(`unknown field ${unknown.map((k) => `"${k.slice(0, 40)}"`).join(', ')}; an entry takes: ${allowed.join(', ')}`);
  const body: VersePatchBody = {};
  for (const k of allowed) {
    if (raw[k] === undefined) continue;
    if (typeof raw[k] !== 'string') throw badRequest(`${k} must be text`);
    (body as Record<string, unknown>)[k] = raw[k];
  }
  if (!Object.keys(body).length) throw badRequest(`nothing to change: give at least one of ${allowed.join(', ')}`);
  return body;
};

export function mountVerseRoutes(r: express.Router, kit: RouteKit): void {
  const {h, trace, bodyOf} = kit;

  r.get(
    '/verse',
    h('GET /verse', async (_req, res) => {
      const t0 = performance.now();
      // Files put there since the last look (by hand, by another run) show up when the tab opens.
      // While an agent is writing, what is on disk is half its work: the view shows the registry
      // as it stands and follows when the agent has finished.
      if (!verseBusy()) await syncVerse('opened');
      const view = await verseView();
      log('info', 'api', 'channelverse view', {cards: view.cards.length, ms: Math.round(performance.now() - t0), trace: trace(res)});
      return view;
    }),
  );

  // Scribe's view of the Channelverse: the characters a stage play's @Names are matched against,
  // with the voices they speak with. The application passes it through unchanged.
  r.get(
    '/verse/characters',
    h('GET /verse/characters', async (_req, res) => {
      const t0 = performance.now();
      const type = profileChannel().type;
      const characters = await listCharacters(type);
      log('info', 'api', 'channelverse characters listed', {channel: type, characters: characters.length, voiced: characters.filter((c) => c.voice).length, ms: Math.round(performance.now() - t0), trace: trace(res)});
      return {characters};
    }),
  );

  // A character's voice, linked in Scribe (or cleared with null).
  r.put(
    '/verse/entries/:id/voice',
    h('PUT /verse/entries/:id/voice', async (req, res) => {
      const id = String(req.params.id);
      if (!VERSE_ENTRY_ID_RE.test(id)) throw badRequest('the id is not a Channelverse entry id');
      const raw = bodyOf(req);
      const unknown = Object.keys(raw).filter((k) => k !== 'voice');
      if (unknown.length) throw badRequest(`unknown field ${unknown.map((k) => `"${k.slice(0, 40)}"`).join(', ')}; the body is {voice}`);
      if (!('voice' in raw)) throw badRequest('voice is missing: give a Fish Audio voice ({provider: "fish", id, title}), or null to clear it');
      const parsed = parseVoice(raw.voice);
      if ('error' in parsed) throw badRequest(parsed.error);
      const changed = await setVoices([{id, voice: parsed.voice}], 'user');
      log('info', 'api', parsed.voice ? 'channelverse voice linked' : 'channelverse voice cleared', {id, voice: parsed.voice?.id ?? null, changed: changed.length > 0, trace: trace(res)});
      return {ok: true};
    }),
  );

  r.get(
    '/verse/search',
    h('GET /verse/search', async (req, res) => {
      const project = lookupProject(req);
      const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 400) : '';
      const category = parseCategory(req.query.category);
      const stack = parseStack(req.query.stack);
      const src = await verseSourceFor(project);
      const hits = searchVerse(src.registry, q, {category, stack});
      // Every lookup an agent makes is on record: which project asked, and for what.
      log('info', 'api', 'channelverse searched', {project: project ?? null, pinned: src.pinned, chars: q.length, category: category ?? null, stack: stack ?? null, hits: hits.map((x) => x.id), trace: trace(res)});
      return {hits};
    }),
  );

  r.get(
    '/verse/entries/:id',
    h('GET /verse/entries/:id', async (req, res) => {
      const project = lookupProject(req);
      const src = await verseSourceFor(project);
      const shown = showVerse(src, String(req.params.id));
      log('info', 'api', 'channelverse entry shown', {project: project ?? null, pinned: src.pinned, id: shown.entry.id, trace: trace(res)});
      return shown;
    }),
  );

  // The creator's edits in the tab: reword, file under another category, retire.
  r.patch(
    '/verse/entries/:id',
    h('PATCH /verse/entries/:id', async (req, res) => {
      const id = String(req.params.id);
      const body = patchBody(bodyOf(req), ['status', 'description', 'category', 'kind']);
      const view = await patchEntry(id, body, 'user');
      log('info', 'api', 'channelverse entry edited', {id, fields: Object.keys(body), trace: trace(res)});
      return view;
    }),
  );

  // The Channelverse agent says what an entry is. For a file it has just written this is also
  // what registers the entry and writes its page.
  r.post(
    '/verse/entries/:id/describe',
    h('POST /verse/entries/:id/describe', async (req, res) => {
      const id = String(req.params.id);
      if (lookupProject(req) !== VERSE_ID) {
        log('warn', 'api', 'describe refused: not asked by the Channelverse agent', {id, project: typeof req.query.project === 'string' ? req.query.project : null, trace: trace(res)});
        throw new StudioError(403, 'only the Channelverse agent may describe entries');
      }
      const body = patchBody(bodyOf(req), ['description', 'category', 'kind']);
      const view = await patchEntry(id, body, 'agent');
      const card = view.cards.find((c) => c.id === id);
      log('info', 'api', 'channelverse entry described', {id, fields: Object.keys(body), trace: trace(res)});
      return {id, line: card ? entryLine(card) : null, category: card?.category ?? null, kind: card?.kind ?? null, description: card?.description ?? null, pages: (card?.pages ?? []).map((p) => p.sceneId)};
    }),
  );

  // A project's agent takes an entry as it is, instead of drawing it again.
  r.post(
    '/verse/entries/:id/use',
    h('POST /verse/entries/:id/use', async (req, res) => {
      const id = String(req.params.id);
      const project = lookupProject(req);
      if (!project) throw badRequest('"project" must name the project that takes the entry');
      const used = await useInProject(project, id);
      log('info', 'api', 'channelverse entry taken into a project', {id, project, written: used.written.length, trace: trace(res)});
      return used;
    }),
  );

  // ---- the job that populates the Channelverse from a style's specification sheet. Started by
  // the application when a style is adopted, or by the creator from the style page.
  r.post(
    '/verse/kernel-build',
    h('POST /verse/kernel-build', async (req, res) => {
      const body = bodyOf(req);
      const job = await startKernelBuild({sheet: body.sheet, comments: body.comments, reason: body.reason}, {agent: kit.health().tools.claude});
      log('info', 'api', 'channelverse build started', {job: job.id, reason: job.reason, trace: trace(res)});
      // The job runs on its own; its progress comes over the socket and from the route below.
      res.status(202).json({job});
    }),
  );

  r.get(
    '/verse/kernel-build',
    h('GET /verse/kernel-build', () => ({job: kernelJobView()})),
  );

  r.post(
    '/verse/kernel-build/stop',
    h('POST /verse/kernel-build/stop', async (_req, res) => {
      const stopped = await stopKernelBuild();
      log('info', 'api', 'channelverse build stop asked', {stopped, trace: trace(res)});
      return {stopped};
    }),
  );

  r.post(
    '/verse/kernel-build/resume',
    h('POST /verse/kernel-build/resume', async (_req, res) => {
      const job = await resumeKernelBuild({agent: kit.health().tools.claude});
      log('info', 'api', 'channelverse build resumed', {job: job.id, trace: trace(res)});
      res.status(202).json({job});
    }),
  );

  mountEpisodeRoutes(r, kit);
  mountAssetRoutes(r, kit);
}
