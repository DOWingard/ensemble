// The project mix as a file: made from the stored voiceover and samples through the audio graph,
// keyed by everything that is heard and nothing else, made once however many ask for it, and kept
// until a newer one replaces it.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {DEVICES, type Device} from '@ensemble/fx';
import type {MixStats} from '../shared/audioMix';
import {LIMITER_CEILING} from '../shared/limiter';
import {click, constant, noise, tone, writeAudioProject, writeWav, type AudioProjectOptions, type Signal, type WavSpec} from './helpers/audio';

// CONFIG reads the projects folder at import time, so it is set before the modules load.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-projectmix-'));
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
const mix = await import('../server/audio/mix');
const ops = await import('../server/audio/ops');
const audioStore = await import('../server/audio/store');
const {forgetWavsUnder, openWavCount} = await import('../server/audio/wav');
const {updateProject} = await import('../server/projects/store');

after(() => {
  forgetWavsUnder(root);
  fs.rmSync(root, {recursive: true, force: true});
});

const R = 48000;
const ctx = {by: 'user' as const, trace: 'test'};
let serial = 0;
/** A project whose video is exactly as long as its voiceover (two narration beats). */
const project = (opts: AudioProjectOptions = {}) => {
  const id = `mix-${String(serial++).padStart(4, '0')}`;
  return {id, dir: writeAudioProject(path.join(root, 'projects'), id, {beats: [0, (opts.seconds ?? 4) / 2], ...opts}).dir};
};
const sample = async (id: string, name: string, spec: Partial<WavSpec>, signal: Signal, folder = '') =>
  (await ops.importSample(id, {file: writeWav(path.join(root, 'in', `${serial++}.wav`), {frames: 480, channels: 1, encoding: 's16', ...spec}, signal), name, folder, origin: 'import'}, ctx)).sample;
/** The frames of an audio file as stereo floats. */
const decode = (file: string): {l: Float32Array; r: Float32Array} => {
  const raw = execFileSync('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-i', file, '-f', 'f32le', '-ac', '2', '-ar', String(R), 'pipe:1'], {maxBuffer: 1 << 28});
  const all = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  return {l: all.filter((_, i) => i % 2 === 0), r: all.filter((_, i) => i % 2 === 1)};
};
const probe = (file: string) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name,sample_rate,channels,bits_per_raw_sample,duration_ts', '-of', 'json', file]).toString()).streams[0];
const mixDirs = (dir: string) => (fs.existsSync(path.join(dir, '.studio', 'preview')) ? fs.readdirSync(path.join(dir, '.studio', 'preview')).filter((n) => n.startsWith('mix-')).sort() : []);
const made = (id: string) => mix.withProjectMix(id, 'test', async (m) => ({...m}));

test('the mix file is the voiceover and the clips, each frame where the mix puts it', async () => {
  const {id, dir} = project({seconds: 2, voice: constant(0.25)});
  const hit = await sample(id, 'hit', {frames: 480}, click(0, 0.5));
  const {channel} = await ops.addChannel(id, ctx);
  const at = R + 7;
  await ops.placeClip(id, channel, {sample: hit.id, start: at / R}, ctx);

  const m = await made(id);
  assert.match(m.key, /^[0-9a-f]{12}$/);
  assert.equal(m.rel, `.studio/preview/mix-${m.key}/mix.flac`);
  assert.equal(m.abs, path.join(dir, m.rel));
  assert.deepEqual([m.seconds, m.missing], [2, []]);
  // Lossless, 48 kHz stereo, exactly as long as the video.
  assert.deepEqual(probe(m.abs), {codec_name: 'flac', sample_rate: '48000', channels: 2, bits_per_raw_sample: '24', duration_ts: 2 * R});
  const {l, r} = decode(m.abs);
  assert.equal(l.length, 2 * R);
  for (let t = 0; t < 2 * R; t++) {
    const want = t === at ? 0.75 : 0.25;
    if (Math.abs(l[t] - want) > 1e-6 || Math.abs(r[t] - want) > 1e-6) assert.fail(`frame ${t}: ${l[t]} / ${r[t]} for ${want}`);
  }
  // What was measured is kept beside the file.
  const stats = m.stats as MixStats;
  assert.deepEqual([stats.seconds, stats.limitedDb, stats.limitedFrames, stats.channels], [2, 0, 0, 2]);
  assert.ok(Math.abs(stats.peakDb! - 20 * Math.log10(0.75)) < 1e-3);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(path.dirname(m.abs), 'mix.json'), 'utf8')), {stats});
});

