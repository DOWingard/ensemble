// The audio operations: the one way a project's mix and stored audio change. What each operation
// writes and answers, what it refuses and with which code, anchors and re-timing, changes taken
// back, many changes at once, and the routes that reach all of it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import express from 'express';
import {DEVICES, type Device} from '@ensemble/fx';
import {CLIP_ID_RE, SAMPLE_ID_RE, type ProjectAudioView} from '../shared/projectAudio';
import type {AudioMix} from '../shared/audioMix';
import type {Health, Project} from '../shared/types';
import {constant, ramp, timingsFor, tone, writeAudioProject, writeWav, type AudioProjectOptions, type Signal, type WavSpec} from './helpers/audio';

// CONFIG reads its folders at import time, so they are set before the modules load.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-audioops-'));
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
process.env.STUDIO_AUDIO_LIBRARY_DIR = path.join(root, 'library');
const ops = await import('../server/audio/ops');
const audioStore = await import('../server/audio/store');
const library = await import('../server/audio/library');
const {forgetWavsUnder, readFrames} = await import('../server/audio/wav');
const store = await import('../server/projects/store');
const {apiRouter} = await import('../server/routes');
const {CONFIG} = await import('../server/config');

const app = express();
app.use('/api', apiRouter({health: () => ({ok: true}) as Health}));
const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as AddressInfo).port;

after(() => {
  server.close();
  forgetWavsUnder(root);
  fs.rmSync(root, {recursive: true, force: true});
});

const R = 48000;
const ctx = {by: 'user' as const, trace: 'test'};
let serial = 0;
const project = (opts: AudioProjectOptions = {}) => {
  const id = `ops-${String(serial++).padStart(4, '0')}`;
  return {id, dir: writeAudioProject(path.join(root, 'projects'), id, opts).dir};
};
const wavFile = (spec: Partial<WavSpec> = {}, signal: Signal = tone(200 + 13 * serial, 0.2)): string => writeWav(path.join(root, 'in', `${serial++}.wav`), {frames: R, channels: 1, encoding: 's16', ...spec}, signal);
const sample = async (id: string, name: string, folder = '', spec: Partial<WavSpec> = {}) => (await ops.importSample(id, {file: wavFile(spec), name, folder, origin: 'import'}, ctx)).sample;
const onDisk = (dir: string): Project => JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8'));
const refused = (status: number, code: string, more: Record<string, unknown> = {}) => (e: unknown) => {
  const got = e as Record<string, unknown>;
  return got.status === status && got.code === code && Object.entries(more).every(([k, v]) => got[k] === v);
};
const clipsOf = (mix: AudioMix) => mix.channels.flatMap((c) => c.clips.map((k) => [c.id, k.id, k.start] as const));

// ---------------------------------------------------------------- requests

type Answer = {status: number; headers: http.IncomingHttpHeaders; raw: Buffer; body: any};
/** One request to the router, which answers only to the studio's own host name. */
const call = (method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> =>
  new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {host: '127.0.0.1', port, path: `/api${url}`, method, headers: {host: `127.0.0.1:${CONFIG.port}`, ...(data ? {'content-type': 'application/json', 'content-length': String(data.length)} : {}), ...headers}},
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          let parsed: unknown = null;
          try {
            parsed = raw.length ? JSON.parse(raw.toString('utf8')) : null;
          } catch {
            parsed = null;
          }
          resolve({status: res.statusCode ?? 0, headers: res.headers, raw, body: parsed});
        });
      },
    );
    req.on('error', reject);
    req.end(data);
  });

