// The application's side of the Channelverse build, against a Studio stand-in: starting once
// Studio is ready, the agent signed out, following the job until it ends, a failed poll, carrying
// a job over a restart of Studio only when this session wanted it, a re-adoption replacing the job
// it interrupts, per-profile state, and what the Style page says about it. Also the adoption hook
// in the style flow and the sheet it sends.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, afterEach, beforeEach, test} from 'node:test';
import {createKernelFlow, jobActive} from '../src/kernelFlow.js';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
let clock = 0;
/** A moment after the flow was created, later at every call. */
const at = () => new Date(T0 + ++clock * 1000).toISOString();

const SHEET = {sheet: [{title: 'Channel', items: [{id: 'channel_type', label: 'Kind of channel', answer: 'storytelling'}]}], comments: 'the current answers'};
const conflict = (error) => Object.assign(new Error(error), {status: 409, detail: {error}});

/** Studio with its kernel-build routes, which can be stopped and started again. */
const fakeStudio = () => {
  const s = {
    /** @type {any} */ job: null,
    /** @type {{method: string, route: string, body: any}[]} */ calls: [],
    ready: true,
    failGets: 0,
    /** @type {((ok: boolean) => void)[]} */ waiters: [],
  };
  let n = 0;
  const copy = () => (s.job ? structuredClone(s.job) : null);
  s.studio = async (route, init = {}) => {
    const method = init.method ?? 'GET';
    s.calls.push({method, route, body: init.body ? JSON.parse(init.body) : null});
    if (!s.ready) throw Object.assign(new Error('studio is not running'), {code: 'not-running'});
    if (method === 'GET' && route === '/api/verse/kernel-build') {
      if (s.failGets > 0) {
        s.failGets--;
        throw new Error('socket hang up');
      }
      return {job: copy()};
    }
    if (method === 'POST' && route === '/api/verse/kernel-build') {
      if (jobActive(s.job)) throw conflict('a Channelverse build is already running');
      const now = at();
      s.job = {id: `kb-${++n}`, state: 'planning', reason: s.calls.at(-1).body.reason, startedAt: now, updatedAt: now, entries: [], total: 0, done: 0, failed: 0, current: null, activity: null, error: null};
      return {job: copy()};
    }
    if (method === 'POST' && route === '/api/verse/kernel-build/stop') {
      const stopped = jobActive(s.job);
      if (stopped) s.advance({state: 'cancelled', current: null});
      return {stopped};
    }
    if (method === 'POST' && route === '/api/verse/kernel-build/resume') {
      if (!s.job || jobActive(s.job) || (s.job.state === 'done' && s.job.failed === 0)) throw conflict('there is no Channelverse build to resume');
      s.advance({state: 'running'});
      return {job: copy()};
    }
    throw new Error(`no fake for ${method} ${route}`);
  };
  s.whenStudioReady = () => new Promise((resolve) => (s.ready ? resolve(true) : s.waiters.push(resolve)));
  s.advance = (patch) => {
    s.job = {...s.job, ...patch, updatedAt: at()};
  };
  /** Studio goes down: a job that was working is found interrupted by the next process. */
  s.down = () => {
    s.ready = false;
    if (jobActive(s.job)) s.job = {...s.job, state: 'interrupted', current: null, updatedAt: at()};
  };
  s.up = () => {
    s.ready = true;
    for (const w of s.waiters.splice(0)) w(true);
  };
  s.posts = () => s.calls.filter((c) => c.method === 'POST').map((c) => c.route.replace('/api/verse/kernel-build', '') || 'start');
  return s;
};

/** @type {ReturnType<typeof createKernelFlow>[]} */
const flows = [];
const flowWith = (studio, overrides = {}) => {
  const logs = [];
  const state = {profile: 'default', agent: true, changes: 0};
  const flow = createKernelFlow({
    log: (level, context, message, extra = {}) => logs.push({level, context, message, ...extra}),
    studio: studio.studio,
    whenStudioReady: studio.whenStudioReady,
    sheet: () => SHEET,
    agentAvailable: async () => state.agent,
    profileId: () => state.profile,
    changed: () => state.changes++,
    pollMs: 5,
    now: () => T0,
    ...overrides,
  });
  flows.push(flow);
  return {flow, logs, state, logged: (message) => logs.filter((l) => l.message === message)};
};
afterEach(() => {
  for (const f of flows.splice(0)) f.dispose();
});

