// The Studio page's store, driven without a page: what its slices hold, how server events and
// the sockets reach it, and the hooks around saving and leaving a project. The browser is replaced
// by the stand-ins of clientEnv (no network, no agent, nothing drawn).
import assert from 'node:assert/strict';
import {after, beforeEach, test} from 'node:test';
import type {ProjectView, PromoView, Ref, ServerEvent} from '../shared/types';
import type {ChatScope, ChatState} from '../client/store';
import {env} from './clientEnv';

// The stand-ins have to be in place before the store is created.
const {useStudio, sliceKeys, chatOf, chatProjectOf, chatTarget, registerChatScope} = await import('../client/store');
const {dispatchServerEvent, hasHandler, onServerEvent} = await import('../client/store/events');
const {onBeforeLeave, onBeforeSave} = await import('../client/store/project');
const {registerFocusMode, tabBlocked, tabOnTabKey, tabTransition} = await import('../client/store/tabs');
const {connectSocket, disconnectSocket, reconnectNow, socketConnected} = await import('../client/ws');
const {ApiError, request} = await import('../client/api');
const {playback} = await import('../client/playback');

// The player the store talks to: every call is recorded.
const player: string[] = [];
playback.register({seek: (f) => void player.push(`seek ${f}`), play: () => void player.push('play'), pause: () => void player.push('pause'), toggle: () => void player.push('toggle'), isPlaying: () => false});

const NOW = '2026-01-01T00:00:00.000Z';
const st = () => useStudio.getState();

/** A finished project with two placed scenes, as the server would report it. */
const viewOf = (id: string, patch: Partial<ProjectView['project']> = {}): ProjectView => ({
  project: {
    version: 1,
    id,
    name: `Project ${id}`,
    createdAt: NOW,
    updatedAt: NOW,
    fps: 60,
    width: 1920,
    height: 1080,
    audio: null,
    brief: '',
    mode: 'quantitative',
    build: {state: 'done'},
    scenes: [
      {id: 's01', title: 'One', beat: 0, file: 'scenes/s01.tsx', origin: 'build', createdAt: NOW},
      {id: 's02', title: 'Two', beat: 1, file: 'scenes/s02.tsx', origin: 'build', createdAt: NOW},
    ],
    timeline: {slots: [{beat: 0, sceneId: 's01'}, {beat: 1, sceneId: 's02'}]},
    agent: {sessionId: null, sessionStartedAt: null},
    exports: {},
    ...patch,
  } as ProjectView['project'],
  dir: `/projects/${id}`,
  clips: [
    {slot: 0, beat: 0, sceneId: 's01', from: 0, frames: 120},
    {slot: 1, beat: 1, sceneId: 's02', from: 120, frames: 180},
  ] as ProjectView['clips'],
  totalFrames: 300,
  runtime: {},
  audioUrl: null,
  agent: {sessionId: null, busy: false, queue: 0},
  exportJob: null,
  unsaved: false,
  channel: {type: 'explainer', stacks: ['math']},
  audioRev: 0,
  revoice: null,
});

const promoOf = (id: string): PromoView =>
  ({projectId: id, shorts: [{kind: 'short', id: 'short-01', file: 'f', title: 't', status: 'ready'}], thumbnails: [], jobs: []}) as unknown as PromoView;

/** The server side of a project: every route the store calls while one is open. */
const serve = (views: Record<string, ProjectView>, unsaved: Record<string, boolean> = {}) => {
  const idOf = (url: string) => url.split('/')[3];
  env.route('GET', '/api/projects', () => ({body: []}));
  env.route('GET', /^\/api\/projects\/[^/]+$/, (c) => (views[idOf(c.url)] ? {body: views[idOf(c.url)]} : {status: 404, body: {error: 'no such project'}}));
  env.route('GET', /\/style$/, () => ({body: {style: {}, hash: null, profile: 'p', pinnedAt: null, current: {profile: 'p', hash: 'h'}}}));
  env.route('GET', /\/timings$/, () => ({status: 404, body: {error: 'not aligned yet'}}));
  env.route('GET', /\/chat$/, () => ({body: {sessionId: null, messages: []}}));
  env.route('GET', /\/review$/, (c) => ({body: {projectId: idOf(c.url), build: {state: 'done'}, treatment: null, designs: {}, problems: [], approvable: false}}));
  env.route('GET', /\/promo$/, (c) => ({body: promoOf(idOf(c.url))}));
  env.route('GET', /\/activity$/, (c) => ({body: {id: idOf(c.url), name: 'x', draft: false, unsaved: unsaved[idOf(c.url)] ?? false, building: false, agentBusy: false}}));
  env.route('POST', /\/save$/, (c) => ({body: {savedAt: NOW, commit: 1, deferred: false, name: (c.body as {name?: string}).name ?? 'x'}}));
  env.route('POST', /\/save-as$/, () => ({body: {id: 'copy', name: 'Copy'}}));
};

/** Opens a served project and lets everything the open starts finish. */
const open = async (id: string) => {
  await st().openProject(id, {unguarded: true});
  await env.settle();
  assert.equal(st().view?.project.id, id, 'the project opened');
};

/** The state fields (not the actions) that differ between two snapshots. */
const changed = (a: object, b: object): string[] =>
  Object.keys(b)
    .filter((k) => typeof (b as Record<string, unknown>)[k] !== 'function' && (a as Record<string, unknown>)[k] !== (b as Record<string, unknown>)[k])
    .sort();
const dispatch = (e: ServerEvent, socket: 'project' | 'verse' = 'project') => {
  const before = st();
  const handled = dispatchServerEvent(e, {socket});
  return {handled, fields: changed(before, st())};
};

beforeEach(async () => {
  if (st().leave) await st().answerLeave('cancel');
  if (st().view) st().closeProject();
  disconnectSocket('verse');
  await env.settle();
  for (const t of st().toasts) st().dismissToast(t.id);
  useStudio.setState({tab: 'studio', overlay: 'welcome', focus: 'scene', focusBeforeMastering: null, tool: 'pointer', comment: null, composerRefs: [], composerImages: []});
  player.length = 0;
  env.reset();
});

after(() => {
  // Toast timers and reconnect timers would keep the test process alive.
  if (st().view) st().closeProject();
  disconnectSocket('verse');
  for (const t of st().toasts) st().dismissToast(t.id);
});

// ---------------------------------------------------------------- (a) what the slices hold

// Every key the store had as one file. Components read these; a key that disappears breaks them.
const KEYS_BEFORE_THE_SPLIT = [
  'answerLeave', 'approveReview', 'approving', 'assetSel', 'attachRef', 'chat', 'chooseExportFolder', 'clearSession', 'closeComment', 'closeProject',
  'comment', 'composerInsert', 'composerRefs', 'confirmLeave', 'connection', 'createProject', 'deleteAsset', 'designDrafts', 'detachRef',
  'discardDesignDraft', 'dismissExportFolderProblem', 'dismissToast', 'dragSceneId', 'editDesign', 'exportFolderProblem', 'exportMp4', 'focus',
  'generateAssets', 'health', 'init', 'keywords', 'leave', 'loadKeywords', 'loadProjects', 'loadPromo', 'loadReview', 'newProject', 'openComment',
  'openProject', 'overlay', 'patchStory', 'placeScene', 'projects', 'projectsError', 'projectsLoading', 'promo', 'pushToast', 'renderAsset',
  'renderScenes', 'requestClose', 'retryBuild', 'revealExport', 'revealProject', 'review', 'reviewSel', 'saveProject', 'saveProjectAs', 'selectAsset',
  'selectReview', 'selectScene', 'selectedSceneId', 'sendChat', 'setDragScene', 'setFocus', 'setOverlay', 'setTab', 'setTool', 'stopAgent',
  'stopPromoJob', 'tab', 'timings', 'toasts', 'tool', 'undo', 'updateStyle', 'uploadProgress', 'view', 'waveform', 'waveformDuration',
];

