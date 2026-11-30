// Operations on a mix: what each does, what each refuses and with which code, how numbers are put
// in range, how clips follow beats, and that a request applies as a whole or not at all.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Item} from '@ensemble/fx';
import {MIX_LIMITS, defaultMix, findChannel, findClip, isAudioMix, type AudioMix, type MixClip} from '../shared/audioMix';
import {
  ANCHOR_AUTO_MAX,
  MIX_OPS_MAX,
  MixOpError,
  applyMixOp,
  applyMixOps,
  beatAt,
  coalesceKey,
  foldMixOps,
  newClipId,
  parseMixOps,
  type MixOp,
  type MixOpCode,
  type MixOpEnv,
} from '../shared/mixOps';
import {CLIP_ID_RE} from '../shared/projectAudio';

const S1 = 's000000000001'; // 2 s
const S2 = 's000000000002'; // 60 s
const S3 = 's000000000003'; // 0.005 s: shorter than the shortest clip
const K = (n: number) => `k${String(n).padStart(10, '0')}`;

/** Clip ids k0000000001, k0000000002 … and effect uids u1, u2 …, so a test can name what it made.
 * The stand-in chain cleaner keeps devices whose type starts with "t-" and drops the rest. */
const makeEnv = (over: Partial<MixOpEnv> = {}): MixOpEnv => {
  let clips = 0;
  let uids = 0;
  return {
    samples: new Map([
      [S1, {duration: 2}],
      [S2, {duration: 60}],
      [S3, {duration: 0.005}],
    ]),
    beatStarts: [0, 10, 25],
    newClipId: () => K(++clips),
    sanitizeChain: (items) => (items as Item[]).filter((d) => typeof (d as {type?: unknown}).type === 'string' && (d.type.startsWith('t-') || d.type === 'group')),
    newUid: () => `u${++uids}`,
    ...over,
  };
};

const run = (ops: MixOp[], mix: AudioMix = defaultMix(), env = makeEnv()) => applyMixOps(mix, ops, env);
/** The refusal of a list of operations. */
const refusal = (ops: MixOp[], mix: AudioMix = defaultMix(), env = makeEnv()): MixOpError => {
  try {
    applyMixOps(mix, ops, env);
  } catch (e) {
    assert.ok(e instanceof MixOpError, `expected a MixOpError, got ${String(e)}`);
    return e;
  }
  throw new assert.AssertionError({message: 'the operations were not refused'});
};
const clipOf = (mix: AudioMix, id: string): MixClip => findClip(mix, id)?.clip ?? assert.fail(`no clip ${id}`);
const dev = (uid: string, type = 't-gain'): Item => ({uid, type, on: true, collapsed: false, params: {}}) as unknown as Item;

/** A mix with background channels a2 and a3 and one 2 s clip on a2 at 12 s. */
const base = (): AudioMix => run([{op: 'channel.add'}, {op: 'channel.add'}, {op: 'clip.place', channel: 'a2', clip: {id: K(900), sample: S1, start: 12}}]).mix;

test('channels are added with the next id and removed with their clips', () => {
  const {mix, results} = run([{op: 'channel.add'}, {op: 'channel.add'}]);
  assert.deepEqual(results, [{channel: 'a2'}, {channel: 'a3'}]);
  assert.deepEqual(mix.channels.map((c) => c.id), ['a1', 'a2', 'a3']);
  assert.deepEqual(findChannel(mix, 'a3'), {id: 'a3', mute: false, gain: 1, fadeIn: 0, fadeOut: 0, fx: {devices: []}, clips: []});
  assert.equal(mix.nextChannel, 4);

  const removed = run([{op: 'channel.remove', channel: 'a2'}], base());
  assert.deepEqual(removed.results, [{channel: 'a2', removedClips: 1}]);
  assert.deepEqual(removed.mix.channels.map((c) => c.id), ['a1', 'a3']);
  assert.equal(findClip(removed.mix, K(900)), null);
  // The id of the removed channel is not given again.
  assert.deepEqual(run([{op: 'channel.add'}], removed.mix).results, [{channel: 'a4'}]);
  assert.equal(isAudioMix(removed.mix), true);
});

