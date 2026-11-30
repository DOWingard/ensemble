// A project's stored audio: what an import turns a file into, names and folders as real files and
// directories, and the journal behind Save and Discard (what was added goes, what was deleted,
// replaced, renamed or moved comes back), including a discard that was cut short.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {AUDIO_LIMITS, SAMPLE_ID_RE, type SampleEntry} from '../shared/projectAudio';
import {constant, tone, wavBytes, writeWav, type Signal, type WavSpec} from './helpers/audio';

// CONFIG reads the projects folder at import time, so it is set before the modules load.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-audiostore-'));
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
const store = await import('../server/audio/store');
const {fileHash, forgetWavsUnder, readFrames, readWavInfo} = await import('../server/audio/wav');
type AddInput = import('../server/audio/store').AddInput;

after(() => {
  forgetWavsUnder(root);
  fs.rmSync(root, {recursive: true, force: true});
});

let serial = 0;
const project = (): string => {
  const dir = path.join(root, 'projects', `p${serial++}`);
  fs.mkdirSync(dir, {recursive: true});
  return dir;
};
/** A source file to import. `k` makes the content: every k is another sound. */
const source = (k: number, spec: Partial<WavSpec> = {}, signal?: Signal): string => writeWav(path.join(root, 'in', `src${serial++}.wav`), {frames: 960, channels: 1, encoding: 's16', ...spec}, signal ?? tone(200 + 10 * k, 0.25));
const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', ...args]);
const add = async (dir: string, file: string, input: Partial<AddInput> = {}) => {
  const p = await store.prepareSample(dir, file, {origin: input.origin ?? 'import'});
  return store.withAudio(dir, (s) => s.add(p, {name: 'sound', origin: 'import', ...input}));
};
const sample = async (dir: string, k: number, input: Partial<AddInput> = {}): Promise<SampleEntry> => (await add(dir, source(k), input)).sample;
const replace = async (dir: string, id: string, file: string) => {
  const p = await store.prepareSample(dir, file, {origin: 'import'});
  return store.withAudio(dir, (s) => s.replace(id, p));
};
const meta = (dir: string, ...rel: string[]) => path.join(dir, '.studio', 'audio', ...rel);
const abs = (dir: string, rel: string) => path.join(dir, ...rel.split('/'));
/** Every file under audio/, as project-relative paths, sorted. */
const files = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const e of fs.existsSync(abs(dir, rel)) ? fs.readdirSync(abs(dir, rel), {withFileTypes: true}) : []) {
      if (e.isDirectory()) walk(`${rel}/${e.name}`);
      else out.push(`${rel}/${e.name}`);
    }
  };
  walk('audio');
  return out.sort();
};
const dirs = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const e of fs.existsSync(abs(dir, rel)) ? fs.readdirSync(abs(dir, rel), {withFileTypes: true}) : []) {
      if (!e.isDirectory()) continue;
      out.push(`${rel}/${e.name}`.slice('audio/'.length));
      walk(`${rel}/${e.name}`);
    }
  };
  walk('audio');
  return out.sort();
};
const registry = (dir: string) => store.withAudio(dir, async (s) => ({rev: s.rev, folders: s.folders, samples: s.samples, dirty: s.dirty}));
const paths = async (dir: string) => (await registry(dir)).samples.map((e) => e.path).sort();
const trash = (dir: string) => (fs.existsSync(meta(dir, 'trash')) ? fs.readdirSync(meta(dir, 'trash')).sort() : []);
const refused = (status: number, code: string) => (e: unknown) => (e as {status?: number}).status === status && (e as {code?: string}).code === code;