type Part = {name: string; filename?: string; type?: string; data: Buffer | string};
const upload = (url: string, parts: Part[]) => {
  const boundary = `----studio-test-${serial++}`;
  const chunks: Buffer[] = [];
  for (const p of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"${p.filename ? `; filename="${p.filename}"` : ''}\r\n${p.type ? `Content-Type: ${p.type}\r\n` : ''}\r\n`));
    chunks.push(Buffer.isBuffer(p.data) ? p.data : Buffer.from(p.data));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return call('POST', url, Buffer.concat(chunks), {'content-type': `multipart/form-data; boundary=${boundary}`});
};

// ---------------------------------------------------------------- the mix

test('a change to the mix is one write of the project, and nothing else writes it', async () => {
  const {id, dir} = project();
  const before = onDisk(dir);
  assert.equal(before.audioMix, undefined);
  assert.deepEqual((await ops.readMix(id)).channels.map((c) => c.id), ['a1']);

  const added = await ops.addChannel(id, ctx);
  assert.equal(added.channel, 'a2');
  const now = onDisk(dir);
  assert.deepEqual(now.audioMix, added.mix);
  assert.ok(now.updatedAt > before.updatedAt || now.updatedAt !== before.updatedAt);
  assert.deepEqual(await ops.readMix(id), added.mix);

  // Asking for what is already so writes nothing: the project keeps its time stamp.
  const same = await ops.applyMixOps(id, [{op: 'channel.set', channel: 'a2', patch: {gain: 1}}], ctx);
  assert.equal(same.updatedAt, now.updatedAt);
  assert.equal(onDisk(dir).updatedAt, now.updatedAt);
  // A write answers with the time stamp of that write.
  const moved = await ops.applyMixOps(id, [{op: 'channel.set', channel: 'a2', patch: {gain: 0.5}}], ctx);
  assert.equal(moved.updatedAt, onDisk(dir).updatedAt);
  assert.notEqual(moved.updatedAt, now.updatedAt);
  assert.equal(moved.mix.channels[1].gain, 0.5);

  assert.deepEqual((await ops.setChannel(id, 'a1', {gain: 0.25, fadeIn: 9}, ctx)).channels[0], {...moved.mix.channels[0], gain: 0.25, fadeIn: 5});
  assert.equal((await ops.setDuck(id, {amount: 0.5, spectral: true}, ctx)).duck.amount, 0.5);
  assert.deepEqual((await ops.setVideoFade(id, {fadeIn: 1}, ctx)).v1, {fadeIn: 1, fadeOut: 0});
  const gate = {uid: 'g1', type: 'gate', on: true, collapsed: false, params: {threshold: -30}} as unknown as Device;
  const fx = await ops.setChannelFx(id, 'master', [gate], ctx);
  // The chain is stored complete: every parameter of the effect is there.
  assert.deepEqual((fx.master.fx.devices[0] as Device).params, {...DEVICES.gate.defaultParams(), threshold: -30});
  const removed = await ops.removeChannel(id, 'a2', ctx);
  assert.deepEqual([removed.removedClips, removed.mix.channels.map((c) => c.id)], [0, ['a1']]);
  assert.deepEqual(onDisk(dir).audioMix, removed.mix);
});

test('a clip is placed, moved, changed and removed; the answers carry what was made', async () => {
  const {id} = project();
  const s = await sample(id, 'bed');
  const {channel} = await ops.addChannel(id, ctx);

  const placed = await ops.placeClip(id, channel, {sample: s.id, start: 1.2}, ctx);
  assert.match(placed.clip.id, CLIP_ID_RE);
  // The whole sample at full level; anchored to the beat it starts in (beats start at 0, 1 and 2.5 s).
  assert.deepEqual(placed.clip, {id: placed.clip.id, sample: s.id, start: 1.2, in: 0, out: 1, gain: 1, fadeIn: 0, fadeOut: 0, anchor: {beat: 1, offset: 0.2}});
  assert.deepEqual(clipsOf(placed.mix), [[channel, placed.clip.id, 1.2]]);

  // Moved: the anchor follows to the beat the new start is in.
  const moved = await ops.updateClip(id, placed.clip.id, {start: 2.75}, ctx);
  assert.deepEqual([moved.clip.start, moved.clip.anchor], [2.75, {beat: 2, offset: 0.25}]);
  // Trimmed and turned down; times land on whole frames.
  const trimmed = await ops.updateClip(id, placed.clip.id, {in: 0.1000001, out: 0.5, gain: 0.5, fadeIn: 0.05}, ctx);
  assert.deepEqual([trimmed.clip.in, trimmed.clip.out, trimmed.clip.gain, trimmed.clip.fadeIn], [4800 / R, 0.5, 0.5, 0.05]);
  // To another channel.
  const other = (await ops.addChannel(id, ctx)).channel;
  const across = await ops.updateClip(id, placed.clip.id, {channel: other}, ctx);
  assert.deepEqual(clipsOf(across.mix), [[other, placed.clip.id, 2.75]]);
  // An id the page chose is kept; one that is taken is refused.
  const mine = await ops.placeClip(id, channel, {id: 'k0123456789', sample: s.id, start: 0, anchor: null}, ctx);
  assert.deepEqual([mine.clip.id, mine.clip.anchor], ['k0123456789', undefined]);
  await assert.rejects(ops.placeClip(id, channel, {id: 'k0123456789', sample: s.id, start: 1}, ctx), refused(409, 'clip-exists'));

  const gone = await ops.removeClip(id, placed.clip.id, ctx);
  assert.deepEqual(clipsOf(gone), [[channel, 'k0123456789', 0]]);
  // Removing a channel takes its clips along and says how many.
  assert.equal((await ops.removeChannel(id, channel, ctx)).removedClips, 1);
});

test('what cannot be done is refused with a status and a code, and nothing is written', async () => {
  const {id, dir} = project();
  const s = await sample(id, 'bed');
  const {channel} = await ops.addChannel(id, ctx);
  const before = fs.readFileSync(path.join(dir, 'project.json'), 'utf8');

  await assert.rejects(ops.placeClip(id, 'a1', {sample: s.id, start: 0}, ctx), refused(409, 'voice-channel'));
  await assert.rejects(ops.placeClip(id, 'a9', {sample: s.id, start: 0}, ctx), refused(404, 'no-channel'));
  await assert.rejects(ops.placeClip(id, channel, {sample: 's00000000ffff', start: 0}, ctx), refused(404, 'no-sample'));
  await assert.rejects(ops.placeClip(id, channel, {sample: s.id, start: 0, anchor: {beat: 7}}, ctx), refused(400, 'no-beat'));
  await assert.rejects(ops.updateClip(id, 'k00000000ff', {start: 1}, ctx), refused(404, 'no-clip'));
  await assert.rejects(ops.removeClip(id, 'k00000000ff', ctx), refused(404, 'no-clip'));
  await assert.rejects(ops.removeChannel(id, 'a1', ctx), refused(409, 'voice-channel'));
  await assert.rejects(ops.setChannel(id, channel, {gain: Number.NaN}, ctx), refused(400, 'bad-op'));
  await assert.rejects(ops.applyMixOps(id, [], ctx), refused(400, 'bad-op'));
  await assert.rejects(ops.applyMixOps(id, Array.from({length: 201}, () => ({op: 'channel.add' as const})), ctx), refused(400, 'bad-op'));
  await assert.rejects(ops.addChannel('no-such-project', ctx), {status: 404});
  await assert.rejects(ops.addChannel('../escape', ctx), {status: 400});
  // The Channelverse is reached like a project and has no audio.
  await assert.rejects(ops.addChannel('verse', ctx), (e: {status?: number; message?: string}) => e.status === 409 && /channelverse has no audio/.test(e.message ?? ''));
  await assert.rejects(ops.importSample('verse', {file: wavFile(), name: 'x', origin: 'import'}, ctx), {status: 409});

  // A list is applied whole or not at all, and says which operation stopped it.
  await assert.rejects(ops.applyMixOps(id, [{op: 'channel.add'}, {op: 'channel.set', channel: channel, patch: {gain: 0.3}}, {op: 'clip.remove', clip: 'k00000000ff'}], ctx), refused(404, 'no-clip', {index: 2}));
  assert.equal(fs.readFileSync(path.join(dir, 'project.json'), 'utf8'), before);

  // Sixteen background channels are the limit.
  await ops.applyMixOps(id, Array.from({length: 15}, () => ({op: 'channel.add' as const})), ctx);
  await assert.rejects(ops.addChannel(id, ctx), refused(409, 'channel-limit'));
});

test('a stored mix that cannot be read is left as it is: no change is written over it', async () => {
  const {id, dir} = project();
  const old = {v1: {fadeIn: 0, fadeOut: 0}, a1: {volume: 1, fadeIn: 0, fadeOut: 0}, a2: {volume: 0.5, fadeIn: 0, fadeOut: 0, items: []}};
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({...onDisk(dir), audioMix: old}));
  // Readers see defaults; writers refuse.
  assert.deepEqual((await ops.readMix(id)).channels.map((c) => c.id), ['a1']);
  await assert.rejects(ops.addChannel(id, ctx), refused(409, 'mix-invalid'));
  await assert.rejects(ops.setDuck(id, {amount: 0.5}, ctx), refused(409, 'mix-invalid'));
  await assert.rejects(ops.ensureEmptyChannel(id, ctx), refused(409, 'mix-invalid'));
  await assert.rejects(ops.retimeAnchoredClips(id, ctx), refused(409, 'mix-invalid'));
  assert.deepEqual(onDisk(dir).audioMix, old);
  // The stored audio is another matter and keeps working.
  const s = await sample(id, 'bed');
  assert.equal((await ops.listAudio(id)).samples[0].id, s.id);
});

test('the first empty background channel is used; a new one is made when none is empty', async () => {
  const {id} = project();
  const s = await sample(id, 'bed');
  assert.deepEqual(await ops.ensureEmptyChannel(id, ctx), {channel: 'a2', created: true});
  assert.deepEqual(await ops.ensureEmptyChannel(id, ctx), {channel: 'a2', created: false});
  await ops.placeClip(id, 'a2', {sample: s.id, start: 0}, ctx);
  assert.deepEqual(await ops.ensureEmptyChannel(id, ctx), {channel: 'a3', created: true});
  await ops.addChannel(id, ctx);
  // In lane order: a3 before a4.
  assert.deepEqual(await ops.ensureEmptyChannel(id, ctx), {channel: 'a3', created: false});
  await ops.placeClip(id, 'a3', {sample: s.id, start: 0}, ctx);
  assert.deepEqual(await ops.ensureEmptyChannel(id, ctx), {channel: 'a4', created: false});
  // A removed channel's number is not handed out again.
  await ops.removeChannel(id, 'a4', ctx);
  assert.deepEqual(await ops.ensureEmptyChannel(id, ctx), {channel: 'a5', created: true});
});