// The slices of the frame itself, key by key. Slices that belong to another part of the
// application are deliberately not listed: they may grow without this file changing.
const OWN_SLICES: Record<string, string[]> = {
  project: [
    'answerLeave', 'closeProject', 'confirmLeave', 'connection', 'createProject', 'health', 'init', 'keywords', 'leave', 'loadKeywords', 'loadProjects',
    'newProject', 'openProject', 'projects', 'projectsError', 'projectsLoading', 'requestClose', 'retryBuild', 'revealProject', 'saveProject',
    'saveProjectAs', 'timings', 'updateStyle', 'uploadProgress', 'view', 'waveform', 'waveformDuration',
  ],
  review: ['approveReview', 'approving', 'designDrafts', 'discardDesignDraft', 'editDesign', 'loadReview', 'patchStory', 'review', 'reviewSel', 'selectReview'],
  tabs: ['focusBeforeMastering', 'setSideTab', 'setTab', 'sideTab', 'tab'],
  selection: ['dragSceneId', 'focus', 'selectScene', 'selectedSceneId', 'setDragScene', 'setFocus', 'setTool', 'tool'],
  promo: ['assetSel', 'deleteAsset', 'generateAssets', 'loadPromo', 'promo', 'renderAsset', 'selectAsset', 'stopPromoJob'],
  chat: [
    'attachImages', 'attachRef', 'chat', 'clearSession', 'closeComment', 'comment', 'composerImages', 'composerInsert', 'composerRefs', 'detachImage', 'detachRef',
    'openComment', 'restoreImages', 'sendChat', 'stopAgent',
  ],
  edits: ['chooseExportFolder', 'dismissExportFolderProblem', 'exportFolderProblem', 'exportMp4', 'placeScene', 'renderScenes', 'revealExport', 'undo'],
  toasts: ['dismissToast', 'pushToast', 'toasts'],
};

test('slices: no key is defined by two slices', () => {
  const seen = new Map<string, string>();
  for (const [slice, keys] of Object.entries(sliceKeys)) {
    for (const k of keys) {
      assert.equal(seen.get(k), undefined, `"${k}" is defined by the slices ${seen.get(k)} and ${slice}`);
      seen.set(k, slice);
    }
  }
  assert.deepEqual([...seen.keys()].sort(), Object.keys(st()).sort(), 'the slices account for every key of the store');
});

test('slices: every key the store had before it was cut into slices is still there', () => {
  const now = new Set(Object.keys(st()));
  assert.deepEqual(KEYS_BEFORE_THE_SPLIT.filter((k) => !now.has(k)), []);
});

test('slices: the frame slices hold exactly their keys', () => {
  for (const [slice, keys] of Object.entries(OWN_SLICES)) assert.deepEqual([...(sliceKeys[slice] ?? [])].sort(), keys, `slice ${slice}`);
  // The dialog slice is extended by the dialogs themselves; only its base is fixed here.
  for (const k of ['overlay', 'setOverlay']) assert.ok(sliceKeys.dialogs.includes(k), `dialogs holds ${k}`);
});

test('slices: the store starts on the welcome dialog with nothing open', () => {
  const s = st();
  assert.equal(s.view, null);
  assert.equal(s.overlay, 'welcome');
  assert.equal(s.tab, 'studio');
  assert.equal(s.sideTab, 'scenes');
  assert.equal(s.connection, 'closed');
  assert.deepEqual(s.chat, {sessionId: null, messages: [], busy: false, queue: 0, loaded: false});
});

test('side tab: the choice is kept in the browser and written through', () => {
  st().setSideTab('audio');
  assert.equal(st().sideTab, 'audio');
  assert.equal(env.storage.get('studio.sidebar.tab'), 'audio');
  st().setSideTab('scenes');
  assert.equal(env.storage.get('studio.sidebar.tab'), 'scenes');
});

// ---------------------------------------------------------------- (b) server events

test('events: every event of the frame has a handler', () => {
  for (const type of ['hello', 'project', 'build', 'scene', 'style-changed', 'review', 'promo', 'chat.message', 'chat.cleared', 'agent', 'export', 'toast']) {
    assert.ok(hasHandler(type), `a handler is registered for "${type}"`);
  }
  assert.equal(hasHandler('no-such-event'), false);
});

test('events: toast, promo, chat.message and export change the fields they always changed', async () => {
  serve({p1: viewOf('p1')});
  await open('p1');

  assert.deepEqual(dispatch({type: 'toast', level: 'info', text: 'hello'}).fields, ['toasts']);
  assert.deepEqual(st().toasts.map((t) => t.text), ['hello']);

  useStudio.setState({assetSel: null});
  assert.deepEqual(dispatch({type: 'promo', promo: promoOf('p1')}).fields, ['assetSel', 'promo']);
  assert.deepEqual(st().assetSel, {kind: 'short', id: 'short-01', n: 1});
  assert.deepEqual(dispatch({type: 'promo', promo: promoOf('another')}).fields, [], 'a promo view of another project is ignored');

  const message = {id: 'm1', role: 'assistant', createdAt: NOW, parts: [{type: 'text', text: 'hi'}], status: 'streaming'} as const;
  assert.deepEqual(dispatch({type: 'chat.message', message: {...message, parts: [...message.parts]}}).fields, ['chat']);
  assert.deepEqual(dispatch({type: 'chat.message', message: {...message, parts: [{type: 'text', text: 'hi there'}], status: 'done'}}).fields, ['chat']);
  assert.equal(st().chat.messages.length, 1, 'a message is updated in place by its id');
  assert.equal(st().chat.messages[0].status, 'done');

  assert.deepEqual(dispatch({type: 'agent', agent: {sessionId: 's1', busy: true, queue: 2}}).fields, ['chat', 'view']);
  assert.deepEqual([st().chat.busy, st().chat.queue, st().view?.agent.busy], [true, 2, true]);
  assert.deepEqual(dispatch({type: 'chat.cleared', sessionId: null}).fields, ['chat']);

  assert.deepEqual(dispatch({type: 'export', projectId: 'p1', job: {startedAt: NOW, stage: 'rendering', progress: 0.5}}).fields, ['view']);
  assert.equal(st().view?.exportJob?.progress, 0.5);
  assert.deepEqual(dispatch({type: 'export', projectId: 'p1', job: null, result: {ok: true, path: '/out/v.mp4', warnings: ['w']}}).fields, ['toasts', 'view']);
  assert.equal(st().view?.project.exports.mp4, '/out/v.mp4');
  assert.equal(st().view?.exportJob, null);
  assert.deepEqual(st().toasts.slice(-2).map((t) => [t.level, t.action?.kind ?? null]), [['info', 'reveal-export'], ['warn', null]]);
  assert.deepEqual(dispatch({type: 'export', projectId: 'another', job: null}).fields, [], 'an export of another project is ignored');
});

test('events: a handler that throws is logged and does not stop the next one', () => {
  const calls: string[] = [];
  const offBad = onServerEvent('toast', () => {
    throw new Error('broken handler');
  }, 'test-bad');
  const offGood = onServerEvent('toast', (e) => void calls.push(e.text), 'test-good');
  try {
    const out = dispatch({type: 'toast', level: 'info', text: 'still delivered'});
    assert.equal(out.handled, true);
    assert.deepEqual(calls, ['still delivered']);
    assert.deepEqual(st().toasts.map((t) => t.text), ['still delivered'], 'the store handler ran too');
    const failures = env.logged('events', 'handler failed');
    assert.equal(failures.length, 1);
    assert.equal(failures[0].level, 'error');
    assert.equal(failures[0].owner, 'test-bad');
    assert.equal(failures[0].error, 'broken handler');
  } finally {
    offBad();
    offGood();
  }
  calls.length = 0;
  dispatch({type: 'toast', level: 'info', text: 'after unregistering'});
  assert.deepEqual(calls, [], 'an unregistered handler is not called again');
});

test('events: an event nobody handles is dropped, with one warning per type', () => {
  const stray = {type: 'not-an-event-of-this-page'} as unknown as ServerEvent;
  assert.deepEqual(dispatch(stray), {handled: false, fields: []});
  assert.equal(dispatchServerEvent(stray, {socket: 'verse'}), false);
  const warnings = env.logged('events', 'no handler for server event');
  assert.equal(warnings.length, 1);
  assert.deepEqual([warnings[0].level, warnings[0].type, warnings[0].socket], ['warn', 'not-an-event-of-this-page', 'project']);
});

