// Rekord ↔ Studio through the application, against stand-ins for both servers, the pages and the
// tabs: Open in Rekord (already open, opened by the page, cancelled there, refused, gone, the page
// not loaded), a new voiceover for a Studio project (refusals before anything is asked, the open
// project and the target's own unsaved work settled first, cancels back on the tab the user came
// from, the start), the linked projects listed for Rekord's export dialog, the stage play a Rekord
// project carries to a new Studio project, Scribe's Channelverse calls, and Settings opened for a
// program.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {REKORD_ID_RE, STAGEPLAY_MAX_BYTES, STAGEPLAY_TEXT_MAX_BYTES, makeCrossApp, readStageplay, readStageplayText} from '../src/crossApp.js';

const RK = 'rk-0123456789abcdef';
const FILE = '/exports/audio/take-2.wav';

const httpError = (status, error, code) => Object.assign(new Error(error), {status, detail: code ? {error, code} : {error}});

/**
 * The application around the flows. `routes` answers server requests by "METHOD server route"
 * (a function, a value, or an error to throw); `pages` answers host hooks by "server hook".
 */
const world = ({routes = {}, pages = {}, ready = {rekord: true, studio: true}, open = null, leave = 'ok', test: testAnswer = null, status = {available: true}} = {}) => {
  const w = {
    tab: 'rekord',
    tabs: /** @type {string[]} */ ([]),
    calls: /** @type {{server: string, method: string, route: string, body: any}[]} */ ([]),
    asked: /** @type {{server: string, hook: string, args: unknown[]}[]} */ ([]),
    logs: /** @type {{level: string, context: string, message: string, extra: any}[]} */ ([]),
    shown: /** @type {string[]} */ ([]),
    home: /** @type {[string, string | undefined][]} */ ([]),
    left: 0,
    open,
  };
  w.cross = makeCrossApp({
    log: (level, context, message, extra) => void w.logs.push({level, context, message, extra}),
    serverFetch: async (server, route, init = {}) => {
      const method = init.method ?? 'GET';
      w.calls.push({server, method, route, body: init.body ? JSON.parse(String(init.body)) : null});
      const key = `${method} ${server} ${route}`;
      if (!(key in routes)) throw httpError(404, `no stand-in for ${key}`);
      const r = routes[key];
      const out = typeof r === 'function' ? await r(init) : r;
      if (out instanceof Error) throw out;
      return out;
    },
    serverReady: (name) => ready[name] === true,
    selectTab: (tab) => {
      w.tab = tab;
      w.tabs.push(tab);
    },
    activeTab: () => w.tab,
    callPage: async (server, hook, args) => {
      w.asked.push({server, hook, args});
      w.tab = server;
      const key = `${server} ${hook}`;
      if (!(key in pages)) return null;
      const r = pages[key];
      return typeof r === 'function' ? r(...args) : r;
    },
    showStudioProject: async (id) => {
      w.shown.push(id);
      w.open = id;
      w.tab = 'studio';
    },
    studioOpenProject: () => w.open,
    leaveStudioProject: async () => {
      w.left++;
      w.tab = 'studio';
      if (leave instanceof Error) throw leave;
      return leave;
    },
    leaveAnswer: () => testAnswer,
    studioStatus: async () => status,
    showHome: (section, anchor) => {
      w.tab = 'home';
      w.home.push([section, anchor]);
    },
  });
  return w;
};

const logged = (w, level, message) => w.logs.filter((l) => l.level === level && l.message === message);

// ---------------------------------------------------------------- Open in Rekord

test('Open in Rekord: a malformed id is refused, a Rekord that is not running or a project that is gone are reported', async () => {
  const w = world();
  for (const id of [undefined, 'rk_missing', 'rk-0123', `${RK}0`, 42]) await assert.rejects(w.cross.openRekordProject({id}), {code: 'bad-request'});
  assert.equal(REKORD_ID_RE.test(RK), true);

  const down = world({ready: {rekord: false, studio: true}});
  assert.deepEqual(await down.cross.openRekordProject({id: RK}), {ok: false, code: 'unavailable', reason: 'Rekord is not running.'});
  assert.deepEqual(down.calls, []);

  const gone = world({routes: {[`GET rekord /api/projects/find?id=${RK}`]: httpError(404, 'The Rekord project this audio came from no longer exists', 'no-such-project')}});
  assert.deepEqual(await gone.cross.openRekordProject({id: RK}), {ok: false, code: 'gone', reason: 'The Rekord project no longer exists.'});
  assert.equal(gone.tab, 'rekord');

  const broken = world({routes: {[`GET rekord /api/projects/find?id=${RK}`]: httpError(500, 'disk error')}});
  broken.tab = 'studio';
  const out = await broken.cross.openRekordProject({id: RK});
  assert.deepEqual([out.ok, out.code], [false, 'unavailable']);
  assert.equal(broken.tab, 'studio', 'the Studio tab stays');
  assert.equal(logged(broken, 'error', 'Rekord could not look the project up').length, 1);
});