test('after the narration is timed anew, anchored clips move with their beats', async () => {
  const {id, dir} = project({seconds: 4, beats: [0, 1, 2.5]});
  const s = await sample(id, 'hit', '', {frames: 4800});
  const {channel} = await ops.addChannel(id, ctx);
  const a = (await ops.placeClip(id, channel, {sample: s.id, start: 1.2}, ctx)).clip;
  const b = (await ops.placeClip(id, channel, {sample: s.id, start: 2.8, in: 0.01, out: 0.05}, ctx)).clip;
  const free = (await ops.placeClip(id, channel, {sample: s.id, start: 3, anchor: null}, ctx)).clip;
  const early = (await ops.placeClip(id, channel, {sample: s.id, start: 0.5, anchor: {beat: 2}}, ctx)).clip;
  assert.deepEqual([a.anchor, b.anchor, free.anchor, early.anchor], [{beat: 1, offset: 0.2}, {beat: 2, offset: 0.3}, undefined, {beat: 2, offset: -2}]);
  // Nothing has changed: nothing moves.
  assert.deepEqual(await ops.retimeAnchoredClips(id, ctx), {moved: 0, unanchored: 0});

  const retime = (starts: number[], seconds: number) => {
    const file = path.join(dir, 'voice', 'timings.json');
    fs.writeFileSync(file, JSON.stringify(timingsFor(starts, seconds, 60)));
    // The file may be rewritten within the clock's resolution; its time says it is another one.
    const later = new Date(Date.now() + 1000 * ++serial);
    fs.utimesSync(file, later, later);
  };
  // The second beat now starts half a second later, the third at 3.5 s.
  retime([0, 1.5, 3.5], 5);
  const before = onDisk(dir).updatedAt;
  assert.deepEqual(await ops.retimeAnchoredClips(id, ctx), {moved: 3, unanchored: 0});
  const by = new Map((await ops.readMix(id)).channels[1].clips.map((k) => [k.id, k]));
  assert.ok(Math.abs(by.get(a.id)!.start - 1.7) < 1e-9);
  assert.ok(Math.abs(by.get(b.id)!.start - 3.8) < 1e-9);
  assert.equal(by.get(free.id)!.start, 3);
  assert.equal(by.get(early.id)!.start, 1.5);
  // What a clip plays of its sample, and its anchor, are untouched.
  assert.deepEqual([by.get(b.id)!.in, by.get(b.id)!.out, by.get(b.id)!.anchor], [b.in, b.out, b.anchor]);
  assert.notEqual(onDisk(dir).updatedAt, before);

  // A beat that would put a clip before the start of the video: the clip stops at 0.
  retime([0, 1.5, 1.6], 5);
  await ops.retimeAnchoredClips(id, ctx);
  assert.equal((await ops.readMix(id)).channels[1].clips.find((k) => k.id === early.id)!.start, 0);

  // The narration has two beats now: clips of the third lose their anchor and stay where they are.
  retime([0, 2], 5);
  assert.deepEqual(await ops.retimeAnchoredClips(id, ctx), {moved: 1, unanchored: 2});
  const after2 = new Map((await ops.readMix(id)).channels[1].clips.map((k) => [k.id, k]));
  assert.deepEqual([after2.get(a.id)!.start, after2.get(a.id)!.anchor], [2.2, a.anchor]);
  assert.deepEqual([after2.get(b.id)!.anchor, after2.get(early.id)!.anchor], [undefined, undefined]);
  assert.ok(Math.abs(after2.get(b.id)!.start - (1.6 + 0.3)) < 1e-9);

  // No timings at all: nothing is known to be wrong, nothing changes.
  fs.rmSync(path.join(dir, 'voice', 'timings.json'));
  assert.deepEqual(await ops.retimeAnchoredClips(id, ctx), {moved: 0, unanchored: 0});
  assert.deepEqual(after2.get(a.id)!.anchor, (await ops.readMix(id)).channels[1].clips.find((k) => k.id === a.id)!.anchor);
  // Without timings a clip is placed without an anchor, and one cannot be asked for.
  assert.equal((await ops.placeClip(id, channel, {sample: s.id, start: 1}, ctx)).clip.anchor, undefined);
  await assert.rejects(ops.placeClip(id, channel, {sample: s.id, start: 1, anchor: {beat: 0}}, ctx), refused(400, 'no-beat'));
});

test('clips moved by a list of new starts are anchored again to the beats they land in', async () => {
  const {id} = project({seconds: 4, beats: [0, 1, 2.5]});
  const s = await sample(id, 'hit', '', {frames: 4800});
  const {channel} = await ops.addChannel(id, ctx);
  const a = (await ops.placeClip(id, channel, {sample: s.id, start: 0.25}, ctx)).clip;
  const b = (await ops.placeClip(id, channel, {sample: s.id, start: 1.5}, ctx)).clip;
  const out = await ops.applyMixOps(id, [{op: 'clip.set', clip: a.id, patch: {start: 2.75}}, {op: 'clip.set', clip: b.id, patch: {start: 0.5}}], {by: 'system', trace: 'revoice'});
  const by = new Map(out.mix.channels[1].clips.map((k) => [k.id, k]));
  assert.deepEqual([by.get(a.id)!.start, by.get(a.id)!.anchor, by.get(b.id)!.start, by.get(b.id)!.anchor], [2.75, {beat: 2, offset: 0.25}, 0.5, {beat: 0, offset: 0.5}]);
  assert.deepEqual(out.results, [{channel, clip: a.id}, {channel, clip: b.id}]);
});