test('a channel is set field by field, and every number is put in range', () => {
  const {mix} = run([{op: 'channel.set', channel: 'a2', patch: {gain: 0.5}}, {op: 'channel.set', channel: 'a2', patch: {mute: true, fadeIn: 99, fadeOut: -3}}, {op: 'channel.set', channel: 'a1', patch: {gain: 7}}], base());
  assert.deepEqual({...findChannel(mix, 'a2'), clips: [], fx: null}, {id: 'a2', mute: true, gain: 0.5, fadeIn: 5, fadeOut: 0, fx: null, clips: []});
  assert.equal(findChannel(mix, 'a1')?.gain, 1);
  assert.equal(findChannel(mix, 'a3')?.gain, 1);
});

test('a placed clip plays the whole sample by default and lands on the sample grid', () => {
  const {mix, results} = run([{op: 'channel.add'}, {op: 'clip.place', channel: 'a2', clip: {sample: S1, start: 1.00001}}]);
  assert.deepEqual(results[1], {channel: 'a2', clip: K(1)});
  assert.deepEqual(clipOf(mix, K(1)), {id: K(1), sample: S1, start: 48000 / 48000, in: 0, out: 2, gain: 1, fadeIn: 0, fadeOut: 0, anchor: {beat: 0, offset: 1}});

  // A proposed id is kept; in, out, gain and fades are cut to what the sample allows.
  const cut = run([{op: 'clip.place', channel: 'a2', clip: {id: K(77), sample: S1, start: -4, in: -1, out: 9, gain: 99, fadeIn: 1.5, fadeOut: 1.5, anchor: null}}], mix).mix;
  assert.deepEqual(clipOf(cut, K(77)), {id: K(77), sample: S1, start: 0, in: 0, out: 2, gain: MIX_LIMITS.clipGain, fadeIn: 1.5, fadeOut: 0.5});
  // The shortest clip is 0.01 s, and a shorter sample plays whole.
  const tiny = run([{op: 'clip.place', channel: 'a2', clip: {sample: S1, start: 0, in: 1, out: 1.001, anchor: null}}, {op: 'clip.place', channel: 'a2', clip: {sample: S3, start: 0, in: 0.004, anchor: null}}], mix);
  assert.deepEqual([clipOf(tiny.mix, tiny.results[0].clip!).in, clipOf(tiny.mix, tiny.results[0].clip!).out], [1, 1.01]);
  assert.deepEqual([clipOf(tiny.mix, tiny.results[1].clip!).in, clipOf(tiny.mix, tiny.results[1].clip!).out], [0, 0.005]);
  // Clips of one channel may overlap.
  const twice = run([{op: 'clip.place', channel: 'a2', clip: {sample: S1, start: 1}}], mix).mix;
  assert.equal(findChannel(twice, 'a2')?.clips.length, 2);
  assert.equal(isAudioMix(twice), true);
});

test('$new is the channel the same request added', () => {
  const {mix, results} = run([{op: 'channel.add'}, {op: 'clip.place', channel: '$new', clip: {sample: S1, start: 0}}, {op: 'channel.add'}, {op: 'clip.place', channel: '$new', clip: {sample: S1, start: 0}}]);
  assert.deepEqual(results.map((r) => r.channel), ['a2', 'a2', 'a3', 'a3']);
  assert.deepEqual(mix.channels.map((c) => c.clips.length), [0, 1, 1]);
  assert.equal(refusal([{op: 'clip.place', channel: '$new', clip: {sample: S1, start: 0}}], base()).code, 'bad-op');
});

