// The mix plan: where clips play in frames, how their edges are ramped, the fader laws, which
// channels sound, how the strips are lined up, and what the cache key of a mix does and does not
// depend on.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DEVICES, type Item} from '@ensemble/fx';
import {defaultMix, newChannel, type AudioMix, type MixChannel, type MixClip} from '../shared/audioMix';
import {LIMITER_LOOKAHEAD} from '../shared/limiter';
import {EDGE, PCM_CHUNK, PCM_MAX_FRAMES, PLAN_FX, chunkOf, clipGainAt, clipPieces, mixKeyMaterial, planClipCount, planDeviceCount, planMix, stripGainAt, type SampleInfo} from '../shared/mixPlan';
import {fakeDevice, fakeFx} from './helpers/audio';

const S1 = 's000000000001';
const S2 = 's000000000002';
const GONE = 's00000000dead';
const COPY = 's000000000003';
const K = (n: number) => `k${String(n).padStart(10, '0')}`;
const R = 48000;

const samples = (over: Partial<Record<string, Partial<SampleInfo>>> = {}): Map<string, SampleInfo> =>
  new Map<string, SampleInfo>(
    [
      {id: S1, hash: 'aaaaaaaaaaaaaaaa', frames: 2 * R, channels: 2 as const, name: 'whoosh'},
      {id: S2, hash: 'bbbbbbbbbbbbbbbb', frames: 60 * R, channels: 1 as const, name: 'bed'},
      {id: GONE, hash: 'cccccccccccccccc', frames: R, channels: 1 as const, name: 'hit', missing: true},
    ].map((s) => [s.id, {...s, ...over[s.id]}]),
  );

const clip = (n: number, over: Partial<MixClip> = {}): MixClip => ({id: K(n), sample: S1, start: 1, in: 0, out: 2, gain: 1, fadeIn: 0, fadeOut: 0, ...over});
const channel = (id: string, clips: MixClip[], over: Partial<MixChannel> = {}): MixChannel => ({...newChannel(id), clips, ...over});
const mixWith = (channels: MixChannel[], over: Partial<AudioMix> = {}): AudioMix => ({...defaultMix(), channels: [newChannel('a1'), ...channels], nextChannel: 20, ...over});
/** The plan of a 10 s video with the stand-in effects. */
const plan = (mix: AudioMix, end = 10, s = samples()) => planMix(mix, s, end, fakeFx);
const only = (c: MixClip, end = 10, s = samples()) => plan(mixWith([channel('a2', [c])]), end, s).backgrounds[0]?.clips[0];

test('a clip is placed in whole frames and plays its sample as recorded', () => {
  assert.deepEqual(only(clip(1, {start: 1.5, gain: 0.5})), {id: K(1), sample: S1, hash: 'aaaaaaaaaaaaaaaa', channels: 2, start: 72000, in: 0, len: 96000, gain: 0.5, fi: 0, fo: 0});
  // The sample's own first and last frame are not ramped: an attack on frame 0 stays one.
  assert.equal(clipGainAt(only(clip(1))!, 0), 1);
  assert.equal(clipGainAt(only(clip(1))!, 95999), 1);
});

