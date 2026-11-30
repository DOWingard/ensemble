// Measurement of rendered sounds: the statistics on signals whose values are known by hand, the
// checks, levels relative to the voice with the bake gain, the voice measured block by block,
// the WAV helpers and the two draft limits.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {SfxStats} from '../shared/sound';
import {DEFAULT_DUCK} from '../shared/audioMix';
import {DB_FLOOR, checksOk, failedBlocking, measure, nonFiniteCount, pcmSha256, runChecks, shiftStats, truePeakDb, type ChecksInput} from '../server/sfx/stats';
import {SfxWavError, decodeWav, encodeWavF32} from '../server/sfx/wav';
import {createDraftStore, type NewDraft} from '../server/sfx/drafts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-sfxstats-'));
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
const {sfxDeps} = await import('../server/sfx/deps');
const levels = await import('../server/sfx/levels');
const {CLASS_LEVELS, NO_VOICE_ANCHOR_LUFS, VOICE_BLOCK, bakeGain, duckingOf, forgetVoiceLevel, levelFor, scaled, voiceLevel} = levels;

const RATE = 48000;
/** Interleaved samples of `seconds`, value f(t, channel). */
const signal = (seconds: number, channels: 1 | 2, f: (t: number, c: number, i: number) => number) => {
  const frames = Math.round(seconds * RATE);
  const out = new Float32Array(frames * channels);
  for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) out[i * channels + c] = f(i / RATE, c, i);
  return out;
};
const sine = (hz: number, amp: number) => (t: number) => amp * Math.sin(2 * Math.PI * hz * t);
/** A sound shaped like a good one: 10 ms in, 50 ms out and 15 ms of silence, so it starts at
 * zero and its last 10 ms are silent. */
const shaped = (seconds: number, f: (t: number) => number) => (t: number) => f(t) * Math.max(0, Math.min(1, t / 0.01, (seconds - 0.015 - t) / 0.05));
const near = (a: number | null, b: number, tol: number, what: string) => assert.ok(a !== null && Math.abs(a - b) <= tol, `${what}: ${a} is not within ${tol} of ${b}`);

// ---------------------------------------------------------------- statistics

test('loudness: a −20 dBFS 997 Hz tone reads −20 LUFS in stereo and as mono (measured as it plays)', () => {
  const stereo = measure(signal(4, 2, sine(997, 0.1)), 2);
  near(stereo.integratedLufs, -20, 0.1, 'stereo integrated');
  near(stereo.momentaryMaxLufs, -20, 0.1, 'stereo momentary');
  near(stereo.shortTermMaxLufs, -20, 0.1, 'stereo short-term');
  const mono = measure(signal(4, 1, sine(997, 0.1)), 1);
  near(mono.integratedLufs, -20, 0.1, 'mono integrated');
  assert.equal(mono.correlation, null);
  assert.equal(mono.monoDropLu, null);
  near(stereo.samplePeakDb, -20, 0.01, 'sample peak');
});

test('short sounds: integrated null under 0.4 s, short-term null under 3 s, momentary always a number', () => {
  const short = measure(signal(0.2, 2, sine(997, 0.5)), 2);
  assert.equal(short.integratedLufs, null);
  assert.equal(short.shortTermMaxLufs, null);
  assert.equal(typeof short.momentaryMaxLufs, 'number');
  assert.ok(short.momentaryMaxLufs > -30 && short.momentaryMaxLufs < -6, 'padded to 400 ms with silence');
  const two = measure(signal(2.5, 2, sine(997, 0.5)), 2);
  assert.notEqual(two.integratedLufs, null);
  assert.equal(two.shortTermMaxLufs, null);
  const silent = measure(new Float32Array(9600), 2);
  assert.equal(silent.samplePeakDb, DB_FLOOR);
  assert.equal(silent.momentaryMaxLufs, DB_FLOOR);
  assert.equal(silent.integratedLufs, null);
  assert.equal(silent.correlation, null);
});

