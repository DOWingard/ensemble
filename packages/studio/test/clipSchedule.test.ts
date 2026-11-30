// The page's mix timing without a browser: where the clips of a mix plan start on the AudioContext
// clock, how their gain and the channel faders are written as automation, that every strip meets
// the voiceover on the same timeline frame for any effect latencies the plan reports, and how the
// chunk cache sizes itself and keeps what is about to play. The AudioContext is a recording stand-in.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Device} from '@ensemble/fx';
import type {AudioMix, MixChannel} from '../shared/audioMix';
import type {PlanClip, PlanStrip} from '../shared/mixPlan';
import {env} from './clientEnv';

const cp = await import('../client/components/Viewer/clipPlayer');
const {PCM_CHUNK, clipGainAt, planMix, stripGainAt} = await import('../shared/mixPlan');
const {defaultMix, newChannel} = await import('../shared/audioMix');
const {RATE, LATE_S, ctxTime, frameAt, onGrid, anchorOf, driftOf, alignmentOf, pageLatency, pieceStart, piecesDue, clipGainPoints, fadeInAt, fadeOutAt, faderPoints, applyPoints, chunksDue, chunkBudget, chunkBytes, CACHE_MIN_BYTES, ChunkCache, ClipPlayer} = cp;

// ---------------------------------------------------------------- stand-ins

type Ev = ['set' | 'ramp' | 'cancel', number, number];
class FakeParam {
  value = 1;
  events: Ev[] = [];
  setValueAtTime(v: number, t: number) {
    this.events.push(['set', v, t]);
  }
  linearRampToValueAtTime(v: number, t: number) {
    this.events.push(['ramp', v, t]);
  }
  cancelScheduledValues(t: number) {
    this.events.push(['cancel', 0, t]);
  }
}
class FakeNode {
  gain = new FakeParam();
  connect<T>(n: T) {
    return n;
  }
  disconnect() {}
}
class FakeSource extends FakeNode {
  buffer: {length: number} | null = null;
  started: [number, number, number] | null = null;
  stopped: number | null = null;
  onended: (() => void) | null = null;
  start(when: number, offset: number, dur: number) {
    this.started = [when, offset, dur];
  }
  stop(t: number) {
    this.stopped = t;
  }
}
const fakeCtx = () => {
  const sources: FakeSource[] = [];
  const gains: FakeNode[] = [];
  const ctx = {
    currentTime: 0,
    sampleRate: RATE,
    createGain: () => {
      const g = new FakeNode();
      gains.push(g);
      return g;
    },
    createBufferSource: () => {
      const s = new FakeSource();
      sources.push(s);
      return s;
    },
  };
  return {ctx, sources, gains};
};
const fakeBuffer = (channels: number, length = PCM_CHUNK) => ({length, numberOfChannels: channels, sampleRate: RATE, duration: length / RATE}) as unknown as AudioBuffer;
const tick = () => new Promise((r) => setTimeout(r, 0));

/** The value automation points give at frame k: a ramp runs from the point before; a step jumps. */
const evalPoints = (points: {k: number; v: number; step?: boolean}[], k: number): number => {
  let prev = points[0];
  if (k <= prev.k) return prev.v;
  for (const p of points.slice(1)) {
    if (k < p.k) return p.step ? prev.v : prev.v + ((p.v - prev.v) * (k - prev.k)) / (p.k - prev.k);
    prev = p;
  }
  return prev.v;
};

const clip = (patch: Partial<PlanClip> = {}): PlanClip => ({id: 'k0000000001', sample: 's000000000001', hash: '00000000000000aa', channels: 2, start: 48000, in: 0, len: 96000, gain: 1, fi: 0, fo: 0, ...patch});
const strip = (clips: PlanClip[], patch: Partial<PlanStrip> = {}): PlanStrip => ({id: 'a2', devices: [], latency: 0, gain: 1, mute: false, Fi: 0, Fo: 0, clips, ...patch});

// ---------------------------------------------------------------- the clock

test('timeline frames and ctx times convert both ways on the voiceover clock', () => {
  const c = {anchor: 12.5, offsetSec: 3};
  assert.equal(ctxTime(c, 0), 9.5);
  assert.equal(ctxTime(c, 48000), 10.5);
  assert.equal(frameAt(c, ctxTime(c, 123457)), 123457);
  assert.equal(onGrid(1 + 0.4 / RATE), 1);
  assert.equal(onGrid(1 + 0.6 / RATE), 1 + 1 / RATE);
});