test('events: what the Channelverse socket sends never changes the open project', async () => {
  const foreign: ServerEvent[] = [
    {type: 'hello', projectId: 'verse'},
    {type: 'project', view: viewOf('verse')},
    {type: 'build', build: {state: 'running', stage: 'plan'}},
    {type: 'scene', sceneId: 's01', runtime: {status: 'rendering'}} as ServerEvent,
    {type: 'review', review: {projectId: 'verse'}} as unknown as ServerEvent,
    {type: 'promo', promo: promoOf('verse')},
    {type: 'export', projectId: 'verse', job: null},
    {type: 'style-changed', hash: 'another-style'},
    {type: 'toast', level: 'info', text: 'from the Channelverse'},
    {type: 'chat.message', message: {id: 'v1', role: 'assistant', createdAt: NOW, parts: [], status: 'done'}},
    {type: 'chat.cleared', sessionId: null},
    {type: 'agent', agent: {sessionId: 'v', busy: true, queue: 1}},
  ];
  // With no project open: the Channelverse's view must not become the open project.
  for (const e of foreign) assert.deepEqual(dispatch(e, 'verse').fields, [], `${e.type} with no project open`);
  assert.equal(st().view, null);

  serve({p1: viewOf('p1')});
  await open('p1');
  for (const e of foreign) assert.deepEqual(dispatch(e, 'verse').fields, [], `${e.type} with a project open`);
  assert.equal(st().view?.project.id, 'p1');
  assert.deepEqual(env.assigned, [], 'a style change of the Channelverse does not load the page again');
});

test('events: a project view replaces the mirrored one and reports a finished build', async () => {
  serve({p1: viewOf('p1', {build: {state: 'running', stage: 'generate', approvedAt: NOW}})});
  await open('p1');
  const next = viewOf('p1');
  next.agent = {sessionId: 's2', busy: true, queue: 0};
  const out = dispatch({type: 'project', view: next});
  // A build that finished also refreshes the saved-project list.
  assert.deepEqual(out.fields, ['chat', 'projectsLoading', 'toasts', 'view']);
  assert.equal(st().view, next);
  assert.deepEqual([st().chat.busy, st().chat.sessionId], [true, 's2']);
  assert.match(st().toasts[0].text, /^Build complete/);
  await env.settle();
  assert.deepEqual(dispatch({type: 'project', view: viewOf('another')}).fields, [], 'a view of another project is ignored');
});

test('events: a voiceover replacement that ends shows no build toast, and Save is refused meanwhile', async () => {
  const {isRevoicing, REVOICE_SAVE_BLOCKED} = await import('../client/review');
  const running = {state: 'running', kind: 'revoice', stage: 'generate', startedAt: NOW} as const;
  assert.equal(isRevoicing(running), true);
  assert.equal(isRevoicing({state: 'running', stage: 'generate', approvedAt: NOW}), false, 'a build is not a replacement');
  assert.equal(isRevoicing({...running, state: 'done'}), false, 'nor is one that has ended');
  assert.equal(REVOICE_SAVE_BLOCKED, 'A voiceover replacement is running.');
  serve({p1: viewOf('p1', {build: running})});
  await open('p1');
  const toasts = st().toasts.length;
  dispatch({type: 'build', build: {state: 'done', startedAt: NOW, finishedAt: NOW}});
  assert.equal(st().view?.project.build.state, 'done');
  assert.equal(st().toasts.length, toasts, 'no "Build complete" for a replacement');
  // A real build failing after it still reports itself.
  dispatch({type: 'build', build: {state: 'running', stage: 'generate', approvedAt: NOW}});
  dispatch({type: 'build', build: {state: 'failed', error: 'boom'}});
  assert.match(st().toasts.at(-1)?.text ?? '', /^Build failed: boom/);
  await env.settle();
});

// ---------------------------------------------------------------- sockets

test('socket: the project stream reports three connection states and resyncs after a reconnect', async () => {
  serve({p1: viewOf('p1', {mode: 'auto'})});
  await open('p1');
  const first = env.sockets.at(-1)!;
  assert.equal(first.url, 'ws://studio.test/ws?project=p1');
  assert.equal(st().connection, 'connecting');
  assert.equal(socketConnected('project'), false);

  env.fetchCalls.length = 0;
  first.accept();
  await env.settle();
  assert.equal(st().connection, 'open');
  assert.equal(socketConnected('project'), true);
  assert.deepEqual(env.fetchCalls.map((c) => c.url), ['/api/projects/p1/chat'], 'the first open only resyncs the chat');

  first.drop();
  assert.equal(st().connection, 'connecting', 'a lost connection shows as reconnecting, not as closed');
  assert.equal(socketConnected('project'), false);
  reconnectNow();
  const second = env.sockets.at(-1)!;
  assert.notEqual(second, first, 'reconnecting at once opens a new socket without waiting for the backoff');

  env.fetchCalls.length = 0;
  second.accept();
  await env.settle();
  assert.equal(st().connection, 'open');
  assert.deepEqual(env.fetchCalls.map((c) => c.url).sort(), ['/api/projects/p1/chat', '/api/projects/p1/promo', '/api/projects/p1/review'], 'a reconnect also reloads what events may have been missed for');

  st().closeProject();
  assert.equal(st().connection, 'closed');
  assert.equal(second.closedByClient, true);
});

test('socket: frames are parsed, checked and dropped when they are not for the open project', async () => {
  serve({p1: viewOf('p1')});
  await open('p1');
  const socket = env.sockets.at(-1)!;
  socket.accept();
  await env.settle();

  socket.deliver({type: 'toast', level: 'info', text: 'through the socket'});
  assert.deepEqual(st().toasts.map((t) => t.text), ['through the socket']);

  socket.deliver('{not json');
  socket.deliver([1, 2]);
  assert.equal(env.logged('ws', 'ignored malformed message').length, 1);
  assert.equal(env.logged('ws', 'ignored a message that is not an event').length, 1);

  // The project was left while its socket still delivers.
  useStudio.setState({view: viewOf('p2')});
  socket.deliver({type: 'toast', level: 'info', text: 'for a project that is no longer open'});
  assert.equal(st().toasts.length, 1);
  useStudio.setState({view: viewOf('p1')});

  socket.deliver({type: 'hello', projectId: 'another'});
  assert.equal(socket.closedByClient, true, 'a greeting for another project closes the socket');
  assert.equal(env.logged('ws', 'server greeted for a different project; closing').length, 1);
});

test('socket: each slot has its own link', async () => {
  serve({p1: viewOf('p1')});
  await open('p1');
  const project = env.sockets.at(-1)!;
  project.accept();
  const states: string[] = [];
  const opens: boolean[] = [];
  connectSocket('verse', {url: 'ws://studio.test/ws?project=verse', onState: (s) => void states.push(s), onOpen: (r) => void opens.push(r)});
  const verse = env.sockets.at(-1)!;
  assert.notEqual(verse, project);
  assert.equal(project.closedByClient, false, 'connecting another slot leaves the project stream alone');
  verse.accept();
  assert.deepEqual([socketConnected('project'), socketConnected('verse')], [true, true]);

  const seen: string[] = [];
  const off = onServerEvent('toast', (e, meta) => void seen.push(`${meta.socket}:${e.text}`), 'test');
  try {
    verse.deliver({type: 'toast', level: 'info', text: 'a'});
    project.deliver({type: 'toast', level: 'info', text: 'b'});
  } finally {
    off();
  }
  assert.deepEqual(seen, ['verse:a', 'project:b'], 'a handler is told which socket an event came from');

  verse.drop();
  reconnectNow('verse');
  env.sockets.at(-1)!.accept();
  disconnectSocket('verse');
  assert.deepEqual(states, ['connecting', 'open', 'connecting', 'connecting', 'open', 'closed']);
  assert.deepEqual(opens, [false, true]);
  assert.deepEqual([socketConnected('project'), socketConnected('verse')], [true, false]);
});

// ---------------------------------------------------------------- saving and leaving