test('Open in Rekord: an open project is shown; another is opened by the page, which may ask about unsaved work', async () => {
  const find = (current) => ({[`GET rekord /api/projects/find?id=${RK}`]: {name: 'The take', key: 'The take', untitled: false, current}});

  const already = world({routes: find(true)});
  already.tab = 'studio';
  assert.deepEqual(await already.cross.openRekordProject({id: RK}), {ok: true, name: 'The take', already: true});
  assert.equal(already.tab, 'rekord');
  assert.deepEqual(already.asked, []);

  const opened = world({routes: find(false), pages: {'rekord openProjectById': {ok: true}}});
  opened.tab = 'studio';
  assert.deepEqual(await opened.cross.openRekordProject({id: RK}), {ok: true, name: 'The take', already: false});
  assert.deepEqual(opened.asked, [{server: 'rekord', hook: 'openProjectById', args: [RK]}]);
  assert.equal(opened.tab, 'rekord');

  const kept = world({routes: find(false), pages: {'rekord openProjectById': {ok: false, cancelled: true, reason: 'The open project was kept.'}}});
  kept.tab = 'studio';
  assert.deepEqual(await kept.cross.openRekordProject({id: RK}), {ok: true, name: 'The take', already: false, cancelled: true});
  assert.equal(kept.tab, 'rekord', 'a cancel leaves Rekord shown with its own project');

  const recording = world({routes: find(false), pages: {'rekord openProjectById': {ok: false, code: 'recording', reason: 'Rekord is recording. Stop the take first.'}}});
  recording.tab = 'studio';
  assert.deepEqual(await recording.cross.openRekordProject({id: RK}), {ok: false, code: 'refused', reason: 'Rekord is recording. Stop the take first.'});
  assert.equal(recording.tab, 'studio', 'a refusal goes back to the tab it came from');

  const vanished = world({routes: find(false), pages: {'rekord openProjectById': {ok: false, code: 'not-found', reason: 'gone'}}});
  assert.equal((await vanished.cross.openRekordProject({id: RK})).code, 'gone');
});

test('Open in Rekord: without its page, Rekord’s server opens the project, or refuses', async () => {
  const find = {[`GET rekord /api/projects/find?id=${RK}`]: {name: 'The take', key: 'The take', untitled: false, current: false}};
  const served = world({routes: {...find, 'POST rekord /api/projects/open': {name: 'The take'}}});
  served.tab = 'studio';
  assert.deepEqual(await served.cross.openRekordProject({id: RK}), {ok: true, name: 'The take', already: false});
  assert.deepEqual(served.calls.at(-1), {server: 'rekord', method: 'POST', route: '/api/projects/open', body: {id: RK}});
  assert.equal(served.tab, 'rekord');

  const refused = world({routes: {...find, 'POST rekord /api/projects/open': httpError(409, 'The open project has unsaved changes')}});
  refused.tab = 'studio';
  assert.deepEqual(await refused.cross.openRekordProject({id: RK}), {ok: false, code: 'refused', reason: 'The open project has unsaved changes'});
  assert.equal(refused.tab, 'studio');
});

// ---------------------------------------------------------------- a new voiceover for a Studio project

const P = {path: FILE, target: 'take-one', rekordId: RK, rekordName: 'The take'};
const studio = (more = {}) => ({
  'POST studio /api/projects/take-one/revoice/check': {ok: true, id: 'take-one', name: 'Take one', draft: false, unsaved: false},
  'GET studio /api/projects/take-one/activity': {name: 'Take one', draft: false, unsaved: false, building: false, agentBusy: false},
  'POST studio /api/projects/take-one/revoice': {ok: true, id: 'take-one', job: 'rv-1'},
  ...more,
});

test('new voiceover: every field is checked before anything is sent', async () => {
  const w = world({routes: studio()});
  for (const bad of [{...P, path: 'take.wav'}, {...P, target: 'Take One'}, {...P, rekordId: 'rk_missing'}, {...P, rekordName: '  '}, {...P, target: undefined}]) await assert.rejects(w.cross.revoiceStudioProject(bad), {code: 'bad-request'});
  assert.deepEqual(w.calls, []);
});