const waitFor = async (cond, what, ms = 2000) => {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 2));
  }
};
const settle = () => new Promise((r) => setTimeout(r, 30));

test('a start waits for Studio to be ready, then sends the sheet and follows the job until it ends', async () => {
  const studio = fakeStudio();
  studio.ready = false;
  const {flow, logged, state} = flowWith(studio);
  const started = flow.start('manual');
  await settle();
  assert.deepEqual(studio.calls, [], 'nothing is asked of a Studio that is not ready');
  assert.deepEqual(flow.view(), {state: 'waiting'});

  studio.up();
  assert.deepEqual(await started, {ok: true});
  assert.deepEqual(studio.calls[0], {method: 'POST', route: '/api/verse/kernel-build', body: {sheet: SHEET.sheet, comments: SHEET.comments, reason: 'manual'}});
  assert.equal(flow.view().state, 'planning');
  assert.deepEqual(logged('start requested').map((l) => [l.reason, l.sections]), [['manual', 1]], 'the sheet is logged by size only');

  const changes = state.changes;
  studio.advance({state: 'running', total: 2, entries: [{id: 'lamp', state: 'writing'}, {id: 'desk', state: 'pending'}], current: 'lamp'});
  await waitFor(() => flow.view().state === 'running', 'the running job');
  assert.ok(state.changes > changes, 'the page is told');
  studio.advance({state: 'done', done: 2, current: null, entries: [{id: 'lamp', state: 'done'}, {id: 'desk', state: 'done'}]});
  await waitFor(() => flow.view().state === 'done', 'the finished job');
  assert.deepEqual(logged('job reached a final state').map((l) => [l.state, l.done, l.failed]), [['done', 2, 0]]);

  // Nothing is polled once the job has ended.
  const gets = studio.calls.length;
  await settle();
  assert.equal(studio.calls.length, gets);
});

test('with the agent signed out nothing is asked of Studio, and the page says why', async () => {
  const studio = fakeStudio();
  const {flow, state, logged} = flowWith(studio);
  state.agent = false;
  assert.deepEqual(await flow.start('manual'), {ok: false, error: 'The agent is not signed in.'});
  assert.deepEqual(studio.calls, []);
  assert.deepEqual(flow.view(), {state: 'unavailable'});
  assert.equal(logged('agent not signed in; the Channelverse is not built').length, 1);
  await flow.studioReady();
  assert.deepEqual(flow.view(), {state: 'unavailable'}, 'a Studio without a job does not hide the note');
});

test('a failed poll is logged and tried again', async () => {
  const studio = fakeStudio();
  const {flow, logged} = flowWith(studio);
  await flow.start('manual');
  studio.failGets = 2;
  studio.advance({state: 'running', total: 1, current: 'lamp', entries: [{id: 'lamp', state: 'writing'}]});
  await waitFor(() => flow.view().state === 'running', 'the poll after two failures');
  assert.deepEqual(logged('poll failed, retrying').map((l) => [l.level, l.attempt]), [['warn', 1], ['warn', 2]]);
});

test('a job this session started and a restart interrupted resumes when Studio is ready again', async () => {
  const studio = fakeStudio();
  const {flow, logged} = flowWith(studio);
  await flow.start('manual');
  studio.down();
  studio.up();
  await flow.studioReady();
  assert.deepEqual(studio.posts(), ['start', '/resume']);
  assert.equal(flow.view().state, 'running');
  assert.equal(logged('resumed after a Studio restart').length, 1);
});