test('save: work registered with onBeforeSave reaches the server before every kind of save', async () => {
  const order: string[] = [];
  const off = onBeforeSave(async () => {
    await new Promise((r) => setTimeout(r, 1));
    order.push('flushed');
  });
  const saved = () => env.fetchCalls.filter((c) => c.method === 'POST' && /\/save(-as)?$/.test(c.url)).map((c) => c.url);
  try {
    serve({p1: viewOf('p1'), d1: viewOf('d1', {draft: true}), copy: viewOf('copy')}, {p1: true});
    env.route('POST', /\/save(-as)?$/, (c) => {
      order.push(`saved ${c.url}`);
      return {body: c.url.endsWith('-as') ? {id: 'copy', name: 'Copy'} : {savedAt: NOW, commit: 1, deferred: false, name: 'x'}};
    });

    await open('p1');
    await st().saveProject();
    assert.deepEqual(order, ['flushed', 'saved /api/projects/p1/save'], 'Save');

    order.length = 0;
    const leaving = st().confirmLeave('close');
    await env.settle();
    assert.equal(st().overlay, 'unsaved');
    await st().answerLeave('save');
    assert.equal(await leaving, true);
    assert.deepEqual(order, ['flushed', 'saved /api/projects/p1/save'], 'the Save answer of the unsaved prompt');

    order.length = 0;
    await st().saveProjectAs('Copy');
    await env.settle();
    assert.deepEqual(order, ['flushed', 'saved /api/projects/p1/save-as'], 'Save As of a saved project');
    assert.equal(st().view?.project.id, 'copy');

    await open('d1');
    order.length = 0;
    await st().saveProject();
    assert.deepEqual(order, [], 'Save on a draft only asks for a name');
    assert.equal(st().overlay, 'saveAs');
    await st().saveProjectAs('Named');
    assert.deepEqual(order, ['flushed', 'saved /api/projects/d1/save'], 'the first save of a draft');
    assert.deepEqual(saved().length, 4);
  } finally {
    off();
  }
});

test('save: a failing onBeforeSave stops the save and is reported as its failure', async () => {
  const off = onBeforeSave(() => {
    throw new Error('the mix could not be sent');
  });
  const saves = () => env.fetchCalls.filter((c) => c.method === 'POST' && /\/save(-as)?$/.test(c.url)).length;
  try {
    serve({p1: viewOf('p1')}, {p1: true});
    await open('p1');

    await st().saveProject();
    assert.equal(saves(), 0, 'nothing was saved');
    assert.deepEqual(st().toasts.map((t) => [t.level, t.text]), [['error', 'Save failed: the mix could not be sent']]);

    await assert.rejects(st().saveProjectAs('Copy'), /the mix could not be sent/);
    assert.equal(saves(), 0);

    const leaving = st().confirmLeave('quit');
    await env.settle();
    await assert.rejects(st().answerLeave('save'), /the mix could not be sent/);
    assert.equal(st().overlay, 'unsaved', 'the unsaved prompt stays open');
    assert.equal(saves(), 0);
    await st().answerLeave('cancel');
    assert.equal(await leaving, false);
    assert.equal(env.logged('store', 'pending edits could not be sent before the save; nothing was saved').length, 3);
  } finally {
    off();
  }
});

test('leave: a guard settles the question before the unsaved prompt is shown', async () => {
  serve({p1: viewOf('p1')}, {p1: true});
  await open('p1');
  const asked: string[] = [];
  let verdict: boolean | null = false;
  const off = onBeforeLeave((reason) => {
    asked.push(reason);
    return verdict;
  });
  try {
    assert.equal(await st().confirmLeave('quit'), false, 'the guard keeps the project open');
    assert.equal(st().overlay, null, 'the unsaved prompt was not shown');

    verdict = true;
    assert.equal(await st().confirmLeave('close'), true, 'the guard lets the project be left');
    assert.equal(st().leave, null);

    verdict = null;
    const leaving = st().confirmLeave('open');
    await env.settle();
    assert.equal(st().overlay, 'unsaved', 'a guard with no opinion leaves it to the unsaved prompt');
    await st().answerLeave('cancel');
    assert.equal(await leaving, false);
    assert.deepEqual(asked, ['quit', 'close', 'open']);
  } finally {
    off();
  }

  const offBroken = onBeforeLeave(() => {
    throw new Error('guard broke');
  });
  try {
    const leaving = st().confirmLeave('quit');
    await env.settle();
    assert.equal(st().overlay, 'unsaved', 'a guard that fails falls back to the unsaved prompt');
    await st().answerLeave('cancel');
    assert.equal(await leaving, false);
    assert.equal(env.logged('store', 'a leave guard failed; asking about unsaved work instead').length, 1);
  } finally {
    offBroken();
  }
});

test('leave: closing a project returns to the welcome dialog and forgets the project', async () => {
  serve({p1: viewOf('p1')});
  await open('p1');
  useStudio.setState({tab: 'assets'});
  st().closeProject();
  const s = st();
  assert.deepEqual([s.view, s.overlay, s.tab, s.promo, s.assetSel, s.connection], [null, 'welcome', 'studio', null, null, 'closed']);
  assert.equal(new URL(env.location.href).searchParams.get('project'), null);
});

// ---------------------------------------------------------------- (c) tabs

const SCENE_REF: Ref = {kind: 'scene', sceneId: 's01', source: 'sidebar'};

test('tab rules: which tabs need a project, where the Tab key leads, what a switch does', () => {
  const tabs = ['studio', 'assets', 'mastering', 'verse'] as const;
  const open = {hasProject: true, reviewing: false};
  assert.deepEqual(tabs.map((t) => tabBlocked(t, open)), [false, false, false, false]);
  assert.deepEqual(tabs.map((t) => tabBlocked(t, {hasProject: false, reviewing: false})), [false, true, true, false]);
  assert.deepEqual(tabs.map((t) => tabBlocked(t, {hasProject: true, reviewing: true})), [false, true, true, false]);
  assert.deepEqual(tabs.map(tabOnTabKey), ['mastering', null, 'studio', null]);

  const fx = tabTransition('studio', 'mastering', open);
  assert.deepEqual(fx, {pause: false, focus: 'full', clearComposerRefs: false, overlay: 'keep', loadPromo: false, loadProjectAssets: false});
  assert.deepEqual(tabTransition('mastering', 'assets', open), {pause: true, focus: 'restore', clearComposerRefs: false, overlay: 'keep', loadPromo: true, loadProjectAssets: true});
  assert.deepEqual(tabTransition('assets', 'studio', open), {pause: false, focus: 'keep', clearComposerRefs: false, overlay: 'keep', loadPromo: false, loadProjectAssets: false});
  assert.deepEqual(tabTransition('studio', 'verse', open), {pause: true, focus: 'keep', clearComposerRefs: true, overlay: 'keep', loadPromo: false, loadProjectAssets: false});
  assert.equal(tabTransition('studio', 'verse', {hasProject: false}).overlay, 'none');
  assert.equal(tabTransition('verse', 'studio', {hasProject: false}).overlay, 'welcome');
  assert.equal(tabTransition('verse', 'studio', open).clearComposerRefs, true);
});

test('tabs: Assets pauses the player, loads the Shorts once and resets comment and tool', async () => {
  serve({p1: viewOf('p1')});
  await open('p1');
  const reloads: number[] = [];
  const realLoad = st().loadProjectAssets;
  useStudio.setState({promo: null, tool: 'lasso', comment: {ref: SCENE_REF, anchor: {x: 1, y: 2}}, loadProjectAssets: async () => void reloads.push(1)});
  env.fetchCalls.length = 0;
  player.length = 0;
  try {
    st().setTab('assets');
    await env.settle();
    assert.deepEqual([st().tab, st().comment, st().tool], ['assets', null, 'pointer']);
    assert.deepEqual(player, ['pause']);
    assert.deepEqual(env.fetchCalls.map((c) => c.url), ['/api/projects/p1/promo'], 'the Shorts and thumbnails are fetched when they are not loaded');
    assert.equal(reloads.length, 1, "the project's own assets are reloaded on entering the tab");
    assert.deepEqual(env.logged('store', 'tab switched').map((l) => [l.from, l.to, l.projectId]), [['studio', 'assets', 'p1']]);

    st().setTab('assets');
    assert.equal(env.logged('store', 'tab switched').length, 1, 'switching to the shown tab does nothing');

    st().setTab('studio');
    st().setTab('assets');
    await env.settle();
    assert.equal(env.fetchCalls.filter((c) => c.url.endsWith('/promo')).length, 1, 'loaded Shorts are not fetched again');
    assert.equal(reloads.length, 2);
  } finally {
    useStudio.setState({loadProjectAssets: realLoad});
  }
});