test('a clip is moved, trimmed, re-gained and sent to another channel', () => {
  let mix = run([{op: 'clip.set', clip: K(900), patch: {start: 3.5, gain: 0.5}}], base()).mix;
  assert.deepEqual([clipOf(mix, K(900)).start, clipOf(mix, K(900)).gain], [3.5, 0.5]);

  // Trimming: in and out stay inside the sample, at least 0.01 s apart, and the fades follow.
  mix = run([{op: 'clip.set', clip: K(900), patch: {fadeIn: 1, fadeOut: 1}}], mix).mix;
  mix = run([{op: 'clip.set', clip: K(900), patch: {in: 0.5, out: 1.25}}], mix).mix;
  assert.deepEqual(clipOf(mix, K(900)), {id: K(900), sample: S1, start: 3.5, in: 0.5, out: 1.25, gain: 0.5, fadeIn: 0.75, fadeOut: 0, anchor: {beat: 0, offset: 3.5}});
  mix = run([{op: 'clip.set', clip: K(900), patch: {in: 1.9999, out: 0}}], mix).mix;
  assert.deepEqual([clipOf(mix, K(900)).in, clipOf(mix, K(900)).out], [1.99, 2]);

  // Another channel: the clip leaves its lane and keeps its id.
  const moved = run([{op: 'clip.set', clip: K(900), patch: {channel: 'a3'}}], mix);
  assert.deepEqual(moved.results, [{channel: 'a3', clip: K(900)}]);
  assert.deepEqual(moved.mix.channels.map((c) => c.clips.length), [0, 0, 1]);

  // Another sample: the trim is cut to the new sample's length.
  mix = run([{op: 'clip.set', clip: K(900), patch: {in: 0, out: 2}}, {op: 'clip.set', clip: K(900), patch: {sample: S3}}], base()).mix;
  assert.deepEqual([clipOf(mix, K(900)).sample, clipOf(mix, K(900)).in, clipOf(mix, K(900)).out], [S3, 0, 0.005]);

  const gone = run([{op: 'clip.remove', clip: K(900)}], base());
  assert.deepEqual(gone.results, [{channel: 'a2', clip: K(900)}]);
  assert.equal(findClip(gone.mix, K(900)), null);
});

test('a short new clip follows the beat it starts in; a long one does not', () => {
  assert.deepEqual([beatAt([0, 10, 25], 0), beatAt([0, 10, 25], 9.999), beatAt([0, 10, 25], 10), beatAt([0, 10, 25], 400), beatAt([5, 10], 1)], [0, 0, 1, 2, 0]);

  const place = (clip: Partial<Omit<MixClip, 'anchor'>> & {anchor?: unknown}, env = makeEnv()) => {
    const out = run([{op: 'clip.place', channel: 'a2', clip: {sample: S1, start: 12, ...clip} as never}], base(), env);
    return clipOf(out.mix, out.results[0].clip!);
  };
  assert.deepEqual(place({}).anchor, {beat: 1, offset: 2});
  assert.deepEqual(place({start: 40}).anchor, {beat: 2, offset: 15});
  assert.deepEqual(place({anchor: 'auto'}).anchor, {beat: 1, offset: 2});
  // Up to the limit a clip follows its beat; a bed does not.
  assert.deepEqual(place({sample: S2, out: ANCHOR_AUTO_MAX}).anchor, {beat: 1, offset: 2});
  assert.equal(place({sample: S2, out: ANCHOR_AUTO_MAX + 0.01}).anchor, undefined);
  assert.equal(place({anchor: null}).anchor, undefined);
  // A named beat is followed whatever the length, and the offset may be negative.
  assert.deepEqual(place({sample: S2, anchor: {beat: 2}}).anchor, {beat: 2, offset: -13});
  // No timings: nothing to follow, and naming a beat is refused.
  assert.equal(place({}, makeEnv({beatStarts: null})).anchor, undefined);
  assert.equal(refusal([{op: 'clip.place', channel: 'a2', clip: {sample: S1, start: 1, anchor: {beat: 0}}}], base(), makeEnv({beatStarts: null})).code, 'no-beat');
  assert.equal(refusal([{op: 'clip.place', channel: 'a2', clip: {sample: S1, start: 1, anchor: {beat: 3}}}], base()).code, 'no-beat');
});