test('a project that stores no audio gets no files from being asked, saved or discarded', async () => {
  const dir = project();
  assert.equal(await store.audioRev(dir), 0);
  assert.equal(await store.audioDirty(dir), false);
  const epoch = store.audioEpoch(dir);
  await store.commitAudio(dir);
  assert.deepEqual(await store.discardAudio(dir), {restored: 0, removed: 0, missing: 0});
  assert.equal(store.audioEpoch(dir), epoch + 2);
  assert.equal(await store.audioRev(dir), 0);
  assert.deepEqual(await registry(dir), {rev: 0, folders: [], samples: [], dirty: false});
  assert.deepEqual(fs.readdirSync(dir), []);
  store.forgetAudio(dir);
  assert.equal(await store.audioRev(dir), 0);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('an import stores the file as 48 kHz WAV in the encoding its source calls for', async () => {
  const dir = project();
  const steps: Signal = (i, ch) => ((i % 500) + 1) * (ch ? -3 : 2) * (1 / 32768);

  // 16 bit mono: the same numbers, 16 bit.
  const s16 = source(0, {frames: 1000}, steps);
  const a = await add(dir, s16, {name: 'narration bed', source: 'bed.wav'});
  assert.equal(a.reused, false);
  const e = a.sample;
  assert.match(e.id, SAMPLE_ID_RE);
  assert.deepEqual(
    {path: e.path, folder: e.folder, name: e.name, frames: e.frames, channels: e.channels, encoding: e.encoding, duration: e.duration, origin: e.origin, source: e.source},
    {path: 'audio/narration bed.wav', folder: '', name: 'narration bed', frames: 1000, channels: 1, encoding: 's16', duration: 1000 / 48000, origin: 'import', source: 'bed.wav'},
  );
  const stored = abs(dir, e.path);
  assert.equal(e.bytes, fs.statSync(stored).size);
  assert.equal(e.hash, await fileHash(stored));
  assert.ok(!Number.isNaN(Date.parse(e.addedAt)));
  assert.deepEqual(await readWavInfo(stored), {frames: 1000, channels: 1, encoding: 's16', sampleRate: 48000, dataOffset: 44});
  assert.deepEqual([...(await readFrames(stored, 0, 1000))], Array.from({length: 1000}, (_, i) => steps(i, 0)));
  // The file that was handed in is used up, and the scratch folder is gone.
  assert.equal(fs.existsSync(s16), false);
  assert.equal(fs.existsSync(meta(dir, 'tmp')), false);

  // 24 bit stereo stays 24 bit stereo.
  const fine: Signal = (i, ch) => ((i + 1) * (ch ? -5 : 3)) / 8388608;
  const b = (await add(dir, source(0, {frames: 300, channels: 2, encoding: 's24', extensible: true}, fine), {name: 'fine'})).sample;
  assert.deepEqual([b.encoding, b.channels, b.frames], ['s24', 2, 300]);
  assert.deepEqual([...(await readFrames(abs(dir, b.path), 298, 2))], [fine(298, 0), fine(298, 1), fine(299, 0), fine(299, 1)]);

  // Float stays float, and another rate becomes 48 kHz.
  const c = (await add(dir, source(0, {frames: 22050, channels: 2, encoding: 'f32', rate: 44100}, tone(441, 0.5, 44100)), {name: 'float'})).sample;
  assert.deepEqual([c.encoding, c.channels, c.frames, c.duration], ['f32', 2, 24000, 0.5]);
  // 441 Hz has run 110 periods and a quarter at frame 12000: the tone is at its crest there, on both sides.
  const crest = await readFrames(abs(dir, c.path), 12000, 1);
  assert.ok(Math.abs(crest[0] - 0.5) < 0.005 && Math.abs(crest[1] - 0.5) < 0.005, `resampled tone ${[...crest]}`);

  // A generated sound is stored as float whatever it was delivered as.
  const d = (await add(dir, source(0, {frames: 200}, steps), {name: 'made', origin: 'generated', folder: 'sfx', recipe: {engine: 'x', seed: 4}})).sample;
  assert.deepEqual([d.encoding, d.origin, d.path, d.recipe], ['f32', 'generated', 'audio/sfx/made.wav', {engine: 'x', seed: 4}]);
  assert.deepEqual([...(await readFrames(abs(dir, d.path), 0, 200))], Array.from({length: 200}, (_, i) => steps(i, 0)));

  // Lossless with more than 16 bits: 24 bit. Lossy: 16 bit. More than two channels: mixed down to two.
  const flac = path.join(root, 'in', 'fine.flac');
  ffmpeg('-i', source(0, {frames: 4800, channels: 2, encoding: 's24'}, tone(300, 0.4)), '-c:a', 'flac', flac);
  const f = (await add(dir, flac, {name: 'lossless'})).sample;
  assert.deepEqual([f.encoding, f.channels, f.frames], ['s24', 2, 4800]);
  const m4a = path.join(root, 'in', 'surround.m4a');
  ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=0.2', '-ac', '6', '-c:a', 'aac', m4a);
  const g = (await add(dir, m4a, {name: 'lossy'})).sample;
  assert.deepEqual([g.encoding, g.channels], ['s16', 2]);
  assert.ok(g.frames >= 9600 && g.frames < 9600 + 4096, `${g.frames} frames`);

  assert.deepEqual(files(dir), ['audio/fine.wav', 'audio/float.wav', 'audio/lossless.wav', 'audio/lossy.wav', 'audio/narration bed.wav', 'audio/sfx/made.wav']);
  assert.equal((await registry(dir)).rev, 6);
  assert.equal(await store.audioRev(dir), 6);
  assert.equal(fs.existsSync(meta(dir, 'tmp')), false);
});

test('what is not audio, holds none or is too long is refused and leaves nothing behind', async () => {
  const dir = project();
  const text = path.join(root, 'in', 'notes.txt');
  fs.writeFileSync(text, 'these are words, not sound');
  await assert.rejects(add(dir, text), refused(400, 'not-audio'));
  assert.equal(fs.existsSync(text), false, 'the refused file is used up too');

  const empty = path.join(root, 'in', 'empty.wav');
  fs.writeFileSync(empty, wavBytes({frames: 0, channels: 1, encoding: 's16'}, constant(0)));
  await assert.rejects(add(dir, empty), refused(400, 'not-audio'));

  // Two hours and one second of silence.
  const long = path.join(root, 'in', 'long.flac');
  ffmpeg('-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono', '-t', String(AUDIO_LIMITS.sampleSeconds + 1), '-c:a', 'flac', long);
  await assert.rejects(add(dir, long), refused(400, 'too-long'));

  // A folder that is not a folder path is refused after the conversion; nothing stays either.
  await assert.rejects(add(dir, source(1), {folder: '../outside'}), refused(400, 'bad-folder'));
  await assert.rejects(add(dir, source(1), {folder: 'a//b'}), refused(400, 'bad-folder'));

  assert.equal(fs.existsSync(meta(dir, 'tmp')), false);
  assert.deepEqual(files(dir), []);
  assert.equal(await store.audioRev(dir), 0);
  assert.equal(fs.existsSync(path.join(root, 'projects', 'outside')), false);

  // A file that is only read, not handed over, stays.
  const keep = source(2);
  const p = await store.prepareSample(dir, keep, {origin: 'library', consume: false});
  assert.equal(fs.existsSync(keep), true);
  assert.equal(fs.existsSync(p.tmp), true);
  await store.discardPrepared(dir, p);
  assert.equal(fs.existsSync(meta(dir, 'tmp')), false);
});

test('the same audio in the same folder is kept once; a taken name gets a number', async () => {
  const dir = project();
  const first = await add(dir, source(1), {name: 'hit'});
  const again = await add(dir, source(1), {name: 'something else'});
  assert.deepEqual([again.reused, again.sample.id, again.sample.name], [true, first.sample.id, 'hit']);
  assert.equal(await store.audioRev(dir), 1);
  assert.deepEqual(files(dir), ['audio/hit.wav']);

  // The same sound in another folder is another sample; the folder is made for it.
  const elsewhere = await add(dir, source(1), {name: 'hit', folder: 'sfx/short'});
  assert.deepEqual([elsewhere.reused, elsewhere.sample.path, elsewhere.sample.hash], [false, 'audio/sfx/short/hit.wav', first.sample.hash]);
  assert.notEqual(elsewhere.sample.id, first.sample.id);
  assert.deepEqual((await registry(dir)).folders, ['sfx', 'sfx/short']);
  assert.deepEqual(dirs(dir), ['sfx', 'sfx/short']);

  // Another sound under a taken name; names that differ only in case are the same name.
  assert.equal((await sample(dir, 2, {name: 'hit'})).name, 'hit 2');
  assert.equal((await sample(dir, 3, {name: 'HIT'})).name, 'HIT 3');
  assert.equal((await sample(dir, 4, {name: 'hit 2'})).name, 'hit 2 2');
  // A name is cleaned to what a file name can carry; one with nothing left gets a default.
  assert.equal((await sample(dir, 5, {name: '  ..weird / name\n'})).name, 'weird name');
  assert.equal((await sample(dir, 6, {name: '???'})).name, 'audio');
  assert.equal((await sample(dir, 7, {name: 'x'.repeat(300)})).name.length, AUDIO_LIMITS.sampleName);
  // A file the project does not know about is not written over.
  fs.writeFileSync(abs(dir, 'audio/boom.wav'), 'left here by hand');
  assert.equal((await sample(dir, 8, {name: 'boom'})).name, 'boom 2');
  assert.equal(fs.readFileSync(abs(dir, 'audio/boom.wav'), 'utf8'), 'left here by hand');
});

test('rename and move take the file along and keep the id', async () => {
  const dir = project();
  const a = await sample(dir, 1, {name: 'one'});
  const b = await sample(dir, 2, {name: 'two'});

  const renamed = await store.withAudio(dir, (s) => s.rename(a.id, ' first  take '));
  assert.deepEqual([renamed.id, renamed.name, renamed.path, renamed.hash], [a.id, 'first take', 'audio/first take.wav', a.hash]);
  assert.deepEqual(files(dir), ['audio/first take.wav', 'audio/two.wav']);
  // Only the case changes.
  assert.equal((await store.withAudio(dir, (s) => s.rename(a.id, 'First Take'))).path, 'audio/First Take.wav');
  assert.deepEqual(files(dir), ['audio/First Take.wav', 'audio/two.wav']);
  // The same name again changes nothing.
  const rev = await store.audioRev(dir);
  await store.withAudio(dir, (s) => s.rename(a.id, 'First Take'));
  assert.equal(await store.audioRev(dir), rev);

  await assert.rejects(store.withAudio(dir, (s) => s.rename(a.id, 'TWO')), refused(409, 'name-taken'));
  await assert.rejects(store.withAudio(dir, (s) => s.rename(a.id, ' /// ')), refused(400, 'bad-name'));
  await assert.rejects(store.withAudio(dir, (s) => s.rename(a.id, 7)), refused(400, 'bad-name'));
  await assert.rejects(store.withAudio(dir, (s) => s.rename('s00000000ffff', 'x')), refused(404, 'no-sample'));

  // A sample moves into a folder that exists.
  await assert.rejects(store.withAudio(dir, (s) => s.move(a.id, 'music/beds')), refused(404, 'no-folder'));
  assert.equal(await store.withAudio(dir, (s) => s.createFolder('music/beds')), 'music/beds');
  assert.deepEqual((await registry(dir)).folders, ['music', 'music/beds']);
  const moved = await store.withAudio(dir, (s) => s.move(a.id, 'music/beds'));
  assert.deepEqual([moved.id, moved.folder, moved.path], [a.id, 'music/beds', 'audio/music/beds/First Take.wav']);
  assert.deepEqual(files(dir), ['audio/music/beds/First Take.wav', 'audio/two.wav']);
  assert.equal((await readFrames(abs(dir, moved.path), 0, 960)).length, 960);
  // Into a folder where the name is taken: refused, nothing moves.
  await store.withAudio(dir, (s) => s.rename(b.id, 'first take'));
  await assert.rejects(store.withAudio(dir, (s) => s.move(b.id, 'music/beds')), refused(409, 'name-taken'));
  assert.deepEqual(files(dir), ['audio/first take.wav', 'audio/music/beds/First Take.wav']);
  // Back to the top level, once the name is free there.
  await assert.rejects(store.withAudio(dir, (s) => s.move(a.id, '')), refused(409, 'name-taken'));
  await store.withAudio(dir, (s) => s.rename(b.id, 'two'));
  assert.equal((await store.withAudio(dir, (s) => s.move(a.id, ''))).path, 'audio/First Take.wav');
  assert.deepEqual(files(dir), ['audio/First Take.wav', 'audio/two.wav']);
});

test('a path that leaves the audio folder, or is not a clean path, is refused', async () => {
  const dir = project();
  const a = await sample(dir, 1, {name: 'one'});
  for (const bad of ['..', '../..', 'a/../b', '/abs', 'a//b', 'a/', './a', 'a\\b', 'a:b', ' a', 'a ', '.hidden', 'a\nb', 7, null, undefined, ['a'], 'a/b/c/d/e/f/g', 'x'.repeat(81)]) {
    await assert.rejects(store.withAudio(dir, (s) => s.createFolder(bad)), refused(400, 'bad-folder'), `create ${JSON.stringify(bad)}`);
    await assert.rejects(store.withAudio(dir, (s) => s.move(a.id, bad)), refused(400, 'bad-folder'), `move to ${JSON.stringify(bad)}`);
    await assert.rejects(store.withAudio(dir, (s) => s.renameFolder('music', bad)), (e: {status?: number}) => e.status === 400 || e.status === 404, `rename to ${JSON.stringify(bad)}`);
  }
  await assert.rejects(store.withAudio(dir, (s) => s.createFolder('')), refused(400, 'bad-folder'));
  assert.deepEqual(await registry(dir).then((r) => r.folders), []);
  assert.deepEqual(files(dir), ['audio/one.wav']);
  assert.deepEqual(fs.readdirSync(path.dirname(dir)).includes('b'), false);
});

test('folders are real directories: create, rename, move with what they hold, delete', async () => {
  const dir = project();
  await store.withAudio(dir, (s) => s.createFolder('music'));
  await store.withAudio(dir, (s) => s.createFolder('music/beds/slow'));
  await store.withAudio(dir, (s) => s.createFolder('sfx'));
  assert.deepEqual(dirs(dir), ['music', 'music/beds', 'music/beds/slow', 'sfx']);
  await assert.rejects(store.withAudio(dir, (s) => s.createFolder('SFX')), refused(409, 'name-taken'));
  await assert.rejects(store.withAudio(dir, (s) => s.createFolder('music/Beds')), refused(409, 'name-taken'));
  const a = await sample(dir, 1, {name: 'a', folder: 'music'});
  const b = await sample(dir, 2, {name: 'b', folder: 'music/beds/slow'});

  // Rename: everything under it follows.
  await store.withAudio(dir, (s) => s.renameFolder('music', 'score'));
  assert.deepEqual((await registry(dir)).folders, ['score', 'score/beds', 'score/beds/slow', 'sfx']);
  assert.deepEqual(dirs(dir), ['score', 'score/beds', 'score/beds/slow', 'sfx']);
  assert.deepEqual(await paths(dir), ['audio/score/a.wav', 'audio/score/beds/slow/b.wav']);
  assert.deepEqual(files(dir), ['audio/score/a.wav', 'audio/score/beds/slow/b.wav']);
  assert.deepEqual((await registry(dir)).samples.map((e) => e.id).sort(), [a.id, b.id].sort());
  // Move: a folder goes under another, or to the top.
  await store.withAudio(dir, (s) => s.renameFolder('score/beds', 'sfx/beds'));
  assert.deepEqual((await registry(dir)).folders, ['score', 'sfx', 'sfx/beds', 'sfx/beds/slow']);
  assert.deepEqual(await paths(dir), ['audio/score/a.wav', 'audio/sfx/beds/slow/b.wav']);
  await store.withAudio(dir, (s) => s.renameFolder('sfx/beds/slow', 'slow'));
  assert.deepEqual(files(dir), ['audio/score/a.wav', 'audio/slow/b.wav']);
  // Only the case changes.
  await store.withAudio(dir, (s) => s.renameFolder('slow', 'Slow'));
  assert.deepEqual(await paths(dir), ['audio/Slow/b.wav', 'audio/score/a.wav']);

  await assert.rejects(store.withAudio(dir, (s) => s.renameFolder('sfx', 'sfx/beds/inner')), refused(400, 'bad-folder'));
  await assert.rejects(store.withAudio(dir, (s) => s.renameFolder('sfx', 'SCORE')), refused(409, 'name-taken'));
  await assert.rejects(store.withAudio(dir, (s) => s.renameFolder('nowhere', 'x')), refused(404, 'no-folder'));
  await assert.rejects(store.withAudio(dir, (s) => s.renameFolder('sfx', 'nowhere/x')), refused(404, 'no-folder'));
  await assert.rejects(store.withAudio(dir, (s) => s.renameFolder('sfx', '')), refused(400, 'bad-folder'));
  // Nesting is limited where the folder would land, counted with what is inside it.
  await store.withAudio(dir, (s) => s.createFolder('d1/d2/d3/d4/d5'));
  await assert.rejects(store.withAudio(dir, (s) => s.renameFolder('sfx', 'd1/d2/d3/d4/d5/sfx')), refused(400, 'bad-folder'));
  await assert.rejects(store.withAudio(dir, (s) => s.createFolder('d1/d2/d3/d4/d5/d6/d7')), refused(400, 'bad-folder'));

  // Delete: an empty folder goes; one that holds something only when everything in it may go too.
  await assert.rejects(store.withAudio(dir, (s) => s.deleteFolder('score')), (e: {status?: number; code?: string; samples?: number; folders?: number}) => e.status === 409 && e.code === 'folder-not-empty' && e.samples === 1 && e.folders === 0);
  await assert.rejects(store.withAudio(dir, (s) => s.deleteFolder('sfx')), (e: {code?: string; samples?: number; folders?: number}) => e.code === 'folder-not-empty' && e.samples === 0 && e.folders === 1);
  await assert.rejects(store.withAudio(dir, (s) => s.deleteFolder('nowhere')), refused(404, 'no-folder'));
  await assert.rejects(store.withAudio(dir, (s) => s.deleteFolder('')), refused(404, 'no-folder'));
  assert.deepEqual(await store.withAudio(dir, (s) => s.deleteFolder('sfx/beds')), []);
  assert.deepEqual(await store.withAudio(dir, (s) => s.deleteFolder('sfx')), []);
  await store.withAudio(dir, (s) => s.move(b.id, 'd1/d2'));
  assert.deepEqual((await store.withAudio(dir, async (s) => s.samplesUnder('d1'))).map((e) => e.id), [b.id]);
  const gone = await store.withAudio(dir, (s) => s.deleteFolder('d1', {recursive: true}));
  assert.deepEqual(gone.map((e) => [e.id, e.path]), [[b.id, 'audio/d1/d2/b.wav']]);
  assert.deepEqual((await registry(dir)).folders, ['Slow', 'score']);
  assert.deepEqual(dirs(dir), ['Slow', 'score']);
  assert.deepEqual(files(dir), ['audio/score/a.wav']);
});

test('a project holds at most 5000 samples and 500 folders', async () => {
  const dir = project();
  // A registry at both limits, written as the store writes it: every sample is a link to one file.
  const one = writeWav(abs(dir, 'audio/n0.wav'), {frames: 10}, constant(0.5));
  const hash = await fileHash(one);
  const folders = Array.from({length: AUDIO_LIMITS.folders}, (_, i) => `f${String(i).padStart(3, '0')}`);
  for (const f of folders) fs.mkdirSync(abs(dir, `audio/${f}`));
  const samples = Array.from({length: AUDIO_LIMITS.samples}, (_, i) => {
    if (i) fs.linkSync(one, abs(dir, `audio/n${i}.wav`));
    return {id: `s${i.toString(16).padStart(12, '0')}`, path: `audio/n${i}.wav`, folder: '', name: `n${i}`, hash, frames: 10, channels: 1, encoding: 's16', duration: 10 / 48000, bytes: 64, addedAt: '2026-01-01T00:00:00.000Z', origin: 'import'};
  });
  fs.mkdirSync(meta(dir), {recursive: true});
  fs.writeFileSync(meta(dir, 'index.json'), JSON.stringify({version: 1, rev: 9, folders, samples}));

  assert.equal(await store.audioRev(dir), 9);
  await assert.rejects(add(dir, source(1), {name: 'one too many'}), refused(409, 'sample-limit'));
  await assert.rejects(store.withAudio(dir, (s) => s.createFolder('one-too-many')), refused(409, 'folder-limit'));
  assert.equal(fs.existsSync(abs(dir, 'audio/one-too-many')), false);
  assert.equal(fs.existsSync(meta(dir, 'tmp')), false);
  // With one sample gone there is room for one again, but not in a folder that would be a new one.
  await store.withAudio(dir, (s) => s.remove('s000000000001'));
  await assert.rejects(add(dir, source(1), {name: 'x', folder: 'new-folder'}), refused(409, 'folder-limit'));
  assert.equal((await add(dir, source(1), {name: 'fits', folder: 'f000'})).sample.path, 'audio/f000/fits.wav');
  await assert.rejects(add(dir, source(2), {name: 'again too many'}), refused(409, 'sample-limit'));
});

test('unsaved or not: the truth table', async () => {
  const dir = project();
  const dirty = () => store.audioDirty(dir);
  assert.equal(await dirty(), false);
  const a = await sample(dir, 1, {name: 'a', recipe: {seed: 1}});
  assert.equal(await dirty(), true, 'a sample was added and nothing was ever saved');
  await store.commitAudio(dir);
  assert.equal(await dirty(), false, 'saved');
  assert.deepEqual(JSON.parse(fs.readFileSync(meta(dir, 'saved.json'), 'utf8')).samples.map((s: {id: string; path: string; hash: string}) => [s.id, s.path, s.hash]), [[a.id, 'audio/a.wav', a.hash]]);

  // The same audio again changes nothing.
  assert.equal((await add(dir, source(1), {name: 'a'})).reused, true);
  assert.equal(await dirty(), false);
  // A rename, and the rename back.
  await store.withAudio(dir, (s) => s.rename(a.id, 'b'));
  assert.equal(await dirty(), true);
  await store.withAudio(dir, (s) => s.rename(a.id, 'a'));
  assert.equal(await dirty(), false);
  // A folder, and the folder gone again.
  await store.withAudio(dir, (s) => s.createFolder('sfx'));
  assert.equal(await dirty(), true);
  await store.withAudio(dir, (s) => s.move(a.id, 'sfx'));
  await store.withAudio(dir, (s) => s.move(a.id, ''));
  assert.equal(await dirty(), true);
  await store.withAudio(dir, (s) => s.deleteFolder('sfx'));
  assert.equal(await dirty(), false);
  // How a generated sound was made is part of what is saved.
  await store.withAudio(dir, (s) => s.updateMeta(a.id, {recipe: {seed: 2}}));
  assert.equal(await dirty(), true);
  await store.withAudio(dir, (s) => s.updateMeta(a.id, {recipe: {seed: 1}}));
  assert.equal(await dirty(), false);
  await store.withAudio(dir, (s) => s.updateMeta(a.id, {}));
  assert.equal(await dirty(), false);
  // Another sample; that sample deleted again.
  const b = await sample(dir, 2, {name: 'b'});
  assert.equal(await dirty(), true);
  await store.withAudio(dir, (s) => s.remove(b.id));
  assert.equal(await dirty(), false);
  // New content.
  await replace(dir, a.id, source(3));
  assert.equal(await dirty(), true);
  await store.commitAudio(dir);
  assert.equal(await dirty(), false);
  // The same content as new content is no change.
  await replace(dir, a.id, source(3));
  assert.equal(await dirty(), false);
  assert.deepEqual(trash(dir), []);
  // A saved sample deleted.
  await store.withAudio(dir, (s) => s.remove(a.id));
  assert.equal(await dirty(), true);
  await store.commitAudio(dir);
  assert.equal(await dirty(), false);
  assert.deepEqual(files(dir), []);
});

test('Discard: what was added since the save goes, what was deleted comes back as it was', async () => {
  const dir = project();
  const a = await sample(dir, 1, {name: 'a', folder: 'sfx'});
  const b = await sample(dir, 2, {name: 'b'});
  await store.commitAudio(dir);
  const bytesA = fs.readFileSync(abs(dir, a.path));
  const epoch = store.audioEpoch(dir);

  const c = await sample(dir, 3, {name: 'c', folder: 'new/deep'});
  fs.writeFileSync(abs(dir, 'audio/stray.txt'), 'put here by hand');
  await store.withAudio(dir, (s) => s.remove(a.id));
  assert.deepEqual(trash(dir), [`${a.id}-${a.hash}.wav`]);
  assert.deepEqual(files(dir), ['audio/b.wav', 'audio/new/deep/c.wav', 'audio/stray.txt']);
  assert.equal(await store.withAudio(dir, async (s) => s.isUnsaved(c)), true);
  assert.equal(await store.withAudio(dir, async (s) => s.isUnsaved(b)), false);

  const rev = await store.audioRev(dir);
  assert.deepEqual(await store.discardAudio(dir), {restored: 1, removed: 2, missing: 0});
  assert.deepEqual(files(dir), ['audio/b.wav', 'audio/sfx/a.wav']);
  assert.deepEqual(dirs(dir), ['sfx']);
  assert.ok(fs.readFileSync(abs(dir, a.path)).equals(bytesA));
  const now = await registry(dir);
  assert.deepEqual(now.samples.map((e) => [e.id, e.path, e.hash]).sort(), [[a.id, a.path, a.hash], [b.id, b.path, b.hash]].sort());
  assert.deepEqual([now.folders, now.dirty], [['sfx'], false]);
  assert.ok(now.rev > rev, 'the page is told to fetch the list again');
  assert.equal(store.audioEpoch(dir), epoch + 1);
  assert.deepEqual([trash(dir), fs.existsSync(meta(dir, 'stage')), fs.existsSync(meta(dir, 'pending.json'))], [[], false, false]);
  // Nothing changed since: a discard changes nothing.
  assert.deepEqual(await store.discardAudio(dir), {restored: 0, removed: 0, missing: 0});
  assert.deepEqual(files(dir), ['audio/b.wav', 'audio/sfx/a.wav']);
});

test('Discard: replaced content, renames and moves return to the saved state', async () => {
  const dir = project();
  const a = await sample(dir, 1, {name: 'a'});
  const b = await sample(dir, 2, {name: 'b', folder: 'music'});
  const c = await sample(dir, 3, {name: 'c', folder: 'music'});
  await store.commitAudio(dir);
  const before = new Map([a, b, c].map((e) => [e.id, fs.readFileSync(abs(dir, e.path))]));

  // New content for a (twice: only the saved content is kept), b renamed and moved, the folder of c renamed.
  const a2 = await replace(dir, a.id, source(4, {frames: 2000, channels: 2}));
  assert.deepEqual([a2.id, a2.path, a2.frames, a2.channels], [a.id, a.path, 2000, 2]);
  assert.notEqual(a2.hash, a.hash);
  await replace(dir, a.id, source(5));
  assert.deepEqual(trash(dir), [`${a.id}-${a.hash}.wav`]);
  await store.withAudio(dir, (s) => s.rename(b.id, 'renamed'));
  await store.withAudio(dir, (s) => s.createFolder('other'));
  await store.withAudio(dir, (s) => s.move(b.id, 'other'));
  await store.withAudio(dir, (s) => s.renameFolder('music', 'score'));
  assert.deepEqual(files(dir), ['audio/a.wav', 'audio/other/renamed.wav', 'audio/score/c.wav']);

  assert.deepEqual(await store.discardAudio(dir), {restored: 3, removed: 1, missing: 0});
  assert.deepEqual(files(dir), ['audio/a.wav', 'audio/music/b.wav', 'audio/music/c.wav']);
  assert.deepEqual(dirs(dir), ['music']);
  for (const e of [a, b, c]) assert.ok(fs.readFileSync(abs(dir, e.path)).equals(before.get(e.id)!), e.path);
  const now = await registry(dir);
  assert.deepEqual(now.samples.map((e) => [e.id, e.path, e.hash, e.frames]).sort(), [a, b, c].map((e) => [e.id, e.path, e.hash, e.frames]).sort());
  assert.deepEqual([now.folders, now.dirty], [['music'], false]);
  // The reader serves the content that is back, not the one it had open.
  assert.equal((await readWavInfo(abs(dir, a.path))).frames, 960);
});

test('Discard: a sample deleted after its content was replaced comes back with the saved content', async () => {
  const dir = project();
  const a = await sample(dir, 1, {name: 'a'});
  await store.commitAudio(dir);
  const saved = fs.readFileSync(abs(dir, a.path));
  await replace(dir, a.id, source(2));
  await store.withAudio(dir, (s) => s.remove(a.id));
  // The content that was never saved is gone for good; the saved one waits.
  assert.deepEqual(trash(dir), [`${a.id}-${a.hash}.wav`]);
  assert.deepEqual(files(dir), []);
  assert.deepEqual(await store.discardAudio(dir), {restored: 1, removed: 0, missing: 0});
  assert.ok(fs.readFileSync(abs(dir, 'audio/a.wav')).equals(saved));
  assert.equal((await registry(dir)).samples[0].hash, a.hash);
});

test('Save keeps the state as it is and lets go of what a discard would have needed', async () => {
  const dir = project();
  const a = await sample(dir, 1, {name: 'a'});
  const b = await sample(dir, 2, {name: 'b'});
  await store.commitAudio(dir);
  await store.withAudio(dir, (s) => s.remove(a.id));
  await replace(dir, b.id, source(3));
  const c = await sample(dir, 4, {name: 'c'});
  assert.equal(trash(dir).length, 2);
  const epoch = store.audioEpoch(dir);

  await store.commitAudio(dir);
  assert.equal(fs.existsSync(meta(dir, 'trash')), false);
  assert.equal(await store.audioDirty(dir), false);
  assert.equal(store.audioEpoch(dir), epoch + 1);
  assert.equal(await store.withAudio(dir, async (s) => s.isUnsaved(c)), false);
  const kept = await registry(dir);
  // A discard now returns to this save.
  await store.withAudio(dir, (s) => s.remove(c.id));
  await sample(dir, 5, {name: 'd'});
  assert.deepEqual(await store.discardAudio(dir), {restored: 1, removed: 1, missing: 0});
  assert.deepEqual((await registry(dir)).samples, kept.samples);
  assert.deepEqual(files(dir), ['audio/b.wav', 'audio/c.wav']);
});

test('a sample the save does not hold is deleted outright, unless its deletion is to be taken back', async () => {
  const dir = project();
  const a = await sample(dir, 1, {name: 'a', folder: 'sfx'});
  // Deleted outright: nothing is kept.
  assert.equal((await store.withAudio(dir, (s) => s.remove(a.id))).id, a.id);
  assert.deepEqual([files(dir), trash(dir)], [[], []]);
  assert.equal(await store.withAudio(dir, (s) => s.restore(a)), null);

  // Kept until the next save or discard: it can be brought back, under the same id.
  const b = await sample(dir, 2, {name: 'b', folder: 'sfx', recipe: {seed: 7}});
  const removed = await store.withAudio(dir, (s) => s.remove(b.id, {keep: true}));
  assert.deepEqual(trash(dir), [`${b.id}-${b.hash}.wav`]);
  assert.deepEqual(await paths(dir), []);
  const back = await store.withAudio(dir, (s) => s.restore(removed));
  assert.deepEqual(back, b);
  assert.deepEqual([files(dir), trash(dir)], [['audio/sfx/b.wav'], []]);
  // Brought back twice: it is there already.
  assert.deepEqual(await store.withAudio(dir, (s) => s.restore(removed)), b);

  // Its place was taken meanwhile, and its folder is gone: it comes back beside the newcomer.
  await store.withAudio(dir, (s) => s.remove(b.id, {keep: true}));
  await store.withAudio(dir, (s) => s.deleteFolder('sfx'));
  await sample(dir, 3, {name: 'b', folder: 'sfx'});
  const beside = await store.withAudio(dir, (s) => s.restore(removed));
  assert.deepEqual([beside?.id, beside?.path, beside?.hash], [b.id, 'audio/sfx/b 2.wav', b.hash]);

  // A folder deleted with what it holds, kept the same way.
  const all = await store.withAudio(dir, (s) => s.deleteFolder('sfx', {recursive: true, keep: true}));
  assert.equal(all.length, 2);
  assert.equal(trash(dir).length, 2);
  // After a save there is nothing left to bring back.
  await store.commitAudio(dir);
  assert.equal(await store.withAudio(dir, (s) => s.restore(removed)), null);
  assert.deepEqual(files(dir), []);
});

test('a discard that was cut short is finished the next time the audio is used', async () => {
  // Cut after the saved files were set aside and the folder was cleared.
  {
    const dir = project();
    const a = await sample(dir, 1, {name: 'a'});
    const b = await sample(dir, 2, {name: 'b', folder: 'sfx'});
    await store.commitAudio(dir);
    await sample(dir, 3, {name: 'c'});
    await store.withAudio(dir, (s) => s.rename(a.id, 'a2'));
    // What the first two steps of a discard leave on disk.
    fs.mkdirSync(meta(dir, 'stage'));
    fs.renameSync(abs(dir, 'audio/a2.wav'), meta(dir, 'stage', `${a.id}.wav`));
    fs.renameSync(abs(dir, 'audio/sfx/b.wav'), meta(dir, 'stage', `${b.id}.wav`));
    fs.rmSync(abs(dir, 'audio'), {recursive: true});
    fs.writeFileSync(meta(dir, 'pending.json'), JSON.stringify({op: 'discard', at: new Date().toISOString(), step: 'restore'}));
    store.forgetAudio(dir);

    assert.equal(await store.audioDirty(dir), false);
    assert.deepEqual(files(dir), ['audio/a.wav', 'audio/sfx/b.wav']);
    assert.deepEqual((await registry(dir)).samples.map((e) => [e.id, e.path, e.hash]).sort(), [[a.id, a.path, a.hash], [b.id, b.path, b.hash]].sort());
    assert.deepEqual([fs.existsSync(meta(dir, 'stage')), fs.existsSync(meta(dir, 'pending.json'))], [false, false]);
    assert.equal(await store.withAudio(dir, async (s) => s.isMissing(a.id) || s.isMissing(b.id)), false);
  }
  // Cut while the saved files were being set aside: one is, one is still in place, one waits in the trash.
  {
    const dir = project();
    const a = await sample(dir, 1, {name: 'a'});
    const b = await sample(dir, 2, {name: 'b'});
    const c = await sample(dir, 3, {name: 'c'});
    await store.commitAudio(dir);
    await store.withAudio(dir, (s) => s.remove(a.id));
    await sample(dir, 4, {name: 'd'});
    fs.mkdirSync(meta(dir, 'stage'));
    fs.renameSync(abs(dir, 'audio/b.wav'), meta(dir, 'stage', `${b.id}.wav`));
    fs.writeFileSync(meta(dir, 'pending.json'), JSON.stringify({op: 'discard', at: new Date().toISOString(), step: 'stage'}));
    store.forgetAudio(dir);

    assert.equal(await store.audioRev(dir) > 0, true);
    assert.deepEqual(files(dir), ['audio/a.wav', 'audio/b.wav', 'audio/c.wav']);
    assert.deepEqual((await registry(dir)).samples.map((e) => e.id).sort(), [a.id, b.id, c.id].sort());
    assert.deepEqual([await store.audioDirty(dir), trash(dir), fs.existsSync(meta(dir, 'stage')), fs.existsSync(meta(dir, 'pending.json'))], [false, [], false, false]);
  }
  // A marker that cannot be read: the discard starts over.
  {
    const dir = project();
    const a = await sample(dir, 1, {name: 'a'});
    await store.commitAudio(dir);
    await sample(dir, 2, {name: 'b'});
    fs.writeFileSync(meta(dir, 'pending.json'), '{"op":');
    store.forgetAudio(dir);
    assert.deepEqual(await paths(dir), [a.path]);
    assert.deepEqual(files(dir), ['audio/a.wav']);
  }
});

test('a saved file that is lost is reported and shown as missing, not silently dropped', async () => {
  const dir = project();
  const a = await sample(dir, 1, {name: 'a'});
  const b = await sample(dir, 2, {name: 'b'});
  await store.commitAudio(dir);
  await store.withAudio(dir, (s) => s.remove(a.id));
  fs.rmSync(meta(dir, 'trash'), {recursive: true});
  assert.deepEqual(await store.discardAudio(dir), {restored: 0, removed: 0, missing: 1});
  await store.withAudio(dir, async (s) => {
    assert.deepEqual([s.isMissing(a.id), s.isMissing(b.id)], [true, false]);
    assert.equal(s.file(a.id), null);
    assert.equal(s.file(b.id)?.abs, abs(dir, 'audio/b.wav'));
    assert.equal(s.view(s.entry(a.id)!, 2).missing, true);
    assert.equal(s.infos().get(a.id)?.missing, true);
    assert.equal(s.infos().get(b.id)?.missing, undefined);
  });
  // New content makes it whole again.
  await replace(dir, a.id, source(3));
  assert.equal(await store.withAudio(dir, async (s) => s.isMissing(a.id)), false);
  assert.deepEqual(files(dir), ['audio/a.wav', 'audio/b.wav']);
});

test('on first use the registry and the folder are brought in line', async () => {
  const dir = project();
  const a = await sample(dir, 1, {name: 'a'});
  const b = await sample(dir, 2, {name: 'b', folder: 'sfx'});
  await store.commitAudio(dir);
  const rev = await store.audioRev(dir);
  store.forgetAudio(dir);

  // Between two runs of the application: a file deleted by hand, files and folders put there by hand.
  fs.rmSync(abs(dir, a.path));
  writeWav(abs(dir, 'audio/stray.wav'), {frames: 480, channels: 2, encoding: 'f32'}, tone(500, 0.2));
  writeWav(abs(dir, 'audio/found/deeper/inside.wav'), {frames: 100}, tone(600, 0.2));
  writeWav(abs(dir, 'audio/cd quality.wav'), {frames: 100, rate: 44100}, tone(600, 0.2));
  writeWav(abs(dir, 'audio/sfx/B.wav'), {frames: 100}, tone(700, 0.2));
  writeWav(abs(dir, 'audio/.hidden.wav'), {frames: 100}, tone(800, 0.2));
  fs.writeFileSync(abs(dir, 'audio/notes.txt'), 'words');
  fs.mkdirSync(abs(dir, 'audio/.cache'));
  fs.mkdirSync(meta(dir, 'tmp'), {recursive: true});
  fs.writeFileSync(meta(dir, 'tmp', '.tmp-old.wav'), 'left by an import that never finished');
  fs.utimesSync(meta(dir, 'tmp', '.tmp-old.wav'), new Date(Date.now() - 2 * 3600_000), new Date(Date.now() - 2 * 3600_000));

  const now = await registry(dir);
  assert.deepEqual(now.folders, ['found', 'found/deeper', 'sfx']);
  assert.deepEqual(now.samples.map((e) => e.path).sort(), ['audio/a.wav', 'audio/found/deeper/inside.wav', 'audio/sfx/b.wav', 'audio/stray.wav']);
  assert.ok(now.rev > rev);
  const stray = now.samples.find((e) => e.name === 'stray')!;
  assert.match(stray.id, SAMPLE_ID_RE);
  assert.deepEqual([stray.folder, stray.frames, stray.channels, stray.encoding, stray.origin, stray.hash], ['', 480, 2, 'f32', 'import', await fileHash(abs(dir, 'audio/stray.wav'))]);
  await store.withAudio(dir, async (s) => {
    assert.deepEqual([s.isMissing(a.id), s.isMissing(b.id), s.isMissing(stray.id)], [true, false, false]);
    assert.equal(s.isUnsaved(stray), true);
  });
  // What is not a stored sample stays where it is, unlisted; stale scratch is cleared.
  for (const left of ['audio/cd quality.wav', 'audio/sfx/B.wav', 'audio/.hidden.wav', 'audio/notes.txt']) assert.equal(fs.existsSync(abs(dir, left)), true, left);
  assert.equal(fs.existsSync(meta(dir, 'tmp')), false);
  assert.equal(await store.audioDirty(dir), true);
});

test('a registry that cannot be read is an error, never an empty project', async () => {
  const dir = project();
  const a = await sample(dir, 1, {name: 'a'});
  store.forgetAudio(dir);
  const good = fs.readFileSync(meta(dir, 'index.json'), 'utf8');
  for (const bad of ['{"version":1,', '[]', JSON.stringify({version: 2, rev: 1, folders: [], samples: []}), JSON.stringify({version: 1, rev: 1, folders: [], samples: [{id: 'nope'}]})]) {
    fs.writeFileSync(meta(dir, 'index.json'), bad);
    await assert.rejects(store.audioRev(dir), /not readable/);
    await assert.rejects(store.audioDirty(dir), /not readable/);
    await assert.rejects(store.commitAudio(dir), /not readable/);
    await assert.rejects(store.discardAudio(dir), /not readable/);
  }
  assert.deepEqual(files(dir), ['audio/a.wav']);
  fs.writeFileSync(meta(dir, 'index.json'), good);
  assert.deepEqual(await paths(dir), [a.path]);
});

test('content is never changed in place: a copy that shares the files keeps what it had', async () => {
  const dir = project();
  const a = await sample(dir, 1, {name: 'a'});
  await store.commitAudio(dir);
  // Another project made from this one shares the file.
  const copy = path.join(root, 'shared-copy.wav');
  fs.linkSync(abs(dir, a.path), copy);
  const original = fs.readFileSync(copy);
  const inode = fs.statSync(copy).ino;

  await replace(dir, a.id, source(2));
  assert.ok(fs.readFileSync(copy).equals(original));
  assert.notEqual(fs.statSync(abs(dir, a.path)).ino, inode);
  await store.withAudio(dir, (s) => s.rename(a.id, 'renamed'));
  await store.discardAudio(dir);
  assert.ok(fs.readFileSync(copy).equals(original));
  assert.ok(fs.readFileSync(abs(dir, a.path)).equals(original));
  await store.withAudio(dir, (s) => s.remove(a.id));
  await store.commitAudio(dir);
  assert.ok(fs.readFileSync(copy).equals(original));
});

test('imports that run at the same time all land, each under its own name', async () => {
  const dir = project();
  const count = 12;
  const done = await Promise.all(Array.from({length: count}, (_, k) => add(dir, source(k), {name: 'take', folder: 'takes'})));
  assert.equal(new Set(done.map((d) => d.sample.id)).size, count);
  assert.deepEqual(done.map((d) => d.sample.name).sort(), ['take', ...Array.from({length: count - 1}, (_, i) => `take ${i + 2}`)].sort());
  const now = await registry(dir);
  assert.deepEqual([now.samples.length, now.rev, now.folders], [count, count, ['takes']]);
  assert.equal(files(dir).length, count);
  for (const d of done) assert.equal(await fileHash(abs(dir, d.sample.path)), d.sample.hash);
  assert.equal(fs.existsSync(meta(dir, 'tmp')), false);
});

test('how a sample stands, as the page is told', async () => {
  const dir = project();
  const a = await sample(dir, 1, {name: 'a', recipe: {seed: 1}, origin: 'generated', folder: 'sfx'});
  await store.withAudio(dir, async (s) => {
    const v = s.view(s.entry(a.id)!, 3);
    assert.deepEqual([v.id, v.hasRecipe, v.uses, v.unsaved, v.missing, 'recipe' in v], [a.id, true, 3, true, false, false]);
    assert.deepEqual(s.infos().get(a.id), {id: a.id, hash: a.hash, frames: 960, channels: 1, name: 'a'});
    assert.equal(s.entry('s00000000ffff'), null);
    assert.equal(s.file('s00000000ffff'), null);
    assert.equal(s.dir, path.resolve(dir));
  });
  await store.commitAudio(dir);
  assert.equal(await store.withAudio(dir, async (s) => s.view(s.entry(a.id)!, 0).unsaved), false);
  await replace(dir, a.id, source(2));
  assert.equal(await store.withAudio(dir, async (s) => s.view(s.entry(a.id)!, 0).unsaved), true);
  // What is handed out is a copy: changing it changes nothing.
  await store.withAudio(dir, async (s) => {
    s.samples[0].name = 'changed';
    s.folders.push('changed');
    s.entry(a.id)!.name = 'changed';
  });
  assert.deepEqual(await registry(dir).then((r) => [r.samples[0].name, r.folders]), ['a', ['sfx']]);
});

test('the waveform of a sample is computed once per content and kept', async () => {
  const dir = project();
  // Half a second: a quarter loud, a quarter at −20 dB.
  const a = (await add(dir, source(0, {frames: 24000}, (i) => (i < 12000 ? (i % 2 ? 1 : -1) * 0.999 : 0.1)), {name: 'a'})).sample;
  const peaks = await store.samplePeaks(dir, a.id);
  assert.deepEqual([peaks?.hash, peaks?.rate], [a.hash, 100]);
  const bytes = Buffer.from(peaks!.data, 'base64');
  assert.equal(bytes.length, 50);
  assert.deepEqual([...bytes], [...Array(25).fill(0), ...Array(25).fill(40)]);
  const cache = meta(dir, 'peaks', `${a.hash}.json`);
  assert.equal(fs.existsSync(cache), true);
  // Served from the cache: what the cache says is what comes back.
  fs.writeFileSync(cache, JSON.stringify({rate: 100, data: 'AAEC'}));
  assert.equal((await store.samplePeaks(dir, a.id))?.data, 'AAEC');
  // An unreadable cache is computed again.
  fs.writeFileSync(cache, 'nonsense');
  assert.equal((await store.samplePeaks(dir, a.id))?.data, peaks!.data);
  // New content, new waveform.
  const b = await replace(dir, a.id, source(0, {frames: 4800}, constant(0.5)));
  const next = await store.samplePeaks(dir, a.id);
  assert.deepEqual([next?.hash, [...Buffer.from(next!.data, 'base64')]], [b.hash, Array(10).fill(12)]);
  assert.equal(await store.samplePeaks(dir, 's00000000ffff'), null);
});