test('new voiceover: the open project is left, the target shown, and the replacement started', async () => {
  const w = world({routes: studio(), open: 'other-project'});
  assert.deepEqual(await w.cross.revoiceStudioProject(P), {ok: true, id: 'take-one', name: 'Take one'});
  assert.deepEqual(
    w.calls.map((c) => `${c.method} ${c.route}`),
    ['POST /api/projects/take-one/revoice/check', 'GET /api/projects/take-one/activity', 'POST /api/projects/take-one/revoice'],
  );
  assert.deepEqual(w.calls[0].body, {path: FILE, rekordId: RK});
  assert.deepEqual(w.calls[2].body, {path: FILE, rekordId: RK, rekordName: 'The take'});
  assert.equal(w.left, 1, 'the other open project was settled');
  assert.deepEqual(w.shown, ['take-one']);
  assert.equal(w.tab, 'studio', 'Studio stays shown on success');
  assert.deepEqual(w.asked, [], 'nothing unsaved: the page was not asked');

  const same = world({routes: studio(), open: 'take-one'});
  assert.equal((await same.cross.revoiceStudioProject(P)).ok, true);
  assert.equal(same.left, 0, 'the target itself is not left');
});

test('new voiceover: refusals come before any question and keep the user on Rekord', async () => {
  const unavailable = world({status: {available: false, reason: 'Studio is still starting.'}});
  assert.deepEqual(await unavailable.cross.revoiceStudioProject(P), {ok: false, reason: 'Studio is still starting.'});

  const busy = world({routes: studio({'POST studio /api/projects/take-one/revoice/check': httpError(409, 'The project is building. Wait for it to finish.', 'building')}), open: 'other-project'});
  assert.deepEqual(await busy.cross.revoiceStudioProject(P), {ok: false, code: 'building', reason: 'The project is building. Wait for it to finish.'});
  assert.equal(busy.left, 0, 'nothing was asked');
  assert.equal(busy.tab, 'rekord');

  const missing = world({routes: studio({'POST studio /api/projects/take-one/revoice/check': httpError(404, 'no such project')})});
  assert.deepEqual(await missing.cross.revoiceStudioProject(P), {ok: false, code: 'not-found', reason: 'no such project'});

  const late = world({routes: studio({'POST studio /api/projects/take-one/revoice': httpError(409, 'Save or discard the changes first.', 'unsaved')})});
  assert.deepEqual(await late.cross.revoiceStudioProject(P), {ok: false, code: 'unsaved', reason: 'Save or discard the changes first.'});
  assert.equal(late.tab, 'rekord', 'back on the tab the export was sent from');

  const fault = world({routes: studio({'POST studio /api/projects/take-one/revoice': httpError(500, 'disk full')})});
  const out = await fault.cross.revoiceStudioProject(P);
  assert.deepEqual(out, {ok: false, reason: 'Studio could not take the new voiceover: disk full'});
  assert.equal(logged(fault, 'error', 'the new voiceover could not be sent to Studio; the export is kept').length, 1);
});

test('new voiceover: a cancel at either unsaved-work question changes nothing and returns to Rekord', async () => {
  const atOpen = world({routes: studio(), open: 'other-project', leave: 'cancel'});
  assert.deepEqual(await atOpen.cross.revoiceStudioProject(P), {cancelled: true});
  assert.deepEqual(atOpen.shown, []);
  assert.equal(atOpen.tab, 'rekord');
  assert.equal(atOpen.calls.some((c) => c.route.endsWith('/revoice')), false);

  const unsaved = {'GET studio /api/projects/take-one/activity': {name: 'Take one', draft: false, unsaved: true, building: false, agentBusy: false}};
  const atTarget = world({routes: studio(unsaved), pages: {'studio beforeRevoice': 'cancel'}});
  assert.deepEqual(await atTarget.cross.revoiceStudioProject(P), {cancelled: true});
  assert.deepEqual(atTarget.asked, [{server: 'studio', hook: 'beforeRevoice', args: ['take-one']}]);
  assert.equal(atTarget.tab, 'rekord');
  assert.equal(atTarget.calls.some((c) => c.route.endsWith('/revoice')), false);

  const saved = world({routes: studio(unsaved), pages: {'studio beforeRevoice': 'ok'}});
  assert.equal((await saved.cross.revoiceStudioProject(P)).ok, true);

  const slow = world({routes: studio(unsaved), pages: {'studio beforeRevoice': 'not-ready'}});
  assert.deepEqual(await slow.cross.revoiceStudioProject(P), {ok: false, code: 'not-ready', reason: 'Studio did not open “Take one” in time. Try again.'});
  assert.equal(slow.tab, 'rekord');

  // A page that cannot be asked leaves it to Studio, which refuses unsaved work itself.
  const unasked = world({routes: studio(unsaved)});
  assert.equal((await unasked.cross.revoiceStudioProject(P)).ok, true);
  assert.equal(logged(unasked, 'warn', 'the Studio page could not ask about unsaved work; Studio decides').length, 1);

  const gone = world({routes: studio(), open: 'deleted-project', leave: httpError(404, 'no such project')});
  assert.equal((await gone.cross.revoiceStudioProject(P)).ok, true, 'an open project that is gone has nothing to save');
  const stuck = world({routes: studio(), open: 'other-project', leave: httpError(500, 'save failed')});
  const out = await stuck.cross.revoiceStudioProject(P);
  assert.equal(out.ok, false);
  assert.match(out.reason, /could not be saved or discarded: save failed/);
});