test('an anchor needs two readings far enough apart that advance together', () => {
  assert.equal(anchorOf(null, {ctx: 1, video: 0}), null);
  assert.equal(anchorOf({ctx: 1, video: 0}, {ctx: 1.02, video: 0.02}), null, 'too close together');
  assert.equal(anchorOf({ctx: 1, video: 0}, {ctx: 1.05, video: 0}), null, 'the video stands still');
  assert.equal(anchorOf({ctx: 1, video: 0}, {ctx: 1.05, video: 0.044}), null, 'they do not advance together');
  assert.equal(anchorOf({ctx: 1, video: 0}, {ctx: 1.05, video: 0.048}), 1.05 - 0.048);
  assert.ok(Math.abs(driftOf(1, {ctx: 3, video: 1.95}) - 0.05) < 1e-12);
});

// ---------------------------------------------------------------- alignment against the plan

const fxLatency = (perDevice: number) => ({
  devices: (items: unknown[]) => items as Device[],
  latency: (devices: Device[]) => devices.length * perDevice,
  signature: (devices: Device[]) => JSON.stringify(devices),
});
const dev = (uid: string): Device => ({uid, type: 'eq8', on: true, collapsed: false, params: {}}) as unknown as Device;
const withClip = (ch: MixChannel, n: number): MixChannel => ({...ch, fx: {devices: Array.from({length: n}, (_, i) => dev(`${ch.id}-${i}`))}, clips: [{id: `k00000000${ch.id}`, sample: 's000000000001', start: 1, in: 0, out: 2, gain: 1, fadeIn: 0, fadeOut: 0}]});

test('for any latencies the plan reports, every background strip meets the voiceover on the same frame', () => {
  const samples = new Map([['s000000000001', {id: 's000000000001', hash: '00000000000000aa', frames: 480000, channels: 2 as const, name: 'x'}]]);
  for (const per of [0, 7, 64, 333]) {
    for (const voiceDevices of [0, 1, 4]) {
      for (const spectral of [false, true]) {
        const base = defaultMix();
        const mix: AudioMix = {
          ...base,
          duck: {...base.duck, amount: 0.5, spectral},
          channels: [{...base.channels[0], fx: {devices: Array.from({length: voiceDevices}, (_, i) => dev(`v${i}`))}}, withClip(newChannel('a2'), 0), withClip(newChannel('a3'), 3), withClip(newChannel('a4'), 1)],
        };
        const plan = planMix(mix, samples, 60, fxLatency(per));
        const {voiceDelay, busDelay} = alignmentOf(plan);
        assert.ok(voiceDelay === 0 || busDelay === 0);
        // Ctx seconds after T(t) at which timeline frame t reaches the sum, by path.
        const clock = {anchor: 100, offsetSec: 0};
        const t = 96000;
        const voiceAt = ctxTime(clock, t) + (plan.voice.latency + voiceDelay) / RATE;
        for (const s of plan.backgrounds) {
          const start = ctxTime(clock, t - s.latency); // the clip's frame t leaves its source this early
          const busAt = start + (s.latency + plan.duckLatency + busDelay) / RATE;
          assert.ok(Math.abs(busAt - voiceAt) < 1e-9, `strip ${s.id} with ${s.latency} frames of latency, voice ${plan.voice.latency}, duck ${plan.duckLatency}`);
        }
        // The page is as late as its slowest path plus the master chain and the limiter.
        assert.equal(pageLatency(plan), Math.max(plan.voice.latency, plan.duckLatency) + plan.master.latency + 48);
      }
    }
  }
});

// ---------------------------------------------------------------- clips

test('a piece starts at T(at − lead) on the sample grid, or later and further into its chunk when its time has passed', () => {
  const clock = {anchor: 5, offsetSec: 0.25};
  const piece = {chunk: 0, offset: 1000, frames: 48000, k: 0, at: 96000};
  const due = pieceStart(piece, 100, clock, 0)!;
  assert.equal(due.when, onGrid(ctxTime(clock, 96000 - 100)));
  assert.deepEqual([due.offset, due.frames, due.skipped], [1000, 48000, 0]);

  const now = due.when + 0.1;
  const late = pieceStart(piece, 100, clock, now)!;
  assert.ok(late.when >= now + LATE_S - 1e-12, 'never sooner than the start-up margin');
  assert.ok(late.when - (now + LATE_S) < 1 / RATE + 1e-12);
  assert.equal(late.offset - 1000, late.skipped);
  assert.equal(late.frames + late.skipped, 48000);
  assert.ok(Math.abs(late.when - (due.when + late.skipped / RATE)) < 1e-12, 'the frame that plays is the one due then');
  assert.equal(pieceStart(piece, 100, clock, due.when + 2), null, 'over');
});

