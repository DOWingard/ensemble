// The page's audio state without a page: how mix changes queue up, coalesce and reach the server
// one request at a time, what the page shows while they are on their way (and after an answer
// that a late project broadcast would contradict), and how the project's folders feed the tree.
// The browser is replaced by the stand-ins of clientEnv (no network, nothing drawn).
import assert from 'node:assert/strict';
import {after, beforeEach, test} from 'node:test';
import type {AudioMix} from '../shared/audioMix';
import type {MixOp} from '../shared/mixOps';
import type {ProjectAudioView, SampleView} from '../shared/projectAudio';
import type {ProjectView} from '../shared/types';
import {env} from './clientEnv';

const {useStudio} = await import('../client/store');
const audio = await import('../client/audio');
const {defaultMix, mixOf} = await import('../shared/audioMix');
const {applyMixOps} = await import('../shared/mixOps');
const {useAudio, queueOp, nextBatch, serverMix, effectiveMix, folderTree, backToBack, currentMix, COALESCE_MS} = audio;

const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-01T00:00:01.000Z';
const T2 = '2026-01-01T00:00:02.000Z';

const sample = (id: string, duration: number, folder = ''): SampleView =>
  ({id, path: `audio/${id}.wav`, folder, name: id, hash: id.slice(1).padEnd(16, '0'), frames: Math.round(duration * 48000), channels: 2, encoding: 's24', duration, bytes: 1, addedAt: T0, origin: 'import', hasRecipe: false, uses: 0, unsaved: false, missing: false}) as SampleView;

const SAMPLES = [sample('s000000000001', 2), sample('s000000000002', 3, 'sfx')];
const AUDIO: ProjectAudioView = {rev: 1, folders: ['sfx'], samples: SAMPLES, dirty: false, undo: 0};

const viewOf = (id: string, mix: AudioMix, updatedAt = T0): ProjectView =>
  ({
    project: {version: 1, id, name: id, createdAt: T0, updatedAt, fps: 60, width: 1920, height: 1080, audio: null, brief: '', mode: 'quantitative', build: {state: 'done'}, scenes: [], timeline: {slots: []}, agent: {sessionId: null, sessionStartedAt: null}, exports: {}, audioMix: mix},
    dir: `/projects/${id}`,
    clips: [],
    totalFrames: 600,
    runtime: {},
    audioUrl: null,
    agent: {sessionId: null, busy: false, queue: 0},
    exportJob: null,
    unsaved: false,
    audioRev: 1,
  }) as unknown as ProjectView;

const ENV = {samples: new Map(SAMPLES.map((s) => [s.id, {duration: s.duration}])), beatStarts: null, newClipId: () => 'k0000000000', sanitizeChain: (x: unknown) => x as [], newUid: () => 'u'};

/** A server that applies what it is sent, answers with a later updatedAt each time, and records. */
const serve = (opts: {status?: number; error?: string} = {}) => {
  let mix = defaultMix();
  let n = 1;
  const batches: MixOp[][] = [];
  env.route('GET', /\/api\/projects\/p1\/audio$/, () => ({body: AUDIO}));
  env.route('POST', '/api/projects/p1/audio/ops', (c) => {
    const ops = (c.body as {ops: MixOp[]}).ops;
    batches.push(ops);
    if (opts.status) return {status: opts.status, body: {error: opts.error ?? 'refused', code: 'channel-limit', index: 0}};
    mix = applyMixOps(mix, ops, ENV).mix;
    return {body: {mix, results: [], updatedAt: `2026-01-01T00:01:${String(n++).padStart(2, '0')}.000Z`}};
  });
  return batches;
};

const open = async (mix: AudioMix = defaultMix()) => {
  useStudio.setState({view: viewOf('p1', mix)});
  await env.settle();
};

beforeEach(async () => {
  useStudio.setState({view: null});
  await env.settle();
  env.reset();
  useAudio.setState({pending: null, acked: null});
});
after(() => useStudio.setState({view: null}));

// ---------------------------------------------------------------- the queue, pure