test('new voiceover: the smoke test answers the target’s unsaved-work question through the routes', async () => {
  const unsaved = {'GET studio /api/projects/take-one/activity': {name: 'Take one', draft: false, unsaved: true, building: false, agentBusy: false}, 'POST studio /api/projects/take-one/save': {savedAt: 'now'}};
  const w = world({routes: studio(unsaved), test: () => 'save'});
  assert.equal((await w.cross.revoiceStudioProject(P)).ok, true);
  assert.deepEqual(w.calls.find((c) => c.route.endsWith('/save'))?.body, {name: 'Take one'});
  assert.deepEqual(w.asked, []);
  const no = world({routes: studio(unsaved), test: () => 'cancel'});
  assert.deepEqual(await no.cross.revoiceStudioProject(P), {cancelled: true});
});

// ---------------------------------------------------------------- linked projects

test('linked projects: listed by Studio for a Rekord id; none without one, before Studio is ready or when it fails', async () => {
  const targets = [{id: 'take-one', name: 'Take one', available: true, scenes: 3, duration: 7, updatedAt: '2026-01-02T00:00:00.000Z'}];
  const w = world({routes: {[`GET studio /api/revoice/targets?rekordId=${RK}`]: {targets}}});
  assert.deepEqual(await w.cross.revoiceTargets(RK), targets);
  assert.deepEqual(await w.cross.revoiceTargets(undefined), []);
  assert.deepEqual(await w.cross.revoiceTargets('rk_missing'), []);
  assert.equal(w.calls.length, 1);
  assert.deepEqual(await world({ready: {rekord: true, studio: false}}).cross.revoiceTargets(RK), []);
  const failing = world({routes: {[`GET studio /api/revoice/targets?rekordId=${RK}`]: httpError(500, 'boom')}});
  assert.deepEqual(await failing.cross.revoiceTargets(RK), []);
  assert.equal(logged(failing, 'warn', 'Studio did not list the linked projects; none offered').length, 1);
});

// ---------------------------------------------------------------- Scribe → the Channelverse

const CHARACTERS = [
  {id: 'ada', stack: 'story', description: 'A tinkerer', status: 'active', voice: {provider: 'fish', id: 'v1', title: 'Warm'}},
  {id: 'Ada', stack: 'math', description: 'The same name on another stack', status: 'active', voice: null},
];
const VOICE = {provider: 'fish', id: '802e3bc2b27e49c2995d23ef70e6ac89', title: 'Narrator'};

test('Channelverse characters: Studio’s list is passed through in its order', async () => {
  const w = world({routes: {'GET studio /api/verse/characters': {characters: CHARACTERS}}});
  assert.deepEqual(await w.cross.verseCharacters(), {available: true, characters: CHARACTERS});
  assert.deepEqual(w.calls.map((c) => `${c.method} ${c.route}`), ['GET /api/verse/characters']);
});

test('Channelverse characters: unavailable while Studio cannot be asked, or when it fails or answers oddly', async () => {
  const down = world({status: {available: false, reason: 'Studio is still starting.'}});
  assert.deepEqual(await down.cross.verseCharacters(), {available: false, reason: 'Studio is still starting.'});
  assert.equal(down.calls.length, 0);

  const failing = world({routes: {'GET studio /api/verse/characters': httpError(500, 'registry unreadable')}});
  assert.deepEqual(await failing.cross.verseCharacters(), {available: false, reason: 'Studio could not list the Channelverse characters: registry unreadable'});
  assert.equal(logged(failing, 'error', 'Studio did not list the Channelverse characters').length, 1);

  const slow = world({routes: {'GET studio /api/verse/characters': Object.assign(new Error('aborted'), {name: 'TimeoutError'})}});
  assert.deepEqual(await slow.cross.verseCharacters(), {available: false, reason: 'Studio did not answer within 10 s.'});

  const stopped = world({routes: {'GET studio /api/verse/characters': Object.assign(new Error('studio is not running'), {code: 'not-running'})}});
  assert.deepEqual(await stopped.cross.verseCharacters(), {available: false, reason: 'Studio is not running.'});

  const odd = world({routes: {'GET studio /api/verse/characters': {entries: []}}});
  assert.deepEqual(await odd.cross.verseCharacters(), {available: false, reason: 'Studio answered without a list of characters.'});
});