test('thirty changes at once are all applied, one after the other', async () => {
  const {id} = project();
  const s = await sample(id, 'hit', '', {frames: 480});
  const {channel} = await ops.addChannel(id, ctx);
  const done = await Promise.all([
    ...Array.from({length: 30}, (_, i) => ops.placeClip(id, channel, {sample: s.id, start: i / 10}, ctx)),
    ...Array.from({length: 5}, () => ops.addChannel(id, ctx)),
    ops.setDuck(id, {amount: 0.4}, ctx),
  ]);
  const mix = await ops.readMix(id);
  assert.equal(mix.channels[1].clips.length, 30);
  assert.equal(new Set(mix.channels[1].clips.map((k) => k.id)).size, 30);
  assert.deepEqual(mix.channels[1].clips.map((k) => k.start).sort((x, y) => x - y), Array.from({length: 30}, (_, i) => Math.round((i / 10) * R) / R));
  assert.deepEqual(mix.channels.map((c) => c.id), ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7']);
  assert.equal(mix.duck.amount, 0.4);
  assert.equal(done.length, 36);
});

// ---------------------------------------------------------------- the stored audio

test('the list of samples says how each stands; every change to the stored audio moves its revision', async () => {
  const {id, dir} = project();
  let rev = (await ops.listAudio(id)).rev;
  assert.deepEqual(await ops.listAudio(id), {rev: 0, folders: [], samples: [], dirty: false, undo: 0});
  const moved = async (what: string) => {
    const next = (await ops.listAudio(id)).rev;
    assert.ok(next > rev, `${what}: ${rev} -> ${next}`);
    assert.equal(await audioStore.audioRev(dir), next);
    rev = next;
  };

  const src = wavFile({frames: 4800});
  const made = await ops.importSample(id, {file: src, name: 'door thud', folder: 'sfx', origin: 'generated', recipe: {engine: 'test', seed: 3}, source: 'thud.wav'}, {by: 'agent', trace: 't1'});
  await moved('import');
  assert.equal(fs.existsSync(src), false, 'the file handed in is used up');
  assert.match(made.sample.id, SAMPLE_ID_RE);
  assert.deepEqual([made.reused, made.sample.path, made.sample.origin, made.sample.encoding, made.sample.recipe], [false, 'audio/sfx/door thud.wav', 'generated', 'f32', {engine: 'test', seed: 3}]);
  const bed = await sample(id, 'Bed');
  await moved('second import');

  const {channel} = await ops.addChannel(id, ctx);
  await ops.placeClip(id, channel, {sample: bed.id, start: 0}, ctx);
  await ops.placeClip(id, channel, {sample: bed.id, start: 2}, ctx);
  let view = await ops.listAudio(id);
  assert.equal(view.rev, rev, 'a change to the mix is not a change to the stored audio');
  // In the order of their paths; no recipe in the list, only that there is one.
  assert.deepEqual(view.samples.map((v) => [v.path, v.uses, v.unsaved, v.missing, v.hasRecipe, 'recipe' in v]), [['audio/Bed.wav', 2, true, false, false, false], ['audio/sfx/door thud.wav', 0, true, false, true, false]]);
  assert.deepEqual([view.folders, view.dirty], [['sfx'], true]);
  // The whole entry, recipe included, is there for whoever makes the sound again.
  assert.deepEqual((await ops.getSample(id, made.sample.id))?.recipe, {engine: 'test', seed: 3});
  assert.equal(await ops.getSample(id, 's00000000ffff'), null);
  assert.equal((await ops.sampleFile(id, bed.id))?.abs, path.join(dir, 'audio', 'Bed.wav'));
  assert.equal(await ops.sampleFile(id, 's00000000ffff'), null);

  await audioStore.commitAudio(dir);
  view = await ops.listAudio(id);
  assert.deepEqual([view.samples.map((v) => v.unsaved), view.dirty], [[false, false], false]);

  assert.equal((await ops.renameSample(id, bed.id, 'Bed two', ctx)).path, 'audio/Bed two.wav');
  await moved('rename');
  await ops.createFolder(id, 'music', ctx);
  await moved('folder made');
  assert.equal((await ops.moveSample(id, bed.id, 'music', ctx)).path, 'audio/music/Bed two.wav');
  await moved('move');
  await ops.renameFolder(id, 'music', 'score', ctx);
  await moved('folder renamed');
  assert.deepEqual((await ops.updateSampleMeta(id, made.sample.id, {recipe: {engine: 'test', seed: 4}}, ctx)).recipe, {engine: 'test', seed: 4});
  await moved('recipe');
  const replaced = await ops.replaceSample(id, made.sample.id, wavFile({frames: 9600}), ctx, {recipe: {engine: 'test', seed: 5}});
  await moved('content replaced');
  // Same id and place; a generated sound stays float; the recipe is the new one.
  assert.deepEqual([replaced.id, replaced.path, replaced.frames, replaced.encoding, replaced.recipe], [made.sample.id, 'audio/sfx/door thud.wav', 9600, 'f32', {engine: 'test', seed: 5}]);
  assert.notEqual(replaced.hash, made.sample.hash);
  view = await ops.listAudio(id);
  assert.deepEqual(view.samples.map((v) => [v.path, v.uses, v.unsaved]), [['audio/score/Bed two.wav', 2, false], ['audio/sfx/door thud.wav', 0, true]]);
  assert.equal(view.dirty, true);

  await assert.rejects(ops.renameSample(id, bed.id, '  ', ctx), refused(400, 'bad-name'));
  await assert.rejects(ops.moveSample(id, bed.id, 'nowhere', ctx), refused(404, 'no-folder'));
  await assert.rejects(ops.moveSample(id, bed.id, '../..', ctx), refused(400, 'bad-folder'));
  await assert.rejects(ops.createFolder(id, 'SCORE', ctx), refused(409, 'name-taken'));
  await assert.rejects(ops.replaceSample(id, 's00000000ffff', wavFile(), ctx), refused(404, 'no-sample'));
  await assert.rejects(ops.importSample(id, {file: wavFile(), name: 'x', folder: '/abs', origin: 'import'}, ctx), refused(400, 'bad-folder'));
  await assert.rejects(ops.importSample('no-such-project', {file: wavFile(), name: 'x', origin: 'import'}, ctx), {status: 404});
  const text = path.join(root, 'in', 'words.wav');
  fs.writeFileSync(text, 'no sound in here');
  await assert.rejects(ops.importSample(id, {file: text, name: 'x', origin: 'import'}, ctx), refused(400, 'not-audio'));
  assert.equal((await ops.listAudio(id)).rev, rev, 'a refusal changes nothing');
  assert.equal(fs.existsSync(path.join(dir, '.studio', 'audio', 'tmp')), false);
  assert.deepEqual(fs.readdirSync(path.join(root, 'in')).filter((n) => n === 'words.wav'), []);
});

test('a file for import can be written in the project’s own scratch folder', async () => {
  const {id, dir} = project();
  const file = await ops.scratchFile(id);
  assert.equal(path.dirname(file), path.join(dir, '.studio', 'audio', 'tmp'));
  assert.match(path.basename(file), /^\.tmp-[0-9a-f]{12}\.wav$/);
  // The folder stays while the file is on its way, whatever other imports finish meanwhile.
  await sample(id, 'other');
  assert.equal(fs.existsSync(path.dirname(file)), true);
  writeWav(file, {frames: 4800, encoding: 's24'}, tone(300, 0.3));
  const made = await ops.importSample(id, {file, name: 'made', folder: 'sfx', origin: 'generated'}, {by: 'agent', trace: 't'});
  assert.deepEqual([made.sample.path, made.sample.encoding], ['audio/sfx/made.wav', 'f32']);
  assert.equal(fs.existsSync(path.dirname(file)), false);
  // One that is given up is dropped the same way.
  const unused = await ops.scratchFile(id, '.flac');
  assert.match(unused, /\.flac$/);
  await ops.dropScratch(id, unused);
  assert.equal(fs.existsSync(path.dirname(unused)), false);
});

test('deleting a sample that clips play is refused, or takes the clips along', async () => {
  const {id, dir} = project();
  const s = await sample(id, 'bed');
  const other = await sample(id, 'other');
  const {channel} = await ops.addChannel(id, ctx);
  const a = (await ops.placeClip(id, channel, {sample: s.id, start: 0}, ctx)).clip;
  const b = (await ops.placeClip(id, channel, {sample: other.id, start: 1}, ctx)).clip;
  const c = (await ops.placeClip(id, channel, {sample: s.id, start: 2}, ctx)).clip;

  await assert.rejects(ops.deleteSample(id, s.id, ctx), refused(409, 'sample-in-use', {clips: 2}));
  await assert.rejects(ops.deleteSample(id, s.id, ctx, {clips: 'refuse'}), refused(409, 'sample-in-use', {clips: 2}));
  assert.equal((await ops.listAudio(id)).samples.length, 2);
  await assert.rejects(ops.deleteSample(id, 's00000000ffff', ctx), refused(404, 'no-sample'));

  const out = await ops.deleteSample(id, s.id, ctx, {clips: 'remove'});
  assert.deepEqual(out.removedClips.sort(), [a.id, c.id].sort());
  assert.deepEqual(clipsOf(await ops.readMix(id)), [[channel, b.id, 1]]);
  assert.deepEqual((await ops.listAudio(id)).samples.map((v) => v.id), [other.id]);
  assert.equal(fs.existsSync(path.join(dir, 'audio', 'bed.wav')), false);
  // A sample no clip plays is simply deleted.
  await ops.removeClip(id, b.id, ctx);
  assert.deepEqual(await ops.deleteSample(id, other.id, ctx), {removedClips: []});
  assert.deepEqual((await ops.listAudio(id)).samples, []);
});

test('deleting a folder with what it holds removes its samples and their clips', async () => {
  const {id, dir} = project();
  const keep = await sample(id, 'keep');
  const a = await sample(id, 'a', 'sfx');
  const b = await sample(id, 'b', 'sfx/short');
  const {channel} = await ops.addChannel(id, ctx);
  await ops.placeClip(id, channel, {sample: a.id, start: 0}, ctx);
  await ops.placeClip(id, channel, {sample: b.id, start: 1}, ctx);
  await ops.placeClip(id, channel, {sample: b.id, start: 2}, ctx);
  const kept = (await ops.placeClip(id, channel, {sample: keep.id, start: 3}, ctx)).clip;

  await assert.rejects(ops.deleteFolder(id, 'sfx', ctx), refused(409, 'folder-not-empty', {samples: 2, folders: 1}));
  await assert.rejects(ops.deleteFolder(id, 'nowhere', ctx, {recursive: true}), refused(404, 'no-folder'));
  await assert.rejects(ops.deleteFolder(id, '../x', ctx, {recursive: true}), refused(400, 'bad-folder'));
  assert.equal(clipsOf(await ops.readMix(id)).length, 4);

  assert.deepEqual(await ops.deleteFolder(id, 'sfx', ctx, {recursive: true}), {removedSamples: 2, removedClips: 3});
  assert.deepEqual(clipsOf(await ops.readMix(id)), [[channel, kept.id, 3]]);
  const view = await ops.listAudio(id);
  assert.deepEqual([view.folders, view.samples.map((v) => v.id)], [[], [keep.id]]);
  assert.equal(fs.existsSync(path.join(dir, 'audio', 'sfx')), false);
  // An empty folder needs no such permission.
  await ops.createFolder(id, 'empty', ctx);
  assert.deepEqual(await ops.deleteFolder(id, 'empty', ctx), {removedSamples: 0, removedClips: 0});
});

test('an item of the audio library is copied into the project once per folder', async () => {
  const {id, dir} = project();
  const item = await library.addToLibrary(wavFile({frames: 4800, channels: 2}), 'Rain loop.wav');
  const libraryFile = (await library.libraryFile(item.id))!.abs;
  const original = fs.readFileSync(libraryFile);

  const first = await ops.importFromLibrary(id, item.id, {}, ctx);
  assert.deepEqual([first.reused, first.sample.path, first.sample.origin, first.sample.libraryId, first.sample.source, first.sample.channels], [false, 'audio/Rain loop.wav', 'library', item.id, 'Rain loop.wav', 2]);
  // The project plays its own copy: the library's file is neither moved nor changed.
  assert.ok(fs.readFileSync(libraryFile).equals(original));
  assert.equal(fs.existsSync(path.join(dir, 'audio', 'Rain loop.wav')), true);

  const again = await ops.importFromLibrary(id, item.id, {}, ctx);
  assert.deepEqual([again.reused, again.sample.id], [true, first.sample.id]);
  // Renamed, it is still that item.
  await ops.renameSample(id, first.sample.id, 'rain', ctx);
  assert.equal((await ops.importFromLibrary(id, item.id, {folder: ''}, ctx)).sample.id, first.sample.id);
  // In another folder it is another sample.
  const elsewhere = await ops.importFromLibrary(id, item.id, {folder: 'music'}, ctx);
  assert.deepEqual([elsewhere.reused, elsewhere.sample.path], [false, 'audio/music/Rain loop.wav']);
  assert.equal((await ops.listAudio(id)).samples.length, 2);

  await assert.rejects(ops.importFromLibrary(id, '0123456789abcdef', {}, ctx), refused(404, 'no-library-item'));
  await assert.rejects(ops.importFromLibrary(id, 'not an id', {}, ctx), refused(404, 'no-library-item'));
  // Removed from the library, the project's copies stay.
  await library.removeFromLibrary(item.id);
  assert.equal((await ops.listAudio(id)).samples.length, 2);
  assert.equal(fs.existsSync(path.join(dir, 'audio', 'music', 'Rain loop.wav')), true);
});

// ---------------------------------------------------------------- taking changes back

test('the newest change to the mix can be taken back, one step at a time', async () => {
  const {id, dir} = project();
  const s = await sample(id, 'bed');
  await assert.rejects(ops.undoMix(id, ctx), refused(409, 'nothing-to-undo'));
  assert.equal(ops.undoDepth(id), 0);

  const {channel} = await ops.addChannel(id, ctx);
  const a = (await ops.placeClip(id, channel, {sample: s.id, start: 0}, ctx)).clip;
  const withClip = await ops.readMix(id);
  await ops.updateClip(id, a.id, {start: 2}, ctx);
  await ops.removeClip(id, a.id, ctx);
  assert.equal((await ops.listAudio(id)).undo, 4);

  // The clip is back where it was moved to, then where it was placed.
  let back = await ops.undoMix(id, ctx);
  assert.deepEqual([clipsOf(back.mix), back.undo, back.restoredSamples], [[[channel, a.id, 2]], 3, []]);
  assert.deepEqual(onDisk(dir).audioMix, back.mix);
  assert.equal(back.updatedAt, onDisk(dir).updatedAt);
  back = await ops.undoMix(id, ctx);
  assert.deepEqual(back.mix, withClip);
  back = await ops.undoMix(id, ctx);
  assert.deepEqual(clipsOf(back.mix), []);
  // The first change of all: the project had no mix stored, and has none again.
  back = await ops.undoMix(id, ctx);
  assert.equal(onDisk(dir).audioMix, undefined);
  assert.deepEqual(back.mix.channels.map((c) => c.id), ['a1']);
  assert.equal(back.undo, 0);
  await assert.rejects(ops.undoMix(id, ctx), refused(409, 'nothing-to-undo'));

  // A list of operations is one step; a change that changes nothing is none.
  await ops.applyMixOps(id, [{op: 'channel.add'}, {op: 'clip.place', channel: '$new', clip: {sample: s.id, start: 1}}, {op: 'duck.set', patch: {amount: 0.5}}], ctx);
  await ops.setDuck(id, {amount: 0.5}, ctx);
  assert.equal(ops.undoDepth(id), 1);
  await ops.undoMix(id, ctx);
  assert.equal(onDisk(dir).audioMix, undefined);
});

test('a fader that is dragged is one step; changes of different controls are separate steps', async () => {
  const {id} = project();
  await ops.addChannel(id, ctx);
  for (const gain of [0.9, 0.8, 0.7, 0.6]) await ops.setChannel(id, 'a2', {gain}, ctx);
  assert.equal(ops.undoDepth(id), 2);
  await ops.setChannel(id, 'a2', {fadeIn: 1}, ctx);
  await ops.setChannel(id, 'a1', {gain: 0.5}, ctx);
  await ops.setDuck(id, {amount: 0.3}, ctx);
  await ops.setDuck(id, {amount: 0.4}, ctx);
  assert.equal(ops.undoDepth(id), 5);
  // Taking the drag back returns the fader to where the drag began.
  for (let i = 0; i < 3; i++) await ops.undoMix(id, ctx);
  const back = await ops.undoMix(id, ctx);
  assert.equal(back.mix.channels[1].gain, 1);
  assert.equal(back.undo, 1);
});

test('a deleted sample comes back with the step that deleted it, and its clips with it', async () => {
  const {id, dir} = project();
  const s = await sample(id, 'bed', 'music');
  const t = await sample(id, 'tick', 'sfx');
  const {channel} = await ops.addChannel(id, ctx);
  const a = (await ops.placeClip(id, channel, {sample: s.id, start: 0}, ctx)).clip;
  const b = (await ops.placeClip(id, channel, {sample: t.id, start: 1}, ctx)).clip;
  const bytes = fs.readFileSync(path.join(dir, 'audio', 'music', 'bed.wav'));
  const before = await ops.readMix(id);

  await ops.deleteSample(id, s.id, ctx, {clips: 'remove'});
  assert.equal(fs.existsSync(path.join(dir, 'audio', 'music', 'bed.wav')), false);
  let back = await ops.undoMix(id, ctx);
  assert.deepEqual([back.restoredSamples, back.mix], [[s.id], before]);
  assert.ok(fs.readFileSync(path.join(dir, 'audio', 'music', 'bed.wav')).equals(bytes));
  assert.deepEqual((await ops.listAudio(id)).samples.map((v) => [v.id, v.uses]).sort(), [[s.id, 1], [t.id, 1]].sort());

  // A folder deleted with everything in it, likewise.
  await ops.deleteFolder(id, 'sfx', ctx, {recursive: true});
  assert.deepEqual(clipsOf(await ops.readMix(id)), [[channel, a.id, 0]]);
  back = await ops.undoMix(id, ctx);
  assert.deepEqual([back.restoredSamples, clipsOf(back.mix).map((k) => k[1]).sort()], [[t.id], [a.id, b.id].sort()]);
  assert.equal(fs.existsSync(path.join(dir, 'audio', 'sfx', 'tick.wav')), true);

  // A sample no clip plays: deleting it is a step of its own, and comes back too.
  await ops.removeClip(id, b.id, ctx);
  await ops.deleteSample(id, t.id, ctx);
  assert.equal((await ops.listAudio(id)).samples.length, 1);
  back = await ops.undoMix(id, ctx);
  assert.deepEqual(back.restoredSamples, [t.id]);
  assert.equal((await ops.listAudio(id)).samples.length, 2);
});

test('a save or a discard ends what can be taken back, and so does a change made by other means', async () => {
  const {id, dir} = project();
  const s = await sample(id, 'bed');
  const {channel} = await ops.addChannel(id, ctx);
  await ops.placeClip(id, channel, {sample: s.id, start: 0}, ctx);
  assert.equal(ops.undoDepth(id), 2);
  await audioStore.commitAudio(dir);
  assert.equal(ops.undoDepth(id), 0);
  await assert.rejects(ops.undoMix(id, ctx), refused(409, 'nothing-to-undo'));

  await ops.setDuck(id, {amount: 0.5}, ctx);
  assert.equal((await ops.listAudio(id)).undo, 1);
  await audioStore.discardAudio(dir);
  assert.equal((await ops.listAudio(id)).undo, 0);

  // The mix is put back by other means (an earlier version of the project): the steps lead nowhere now.
  await ops.setDuck(id, {amount: 0.6}, ctx);
  await ops.setDuck(id, {threshold: -30}, ctx);
  await store.updateProject(id, (p) => void delete p.audioMix);
  await assert.rejects(ops.undoMix(id, ctx), refused(409, 'nothing-to-undo'));
  assert.equal(ops.undoDepth(id), 0);
  assert.equal(onDisk(dir).audioMix, undefined);
  // What the system changes on its own account (clips following a new timing) is not a step,
  // and ends the steps before it: they belong to the timing that was.
  await ops.setDuck(id, {amount: 0.2}, ctx);
  await ops.setChannel(id, 'a1', {gain: 0.5}, {by: 'agent', trace: 'agent'});
  assert.equal(ops.undoDepth(id), 2);
  await ops.applyMixOps(id, [{op: 'duck.set', patch: {amount: 0.1}}], {by: 'system', trace: 'revoice'});
  assert.equal(ops.undoDepth(id), 0);
  await ops.setDuck(id, {amount: 0.3}, ctx);
  assert.equal((await ops.undoMix(id, ctx)).mix.duck.amount, 0.1);
  await ops.setDuck(id, {amount: 0.3}, ctx);
  await ops.retimeAnchoredClips(id, {by: 'system', trace: 'revoice'});
  assert.equal(ops.undoDepth(id), 1, 'a re-timing that moved nothing ends nothing');
  await store.updateProject(id, (p) => void delete p.audioMix);
  // And a project that is removed takes its steps with it.
  await ops.addChannel(id, ctx);
  assert.equal(ops.undoDepth(id), 1);
  store.forgetProject(id);
  assert.equal(ops.undoDepth(id), 0);
});

// ---------------------------------------------------------------- the routes

test('routes: the list, the operations and their refusals', async () => {
  const {id} = project();
  const s = await sample(id, 'bed');
  assert.deepEqual((await call('GET', `/projects/${id}/audio`)).body, await ops.listAudio(id));
  assert.equal((await call('GET', '/projects/no-such-project/audio')).status, 404);

  const added = await call('POST', `/projects/${id}/audio/ops`, {ops: [{op: 'channel.add'}, {op: 'clip.place', channel: '$new', clip: {sample: s.id, start: 0.5}}]});
  assert.equal(added.status, 200);
  assert.deepEqual(Object.keys(added.body).sort(), ['mix', 'results', 'updatedAt']);
  assert.deepEqual(added.body.results.map((r: {channel: string}) => r.channel), ['a2', 'a2']);
  assert.deepEqual(added.body.mix, await ops.readMix(id));
  assert.equal(added.body.updatedAt, (await store.loadProject(id)).updatedAt);

  for (const bad of [{}, {ops: []}, {ops: 'x'}, {ops: [{op: 'nope'}]}, {ops: [{op: 'channel.set', channel: 'a2'}]}, {ops: Array.from({length: 201}, () => ({op: 'channel.add'}))}]) {
    const r = await call('POST', `/projects/${id}/audio/ops`, bad);
    assert.deepEqual([r.status, r.body.code], [400, 'bad-op'], JSON.stringify(bad).slice(0, 60));
    assert.equal(typeof r.body.error, 'string');
  }
  const refusedOp = await call('POST', `/projects/${id}/audio/ops`, {ops: [{op: 'channel.add'}, {op: 'clip.remove', clip: 'k00000000ff'}]});
  assert.deepEqual([refusedOp.status, refusedOp.body.code, refusedOp.body.index], [404, 'no-clip', 1]);
  assert.match(refusedOp.body.error, /^op 1: /);
  assert.deepEqual((await ops.readMix(id)).channels.map((c) => c.id), ['a1', 'a2']);

  // Taking back, as the page asks for it.
  const undone = await call('POST', `/projects/${id}/audio/undo`, {});
  assert.equal(undone.status, 200);
  assert.deepEqual([undone.body.mix.channels.length, undone.body.undo, undone.body.audio.undo, undone.body.restoredSamples], [1, 0, 0, []]);
  const nothing = await call('POST', `/projects/${id}/audio/undo`, {});
  assert.deepEqual([nothing.status, nothing.body.code], [409, 'nothing-to-undo']);
  // The Channelverse answers none of it.
  assert.equal((await call('GET', '/projects/verse/audio')).status, 409);
  assert.equal((await call('POST', '/projects/verse/audio/ops', {ops: [{op: 'channel.add'}]})).status, 409);
});

test('routes: importing files, and samples renamed, moved, listened to and deleted', async () => {
  const {id, dir} = project();
  const good = fs.readFileSync(wavFile({frames: 4800, channels: 2}));
  const other = fs.readFileSync(wavFile({frames: 2400}));

  const up = await upload(`/projects/${id}/audio/samples`, [
    {name: 'folder', data: 'sfx'},
    {name: 'audio', filename: 'Door thud.wav', type: 'audio/wav', data: good},
    {name: 'audio', filename: 'broken.wav', type: 'audio/wav', data: 'this is not audio'},
    {name: 'audio', filename: 'tick.wav', type: 'audio/wav', data: other},
  ]);
  assert.equal(up.status, 200);
  assert.deepEqual(up.body.added.map((v: {path: string; source: string; origin: string; unsaved: boolean; uses: number}) => [v.path, v.source, v.origin, v.unsaved, v.uses]), [
    ['audio/sfx/Door thud.wav', 'Door thud.wav', 'import', true, 0],
    ['audio/sfx/tick.wav', 'tick.wav', 'import', true, 0],
  ]);
  assert.deepEqual(up.body.failed, [{name: 'broken.wav', error: '"broken.wav" could not be read as audio'}]);
  assert.deepEqual(up.body.audio, await ops.listAudio(id));
  assert.deepEqual(fs.readdirSync(path.join(root, 'projects', '.uploads')), [], 'every upload is used up');
  const [thud, tick] = up.body.added as {id: string; hash: string}[];

  // Nothing usable: the request fails the way its file did.
  const none = await upload(`/projects/${id}/audio/samples`, [{name: 'audio', filename: 'broken.wav', type: 'audio/wav', data: 'still not audio'}]);
  assert.deepEqual([none.status, none.body.code], [400, 'not-audio']);
  assert.equal((await upload(`/projects/${id}/audio/samples`, [{name: 'folder', data: 'sfx'}])).status, 400);
  assert.equal((await upload(`/projects/${id}/audio/samples`, [{name: 'audio', filename: 'notes.txt', type: 'text/plain', data: 'x'}])).status, 400);
  assert.equal((await upload(`/projects/${id}/audio/samples`, [{name: 'other', filename: 'a.wav', type: 'audio/wav', data: good}])).status, 400);
  const badFolder = await upload(`/projects/${id}/audio/samples`, [{name: 'folder', data: '../up'}, {name: 'audio', filename: 'a.wav', type: 'audio/wav', data: good}]);
  assert.deepEqual([badFolder.status, badFolder.body.code], [400, 'bad-folder']);
  assert.equal((await upload('/projects/no-such-project/audio/samples', [{name: 'audio', filename: 'a.wav', type: 'audio/wav', data: good}])).status, 404);
  assert.deepEqual(fs.readdirSync(path.join(root, 'projects', '.uploads')), []);
  assert.equal(fs.existsSync(path.join(root, 'projects', 'up')), false);

  // Renamed and moved in one request.
  await ops.createFolder(id, 'doors', ctx);
  const patched = await call('PATCH', `/projects/${id}/audio/samples/${thud.id}`, {name: 'thud', folder: 'doors'});
  assert.deepEqual([patched.status, patched.body.sample.path, patched.body.sample.id], [200, 'audio/doors/thud.wav', thud.id]);
  assert.deepEqual([(await call('PATCH', `/projects/${id}/audio/samples/${thud.id}`, {name: 'x', folder: 'nowhere'})).body.code, (await call('PATCH', `/projects/${id}/audio/samples/${thud.id}`, {})).status], ['no-folder', 400]);
  assert.deepEqual([(await call('PATCH', `/projects/${id}/audio/samples/${thud.id}`, {name: '//'})).body.code, (await call('PATCH', `/projects/${id}/audio/samples/${thud.id}`, {name: 7})).body.code], ['bad-name', 'bad-name']);
  const unknown = await call('PATCH', `/projects/${id}/audio/samples/s00000000ffff`, {name: 'x'});
  assert.deepEqual([unknown.status, unknown.body.code], [404, 'no-sample']);
  assert.equal((await call('PATCH', `/projects/${id}/audio/samples/not-an-id`, {name: 'x'})).body.code, 'no-sample');
  await ops.moveSample(id, tick.id, 'doors', ctx);
  const clash = await call('PATCH', `/projects/${id}/audio/samples/${tick.id}`, {name: 'THUD'});
  assert.deepEqual([clash.status, clash.body.code], [409, 'name-taken']);

  // The file itself, for listening; never kept by the browser, because the path outlives the content.
  const file = await call('GET', `/projects/${id}/audio/samples/${thud.id}/file`);
  assert.equal(file.status, 200);
  assert.ok(file.raw.equals(fs.readFileSync(path.join(dir, 'audio', 'doors', 'thud.wav'))));
  assert.equal(file.headers['cache-control'], 'no-store');
  const part = await call('GET', `/projects/${id}/audio/samples/${thud.id}/file`, undefined, {range: 'bytes=0-43'});
  assert.deepEqual([part.status, part.raw.length, part.raw.toString('ascii', 0, 4)], [206, 44, 'RIFF']);
  assert.equal((await call('GET', `/projects/${id}/audio/samples/s00000000ffff/file`)).status, 404);

  // Deleting one that a clip plays.
  const {channel} = await ops.addChannel(id, ctx);
  const clip = (await ops.placeClip(id, channel, {sample: thud.id, start: 0}, ctx)).clip;
  const inUse = await call('DELETE', `/projects/${id}/audio/samples/${thud.id}`);
  assert.deepEqual([inUse.status, inUse.body.code, inUse.body.clips], [409, 'sample-in-use', 1]);
  assert.equal((await call('DELETE', `/projects/${id}/audio/samples/${thud.id}?clips=maybe`)).status, 400);
  const gone = await call('DELETE', `/projects/${id}/audio/samples/${thud.id}?clips=remove`);
  assert.deepEqual([gone.status, gone.body.removedClips, gone.body.audio.samples.map((v: {id: string}) => v.id)], [200, [clip.id], [tick.id]]);
  assert.deepEqual([(await call('DELETE', `/projects/${id}/audio/samples/${thud.id}`)).status, (await call('DELETE', `/projects/${id}/audio/samples/${tick.id}`)).body.removedClips], [404, []]);
});

test('routes: folders', async () => {
  const {id} = project();
  const made = await call('POST', `/projects/${id}/audio/folders`, {path: 'music/beds'});
  assert.deepEqual([made.status, made.body.audio.folders], [200, ['music', 'music/beds']]);
  assert.deepEqual([(await call('POST', `/projects/${id}/audio/folders`, {path: 'Music'})).body.code, (await call('POST', `/projects/${id}/audio/folders`, {path: '../x'})).body.code, (await call('POST', `/projects/${id}/audio/folders`, {})).body.code], ['name-taken', 'bad-folder', 'bad-folder']);
  const moved = await call('PATCH', `/projects/${id}/audio/folders`, {from: 'music/beds', to: 'beds'});
  assert.deepEqual([moved.status, moved.body.audio.folders], [200, ['beds', 'music']]);
  assert.deepEqual([(await call('PATCH', `/projects/${id}/audio/folders`, {from: 'nowhere', to: 'x'})).body.code, (await call('PATCH', `/projects/${id}/audio/folders`, {from: 'music', to: 'music/inner'})).body.code, (await call('PATCH', `/projects/${id}/audio/folders`, {from: 'music', to: 'BEDS'})).body.code], ['no-folder', 'bad-folder', 'name-taken']);

  const s = await sample(id, 'bed', 'beds');
  const {channel} = await ops.addChannel(id, ctx);
  await ops.placeClip(id, channel, {sample: s.id, start: 0}, ctx);
  const full = await call('DELETE', `/projects/${id}/audio/folders`, {path: 'beds'});
  assert.deepEqual([full.status, full.body.code, full.body.samples, full.body.folders], [409, 'folder-not-empty', 1, 0]);
  const all = await call('DELETE', `/projects/${id}/audio/folders`, {path: 'beds', recursive: true});
  assert.deepEqual([all.status, all.body.removedSamples, all.body.removedClips, all.body.audio.folders, all.body.audio.samples], [200, 1, 1, ['music'], []]);
  const empty = await call('DELETE', `/projects/${id}/audio/folders`, {path: 'music'});
  assert.deepEqual([empty.status, empty.body.removedSamples, empty.body.audio.folders], [200, 0, []]);
  assert.deepEqual([(await call('DELETE', `/projects/${id}/audio/folders`, {path: 'music'})).body.code], ['no-folder']);
});

test('routes: the frames of a sample are the frames the export reads, and are kept only by content', async () => {
  const {id, dir} = project({seconds: 2, voice: ramp(1 / 32768)});
  const stereo = (await ops.importSample(id, {file: wavFile({frames: 5000, channels: 2, encoding: 'f32'}, ramp(1 / 8192)), name: 'stereo', origin: 'import'}, ctx)).sample;
  const abs = path.join(dir, 'audio', 'stereo.wav');
  const bytesOf = (f: Float32Array) => Buffer.from(f.buffer, f.byteOffset, f.byteLength);
  const pcm = (q: string, sampleId = stereo.id) => call('GET', `/projects/${id}/audio/pcm/${sampleId}?${q}`);

  // Asked with the content's hash: the same numbers the file reader gives, and the browser may keep them for good.
  const got = await pcm(`from=10&n=100&hash=${stereo.hash}`);
  assert.equal(got.status, 200);
  assert.ok(got.raw.equals(bytesOf(await readFrames(abs, 10, 100))));
  assert.deepEqual([got.headers['content-type'], got.headers['x-audio-channels'], got.headers['x-audio-frames'], got.headers['cache-control']], ['application/octet-stream', '2', '100', 'private, max-age=31536000, immutable']);
  const floats = new Float32Array(got.raw.buffer.slice(got.raw.byteOffset, got.raw.byteOffset + got.raw.byteLength));
  assert.deepEqual([floats[0], floats[1], floats[198], floats[199]], [11 / 8192, -11 / 8192, 110 / 8192, -110 / 8192]);
  // Without the hash the answer is not kept.
  const loose = await pcm('from=10&n=100');
  assert.ok(loose.raw.equals(got.raw));
  assert.equal(loose.headers['cache-control'], 'no-store');
  // Across the end: what is there. Past it: nothing.
  const tail = await pcm(`from=4990&n=100&hash=${stereo.hash}`);
  assert.deepEqual([tail.status, tail.headers['x-audio-frames'], tail.raw.length], [200, '10', 80]);
  const past = await pcm('from=9000&n=100');
  assert.deepEqual([past.status, past.headers['x-audio-frames'], past.raw.length], [200, '0', 0]);
  assert.deepEqual((await pcm('n=3')).headers['x-audio-frames'], '3');

  for (const bad of ['from=0', 'from=0&n=0', 'from=-1&n=10', 'from=1.5&n=10', `from=0&n=${1440001}`, 'from=x&n=10', 'from=0&n=10&hash=xyz']) assert.equal((await pcm(bad)).status, 400, bad);
  assert.equal((await pcm(`from=0&n=${1440000}`)).status, 200);
  const stale = await pcm('from=0&n=10&hash=0123456789abcdef');
  assert.deepEqual([stale.status, stale.body.code], [409, 'stale-hash']);
  const unknown = await pcm('from=0&n=10', 's00000000ffff');
  assert.deepEqual([unknown.status, unknown.body.code], [404, 'no-sample']);

  // New content under the same sample: the old hash is refused, the new one gives the new frames.
  const next = await ops.replaceSample(id, stereo.id, wavFile({frames: 300, channels: 1, encoding: 's16'}, constant(0.25)), ctx);
  assert.deepEqual([(await pcm(`from=0&n=10&hash=${stereo.hash}`)).body.code], ['stale-hash']);
  const fresh = await pcm(`from=0&n=10&hash=${next.hash}`);
  assert.deepEqual([fresh.status, fresh.headers['x-audio-channels'], fresh.headers['x-audio-frames']], [200, '1', '10']);
  assert.ok(fresh.raw.equals(bytesOf(new Float32Array(10).fill(0.25))));

  // The voiceover as recorded, by the name `voice`; never kept.
  const voice = await pcm('from=100&n=50', 'voice');
  assert.deepEqual([voice.status, voice.headers['x-audio-channels'], voice.headers['x-audio-frames'], voice.headers['cache-control']], [200, '1', '50', 'no-store']);
  assert.ok(voice.raw.equals(bytesOf(await readFrames(path.join(dir, 'assets', 'voiceover.wav'), 100, 50))));
  assert.equal(new Float32Array(voice.raw.buffer.slice(voice.raw.byteOffset, voice.raw.byteOffset + 4))[0], 101 / 32768);
  await store.updateProject(id, (p) => void (p.audio = null));
  assert.equal((await pcm('from=0&n=10', 'voice')).status, 404);

  // The waveform, by the same rule.
  const peaks = await call('GET', `/projects/${id}/audio/peaks/${stereo.id}?hash=${next.hash}`);
  assert.deepEqual([peaks.status, peaks.body, peaks.headers['cache-control']], [200, {rate: 100, data: Buffer.from([24]).toString('base64')}, 'private, max-age=31536000, immutable']);
  assert.equal((await call('GET', `/projects/${id}/audio/peaks/${stereo.id}`)).headers['cache-control'], 'no-store');
  assert.deepEqual([(await call('GET', `/projects/${id}/audio/peaks/${stereo.id}?hash=${stereo.hash}`)).body.code, (await call('GET', `/projects/${id}/audio/peaks/s00000000ffff`)).status], ['stale-hash', 404]);
});

test('routes: the mix the viewer plays, the voiceover envelope and the library', async () => {
  const {id} = project({seconds: 1, beats: [0, 0.5]});
  const info = await call('GET', `/projects/${id}/preview/mix`);
  assert.equal(info.status, 200);
  assert.match(info.body.mix.key, /^[0-9a-f]{12}$/);
  assert.deepEqual([info.body.mix.url, info.body.mix.missing, info.body.mix.stats.seconds, info.body.mix.stats.channels], [`/api/projects/${id}/files/.studio/preview/mix-${info.body.mix.key}/mix.flac`, [], 1, 1]);
  const envelope = await call('GET', `/projects/${id}/preview/a1-envelope`);
  assert.deepEqual([envelope.status, envelope.body.rate, Buffer.from(envelope.body.data, 'base64').length], [200, 200, 200]);
  await store.updateProject(id, (p) => void (p.audio = null));
  assert.deepEqual((await call('GET', `/projects/${id}/preview/mix`)).body, {mix: null});
  assert.equal((await call('GET', `/projects/${id}/preview/a1-envelope`)).status, 404);
  // The routes that were replaced are gone.
  assert.equal((await call('PUT', `/projects/${id}/audio-mix`, {})).status, 404);
  assert.equal((await call('GET', `/projects/${id}/preview/a2`)).status, 404);

  // The library every project shares.
  const before = (await call('GET', '/audio-library')).body as unknown[];
  const up = await upload('/audio-library', [{name: 'audio', filename: 'Wind.wav', type: 'audio/wav', data: fs.readFileSync(wavFile({frames: 4800}))}, {name: 'audio', filename: 'bad.wav', type: 'audio/wav', data: 'nope'}]);
  assert.deepEqual([up.status, up.body.added.length, up.body.failed.length, up.body.items.length], [200, 1, 1, before.length + 1]);
  const item = up.body.added[0] as {id: string; name: string; url: string};
  assert.deepEqual([item.name, item.url], ['Wind.wav', `/api/audio-library/${item.id}/file`]);
  assert.equal((await call('GET', `/audio-library/${item.id}/file`)).status, 200);
  const {id: other} = project();
  const copied = await call('POST', `/projects/${other}/audio/samples/from-library`, {libraryId: item.id, folder: 'music'});
  assert.deepEqual([copied.status, copied.body.reused, copied.body.sample.path, copied.body.sample.libraryId, copied.body.sample.unsaved], [200, false, 'audio/music/Wind.wav', item.id, true]);
  assert.equal((await call('POST', `/projects/${other}/audio/samples/from-library`, {libraryId: item.id, folder: 'music'})).body.reused, true);
  for (const bad of [{libraryId: '0123456789abcdef'}, {libraryId: 'x'}, {}]) {
    const r = await call('POST', `/projects/${other}/audio/samples/from-library`, bad);
    assert.deepEqual([r.status, r.body.code], [404, 'no-library-item']);
  }
  assert.deepEqual([(await call('POST', `/projects/${other}/audio/samples/from-library`, {libraryId: item.id, folder: 7})).body.code], ['bad-folder']);
  const removed = await call('DELETE', `/audio-library/${item.id}`);
  assert.deepEqual([removed.status, (removed.body as unknown[]).length], [200, before.length]);
  assert.equal((await call('GET', `/audio-library/${item.id}/file`)).status, 404);
  assert.equal(((await ops.listAudio(other)) as ProjectAudioView).samples.length, 1);
});