test('a control being dragged replaces its own unsent operation; other operations queue up', () => {
  let q = queueOp([], {op: 'channel.set', channel: 'a1', patch: {gain: 0.5}});
  q = queueOp(q, {op: 'channel.set', channel: 'a1', patch: {gain: 0.6}});
  assert.equal(q.length, 1);
  assert.deepEqual(q[0].op, {op: 'channel.set', channel: 'a1', patch: {gain: 0.6}});
  // Another field of the same channel is another control.
  q = queueOp(q, {op: 'channel.set', channel: 'a1', patch: {fadeIn: 1}});
  assert.equal(q.length, 2);
  // An operation on its way is never replaced.
  q = [...q.slice(0, -1), {...q[1], sent: true}];
  q = queueOp(q, {op: 'channel.set', channel: 'a1', patch: {fadeIn: 2}});
  assert.equal(q.length, 3);
  // Discrete operations always count on their own.
  q = queueOp(q, {op: 'channel.add'});
  q = queueOp(q, {op: 'channel.add'});
  assert.equal(q.length, 5);
});

test('operations of one group are never coalesced and never split over two requests', () => {
  let q = queueOp([], {op: 'channel.set', channel: 'a1', patch: {gain: 0.5}}, 1);
  q = queueOp(q, {op: 'channel.set', channel: 'a1', patch: {gain: 0.5}}, 1);
  assert.equal(q.length, 2);
  const many: ReturnType<typeof queueOp> = [];
  for (let i = 0; i < 199; i++) many.push({op: {op: 'clip.remove', clip: `k${String(i).padStart(10, '0')}`}, key: null, sent: false});
  for (let i = 0; i < 3; i++) many.push({op: {op: 'channel.add'}, key: null, sent: false, group: 7});
  const batch = nextBatch(many);
  assert.equal(batch.length, 199, 'the group that would straddle the limit waits for the next request');
  assert.equal(nextBatch(many.slice(199)).length, 3);
});

test('an acknowledged mix newer than the shown project wins over a late broadcast', () => {
  const old = defaultMix();
  const acked = {...defaultMix(), duck: {...defaultMix().duck, amount: 0.5}};
  assert.equal(serverMix(viewOf('p1', old, T0), {projectId: 'p1', mix: acked, updatedAt: T1}), acked);
  assert.deepEqual(serverMix(viewOf('p1', old, T2), {projectId: 'p1', mix: acked, updatedAt: T1}), old);
  assert.deepEqual(serverMix(viewOf('p2', old, T0), {projectId: 'p1', mix: acked, updatedAt: T1}), old, 'another project ignores it');
});

test('the shown mix is the server mix with the pending operations folded over it, minus what no longer applies', () => {
  const view = viewOf('p1', defaultMix());
  const ops: MixOp[] = [{op: 'channel.add'}, {op: 'clip.place', channel: 'a2', clip: {id: 'k00000000aa', sample: 's000000000001', start: 1}}, {op: 'clip.remove', clip: 'k00000000zz'}];
  const shown = effectiveMix(view, {pending: {projectId: 'p1', ops: ops.map((op) => ({op, key: null, sent: false}))}, acked: null, store: {projectId: 'p1', view: AUDIO}});
  assert.ok(shown);
  assert.equal(shown.channels.length, 2);
  assert.deepEqual(
    shown.channels[1].clips.map((c) => [c.id, c.start, c.out]),
    [['k00000000aa', 1, 2]],
  );
  // Pending operations of another project are not shown on this one.
  assert.deepEqual(effectiveMix(view, {pending: {projectId: 'p2', ops: [{op: ops[0], key: null, sent: false}]}, acked: null, store: null}), mixOf(view.project));
});

test('folders map to the tree by path, and samples go back to back on the sample grid', () => {
  assert.deepEqual(folderTree(['music', 'music/beds', 'sfx']), [
    {id: 'music', name: 'music', parent: null},
    {id: 'music/beds', name: 'beds', parent: 'music'},
    {id: 'sfx', name: 'sfx', parent: null},
  ]);
  let n = 0;
  const ops = backToBack(
    [
      {id: 's000000000001', duration: 1.00001},
      {id: 's000000000002', duration: 2},
    ],
    0.5000001,
    'a3',
    () => `k${String(n++).padStart(10, '0')}`,
  );
  assert.deepEqual(
    ops.map((o) => (o.op === 'clip.place' ? [o.channel, o.clip.sample, o.clip.start] : null)),
    [
      ['a3', 's000000000001', 0.5],
      ['a3', 's000000000002', Math.round(1.50001 * 48000) / 48000],
    ],
  );
});