test('a mix is made once: later requests and requests at the same time use the same file', async () => {
  const {id, dir} = project({seconds: 1});
  const [a, b] = await Promise.all([made(id), made(id)]);
  assert.equal(a.abs, b.abs);
  // Both were handed what the one run measured.
  assert.equal(a.stats, b.stats);
  const first = fs.statSync(a.abs);
  const again = await made(id);
  assert.deepEqual([again.key, again.stats], [a.key, a.stats]);
  assert.notEqual(again.stats, a.stats, 'read back from the record beside the file');
  assert.deepEqual([fs.statSync(a.abs).ino, fs.statSync(a.abs).mtimeMs], [first.ino, first.mtimeMs]);
  assert.deepEqual(mixDirs(dir), [`mix-${a.key}`]);
  // Without its record the file still serves; only the measurements are unknown.
  fs.rmSync(path.join(path.dirname(a.abs), 'mix.json'));
  assert.equal((await made(id)).stats, null);
  fs.writeFileSync(path.join(path.dirname(a.abs), 'mix.json'), 'not json');
  assert.equal((await made(id)).stats, null);
  const info = await mix.projectMixInfo(id);
  assert.deepEqual(info, {url: `/api/projects/${id}/files/.studio/preview/mix-${a.key}/mix.flac`, key: a.key, missing: [], stats: null});
});

test('the key of the mix changes exactly when something that is heard changes; working it out reads no audio', async () => {
  const {id, dir} = project({seconds: 3});
  const bed = await sample(id, 'bed', {frames: 2 * R, channels: 2}, tone(220, 0.1));
  const hit = await sample(id, 'hit', {frames: 480}, click(0, 0.5), 'sfx');
  const {channel} = await ops.addChannel(id, ctx);
  const placed = await ops.placeClip(id, channel, {sample: bed.id, start: 0.5}, ctx);
  await ops.setDuck(id, {amount: 0.5}, ctx);
  const gate = (params: Record<string, unknown> = {}, on = true): Device => ({uid: 'g1', type: 'gate', on, collapsed: false, params: {...DEVICES.gate.defaultParams(), ...params}}) as Device;
  await ops.setChannelFx(id, channel, [gate()], ctx);

  forgetWavsUnder(root);
  const key = async () => {
    const k = await mix.projectMixKey(id);
    assert.match(k ?? '', /^[0-9a-f]{12}$/);
    return k as string;
  };
  let k = await key();
  assert.equal(await key(), k);
  assert.equal(openWavCount(), 0, 'no audio file was opened for the key');
  assert.deepEqual(mixDirs(dir), [], 'and no file was made');

  const same = async (what: string, change: () => Promise<unknown>) => {
    await change();
    assert.equal(await key(), k, what);
  };
  const differs = async (what: string, change: () => Promise<unknown>) => {
    await change();
    const next = await key();
    assert.notEqual(next, k, what);
    k = next;
  };

  await same('the picture fade', () => ops.setVideoFade(id, {fadeIn: 1, fadeOut: 1}, ctx));
  await same('a sample renamed', () => ops.renameSample(id, bed.id, 'the bed', ctx));
  await same('a sample moved to another folder', () => ops.moveSample(id, bed.id, 'sfx', ctx));
  await same('a sample that no clip plays', () => sample(id, 'spare', {}, constant(0.1)));
  await same('an empty channel', () => ops.addChannel(id, ctx));
  let muted = '';
  await same('a muted channel with a clip', async () => {
    muted = (await ops.addChannel(id, ctx)).channel;
    await ops.setChannel(id, muted, {mute: true}, ctx);
    await ops.placeClip(id, muted, {sample: hit.id, start: 1}, ctx);
  });
  await same('what a muted channel holds', () => ops.placeClip(id, muted, {sample: hit.id, start: 2, gain: 0.5}, ctx));
  await same('an anchor', () => ops.updateClip(id, placed.clip.id, {anchor: null}, ctx));
  await same('how an effect is shown', () => ops.setChannelFx(id, channel, [{...gate(), uid: 'other', collapsed: true}], ctx));
  await same('a switched-off effect', () => ops.setChannelFx(id, channel, [gate(), {...gate({threshold: -10}, false), uid: 'g2'}], ctx));
  await same('the name of the project', () => updateProject(id, (p) => void (p.name = 'Another title')));
  await same('a clip that starts after the end of the video', () => ops.placeClip(id, channel, {sample: hit.id, start: 30}, ctx));

  await differs('the voiceover fader', () => ops.setChannel(id, 'a1', {gain: 0.5}, ctx));
  await differs('a fade of the voiceover', () => ops.setChannel(id, 'a1', {fadeOut: 0.5}, ctx));
  await differs('a channel fader', () => ops.setChannel(id, channel, {gain: 0.7}, ctx));
  await differs('a clip moved by one frame', () => ops.updateClip(id, placed.clip.id, {start: 0.5 + 1 / R}, ctx));
  await differs('a clip gain', () => ops.updateClip(id, placed.clip.id, {gain: 0.5}, ctx));
  await differs('a clip trimmed', () => ops.updateClip(id, placed.clip.id, {out: 1}, ctx));
  await differs('a clip more', () => ops.placeClip(id, channel, {sample: hit.id, start: 1}, ctx));
  await differs('the muted channel sounding', () => ops.setChannel(id, muted, {mute: false}, ctx));
  await differs('ducking depth', () => ops.setDuck(id, {amount: 0.6}, ctx));
  await differs('spectral ducking', () => ops.setDuck(id, {spectral: true}, ctx));
  await differs('ducking off', () => ops.setDuck(id, {amount: 0}, ctx));
  await differs('a parameter of an effect', () => ops.setChannelFx(id, channel, [gate({threshold: -30})], ctx));
  await differs('an effect on the master', () => ops.setChannelFx(id, 'master', [gate()], ctx));
  await differs('the voiceover muted', () => ops.setChannel(id, 'a1', {mute: true}, ctx));
  await differs('the content of a sample', () => ops.replaceSample(id, bed.id, writeWav(path.join(root, 'in', 'new-bed.wav'), {frames: 2 * R, channels: 2}, tone(330, 0.1)), ctx));
  await differs('the voiceover file', async () => {
    writeWav(path.join(dir, 'assets', 'voiceover.wav'), {frames: 3 * R, channels: 1, encoding: 's24'}, tone(200, 0.2));
  });
  assert.equal(openWavCount() <= 1, true, 'only the import of new content read a file');
  assert.deepEqual(mixDirs(dir), []);
});

