// The Channelverse tab's client side, driven without a page: what its slice holds and how server
// events reach it, its own conversation, the build job's strip and busy mark, its menus and its
// reference kinds. The browser is replaced by the stand-ins of clientEnv (no network, no agent,
// nothing drawn).
import assert from 'node:assert/strict';
import {after, beforeEach, test} from 'node:test';
import {VERSE_CATEGORIES, type KernelJobView, type ProjectAsset, type ProjectView, type Ref, type ServerEvent, type VerseCard, type VerseView} from '../shared/types';
import type {MenuTargets} from '../client/menu/registry';
import {env} from './clientEnv';

/** A stack the registry may not hold in this tree yet; the tab treats stacks as data. */
const STORY = 'story' as unknown as VerseCard['stack'];
type Stacks = VerseView['stacks'];

// The stand-ins have to be in place before the store is created.
const {useStudio, chatOf, chatProjectOf, chatTarget} = await import('../client/store');
const {dispatchServerEvent} = await import('../client/store/events');
const {disconnectSocket} = await import('../client/ws');
const verseStore = await import('../client/store/verse');
const {installVerseChat, jobActive, newerJob, buildShown, keepVerseSel, verseSaveText, verseWorking} = verseStore;
const utils = await import('../client/components/Verse/verseUtils');
const {buildMenu, isItem} = await import('../client/menu/registry');
await import('../client/menus/verse');
const {refKind} = await import('../client/refkinds/registry');
await import('../client/refkinds/verse');

const NOW = '2026-01-01T00:00:00.000Z';
const st = () => useStudio.getState();

const viewOf = (id: string, name = `Project ${id}`): ProjectView =>
  ({
    project: {
      version: 1,
      id,
      name,
      createdAt: NOW,
      updatedAt: NOW,
      fps: 30,
      width: 1920,
      height: 1080,
      audio: null,
      brief: '',
      mode: 'quantitative',
      build: {state: 'done'},
      scenes: [],
      timeline: {slots: []},
      agent: {sessionId: null, sessionStartedAt: null},
      exports: {},
    },
    dir: `/projects/${id}`,
    clips: [],
    totalFrames: 0,
    runtime: {},
    audioUrl: null,
    agent: {sessionId: null, busy: false, queue: 0},
    exportJob: null,
    unsaved: false,
  }) as unknown as ProjectView;

const card = (id: string, patch: Partial<VerseCard> = {}): VerseCard => ({
  id,
  category: 'characters',
  stack: 'math',
  form: 'member',
  kind: 'figure',
  variants: ['2d'],
  description: `The ${id}.`,
  version: `${id}-version-hash`,
  files: [`shared/cast/${id}.tsx`],
  status: 'active',
  createdIn: 'kernel',
  createdAt: NOW,
  updatedAt: NOW,
  history: [{version: `${id}-version-hash`, at: NOW, cause: 'kernel build'}],
  pages: [{sceneId: `m-${id}`, variant: '2d', stillUrl: null}],
  uses: [],
  ...patch,
});

const verseOf = (cards: VerseCard[], build: KernelJobView | null = null, stacks: Stacks = [{id: 'math', label: 'Math', allowed: true, lead: true}]): VerseView => ({
  dir: '/profiles/p/verse',
  profile: 'Profile one',
  categories: VERSE_CATEGORIES,
  stacks,
  cards,
  build,
});

const job = (patch: Partial<KernelJobView> = {}): KernelJobView => ({
  id: 'kb-1',
  state: 'running',
  reason: 'adopted',
  startedAt: '2026-01-01T10:00:00.000Z',
  updatedAt: '2026-01-01T10:01:00.000Z',
  entries: [
    {id: 'narrator', category: 'characters', stack: 'math', form: 'member', description: 'd', state: 'done', attempts: 1, error: null},
    {id: 'lamp', category: 'props', stack: 'math', form: 'member', description: 'd', state: 'writing', attempts: 1, error: null},
    {id: 'street', category: 'sets', stack: 'math', form: 'place', description: 'd', state: 'pending', attempts: 0, error: null},
  ],
  total: 3,
  done: 1,
  failed: 0,
  current: 'lamp',
  activity: null,
  error: null,
  ...patch,
});