test('a moved clip is re-anchored to the beat it lands in', () => {
  const anchorAfter = (patch: MixOp & {op: 'clip.set'}, mix = base(), env = makeEnv()) => clipOf(run([patch], mix, env).mix, K(900)).anchor;
  assert.deepEqual(clipOf(base(), K(900)).anchor, {beat: 1, offset: 2});
  assert.deepEqual(anchorAfter({op: 'clip.set', clip: K(900), patch: {start: 26.5}}), {beat: 2, offset: 1.5});
  // What does not move the clip leaves the anchor alone.
  assert.deepEqual(anchorAfter({op: 'clip.set', clip: K(900), patch: {gain: 0.2}}), {beat: 1, offset: 2});
  assert.deepEqual(anchorAfter({op: 'clip.set', clip: K(900), patch: {start: 12}}), {beat: 1, offset: 2});
  assert.equal(anchorAfter({op: 'clip.set', clip: K(900), patch: {anchor: null}}), undefined);
  assert.deepEqual(anchorAfter({op: 'clip.set', clip: K(900), patch: {anchor: {beat: 0}}}), {beat: 0, offset: 12});
  assert.deepEqual(anchorAfter({op: 'clip.set', clip: K(900), patch: {start: 30, anchor: {beat: 1}}}), {beat: 1, offset: 20});

  // A clip without an anchor stays without one when it moves.
  const loose = run([{op: 'clip.set', clip: K(900), patch: {anchor: null}}], base()).mix;
  assert.equal(anchorAfter({op: 'clip.set', clip: K(900), patch: {start: 26}}, loose), undefined);
  // Without timings the beat is kept and the offset moves with the clip.
  assert.deepEqual(anchorAfter({op: 'clip.set', clip: K(900), patch: {start: 13.5}}, base(), makeEnv({beatStarts: null})), {beat: 1, offset: 3.5});
  // After a re-timing the same start is anchored against the new beat starts.
  assert.deepEqual(anchorAfter({op: 'clip.set', clip: K(900), patch: {start: 13}}, base(), makeEnv({beatStarts: [0, 12.5, 30]})), {beat: 1, offset: 0.5});
});

test('an effect chain is cleaned, limited, and keeps its uids apart from the other chains', () => {
  let mix = run([{op: 'fx.set', target: 'a2', devices: [dev('x1'), dev('x2', 'unknown'), dev('x3')]}], base()).mix;
  assert.deepEqual(findChannel(mix, 'a2')?.fx.devices.map((d) => d.uid), ['x1', 'x3']);

  // The same uids on another chain (a pasted chain) get fresh ones there.
  mix = run([{op: 'fx.set', target: 'master', devices: [dev('x1'), {type: 'group', uid: 'g1', name: 'Group', on: true, collapsed: false, devices: [dev('x3'), dev('x9')]} as unknown as Item]}], mix).mix;
  assert.deepEqual(mix.master.fx.devices.map((d) => d.uid), ['u1', 'g1']);
  assert.deepEqual((mix.master.fx.devices[1] as {devices: Item[]}).devices.map((d) => d.uid), ['u2', 'x9']);
  // Setting a chain again keeps its own uids.
  mix = run([{op: 'fx.set', target: 'a2', devices: [dev('x3'), dev('x1')]}], mix).mix;
  assert.deepEqual(findChannel(mix, 'a2')?.fx.devices.map((d) => d.uid), ['x3', 'x1']);
  assert.equal(isAudioMix(mix), true);

  const many = Array.from({length: MIX_LIMITS.devicesPerChain}, (_, i) => dev(`m${i}`));
  assert.equal(findChannel(run([{op: 'fx.set', target: 'a1', devices: many}], mix).mix, 'a1')?.fx.devices.length, MIX_LIMITS.devicesPerChain);
  assert.equal(refusal([{op: 'fx.set', target: 'a1', devices: [...many, dev('one-more')]}], mix).code, 'fx-limit');
  // Members of a group count.
  const grouped = [{type: 'group', uid: 'g', name: 'G', on: true, collapsed: false, devices: many} as unknown as Item, dev('one-more')];
  assert.equal(refusal([{op: 'fx.set', target: 'master', devices: grouped}], mix).code, 'fx-limit');
});