test('Channelverse voice: stored through Studio with only the voice’s own fields; null clears it', async () => {
  const route = 'PUT studio /api/verse/entries/ada/voice';
  const w = world({routes: {[route]: {ok: true}}});
  assert.deepEqual(await w.cross.verseSetVoice({id: 'ada', voice: {...VOICE, extra: 'dropped'}}), {ok: true});
  assert.deepEqual(await w.cross.verseSetVoice({id: 'ada', voice: null}), {ok: true});
  assert.deepEqual(w.calls.map((c) => c.body), [{voice: VOICE}, {voice: null}]);
  assert.equal(logged(w, 'info', 'voice linked on a Channelverse character').length, 1);
  assert.equal(logged(w, 'info', 'voice cleared on a Channelverse character').length, 1);
});

test('Channelverse voice: a malformed id or voice is invalid before Studio is asked', async () => {
  const w = world();
  const bad = [
    {id: '../ada', voice: VOICE},
    {id: 'a'.repeat(65), voice: VOICE},
    {id: 42, voice: VOICE},
    {id: 'ada'},
    {id: 'ada', voice: {id: 'v1', title: 'No provider'}},
    {id: 'ada', voice: {provider: 'elevenlabs', id: 'v1', title: 'Other'}},
    {id: 'ada', voice: {provider: 'fish', id: 'has space', title: 'x'}},
    {id: 'ada', voice: {provider: 'fish', id: 'v1', title: 'x'.repeat(121)}},
    {id: 'ada', voice: {provider: 'fish', id: 'v1'}},
    {id: 'ada', voice: 'v1'},
  ];
  for (const p of bad) {
    const r = await w.cross.verseSetVoice(p);
    assert.equal(r.ok, false, JSON.stringify(p));
    assert.equal(/** @type {any} */ (r).code, 'invalid', JSON.stringify(p));
  }
  assert.equal(w.calls.length, 0);
  assert.equal(logged(w, 'warn', 'voice link refused before it reached Studio').length, bad.length);
});

test('Channelverse voice: Studio’s answers map to gone, busy, invalid and unavailable', async () => {
  const route = 'PUT studio /api/verse/entries/ada/voice';
  const cases = [
    [httpError(404, 'no such entry'), 'gone', 'The Channelverse has no character “ada”.'],
    [httpError(409, 'busy', 'busy'), 'busy', 'The Channelverse is being changed by another job. Try again when it is done.'],
    [httpError(400, 'title too long'), 'invalid', 'Studio refused the voice: title too long'],
    [httpError(500, 'disk full'), 'unavailable', 'Studio could not store the voice: disk full'],
    [Object.assign(new Error('aborted'), {name: 'TimeoutError'}), 'unavailable', 'Studio did not answer within 10 s.'],
  ];
  for (const [error, code, reason] of cases) {
    const w = world({routes: {[route]: error}});
    assert.deepEqual(await w.cross.verseSetVoice({id: 'ada', voice: VOICE}), {ok: false, code, reason});
    assert.equal(logged(w, code === 'unavailable' ? 'error' : 'warn', 'Studio did not store the voice link').length, 1);
  }
  const down = world({status: {available: false, reason: 'Studio is not running. Open the Studio tab to see why.'}});
  assert.deepEqual(await down.cross.verseSetVoice({id: 'ada', voice: VOICE}), {ok: false, code: 'unavailable', reason: 'Studio is not running. Open the Studio tab to see why.'});
  assert.equal(down.calls.length, 0);
});

// ---------------------------------------------------------------- Settings for a program

test('open Settings: Home shows Settings at Voices unless another section is named; an unknown one is refused', () => {
  const w = world();
  assert.deepEqual(w.cross.openSettings({section: 'voices'}), {ok: true});
  assert.deepEqual(w.cross.openSettings({}), {ok: true});
  assert.deepEqual(w.cross.openSettings(undefined), {ok: true});
  assert.deepEqual(w.cross.openSettings({section: 'folders'}), {ok: true});
  assert.deepEqual(w.home, [
    ['settings', 'settings-voices'],
    ['settings', 'settings-voices'],
    ['settings', 'settings-voices'],
    ['settings', 'settings-folders'],
  ]);
  for (const section of ['style', '__proto__', 'toString', 7]) assert.throws(() => w.cross.openSettings({section}), {code: 'bad-request'});
  assert.equal(w.home.length, 4);
  assert.equal(w.tab, 'home');
});

// ---------------------------------------------------------------- Rekord → Studio with a stage play

const SCRIPT = '# The Lamp\n\nCAST\n@Ada — a tinkerer.\n\nSCENE 1\n@Ada{It works.}[She steps back.]\n';
const PLAY = {format: 'ensemble-stageplay', version: 1, title: 'The Lamp', cast: [{name: 'Ada', key: 'ada', description: 'A tinkerer', lines: 2}], acts: [], scenes: [{id: 's1', events: []}], duration: 12, voices: {ada: VOICE}};