test('true peak finds the peak between samples', () => {
  // A quarter-rate sine with a 45° phase: every sample is ±0.707, the waveform reaches ±1 between them.
  const between = signal(0.5, 1, (_t, _c, i) => Math.sin((Math.PI * i) / 2 + Math.PI / 4));
  const s = measure(between, 1);
  near(s.samplePeakDb, -3.01, 0.01, 'sample peak');
  near(s.truePeakDb, 0, 0.15, 'true peak');
  near(truePeakDb(between, 1), 0, 0.15, 'truePeakDb');
  // On a low tone the oversampled peak equals the sample peak.
  near(truePeakDb(signal(0.5, 2, sine(100, 0.5)), 2), 20 * Math.log10(0.5), 0.01, 'low tone');
});

test('sample statistics: dc, clipped runs, head, tail', () => {
  const pcm = new Float32Array(4800);
  pcm.fill(0.25);
  const dc = measure(pcm, 1);
  near(dc.dc, 0.25, 1e-6, 'dc');
  const clipped = signal(0.1, 1, (_t, _c, i) => (i >= 100 && i < 103 ? 1 : i >= 200 && i < 201 ? 1 : i >= 300 && i < 305 ? -1 : 0));
  assert.equal(measure(clipped, 1).clippedRuns, 2, 'runs of 2 or more only');
  const late = signal(0.5, 1, (_t, _c, i) => (i >= 4800 ? 0.5 : 0));
  near(measure(late, 1).headMs, 100, 0.01, 'head');
  const ending = signal(0.5, 1, (_t, _c, i) => (i === 24000 - 100 ? 0.1 : 0));
  near(measure(ending, 1).tailDb, -20, 0.01, 'tail over the last 10 ms');
  assert.equal(measure(new Float32Array(480), 1).headMs, 10, 'never above −60 dBFS: the whole length');
});

test('spectrum: sub, voice band, air and centroid of pure tones', () => {
  near(measure(signal(1, 1, sine(20, 0.5)), 1).subDb, 0, 0.3, 'a 20 Hz tone is all sub');
  const voice = measure(signal(1, 1, sine(2000, 0.5)), 1);
  near(voice.voiceBandDb, 20 * Math.log10(0.5 / Math.SQRT2), 0.2, 'band RMS of a 2 kHz tone');
  near(voice.centroidHz, 2000, 15, 'centroid');
  assert.ok(voice.subDb < -60);
  assert.ok(voice.airDb < -40, 'nothing above 8 kHz');
  const air = measure(signal(1, 1, (t) => sine(12000, 0.3)(t) + sine(1000, 0.03)(t)), 1);
  near(air.airDb, 20, 0.5, '12 kHz at 20 dB over 1 kHz');
  const long = measure(signal(30, 1, sine(2000, 0.5)), 1);
  near(long.voiceBandDb, voice.voiceBandDb, 0.1, 'a long sound measures on a bounded set of frames');
});

test('stereo: correlation and mono drop', () => {
  const same = measure(signal(1, 2, sine(440, 0.3)), 2);
  near(same.correlation, 1, 1e-3, 'identical sides');
  near(same.monoDropLu, 0, 0.01, 'no drop');
  const opposite = measure(signal(1, 2, (t, c) => (c ? -1 : 1) * sine(440, 0.3)(t)), 2);
  near(opposite.correlation, -1, 1e-3, 'opposite sides');
  assert.ok((opposite.monoDropLu ?? 0) > 100, 'cancels in mono');
  const oneSide = measure(signal(1, 2, (t, c) => (c ? 0 : sine(440, 0.3)(t))), 2);
  assert.equal(oneSide.correlation, null, 'a silent side has no correlation');
});