test('ducking and the picture fade are set field by field and clamped', () => {
  const {mix} = run([{op: 'duck.set', patch: {amount: 0.5}}, {op: 'duck.set', patch: {spectral: true, release: 99, curve: 'linear'}}, {op: 'video.set', patch: {fadeOut: 2}}, {op: 'video.set', patch: {fadeIn: 9}}]);
  assert.deepEqual(mix.duck, {amount: 0.5, threshold: -40, attack: 0.02, hold: 0.25, release: 5, curve: 'linear', spectral: true});
  assert.deepEqual(mix.v1, {fadeIn: 5, fadeOut: 2});
});

test('every refusal has its code and status, and names the operation that failed', () => {
  const full = (() => {
    let mix = defaultMix();
    for (let i = 0; i < MIX_LIMITS.backgrounds; i++) mix = run([{op: 'channel.add'}], mix).mix;
    return mix;
  })();
  const packed = (() => {
    const mix = base();
    const clips = Array.from({length: MIX_LIMITS.clipsPerChannel}, (_, i) => ({id: K(10000 + i), sample: S1, start: 0, in: 0, out: 2, gain: 1, fadeIn: 0, fadeOut: 0}));
    return {...mix, channels: mix.channels.map((c) => (c.id === 'a3' ? {...c, clips} : c))};
  })();
  const cases: [MixOpCode, number, MixOp, AudioMix?][] = [
    ['channel-limit', 409, {op: 'channel.add'}, full],
    ['no-channel', 404, {op: 'channel.remove', channel: 'a9'}],
    ['voice-channel', 409, {op: 'channel.remove', channel: 'a1'}],
    ['no-channel', 404, {op: 'channel.set', channel: 'a9', patch: {gain: 1}}],
    ['bad-op', 400, {op: 'channel.set', channel: 'a2', patch: {gain: NaN}}],
    ['bad-op', 400, {op: 'channel.set', channel: 'a2', patch: {mute: 'yes' as never}}],
    ['no-channel', 404, {op: 'fx.set', target: 'a9', devices: []}],
    ['bad-op', 400, {op: 'fx.set', target: 'a2', devices: 'none' as never}],
    ['no-channel', 404, {op: 'clip.place', channel: 'a9', clip: {sample: S1, start: 0}}],
    ['voice-channel', 409, {op: 'clip.place', channel: 'a1', clip: {sample: S1, start: 0}}],
    ['no-sample', 404, {op: 'clip.place', channel: 'a2', clip: {sample: 's00000000ffff', start: 0}}],
    ['clip-limit', 409, {op: 'clip.place', channel: 'a3', clip: {sample: S1, start: 0}}, packed],
    ['clip-exists', 409, {op: 'clip.place', channel: 'a2', clip: {id: K(900), sample: S1, start: 0}}],
    ['bad-op', 400, {op: 'clip.place', channel: 'a2', clip: {id: 'c-19', sample: S1, start: 0}}],
    ['bad-op', 400, {op: 'clip.place', channel: 'a2', clip: {sample: S1, start: Infinity}}],
    ['no-clip', 404, {op: 'clip.set', clip: K(1), patch: {gain: 1}}],
    ['no-channel', 404, {op: 'clip.set', clip: K(900), patch: {channel: 'a9'}}],
    ['voice-channel', 409, {op: 'clip.set', clip: K(900), patch: {channel: 'a1'}}],
    ['clip-limit', 409, {op: 'clip.set', clip: K(900), patch: {channel: 'a3'}}, packed],
    ['no-sample', 404, {op: 'clip.set', clip: K(900), patch: {sample: 's00000000ffff'}}],
    ['no-beat', 400, {op: 'clip.set', clip: K(900), patch: {anchor: {beat: 99}}}],
    ['bad-op', 400, {op: 'clip.set', clip: K(900), patch: {start: NaN}}],
    ['no-clip', 404, {op: 'clip.remove', clip: K(1)}],
    ['bad-op', 400, {op: 'duck.set', patch: {amount: '1' as never}}],
    ['bad-op', 400, {op: 'duck.set', patch: {curve: 'cubic' as never}}],
    ['bad-op', 400, {op: 'video.set', patch: {fadeIn: null as never}}],
    ['bad-op', 400, {op: 'explode'} as never],
  ];
  const ok: MixOp = {op: 'duck.set', patch: {amount: 0.3}};
  for (const [code, status, op, mix] of cases) {
    const start = mix ?? base();
    const before = JSON.stringify(start);
    const e = refusal([ok, ok, op], start);
    assert.equal(e.code, code, JSON.stringify(op));
    assert.equal(e.status, status, JSON.stringify(op));
    assert.equal(e.index, 2, JSON.stringify(op));
    assert.match(e.message, /^op 2: /);
    assert.equal(JSON.stringify(start), before, 'a refused request leaves the mix it was given untouched');
  }
  // One operation on its own is not numbered.
  assert.equal(refusal([{op: 'channel.remove', channel: 'a1'}]).message, 'the voiceover channel cannot be deleted');
});

