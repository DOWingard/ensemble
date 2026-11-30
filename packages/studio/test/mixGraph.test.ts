// The export's audio graph, proven on signals whose mix can be written down by hand: where a clip
// lands (to the sample), the gain laws, strips lined up whatever their effects' latencies,
// ducking on the sum of the background channels keyed by the voiceover as recorded, the end of
// the video, and that cutting the work into blocks changes nothing. The plan under test is made
// by the same planner the viewer uses; the effects are stand-ins with known arithmetic.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import type {Device} from '@ensemble/fx';
import {defaultMix, newChannel, type AudioMix, type MixChannel, type MixClip} from '../shared/audioMix';
import {Ducker, SPECTRAL_N, type DuckParams} from '../shared/ducker';
import {LIMITER_CEILING, LIMITER_LOOKAHEAD, SafetyLimiter} from '../shared/limiter';
import {EDGE, clipGainAt, planMix, stripGainAt, type MixPlan, type SampleInfo} from '../shared/mixPlan';
import {FX_CHAINS, renderMixGraph, type GraphDeps, type SampleReader} from '../server/audio/graph';
import {forgetWavsUnder, openWavCount, readFrames} from '../server/audio/wav';
import {click, constant, fakeChain, fakeDevice, fakeFx, maxDiff, noise, ramp, render, runFakeChain, silence, tone, writeWav, type Signal} from './helpers/audio';

const R = 48000;
const K = (n: number) => `k${String(n).padStart(10, '0')}`;
const S = (n: number) => `s${String(n).padStart(12, '0')}`;

// ---------------------------------------------------------------- sources held in memory

type Source = {channels: 1 | 2; data: Float32Array[]};
type Sources = {voice: Source; samples: Map<string, Source>};
type Call = {id: string; from: number; n: number};

const source = (signal: Signal, frames: number, channels: 1 | 2 = 1): Source => ({channels, data: render(signal, frames, channels)});
const infoOf = (samples: Map<string, Source>): Map<string, SampleInfo> => new Map([...samples].map(([id, s]) => [id, {id, hash: `h${id}`, frames: s.data[0].length, channels: s.channels, name: `sound ${Number(id.slice(1))}`}]));

/** A reader over in-memory sources that notes what it is asked. */
const memoryReader = (src: Sources): SampleReader & {calls: Call[]} => {
  const of = (id: string): Source => {
    const s = id === 'voice' ? src.voice : src.samples.get(id);
    if (!s) throw new Error(`the graph asked for ${id}, which it was not given`);
    return s;
  };
  const calls: Call[] = [];
  return {
    calls,
    channels: (id) => of(id).channels,
    frames: (id) => of(id).data[0].length,
    read: async (id, from, n) => {
      calls.push({id, from, n});
      const s = of(id);
      const count = Math.max(0, Math.min(n, s.data[0].length - from));
      const out = new Float32Array(count * s.channels);
      for (let i = 0; i < count; i++) for (let ch = 0; ch < s.channels; ch++) out[i * s.channels + ch] = s.data[ch][from + i];
      return out;
    },
  };
};

const fakeDeps: GraphDeps = {createChain: (devices) => fakeChain(devices)};

type Rendered = {l: Float32Array; r: Float32Array; stats: Awaited<ReturnType<typeof renderMixGraph>>; calls: Call[]; blocks: number[]};

/** The plan played through the graph in blocks of `block` frames. */
const play = async (plan: MixPlan, src: Sources, block = 4096, deps = fakeDeps): Promise<Rendered> => {
  const reader = memoryReader(src);
  const l = new Float32Array(plan.end);
  const r = new Float32Array(plan.end);
  const blocks: number[] = [];
  let at = 0;
  const stats = await renderMixGraph(
    plan,
    reader,
    deps,
    async (stereo) => {
      const n = stereo.length / 2;
      blocks.push(n);
      assert.ok(at + n <= plan.end, 'more frames than the video has');
      for (let i = 0; i < n; i++) {
        l[at + i] = stereo[2 * i];
        r[at + i] = stereo[2 * i + 1];
      }
      at += n;
    },
    {block},
  );
  assert.equal(at, plan.end, 'exactly the frames of the video');
  return {l, r, stats, calls: reader.calls, blocks};
};

// ---------------------------------------------------------------- mixes

const clip = (n: number, sample: string, start: number, over: Partial<MixClip> = {}): MixClip => ({id: K(n), sample, start: start / R, in: 0, out: 3600, gain: 1, fadeIn: 0, fadeOut: 0, ...over});
const channel = (id: string, clips: MixClip[], over: Partial<MixChannel> = {}): MixChannel => ({...newChannel(id), clips, ...over});
const mixOf = (voice: Partial<MixChannel>, channels: MixChannel[], over: Partial<AudioMix> = {}): AudioMix => ({...defaultMix(), channels: [{...newChannel('a1'), ...voice}, ...channels], nextChannel: 50, ...over});
const planOf = (mix: AudioMix, src: Sources, endFrames: number): MixPlan => planMix(mix, infoOf(src.samples), endFrames / R, fakeFx);
const fx = (...devices: Device[]) => ({devices});
const DUCK: DuckParams = {amount: 0.75, threshold: -40, attack: 0, hold: 0.25, release: 0.5, curve: 'linear', spectral: false};