test('shiftStats moves exactly the level-dependent values', () => {
  const s = measure(signal(4, 2, shaped(4, sine(997, 0.1))), 2);
  const t = shiftStats(s, -6);
  for (const k of ['samplePeakDb', 'truePeakDb', 'integratedLufs', 'momentaryMaxLufs', 'shortTermMaxLufs', 'tailDb', 'voiceBandDb'] as const) near(t[k] as number, (s[k] as number) <= DB_FLOOR ? DB_FLOOR : (s[k] as number) - 6, 0.011, k);
  near(shiftStats({...s, tailDb: -50}, -6).tailDb, -56, 1e-9, 'tail');
  for (const k of ['durationSec', 'channels', 'dc', 'clippedRuns', 'headMs', 'subDb', 'airDb', 'centroidHz', 'correlation', 'monoDropLu'] as const) assert.equal(t[k], s[k], k);
  // Measuring the scaled sound agrees with the derived stats.
  const measured = measure(scaled(signal(4, 2, shaped(4, sine(997, 0.1))), -6), 2);
  near(measured.integratedLufs, t.integratedLufs as number, 0.02, 'integrated');
  near(measured.truePeakDb, t.truePeakDb, 0.02, 'true peak');
  assert.equal(shiftStats({...s, tailDb: DB_FLOOR}, 12).tailDb, DB_FLOOR, 'silence stays silence');
});

test('nonFiniteCount and pcmSha256', () => {
  const pcm = Float32Array.from([0, Number.NaN, 1, Number.POSITIVE_INFINITY]);
  assert.equal(nonFiniteCount(pcm), 2);
  assert.equal(pcmSha256(Float32Array.from([0.5, -0.5])), pcmSha256(Float32Array.from([0.5, -0.5])));
  assert.notEqual(pcmSha256(Float32Array.from([0.5, -0.5])), pcmSha256(Float32Array.from([0.5, -0.25])));
  assert.match(pcmSha256(pcm), /^[0-9a-f]{64}$/);
});

// ---------------------------------------------------------------- checks

const checksFor = (pcm: Float32Array, channels: 1 | 2, over: Partial<ChecksInput> = {}) => {
  const raw = measure(pcm, channels);
  const cls = over.cls ?? 'hard';
  return runChecks({raw, pcm, channels, cls, level: levelFor(cls), bakeDb: 0, window: CLASS_LEVELS[cls].window, nonFinite: nonFiniteCount(pcm), voiceSpeechBandDb: null, seed: 1, renderSha256: 'x', ...over});
};
const byId = (checks: ReturnType<typeof runChecks>) => Object.fromEntries(checks.map((c) => [c.id, c]));

test('a clean sound passes every blocking check', () => {
  const pcm = signal(0.6, 2, shaped(0.6, sine(300, 0.3)));
  const checks = checksFor(pcm, 2, {bakeDb: -6});
  assert.equal(checksOk(checks), true, JSON.stringify(checks.filter((c) => !c.pass)));
  assert.deepEqual(failedBlocking(checks), []);
});