test('new project with a stage play: the play goes with the export; refused by Studio, the audio goes alone', async () => {
  const body = {path: FILE, name: 'Lamp', rekordId: RK};
  const ok = world({routes: {'POST studio /api/projects/from-export': {id: 'lamp'}}});
  assert.deepEqual(await ok.cross.createFromExport(body, PLAY), {id: 'lamp', stageplay: true, script: false});
  assert.deepEqual(ok.calls.map((c) => c.body), [{...body, stageplay: PLAY}]);

  const plain = world({routes: {'POST studio /api/projects/from-export': {id: 'lamp'}}});
  assert.deepEqual(await plain.cross.createFromExport(body, null), {id: 'lamp', stageplay: false, script: false});
  assert.deepEqual(plain.calls.map((c) => c.body), [body]);
  // A script never goes without its play.
  const alone = world({routes: {'POST studio /api/projects/from-export': {id: 'lamp'}}});
  assert.deepEqual(await alone.cross.createFromExport(body, null, SCRIPT), {id: 'lamp', stageplay: false, script: false});
  assert.deepEqual(alone.calls.map((c) => c.body), [body]);

  const refusing = world({routes: {'POST studio /api/projects/from-export': (init) => (JSON.parse(String(init.body)).stageplay ? httpError(400, 'stageplay is not valid', 'bad-stageplay') : {id: 'lamp'})}});
  assert.deepEqual(await refusing.cross.createFromExport(body, PLAY), {id: 'lamp', stageplay: false, script: false});
  assert.deepEqual(refusing.calls.map((c) => 'stageplay' in c.body), [true, false]);
  assert.equal(logged(refusing, 'warn', 'Studio refused the project with its stage play; making it from the audio alone').length, 1);

  // Any other failure is Studio's answer to the hand-off itself, and nothing is tried again.
  const failing = world({routes: {'POST studio /api/projects/from-export': httpError(500, 'disk full')}});
  await assert.rejects(failing.cross.createFromExport(body, PLAY), {status: 500});
  assert.equal(failing.calls.length, 1);
  // A refusal that is not about the play is about the audio itself; resending would fail the same way.
  const gone = world({routes: {'POST studio /api/projects/from-export': httpError(400, 'the file is gone')}});
  await assert.rejects(gone.cross.createFromExport(body, PLAY), {status: 400});
  assert.equal(gone.calls.length, 1);
});

test('new project with a stage play and its script: the script goes with the play; refused, the play goes without it', async () => {
  const body = {path: FILE, name: 'Lamp', rekordId: RK};
  const route = 'POST studio /api/projects/from-export';
  const ok = world({routes: {[route]: {id: 'lamp'}}});
  assert.deepEqual(await ok.cross.createFromExport(body, PLAY, SCRIPT), {id: 'lamp', stageplay: true, script: true});
  assert.deepEqual(ok.calls.map((c) => c.body), [{...body, stageplay: PLAY, stageplayText: SCRIPT}]);

  // Studio refuses the script by its own name: the play still arrives.
  const noScript = world({routes: {[route]: (init) => ('stageplayText' in JSON.parse(String(init.body)) ? httpError(400, 'the script is too large', 'bad-stageplay-text') : {id: 'lamp'})}});
  assert.deepEqual(await noScript.cross.createFromExport(body, PLAY, SCRIPT), {id: 'lamp', stageplay: true, script: false});
  assert.deepEqual(noScript.calls.map((c) => [c.body.stageplay !== undefined, c.body.stageplayText !== undefined]), [[true, true], [true, false]]);
  assert.equal(logged(noScript, 'warn', 'Studio refused the script of the stage play; making the project with the play and without its script').length, 1);

  // Studio refuses the play: neither goes, and the audio still arrives.
  const noPlay = world({routes: {[route]: (init) => (JSON.parse(String(init.body)).stageplay ? httpError(400, 'stageplay is not valid', 'bad-stageplay') : {id: 'lamp'})}});
  assert.deepEqual(await noPlay.cross.createFromExport(body, PLAY, SCRIPT), {id: 'lamp', stageplay: false, script: false});
  assert.deepEqual(noPlay.calls.map((c) => [c.body.stageplay !== undefined, c.body.stageplayText !== undefined]), [[true, true], [false, false]]);

  // Refused for the script, then for the play: three tries, the last with the audio alone.
  const neither = world({routes: {[route]: (init) => {
    const b = JSON.parse(String(init.body));
    return 'stageplayText' in b ? httpError(400, 'not text', 'bad-stageplay-text') : b.stageplay ? httpError(400, 'not a play', 'bad-stageplay') : {id: 'lamp'};
  }}});
  assert.deepEqual(await neither.cross.createFromExport(body, PLAY, SCRIPT), {id: 'lamp', stageplay: false, script: false});
  assert.equal(neither.calls.length, 3);

  // Anything else is Studio's answer to the hand-off itself, and nothing is tried again.
  const failing = world({routes: {[route]: httpError(500, 'disk full')}});
  await assert.rejects(failing.cross.createFromExport(body, PLAY, SCRIPT), {status: 500});
  assert.equal(failing.calls.length, 1);
});