test('an interrupted job is not resumed unasked: not in a new session, not after a stop, not for another profile', async () => {
  // A new session of the application finds the job of the one before interrupted.
  const studio = fakeStudio();
  const first = flowWith(studio);
  await first.flow.start('manual');
  studio.down();
  studio.up();
  const next = flowWith(studio);
  await next.flow.studioReady();
  assert.deepEqual(studio.posts(), ['start'], 'no agent starts by itself when the application starts');
  assert.equal(next.flow.view().state, 'interrupted', 'the page offers Resume');

  // Stopped, and found interrupted anyway (the stop arrived as Studio went down).
  const other = fakeStudio();
  const stopped = flowWith(other);
  await stopped.flow.start('manual');
  assert.deepEqual(await stopped.flow.stop(), {ok: true, stopped: true});
  other.job = {...other.job, state: 'interrupted', updatedAt: at()};
  other.down();
  other.up();
  await stopped.flow.studioReady();
  assert.equal(other.posts().includes('/resume'), false, 'a stop clears what was wanted');
  assert.equal(stopped.flow.view().state, 'interrupted');

  // Wanted for one profile; Studio comes back on another.
  const third = fakeStudio();
  const profiles = flowWith(third);
  await profiles.flow.start('manual');
  third.down();
  profiles.state.profile = 'other';
  assert.equal(profiles.flow.view(), null, 'the job of the profile left is not shown for this one');
  third.up();
  await profiles.flow.studioReady();
  assert.deepEqual(third.posts(), ['start']);
});

test('a re-adoption builds the new sheet once Studio restarts, and does not resume the job it interrupted', async () => {
  const studio = fakeStudio();
  const {flow, logged} = flowWith(studio);
  await flow.start('manual');
  studio.advance({state: 'running', total: 3, current: 'lamp', entries: [{id: 'lamp', state: 'writing'}]});
  await waitFor(() => flow.view().state === 'running', 'the first job running');

  const compiled = {sheet: [{title: 'Channel', items: [{id: 'channel_type', label: 'Kind of channel', answer: 'hybrid'}]}], comments: 'the compiled answers'};
  assert.deepEqual(await flow.start('adopted', {afterRestart: true, sheet: compiled}), {ok: true, waiting: true});
  assert.deepEqual(studio.posts(), ['start'], 'nothing is sent to the Studio that is about to go');
  assert.deepEqual(flow.view(), {state: 'waiting'});

  studio.down();
  await settle();
  studio.up();
  await flow.studioReady();
  assert.deepEqual(studio.posts(), ['start', 'start'], 'the new sheet is built; the interrupted job is not resumed');
  assert.deepEqual(studio.calls.filter((c) => c.method === 'POST').at(-1).body, {sheet: compiled.sheet, comments: 'the compiled answers', reason: 'adopted'});
  assert.equal(flow.view().state, 'planning');
  assert.equal(logged('resumed after a Studio restart').length, 0);
});

test('a start Studio was not ready for in time is sent when it is', async () => {
  const studio = fakeStudio();
  studio.ready = false;
  const {flow, logged} = flowWith(studio, {whenStudioReady: async () => false});
  assert.deepEqual(await flow.start('manual'), {ok: true, waiting: true});
  assert.equal(logged('Studio not ready in time; the build starts when it is').length, 1);
  studio.up();
  await Promise.all([flow.studioReady(), flow.studioReady()]);
  assert.deepEqual(studio.posts(), ['start'], 'sent once, whoever asks');
});

test('stop, resume and a refused start report back; a start not sent yet can be dropped', async () => {
  const studio = fakeStudio();
  const {flow, logged} = flowWith(studio);
  await flow.start('manual');
  assert.deepEqual(await flow.start('manual'), {ok: false, error: 'a Channelverse build is already running'});
  assert.deepEqual(logged('start request failed').map((l) => [l.status, l.body]), [[409, {error: 'a Channelverse build is already running'}]]);
  assert.equal(flow.view().state, 'planning', 'the job that runs is still shown');

  assert.deepEqual(await flow.stop(), {ok: true, stopped: true});
  assert.equal(flow.view().state, 'cancelled');
  assert.deepEqual(await flow.resume(), {ok: true});
  assert.equal(flow.view().state, 'running');
  studio.advance({state: 'done', total: 1, done: 1});
  await waitFor(() => flow.view().state === 'done', 'the end');
  assert.deepEqual(await flow.resume(), {ok: false, error: 'there is no Channelverse build to resume'});

  await flow.start('adopted', {afterRestart: true});
  assert.deepEqual(flow.view(), {state: 'waiting'});
  await flow.stop();
  studio.down();
  studio.up();
  await flow.studioReady();
  assert.deepEqual(studio.posts().filter((p) => p === 'start').length, 2, 'the dropped start is not sent');
  assert.equal(logged('a start that was not sent yet was dropped').length, 1);
});