test('only the pieces that play in the window are due, across chunk borders', () => {
  const c = clip({start: 48000, in: PCM_CHUNK - 1000, len: 3000});
  const s = strip([c]);
  const all = piecesDue(s, 0, 0, 1e9);
  assert.deepEqual(
    all.map(({piece}) => [piece.chunk, piece.offset, piece.frames, piece.at]),
    [
      [0, PCM_CHUNK - 1000, 1000, 48000],
      [1, 0, 2000, 49000],
    ],
  );
  assert.equal(piecesDue(s, 0, 0, 48000).length, 0, 'not yet');
  assert.equal(piecesDue(s, 0, 49500, 1e9).length, 1, 'the first piece is over');
  assert.equal(piecesDue(s, 500, 0, 47600).length, 1, 'a strip that leads starts that much sooner');
});

test("a clip's gain automation is its gain law: exact on straight ramps, close on the bend where two fades overlap", () => {
  const cases: PlanClip[] = [clip({gain: 0.7}), clip({fi: 4800, gain: 0.5}), clip({fo: 9600}), clip({fi: 96, fo: 96}), clip({len: 1000, fi: 800, fo: 700, gain: 1.5}), clip({len: 191, fi: 95, fo: 95})];
  for (const c of cases) {
    for (const k0 of [0, 37, Math.floor(c.len / 2)]) {
      const pts = clipGainPoints(c, k0);
      assert.equal(pts[0].k, k0);
      const overlap = c.fi > 0 && c.fo > 0 && Math.min(c.fi, c.len) > c.len - c.fo;
      for (let k = k0; k < c.len; k += Math.max(1, Math.floor(c.len / 500))) {
        const err = Math.abs(evalPoints(pts, k) - clipGainAt(c, k));
        assert.ok(err <= (overlap ? 3e-4 * c.gain : 1e-12), `clip ${JSON.stringify(c)} at ${k}: ${err}`);
      }
    }
  }
});

test("a fader's two stages multiply to the plan's fader law at every frame, and their automation follows it", () => {
  const end = 48000 * 10;
  const strips: Pick<PlanStrip, 'gain' | 'mute' | 'Fi' | 'Fo'>[] = [
    {gain: 1, mute: false, Fi: 0, Fo: 0},
    {gain: 0.5, mute: false, Fi: 48000, Fo: 96000},
    {gain: 0.8, mute: true, Fi: 1000, Fo: 1000},
    {gain: 0.9, mute: false, Fi: end * 2, Fo: end * 2},
  ];
  for (const s of strips) {
    for (let n = -5000; n < end + 5000; n += 997) assert.ok(Math.abs(fadeInAt(s, n) * fadeOutAt(s, n, end) - stripGainAt(s, n, end)) < 1e-12);
    for (const n0 of [-24000, 0, 30000, end - 50000, end + 10]) {
      const {fadeIn, out} = faderPoints(s, end, n0);
      for (let n = n0; n < end + 2000; n += 1231) {
        // Exact everywhere but on a jump itself (the video's start and, without a fade, its end).
        if (n === 0 || n === end) continue;
        assert.ok(Math.abs(evalPoints(fadeIn, n) - fadeInAt(s, n)) < 1e-9, `fade-in of ${JSON.stringify(s)} from ${n0} at ${n}`);
        assert.ok(Math.abs(evalPoints(out, n) - fadeOutAt(s, n, end)) < 1e-9, `fade-out of ${JSON.stringify(s)} from ${n0} at ${n}`);
      }
    }
  }
});

test('automation is written from now: a short ramp to the current value, then the points after it', () => {
  const p = new FakeParam();
  p.value = 0.3;
  applyPoints(p as unknown as AudioParam, [{k: 0, v: 1}, {k: 10, v: 1}, {k: 2000, v: 0}, {k: 4000, v: 0, step: true}], (k) => 10 + k / RATE, 10, 0.02);
  assert.deepEqual(p.events, [
    ['cancel', 0, 10],
    ['set', 0.3, 10],
    ['ramp', 1, 10.02],
    ['ramp', 0, 10 + 2000 / RATE],
    ['set', 0, 10 + 4000 / RATE],
  ]);
});

// ---------------------------------------------------------------- the chunk cache