// ---------------------------------------------------------------- the queue against a server

test('fader moves coalesce into one request after the pause; the answer becomes the shown mix', async () => {
  const batches = serve();
  await open();
  const a = useAudio.getState();
  a.setChannel('a1', {gain: 0.9});
  a.setChannel('a1', {gain: 0.8});
  a.setChannel('a1', {gain: 0.7});
  assert.equal(currentMix()?.channels[0].gain, 0.7, 'shown at once');
  await new Promise((r) => setTimeout(r, COALESCE_MS + 60));
  await env.settle();
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0], [{op: 'channel.set', channel: 'a1', patch: {gain: 0.7}}]);
  assert.equal(useAudio.getState().pending?.ops.length ?? 0, 0);
  assert.equal(useAudio.getState().acked?.mix.channels[0].gain, 0.7);
  // A broadcast of the project from before the change does not take it back.
  useStudio.setState({view: viewOf('p1', defaultMix(), T1)});
  assert.equal(currentMix()?.channels[0].gain, 0.7);
});

test('a discrete change goes at once, one request at a time, and flush waits for the queue to empty', async () => {
  const batches = serve();
  await open();
  const a = useAudio.getState();
  a.addChannel();
  a.addChannel();
  const flushed = a.flush();
  a.setChannel('a1', {mute: true});
  await flushed;
  await a.flush();
  assert.deepEqual(
    batches.flat().map((o) => o.op),
    ['channel.add', 'channel.add', 'channel.set'],
  );
  assert.equal(useAudio.getState().pending?.ops.length ?? 0, 0);
  assert.deepEqual(
    useAudio.getState().acked?.mix.channels.map((c) => c.id),
    ['a1', 'a2', 'a3'],
  );
  const ops = env.fetchCalls.filter((c) => c.url.endsWith('/audio/ops'));
  assert.ok(ops.length >= 2 && ops.length <= 3, 'requests are not merged across one on its way');
});

test('a channel added for placed samples reaches the server in the same request as the clips', async () => {
  const batches = serve();
  await open();
  await env.settle();
  useAudio.getState().placeClips('$new', ['s000000000001', 's000000000002'], 0);
  await useAudio.getState().flush();
  assert.equal(batches.length, 1);
  assert.deepEqual(
    batches[0].map((o) => o.op),
    ['channel.add', 'clip.place', 'clip.place'],
  );
  const placed = useAudio.getState().acked?.mix.channels[1].clips.map((c) => c.start);
  assert.deepEqual(placed, [0, 2]);
});

test('a refused change is dropped with a toast and does not stop a save; a lost one does', async () => {
  serve({status: 409, error: 'a project can have at most 16 background channels'});
  await open();
  useAudio.getState().addChannel();
  await useAudio.getState().flush();
  assert.equal(useAudio.getState().pending?.ops.length ?? 0, 0);
  assert.equal(currentMix()?.channels.length, 1, 'the server mix shows again');
  assert.ok(env.logged('audio').some((l) => l.level === 'warn' && /not applied/.test(l.message)));

  env.reset();
  serve({status: 500, error: 'disk full'});
  useAudio.getState().setChannel('a1', {gain: 0.2});
  await assert.rejects(() => useAudio.getState().flush());
});

test('switching projects sends what the old project still had and shows nothing of it on the new one', async () => {
  const batches = serve();
  await open();
  useAudio.getState().setChannel('a1', {gain: 0.3});
  useStudio.setState({view: viewOf('p2', defaultMix())});
  await env.settle();
  assert.equal(useAudio.getState().pending, null);
  assert.equal(currentMix()?.channels[0].gain, 1);
  await new Promise((r) => setTimeout(r, 20));
  await env.settle();
  assert.deepEqual(batches.flat(), [{op: 'channel.set', channel: 'a1', patch: {gain: 0.3}}]);
});