test('the page is not told about a job that ended well before this session', async () => {
  const studio = fakeStudio();
  studio.job = {id: 'kb-old', state: 'done', reason: 'adopted', startedAt: '2025-12-31T00:00:00.000Z', updatedAt: '2025-12-31T00:10:00.000Z', entries: [], total: 4, done: 4, failed: 0, current: null, activity: null, error: null};
  const {flow} = flowWith(studio);
  await flow.studioReady();
  assert.equal(flow.view(), null);
  studio.job = {...studio.job, failed: 1, done: 3, updatedAt: '2025-12-31T00:05:00.000Z'};
  await flow.studioReady();
  assert.equal(flow.view(), null, 'a report older than the one shown is dropped');
  studio.job = {...studio.job, updatedAt: '2025-12-31T00:20:00.000Z'};
  await flow.studioReady();
  assert.equal(flow.view().failed, 1, 'failed entries stay on the page, with Retry');
});

// ---------------------------------------------------------------- the style flow's adoption hook

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-kernel-test-'));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));
process.env.ENSEMBLE_APP_DATA = path.join(tmp, 'data');
const {profilesDir} = await import('@ensemble/settings');
const {ensureProfile, profilePaths} = await import('../src/profiles.js');
const {createStyleFlow} = await import('../src/styleFlow.js');
const seed = path.join(tmp, 'seed-keywords');
fs.mkdirSync(seed, {recursive: true});
const neutral = JSON.parse(fs.readFileSync(new URL('../../stack/style/neutral.style.json', import.meta.url), 'utf8'));
const styleWith = (channel) => `${JSON.stringify({...neutral, channel: {...neutral.channel, ...channel}}, null, 2)}\n`;

const styleFlowWith = (kernel) => {
  const state = {restarts: [], logs: []};
  const flow = createStyleFlow({
    log: (level, context, message, extra) => state.logs.push({level, context, message, ...extra}),
    activeProfile: () => 'default',
    setActiveProfile: () => {},
    ensureProfile: (id) => ensureProfile(id, {seedKeywordsFrom: seed, log: () => {}}),
    studio: async (route) => {
      throw new Error(`no fake for ${route}`);
    },
    studioReady: () => true,
    restartStudio: async (reason) => state.restarts.push(reason),
    studioProjectsDir: () => null,
    changed: () => {},
    kernel,
  });
  return {flow, state};
};
const fakeKernel = (result = Promise.resolve({ok: true})) => {
  const k = {starts: [], view: () => ({state: 'waiting'}), start: (reason, opts) => (k.starts.push({reason, opts}), result)};
  return k;
};

beforeEach(() => {
  fs.rmSync(profilesDir(), {recursive: true, force: true});
  ensureProfile('default', {seedKeywordsFrom: seed, log: () => {}});
});

test('adopting the candidate builds the Channelverse from the sheet it was compiled from, on the restarted Studio', async () => {
  const kernel = fakeKernel();
  const {flow, state} = styleFlowWith(kernel);
  const p = profilePaths('default');
  fs.mkdirSync(path.join(p.dir, 'draft'), {recursive: true});
  fs.writeFileSync(path.join(p.dir, 'draft', 'style.json'), styleWith({type: 'hybrid'}));
  fs.writeFileSync(path.join(p.dir, 'draft', 'compile.json'), JSON.stringify({ok: true, answersHash: 'x', attempts: 1, changed: 0, fromSheet: 0, problems: []}));
  const compiled = {sheet: [{title: 'Channel', items: [{id: 'channel_type', label: 'Kind of channel', answer: 'hybrid'}]}], comments: 'as compiled'};
  fs.writeFileSync(path.join(p.dir, 'draft', 'sheet.json'), JSON.stringify(compiled));

  assert.deepEqual(await flow.confirm(), {ok: true});
  assert.deepEqual(kernel.starts, [{reason: 'adopted', opts: {afterRestart: true, sheet: compiled}}]);
  assert.equal(state.restarts.length, 1, 'Studio is restarted after the start was asked for');
  assert.deepEqual(flow.status().kernel, {state: 'waiting'});
});