// ---------------------------------------------------------------- the mix worked out on whole signals

/**
 * What the plan must sound like, computed without blocks: every strip as one long signal, each
 * effect chain run over the whole of it, the strips added where the plan says they belong. Shares
 * no code with the graph beyond the gain laws, the ducker and the limiter themselves.
 */
const reference = (plan: MixPlan, src: Sources): {l: Float32Array; r: Float32Array} => {
  const E = plan.end;
  const N = E + plan.totalLatency + 2 * SPECTRAL_N + 4096;
  const zeros = () => new Float32Array(N);
  const voiceFrames = Math.min(E, src.voice.data[0].length);
  const rawL = zeros();
  const rawR = zeros();
  rawL.set(src.voice.data[0].subarray(0, voiceFrames));
  rawR.set((src.voice.data[1] ?? src.voice.data[0]).subarray(0, voiceFrames));

  // A strip on the timeline: its chain's output moved back by the chain's latency, times its fader.
  const strip = (s: MixPlan['voice'], inL: Float32Array, inR: Float32Array) => {
    const y = runFakeChain(s.devices, inL, inR);
    const l = zeros();
    const r = zeros();
    for (let t = 0; t < E; t++) {
      const g = stripGainAt(s, t, E);
      l[t] = y.l[t + s.latency] * g;
      r[t] = y.r[t + s.latency] * g;
    }
    return {l, r};
  };

  const sumL = zeros();
  const sumR = zeros();
  if (!plan.voice.mute) {
    const v = strip(plan.voice, rawL, rawR);
    sumL.set(v.l);
    sumR.set(v.r);
  }
  if (plan.backgrounds.length) {
    let busL = zeros();
    let busR = zeros();
    for (const s of plan.backgrounds) {
      const xL = zeros();
      const xR = zeros();
      for (const c of s.clips) {
        const from = src.samples.get(c.sample)!;
        for (let k = 0; k < c.len; k++) {
          const g = clipGainAt(c, k);
          xL[c.start + k] += from.data[0][c.in + k] * g;
          xR[c.start + k] += (from.data[1] ?? from.data[0])[c.in + k] * g;
        }
      }
      const y = strip(s, xL, xR);
      for (let t = 0; t < E; t++) {
        busL[t] += y.l[t];
        busR[t] += y.r[t];
      }
    }
    if (plan.duck) {
      // Bus and key enter the ducker when the latest channel has arrived.
      const late = plan.busLatency;
      const shift = (x: Float32Array) => {
        const out = zeros();
        out.set(x.subarray(0, N - late), late);
        return out;
      };
      const inL = shift(busL);
      const inR = shift(busR);
      const outL = zeros();
      const outR = zeros();
      new Ducker(R, plan.duck).process(shift(rawL), src.voice.channels === 2 ? shift(rawR) : null, inL, inR, outL, outR, N);
      busL = zeros();
      busR = zeros();
      const back = late + plan.duckLatency;
      busL.set(outL.subarray(back));
      busR.set(outR.subarray(back));
    }
    for (let t = 0; t < N; t++) {
      sumL[t] += busL[t];
      sumR[t] += busR[t];
    }
  }
  const m = runFakeChain(plan.master.devices, sumL, sumR);
  const mL = zeros();
  const mR = zeros();
  mL.set(m.l.subarray(plan.master.latency));
  mR.set(m.r.subarray(plan.master.latency));
  const outL = zeros();
  const outR = zeros();
  new SafetyLimiter(R).process(mL, mR, outL, outR, N);
  return {l: outL.slice(LIMITER_LOOKAHEAD, LIMITER_LOOKAHEAD + E), r: outR.slice(LIMITER_LOOKAHEAD, LIMITER_LOOKAHEAD + E)};
};

const quiet: Source = source(silence, 1);

// ---------------------------------------------------------------- placement

test('a clip plays its sample at its place, to the sample, and nothing else sounds', async () => {
  const E = 20000;
  const src: Sources = {voice: quiet, samples: new Map([[S(1), source(ramp(1 / 4096), 700, 2)]])};
  const start = 5003;
  const out = await play(planOf(mixOf({mute: true}, [channel('a2', [clip(1, S(1), start, {gain: 0.5})])]), src, E), src);
  const from = src.samples.get(S(1))!;
  for (let t = 0; t < E; t++) {
    const k = t - start;
    const inside = k >= 0 && k < 700;
    // Bit for bit: a gain of one half is exact, and below the ceiling the limiter only delays.
    assert.equal(out.l[t], inside ? from.data[0][k] * 0.5 : 0, `left, frame ${t}`);
    assert.equal(out.r[t], inside ? from.data[1][k] * 0.5 : 0, `right, frame ${t}`);
  }
  // Only the frames that play were read.
  assert.deepEqual(out.calls.filter((c) => c.id === S(1)).reduce((n, c) => n + c.n, 0), 700);
  assert.ok(out.calls.every((c) => c.id !== 'voice'), 'a muted voiceover with nothing to duck is not read');
});