test('a newer mix replaces the older ones, except one a render still reads', async () => {
  const {id, dir} = project({seconds: 1});
  const first = await made(id);
  await ops.setChannel(id, 'a1', {gain: 0.5}, ctx);
  const second = await made(id);
  assert.notEqual(second.key, first.key);
  assert.deepEqual(mixDirs(dir), [`mix-${second.key}`]);

  // While something reads a mix, a mix of newer settings leaves it in place.
  let third = '';
  await mix.withProjectMix(id, 'render', async (held) => {
    assert.equal(held.key, second.key);
    await ops.setChannel(id, 'a1', {gain: 0.25}, ctx);
    third = (await made(id)).key;
    assert.deepEqual(mixDirs(dir), [`mix-${second.key}`, `mix-${third}`].sort());
    assert.ok(fs.existsSync(held.abs));
  });
  // Once nothing reads it, the next mix clears it away.
  await ops.setChannel(id, 'a1', {gain: 0.125}, ctx);
  const fourth = await made(id);
  assert.deepEqual(mixDirs(dir), [`mix-${fourth.key}`]);
  // Going back to earlier settings makes that mix again under its earlier key.
  await ops.setChannel(id, 'a1', {gain: 0.5}, ctx);
  assert.equal((await made(id)).key, second.key);
});