test('an edge that cuts into the sound is ramped over 2 ms at least; a fade of the clip is kept', () => {
  assert.equal(EDGE, 96);
  // Trimmed at the start, at the end, at both.
  assert.deepEqual([only(clip(1, {in: 0.5}))!.fi, only(clip(1, {in: 0.5}))!.fo], [96, 0]);
  assert.deepEqual([only(clip(1, {out: 1.5}))!.fi, only(clip(1, {out: 1.5}))!.fo], [0, 96]);
  assert.deepEqual([only(clip(1, {in: 0.5, out: 1.5}))!.fi, only(clip(1, {in: 0.5, out: 1.5}))!.fo], [96, 96]);
  // The clip's own fades: longer than an edge they are used as they are, shorter ones are raised
  // to an edge only on a cut.
  assert.deepEqual([only(clip(1, {fadeIn: 0.25, fadeOut: 0.5}))!.fi, only(clip(1, {fadeIn: 0.25, fadeOut: 0.5}))!.fo], [12000, 24000]);
  assert.deepEqual([only(clip(1, {fadeIn: 0.001}))!.fi, only(clip(1, {in: 0.5, fadeIn: 0.001}))!.fi], [48, 96]);
  // A clip shorter than two edges is ramped over half of it each way.
  const short = only(clip(1, {in: 1, out: 1 + 100 / R}))!;
  assert.deepEqual([short.len, short.fi, short.fo], [100, 50, 50]);

  // The ramp: 0 on the first frame, full after fi frames; 1/fo on the last frame.
  const c = only(clip(1, {in: 0.5, out: 1.5, gain: 0.8}))!;
  assert.equal(clipGainAt(c, 0), 0);
  assert.ok(Math.abs(clipGainAt(c, 48) - 0.4) < 1e-12);
  assert.equal(clipGainAt(c, 96), 0.8);
  assert.equal(clipGainAt(c, c.len - 96), 0.8);
  assert.ok(Math.abs(clipGainAt(c, c.len - 1) - 0.8 / 96) < 1e-12);
  // Overlapping ramps multiply.
  const both = only(clip(1, {fadeIn: 2, fadeOut: 2}))!;
  assert.ok(Math.abs(clipGainAt(both, 48000) - 0.25) < 1e-12);
});

test('a clip is cut to what its sample holds and to the end of the video', () => {
  // The sample is shorter than the clip says (its content was replaced by a shorter one).
  const shorter = samples({[S1]: {frames: R}});
  assert.deepEqual([only(clip(1), 10, shorter)!.len, only(clip(1), 10, shorter)!.fo], [R, 0]);
  assert.equal(only(clip(1, {in: 1.5}), 10, shorter), undefined);
  // The video ends inside the clip: it is cut there, and the cut is ramped.
  const cut = only(clip(1, {start: 9}), 10)!;
  assert.deepEqual([cut.start, cut.len, cut.fo], [9 * R, R, 96]);
  // A clip that starts at or after the end does not play.
  assert.equal(only(clip(1, {start: 10}), 10), undefined);
  assert.equal(only(clip(1, {start: 12}), 10), undefined);

  // One frame before the end: a clip of one frame, whose gain is a number.
  const last = only(clip(1, {start: 10 - 1 / R}), 10)!;
  assert.deepEqual([last.len, last.fi, last.fo], [1, 0, 0]);
  assert.equal(clipGainAt(last, 0), 1);
  for (const len of [1, 2, 3, 97, 191, 192, 193]) {
    const c = only(clip(1, {in: 0.25, out: 0.25 + len / R, fadeIn: 1, fadeOut: 1}))!;
    for (let k = 0; k < c.len; k++) assert.ok(Number.isFinite(clipGainAt(c, k)) && clipGainAt(c, k) >= 0 && clipGainAt(c, k) <= 1, `len ${len} frame ${k}`);
  }
});

test('clips are in order of start, then id', () => {
  const p = plan(mixWith([channel('a2', [clip(3, {start: 2}), clip(2, {start: 1}), clip(1, {start: 2}), clip(4, {start: 0})])]));
  assert.deepEqual(p.backgrounds[0].clips.map((c) => c.id), [K(4), K(2), K(1), K(3)]);
});

test('the fader law of a channel, in frames', () => {
  const s = {gain: 0.5, mute: false, Fi: 100, Fo: 200};
  const E = 1000;
  assert.equal(stripGainAt(s, -1, E), 0);
  assert.equal(stripGainAt(s, 0, E), 0);
  assert.equal(stripGainAt(s, 50, E), 0.25);
  assert.equal(stripGainAt(s, 100, E), 0.5);
  assert.equal(stripGainAt(s, 800, E), 0.5);
  assert.equal(stripGainAt(s, 900, E), 0.25);
  assert.equal(stripGainAt(s, 999, E), 0.5 / 200);
  assert.equal(stripGainAt(s, 1000, E), 0);
  assert.equal(stripGainAt({...s, mute: true}, 500, E), 0);
  assert.equal(stripGainAt({gain: 1, mute: false, Fi: 0, Fo: 0}, 0, E), 1);
  // The plan carries the channel's fades in frames.
  const p = plan(mixWith([channel('a2', [clip(1)], {gain: 0.25, fadeIn: 2, fadeOut: 3})]));
  assert.deepEqual([p.backgrounds[0].gain, p.backgrounds[0].Fi, p.backgrounds[0].Fo, p.end], [0.25, 2 * R, 3 * R, 10 * R]);
});