test('one channel of a sample or of the voiceover plays on both sides at full level', async () => {
  const E = 6000;
  const src: Sources = {voice: source(constant(0.25), E), samples: new Map([[S(1), source(ramp(1 / 8192), 500, 1)]])};
  const out = await play(planOf(mixOf({}, [channel('a2', [clip(1, S(1), 1000)])]), src, E), src);
  for (let t = 0; t < E; t++) {
    const k = t - 1000;
    const want = 0.25 + (k >= 0 && k < 500 ? (k + 1) / 8192 : 0);
    assert.equal(out.l[t], Math.fround(want), `frame ${t}`);
    assert.equal(out.r[t], out.l[t]);
  }
});

test('a stereo voiceover keeps its sides', async () => {
  const E = 3000;
  const src: Sources = {voice: source((i, ch) => (ch ? -0.125 : 0.5), E, 2), samples: new Map()};
  const out = await play(planOf(mixOf({gain: 0.5}, []), src, E), src);
  assert.deepEqual([out.l[1500], out.r[1500]], [0.25, -0.0625]);
});

test('clips that overlap add up, on one channel and across channels', async () => {
  const E = 8000;
  const src: Sources = {voice: quiet, samples: new Map([[S(1), source(constant(0.125), 2000)], [S(2), source(constant(0.25), 1000)]])};
  const mix = mixOf({}, [channel('a2', [clip(1, S(1), 1000), clip(2, S(2), 1500)]), channel('a3', [clip(3, S(2), 2400)])]);
  const out = await play(planOf(mix, src, E), src);
  const want = (t: number) => (t >= 1000 && t < 3000 ? 0.125 : 0) + (t >= 1500 && t < 2500 ? 0.25 : 0) + (t >= 2400 && t < 3400 ? 0.25 : 0);
  for (let t = 0; t < E; t++) assert.equal(out.l[t], want(t), `frame ${t}`);
});

test('a trimmed clip plays from its in point and is ramped where it cuts into the sound', async () => {
  const E = 9000;
  const src: Sources = {voice: quiet, samples: new Map([[S(1), source(constant(0.5), 4000)]])};
  const c = clip(1, S(1), 2000, {in: 1000 / R, out: 3000 / R, gain: 0.5});
  const plan = planOf(mixOf({}, [channel('a2', [c])]), src, E);
  assert.deepEqual([plan.backgrounds[0].clips[0].fi, plan.backgrounds[0].clips[0].fo], [EDGE, EDGE]);
  const out = await play(plan, src);
  for (let t = 0; t < E; t++) {
    const k = t - 2000;
    const g = k < 0 || k >= 2000 ? 0 : 0.5 * Math.min(1, k / 96) * Math.min(1, (2000 - k) / 96);
    assert.ok(Math.abs(out.l[t] - 0.5 * g) < 1e-7, `frame ${t}: ${out.l[t]} for ${0.5 * g}`);
  }
  // The frames read are the trimmed ones.
  const reads = out.calls.filter((x) => x.id === S(1));
  assert.equal(Math.min(...reads.map((x) => x.from)), 1000);
  assert.equal(Math.max(...reads.map((x) => x.from + x.n)), 3000);
});

// ---------------------------------------------------------------- gain laws

test('faders and fades follow the gain laws on the timeline of the video', async () => {
  const E = 24000;
  const src: Sources = {voice: source(constant(0.5), E), samples: new Map([[S(1), source(constant(0.25), 20000)]])};
  const voice = {gain: 0.8, fadeIn: 2400 / R, fadeOut: 4800 / R};
  const bg = channel('a2', [clip(1, S(1), 3000, {gain: 2, fadeIn: 1200 / R, fadeOut: 2400 / R, out: 12000 / R})], {gain: 0.5, fadeIn: 6000 / R, fadeOut: 12000 / R});
  const out = await play(planOf(mixOf(voice, [bg]), src, E), src);
  for (let t = 0; t < E; t += 7) {
    const v = 0.5 * 0.8 * Math.min(1, t / 2400) * Math.min(1, (E - t) / 4800);
    const k = t - 3000;
    const c = k >= 0 && k < 12000 ? 0.25 * 2 * Math.min(1, k / 1200) * Math.min(1, (12000 - k) / 2400) : 0;
    const b = c * 0.5 * Math.min(1, t / 6000) * Math.min(1, (E - t) / 12000);
    assert.ok(Math.abs(out.l[t] - (v + b)) < 1e-6, `frame ${t}: ${out.l[t]} for ${v + b}`);
  }
  // The first frame of a fade-in is silent; the last frame of a fade-out is one step above silence.
  assert.equal(out.l[0], 0);
  assert.ok(Math.abs(out.l[E - 1] - 0.5 * 0.8 * (1 / 4800)) < 1e-9);
});

test('a muted channel, a channel turned down to nothing and a muted voiceover are silent', async () => {
  const E = 4000;
  const src: Sources = {voice: source(constant(0.5), E), samples: new Map([[S(1), source(constant(0.25), 4000)]])};
  const sounding = channel('a4', [clip(3, S(1), 0)]);
  const mix = mixOf({mute: true}, [channel('a2', [clip(1, S(1), 0)], {mute: true}), channel('a3', [clip(2, S(1), 0)], {gain: 0}), sounding]);
  const out = await play(planOf(mix, src, E), src);
  for (let t = 0; t < E; t += 13) assert.equal(out.l[t], 0.25);
  assert.equal(out.stats.channels, 1);
  // The voiceover at nothing behaves like a muted one.
  const down = await play(planOf(mixOf({gain: 0}, [sounding]), src, E), src);
  assert.equal(maxDiff(down.l, out.l), 0);
});