test('tabs: Mastering keeps the player running and remembers the focus it replaces', async () => {
  serve({p1: viewOf('p1')});
  await open('p1');
  player.length = 0;
  assert.equal(st().focus, 'scene');

  st().setTab('mastering');
  assert.deepEqual([st().tab, st().focus, st().focusBeforeMastering], ['mastering', 'full', 'scene'], 'the whole programme plays while the mix is mastered');
  assert.deepEqual(player, [], 'the player is not paused: playing survives the switch');

  st().setTab('studio');
  assert.deepEqual([st().tab, st().focus, st().focusBeforeMastering], ['studio', 'scene', null], 'the focus chosen before comes back');

  // Leaving Mastering for another tab restores the focus as well.
  st().setTab('mastering');
  st().setTab('assets');
  assert.deepEqual([st().focus, st().focusBeforeMastering], ['scene', null]);
  assert.deepEqual(player, ['pause'], 'only the Assets tab paused the player');

  // A project closed from Mastering gets its focus back too.
  st().setTab('mastering');
  st().closeProject();
  assert.deepEqual([st().tab, st().focus, st().focusBeforeMastering], ['studio', 'scene', null]);
});

test('tabs: with a player mounted the focus changes through it', async () => {
  serve({p1: viewOf('p1')});
  await open('p1');
  const asked: string[] = [];
  // The player's own switch: it may reselect the scene and seek before it writes the focus.
  const off = registerFocusMode((f) => {
    asked.push(f);
    st().setFocus(f);
  });
  try {
    useStudio.setState({focus: 'full'});
    st().setTab('mastering');
    assert.deepEqual(asked, ['full'], 'asked even when the focus is already full: a library preview has to be left');
    assert.equal(st().focusBeforeMastering, 'full');
    st().setTab('studio');
    assert.deepEqual(asked, ['full'], 'nothing to put back');

    useStudio.setState({focus: 'scene'});
    st().setTab('mastering');
    st().setTab('studio');
    assert.deepEqual(asked, ['full', 'full', 'scene']);
    assert.equal(st().focus, 'scene');
  } finally {
    off();
  }

  const offBroken = registerFocusMode(() => {
    throw new Error('no player');
  });
  try {
    st().setTab('mastering');
    assert.equal(st().focus, 'full', 'a player that fails does not leave the focus behind');
    assert.equal(env.logged('store', 'the player could not change its focus for the tab; writing the focus directly').length, 1);
  } finally {
    offBroken();
  }
});

test('tabs: a tab that needs a project is refused without one and while the designs are reviewed', async () => {
  st().setTab('assets');
  st().setTab('mastering');
  assert.equal(st().tab, 'studio');
  assert.deepEqual(env.logged('store', 'tab switch refused').map((l) => [l.level, l.to, l.reason]), [['debug', 'assets', 'no project open'], ['debug', 'mastering', 'no project open']]);

  serve({p1: viewOf('p1', {mode: 'auto', build: {state: 'review'}})});
  await open('p1');
  st().setTab('assets');
  st().setTab('mastering');
  assert.equal(st().tab, 'studio');
  assert.equal(env.logged('store', 'tab switch refused').at(-1)?.reason, 'the designs are being reviewed');
  st().setTab('verse');
  assert.equal(st().tab, 'verse', 'the Channelverse is always reachable');
});

test('tabs: with no project the Channelverse shows no dialog and Studio shows the welcome dialog', async () => {
  serve({});
  assert.equal(st().overlay, 'welcome');
  useStudio.setState({composerRefs: [SCENE_REF]});

  st().setTab('verse');
  assert.deepEqual([st().tab, st().overlay], ['verse', null]);
  assert.deepEqual(st().composerRefs, [], 'references attached in one chat do not follow into the other');
  assert.deepEqual(player, ['pause']);

  st().setOverlay('welcome');
  st().setOverlay(null);
  assert.equal(st().overlay, null, 'on the Channelverse tab the welcome dialog can be closed');

  env.fetchCalls.length = 0;
  st().setTab('studio');
  await env.settle();
  assert.deepEqual([st().tab, st().overlay], ['studio', 'welcome']);
  assert.deepEqual(env.fetchCalls.map((c) => c.url), ['/api/projects'], 'the welcome dialog lists the saved projects');
  st().setOverlay(null);
  assert.equal(st().overlay, 'welcome', 'on Studio there is nothing behind the dialog without a project');
});

test('tabs: a project that goes back to review, or is closed, leaves Assets and Mastering', async () => {
  serve({p1: viewOf('p1', {mode: 'auto'})});
  await open('p1');
  st().setTab('assets');
  dispatch({type: 'project', view: viewOf('p1', {mode: 'auto', build: {state: 'review'}})});
  assert.equal(st().tab, 'studio', 'a project event that enters review');
  assert.deepEqual(env.logged('store', 'tab no longer available').map((l) => [l.level, l.tab, l.projectId]), [['warn', 'assets', 'p1']]);
  await env.settle();

  dispatch({type: 'project', view: viewOf('p1', {mode: 'auto'})});
  st().setTab('mastering');
  dispatch({type: 'build', build: {state: 'review'}});
  assert.deepEqual([st().tab, st().focus, st().focusBeforeMastering], ['studio', 'scene', null], 'a build event that enters review');
  await env.settle();

  // Closing keeps the Channelverse tab (it needs no project) and nothing else.
  dispatch({type: 'build', build: {state: 'done'}});
  st().setTab('verse');
  useStudio.setState({composerRefs: [SCENE_REF]});
  st().closeProject();
  assert.deepEqual([st().view, st().tab, st().overlay], [null, 'verse', null]);
  assert.deepEqual(st().composerRefs, [SCENE_REF], "the Channelverse chat's references stay");
  assert.equal(env.logged('store', 'tab no longer available').length, 2);
});

test('tabs: opening a project always lands on Studio', async () => {
  serve({p1: viewOf('p1')});
  st().setTab('verse');
  await open('p1');
  assert.deepEqual([st().tab, st().overlay, st().focusBeforeMastering], ['studio', null, null]);
});

// ---------------------------------------------------------------- (d) chat scopes

/** A second conversation, as a tab with its own agent session would register it. */
const fakeScope = () => {
  const calls: string[] = [];
  let chat: ChatState = {sessionId: 'v0', messages: [], busy: false, queue: 0, loaded: true};
  const project = viewOf('verse');
  const scope: ChatScope = {
    socket: 'verse',
    chat: () => chat,
    project: () => project,
    patch: (fn) => {
      chat = fn(chat);
    },
    send: async ({text, refs, source}) => void calls.push(`send ${source} "${text}" refs=${refs.length}`),
    stop: async () => void calls.push('stop'),
    clear: async () => void calls.push('clear'),
    undo: async () => void calls.push('undo'),
    labels: {
      agentName: 'Other agent',
      clearTitle: 'Start a fresh session for the other chat',
      placeholder: 'Ask the other agent…',
      disabledHint: 'The other chat is not loaded',
      emptyTitle: 'Nothing yet',
      emptyText: 'Say something.',
      suggestions: ['one'],
      notLoaded: 'Not loaded.',
      undoLabel: 'Undo the other change',
    },
  };
  return {scope, calls, chat: () => chat, project};
};