/** A Rekord projects folder with one project, `name`, of id `id`, carrying `stage` as its stage play (null: none) and `script` as the play's text (null: none). */
const rekordFolder = ({name = 'The Lamp', stage = /** @type {unknown} */ (PLAY), id = RK, script = /** @type {string | Buffer | null} */ (null)} = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-stageplay-'));
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'stageplay'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'links.json'), JSON.stringify({version: 1, id, studio: []}));
  if (stage !== null) fs.writeFileSync(path.join(dir, 'stageplay', 'stage.json'), typeof stage === 'string' ? stage : JSON.stringify(stage, null, 1));
  if (script !== null) fs.writeFileSync(path.join(dir, 'stageplay', 'play.md'), script);
  return {root, dir, file: path.join(dir, 'stageplay', 'stage.json'), scriptFile: path.join(dir, 'stageplay', 'play.md')};
};
const reader = () => {
  const logs = /** @type {{level: string, message: string, extra: any}[]} */ ([]);
  return {logs, log: /** @type {any} */ ((level, _c, message, extra) => void logs.push({level, message, extra}))};
};

test('stage play: read from the Rekord project that sent the export', () => {
  const {root} = rekordFolder();
  const r = reader();
  assert.deepEqual(readStageplay({rekordProjects: root, rekordName: 'The Lamp', rekordId: RK, log: r.log}), PLAY);
  assert.equal(r.logs.at(-1).level, 'info');
});

test('stage play: none in the project is nothing added, and nothing to warn about', () => {
  const {root} = rekordFolder({stage: null});
  const r = reader();
  assert.equal(readStageplay({rekordProjects: root, rekordName: 'The Lamp', rekordId: RK, log: r.log}), null);
  assert.equal(readStageplay({rekordProjects: root, rekordName: 'Never made', rekordId: RK, log: r.log}), null);
  assert.ok(r.logs.every((l) => l.level === 'debug'));
});

test('stage play: a play that cannot be used is left out with a warning', () => {
  const big = rekordFolder();
  fs.truncateSync(big.file, STAGEPLAY_MAX_BYTES + 1);
  const dirInstead = rekordFolder({stage: null});
  fs.mkdirSync(dirInstead.file);
  const cases = {
    'not JSON': [rekordFolder({stage: '{"format": "ensemble-stageplay",'}), /not valid JSON/],
    'an array': [rekordFolder({stage: [PLAY]}), /not an object/],
    'another format': [rekordFolder({stage: {...PLAY, format: 'fountain'}}), /not an Ensemble stage play/],
    'another version': [rekordFolder({stage: {...PLAY, version: 2}}), /another format version/],
    'no scenes': [rekordFolder({stage: {...PLAY, scenes: undefined}}), /no scenes or no cast/],
    'no cast': [rekordFolder({stage: {...PLAY, cast: {}}}), /no scenes or no cast/],
    'larger than 4 MB': [big, /larger than 4 MB/],
    'a folder': [dirInstead, /not a file/],
  };
  for (const [what, [{root}, pattern]] of Object.entries(cases)) {
    const r = reader();
    assert.equal(readStageplay({rekordProjects: root, rekordName: 'The Lamp', rekordId: RK, log: r.log}), null, what);
    assert.equal(r.logs.length, 1, what);
    assert.equal(r.logs[0].level, 'warn', what);
    assert.match(r.logs[0].message, pattern, what);
    assert.match(r.logs[0].message, /handed off without it/, what);
  }
});

test('stage play: only from the project that sent the export, by a name Rekord allows', () => {
  // The untitled project is called "Untitled"; a saved project of that name is another project.
  const other = rekordFolder({name: 'Untitled', id: 'rk-fedcba9876543210'});
  const r = reader();
  assert.equal(readStageplay({rekordProjects: other.root, rekordName: 'Untitled', rekordId: RK, log: r.log}), null);
  assert.match(r.logs.at(-1).message, /another Rekord project/);
  const {root} = rekordFolder();
  for (const rekordId of [undefined, 'rk_bad']) {
    assert.equal(readStageplay({rekordProjects: root, rekordName: 'The Lamp', rekordId, log: r.log}), null);
    assert.match(r.logs.at(-1).message, /did not say which Rekord project/);
  }
  fs.rmSync(path.join(root, 'The Lamp', 'links.json'));
  assert.equal(readStageplay({rekordProjects: root, rekordName: 'The Lamp', rekordId: RK, log: r.log}), null);
  assert.match(r.logs.at(-1).message, /links\.json cannot be read/);
  for (const rekordName of ['../The Lamp', '.hidden', 'ends with.', '', 42, 'a/b']) {
    const before = r.logs.length;
    assert.equal(readStageplay({rekordProjects: root, rekordName, rekordId: RK, log: r.log}), null, String(rekordName));
    assert.match(r.logs[before].message, /name rule/, String(rekordName));
  }
  assert.equal(readStageplay({rekordProjects: null, rekordName: 'The Lamp', rekordId: RK, log: r.log}), null);
  assert.match(r.logs.at(-1).message, /folder is not known/);
});