// ---------------------------------------------------------------- alignment

test('strips stay lined up to the sample whatever the latency of their effects', async () => {
  const E = 12000;
  const at = 5000;
  const src: Sources = {voice: source(click(at, 0.5), E), samples: new Map([[S(1), source(click(0, 0.25), 1)], [S(2), source(click(0, 0.125), 1)]])};
  const build = (voice: number, a: number, b: number, master: number, duck: DuckParams | null = null) =>
    mixOf(
      {fx: fx(fakeDevice('t-delay', {frames: voice}))},
      [channel('a2', [clip(1, S(1), at)], {fx: fx(fakeDevice('t-delay', {frames: a}))}), channel('a3', [clip(2, S(2), at)], {fx: fx(fakeDevice('t-delay', {frames: b}))})],
      {master: {fx: fx(fakeDevice('t-delay', {frames: master}))}, ...(duck ? {duck} : {})},
    );
  for (const [voice, a, b, master] of [[0, 0, 0, 0], [240, 0, 0, 0], [0, 240, 0, 0], [0, 0, 100, 0], [240, 100, 0, 30], [17, 1000, 3, 255], [2000, 0, 240, 0]]) {
    const plan = planOf(build(voice, a, b, master), src, E);
    assert.equal(plan.totalLatency, Math.max(voice, a, b) + master + LIMITER_LOOKAHEAD);
    const out = await play(plan, src);
    for (let t = 0; t < E; t++) assert.equal(out.l[t], t === at ? 0.875 : 0, `latencies ${[voice, a, b, master]}, frame ${t}`);
  }
  // With spectral ducking in the path of the bus (1024 frames more), the voiceover still lands on its frame.
  const plan = planOf(build(240, 100, 0, 30, {...DUCK, amount: 0.5, spectral: true, threshold: 0}), src, E);
  assert.equal(plan.sumLatency, 100 + 1024);
  const out = await play(plan, src);
  let peakAt = -1;
  for (let t = 0; t < E; t++) if (Math.abs(out.l[t]) > 0.6) peakAt = peakAt < 0 ? t : -2;
  assert.equal(peakAt, at, 'one peak, where the three clicks coincide');
});

test('a fader acts on the frame the sound belongs to, not the frame it leaves its effects', async () => {
  const E = 10000;
  const src: Sources = {voice: source(constant(1), E), samples: new Map([[S(1), source(constant(0.5), E)]])};
  const mix = mixOf({gain: 0.5, fadeIn: 1000 / R, fadeOut: 2000 / R, fx: fx(fakeDevice('t-delay', {frames: 240}))}, [
    channel('a2', [clip(1, S(1), 0)], {gain: 0.5, fadeIn: 4000 / R, fx: fx(fakeDevice('t-delay', {frames: 777}))}),
  ]);
  const out = await play(planOf(mix, src, E), src);
  for (let t = 0; t < E; t += 3) {
    const want = 0.5 * Math.min(1, t / 1000) * Math.min(1, (E - t) / 2000) + 0.25 * Math.min(1, t / 4000);
    assert.ok(Math.abs(out.l[t] - want) < 1e-6, `frame ${t}: ${out.l[t]} for ${want}`);
  }
});

test('effects run in the order of the chain, on every strip and on the master', async () => {
  const E = 6000;
  const src: Sources = {voice: source(constant(0.5), E), samples: new Map([[S(1), source(constant(0.25), E)]])};
  // −6 dB on the voiceover, a one-pole low-pass on the background, a gain on the master, and an
  // effect that is switched off. The sum stays under the ceiling, so the limiter only delays.
  const mix = mixOf({fx: fx(fakeDevice('t-gain', {gain: 0.5}), fakeDevice('t-gain', {gain: 100}, false))}, [channel('a2', [clip(1, S(1), 0)], {fx: fx(fakeDevice('t-onepole', {a: 0.01}))})], {master: {fx: fx(fakeDevice('t-gain', {gain: 1.5}))}});
  const out = await play(planOf(mix, src, E), src);
  for (let t = 0; t < E; t += 11) {
    const pole = 0.25 * (1 - 0.99 ** (t + 1));
    assert.ok(Math.abs(out.l[t] - 1.5 * (0.25 + pole)) < 1e-5, `frame ${t}: ${out.l[t]}`);
  }
});

// ---------------------------------------------------------------- ducking