test('each blocking check catches its fault and gives its hint', () => {
  const click = byId(checksFor(signal(0.6, 1, sine(300, 0.3)), 1, {transientMs: 0}));
  // A sine starts at zero; start with a cosine for a click.
  const start = byId(checksFor(signal(0.6, 1, (t) => 0.3 * Math.cos(2 * Math.PI * 300 * t) * Math.min(1, (0.6 - t) / 0.05)), 1));
  assert.equal(start['start-click'].pass, false);
  assert.equal(start['start-click'].hint, 'start from zero: add a 0.5–2 ms ramp');
  assert.equal(click.tail.pass, false, 'no fade out');
  assert.equal(click.tail.hint, 'fade out over 10–50 ms so the last 10 ms are silent');
  assert.equal(byId(checksFor(signal(0.6, 1, sine(300, 0.3)), 1, {cls: 'bed', level: levelFor('bed')})).tail, undefined, 'a bed may run to its end');

  const clip = byId(checksFor(signal(0.6, 1, shaped(0.6, (t) => Math.max(-1, Math.min(1, 3 * Math.sin(2 * Math.PI * 300 * t))))), 1));
  assert.equal(clip.clip.pass, false);
  const nan = signal(0.6, 1, shaped(0.6, sine(300, 0.3)));
  nan[100] = Number.NaN;
  assert.equal(byId(checksFor(nan, 1)).finite.pass, false);
  assert.equal(byId(checksFor(new Float32Array(28800), 1)).audible.pass, false);
  const offset = signal(0.6, 1, (t) => shaped(0.6, sine(300, 0.3))(t) + (t > 0.01 && t < 0.55 ? 0.01 : 0));
  assert.equal(byId(checksFor(offset, 1)).dc.pass, false);
  const opposite = byId(checksFor(signal(0.6, 2, (t, c) => (c ? -1 : 1) * shaped(0.6, sine(300, 0.3))(t)), 2));
  assert.equal(opposite.stereo.pass, false);
  assert.equal(opposite.stereo.hint, 'the sides cancel in mono');
});

test('level-dependent checks judge the sound after the bake gain', () => {
  const pcm = signal(0.6, 2, shaped(0.6, sine(2000, 0.5)));
  const hot = byId(checksFor(pcm, 2, {bakeDb: 6, maxRelVoiceLu: -14.2}));
  assert.equal(hot['true-peak'].pass, false);
  assert.match(hot['true-peak'].hint ?? '', /highest reachable relVoiceLu is -14\.2/);
  assert.equal(byId(checksFor(pcm, 2, {bakeDb: -6}))['true-peak'].pass, true);
  assert.equal(byId(checksFor(pcm, 2, {bakeDb: -6}))['voice-band'], undefined, 'only for sounds over speech');
  const raw = measure(pcm, 2);
  const over = byId(checksFor(pcm, 2, {bakeDb: -6, overSpeech: true, voiceSpeechBandDb: raw.voiceBandDb}));
  assert.equal(over['voice-band'].pass, false, 'the same band level as the speech');
  const quiet = byId(checksFor(pcm, 2, {bakeDb: -20, overSpeech: true, voiceSpeechBandDb: raw.voiceBandDb}));
  assert.equal(quiet['voice-band'].pass, true, '20 dB under it');
  assert.equal(byId(checksFor(pcm, 2, {bakeDb: -6}))['peak-headroom'].pass, true);
  assert.equal(byId(checksFor(pcm, 2, {bakeDb: 4}))['peak-headroom'].pass, false);
  assert.equal(byId(checksFor(pcm, 2, {bakeDb: 4}))['peak-headroom'].blocking, false);
});

test('advisory checks: transient, sub, harsh, level window, variation', () => {
  const hit = signal(0.6, 1, (t) => (t < 0.002 ? 0 : 0.8 * Math.exp(-(t - 0.002) * 40) * Math.sin(2 * Math.PI * 200 * t)) * Math.min(1, (0.6 - t) / 0.05));
  assert.equal(byId(checksFor(hit, 1, {transientMs: 2})).transient.pass, true);
  assert.equal(byId(checksFor(hit, 1, {transientMs: 500})).transient.pass, false);
  const rumble = signal(0.6, 1, shaped(0.6, sine(20, 0.3)));
  assert.equal(byId(checksFor(rumble, 1)).sub.pass, false);
  assert.equal(byId(checksFor(rumble, 1, {boom: true})).sub.pass, true);
  const hiss = signal(0.6, 1, shaped(0.6, sine(12000, 0.3)));
  assert.equal(byId(checksFor(hiss, 1)).harsh.pass, false);
  assert.equal(byId(checksFor(hiss, 1, {bright: true})).harsh.pass, true);
  assert.equal(byId(checksFor(hiss, 1, {level: {measure: 'momentary', relVoiceLu: -40}}))['level-window'].pass, false);
  assert.equal(byId(checksFor(hiss, 1, {parent: {seed: 1, renderSha256: 'y'}})).variation.pass, false, 'same seed as the parent');
  assert.equal(byId(checksFor(hiss, 1, {parent: {seed: 2, renderSha256: 'y'}})).variation.pass, true);
  for (const c of ['transient', 'sub', 'harsh', 'level-window', 'variation']) assert.equal(byId(checksFor(hit, 1, {transientMs: 500, parent: {seed: 1, renderSha256: 'x'}}))[c]?.blocking ?? false, false, c);
});