test('an applied operation never changes the mix it was given', () => {
  const ops: MixOp[] = [
    {op: 'channel.add'},
    {op: 'channel.remove', channel: 'a3'},
    {op: 'channel.set', channel: 'a2', patch: {gain: 0.1, mute: true}},
    {op: 'fx.set', target: 'a2', devices: [dev('x1')]},
    {op: 'fx.set', target: 'master', devices: [dev('x2')]},
    {op: 'clip.place', channel: 'a2', clip: {sample: S2, start: 3}},
    {op: 'clip.set', clip: K(900), patch: {start: 1, channel: 'a3'}},
    {op: 'clip.remove', clip: K(900)},
    {op: 'duck.set', patch: {amount: 1}},
    {op: 'video.set', patch: {fadeIn: 1}},
  ];
  for (const op of ops) {
    const mix = base();
    Object.freeze(mix);
    for (const ch of mix.channels) {
      Object.freeze(ch);
      Object.freeze(ch.clips);
      Object.freeze(ch.fx);
      for (const c of ch.clips) Object.freeze(c);
    }
    const before = JSON.stringify(mix);
    const out = applyMixOp(mix, op, makeEnv());
    assert.equal(JSON.stringify(mix), before, op.op);
    assert.notEqual(JSON.stringify(out.mix), before, `${op.op} changed nothing`);
    assert.equal(isAudioMix(out.mix), true, op.op);
  }
});

test('operations still on their way fold over a changed mix; only those that no longer apply drop out', () => {
  const pending: MixOp[] = [
    {op: 'channel.set', channel: 'a2', patch: {gain: 0.5}},
    {op: 'clip.set', clip: K(900), patch: {start: 1}},
    {op: 'channel.add'},
    {op: 'clip.place', channel: '$new', clip: {id: K(5), sample: S1, start: 2}},
    {op: 'duck.set', patch: {amount: 0.4}},
  ];
  const all = foldMixOps(base(), pending, makeEnv());
  assert.deepEqual(all.dropped, []);
  assert.equal(clipOf(all.mix, K(900)).start, 1);
  assert.equal(findClip(all.mix, K(5))?.channel.id, 'a4');

  // Someone else removed a2 (and its clip) meanwhile: the two operations on it drop out.
  const other = run([{op: 'channel.remove', channel: 'a2'}], base()).mix;
  const some = foldMixOps(other, pending, makeEnv());
  assert.deepEqual(some.dropped, [0, 1]);
  assert.equal(some.mix.duck.amount, 0.4);
  assert.equal(findClip(some.mix, K(5))?.channel.id, 'a4');
  assert.equal(isAudioMix(some.mix), true);
});