test('only channels that sound are in the plan', () => {
  const p = plan(
    mixWith([
      channel('a2', [clip(1)], {mute: true}),
      channel('a3', [clip(2)], {gain: 0}),
      channel('a4', []),
      channel('a5', [clip(3, {start: 11})]),
      channel('a6', [clip(4, {sample: GONE})]),
      channel('a7', [clip(5)]),
    ]),
  );
  assert.deepEqual(p.backgrounds.map((s) => s.id), ['a7']);
  assert.equal(planClipCount(p), 1);
  // With nothing to duck there is no ducker, whatever the setting.
  const duck = {amount: 0.5, threshold: -40, attack: 0.02, hold: 0.25, release: 0.5, curve: 'exponential' as const, spectral: true};
  assert.equal(plan(mixWith([channel('a2', [clip(1)], {mute: true})], {duck})).duck, null);
  assert.deepEqual(plan(mixWith([channel('a2', [clip(1)])], {duck})).duck, duck);
  assert.equal(plan(mixWith([channel('a2', [clip(1)])], {duck: {...duck, amount: 0}})).duck, null);
});

test('clips whose sample is gone are left out and named', () => {
  const p = plan(
    mixWith([
      channel('a2', [clip(1, {sample: GONE}), clip(2)]),
      channel('a3', [clip(3, {sample: 's0000000000ff'})]),
      channel('a4', [clip(4, {sample: GONE})], {mute: true}),
    ]),
  );
  assert.deepEqual(p.missing, [
    {clip: K(1), channel: 'a2', label: 'hit (A2)'},
    {clip: K(3), channel: 'a3', label: 's0000000000ff (A3)'},
  ]);
  assert.deepEqual(p.backgrounds.map((s) => [s.id, s.clips.length]), [['a2', 1]]);
});

test('the strips are lined up from the latencies of their chains', () => {
  const late = (frames: number) => [fakeDevice('t-late', {frames})];
  const duck = {amount: 0.5, threshold: -40, attack: 0.02, hold: 0.25, release: 0.5, curve: 'exponential' as const, spectral: false};
  const build = (voice: number, bgs: number[], master: number, d = duck) =>
    plan({
      ...mixWith(bgs.map((n, i) => channel(`a${i + 2}`, [clip(i + 1)], {fx: {devices: late(n)}})), {duck: d, master: {fx: {devices: late(master)}}}),
      channels: [{...newChannel('a1'), fx: {devices: late(voice)}}, ...bgs.map((n, i) => channel(`a${i + 2}`, [clip(i + 1)], {fx: {devices: late(n)}}))],
    });
  const numbers = (p: ReturnType<typeof plan>) => [p.voice.latency, p.busLatency, p.duckLatency, p.sumLatency, p.master.latency, p.limiterLatency, p.totalLatency];

  assert.equal(LIMITER_LOOKAHEAD, 48);
  // The bus is the latest strip: the voiceover waits for it.
  assert.deepEqual(numbers(build(100, [240, 0], 30)), [100, 240, 0, 240, 30, 48, 240 + 30 + 48]);
  // The voiceover's chain is the latest: the bus waits for it.
  assert.deepEqual(numbers(build(500, [240, 0], 0)), [500, 240, 0, 500, 0, 48, 548]);
  // Spectral ducking adds 1024 frames to the bus.
  assert.deepEqual(numbers(build(100, [240, 0], 30, {...duck, spectral: true})), [100, 240, 1024, 1264, 30, 48, 1264 + 30 + 48]);
  assert.deepEqual(numbers(build(2000, [240], 0, {...duck, spectral: true})), [2000, 240, 1024, 2000, 0, 48, 2048]);
  // No background: only the voiceover and the master count.
  assert.deepEqual(numbers(build(100, [], 30)), [100, 0, 0, 100, 30, 48, 178]);
  // Latencies of a chain add up; a switched-off effect adds nothing and does not run.
  const two = plan(mixWith([channel('a2', [clip(1)], {fx: {devices: [fakeDevice('t-late', {frames: 10}), fakeDevice('t-late', {frames: 1000}, false), fakeDevice('t-delay', {frames: 5})]}})]));
  assert.equal(two.backgrounds[0].latency, 15);
  assert.equal(two.backgrounds[0].devices.length, 2);
  assert.equal(planDeviceCount(two), 2);
});

