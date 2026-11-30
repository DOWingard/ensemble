import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// The page imports the effects package as ../fx/<file> (served at /fx/); under Node that path is
// the package's source folder beside this one.
const PAGE_FX = new URL('../public/fx/', import.meta.url).href;
const FX_SRC = new URL('../../fx/src/', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if ((specifier.startsWith('.') || specifier.startsWith('/')) && context.parentURL) {
      const url = new URL(specifier, context.parentURL).href;
      if (url.startsWith(PAGE_FX)) return { url: FX_SRC + url.slice(PAGE_FX.length), shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const A = await import('../public/js/automix.js');
const { LoudnessMeter } = await import('../../fx/src/loudness.js');
const { OfflineStrip } = await import('../../fx/src/offline.js');
const { DEVICES } = await import('../../fx/src/devices.js');

const SR = 48000;
const near = (a, b, eps, what = '') => assert.ok(Math.abs(a - b) <= eps, `${what} ${a} is not within ${eps} of ${b}`);

/** A sine of `seconds` at `amp` (peak), mono unless `right` gives the other side's amplitude. */
function sine(seconds, amp, { freq = 997, right } = {}) {
  const n = Math.round(seconds * SR);
  const l = new Float32Array(n);
  for (let i = 0; i < n; i++) l[i] = amp * Math.sin((2 * Math.PI * freq * i) / SR);
  if (right === undefined) return { channels: [l] };
  const r = new Float32Array(n);
  for (let i = 0; i < n; i++) r[i] = right * Math.sin((2 * Math.PI * freq * i) / SR);
  return { channels: [l, r] };
}

const track = (id, devices = [], gain = 1) => ({ id, name: id, muted: false, gain, fx: { devices } });
const clip = (trackId, file, start, dur, offset = 0) => ({ id: `${trackId}-${start}`, trackId, start, segs: [{ file, offset, dur }] });
const sourceOf = (files) => (file) => files[file] ?? null;
/** Runs without waiting: the tests do not need the page to breathe. */
const fast = { pause: () => Promise.resolve(), now: () => 0 };
const run = (o) => A.runAutomix({ Meter: LoudnessMeter, Strip: OfflineStrip, sampleRate: SR, ...fast, ...o });
const level = (res, id) => res.levels.find((x) => x.id === id).lufs;

/** A meter that keeps what it is given: the samples of each region, in order. */
function recordingMeter() {
  const regions = [[]];
  let finished = false;
  class Meter {
    push(l, r, n) {
      assert.equal(finished, false, 'no push after finish');
      const cur = regions[regions.length - 1];
      for (let i = 0; i < n; i++) cur.push([l[i], r[i]]);
    }
    gap() {
      if (regions[regions.length - 1].length) regions.push([]);
    }
    finish() {
      finished = true;
      return { integrated: -20, blocks: 10 };
    }
  }
  return { Meter, regions };
}

/** A chain that only delays by `k` frames, with the offline strip's interface. */
function delayStrip(k, seen = []) {
  return class {
    constructor(items) {
      seen.push(items);
      this.delay = k;
      this.l = new Float32Array(k);
      this.r = new Float32Array(k);
      this.p = 0;
    }
    process(inL, inR, outL, outR, n, pre) {
      for (let i = 0; i < n; i++) {
        if (k === 0) {
          outL[i] = inL[i];
          outR[i] = inR[i];
        } else {
          const l = this.l[this.p];
          const r = this.r[this.p];
          this.l[this.p] = inL[i];
          this.r[this.p] = inR[i];
          outL[i] = l;
          outR[i] = r;
          if (++this.p === k) this.p = 0;
        }
      }
      // The pre-fader tap: what the meter must be given. The output itself carries the fader.
      pre.l.set(outL.subarray(0, n));
      pre.r.set(outR.subarray(0, n));
      outL.fill(0, 0, n);
      outR.fill(0, 0, n);
      return 0;
    }
  };
}

// ---------------------------------------------------------------- regions and plan

test('intervalsOf joins clips that touch and keeps real gaps apart', () => {
  // Binary fractions, so the ends compare exactly. 1/1024 s is under the joining distance.
  const clips = [clip('a', 'x.wav', 5, 1), clip('a', 'x.wav', 0, 2), clip('a', 'x.wav', 2, 1), clip('a', 'x.wav', 3 + 1 / 1024, 1), clip('a', 'x.wav', 4.5, 0.25)];
  assert.ok(1 / 1024 < A.JOIN_GAP);
  assert.deepEqual(A.intervalsOf(clips), [
    { a: 0, b: 4 + 1 / 1024 },
    { a: 4.5, b: 4.75 },
    { a: 5, b: 6 },
  ]);
  assert.deepEqual(A.intervalsOf([]), []);
  // A spliced clip is as long as its segments together.
  assert.deepEqual(A.intervalsOf([{ id: 's', trackId: 'a', start: 1, segs: [{ file: 'x.wav', offset: 0, dur: 1 }, { file: 'y.wav', offset: 2, dur: 0.5 }] }]), [{ a: 1, b: 2.5 }]);
});

test('planOf: pre-FX processes only the regions; post-FX runs the chain through capped silence between them', () => {
  const intervals = [{ a: 0, b: 1 }, { a: 2, b: 3 }, { a: 60, b: 61 }];
  const pre = A.planOf(intervals, { post: false, sampleRate: SR });
  assert.deepEqual(pre.parts, [
    { kind: 'sound', from: 0, frames: SR },
    { kind: 'sound', from: 2 * SR, frames: SR },
    { kind: 'sound', from: 60 * SR, frames: SR },
  ]);
  assert.equal(pre.frames, 3 * SR);
  assert.equal(pre.measured, 3 * SR);
  const post = A.planOf(intervals, { post: true, sampleRate: SR });
  assert.deepEqual(post.parts.map((p) => [p.kind, p.frames]), [
    ['sound', SR],
    ['silence', SR],
    ['sound', SR],
    ['silence', A.SILENCE_RUN * SR],
    ['sound', SR],
  ]);
  assert.equal(post.measured, 3 * SR, 'silence is processed, never measured');
  assert.equal(post.frames, (3 + 1 + A.SILENCE_RUN) * SR);
});

// ---------------------------------------------------------------- gains

test('gainsFrom levels every measured channel to the quietest; no fader goes above 0 dB', () => {
  const g = A.gainsFrom(
    [
      { id: 'a', lufs: -17.24 },
      { id: 'b', lufs: -23.4 },
      { id: 'c', lufs: -11.7 },
      { id: 'd', lufs: null, reason: 'no clips' },
    ],
    new Map([['a', 1], ['b', 1], ['c', 1], ['d', 0.5]]),
  );
  assert.equal(g.target, -23.4);
  assert.deepEqual(g.measured, ['a', 'b', 'c']);
  assert.deepEqual(g.skipped, [{ id: 'd', reason: 'no clips' }]);
  assert.equal(g.gains.get('a').db, -6.2, 'rounded to a tenth');
  assert.equal(g.gains.get('b').db, 0);
  assert.equal(g.gains.get('b').gain, 1, 'the quietest channel sits at exactly 0 dB');
  assert.equal(g.gains.get('c').db, -11.7);
  near(g.gains.get('a').gain, 10 ** (-6.2 / 20), 1e-12);
  assert.equal(g.gains.has('d'), false, 'a skipped channel keeps its fader');
  assert.equal(g.level, false);
  for (const { db, gain } of g.gains.values()) assert.ok(db <= 0 && gain <= 1);
});

test('gainsFrom: ties at the minimum all stay at 0 dB, and a -0 never appears', () => {
  const g = A.gainsFrom([{ id: 'a', lufs: -20 }, { id: 'b', lufs: -20 }, { id: 'c', lufs: -19.98 }], new Map());
  assert.deepEqual([...g.gains.values()].map((x) => x.db), [0, 0, 0]);
  assert.ok([...g.gains.values()].every((x) => Object.is(x.db, 0) && x.gain === 1));
});

test('gainsFrom: fewer than two measured channels change nothing', () => {
  const one = A.gainsFrom([{ id: 'a', lufs: -20 }, { id: 'b', lufs: null, reason: 'no sound' }], new Map([['a', 0.5]]));
  assert.equal(one.gains.size, 0);
  assert.equal(one.target, null);
  assert.deepEqual(one.measured, ['a']);
  assert.deepEqual(one.skipped, [{ id: 'b', reason: 'no sound' }]);
  const none = A.gainsFrom([{ id: 'a', lufs: null }], new Map());
  assert.equal(none.gains.size, 0);
  assert.deepEqual(none.skipped, [{ id: 'a', reason: 'no sound' }]);
});

test('gainsFrom: `level` says the faders already sit where Automix would put them', () => {
  const levels = [{ id: 'a', lufs: -14 }, { id: 'b', lufs: -20 }];
  const at = (a, b) => A.gainsFrom(levels, new Map([['a', a], ['b', b]])).level;
  assert.equal(at(10 ** (-6 / 20), 1), true);
  assert.equal(at(10 ** (-6.1 / 20), 1), false, 'a tenth of a dB off is a move');
  assert.equal(at(1, 1), false);
  assert.equal(at(10 ** (-6 / 20), 0), false, 'a fader at minus infinity is moved');
});

// ---------------------------------------------------------------- what reaches the meter

test('only the clips reach the meter: regions back to back, a gap() between them, never a zero of empty space', async () => {
  const files = { 'one.wav': { channels: [new Float32Array(SR).fill(0.5)] } };
  const { Meter, regions } = recordingMeter();
  // 0.25 s at 1 s, then nothing for a minute, then 0.5 s.
  const clips = [clip('a', 'one.wav', 1, 0.25), clip('a', 'one.wav', 61.25, 0.5)];
  await A.runAutomix({ tracks: [track('a')], clips, post: false, source: sourceOf(files), Meter, Strip: OfflineStrip, sampleRate: SR, ...fast });
  assert.deepEqual(regions.map((r) => r.length), [0.25 * SR, 0.5 * SR]);
  const fade = Math.round(A.SEGMENT_FADE * SR);
  const first = regions[0];
  // The 3 ms ramps of each segment, as the engine plays them; full level in between.
  assert.equal(first[0][0], 0);
  near(first[fade / 2][0], 0.25, 1e-6);
  assert.equal(first[fade][0], 0.5);
  assert.equal(first[first.length - fade][0], 0.5);
  near(first[first.length - 1][0], 0.5 / fade, 1e-6);
  assert.ok(first.slice(fade, first.length - fade).every(([l, r]) => l === 0.5 && r === 0.5), 'a mono sample plays on both sides');
});

test('a chain`s delay is removed: the meter gets the region itself, not the delay`s silence, and its tail is not lost', async () => {
  const ramp = new Float32Array(2 * SR);
  for (let i = 0; i < ramp.length; i++) ramp[i] = (i % 1000) / 1000;
  const files = { 'ramp.wav': { channels: [ramp] } };
  const clips = [clip('a', 'ramp.wav', 0.5, 1), clip('a', 'ramp.wav', 3, 0.5, 1)];
  const plain = recordingMeter();
  await A.runAutomix({ tracks: [track('a')], clips, post: false, source: sourceOf(files), Meter: plain.Meter, Strip: OfflineStrip, sampleRate: SR, ...fast });
  for (const k of [0, 240, 20000]) {
    const delayed = recordingMeter();
    const seen = [];
    const devices = [{ uid: 'x', type: 'gate', on: true, collapsed: false, params: {} }];
    await A.runAutomix({ tracks: [track('a', devices)], clips, post: true, source: sourceOf(files), Meter: delayed.Meter, Strip: delayStrip(k, seen), sampleRate: SR, ...fast });
    assert.deepEqual(seen, [devices], 'the channel`s own chain is what runs');
    assert.deepEqual(delayed.regions.map((r) => r.length), plain.regions.map((r) => r.length), `delay ${k}`);
    assert.deepEqual(delayed.regions, plain.regions, `delay ${k}: sample for sample what pre-FX measures`);
  }
});

test('stereo samples keep their sides; a segment starts at its offset in the sample', async () => {
  const l = new Float32Array(SR).map((_, i) => i);
  const r = new Float32Array(SR).map((_, i) => -i);
  const { Meter, regions } = recordingMeter();
  await A.runAutomix({ tracks: [track('a')], clips: [clip('a', 's.wav', 2, 0.5, 0.25)], post: false, source: sourceOf({ 's.wav': { channels: [l, r] } }), Meter, Strip: OfflineStrip, sampleRate: SR, ...fast });
  const mid = regions[0][1000];
  assert.deepEqual(mid, [0.25 * SR + 1000, -(0.25 * SR + 1000)]);
});

// ---------------------------------------------------------------- known loudness

test('two tones 6.02 dB apart: the louder channel comes down 6.0 dB, the quieter stays at 0 dB', async () => {
  // A 997 Hz sine of peak A on both sides reads 20·log10(A) LUFS.
  const files = { 'loud.wav': sine(4, 0.5), 'quiet.wav': sine(4, 0.25) };
  const res = await run({
    tracks: [track('t1'), track('t2'), track('t3')],
    clips: [clip('t1', 'loud.wav', 0, 4), clip('t2', 'quiet.wav', 1, 4)],
    post: false,
    source: sourceOf(files),
  });
  assert.equal(res.cancelled, false);
  near(level(res, 't1'), 20 * Math.log10(0.5), 0.05, 't1');
  near(level(res, 't2'), 20 * Math.log10(0.25), 0.05, 't2');
  near(res.target, -12.04, 0.05);
  assert.equal(res.gains.get('t1').db, -6);
  assert.equal(res.gains.get('t2').db, 0);
  assert.equal(res.gains.get('t2').gain, 1);
  assert.deepEqual(res.measured, ['t1', 't2']);
  assert.deepEqual(res.skipped, [{ id: 't3', reason: 'no clips' }]);
  assert.equal(res.level, false);
});

test('empty space does not count: short clips far apart read like one long clip of the same level', async () => {
  const files = { 'tone.wav': sine(10, 0.3) };
  const short = Array.from({ length: 10 }, (_, i) => clip('short', 'tone.wav', 3 + i * 7, 1));
  const half = Array.from({ length: 20 }, (_, i) => clip('half', 'tone.wav', i * 30, 0.5));
  const res = await run({
    tracks: [track('long'), track('short'), track('half')],
    clips: [clip('long', 'tone.wav', 0, 10), ...short, ...half],
    post: false,
    source: sourceOf(files),
  });
  near(level(res, 'long'), 20 * Math.log10(0.3), 0.05, 'long');
  near(level(res, 'short'), level(res, 'long'), 0.05, 'ten 1 s clips');
  // Half-second clips lose a little to their own 3 ms ramps, nothing to the space around them.
  near(level(res, 'half'), level(res, 'long'), 0.1, 'twenty 0.5 s clips');
  assert.equal(res.level, true, 'equal levels: no fader would move');
  assert.deepEqual([...res.gains.values()].map((g) => g.db), [0, 0, 0]);
});

test('the fader is not part of the measurement, and mute is not a fader', async () => {
  const files = { 'a.wav': sine(3, 0.5), 'b.wav': sine(3, 0.25) };
  const clips = [clip('t1', 'a.wav', 0, 3), clip('t2', 'b.wav', 0, 3)];
  const base = await run({ tracks: [track('t1'), track('t2')], clips, post: true, source: sourceOf(files) });
  const moved = await run({ tracks: [track('t1', [], 0.1), { ...track('t2', [], 0), muted: true }], clips, post: true, source: sourceOf(files) });
  assert.equal(level(moved, 't1'), level(base, 't1'));
  assert.equal(level(moved, 't2'), level(base, 't2'));
  assert.equal(moved.gains.get('t1').db, -6);
  assert.equal(moved.gains.get('t2').db, 0, 'a muted channel at minus infinity is measured and set like any other');
});

test('post-FX equals pre-FX on channels without effects, and on chains that are switched off', async () => {
  const files = { 'a.wav': sine(3, 0.4, { right: 0.2 }), 'b.wav': sine(2, 0.1) };
  const clips = [clip('t1', 'a.wav', 0, 3), clip('t1', 'a.wav', 9, 2), clip('t2', 'b.wav', 0, 2)];
  const off = [{ uid: 'g1', type: 'limiter', on: false, collapsed: false, params: { ...DEVICES.limiter.defaultParams(), gain: 12 } }];
  const pre = await run({ tracks: [track('t1'), track('t2', off)], clips, post: false, source: sourceOf(files) });
  const post = await run({ tracks: [track('t1'), track('t2', off)], clips, post: true, source: sourceOf(files) });
  assert.equal(level(post, 't1'), level(pre, 't1'));
  assert.equal(level(post, 't2'), level(pre, 't2'));
  assert.deepEqual([...post.gains], [...pre.gains]);
});

test('post-FX measures after the channel`s effects: 6 dB of gain in a chain is 6 dB more level', async () => {
  const files = { 'quiet.wav': sine(4, 0.2), 'ref.wav': sine(4, 0.4) };
  // A look-ahead limiter far below its ceiling: plain gain, delayed by its look-ahead.
  const boost = [{ uid: 'lim', type: 'limiter', on: true, collapsed: false, params: { ...DEVICES.limiter.defaultParams(), gain: 6, ceiling: 0, lookahead: 5 } }];
  const tracks = [track('boosted', boost), track('ref')];
  const clips = [clip('boosted', 'quiet.wav', 0, 2), clip('boosted', 'quiet.wav', 5, 2), clip('ref', 'ref.wav', 0, 4)];
  const pre = await run({ tracks, clips, post: false, source: sourceOf(files) });
  const post = await run({ tracks, clips, post: true, source: sourceOf(files) });
  near(level(pre, 'boosted'), 20 * Math.log10(0.2), 0.05, 'pre');
  near(level(post, 'boosted') - level(pre, 'boosted'), 6, 0.05, 'the chain`s gain');
  assert.equal(level(post, 'ref'), level(pre, 'ref'));
  // Before the effects the boosted channel is the quiet one; after them the two are level.
  assert.equal(pre.gains.get('ref').db, -6);
  assert.equal(pre.gains.get('boosted').db, 0);
  assert.equal(post.gains.get('ref').db, 0);
  assert.equal(post.gains.get('boosted').db, 0);
  assert.equal(post.level, true);
});

test('channels without a measurable level are skipped with the reason, and keep their faders', async () => {
  const files = { 'tone.wav': sine(3, 0.5), 'silence.wav': { channels: [new Float32Array(3 * SR)] }, 'blip.wav': sine(0.2, 0.5) };
  const res = await run({
    tracks: [track('tone'), track('empty'), track('silent'), track('blip'), track('gone')],
    clips: [clip('tone', 'tone.wav', 0, 3), clip('silent', 'silence.wav', 0, 3), clip('blip', 'blip.wav', 0, 0.2), clip('gone', 'missing.wav', 0, 2)],
    post: true,
    source: sourceOf(files),
  });
  assert.deepEqual(res.measured, ['tone']);
  assert.deepEqual(res.skipped, [
    { id: 'empty', reason: 'no clips' },
    { id: 'silent', reason: 'no sound' },
    { id: 'blip', reason: 'under 0.4 s of sound' },
    { id: 'gone', reason: 'samples missing' },
  ]);
  assert.equal(res.gains.size, 0, 'one measured channel is not enough to level');
  assert.equal(res.target, null);
});

// ---------------------------------------------------------------- progress and cancelling

test('progress rises to 1 and names the channel being measured', async () => {
  const files = { 'tone.wav': sine(5, 0.3) };
  const seen = [];
  let t = 0;
  await run({
    tracks: [track('a'), track('b'), track('c')],
    clips: [clip('a', 'tone.wav', 0, 5), clip('c', 'tone.wav', 2, 3)],
    post: false,
    source: sourceOf(files),
    now: () => (t += 100),
    onProgress: (p) => seen.push([p.fraction, p.track.id, p.index, p.count]),
  });
  assert.ok(seen.length > 4);
  assert.deepEqual(seen[0], [0, 'a', 1, 2]);
  assert.deepEqual(seen.at(-1), [1, 'c', 2, 2]);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i][0] >= seen[i - 1][0], 'never goes back');
  assert.ok(seen.some(([f, id]) => id === 'a' && f > 0 && f < 1));
});

test('an abort stops the measurement between blocks and nothing is levelled', async () => {
  const files = { 'tone.wav': sine(5, 0.3) };
  const controller = new AbortController();
  let pauses = 0;
  let t = 0;
  const res = await run({
    tracks: [track('a'), track('b')],
    clips: [clip('a', 'tone.wav', 0, 5), clip('b', 'tone.wav', 0, 5)],
    post: true,
    source: sourceOf(files),
    signal: controller.signal,
    now: () => (t += 100),
    pause: async () => {
      if (++pauses === 3) controller.abort();
    },
  });
  assert.equal(res.cancelled, true);
  assert.equal(pauses, 3, 'stopped at the next block');
  assert.equal(res.gains.size, 0);
  assert.deepEqual(res.levels, []);
});