test('chat: without a scope every tab talks to the open project', async () => {
  serve({p1: viewOf('p1')});
  env.route('POST', /\/chat$/, (c) => ({body: {message: {id: 'm1', role: 'user', createdAt: NOW, parts: [{type: 'text', text: (c.body as {text: string}).text}], status: 'queued'}}}));
  env.route('POST', /\/chat\/(stop|clear)$/, () => ({}));
  env.route('POST', /\/undo$/, () => ({body: {reverted: 'abc'}}));
  await open('p1');
  for (const tab of ['studio', 'assets', 'mastering', 'verse'] as const) {
    useStudio.setState({tab});
    assert.equal(chatOf(st()), st().chat, `${tab}: the project's conversation`);
    assert.equal(chatProjectOf(st()), st().view, `${tab}: the open project`);
    assert.equal(chatTarget(st()).socket, 'project');
  }
  useStudio.setState({tab: 'studio', composerRefs: [SCENE_REF]});
  const labels = chatTarget(st()).labels;
  assert.deepEqual([labels.agentName, labels.notLoaded, labels.undoLabel, labels.placeholder], ['Agent', 'No project open.', 'Undo last change', 'Ask the agent to change the video…']);

  env.fetchCalls.length = 0;
  await st().sendChat('  make it faster ', st().composerRefs, {source: 'chat'});
  await st().stopAgent();
  await st().undo();
  await st().clearSession();
  assert.deepEqual(env.fetchCalls.map((c) => `${c.method} ${c.url}`), ['POST /api/projects/p1/chat', 'POST /api/projects/p1/chat/stop', 'POST /api/projects/p1/undo', 'POST /api/projects/p1/chat/clear']);
  assert.deepEqual(env.fetchCalls[0].body, {text: 'make it faster', refs: [SCENE_REF], source: 'chat', selectedSceneId: 's01', playheadFrame: 0});
  assert.deepEqual(st().composerRefs, [], 'references that went out with the message leave the composer');
  assert.deepEqual(st().chat.messages, [], 'the session was cleared');

  st().closeProject();
  await assert.rejects(st().sendChat('x', []), /no project open/);
  assert.equal(chatProjectOf(st()), null, 'nothing to talk to: the chat is disabled');
});

test('chat: images in the composer are uploaded when their message is sent, and the message names them', async () => {
  serve({p1: viewOf('p1')});
  let stored = 0;
  env.route('POST', /\/chat\/images$/, () => ({body: {path: `.studio/attachments/image-${++stored}.png`}}));
  env.route('POST', /\/chat$/, (c) => ({body: {message: {id: 'm1', role: 'user', createdAt: NOW, parts: [{type: 'text', text: (c.body as {text: string}).text}], images: (c.body as {images?: string[]}).images, status: 'queued'}}}));
  await open('p1');
  const shot = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', {type: 'image/png'});
  const sketch = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'sketch.jpg', {type: 'image/jpeg'});

  // What cannot be attached is left out, and said.
  st().attachImages([shot, new File(['%PDF-1.7'], 'notes.pdf', {type: 'application/pdf'}), new File([], 'nothing.png', {type: 'image/png'}), sketch]);
  assert.deepEqual(st().composerImages.map((i) => i.file.name), ['shot.png', 'sketch.jpg']);
  assert.ok(st().composerImages.every((i) => i.url.startsWith('blob:')), 'each has a preview');
  assert.match(st().toasts.at(-1)?.text ?? '', /“notes\.pdf” is not a PNG, JPEG, GIF or WebP image\. “nothing\.png” is empty\./);
  st().detachImage(st().composerImages[1].id);
  assert.deepEqual(st().composerImages.map((i) => i.file.name), ['shot.png']);

  // A message carries at most eight.
  st().attachImages(Array.from({length: 9}, (_, i) => new File([new Uint8Array([0x89])], `more-${i}.png`, {type: 'image/png'})));
  assert.equal(st().composerImages.length, 8);
  assert.match(st().toasts.at(-1)?.text ?? '', /at most 8 images; 2 were left out/);
  useStudio.setState({composerImages: st().composerImages.slice(0, 1)});

  env.fetchCalls.length = 0;
  const images = st().composerImages;
  await st().sendChat('make it look like this', [], {images});
  assert.deepEqual(env.fetchCalls.map((c) => `${c.method} ${c.url}`), ['POST /api/projects/p1/chat/images', 'POST /api/projects/p1/chat']);
  assert.equal(env.fetchCalls[0].body, shot, 'the file goes up as it is');
  assert.deepEqual((env.fetchCalls[1].body as {images?: string[]}).images, ['.studio/attachments/image-1.png']);
  assert.deepEqual(st().chat.messages.at(-1)?.images, ['.studio/attachments/image-1.png']);

  // An image alone is a message; an upload that fails sends nothing.
  env.fetchCalls.length = 0;
  await st().sendChat('', [], {images});
  assert.deepEqual((env.fetchCalls[1].body as {text: string; images?: string[]}).text, '');
  env.route('POST', /\/chat\/images$/, () => ({status: 400, body: {error: 'only PNG, JPEG, GIF or WebP images can be attached'}}));
  env.fetchCalls.length = 0;
  await assert.rejects(st().sendChat('and this', [], {images}), /only PNG, JPEG, GIF or WebP/);
  assert.deepEqual(env.fetchCalls.map((c) => `${c.method} ${c.url}`), ['POST /api/projects/p1/chat/images'], 'the message did not go out without its image');
  assert.match(st().toasts.at(-1)?.text ?? '', /^Message not sent: only PNG/);

  // A failed send puts its images back, once; the other chat does not inherit them.
  st().restoreImages(images);
  st().restoreImages(images);
  assert.equal(st().composerImages.length, 1);
  st().setTab('verse');
  assert.deepEqual(st().composerImages, [], 'images waiting for one chat do not follow into the other');
});

test('chat: a registered scope gets the chat actions on its tab and the chat events of its socket', async () => {
  serve({p1: viewOf('p1')});
  await open('p1');
  const other = fakeScope();
  const off = registerChatScope('verse', other.scope);
  try {
    const projectChat = st().chat;
    assert.equal(chatTarget(st()).socket, 'project', 'another tab keeps the project chat');

    useStudio.setState({tab: 'verse'});
    assert.equal(chatTarget(st()), other.scope);
    assert.equal(chatOf(st()), other.chat());
    assert.equal(chatProjectOf(st()), other.project);
    assert.equal(chatTarget(st()).labels.agentName, 'Other agent');

    env.fetchCalls.length = 0;
    await st().sendChat('hello', [SCENE_REF], {source: 'comment'});
    await st().sendChat('again', []);
    await st().stopAgent();
    await st().clearSession();
    await st().undo();
    assert.deepEqual(other.calls, ['send comment "hello" refs=1', 'send chat "again" refs=0', 'stop', 'clear', 'undo']);
    assert.deepEqual(env.fetchCalls, [], 'nothing was sent to the open project');

    // Chat events arrive by socket, whichever tab is shown.
    useStudio.setState({tab: 'studio'});
    const message = {id: 'v1', role: 'assistant', createdAt: NOW, parts: [], status: 'done'} as const;
    assert.deepEqual(dispatch({type: 'chat.message', message: {...message, parts: []}}, 'verse').fields, []);
    assert.deepEqual(dispatch({type: 'agent', agent: {sessionId: 'v2', busy: true, queue: 3}}, 'verse').fields, []);
    assert.deepEqual([other.chat().messages.length, other.chat().busy, other.chat().queue, other.chat().sessionId], [1, true, 3, 'v2']);
    assert.deepEqual(dispatch({type: 'chat.cleared', sessionId: null}, 'verse').fields, []);
    assert.deepEqual([other.chat().messages.length, other.chat().sessionId], [0, null]);
    assert.equal(st().chat, projectChat, "the project's conversation was not touched");
    assert.equal(st().view?.agent.busy, false);

    // And the project's own events still reach the project chat while the other tab is shown.
    useStudio.setState({tab: 'verse'});
    assert.deepEqual(dispatch({type: 'chat.message', message: {...message, id: 'p1', parts: []}}).fields, ['chat']);
    assert.equal(st().chat.messages.at(-1)?.id, 'p1');
    assert.equal(other.chat().messages.length, 0);
  } finally {
    off();
  }
  assert.equal(chatTarget(st()).socket, 'project', 'unregistering gives the tab back to the project chat');
  dispatch({type: 'chat.message', message: {id: 'late', role: 'assistant', createdAt: NOW, parts: [], status: 'done'}}, 'verse');
  assert.equal(env.logged('chat', 'chat event dropped: no chat scope claims its socket').length, 1);
});

// ---------------------------------------------------------------- requests