test('a silent voiceover keeps no effects in the plan and still is the key of the ducker', () => {
  const duck = {amount: 0.5, threshold: -40, attack: 0.02, hold: 0.25, release: 0.5, curve: 'exponential' as const, spectral: false};
  const fx = {devices: [fakeDevice('t-late', {frames: 300})]};
  for (const voice of [{...newChannel('a1'), fx, mute: true}, {...newChannel('a1'), fx, gain: 0}]) {
    const p = plan({...mixWith([channel('a2', [clip(1)])], {duck}), channels: [voice, channel('a2', [clip(1)])]});
    assert.deepEqual(p.voice, {id: 'a1', devices: [], latency: 0, gain: 0, mute: true, Fi: 0, Fo: 0, clips: []});
    assert.deepEqual(p.duck, duck);
    assert.equal(p.sumLatency, 0);
  }
});

test('with the real effects, latency and key come from the effects package', () => {
  const gate = (uid: string, over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({uid, type: 'gate', on: true, collapsed: false, params: {...DEVICES.gate.defaultParams(), lookahead: 5, ...over}, ...extra}) as Item;
  const eq = (uid: string, analyzer: boolean) => ({uid, type: 'eq8', on: true, collapsed: false, params: {...DEVICES.eq8.defaultParams(), analyzer}}) as Item;
  const real = (devices: Item[], master: Item[] = []) => planMix(mixWith([channel('a2', [clip(1)], {fx: {devices}})], {master: {fx: {devices: master}}}), samples(), 10);
  const key = (devices: Item[], master: Item[] = []) => JSON.stringify(mixKeyMaterial(real(devices, master)));

  // A gate looking 5 ms ahead is 240 frames late.
  assert.equal(real([gate('g1')]).backgrounds[0].latency, 240);
  assert.equal(real([gate('g1'), gate('g2')]).busLatency, 480);
  assert.equal(real([], [gate('g1')]).master.latency, 240);
  assert.equal(real([gate('g1', {lookahead: 0})]).backgrounds[0].latency, 0);
  // A switched-off effect, alone or by its group, neither runs nor counts.
  assert.equal(real([gate('g1', {}, {on: false})]).backgrounds[0].devices.length, 0);
  const group = (on: boolean, name: string, uid = 'grp'): Item => ({type: 'group', uid, name, on, collapsed: false, devices: [gate('g1')]}) as Item;
  assert.equal(real([group(false, 'Group')]).backgrounds[0].latency, 0);
  assert.equal(real([group(true, 'Group')]).backgrounds[0].latency, 240);

  // What is not heard is not in the key: uids, how an effect is shown, group names, switched-off
  // effects, display-only parameters.
  const k0 = key([gate('g1')]);
  assert.equal(key([gate('other-uid')]), k0);
  assert.equal(key([gate('g1', {}, {collapsed: true})]), k0);
  assert.equal(key([group(true, 'Group')]), k0);
  assert.equal(key([group(true, 'Renamed', 'grp2')]), k0);
  assert.equal(key([gate('g1'), gate('g2', {}, {on: false})]), k0);
  assert.equal(key([eq('e1', true)]), key([eq('e1', false)]));
  // What is heard is: a parameter, an effect more, the same effect on the master instead.
  assert.notEqual(key([gate('g1', {threshold: -30})]), k0);
  assert.notEqual(key([gate('g1'), gate('g2')]), k0);
  assert.notEqual(key([], [gate('g1')]), k0);
  assert.notEqual(key([]), k0);
  assert.equal(PLAN_FX.devices([gate('g1'), {uid: 'x', type: 'no-such-effect', on: true, collapsed: false, params: {}} as unknown as Item]).length, 1);
});

test('the key of a mix changes exactly when the mix changes', () => {
  const duck = {amount: 0.5, threshold: -40, attack: 0.02, hold: 0.25, release: 0.5, curve: 'exponential' as const, spectral: false};
  const voiceFx = {devices: [fakeDevice('t-gain', {gain: 0.5})]};
  const baseMix = (): AudioMix => ({
    ...mixWith([channel('a2', [clip(1, {anchor: {beat: 1, offset: 0.5}}), clip(2, {sample: S2, start: 3, in: 1, out: 4, gain: 0.7, fadeIn: 0.1, fadeOut: 0.2})], {gain: 0.5, fadeIn: 1, fadeOut: 2}), channel('a3', [clip(3, {start: 5})])], {duck}),
    channels: [{...newChannel('a1'), gain: 0.9, fadeIn: 0.5, fadeOut: 0.5, fx: voiceFx}, channel('a2', [clip(1, {anchor: {beat: 1, offset: 0.5}}), clip(2, {sample: S2, start: 3, in: 1, out: 4, gain: 0.7, fadeIn: 0.1, fadeOut: 0.2})], {gain: 0.5, fadeIn: 1, fadeOut: 2}), channel('a3', [clip(3, {start: 5})])],
  });
  const key = (mix: AudioMix, end = 10, s = samples()) => JSON.stringify(mixKeyMaterial(planMix(mix, s, end, fakeFx), fakeFx));
  const k0 = key(baseMix());
  const edit = (fn: (m: AudioMix) => void) => {
    const m = structuredClone(baseMix());
    fn(m);
    return m;
  };

  const same: [string, string][] = [
    ['the same mix again', key(baseMix())],
    ['a clip id', key(edit((m) => (m.channels[1].clips[0].id = K(99))))],
    ['an anchor', key(edit((m) => delete m.channels[1].clips[0].anchor))],
    ['a channel id', key(edit((m) => (m.channels[2].id = 'a9')))],
    ['the channel counter', key(edit((m) => (m.nextChannel = 99)))],
    ['the picture fade', key(edit((m) => (m.v1 = {fadeIn: 1, fadeOut: 1})))],
    ['a sample renamed', key(baseMix(), 10, samples({[S1]: {name: 'renamed'}}))],
    ['another sample with the same content', key(edit((m) => (m.channels[2].clips[0].sample = COPY)), 10, new Map([...samples(), [COPY, {id: COPY, hash: 'aaaaaaaaaaaaaaaa', frames: 2 * R, channels: 2 as const, name: 'copy'}]]))],
    ['an empty channel more', key(edit((m) => m.channels.push(channel('a4', []))))],
    ['a muted channel more', key(edit((m) => m.channels.push(channel('a4', [clip(8)], {mute: true}))))],
    ['what a muted channel holds', key(edit((m) => m.channels.push(channel('a4', [clip(8, {start: 2}), clip(9)], {mute: true, gain: 0.3}))))],
    ['a switched-off effect', key(edit((m) => m.channels[1].fx.devices.push(fakeDevice('t-gain', {gain: 0.1}, false))))],
    ['a clip past the end of the video', key(edit((m) => m.channels[1].clips.push(clip(7, {start: 30}))))],
    ['the uid of an effect', key(edit((m) => (m.channels[0].fx.devices[0].uid = 'zz')))],
  ];
  for (const [what, k] of same) assert.equal(k, k0, what);

  const different: [string, string][] = [
    ['the length of the video', key(baseMix(), 10.5)],
    ['the voiceover fader', key(edit((m) => (m.channels[0].gain = 0.8)))],
    ['the voiceover fade in', key(edit((m) => (m.channels[0].fadeIn = 0.6)))],
    ['the voiceover fade out', key(edit((m) => (m.channels[0].fadeOut = 0.6)))],
    ['the voiceover muted', key(edit((m) => (m.channels[0].mute = true)))],
    ['a parameter of a voiceover effect', key(edit((m) => ((m.channels[0].fx.devices[0] as {params: {gain: number}}).params.gain = 0.6)))],
    ['a channel fader', key(edit((m) => (m.channels[1].gain = 0.4)))],
    ['a channel fade in', key(edit((m) => (m.channels[1].fadeIn = 1.5)))],
    ['a channel fade out', key(edit((m) => (m.channels[1].fadeOut = 1.5)))],
    ['a channel muted', key(edit((m) => (m.channels[2].mute = true)))],
    ['an effect on a channel', key(edit((m) => m.channels[1].fx.devices.push(fakeDevice('t-gain', {gain: 0.1}))))],
    ['an effect on the master', key(edit((m) => m.master.fx.devices.push(fakeDevice('t-gain', {gain: 0.1}))))],
    ['a clip start', key(edit((m) => (m.channels[1].clips[0].start = 1 + 1 / R)))],
    ['a clip in', key(edit((m) => (m.channels[1].clips[1].in = 1.5)))],
    ['a clip out', key(edit((m) => (m.channels[1].clips[1].out = 3.5)))],
    ['a clip gain', key(edit((m) => (m.channels[1].clips[1].gain = 0.6)))],
    ['a clip fade in', key(edit((m) => (m.channels[1].clips[1].fadeIn = 0.3)))],
    ['a clip fade out', key(edit((m) => (m.channels[1].clips[1].fadeOut = 0.3)))],
    ['a clip removed', key(edit((m) => m.channels[1].clips.pop()))],
    ['a clip on another channel', key(edit((m) => m.channels[2].clips.push(m.channels[1].clips.pop()!)))],
    ['the content of a sample', key(baseMix(), 10, samples({[S1]: {hash: 'dddddddddddddddd'}}))],
    ['a sample gone', key(baseMix(), 10, samples({[S1]: {missing: true}}))],
    ['the order of the channels', key(edit((m) => m.channels.splice(1, 2, m.channels[2], m.channels[1])))],
    ['ducking off', key(edit((m) => (m.duck.amount = 0)))],
    ...(['amount', 'threshold', 'attack', 'hold', 'release'] as const).map((f): [string, string] => [`ducking ${f}`, key(edit((m) => (m.duck[f] += 0.01)))]),
    ['ducking curve', key(edit((m) => (m.duck.curve = 'linear')))],
    ['spectral ducking', key(edit((m) => (m.duck.spectral = true)))],
  ];
  const seen = new Set([k0]);
  for (const [what, k] of different) {
    assert.notEqual(k, k0, what);
    seen.add(k);
  }
  assert.equal(seen.size, different.length + 1, 'every change gives its own key');
});

test('a clip is fetched in the chunks of its sample', () => {
  assert.equal(PCM_CHUNK, 480000);
  assert.equal(PCM_MAX_FRAMES, 1440000);
  assert.deepEqual([chunkOf(0), chunkOf(479999), chunkOf(480000)], [0, 0, 1]);
  assert.deepEqual(clipPieces({start: 1000, in: 0, len: 100}), [{chunk: 0, offset: 0, frames: 100, k: 0, at: 1000}]);
  // A clip that starts 10 frames before a chunk border and runs over two borders.
  assert.deepEqual(clipPieces({start: 5000, in: 479990, len: 480000 + 30}), [
    {chunk: 0, offset: 479990, frames: 10, k: 0, at: 5000},
    {chunk: 1, offset: 0, frames: 480000, k: 10, at: 5010},
    {chunk: 2, offset: 0, frames: 20, k: 480010, at: 485010},
  ]);
  assert.deepEqual(clipPieces({start: 0, in: 0, len: 0}), []);
});