test('stage play script: read beside the play, from the Rekord project that sent the export', () => {
  const {root} = rekordFolder({script: SCRIPT});
  const r = reader();
  assert.equal(readStageplayText({rekordProjects: root, rekordName: 'The Lamp', rekordId: RK, log: r.log}), SCRIPT);
  assert.equal(r.logs.at(-1).level, 'info');
  assert.equal(r.logs.at(-1).extra.bytes, Buffer.byteLength(SCRIPT));
  // The log says how large it is, never what it says.
  assert.ok(!JSON.stringify(r.logs).includes('It works'));
});

test('stage play script: none beside the play is nothing added, and nothing to warn about', () => {
  const {root} = rekordFolder();
  const r = reader();
  assert.equal(readStageplayText({rekordProjects: root, rekordName: 'The Lamp', rekordId: RK, log: r.log}), null);
  assert.equal(readStageplayText({rekordProjects: root, rekordName: 'Never made', rekordId: RK, log: r.log}), null);
  assert.ok(r.logs.every((l) => l.level === 'debug'));
});

test('stage play script: one that cannot be used is left out with a warning, and the play still goes', () => {
  const big = rekordFolder({script: 'x'});
  fs.truncateSync(big.scriptFile, STAGEPLAY_TEXT_MAX_BYTES + 1);
  const dirInstead = rekordFolder();
  fs.mkdirSync(dirInstead.scriptFile);
  const cases = {
    'larger than 1 MB': [big, /larger than 1 MB/],
    'a folder': [dirInstead, /not a file/],
    'not text': [rekordFolder({script: Buffer.from([0x23, 0x20, 0x00, 0x41])}), /not text/],
    empty: [rekordFolder({script: ' \n\n'}), /is empty/],
  };
  for (const [what, [{root}, pattern]] of Object.entries(cases)) {
    const r = reader();
    assert.equal(readStageplayText({rekordProjects: root, rekordName: 'The Lamp', rekordId: RK, log: r.log}), null, what);
    assert.equal(r.logs.length, 1, what);
    assert.equal(r.logs[0].level, 'warn', what);
    assert.match(r.logs[0].message, pattern, what);
    assert.match(r.logs[0].message, /the play is handed off without it/, what);
    // The play beside it is read as before.
    assert.deepEqual(readStageplay({rekordProjects: root, rekordName: 'The Lamp', rekordId: RK, log: reader().log}), PLAY, what);
  }
});

test('stage play script: only from the project that sent the export, by a name Rekord allows', () => {
  // The same rule as the play's: a folder of that name with another id is another project.
  const other = rekordFolder({name: 'Untitled', id: 'rk-fedcba9876543210', script: SCRIPT});
  const r = reader();
  assert.equal(readStageplayText({rekordProjects: other.root, rekordName: 'Untitled', rekordId: RK, log: r.log}), null);
  assert.match(r.logs.at(-1).message, /another Rekord project/);
  const {root} = rekordFolder({script: SCRIPT});
  for (const rekordId of [undefined, 'rk_bad']) {
    assert.equal(readStageplayText({rekordProjects: root, rekordName: 'The Lamp', rekordId, log: r.log}), null);
    assert.match(r.logs.at(-1).message, /did not say which Rekord project/);
  }
  for (const rekordName of ['../The Lamp', '.hidden', 'ends with.', '', 42, 'a/b']) {
    const before = r.logs.length;
    assert.equal(readStageplayText({rekordProjects: root, rekordName, rekordId: RK, log: r.log}), null, String(rekordName));
    assert.match(r.logs[before].message, /name rule/, String(rekordName));
  }
  assert.equal(readStageplayText({rekordProjects: null, rekordName: 'The Lamp', rekordId: RK, log: r.log}), null);
  assert.match(r.logs.at(-1).message, /folder is not known/);
  fs.rmSync(path.join(root, 'The Lamp', 'links.json'));
  assert.equal(readStageplayText({rekordProjects: root, rekordName: 'The Lamp', rekordId: RK, log: r.log}), null);
  assert.match(r.logs.at(-1).message, /links\.json cannot be read/);
});