test('request: the shared helper returns JSON and throws the server error with its details', async () => {
  env.route('GET', '/api/thing', () => ({body: {ok: true}}));
  env.route('POST', '/api/thing', (c) => ({status: 409, body: {error: 'not now', code: 'busy', echoed: c.body}}));
  env.route('DELETE', '/api/thing', () => ({}));
  assert.deepEqual(await request<{ok: boolean}>('GET', '/api/thing'), {ok: true});
  assert.equal(await request<void>('DELETE', '/api/thing'), undefined);
  await assert.rejects(request('POST', '/api/thing', {body: {a: 1}, quiet: [409]}), (e: unknown) => {
    assert.ok(e instanceof ApiError);
    assert.deepEqual([e.message, e.status, e.route, e.detail?.code, e.detail?.echoed], ['not now', 409, '/api/thing', 'busy', {a: 1}]);
    return true;
  });
  assert.deepEqual(env.logged('api'), [], 'an expected status is not logged as a failure');
  await assert.rejects(request('GET', '/api/missing'), /no fake route/);
  assert.equal(env.logged('api').length, 1);
});

test('new project: the form carries Fill audio FX to the server, off unless asked for', async () => {
  serve({uploaded: viewOf('uploaded', {build: {state: 'running', stage: 'queued'}})});
  const audio = new File(['riff'], 'voice.wav', {type: 'audio/wav'});
  await st().createProject({name: ' Pilot ', brief: 'b', mode: 'auto', visuals: '2d', audio});
  await env.settle();
  assert.deepEqual(env.uploads[0].fields, {name: 'Pilot', brief: 'b', mode: 'auto', visuals: '2d', fillAudioFx: '0'});
  assert.deepEqual(env.uploads[0].files, {audio: {name: 'voice.wav', size: 4}});
  assert.deepEqual([st().view?.project.id, st().overlay, st().uploadProgress], ['uploaded', 'building', null]);

  st().closeProject();
  await st().createProject({name: '', brief: '', mode: 'auto', visuals: '2d', audio, fillAudioFx: true});
  await env.settle();
  assert.deepEqual([env.uploads[1].fields.name, env.uploads[1].fields.fillAudioFx], ['voice', '1']);

  // Visuals left out of the form are left out of the upload: the server sets none.
  st().closeProject();
  await st().createProject({name: 'Story', brief: '', mode: 'auto', audio});
  await env.settle();
  assert.equal('visuals' in env.uploads[2].fields, false);
});

// ---------------------------------------------------------------- (e) dialogs

const {registerOverlay} = await import('../client/components/overlays/registry');
const QUESTION = {title: 'Delete the folder?', body: 'Its scenes stay in the list.', confirmLabel: 'Delete', danger: true};

test('confirm: a question covers the page and its answer brings back what was shown before', async () => {
  serve({p1: viewOf('p1')});
  await open('p1');
  assert.equal(st().overlay, null);
  const yes = st().askConfirm(QUESTION);
  assert.deepEqual([st().overlay, st().confirm], ['confirm', QUESTION]);
  st().answerConfirm(true);
  assert.equal(await yes, true);
  assert.deepEqual([st().overlay, st().confirm], [null, null]);

  st().setOverlay('saveAs');
  const no = st().askConfirm({title: 'Replace it?', body: '', confirmLabel: 'Replace'});
  st().answerConfirm(false);
  assert.equal(await no, false, 'Cancel and Esc answer no');
  assert.equal(st().overlay, 'saveAs', 'the dialog under the question is back');
  st().answerConfirm(true);
  assert.equal(env.logged('dialogs', 'confirmation answered with none open').length, 1, 'a late answer changes nothing');
});

test('confirm: without a project the welcome dialog comes back after the answer', async () => {
  const q = st().askConfirm(QUESTION);
  st().answerConfirm(true);
  assert.equal(await q, true);
  assert.equal(st().overlay, 'welcome');
});

test('confirm: another dialog taking its place answers no; a second question replaces the first', async () => {
  serve({p1: viewOf('p1')}, {p1: true});
  await open('p1');
  const first = st().askConfirm(QUESTION);
  const second = st().askConfirm({title: 'Second', body: '', confirmLabel: 'OK'});
  assert.equal(await first, false, 'the first question is answered no');
  assert.equal(st().confirm?.title, 'Second');
  st().answerConfirm(true);
  assert.equal(await second, true);
  assert.equal(st().overlay, null, 'back to the editor, not to the first question');

  // The unsaved prompt replaces a question, and hands back to it when cancelled: it closes.
  const third = st().askConfirm(QUESTION);
  const leaving = st().confirmLeave('quit');
  await env.settle();
  assert.equal(st().overlay, 'unsaved');
  assert.equal(await third, false);
  await st().answerLeave('cancel');
  assert.equal(await leaving, false);
  assert.deepEqual([st().overlay, st().confirm], [null, null], 'no empty question is left on screen');
  assert.equal(env.logged('dialogs', 'a confirmation came back with no question; closing it').length, 1);

  const fourth = st().askConfirm(QUESTION);
  st().closeProject();
  assert.equal(await fourth, false, 'closing the project answers no');
  assert.equal(st().overlay, 'welcome');
});

test('registered dialogs: opened by id with their props; an unknown id opens nothing', () => {
  const Dialog = () => null;
  const off = registerOverlay('soundReplace', Dialog);
  try {
    st().openOverlay('nothing-here', {a: 1});
    assert.equal(st().overlay, 'welcome');
    assert.equal(env.logged('dialogs', 'no dialog is registered under this id')[0]?.id, 'nothing-here');

    st().openOverlay('soundReplace', {clip: 'c1'});
    assert.deepEqual([st().overlay, st().overlayProps], ['x:soundReplace', {clip: 'c1'}]);
    st().setOverlay(null);
    assert.equal(st().overlay, 'welcome', 'closing it with no project open shows the welcome dialog');
  } finally {
    off();
  }
  assert.throws(() => registerOverlay('Not An Id', Dialog), /short lowercase word/);
  assert.deepEqual(
    ['answerConfirm', 'askConfirm', 'confirm', 'openOverlay', 'overlayProps'].filter((k) => !sliceKeys.dialogs.includes(k)),
    [],
    'the dialog slice holds the question and the registered dialogs',
  );
});

// ---------------------------------------------------------------- (f) scene folders

const {deleteFolderText, newFolderName} = await import('../client/store/folders');
const {buildMenu} = await import('../client/menu/registry');
await import('../client/menus');
import type {FolderOp, SceneFolders} from '../shared/folders';

const ACT: SceneFolders = {
  folders: [
    {id: 'fact00001', name: 'Act one', parent: null},
    {id: 'falt00002', name: 'Alternates', parent: 'fact00001'},
  ],
  of: {s02: 'falt00002'},
};

/** The scene-folders route: records each batch and answers with the next view (or a refusal). */
const serveFolders = (answer: (ops: FolderOp[]) => {status?: number; body?: unknown}) => {
  const batches: FolderOp[][] = [];
  env.route('POST', /\/scene-folders$/, (c) => {
    const ops = (c.body as {ops: FolderOp[]}).ops;
    batches.push(ops);
    return answer(ops);
  });
  return batches;
};

test('folders: a new folder gets a free name, files the scenes asked for and opens its name field', async () => {
  serve({p1: viewOf('p1')});
  await open('p1');
  const batches = serveFolders(() => ({body: {view: viewOf('p1', {sceneFolders: {folders: [{id: 'fnew00001', name: 'New folder', parent: null}], of: {s01: 'fnew00001'}}}), created: ['fnew00001']}}));
  await st().createSceneFolder(null, {withScenes: ['s01']});
  assert.deepEqual(batches, [
    [
      {op: 'create', name: 'New folder', parent: null, ref: '$n'},
      {op: 'move-scenes', sceneIds: ['s01'], folder: '$n'},
    ],
  ]);
  assert.deepEqual(st().view?.project.sceneFolders?.of, {s01: 'fnew00001'}, 'the answer is applied at once');
  assert.equal(st().folderRenaming, 'fnew00001');
  st().closeProject();
  assert.equal(st().folderRenaming, null, 'the name field closes with the project');
});

test('folders: new folder names count up among the siblings, ignoring case', () => {
  const f = (name: string, parent: string | null = null) => ({id: `f${name.length}`, name, parent});
  assert.equal(newFolderName([], null), 'New folder');
  assert.equal(newFolderName([f('new folder')], null), 'New folder 2');
  assert.equal(newFolderName([f('New folder'), f('New folder 3')], null), 'New folder 2', 'the smallest free number');
  assert.equal(newFolderName([f('New folder', 'fother001')], null), 'New folder', 'only siblings count');
});