const dispatch = (e: ServerEvent, socket: 'project' | 'verse' = 'project') => dispatchServerEvent(e, {socket});

/** The server side of the Channelverse: its view, its project view and its chat. */
const serveVerse = (verse: VerseView) => {
  env.route('GET', '/api/verse', () => ({body: verse}));
  env.route('GET', '/api/projects/verse', () => ({body: viewOf('verse', 'Channelverse')}));
  env.route('GET', '/api/projects/verse/chat', () => ({body: {sessionId: 'vs', messages: []}}));
};

beforeEach(async () => {
  disconnectSocket('verse');
  await env.settle();
  for (const t of st().toasts) st().dismissToast(t.id);
  useStudio.setState({tab: 'studio', view: null, verse: null, verseLoading: false, verseError: null, verseProject: null, verseSel: null, verseBuild: null, verseBuildAsk: null, comment: null, composerRefs: []});
  env.reset();
});

after(() => {
  disconnectSocket('verse');
  for (const t of st().toasts) st().dismissToast(t.id);
});

// ---------------------------------------------------------------- pure parts

test('build job: a newer job or a newer update wins, whichever socket delivers it first', () => {
  const a = job();
  const later = job({updatedAt: '2026-01-01T10:02:00.000Z', done: 2});
  const next = job({id: 'kb-2', startedAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', state: 'planning'});
  assert.equal(newerJob(null, a), a);
  assert.equal(newerJob(a, null), a, 'a view without a job does not erase the one known');
  assert.equal(newerJob(a, later), later);
  assert.equal(newerJob(later, a), later, 'an older update of the same job is ignored');
  assert.equal(newerJob(later, next), next);
  assert.equal(newerJob(next, later), next, 'an older job never replaces a newer one');
  assert.deepEqual(['planning', 'running', 'done', 'failed', 'cancelled', 'interrupted'].map((state) => jobActive(job({state: state as KernelJobView['state']}))), [true, true, false, false, false, false]);
});

test('build job: the strip hides a job that ended well before the page was loaded', () => {
  const loaded = '2026-01-01T12:00:00.000Z';
  assert.equal(buildShown(null, loaded), false);
  assert.equal(buildShown(job(), loaded), true);
  assert.equal(buildShown(job({state: 'done', failed: 0, updatedAt: '2026-01-01T11:00:00.000Z'}), loaded), false, 'done before the page: nothing to say');
  assert.equal(buildShown(job({state: 'done', failed: 0, updatedAt: '2026-01-01T12:30:00.000Z'}), loaded), true, 'done while the page is open: says so');
  assert.equal(buildShown(job({state: 'done', failed: 1, updatedAt: '2026-01-01T11:00:00.000Z'}), loaded), true, 'failed entries stay, with Retry');
  assert.equal(buildShown(job({state: 'cancelled', updatedAt: '2026-01-01T11:00:00.000Z'}), loaded), true);
});

test('build job: the strip says what the job does, with its one action', () => {
  assert.deepEqual(utils.buildText(job({state: 'planning', current: null})), {text: 'Reading the sheet…', action: 'stop'});
  assert.deepEqual(utils.buildText(job()), {text: 'Building lamp (2 of 3)…', action: 'stop'});
  assert.deepEqual(utils.buildText(job({state: 'done', total: 0, done: 0, entries: [], current: null})).action, null);
  assert.match(utils.buildText(job({state: 'done', total: 0, done: 0, entries: [], current: null})).text, /^The sheet names nothing to build\./);
  assert.deepEqual(utils.buildText(job({state: 'done', done: 3, current: null})), {text: '3 built from the sheet.', action: null});
  const failedEntries = job().entries.map((e) => ({...e, state: e.id === 'lamp' ? ('failed' as const) : ('done' as const)}));
  assert.deepEqual(utils.buildText(job({state: 'done', done: 2, failed: 1, entries: failedEntries, current: null})), {text: '2 of 3 built; 1 failed (lamp).', action: 'retry'});
  assert.deepEqual(utils.buildText(job({state: 'cancelled', current: null})), {text: 'Build stopped: 1 of 3 built.', action: 'resume'});
  assert.deepEqual(utils.buildText(job({state: 'interrupted', current: null})), {text: 'Build interrupted: 1 of 3 built.', action: 'resume'});
  assert.deepEqual(utils.buildText(job({state: 'failed', error: 'the agent program is not available'})), {text: 'Build failed: the agent program is not available', action: 'again'});
  assert.deepEqual(Object.values(utils.BUILD_ACTION_LABEL), ['Stop', 'Resume', 'Retry failed', 'Try again']);
});

test('opened entry: kept while there, closed when gone, first page when its variant went away', () => {
  const both = card('narrator', {variants: ['2d', '3d'], pages: [{sceneId: 'm-narrator', variant: '2d', stillUrl: null}, {sceneId: 'm-narrator-3d', variant: '3d', stillUrl: null}]});
  const sel = {id: 'narrator', variant: '3d'};
  assert.equal(keepVerseSel(sel, verseOf([both])), sel);
  assert.deepEqual(keepVerseSel(sel, verseOf([card('narrator')])), {id: 'narrator', variant: '2d'});
  assert.equal(keepVerseSel(sel, verseOf([])), null);
  assert.equal(keepVerseSel(sel, verseOf([card('narrator', {pages: [], missing: true})])), null, 'an entry without a page cannot stay open');
  assert.equal(keepVerseSel(null, verseOf([both])), null);
});

test('save: what a Save gave the Channelverse, in words', () => {
  assert.equal(verseSaveText(null), null);
  assert.equal(verseSaveText({added: [], updated: [], replaced: [], skipped: []}), null);
  assert.deepEqual(verseSaveText({added: ['desk', 'founder'], updated: ['street'], replaced: [], skipped: []}), {level: 'info', text: 'Channelverse: added desk, founder; updated street.'});
  assert.deepEqual(verseSaveText({added: [], updated: ['founder'], replaced: [{id: 'founder', was: 'The pilot'}], skipped: [{id: 'lamp', reason: 'imports ./util, which is not part of it'}]}), {
    level: 'warn',
    text: 'Channelverse: updated founder; founder replaced the version from "The pilot"; lamp stays in this video (imports ./util, which is not part of it).',
  });
  assert.deepEqual(verseSaveText({deferred: true}), {level: 'info', text: "The Channelverse is busy; it takes this video's assets when it is free."});
  assert.deepEqual(verseSaveText({error: 'disk full'}), {level: 'warn', text: 'Saved, but the Channelverse was not updated: disk full. It is tried again when Studio next starts or this project is saved.'});
});

test('cards: tags, uses, origin and where a spot can be commented on', () => {
  const view = verseOf([], null, [
    {id: 'math', label: 'Math', allowed: true, lead: true},
    {id: STORY, label: 'Story', allowed: true, lead: false},
  ]);
  assert.deepEqual(utils.cardTags(card('a'), view), ['Character']);
  assert.deepEqual(utils.cardTags(card('b', {stack: STORY, category: 'props', variants: ['story']}), view), ['Prop', 'Story'], 'the stack shows when it is not the profile\'s own');
  assert.deepEqual(utils.cardTags(card('c', {variants: ['2d', '3d'], status: 'retired', category: 'sets'}), view), ['Set', '2D · 3D', 'retired']);
  assert.deepEqual([utils.usesText(card('a')), utils.usesText(card('a', {uses: [{projectId: 'p1', name: 'One'}]})), utils.usesText(card('a', {uses: [{projectId: 'p1', name: 'One'}, {projectId: 'p2', name: 'Two'}]}))], ['not used yet', 'in 1 video', 'in 2 videos']);
  assert.deepEqual(
    [utils.originText(card('a')), utils.originText(card('a', {createdIn: 'verse'})), utils.originText(card('a', {createdIn: 'p1', uses: [{projectId: 'p1', name: 'The pilot'}]})), utils.originText(card('a', {createdIn: 'gone-1'}))],
    ['from the sheet', 'made here', 'from The pilot', 'from gone-1'],
  );
  assert.equal(utils.originLine(card('a', {createdIn: 'p1', uses: [{projectId: 'p1', name: 'The pilot'}]})), 'First made in The pilot.');
  const member = card('narrator');
  const place = card('street', {form: 'place', category: 'sets', pages: [{sceneId: 'p-street', variant: '2d', stillUrl: null}]});
  assert.equal(utils.pointable(member, member.pages[0]), true);
  assert.equal(utils.pointable(place, place.pages[0]), false, 'a place is commented on as a whole');
  assert.equal(utils.pointable(member, undefined), false);
  assert.deepEqual(utils.stacksInUse(verseOf([card('a'), card('b', {stack: STORY}), card('c')])), ['math', 'story']);
});

test('cards: "in the open project" counts the last save and the treatment of a running build', () => {
  const view = viewOf('p1');
  const c = card('narrator');
  assert.equal(utils.inProject(c, null, null), false);
  assert.equal(utils.inProject(card('narrator', {uses: [{projectId: 'p1', name: 'One'}]}), view, null), true);
  const review = {projectId: 'p1', treatment: {cast: [{id: 'narrator', from: {id: 'narrator', version: 'v'}}], world: {places: [{id: 'street', from: {id: 'street', version: 'v'}}]}}} as never;
  assert.equal(utils.inProject(c, view, review), true);
  assert.equal(utils.inProject(card('street'), view, review), true);
  assert.equal(utils.inProject(card('lamp'), view, review), false);
});

// ---------------------------------------------------------------- events

test('events: the view and the build job are taken from either socket; the open entry follows', () => {
  useStudio.setState({verseSel: {id: 'narrator', variant: '3d'}});
  const v = verseOf([card('narrator')], job());
  dispatch({type: 'verse', verse: v});
  assert.equal(st().verse, v);
  assert.deepEqual(st().verseSel, {id: 'narrator', variant: '2d'}, 'the variant that went away falls back to the first page');
  assert.equal(st().verseBuild, v.build, 'the job comes with the view');

  dispatch({type: 'verse-build', job: job({updatedAt: '2026-01-01T10:05:00.000Z', done: 2, current: 'street'})}, 'verse');
  assert.equal(st().verseBuild?.done, 2);
  dispatch({type: 'verse', verse: verseOf([card('narrator')], job())});
  assert.equal(st().verseBuild?.done, 2, 'an older job inside a later view does not win');

  dispatch({type: 'verse', verse: verseOf([])}, 'verse');
  assert.equal(st().verseSel, null, 'the opened entry is gone: back to the cards');

  useStudio.setState({verseBuildAsk: 'stop'});
  dispatch({type: 'verse-build', job: null});
  assert.deepEqual([st().verseBuild, st().verseBuildAsk], [null, null], 'no job any more; the asked action is answered');
});

test('events: what claims to come from the Channelverse socket is ignored until the tab opened it', async () => {
  dispatch({type: 'project', view: viewOf('verse', 'Channelverse')}, 'verse');
  dispatch({type: 'toast', level: 'info', text: 'from nowhere'}, 'verse');
  assert.deepEqual([st().verseProject, st().toasts.length], [null, 0]);

  serveVerse(verseOf([card('narrator')]));
  await st().loadVerse();
  const socket = env.sockets.at(-1)!;
  assert.equal(socket.url, 'ws://studio.test/ws?project=verse');
  socket.accept();
  await env.settle();
  assert.equal(st().verseChat.sessionId, 'vs', 'the conversation is fetched when the socket opens');

  socket.deliver({type: 'toast', level: 'info', text: 'Undone: agent turn'});
  assert.deepEqual(st().toasts.map((t) => t.text), ['Undone: agent turn']);
  const pages = {...viewOf('verse', 'Channelverse'), agent: {sessionId: 'vs', busy: true, queue: 2}};
  socket.deliver({type: 'project', view: pages});
  assert.deepEqual([st().verseProject, st().verseChat.busy, st().verseChat.queue], [pages, true, 2]);
  socket.deliver({type: 'scene', sceneId: 'm-narrator', runtime: {status: 'rendering'}});
  assert.equal(st().verseProject?.runtime['m-narrator']?.status, 'rendering');
  const shown = st().verseProject;
  socket.deliver({type: 'project', view: viewOf('p1')});
  assert.equal(st().verseProject, shown, 'a view of another project on this socket is not the Channelverse');
  assert.equal(st().view, null, 'nothing of it became the open project');
});

test('load: a failure is shown on the tab with nothing connected; trying again opens it', async () => {
  env.route('GET', '/api/verse', () => ({status: 500, body: {error: 'registry.json is malformed'}}));
  await st().loadVerse();
  assert.deepEqual([st().verse, st().verseLoading, st().verseError], [null, false, 'registry.json is malformed']);
  assert.equal(env.sockets.length, 0);

  serveVerse(verseOf([card('narrator')]));
  await st().loadVerse();
  assert.deepEqual([st().verse?.cards.length, st().verseError, st().verseProject?.project.id], [1, null, 'verse']);
  assert.deepEqual(env.fetchCalls.slice(-2).map((c) => c.url), ['/api/verse', '/api/projects/verse']);
  assert.equal(env.sockets.length, 1);
  await st().loadVerse();
  assert.equal(env.sockets.length, 1, 'loading again does not open a second socket');
});

// ---------------------------------------------------------------- the tab's conversation

test('chat: on the Channelverse tab the chat talks to its agent, and not while it is being built', async () => {
  installVerseChat();
  serveVerse(verseOf([card('narrator')]));
  env.route('POST', '/api/projects/verse/chat', (c) => ({body: {message: {id: 'm1', role: 'user', createdAt: NOW, parts: [{type: 'text', text: (c.body as {text: string}).text}], status: 'queued'}, unknownKeywords: []}}));
  env.route('POST', '/api/projects/verse/undo', () => ({body: {reverted: 'agent turn'}}));
  await st().loadVerse();
  useStudio.setState({view: viewOf('p1'), selectedSceneId: 's01'});

  assert.equal(chatTarget(st()).socket, 'project', 'another tab keeps the project chat');
  useStudio.setState({tab: 'verse'});
  assert.equal(chatTarget(st()).socket, 'verse');
  assert.equal(chatOf(st()), st().verseChat);
  assert.equal(chatProjectOf(st())?.project.id, 'verse');
  assert.equal(chatTarget(st()).labels.agentName, 'Channelverse agent');

  const ref: Ref = {kind: 'member', member: 'narrator'};
  useStudio.setState({composerRefs: [ref]});
  env.fetchCalls.length = 0;
  await st().sendChat(' give it a hat ', [ref], {source: 'chat'});
  await st().undo();
  assert.deepEqual(env.fetchCalls.map((c) => `${c.method} ${c.url}`), ['POST /api/projects/verse/chat', 'POST /api/projects/verse/undo']);
  assert.deepEqual(env.fetchCalls[0].body, {text: 'give it a hat', refs: [ref], source: 'chat'}, 'the editor selection is not sent to the Channelverse');
  assert.deepEqual([st().verseChat.messages.map((m) => m.id), st().composerRefs], [['m1'], []]);
  assert.deepEqual(st().chat.messages, [], "the project's conversation is untouched");

  dispatch({type: 'verse-build', job: job()});
  assert.equal(verseWorking(st()), true, 'the tab is marked busy');
  assert.equal(chatProjectOf(st()), null, 'the composer is disabled while the build works');
  assert.equal(chatTarget(st()).labels.disabledHint, 'The Channelverse is being built…');
  env.fetchCalls.length = 0;
  await assert.rejects(st().sendChat('another', []), /being built/);
  assert.deepEqual(env.fetchCalls, [], 'nothing is sent while the build works');
  assert.match(st().toasts.at(-1)!.text, /stop the build or wait/);

  dispatch({type: 'verse-build', job: job({state: 'done', done: 3, current: null, updatedAt: '2026-01-01T11:00:00.000Z'})});
  assert.deepEqual([verseWorking(st()), chatProjectOf(st())?.project.id], [false, 'verse']);
  assert.equal(chatTarget(st()).labels.undoLabel, 'Undo last Channelverse change');
});

// ---------------------------------------------------------------- actions

test('entries: an edit takes the answered view; a refusal says so and changes nothing', async () => {
  dispatch({type: 'verse', verse: verseOf([card('narrator')])});
  env.route('PATCH', '/api/verse/entries/narrator', (c) => ({body: verseOf([card('narrator', c.body as Partial<VerseCard>)])}));
  assert.equal(await st().patchVerse('narrator', {status: 'retired'}), true);
  assert.equal(st().verse?.cards[0].status, 'retired');
  assert.deepEqual(env.fetchCalls.at(-1)?.body, {status: 'retired'});

  env.route('PATCH', '/api/verse/entries/narrator', () => ({status: 409, body: {error: 'the Channelverse is being built; stop the build or wait'}}));
  assert.equal(await st().patchVerse('narrator', {description: 'x'}), false);
  assert.equal(st().verse?.cards[0].description, 'The narrator.');
  assert.equal(st().toasts.at(-1)?.text, 'Could not change narrator: the Channelverse is being built; stop the build or wait');
});

test('build: stop and resume ask the server, and the button waits for the next build event', async () => {
  dispatch({type: 'verse-build', job: job()});
  env.route('POST', '/api/verse/kernel-build/stop', () => ({body: {stopped: true}}));
  await st().stopVerseBuild();
  assert.equal(st().verseBuildAsk, 'stop', 'Stop stays disabled until the job answers');
  dispatch({type: 'verse-build', job: job({state: 'cancelled', current: null, updatedAt: '2026-01-01T10:03:00.000Z'})});
  assert.deepEqual([st().verseBuildAsk, st().verseBuild?.state], [null, 'cancelled']);

  env.route('POST', '/api/verse/kernel-build/resume', () => ({status: 202, body: {job: job({updatedAt: '2026-01-01T10:04:00.000Z'})}}));
  await st().resumeVerseBuild();
  assert.equal(st().verseBuild?.state, 'running', 'the answered job is shown at once');

  env.route('POST', '/api/verse/kernel-build/resume', () => ({status: 409, body: {error: 'there is no Channelverse build to resume'}}));
  await st().resumeVerseBuild();
  assert.equal(st().verseBuildAsk, null, 'a refusal frees the button again');
  assert.equal(st().toasts.at(-1)?.text, 'Could not resume the Channelverse build: there is no Channelverse build to resume');

  env.route('POST', '/api/verse/kernel-build/stop', () => ({body: {stopped: false}}));
  await st().stopVerseBuild();
  assert.equal(st().verseBuildAsk, null, 'nothing was running: no event will come');
});

test('build: the job is fetched once for the busy mark, and again only after a failure', async () => {
  let n = 0;
  env.route('GET', '/api/verse/kernel-build', () => (++n === 1 ? {status: 500, body: {error: 'starting'}} : {body: {job: job({state: 'planning'})}}));
  await st().loadVerseBuild();
  assert.equal(st().verseBuild, null);
  await st().loadVerseBuild();
  assert.equal(st().verseBuild?.state, 'planning');
  await st().loadVerseBuild();
  assert.equal(n, 2);
});

test('entries: copying one into the open project needs a project and names the files', async () => {
  await st().useVerseEntry('narrator');
  assert.equal(st().toasts.at(-1)?.text, 'Open a project to copy an entry into it.');
  useStudio.setState({view: viewOf('p1', 'The pilot')});
  env.route('POST', /^\/api\/verse\/entries\/narrator\/use\?project=p1$/, () => ({body: {id: 'narrator', category: 'characters', stack: 'math', version: 'v', files: ['a', 'b'], written: ['a', 'b']}}));
  await st().useVerseEntry('narrator');
  assert.equal(st().toasts.at(-1)?.text, 'narrator is now in The pilot as the Channelverse has it (2 files). Save keeps it.');
  st().noteVerseSave({added: ['lamp'], updated: [], replaced: [], skipped: []});
  assert.equal(st().toasts.at(-1)?.text, 'Channelverse: added lamp.');
});

// ---------------------------------------------------------------- menus

type Row = {id: string; label: string; disabled: boolean} | '—';
const menuOf = <K extends 'verse-card' | 'verse-stage' | 'project-asset'>(kind: K, target: MenuTargets[K]): Row[] =>
  buildMenu({kind, target, anchor: {x: 10, y: 20}, state: st()}).map((e): Row => (isItem(e) ? {id: e.id, label: e.label, disabled: !!e.disabled} : '—'));

test('menus: a card opens, attaches, renders its still, copies and retires', async () => {
  dispatch({type: 'verse', verse: verseOf([card('narrator'), card('old', {status: 'retired'})])});
  assert.deepEqual(menuOf('verse-card', {id: 'narrator'}), [
    {id: 'open', label: 'Open', disabled: false},
    {id: 'attach', label: 'Attach to chat', disabled: false},
    {id: 'still', label: 'Render still again', disabled: false},
    '—',
    {id: 'use', label: 'Copy into the open project', disabled: true},
    '—',
    {id: 'status', label: 'Retire', disabled: false},
  ]);
  useStudio.setState({view: viewOf('p1', 'The pilot')});
  assert.deepEqual(menuOf('verse-card', {id: 'old'}).filter((e) => typeof e !== 'string' && ['use', 'status'].includes(e.id)), [
    {id: 'use', label: 'Copy into The pilot', disabled: true},
    {id: 'status', label: 'Make active', disabled: false},
  ]);
  dispatch({type: 'verse-build', job: job()});
  assert.equal(menuOf('verse-card', {id: 'narrator'}).some((e) => typeof e !== 'string' && e.id === 'status' && e.disabled), true, 'no status change while the build works');
  assert.deepEqual(menuOf('verse-card', {id: 'nobody'}), []);

  const entries = buildMenu({kind: 'verse-card', target: {id: 'narrator'}, anchor: {x: 0, y: 0}, state: st()});
  const attach = entries.find((e) => isItem(e) && e.id === 'attach');
  assert.ok(attach && isItem(attach));
  await attach.run();
  assert.deepEqual([st().tab, st().composerRefs], ['verse', [{kind: 'member', member: 'narrator'}]], 'attached to the conversation of the Channelverse tab');
});

test('menus: the page of an entry offers the spot only where there is one', () => {
  const point = {kind: 'member-point' as const, member: 'narrator', variant: '2d', frame: 30, x: 4, y: 5, hits: []};
  assert.deepEqual(menuOf('verse-stage', {id: 'narrator', point}).map((e) => (typeof e === 'string' ? e : e.label)), ['Comment on this spot', 'Comment on narrator', 'Attach narrator to the chat']);
  assert.deepEqual(menuOf('verse-stage', {id: 'street'}).map((e) => (typeof e === 'string' ? e : e.label)), ['Comment on street', 'Attach street to the chat']);
  const spot = buildMenu({kind: 'verse-stage', target: {id: 'narrator', point}, anchor: {x: 10, y: 20}, state: st()})[0];
  assert.ok(isItem(spot));
  void spot.run();
  assert.deepEqual(st().comment, {ref: point, anchor: {x: 10, y: 20}});
});

test('menus: a project asset row says what Save does with it, and shows what the Channelverse holds', () => {
  const asset = (id: string, patch: Partial<ProjectAsset>): ProjectAsset => ({
    id,
    category: 'characters',
    stack: 'math',
    form: 'member',
    variants: ['2d'],
    description: '',
    files: [],
    version: 'v',
    origin: 'project',
    state: 'pending',
    behind: false,
    reason: null,
    stillUrl: null,
    scenes: [],
    ...patch,
  });
  // The project first: opening another project empties its asset list.
  useStudio.setState({view: viewOf('p1')});
  useStudio.setState({
    projectAssets: {
      projectId: 'p1',
      categories: [{id: 'characters', label: 'Characters', source: 'project', count: 3, items: [asset('newcomer', {}), asset('narrator', {state: 'ahead', origin: 'verse'}), asset('helper', {state: 'blocked', reason: 'imports ./util, which is not part of it'})]}],
    },
  });
  dispatch({type: 'verse', verse: verseOf([card('narrator')])});
  assert.deepEqual(menuOf('project-asset', {category: 'characters', id: 'newcomer'}), [{id: 'save', label: 'Save to add it to the Channelverse', disabled: false}]);
  assert.deepEqual(menuOf('project-asset', {category: 'characters', id: 'narrator'}), [
    {id: 'show', label: 'Show in the Channelverse', disabled: false},
    {id: 'save', label: 'Save to update the Channelverse', disabled: false},
  ]);
  assert.deepEqual(menuOf('project-asset', {category: 'characters', id: 'helper'}), [{id: 'save', label: 'Add to the Channelverse', disabled: true}]);
  assert.deepEqual(menuOf('project-asset', {category: 'characters', id: 'unknown'}), []);

  const show = buildMenu({kind: 'project-asset', target: {category: 'characters', id: 'narrator'}, anchor: {x: 0, y: 0}, state: st()})[0];
  assert.ok(isItem(show));
  void show.run();
  assert.deepEqual([st().tab, st().verseSel], ['verse', {id: 'narrator', variant: '2d'}]);
});

// ---------------------------------------------------------------- reference kinds

test('references: an entry, a spot and a region of its page, as chips', () => {
  const point: Ref = {kind: 'member-point', member: 'narrator', variant: '3d', frame: 30, x: 4.4, y: 5, hits: [{tag: 'g'} as never]};
  const region: Ref = {kind: 'member-region', member: 'narrator', variant: '2d', frame: 30, polygon: [[0, 0], [1, 0], [1, 1]], bbox: {x: 0, y: 0, w: 1, h: 1}, hits: []};
  const whole: Ref = {kind: 'member', member: 'narrator'};
  const ctx = {view: null, promo: null, state: st()};
  assert.deepEqual([refKind('member').label(whole as never, ctx), refKind('member-point').label(point as never, ctx), refKind('member-region').label(region as never, ctx)], ['@narrator', '@narrator (3D) spot', '@narrator region']);
  assert.equal(refKind('member-point').hits(point as never).length, 1);
  assert.equal(refKind('member').exists(whole as never, ctx), true, 'unknown while the Channelverse is not loaded');
  dispatch({type: 'verse', verse: verseOf([card('lamp')])});
  assert.equal(refKind('member').exists(whole as never, {...ctx, state: st()}), false);

  refKind('member').jump(whole as never, st());
  assert.equal(st().tab, 'studio', 'a gone entry is not opened');
  assert.equal(st().toasts.at(-1)?.text, 'narrator is no longer in the Channelverse.');
  dispatch({type: 'verse', verse: verseOf([card('narrator', {variants: ['2d', '3d'], pages: [{sceneId: 'm-narrator', variant: '2d', stillUrl: null}, {sceneId: 'm-narrator-3d', variant: '3d', stillUrl: null}]})])});
  refKind('member-point').jump(point as never, st());
  assert.deepEqual([st().tab, st().verseSel], ['verse', {id: 'narrator', variant: '3d'}], 'opened on the page the spot was taken on');
});