// ---------------------------------------------------------------- levels

const statsWith = (over: Partial<SfxStats>): SfxStats => ({...measure(signal(0.5, 2, sine(997, 0.1)), 2), ...over});

test('class table: every default sits inside its window; levelFor fills the class measure', () => {
  for (const [cls, l] of Object.entries(CLASS_LEVELS)) assert.ok(l.rel >= l.window[0] && l.rel <= l.window[1], cls);
  assert.deepEqual(levelFor('bed'), {measure: 'integrated', relVoiceLu: -23});
  assert.deepEqual(levelFor('hard', {relVoiceLu: -12}), {measure: 'momentary', relVoiceLu: -12});
  assert.deepEqual(levelFor('foley', {measure: 'integrated', relVoiceLu: -20}), {measure: 'integrated', relVoiceLu: -20});
});

test('bake gain: g = (A + rel) − M; too hot names the highest reachable level', () => {
  const raw = statsWith({momentaryMaxLufs: -30, integratedLufs: -32, truePeakDb: -12});
  assert.deepEqual(bakeGain(raw, {measure: 'momentary', relVoiceLu: -9}, -16), {bakeDb: 5, tooHot: false, maxRelVoiceLu: -3});
  assert.equal(bakeGain(raw, {measure: 'integrated', relVoiceLu: -23}, -16).bakeDb, -7);
  // A short bed has no integrated loudness: its momentary maximum stands in.
  assert.equal(bakeGain({...raw, integratedLufs: null}, {measure: 'integrated', relVoiceLu: -23}, -16).bakeDb, -9);
  // −3 lands exactly on the −1 dBTP ceiling; −2 is over it.
  assert.equal(bakeGain(raw, {measure: 'momentary', relVoiceLu: -3}, -16).tooHot, false);
  const hot = bakeGain(raw, {measure: 'momentary', relVoiceLu: -2}, -16);
  assert.equal(hot.tooHot, true);
  assert.equal(hot.maxRelVoiceLu, -3);
  assert.equal(bakeGain(raw, {measure: 'momentary', relVoiceLu: -9}, NO_VOICE_ANCHOR_LUFS).bakeDb, 3);
  assert.deepEqual(bakeGain(statsWith({momentaryMaxLufs: DB_FLOOR}), {measure: 'momentary', relVoiceLu: -9}, -16), {bakeDb: 0, tooHot: false, maxRelVoiceLu: 0});
});

test('scaled keeps samples inside ±1 and silences non-finite ones', () => {
  assert.deepEqual([...scaled(Float32Array.from([0.5, -0.5, 0.9, Number.NaN]), 6.0206)].map((v) => Math.round(v * 1000) / 1000), [1, -1, 1, 0]);
});

test('ducking: on means an amount above zero; the depth is −20·log10(1 − amount)', () => {
  assert.deepEqual(duckingOf(DEFAULT_DUCK), {on: false, amount: 0, thresholdDb: -40, depthDb: 0, spectral: false});
  assert.equal(duckingOf({...DEFAULT_DUCK, amount: 0.75}).depthDb, 12);
  assert.equal(duckingOf({...DEFAULT_DUCK, amount: 1}).depthDb, 120);
});

