// The Mastering tab without a page: where a level lands on the meters, how the held peak falls
// back, the text of a measurement, and how a measurement of the whole mix runs: the changes still
// on their way reach the server first, a failure is shown and logged, and an answer for a project
// that is no longer open is dropped.
import assert from 'node:assert/strict';
import {after, beforeEach, test} from 'node:test';
import type {AudioMix, MixStats} from '../shared/audioMix';
import type {MixOp} from '../shared/mixOps';
import type {ProjectView} from '../shared/types';
import {env} from './clientEnv';

const {useStudio} = await import('../client/store');
const {useAudio} = await import('../client/audio');
const {measureText} = await import('../client/store/mastering');
const {meterPos, holdPeak, METER_FLOOR_DB} = await import('../client/components/Mastering/Meter');
const {defaultMix} = await import('../shared/audioMix');
const {applyMixOps} = await import('../shared/mixOps');

const T0 = '2026-01-01T00:00:00.000Z';
const STATS: MixStats = {seconds: 184, lufs: -16.24, peakDb: -1.04, limitedDb: 2.06, limitedFrames: 120, channels: 2, ms: 900};

const viewOf = (id: string, mix: AudioMix): ProjectView =>
  ({
    project: {version: 1, id, name: id, createdAt: T0, updatedAt: T0, fps: 60, width: 1920, height: 1080, audio: null, brief: '', mode: 'quantitative', build: {state: 'done'}, scenes: [], timeline: {slots: []}, agent: {sessionId: null, sessionStartedAt: null}, exports: {}, audioMix: mix},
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

const ENV = {samples: new Map(), beatStarts: null, newClipId: () => 'k0000000000', sanitizeChain: (x: unknown) => x as [], newUid: () => 'u'};

beforeEach(async () => {
  useStudio.setState({view: null, measure: null});
  await env.settle();
  env.reset();
  useAudio.setState({pending: null, acked: null});
});
after(() => useStudio.setState({view: null}));

test('a peak lands on the meter by its level in dB, from −60 to 0 dBFS', () => {
  assert.equal(METER_FLOOR_DB, -60);
  assert.equal(meterPos(0), 0);
  assert.equal(meterPos(Number.NaN), 0);
  assert.equal(meterPos(1), 1);
  assert.equal(meterPos(2), 1, 'over full scale stays at the end');
  assert.equal(meterPos(0.001), 0, '−60 dB');
  assert.ok(Math.abs(meterPos(10 ** (-30 / 20)) - 0.5) < 1e-12, '−30 dB is half way');
  assert.ok(Math.abs(meterPos(10 ** (-6 / 20)) - 0.9) < 1e-12);
});

test('the held peak stays for a second, then follows the level down', () => {
  let h = {v: 0, at: 0};
  h = holdPeak(h, 0.8, 100);
  assert.deepEqual(h, {v: 0.8, at: 100});
  h = holdPeak(h, 0.3, 900);
  assert.equal(h.v, 0.8, 'held');
  h = holdPeak(h, 0.9, 1000);
  assert.deepEqual(h, {v: 0.9, at: 1000}, 'a higher peak takes over at once');
  h = holdPeak(h, 0.3, 2001);
  assert.deepEqual(h, {v: 0.3, at: 2001}, 'released after a second');
});

test('a measurement reads as loudness and peak, with the limiter when it worked', () => {
  assert.equal(measureText(STATS), '−16.2 LUFS · peak −1.0 dB · Limited by 2.1 dB');
  assert.equal(measureText({...STATS, limitedDb: 0.05}), '−16.2 LUFS · peak −1.0 dB');
  assert.equal(measureText({...STATS, lufs: null, peakDb: null, limitedDb: 0}), 'too quiet to measure · silent');
});

/** A server that applies the mix changes it is sent and measures the mix after `delayMs`. */
const serve = (answer: () => {status?: number; body: unknown}, delayMs = 0) => {
  let mix = defaultMix();
  const order: string[] = [];
  env.route('GET', /\/api\/projects\/p1\/audio$/, () => ({body: {rev: 1, folders: [], samples: [], dirty: false, undo: 0}}));
  env.route('POST', '/api/projects/p1/audio/ops', (c) => {
    order.push('ops');
    mix = applyMixOps(mix, (c.body as {ops: MixOp[]}).ops, ENV).mix;
    return {body: {mix, results: [], updatedAt: '2026-01-01T00:01:00.000Z'}};
  });
  env.route('GET', '/api/projects/p1/preview/mix', async () => {
    order.push('measure');
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    return answer();
  });
  return order;
};

test('Measure sends the changes still on their way, then measures the mix the export renders', async () => {
  const order = serve(() => ({body: {mix: {url: '/m.wav', key: 'k', missing: [], stats: STATS}}}));
  useStudio.setState({view: viewOf('p1', defaultMix())});
  await env.settle();
  useAudio.getState().setChannel('a1', {gain: 0.5});
  const run = useStudio.getState().measureMix();
  assert.equal(useStudio.getState().measure?.state, 'running');
  await run;
  assert.deepEqual(order, ['ops', 'measure']);
  assert.deepEqual(useStudio.getState().measure, {projectId: 'p1', state: 'done', stats: STATS, error: null});
  assert.equal(env.logged('mastering', 'mix measured').length, 1);
});

test('a failed measurement is shown with its reason and logged', async () => {
  serve(() => ({status: 500, body: {error: 'the mix could not be rendered'}}));
  useStudio.setState({view: viewOf('p1', defaultMix())});
  await env.settle();
  await useStudio.getState().measureMix();
  const m = useStudio.getState().measure;
  assert.equal(m?.state, 'failed');
  assert.match(m?.error ?? '', /could not be rendered/);
  assert.equal(env.logged('mastering', 'measuring the mix failed')[0]?.level, 'warn');
});

test('a mix the server could not measure is a failure too, not a blank result', async () => {
  serve(() => ({body: {mix: null}}));
  useStudio.setState({view: viewOf('p1', defaultMix())});
  await env.settle();
  await useStudio.getState().measureMix();
  assert.equal(useStudio.getState().measure?.state, 'failed');
});

test('the answer for a project that was closed meanwhile is dropped', async () => {
  serve(() => ({body: {mix: {url: '/m.wav', key: 'k', missing: [], stats: STATS}}}), 30);
  useStudio.setState({view: viewOf('p1', defaultMix())});
  await env.settle();
  const run = useStudio.getState().measureMix();
  await env.settle();
  useStudio.setState({view: viewOf('p2', defaultMix())});
  await run;
  assert.equal(useStudio.getState().measure, null, 'neither kept nor left running for when the project opens again');
  assert.equal(env.logged('mastering', 'measurement dropped: its project was closed').length, 1);
});