test('a request body is read strictly', () => {
  const good = {
    ops: [
      {op: 'channel.add'},
      {op: 'channel.remove', channel: 'a2'},
      {op: 'channel.set', channel: 'a2', patch: {gain: 0.5, mute: false, extra: 1}},
      {op: 'fx.set', target: 'master', devices: []},
      {op: 'clip.place', channel: '$new', clip: {sample: S1, start: 1, anchor: {beat: 2, more: true}}},
      {op: 'clip.place', channel: 'a2', clip: {id: K(1), sample: S1, start: 1, in: 0, out: 1, gain: 1, fadeIn: 0, fadeOut: 0, anchor: null}},
      {op: 'clip.set', clip: K(1), patch: {channel: 'a3', start: 2, anchor: null}},
      {op: 'clip.remove', clip: K(1)},
      {op: 'duck.set', patch: {amount: 0.5, curve: 'linear', spectral: true}},
      {op: 'video.set', patch: {fadeIn: 1}},
    ],
  };
  const ops = parseMixOps(good);
  assert.equal(ops.length, 10);
  // Only what an operation has is kept, and an absent field stays absent.
  assert.deepEqual(ops[2], {op: 'channel.set', channel: 'a2', patch: {gain: 0.5, mute: false}});
  assert.deepEqual(ops[4], {op: 'clip.place', channel: '$new', clip: {sample: S1, start: 1, anchor: {beat: 2}}});
  assert.deepEqual(ops[6], {op: 'clip.set', clip: K(1), patch: {channel: 'a3', start: 2, anchor: null}});
  assert.deepEqual(ops[9], {op: 'video.set', patch: {fadeIn: 1}});

  const bad: unknown[] = [
    undefined,
    {},
    {ops: []},
    {ops: 'channel.add'},
    {ops: Array.from({length: MIX_OPS_MAX + 1}, () => ({op: 'channel.add'}))},
    {ops: [null]},
    {ops: [{op: 'channel.remove'}]},
    {ops: [{op: 'channel.remove', channel: 'master'}]},
    {ops: [{op: 'channel.set', channel: 'a2'}]},
    {ops: [{op: 'channel.set', channel: 'a2', patch: {gain: '1'}}]},
    {ops: [{op: 'fx.set', target: 'a2'}]},
    {ops: [{op: 'fx.set', target: '$new', devices: []}]},
    {ops: [{op: 'clip.place', channel: 'a2'}]},
    {ops: [{op: 'clip.place', channel: 'a2', clip: {sample: 'audio/sfx/door.wav', start: 0}}]},
    {ops: [{op: 'clip.place', channel: 'a2', clip: {sample: S1}}]},
    {ops: [{op: 'clip.place', channel: 'a2', clip: {sample: S1, start: 0, anchor: 'beat'}}]},
    {ops: [{op: 'clip.set', clip: 'c-19', patch: {}}]},
    {ops: [{op: 'clip.set', clip: K(1), patch: {channel: '$new'}}]},
    {ops: [{op: 'clip.remove'}]},
    {ops: [{op: 'duck.set', patch: {spectral: 1}}]},
    {ops: [{op: 'video.set'}]},
    {ops: [{op: 'mix.replace', mix: {}}]},
  ];
  for (const body of bad) assert.throws(() => parseMixOps(body), {code: 'bad-op', status: 400}, JSON.stringify(body)?.slice(0, 80));
  assert.throws(() => parseMixOps({ops: [good.ops[0], {op: 'clip.remove'}]}), {message: 'op 1: clip must be a clip id', index: 1});
});

test('clip ids are made in the stored format, and dragged controls coalesce by what they set', () => {
  const ids = new Set(Array.from({length: 200}, () => newClipId()));
  assert.equal(ids.size, 200);
  for (const id of ids) assert.match(id, CLIP_ID_RE);

  assert.equal(coalesceKey({op: 'channel.set', channel: 'a2', patch: {gain: 0.1}}), coalesceKey({op: 'channel.set', channel: 'a2', patch: {gain: 0.9}}));
  assert.notEqual(coalesceKey({op: 'channel.set', channel: 'a2', patch: {gain: 0.1}}), coalesceKey({op: 'channel.set', channel: 'a2', patch: {mute: true}}));
  assert.notEqual(coalesceKey({op: 'channel.set', channel: 'a2', patch: {gain: 0.1}}), coalesceKey({op: 'channel.set', channel: 'a3', patch: {gain: 0.1}}));
  assert.equal(coalesceKey({op: 'clip.set', clip: K(1), patch: {start: 1}}), coalesceKey({op: 'clip.set', clip: K(1), patch: {start: 2}}));
  assert.equal(coalesceKey({op: 'fx.set', target: 'master', devices: []}), 'fx.set:master');
  assert.equal(coalesceKey({op: 'channel.add'}), null);
  assert.equal(coalesceKey({op: 'clip.remove', clip: K(1)}), null);
});