test('a channel changed by hand also fills the Channelverse; a failed request never fails the save', async () => {
  const kernel = fakeKernel(Promise.reject(new Error('flow broke')));
  const {flow, state} = styleFlowWith(kernel);
  const file = flow.readFile('style');
  assert.deepEqual(await flow.saveFile('style', styleWith({type: 'storytelling'}), {profile: file.profile, hash: file.hash}), {ok: true});
  await settle();
  assert.deepEqual(kernel.starts, [{reason: 'adopted', opts: {afterRestart: true}}], 'the current answers are used: there is no compiled sheet');
  assert.equal(state.logs.filter((l) => l.message === 'the Channelverse build could not be asked for').length, 1);

  // The same channel again adopts nothing, so nothing is built.
  const again = flow.readFile('style');
  await flow.saveFile('style', styleWith({type: 'storytelling', guidance: 'Another'}), {profile: again.profile, hash: again.hash});
  assert.equal(kernel.starts.length, 1);
});

// ---------------------------------------------------------------- what the Style page says

globalThis.window = {ensemble: {}};
const {kernelStrip, kernelButton} = await import('../ui/style.js');

test('the Style page line for each state of the build, with its one action', () => {
  const job = (patch) => ({state: 'running', total: 3, done: 1, failed: 0, current: 'lamp', entries: [{id: 'narrator', state: 'done'}, {id: 'lamp', state: 'writing'}, {id: 'desk', state: 'pending'}], error: null, ...patch});
  assert.equal(kernelStrip(null), null);
  assert.deepEqual(kernelStrip({state: 'waiting'}), {text: 'Channelverse: waiting for Studio to start…', action: 'stop', level: 'info'});
  assert.deepEqual(kernelStrip({state: 'unavailable'}), {text: 'Channelverse not built: the agent is not signed in.', action: null, level: 'warn'});
  assert.deepEqual(kernelStrip(job({state: 'planning', current: null})).text, 'Channelverse: reading the sheet…');
  assert.deepEqual(kernelStrip(job()), {text: 'Channelverse: building lamp (2 of 3)…', action: 'stop', level: 'info'});
  assert.match(kernelStrip(job({state: 'done', total: 0, done: 0, entries: []})).text, /^Channelverse: the sheet names nothing to build\./);
  assert.deepEqual(kernelStrip(job({state: 'done', done: 3})), {text: "Channelverse: 3 built. Review them in Studio's Channelverse tab.", action: null, level: 'info'});
  assert.deepEqual(kernelStrip(job({state: 'done', done: 2, failed: 1, entries: [{id: 'narrator', state: 'done'}, {id: 'lamp', state: 'failed'}, {id: 'desk', state: 'done'}]})), {text: 'Channelverse: 2 of 3 built; 1 failed (lamp).', action: 'retry', level: 'warn'});
  assert.deepEqual(kernelStrip(job({state: 'cancelled'})).text, 'Channelverse build stopped: 1 of 3 built.');
  assert.deepEqual(kernelStrip(job({state: 'interrupted'})).action, 'resume');
  assert.deepEqual(kernelStrip(job({state: 'failed', error: 'the agent program is not available'})), {text: 'Channelverse build failed: the agent program is not available', action: 'again', level: 'warn'});
});

test('the build button says why it cannot be pressed', () => {
  const ready = {kernel: null, busy: null, studioReady: true};
  assert.equal(kernelButton(ready, false).disabled, false);
  assert.deepEqual(kernelButton({...ready, kernel: {state: 'running'}}, false), {disabled: true, title: 'Already building'});
  assert.deepEqual(kernelButton({...ready, kernel: {state: 'waiting'}}, false).title, 'Already building');
  assert.deepEqual(kernelButton({...ready, busy: {what: 'compile'}}, false).title, 'Wait for the style to finish');
  assert.deepEqual(kernelButton(ready, true).title, 'Sign in to the agent first');
  assert.deepEqual(kernelButton({...ready, studioReady: false}, false).title, 'Studio is starting');
  assert.equal(kernelButton({...ready, kernel: {state: 'failed'}}, false).disabled, false, 'a failed build can be started again');
});
