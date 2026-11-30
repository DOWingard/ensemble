// What sfx_context tells an agent: the range a scene or from/to names, the scenes there with
// their events (plan cues, cue calls in the scene code, the cut), the words and the pauses, the
// channels and their clips, the voice level and the ducker, and its refusals.
import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {sfxSandbox} from './helpers/sfx-sandbox';

const sb = await sfxSandbox('sfxcontext');
const {call, open, makeProject, renderArgs, ops} = sb;
after(() => sb.cleanup());

const ok = (r: {ok: boolean; result?: any; error?: unknown}) => {
  assert.ok(r.ok, `expected success, got ${JSON.stringify(r.error)}`);
  return r.result;
};
const refused = (r: {ok: boolean; error?: {code: string}}, code: string) => {
  assert.equal(r.ok, false, `expected the refusal ${code}`);
  assert.equal(r.error?.code, code, JSON.stringify(r.error));
  return r.error as {code: string; [k: string]: unknown};
};

test('the launch scene: range, scene events, words, pauses, channels, voice and ducker', async () => {
  const {id} = makeProject();
  const h = open(id, {role: 'soundDesigner', sceneId: 's01'});
  try {
    const c = ok(await call(h, 'sfx_context', {}));
    assert.deepEqual(c.project, {fps: 30, durationSec: 8, mode: 'quantitative'});
    assert.deepEqual(c.range, {from: 0, to: 4});
    assert.equal(c.scenes.length, 1);
    const s = c.scenes[0];
    assert.equal(s.id, 's01');
    assert.equal(s.title, 'The shop');
    assert.equal(s.narration, 'The shop door closes and then');
    assert.equal(s.point, 'the shop closes for the night');
    assert.equal(s.concept, 'a shop front at dusk');
    assert.deepEqual(
      s.events.map((e: {kind: string; t: number; cue?: string}) => [e.kind, e.t, e.cue ?? null]),
      [
        ['cut', 0, null],
        ['cue', 0.767, 'shop'],
        ['cue', 1.067, 'door closes'],
      ],
    );
    assert.equal(s.events.find((e: {cue?: string}) => e.cue === 'door closes').action, 'the door swings shut');
    assert.equal(s.events.find((e: {cue?: string}) => e.cue === 'shop').action, 'cue in the scene code');
    assert.equal(s.source, undefined);
    assert.deepEqual(
      c.words.map((w: {text: string}) => w.text),
      ['The', 'shop', 'door', 'closes', 'and', 'then'],
    );
    assert.deepEqual(c.gaps, [
      {from: 0, to: 0.5, dur: 0.5, phrase: true},
      {from: 1.8, to: 3, dur: 1.2, phrase: true},
      {from: 3.5, to: 4, dur: 0.5, phrase: true},
    ]);
    assert.deepEqual(c.channels, [{id: 'a1', name: 'Voiceover A1', kind: 'voice', mute: false, gainDb: 0, empty: true, clips: []}]);
    assert.equal(c.ducking.on, false);
    assert.ok(c.voice && Number.isFinite(c.voice.loudnessLufs));
    assert.equal(c.truncated, undefined);
  } finally {
    h.close();
  }
});

test('a time range spans scenes; clips there and the ducker are shown; the source on request', async () => {
  const {id} = makeProject();
  await ops.setDuck(id, {amount: 0.75}, {by: 'user', trace: 't'});
  const h = open(id);
  try {
    const p = ok(await call(h, 'sfx_place', {draft: ok(await call(h, 'sfx_render', renderArgs())).draft, channel: 'new', at: 3.6}));
    const c = ok(await call(h, 'sfx_context', {from: 3, to: 5, include: ['source']}));
    assert.deepEqual(
      c.scenes.map((s: {id: string}) => s.id),
      ['s01', 's02'],
    );
    assert.match(c.scenes[0].source, /cue\('shop'\)/);
    assert.deepEqual(
      c.words.map((w: {text: string}) => w.text),
      ['and', 'then', 'rain', 'starts'],
    );
    assert.equal(c.channels[1].clips[0].id, p.clip.id);
    assert.equal(c.channels[1].clips[0].class, 'foley');
    assert.equal(c.channels[1].clips[0].generated, true);
    assert.deepEqual({on: c.ducking.on, amount: c.ducking.amount, depthDb: c.ducking.depthDb}, {on: true, amount: 0.75, depthDb: 12});
    const s2 = ok(await call(h, 'sfx_context', {scene: 's02'}));
    assert.deepEqual(s2.range, {from: 4, to: 8});
    assert.equal(s2.scenes[0].events.find((e: {cue?: string}) => e.cue === 'rain').t, 4.4);
  } finally {
    h.close();
  }
});

test('the bed plan goes to the sound designer with its context', async () => {
  const {id} = makeProject();
  const h = sb.launchMod.openMcpLaunch({
    projectId: id,
    role: 'soundDesigner',
    tools: ['sfx_context'],
    scope: {sceneId: 's02', ownOnly: true, limits: {renders: 12, clips: 8}, bed: {plan: 'lay', place: 'high street', window: {from: 4, to: 8}}},
    trace: 'sound-bed',
  });
  try {
    const c = ok(await call(h, 'sfx_context', {}));
    assert.deepEqual(c.bed, {plan: 'lay', place: 'high street', window: {from: 4, to: 8}});
  } finally {
    h.close();
  }
});

test('during a build a scene not yet placed is read on the beat its name gives, and a range shows it', async () => {
  // Nothing is placed yet; only s01's file has been written.
  const {id} = makeProject({extra: {timeline: {slots: [{beat: 0, sceneId: null}, {beat: 1, sceneId: null}]}}});
  const h = open(id, {role: 'soundDesigner', sceneId: 's01'});
  try {
    const c = ok(await call(h, 'sfx_context', {}));
    assert.deepEqual(c.scenes.map((s: {id: string; beat: number}) => [s.id, s.beat]), [['s01', 0]]);
    const range = ok(await call(h, 'sfx_context', {from: 0, to: 8}));
    assert.deepEqual(range.scenes.map((s: {id: string}) => s.id), ['s01'], 'a beat whose scene is not written yet shows no scene');
    assert.equal(ok(await call(h, 'sfx_context', {scene: 's02'})).scenes.length, 0, 's02 has a beat but no file: its range, without a scene');
  } finally {
    h.close();
  }
});

test('refusals: unknown scene, bad or long ranges, nothing to go on, no timings', async () => {
  const {id} = makeProject({extra: {audio: {file: 'assets/voiceover.wav', original: 'assets/voiceover.wav', duration: 200}}});
  const h = open(id);
  try {
    assert.equal(refused(await call(h, 'sfx_context', {scene: 's09'}), 'not-found').what, 'scene');
    refused(await call(h, 'sfx_context', {from: 0, to: 150}), 'range-too-long');
    refused(await call(h, 'sfx_context', {from: 5, to: 5}), 'invalid-input');
    refused(await call(h, 'sfx_context', {from: 1}), 'invalid-input');
    refused(await call(h, 'sfx_context', {scene: 's01', from: 0, to: 2}), 'invalid-input');
    refused(await call(h, 'sfx_context', {}), 'invalid-input');
    refused(await call(h, 'sfx_context', {include: ['everything']}), 'invalid-input');
  } finally {
    h.close();
  }
  const untimed = makeProject({timed: false});
  const u = open(untimed.id, {sceneId: 's01'});
  try {
    refused(await call(u, 'sfx_context', {}), 'no-timings');
  } finally {
    u.close();
  }
});