test('the background is ducked as one bus, by the voiceover as recorded', async () => {
  const E = 64000;
  // The voiceover speaks from 8000 to 20000 at full level; its fader is nearly down, far below
  // the −40 dB the ducker listens for, and its effects make it quieter still.
  const speaks = (i: number) => i >= 8000 && i < 20000;
  const src: Sources = {voice: source((i) => (speaks(i) ? (i % 2 ? 0.9 : -0.9) : 0), E), samples: new Map([[S(1), source(constant(0.25), E)], [S(2), source(constant(0.125), E, 2)]])};
  const voice = {gain: 0.001, fx: fx(fakeDevice('t-gain', {gain: 0.01}))};
  const mix = mixOf(voice, [channel('a2', [clip(1, S(1), 0)]), channel('a3', [clip(2, S(2), 0)], {gain: 0.5})], {duck: DUCK});
  const out = await play(planOf(mix, src, E), src);
  const bus = 0.25 + 0.0625;
  const v = (t: number) => (speaks(t) ? (t % 2 ? 0.9 : -0.9) * 0.001 * 0.01 : 0);
  // Before the voiceover: the bus as it is. While it speaks (no attack time): a quarter of it.
  for (let t = 0; t < 8000; t += 9) assert.equal(out.l[t], bus, `frame ${t}`);
  for (let t = 8000; t < 20000; t += 9) assert.ok(Math.abs(out.l[t] - (0.25 * bus + v(t))) < 1e-6, `frame ${t}: ${out.l[t]}`);
  // After it: held for 0.25 s past the detector closing, then back over 0.5 s.
  const closed = 20000 + Math.floor(480 * Math.log(90));
  assert.ok(Math.abs(out.l[closed + 12000 - 2] - 0.25 * bus) < 1e-6);
  assert.ok(Math.abs(out.l[closed + 12000 + 12000 - 1] - 0.625 * bus) < 1e-5);
  assert.ok(Math.abs(out.l[closed + 12000 + 24000 - 1] - bus) < 1e-6);
  assert.equal(out.l[E - 1], bus);

  // The same with the voiceover muted: it is silent and still the key.
  const muted = await play(planOf(mixOf({...voice, mute: true}, mix.channels.slice(1), {duck: DUCK}), src, E), src);
  for (let t = 0; t < E; t += 9) assert.ok(Math.abs(muted.l[t] - (out.l[t] - v(t))) < 1e-7, `muted, frame ${t}`);
  // Ducking switched off: the bus is left alone.
  const off = await play(planOf(mixOf(voice, mix.channels.slice(1), {duck: {...DUCK, amount: 0}}), src, E), src);
  for (let t = 0; t < E; t += 9) assert.ok(Math.abs(off.l[t] - (bus + v(t))) < 1e-7);
});

test('ducking the bus is ducking every channel on its own, added up', async () => {
  const E = 40000;
  const key: Signal = (i) => (i % 15000 < 6000 ? tone(210, 0.5)(i, 0) : 0);
  const a = source(noise(31, 0.3), E, 2);
  const b = source(tone(660, 0.3), E, 1);
  const c = source(noise(32, 0.2), 9000, 2);
  const src: Sources = {voice: source(key, E), samples: new Map([[S(1), a], [S(2), b], [S(3), c]])};
  const channels = [channel('a2', [clip(1, S(1), 0)], {gain: 0.7}), channel('a3', [clip(2, S(2), 0)], {fx: fx(fakeDevice('t-delay', {frames: 240}))}), channel('a4', [clip(3, S(3), 11000), clip(4, S(3), 15000)], {fadeIn: 0.25})];
  for (const duck of [DUCK, {...DUCK, attack: 0.02, curve: 'exponential' as const}, {...DUCK, spectral: true, attack: 0.02}]) {
    const all = await play(planOf(mixOf({mute: true}, channels, {duck}), src, E), src);
    const sumL = new Float32Array(E);
    const sumR = new Float32Array(E);
    for (const ch of channels) {
      // The other channels stay in the mix, silent, so the latest of them still sets when the bus meets its key.
      const alone = await play(planOf(mixOf({mute: true}, channels.map((x) => (x === ch ? x : {...x, clips: x.clips.map((k) => ({...k, gain: 0}))})), {duck}), src, E), src);
      for (let t = 0; t < E; t++) {
        sumL[t] += alone.l[t];
        sumR[t] += alone.r[t];
      }
    }
    assert.ok(maxDiff(all.l, sumL) < 1e-6, `left, ${JSON.stringify(duck)}: ${maxDiff(all.l, sumL)}`);
    assert.ok(maxDiff(all.r, sumR) < 1e-6, `right, ${JSON.stringify(duck)}`);
    // And something was ducked.
    const flat = await play(planOf(mixOf({mute: true}, channels, {duck: {...duck, amount: 0}}), src, E), src);
    assert.ok(maxDiff(all.l, flat.l) > 0.05);
  }
});

// ---------------------------------------------------------------- the whole graph against whole signals

/** A mix that uses everything at once. `hot` drives the sum over the ceiling. */
const busy = (E: number, duck: DuckParams | null, hot: boolean): {mix: AudioMix; src: Sources} => {
  const src: Sources = {
    voice: source((i) => (i % 20000 < 9000 ? tone(180, hot ? 0.8 : 0.4)(i, 0) : 0), E - 3000),
    samples: new Map([[S(1), source(noise(41, 0.3), 30000, 2)], [S(2), source(tone(523, 0.3), 12000, 1)], [S(3), source(noise(42, hot ? 0.9 : 0.2), 5000, 2)], [S(4), source(click(100, 0.9), 400, 1)]]),
  };
  const mix = mixOf(
    {gain: 0.9, fadeIn: 0.05, fadeOut: 0.2, fx: fx(fakeDevice('t-onepole', {a: 0.3}), fakeDevice('t-delay', {frames: 100}))},
    [
      channel('a2', [clip(1, S(1), 500, {fadeIn: 0.1, fadeOut: 0.1}), clip(2, S(1), 33000, {in: 0.1, out: 0.4, gain: 1.5})], {gain: 0.6, fadeIn: 0.3, fadeOut: 0.3}),
      channel('a3', [clip(3, S(2), 7000), clip(4, S(2), 9000, {gain: 0.5}), clip(5, S(2), 52000)], {fx: fx(fakeDevice('t-delay', {frames: 240}), fakeDevice('t-gain', {gain: 0.5}))}),
      channel('a4', [clip(6, S(3), 20000), clip(7, S(3), 23000, {in: 0.01}), clip(8, S(4), 41003)], {gain: 0.8, fx: fx(fakeDevice('t-onepole', {a: 0.6}))}),
      channel('a5', [clip(9, S(4), 41003, {gain: 0.5})], {fx: fx(fakeDevice('t-late', {frames: 64}))}),
    ],
    {master: {fx: fx(fakeDevice('t-delay', {frames: 30}), fakeDevice('t-gain', {gain: hot ? 1.6 : 0.9}))}, ...(duck ? {duck} : {})},
  );
  return {mix, src};
};