test('voice level: streamed one block at a time, cached per file and timings, null without a voice', async () => {
  const project = path.join(root, 'voice-project');
  fs.mkdirSync(path.join(project, 'assets'), {recursive: true});
  const voice = path.join(project, 'assets', 'voiceover.wav');
  // 5 s: speech-like 2 kHz bursts at −20 dBFS inside two word spans, silence elsewhere.
  const words = [
    {start: 0.5, end: 1.5},
    {start: 2.5, end: 4.0},
  ];
  const inWord = (t: number) => words.some((w) => t >= w.start && t < w.end);
  const speech = (t: number) => (inWord(t) ? sine(2000, 0.1)(t) : 0);
  fs.writeFileSync(voice, encodeWavF32(signal(5, 1, speech), 1));
  const asPlayed = measure(signal(5, 2, speech), 2);
  const realFrames = sfxDeps.wav.frames;
  const saved = {projectDir: sfxDeps.projectDir, readTimings: sfxDeps.readTimings, frames: sfxDeps.wav.frames};
  let reads = 0;
  let open = 0;
  let maxOpen = 0;
  let maxN = 0;
  sfxDeps.projectDir = () => project;
  sfxDeps.readTimings = (async () => ({words})) as unknown as typeof sfxDeps.readTimings;
  sfxDeps.wav.frames = async (file, from, n) => {
    reads++;
    open++;
    maxOpen = Math.max(maxOpen, open);
    maxN = Math.max(maxN, n);
    try {
      return await realFrames(file, from, n);
    } finally {
      open--;
    }
  };
  try {
    forgetVoiceLevel();
    const v = await voiceLevel('p1');
    assert.ok(v);
    // The mono voice reads what it reads played on both sides.
    near(v.loudnessLufs, asPlayed.integratedLufs as number, 0.05, 'voice loudness');
    near(v.speechBandDb, 20 * Math.log10(0.1 / Math.SQRT2), 0.5, 'speech band over the words');
    assert.equal(maxOpen, 1, 'one read at a time');
    assert.ok(maxN <= VOICE_BLOCK, 'never more than one block per read');
    assert.equal(reads, Math.ceil((5 * RATE) / VOICE_BLOCK));
    await voiceLevel('p1');
    assert.equal(reads, Math.ceil((5 * RATE) / VOICE_BLOCK), 'cached');
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(voice, later, later);
    await voiceLevel('p1');
    assert.equal(reads, 2 * Math.ceil((5 * RATE) / VOICE_BLOCK), 'a changed file is measured again');
    fs.rmSync(voice);
    assert.equal(await voiceLevel('p1'), null);
  } finally {
    Object.assign(sfxDeps, {projectDir: saved.projectDir, readTimings: saved.readTimings});
    sfxDeps.wav.frames = saved.frames;
  }
});

// ---------------------------------------------------------------- WAV