test('the cache budget covers what the next window needs with a quarter to spare, never below 128 MiB', () => {
  const beds = Array.from({length: 16}, (_, i) => strip([clip({id: `k${String(i).padStart(10, '0')}`, hash: `${i}`.padStart(16, '0'), start: 0, in: 0, len: 60 * RATE})], {id: `a${i + 2}`}));
  // A 20 s window that starts 5 s into a chunk spans three chunks of every bed.
  const due = chunksDue(beds, 5 * RATE, 25 * RATE);
  assert.equal(due.length, 48);
  assert.equal(chunkBudget(due), 1.25 * 48 * chunkBytes(2));
  assert.ok(chunkBudget(due) > CACHE_MIN_BYTES);
  assert.equal(chunkBudget(due.slice(0, 2)), CACHE_MIN_BYTES);
});

test('the cache evicts the least recently used chunks over its budget, never a pinned one', async () => {
  const loads: string[] = [];
  const cache = new ChunkCache(async (ref) => {
    loads.push(ref.key);
    return fakeBuffer(ref.channels);
  });
  const refs = Array.from({length: 40}, (_, i) => ({key: `h:${i}`, sample: 's000000000001', hash: 'h', chunk: i, channels: 2 as const}));
  cache.prefetch(refs, 0);
  await tick();
  assert.equal(cache.size.chunks, 40);
  cache.pin(refs[0], 10);
  cache.prefetch(refs.slice(35), 1);
  const {bytes, budget} = cache.size;
  assert.equal(budget, CACHE_MIN_BYTES);
  assert.ok(bytes <= budget);
  assert.ok(cache.get(refs[0], 1), 'pinned: kept');
  for (const r of refs.slice(35)) assert.ok(cache.get(r, 1), 'due: kept');
  assert.equal(cache.get(refs[1], 1), null, 'oldest unpinned: evicted and asked for again');
  assert.equal(loads.length, 41);
});

test('a chunk that fails to load is reported once and asked for again only after a pause', async () => {
  env.reset();
  let n = 0;
  const cache = new ChunkCache(async () => {
    n++;
    throw new Error('offline');
  });
  const ref = {key: 'h:0', sample: 's000000000001', hash: 'h', chunk: 0, channels: 2 as const};
  cache.get(ref, 0);
  await tick();
  cache.get(ref, 0);
  cache.get(ref, 0);
  await tick();
  assert.equal(n, 1);
  assert.equal(env.logged('mixer').filter((l) => l.level === 'warn').length, 1);
});

// ---------------------------------------------------------------- the player

test('the player starts each piece once, on the grid, into the strip it belongs to, after its chunk arrives', async () => {
  const {ctx, sources} = fakeCtx();
  const player = new ClipPlayer(ctx as unknown as BaseAudioContext, async (ref) => fakeBuffer(ref.channels));
  const gate = new FakeNode();
  const c = clip({start: 48000, in: PCM_CHUNK - 24000, len: 48000, fi: 4800, fo: 4800, gain: 0.5});
  player.setStrips([{plan: strip([c]), lead: 100, gate: gate as unknown as GainNode}]);
  const clock = {anchor: 5, offsetSec: 0};
  ctx.currentTime = 5.5;
  player.schedule(clock, ctx.currentTime);
  assert.equal(sources.length, 0, 'chunks not there yet');
  await tick();
  player.schedule(clock, ctx.currentTime);
  player.schedule(clock, ctx.currentTime);
  assert.deepEqual(
    sources.map((s) => s.started),
    [
      [onGrid(ctxTime(clock, 48000 - 100)), (PCM_CHUNK - 24000) / RATE, 24000 / RATE],
      [onGrid(ctxTime(clock, 72000 - 100)), 0, 24000 / RATE],
    ],
  );
  // Both pieces play through one gain node carrying the clip's ramps.
  assert.equal(player.sourceCount, 2);

  // A change to the clip replaces it; a change elsewhere leaves it playing.
  player.setStrips([{plan: strip([{...c}]), lead: 100, gate: gate as unknown as GainNode}]);
  assert.equal(sources.filter((s) => s.stopped !== null).length, 0);
  player.setStrips([{plan: strip([{...c, gain: 0.25}]), lead: 100, gate: gate as unknown as GainNode}]);
  assert.equal(sources.filter((s) => s.stopped !== null).length, 2);
  player.schedule(clock, ctx.currentTime);
  assert.equal(sources.length, 4);

  // Stopping ramps the strip's gate down and back up, and stops every source.
  player.halt();
  assert.equal(player.sourceCount, 0);
  assert.deepEqual(gate.gain.events.slice(-3).map((e) => e[0]), ['set', 'ramp', 'set']);
});