test('the graph in blocks gives the mix worked out on whole signals', async () => {
  const E = 60000;
  for (const [duck, hot] of [[null, false], [{...DUCK, attack: 0.02, curve: 'exponential'}, false], [{...DUCK, attack: 0.02, spectral: true}, false], [{...DUCK, attack: 0.01}, true]] as [DuckParams | null, boolean][]) {
    const {mix, src} = busy(E, duck, hot);
    const plan = planOf(mix, src, E);
    assert.equal(plan.backgrounds.length, 4);
    const want = reference(plan, src);
    const got = await play(plan, src);
    const what = `ducking ${duck ? (duck.spectral ? 'spectral' : duck.curve) : 'off'}${hot ? ', over the ceiling' : ''}`;
    assert.ok(maxDiff(got.l, want.l) < 1e-6, `left, ${what}: off by ${maxDiff(got.l, want.l)}`);
    assert.ok(maxDiff(got.r, want.r) < 1e-6, `right, ${what}: off by ${maxDiff(got.r, want.r)}`);
    if (hot) {
      assert.ok(got.stats.limitedDb > 1 && got.stats.limitedFrames > 0);
      for (let t = 0; t < E; t++) if (Math.abs(got.l[t]) > LIMITER_CEILING + 1e-6 || Math.abs(got.r[t]) > LIMITER_CEILING + 1e-6) assert.fail(`frame ${t} is over the ceiling`);
    } else assert.deepEqual([got.stats.limitedDb, got.stats.limitedFrames], [0, 0]);
  }
});

test('how the work is cut into blocks changes nothing', async () => {
  const E = 50000;
  for (const duck of [{...DUCK, attack: 0.02}, {...DUCK, attack: 0.02, spectral: true}]) {
    const {mix, src} = busy(E, duck, true);
    const plan = planOf(mix, src, E);
    const base = await play(plan, src, 4096);
    for (const block of [128, 1024, 8192, 65536]) {
      const other = await play(plan, src, block);
      assert.equal(maxDiff(other.l, base.l), 0, `left, blocks of ${block}`);
      assert.equal(maxDiff(other.r, base.r), 0, `right, blocks of ${block}`);
      assert.deepEqual({...other.stats, ms: 0}, {...base.stats, ms: 0});
    }
  }
  const plan = planOf(busy(E, null, false).mix, busy(E, null, false).src, E);
  for (const bad of [0, 100, 127, 4000, 1.5, -128]) await assert.rejects(renderMixGraph(plan, memoryReader(busy(E, null, false).src), fakeDeps, async () => undefined, {block: bad}), RangeError);
});

// ---------------------------------------------------------------- the end of the video, missing samples, bounds

test('nothing sounds after the end of the video, and a voiceover that ends early is silent from there', async () => {
  const E = 10000;
  const src: Sources = {voice: source(constant(0.5), 6000), samples: new Map([[S(1), source(constant(0.25), 50000)]])};
  const plan = planOf(mixOf({}, [channel('a2', [clip(1, S(1), 9000), clip(2, S(1), 10000), clip(3, S(1), 30000)])]), src, E);
  // The clip that runs over the end is cut there (and ramped); those at or past the end do not play.
  assert.deepEqual(plan.backgrounds[0].clips.map((c) => [c.start, c.len, c.fo]), [[9000, 1000, EDGE]]);
  const out = await play(plan, src);
  assert.equal(out.blocks.reduce((a, b) => a + b, 0), E);
  for (let t = 0; t < E; t++) {
    const b = t >= 9000 ? 0.25 * Math.min(1, (10000 - t) / 96) : 0;
    assert.ok(Math.abs(out.l[t] - ((t < 6000 ? 0.5 : 0) + b)) < 1e-7, `frame ${t}`);
  }
  assert.ok(out.calls.every((c) => (c.id === 'voice' ? c.from + c.n <= 6000 : c.from + c.n <= 1000)), 'nothing is read past what plays');

  // A video of no length makes no sound and asks for nothing.
  const none = await play(planOf(mixOf({}, [channel('a2', [clip(1, S(1), 0)])]), src, 0), src);
  assert.deepEqual([none.blocks, none.calls, none.stats.seconds, none.stats.lufs, none.stats.peakDb], [[], [], 0, null, null]);
});