test('clips whose sample file is gone are left out, named, and the rest is mixed', async () => {
  const {id, dir} = project({seconds: 1, voice: constant(0.25)});
  const whoosh = await sample(id, 'whoosh', {frames: 4800}, constant(0.5), 'sfx');
  const hit = await sample(id, 'hit', {frames: 4800}, constant(0.125));
  const a = (await ops.addChannel(id, ctx)).channel;
  const b = (await ops.addChannel(id, ctx)).channel;
  await ops.placeClip(id, a, {sample: hit.id, start: 0.5}, ctx);
  await ops.placeClip(id, b, {sample: whoosh.id, start: 0.25}, ctx);
  await ops.placeClip(id, b, {sample: whoosh.id, start: 0.5}, ctx);
  const whole = await made(id);
  assert.deepEqual(whole.missing, []);

  // The file disappears between two runs of the application.
  fs.rmSync(path.join(dir, 'audio', 'sfx', 'whoosh.wav'));
  audioStore.forgetAudio(dir);
  const m = await made(id);
  assert.notEqual(m.key, whole.key);
  assert.deepEqual(m.missing, ['whoosh (A3)', 'whoosh (A3)']);
  const {l} = decode(m.abs);
  for (let t = 0; t < R; t += 101) assert.ok(Math.abs(l[t] - (0.25 + (t >= R / 2 && t < R / 2 + 4800 ? 0.125 : 0))) < 1e-6, `frame ${t}`);
  assert.deepEqual(mix.mixWarnings(m), ['2 clips were left out of the mix: their samples are missing from the project (whoosh).']);
  assert.deepEqual((await mix.projectMixInfo(id)).missing, ['whoosh (A3)', 'whoosh (A3)']);
});

test('what an export says about its sound', () => {
  const stats = (limitedDb: number): MixStats => ({seconds: 10, lufs: -16, peakDb: -1, limitedDb, limitedFrames: 100, channels: 3, ms: 5});
  assert.deepEqual(mix.mixWarnings({missing: [], stats: stats(0)}), []);
  assert.deepEqual(mix.mixWarnings({missing: [], stats: null}), []);
  assert.deepEqual(mix.mixWarnings({missing: ['whoosh (A3)', 'hit (A2)'], stats: null}), ['2 clips were left out of the mix: their samples are missing from the project (whoosh, hit).']);
  assert.deepEqual(mix.mixWarnings({missing: ['whoosh (A12)'], stats: stats(0.1)}), ['1 clip was left out of the mix: its sample is missing from the project (whoosh).']);
  assert.deepEqual(mix.mixWarnings({missing: [], stats: stats(2.13)}), ['The mix was limited by up to 2.1 dB to stay under −1 dBFS.']);
  assert.deepEqual(mix.mixWarnings({missing: [], stats: stats(0.11)}), ['The mix was limited by up to 0.1 dB to stay under −1 dBFS.']);
  assert.deepEqual(mix.mixWarnings({missing: ['a (A2)', 'b (A2)', 'c (A2)', 'd (A2)', 'e (A2)', 'f (A2)', 'g (A2)'], stats: stats(12)}), [
    '7 clips were left out of the mix: their samples are missing from the project (a, b, c, d, e and 2 more).',
    'The mix was limited by up to 12.0 dB to stay under −1 dBFS.',
  ]);
  // A name that itself ends in brackets keeps them.
  assert.deepEqual(mix.mixWarnings({missing: ['take (2) (A4)'], stats: null}), ['1 clip was left out of the mix: its sample is missing from the project (take (2)).']);
});