test('WAV: float round trip, integer and extensible formats, refusals', () => {
  const pcm = Float32Array.from([0, 0.5, -0.25, 1, -1, 0.125]);
  const back = decodeWav(encodeWavF32(pcm, 2));
  assert.equal(back.channels, 2);
  assert.equal(back.frames, 3);
  assert.equal(back.sampleRate, 48000);
  assert.deepEqual([...back.pcm], [...pcm]);

  const header = (tag: number, channels: number, bits: number, data: Buffer, extensible = false) => {
    const fmtLen = extensible ? 40 : 16;
    const b = Buffer.alloc(12 + 8 + fmtLen + 8 + data.length);
    b.write('RIFF', 0, 'ascii');
    b.writeUInt32LE(b.length - 8, 4);
    b.write('WAVE', 8, 'ascii');
    b.write('fmt ', 12, 'ascii');
    b.writeUInt32LE(fmtLen, 16);
    b.writeUInt16LE(extensible ? 0xfffe : tag, 20);
    b.writeUInt16LE(channels, 22);
    b.writeUInt32LE(48000, 24);
    b.writeUInt32LE((48000 * channels * bits) / 8, 28);
    b.writeUInt16LE((channels * bits) / 8, 32);
    b.writeUInt16LE(bits, 34);
    if (extensible) b.writeUInt16LE(tag, 20 + 24);
    b.write('data', 20 + fmtLen, 'ascii');
    b.writeUInt32LE(data.length, 24 + fmtLen);
    data.copy(b, 28 + fmtLen);
    return b;
  };
  const s16 = Buffer.alloc(4);
  s16.writeInt16LE(16384, 0);
  s16.writeInt16LE(-32768, 2);
  assert.deepEqual([...decodeWav(header(1, 1, 16, s16)).pcm], [0.5, -1]);
  const s24 = Buffer.alloc(6);
  s24.writeIntLE(4194304, 0, 3);
  s24.writeIntLE(-8388608, 3, 3);
  assert.deepEqual([...decodeWav(header(1, 2, 24, s24)).pcm], [0.5, -1]);
  const f32 = Buffer.alloc(8);
  f32.writeFloatLE(0.25, 0);
  f32.writeFloatLE(-0.75, 4);
  const ext = decodeWav(header(3, 1, 32, f32, true));
  assert.deepEqual([...ext.pcm], [0.25, -0.75]);
  assert.equal(ext.format, 'f32');
  assert.throws(() => decodeWav(header(1, 3, 16, Buffer.alloc(6))), SfxWavError);
  assert.throws(() => decodeWav(Buffer.from('not a wav at all')), /RIFF/);
  assert.throws(() => decodeWav(header(1, 1, 8, Buffer.alloc(2))), /unsupported/);
});

// ---------------------------------------------------------------- drafts

const newDraft = (bytes = 400): NewDraft => {
  const pcm = new Float32Array(bytes / 4);
  return {
    pcm,
    frames: pcm.length,
    channels: 1,
    recipe: {v: 1, engine: 'python', engineVersion: 'x', code: 'c', seed: 1, durationSec: 0.1, channels: 1, class: 'hard', request: '', transientMs: null, renderSha256: 'h'},
    rawStats: statsWith({}),
    nonFinite: 0,
    name: 'n',
    cls: 'hard',
    level: null,
    flags: {},
  };
};

test('drafts: the ninth of a launch drops its least recently used; ids are short and unique', () => {
  let clock = 1000;
  const store = createDraftStore({now: () => clock++, log: () => {}});
  const launch = {};
  const ids = Array.from({length: 8}, () => store.add(launch, newDraft()).draft.id);
  for (const id of ids) assert.match(id, /^d-[0-9a-f]{6}$/);
  assert.equal(new Set(ids).size, 8);
  store.get(launch, ids[0]);
  const ninth = store.add(launch, newDraft());
  assert.deepEqual(ninth.dropped, [ids[1]], 'the first was used again, so the second goes');
  assert.equal(store.get(launch, ids[1]), undefined);
  assert.equal(store.held(launch), 8);
  assert.equal(store.remove(launch, ids[0]), true);
  assert.equal(store.remove(launch, ids[0]), false);
  assert.equal(store.dropOwner(launch), 7);
  assert.equal(store.count(), 0);
  assert.equal(store.totalBytes(), 0);
});

test('drafts: all launches together stay under the memory limit, dropping the least recently used of all', () => {
  let clock = 0;
  const store = createDraftStore({now: () => clock++, log: () => {}, totalBytes: 1000});
  const a = {};
  const b = {};
  const first = store.add(a, newDraft(400)).draft.id;
  const second = store.add(b, newDraft(400)).draft.id;
  const third = store.add(b, newDraft(400));
  assert.deepEqual(third.dropped, [], "the dropped draft was another launch's");
  assert.equal(store.get(a, first), undefined);
  assert.ok(store.get(b, second));
  assert.equal(store.totalBytes(), 800);
});

test.after(() => {
  fs.rmSync(root, {recursive: true, force: true});
});