test('a clip whose sample is gone is left out and named; the rest plays', async () => {
  const E = 5000;
  const src: Sources = {voice: quiet, samples: new Map([[S(1), source(constant(0.25), 1000)]])};
  const infos = infoOf(src.samples);
  infos.set(S(2), {id: S(2), hash: 'gone', frames: 1000, channels: 1, name: 'whoosh', missing: true});
  const plan = planMix(mixOf({}, [channel('a2', [clip(1, S(1), 100), clip(2, S(2), 100)]), channel('a3', [clip(3, S(3), 0)])]), infos, E / R, fakeFx);
  assert.deepEqual(plan.missing.map((m) => m.label), ['whoosh (A2)', `${S(3)} (A3)`]);
  // The reader would throw if the graph asked for either.
  const out = await play(plan, src);
  for (let t = 0; t < E; t++) assert.equal(out.l[t], t >= 100 && t < 1100 ? 0.25 : 0);
});

test('a source that turns out shorter than the project says is silent from there', async () => {
  const E = 4000;
  const src: Sources = {voice: source(constant(0.5), 3000), samples: new Map([[S(1), source(constant(0.25), 2000)]])};
  const plan = planOf(mixOf({}, [channel('a2', [clip(1, S(1), 0)])]), src, E);
  // The files hold less than was planned for.
  const shorter: Sources = {voice: source(constant(0.5), 1000), samples: new Map([[S(1), source(constant(0.25), 500)]])};
  const reader = memoryReader(shorter);
  const l: number[] = [];
  await renderMixGraph(plan, {...reader, frames: (id) => (id === 'voice' ? 3000 : 2000)}, fakeDeps, async (st) => void st.forEach((v, i) => i % 2 === 0 && l.push(v)));
  for (let t = 0; t < E; t += 7) assert.equal(l[t], (t < 1000 ? 0.5 : 0) + (t < 500 ? 0.25 : 0), `frame ${t}`);
});

test('work and memory are bounded by the block, not by the video', async () => {
  // A minute with the voiceover, a bed under all of it and 400 short clips over three channels.
  const E = 60 * R;
  const samples = new Map<string, Source>([[S(1), source(tone(110, 0.1), E, 1)]]);
  for (let i = 2; i <= 21; i++) samples.set(S(i), source(tone(200 + 20 * i, 0.05), 3000 + 100 * i, i % 2 ? 2 : 1));
  const src: Sources = {voice: source(tone(150, 0.2), E), samples};
  const lanes: MixClip[][] = [[], [], []];
  for (let i = 0; i < 400; i++) lanes[i % 3].push(clip(10 + i, S(2 + (i % 20)), Math.floor((i * (E - 6000)) / 400) + (i % 7)));
  const mix = mixOf({}, [channel('a2', [clip(1, S(1), 0)], {fx: fx(fakeDevice('t-delay', {frames: 240}))}), ...lanes.map((clips, i) => channel(`a${i + 3}`, clips))], {duck: {...DUCK, attack: 0.02}});
  const plan = planOf(mix, src, E);
  const B = 4096;
  const out = await play(plan, src, B);

  // No request to the reader and no block handed on is larger than a block.
  assert.ok(out.calls.every((c) => c.n >= 1 && c.n <= B), 'a read of more than one block');
  assert.ok(out.blocks.every((n) => n >= 1 && n <= B));
  assert.equal(out.blocks.length, Math.ceil((E + plan.totalLatency) / B) - Math.floor(plan.totalLatency / B));
  // Every frame that plays is read exactly once: the reads are the length of the voiceover, the
  // bed and the clips, whatever the number of blocks.
  const frames = (id: string) => out.calls.filter((c) => c.id === id).reduce((n, c) => n + c.n, 0);
  assert.equal(frames('voice'), E);
  assert.equal(frames(S(1)), E);
  assert.equal(out.calls.reduce((n, c) => n + c.n, 0), 2 * E + plan.backgrounds.slice(1).reduce((n, s) => n + s.clips.reduce((m, c) => m + c.len, 0), 0));
  // A block touches only the clips that sound in it: reads per block stay small.
  assert.ok(out.calls.length < 3 * out.blocks.length + 2 * 400 + 10, `${out.calls.length} reads for ${out.blocks.length} blocks`);
  // The last clip of the minute is where it belongs, to the sample.
  const last = plan.backgrounds[1 + (399 % 3)].clips.at(-1)!;
  const alone = await play(planOf(mixOf({mute: true}, [channel('a2', [clip(1, S(2 + (399 % 20)), last.start)])]), src, E), src, 8192);
  let first = -1;
  for (let t = last.start - 10; t < last.start + 10; t++) if (alone.l[t] !== 0 && first < 0) first = t;
  // The tone starts at zero: its first frame that sounds is the second frame of the clip.
  assert.equal(first, last.start + 1);
  assert.equal(out.stats.seconds, 60);
  assert.equal(out.stats.channels, 5);
});