test('effects, ducking and the limiter in the file: the stored audio through the real chain', async () => {
  // The voiceover speaks in the second half; a loud bed runs under all of it on a channel with a
  // gate that looks 5 ms ahead (240 frames late) and is wide open; a click sits on a second channel.
  const {id} = project({seconds: 2, voice: (i) => (i >= R ? (i % 2 ? 0.5 : -0.5) : 0)});
  const bed = await sample(id, 'bed', {frames: 2 * R, encoding: 'f32'}, constant(0.5));
  const tick = await sample(id, 'tick', {frames: 100, encoding: 'f32'}, click(0, 0.25));
  const a = (await ops.addChannel(id, ctx)).channel;
  const b = (await ops.addChannel(id, ctx)).channel;
  await ops.placeClip(id, a, {sample: bed.id, start: 0}, ctx);
  await ops.placeClip(id, b, {sample: tick.id, start: 0.25}, ctx);
  await ops.setChannelFx(id, a, [{uid: 'g', type: 'gate', on: true, collapsed: false, params: {...DEVICES.gate.defaultParams(), threshold: -80, lookahead: 5}} as Device], ctx);
  await ops.setDuck(id, {amount: 0.75, attack: 0, hold: 0, release: 0}, ctx);

  const m = await made(id);
  const {l} = decode(m.abs);
  // First half: the bed, with the click on its frame although only the bed's channel is late.
  for (let t = 100; t < R - 100; t += 53) assert.ok(Math.abs(l[t] - 0.5) < 1e-4, `frame ${t}: ${l[t]}`);
  assert.ok(Math.abs(l[R / 4] - 0.75) < 1e-4, `the click: ${l[R / 4]}`);
  assert.ok(Math.abs(l[R / 4 - 1] - 0.5) < 1e-4 && Math.abs(l[R / 4 + 1] - 0.5) < 1e-4);
  // Second half: the bed at a quarter, under the voiceover.
  for (let t = R + 2000; t < 2 * R - 2000; t += 53) assert.ok(Math.abs(l[t] - (0.125 + (t % 2 ? 0.5 : -0.5))) < 1e-4, `frame ${t}: ${l[t]}`);
  assert.deepEqual(mix.mixWarnings(m), []);

  // Turned up, the sum would clip: the file stays under −1 dBFS and the export says so.
  await ops.setChannel(id, 'a1', {gain: 1}, ctx);
  await ops.setChannelFx(id, 'master', [{uid: 'u', type: 'eq8', on: true, collapsed: false, params: {...DEVICES.eq8.defaultParams(), output: 12}} as Device], ctx);
  const hot = await made(id);
  const loud = decode(hot.abs);
  let peak = 0;
  for (let t = 0; t < loud.l.length; t++) peak = Math.max(peak, Math.abs(loud.l[t]), Math.abs(loud.r[t]));
  assert.ok(peak <= LIMITER_CEILING + 1e-5 && peak > LIMITER_CEILING - 0.01, `peak ${peak}`);
  assert.ok((hot.stats as MixStats).limitedDb > 3);
  assert.match(mix.mixWarnings(hot)[0], /^The mix was limited by up to \d+\.\d dB to stay under −1 dBFS\.$/);
});

test('a project without a voiceover has no mix', async () => {
  const {id, dir} = project({seconds: 1});
  await updateProject(id, (p) => void (p.audio = null));
  assert.equal(await mix.projectMixKey(id), null);
  await assert.rejects(made(id), /no voiceover/);
  // The project says it has one and the file is not there.
  await updateProject(id, (p) => void (p.audio = {file: 'assets/voiceover.wav', original: 'assets/voiceover.wav', duration: 1}));
  fs.rmSync(path.join(dir, 'assets', 'voiceover.wav'));
  await assert.rejects(made(id), /voiceover file missing: assets\/voiceover\.wav/);
  await assert.rejects(mix.projectMixKey(id), /voiceover file missing/);
  // A voiceover that is not stored audio cannot be mixed, and nothing half-made stays behind.
  fs.writeFileSync(path.join(dir, 'assets', 'voiceover.wav'), 'not a wav file at all');
  await assert.rejects(made(id), /mixing the audio failed: the voiceover could not be read/);
  assert.deepEqual(mixDirs(dir).flatMap((d) => fs.readdirSync(path.join(dir, '.studio', 'preview', d))), []);
  await assert.rejects(mix.projectMixKey('no-such-project'), /not found/);
});

test('the voiceover alone, of any stored kind, comes out as it went in', async () => {
  const hiss = noise(5, 0.3);
  for (const [encoding, channels] of [['s16', 1], ['s24', 2], ['f32', 2]] as const) {
    const {id, dir} = project({seconds: 1});
    writeWav(path.join(dir, 'assets', 'voiceover.wav'), {frames: R, channels, encoding}, hiss);
    const m = await made(id);
    const {l, r} = decode(m.abs);
    const step = encoding === 's16' ? 1 / 32768 : 1e-6;
    for (let t = 0; t < R; t += 37) {
      assert.ok(Math.abs(l[t] - hiss(t, 0)) <= step, `${encoding} left, frame ${t}`);
      assert.ok(Math.abs(r[t] - hiss(t, channels === 2 ? 1 : 0)) <= step, `${encoding} right, frame ${t}`);
    }
  }
});