test('folders: a refused name is shown under the field; other refusals and failures are toasts', async () => {
  serve({p1: viewOf('p1', {sceneFolders: ACT})});
  await open('p1');
  assert.equal(await st().renameSceneFolder('fact00001', '   '), 'Give the folder a name.');
  assert.equal(await st().renameSceneFolder('fact00001', 'x'.repeat(61)), 'A name can have 60 characters at most.');
  assert.equal(await st().renameSceneFolder('fact00001', 'a/b'), 'A name cannot contain / or \\.');

  let answer: {status?: number; body?: unknown} = {status: 409, body: {error: 'op 0: a folder named "Intro" already exists here', code: 'folder-exists'}};
  const batches = serveFolders(() => answer);
  assert.equal(await st().renameSceneFolder('fact00001', '  Intro  '), 'A folder named “Intro” already exists here.');
  assert.deepEqual(batches[0], [{op: 'rename', id: 'fact00001', name: 'Intro'}], 'the name is sent cleaned');
  assert.equal(batches.length, 1, 'names refused here never reach the server');

  answer = {status: 404, body: {error: 'op 0: no folder fact00001', code: 'folder-not-found'}};
  assert.equal(await st().renameSceneFolder('fact00001', 'Intro'), null);
  answer = {status: 409, body: {error: 'op 0: too deep', code: 'folder-depth'}};
  await st().moveSceneFolder('falt00002', null);
  answer = {status: 409, body: {error: 'op 0: kernel', code: 'scene-not-fileable'}};
  await st().moveScenesToFolder(['k01'], 'fact00001');
  env.route('POST', /\/scene-folders$/, () => {
    throw new Error('connection refused');
  });
  await st().moveScenesToFolder(['s01'], 'fact00001');
  assert.deepEqual(
    st().toasts.map((t) => [t.level, t.text]),
    [
      ['warn', 'That folder no longer exists.'],
      ['warn', 'Folders can be nested 6 deep at most.'],
      ['warn', 'Kernel pages cannot be filed in folders.'],
      ['error', 'Could not change the folders: studio server unreachable'],
    ],
  );
  assert.equal(env.logged('folders', 'folder change refused').length, 4);
  assert.equal(env.logged('folders', 'folder change failed').length, 1);

  // A folder dropped where it already is sends nothing.
  const before = env.fetchCalls.length;
  await st().moveSceneFolder('falt00002', 'fact00001');
  await st().moveScenesToFolder([], null);
  assert.equal(env.fetchCalls.length, before);
});

test('folders: deleting a folder that holds something asks first, and says where its contents go', async () => {
  const ids = new Set(['s01', 's02']);
  assert.equal(deleteFolderText(ACT.folders, ACT.of, ids, 'falt00002'), 'Its 1 scene moves to “Act one”. No scene is deleted.');
  assert.equal(deleteFolderText(ACT.folders, {s01: 'fact00001', s02: 'fact00001'}, ids, 'fact00001'), 'Its 2 scenes and 1 folder move to the top of the list. No scene is deleted.');
  assert.equal(deleteFolderText(ACT.folders, {gone: 'falt00002'}, ids, 'falt00002'), null, 'a scene that no longer exists does not count');

  serve({p1: viewOf('p1', {sceneFolders: ACT})});
  await open('p1');
  const batches = serveFolders(() => ({body: {view: viewOf('p1'), created: []}}));
  const asking = st().deleteSceneFolder('fact00001');
  await env.settle();
  assert.deepEqual([st().overlay, st().confirm], [
    'confirm',
    {title: 'Delete folder “Act one”?', body: 'Its 1 folder moves to the top of the list. No scene is deleted.', confirmLabel: 'Delete folder', danger: true},
  ]);
  st().answerConfirm(false);
  await asking;
  assert.equal(batches.length, 0, 'Cancel deletes nothing');

  const deleting = st().deleteSceneFolder('fact00001');
  await env.settle();
  st().answerConfirm(true);
  await deleting;
  assert.deepEqual(batches, [[{op: 'delete', id: 'fact00001'}]]);
  assert.equal(st().view?.project.sceneFolders, undefined);

  // An empty folder goes without a question.
  useStudio.setState({view: viewOf('p1', {sceneFolders: {folders: [{id: 'fempty001', name: 'Empty', parent: null}], of: {}}})});
  await st().deleteSceneFolder('fempty001');
  assert.equal(st().overlay, null);
  assert.deepEqual(batches[1], [{op: 'delete', id: 'fempty001'}]);
});

test('folder menus: a scene row moves to a folder by path; folders and the empty list have their items', async () => {
  serve({p1: viewOf('p1', {sceneFolders: ACT})});
  await open('p1');
  const anchor = {x: 1, y: 2};
  const ids = (entries: ReturnType<typeof buildMenu>) => entries.map((e) => ('kind' in e && e.kind === 'separator' ? '—' : (e as {id: string}).id));

  const row = buildMenu({kind: 'scene', target: {sceneId: 's02', source: 'sidebar', kernel: false}, anchor, state: st()});
  assert.deepEqual(ids(row), ['comment', '—', 'sound:scene', 'sound:fill-scene', '—', 'move-to-folder']);
  const sub = row.find((e) => (e as {id?: string}).id === 'move-to-folder') as {label: string; entries: {id?: string; label?: string; checked?: boolean}[]};
  assert.equal(sub.label, 'Move to folder');
  assert.deepEqual(
    sub.entries.map((e) => [e.label ?? '—', e.checked]),
    [
      ['No folder', false],
      ['Act one', false],
      ['Act one / Alternates', true],
      ['—', undefined],
      ['New folder…', undefined],
    ],
  );
  const batches = serveFolders(() => ({body: {view: viewOf('p1', {sceneFolders: {...ACT, of: {s02: 'fact00001'}}}), created: []}}));
  await (sub.entries[1] as {run(): Promise<void>}).run();
  assert.deepEqual(batches[0], [{op: 'move-scenes', sceneIds: ['s02'], folder: 'fact00001'}]);

  assert.deepEqual(ids(buildMenu({kind: 'scene', target: {sceneId: 'k01', source: 'sidebar', kernel: true}, anchor, state: st()})), ['comment'], 'kernel pages are not filed');
  assert.deepEqual(ids(buildMenu({kind: 'scene', target: {sceneId: 's01', source: 'timeline', slot: 0, kernel: false}, anchor, state: st()})), ['comment', '—', 'sound:scene'], 'a clip comments or asks for a sound; filing and filling are on the scene list');

  const folder = buildMenu({kind: 'scene-folder', target: {folderId: 'falt00002'}, anchor, state: st()});
  assert.deepEqual(ids(folder), ['folder:new-inside', 'folder:rename', '—', 'folder:delete']);
  const [inside, rename, , del] = folder as {disabled?: boolean; hint?: string; danger?: boolean; run(): unknown}[];
  assert.equal(inside.disabled, false);
  assert.deepEqual([rename.hint, del.hint, del.danger], ['F2', 'Del', true]);
  rename.run();
  assert.equal(st().folderRenaming, 'falt00002');
  st().setFolderRenaming(null);

  const chain = Array.from({length: 6}, (_, i) => ({id: `fdeep0000${i}`, name: `Level ${i + 1}`, parent: i ? `fdeep0000${i - 1}` : null}));
  useStudio.setState({view: viewOf('p1', {sceneFolders: {folders: chain, of: {}}})});
  const deepest = buildMenu({kind: 'scene-folder', target: {folderId: 'fdeep00005'}, anchor, state: st()})[0] as {disabled?: boolean; disabledReason?: string};
  assert.deepEqual([deepest.disabled, deepest.disabledReason], [true, 'Folders can be nested 6 deep at most']);

  assert.deepEqual(ids(buildMenu({kind: 'scene-list', target: {}, anchor, state: st()})), ['folder:new']);
  assert.deepEqual(['folderRenaming', 'setFolderRenaming', 'folderOps', 'createSceneFolder', 'renameSceneFolder', 'moveSceneFolder', 'moveScenesToFolder', 'deleteSceneFolder'].filter((k) => !sliceKeys.folders?.includes(k)), []);
});