test('with stored files as the source, 500 clips of 80 files keep at most 32 files open', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-mixgraph-'));
  after(() => {
    forgetWavsUnder(root);
    fs.rmSync(root, {recursive: true, force: true});
  });
  const E = 3 * R;
  const infos = new Map<string, SampleInfo>();
  const files = new Map<string, string>();
  for (let i = 1; i <= 80; i++) {
    const channels = i % 2 ? 1 : 2;
    files.set(S(i), writeWav(path.join(root, `${i}.wav`), {frames: 1200, channels, encoding: (['s16', 's24', 'f32'] as const)[i % 3]}, constant(i / 1024)));
    infos.set(S(i), {id: S(i), hash: `h${i}`, frames: 1200, channels, name: `n${i}`});
  }
  const voice = writeWav(path.join(root, 'voice.wav'), {frames: E, channels: 1, encoding: 's16'}, constant(0.125));
  const lanes: MixClip[][] = [[], [], [], []];
  for (let i = 0; i < 500; i++) lanes[i % 4].push(clip(100 + i, S(1 + (i % 80)), i * 280));
  const plan = planMix(mixOf({}, lanes.map((clips, i) => channel(`a${i + 2}`, clips))), infos, E / R, fakeFx);
  const reader: SampleReader = {
    read: (id, from, n) => readFrames(id === 'voice' ? voice : files.get(id)!, from, n),
    channels: (id) => (id === 'voice' ? 1 : infos.get(id)!.channels),
    frames: (id) => (id === 'voice' ? E : 1200),
  };
  forgetWavsUnder(root);
  let most = 0;
  const l = new Float32Array(E);
  let at = 0;
  await renderMixGraph(plan, reader, fakeDeps, async (st) => {
    most = Math.max(most, openWavCount());
    for (let i = 0; i < st.length / 2; i++) l[at++] = st[2 * i];
  });
  assert.ok(most <= 32 && most > 4, `${most} files open at most`);
  // Clip i plays the constant of its file over [i·280, i·280 + 1200): up to five overlap.
  for (let t = 0; t < E; t += 97) {
    let want = 0.125;
    for (let i = Math.max(0, Math.ceil((t - 1199) / 280)); i <= Math.min(499, Math.floor(t / 280)); i++) want += (1 + (i % 80)) / 1024;
    assert.ok(Math.abs(l[t] - want) < 1e-6, `frame ${t}: ${l[t]} for ${want}`);
  }
});

// ---------------------------------------------------------------- what is measured

test('what is measured on the mix: peak, loudness, what the limiter did, how many strips sounded', async () => {
  const E = 3 * R;
  // A 1 kHz tone on both sides at −20 dBFS reads −20 LUFS.
  const src: Sources = {voice: source(tone(1000, 0.1), E), samples: new Map([[S(1), source(constant(0.5), 1000)]])};
  const plain = await play(planOf(mixOf({}, []), src, E), src);
  assert.ok(Math.abs(plain.stats.lufs! - -20) < 0.15, `loudness ${plain.stats.lufs}`);
  assert.ok(Math.abs(plain.stats.peakDb! - -20) < 0.01, `peak ${plain.stats.peakDb}`);
  assert.deepEqual([plain.stats.seconds, plain.stats.limitedDb, plain.stats.limitedFrames, plain.stats.channels], [3, 0, 0, 1]);
  assert.ok(plain.stats.ms >= 0);

  // Twelve times as loud it would be over full scale: the limiter holds it at −1 dBFS and says by how much.
  const loud = await play(planOf(mixOf({}, [], {master: {fx: fx(fakeDevice('t-gain', {gain: 12}))}}), src, E), src);
  assert.ok(Math.abs(loud.stats.limitedDb - 20 * Math.log10(1.2 / LIMITER_CEILING)) < 0.05, `limited by ${loud.stats.limitedDb}`);
  assert.ok(loud.stats.limitedFrames > E * 0.9);
  assert.ok(loud.stats.peakDb! <= -1 + 1e-4 && loud.stats.peakDb! > -1.2);

  // Silence has no loudness and no peak.
  const none = await play(planOf(mixOf({mute: true}, []), src, E), src);
  assert.deepEqual([none.stats.lufs, none.stats.peakDb, none.stats.channels], [null, null, 0]);
});

test('with the real effects the strips stay lined up too', async () => {
  // A gate that looks 5 ms ahead is 240 frames late; wide open it passes the sound unchanged.
  const {DEVICES} = await import('@ensemble/fx');
  const gate = (uid: string): Device => ({uid, type: 'gate', on: true, collapsed: false, params: {...DEVICES.gate.defaultParams(), threshold: -80, lookahead: 5}}) as Device;
  const E = 20000;
  const at = 9000;
  const src: Sources = {voice: source(click(at, 0.5), E), samples: new Map([[S(1), source(click(0, 0.25), 1)]])};
  const mix = mixOf({}, [channel('a2', [clip(1, S(1), at)], {fx: fx(gate('g1'))})], {master: {fx: fx(gate('g2'))}});
  const plan = planMix(mix, infoOf(src.samples), E / R);
  assert.deepEqual([plan.backgrounds[0].latency, plan.busLatency, plan.master.latency, plan.totalLatency], [240, 240, 240, 480 + LIMITER_LOOKAHEAD]);
  const out = await play(plan, src, 4096, FX_CHAINS);
  let peaks = 0;
  for (let t = 0; t < E; t++) {
    if (Math.abs(out.l[t]) > 0.01) {
      peaks++;
      assert.equal(t, at, 'the only frame that sounds is the one both clicks were put on');
      assert.ok(Math.abs(out.l[t] - 0.75) < 0.02, `the two clicks add up: ${out.l[t]}`);
    }
  }
  assert.equal(peaks, 1);
});
