import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { SampleIndex, uniqueName, sanitiseName, makeDir, moveSample, receiveImport, placeImport, removeParts, repairTakes, checkPath, folderExists } from '../server/samples.js';
import { wavHeader } from '../server/wav.js';

function samplesDir() {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rekord-samples-')), 'samples');
  fs.mkdirSync(dir);
  return dir;
}
/** A canonical 24-bit PCM file with `frames` frames of silence. */
const wav = (frames = 480, channels = 1, rate = 48000) => Buffer.concat([wavHeader({ rate, channels, bits: 24, dataBytes: frames * channels * 3 }), Buffer.alloc(frames * channels * 3)]);
const put = (dir, rel, data = wav()) => {
  const f = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, data);
  return f;
};
/** A request body arriving in chunks, as the http server hands it over. */
function request(body, { headers = {}, chunk = 1000, abortAfter = null } = {}) {
  const chunks = [];
  for (let i = 0; i < body.length; i += chunk) chunks.push(body.subarray(i, i + chunk));
  let sent = 0;
  const req = new Readable({
    read() {
      if (abortAfter !== null && sent >= abortAfter) return this.destroy();
      const next = chunks.shift();
      if (next) sent += next.length;
      this.push(next ?? null);
    },
  });
  req.headers = { 'content-length': String(body.length), ...headers };
  return req;
}
const parts = (dir) => fs.readdirSync(dir).filter((f) => f.startsWith('.import-'));

test('sample names from original file names, made unique against files and folders', () => {
  assert.equal(sanitiseName('My Song (final).mp3'), 'My Song (final).wav');
  assert.equal(sanitiseName('..hidden'), 'hidden.wav');
  assert.equal(sanitiseName('a/b\\c.flac'), 'c.wav');
  assert.equal(sanitiseName(''), 'sample.wav');
  assert.equal(sanitiseName('  lots   of   space  .ogg'), 'lots of space.wav');
  assert.equal(sanitiseName(`${'n'.repeat(100)}.mp3`), `${'n'.repeat(80)}.wav`);
  const dir = samplesDir();
  assert.equal(uniqueName(dir, 'x.wav'), 'x.wav');
  put(dir, 'x.wav');
  fs.mkdirSync(path.join(dir, 'x_2.wav'));
  assert.equal(uniqueName(dir, 'x.wav'), 'x_3.wav', 'a folder of that name counts too');
});

test('paths are checked: nested is fine, each refusal is 400 bad-path', () => {
  assert.equal(checkPath('a/b/c.wav'), 'a/b/c.wav');
  assert.equal(checkPath('', 'dir', { root: true }), '');
  for (const bad of ['../x.wav', '.import-0123456789abcdef.part', 'a/../b.wav', 'x', '']) {
    assert.throws(() => checkPath(bad), (e) => e.status === 400 && e.detail.code === 'bad-path', bad);
  }
});

test('the listing walks folders, keeps only .wav, skips dot entries and reuses its header cache', () => {
  const dir = samplesDir();
  put(dir, 'take.wav', wav(48000, 2));
  put(dir, 'sfx/hit.wav');
  put(dir, 'sfx/deep/low.WAV');
  put(dir, 'sfx/readme.txt', 'x');
  fs.mkdirSync(path.join(dir, 'empty'));
  put(dir, '.import-0123456789abcdef.part', 'half');
  put(dir, '.hidden/x.wav');
  put(dir, 'broken.wav', 'not a wav');
  put(dir, 'recording.wav');
  fs.symlinkSync(path.join(dir, 'take.wav'), path.join(dir, 'link.wav'));
  const index = new SampleIndex();
  const { files, dirs } = index.list(dir, { skip: new Set(['recording.wav']) });
  assert.deepEqual(dirs, ['empty', 'sfx', 'sfx/deep']);
  assert.deepEqual(files.map((f) => f.file).sort(), ['sfx/deep/low.WAV', 'sfx/hit.wav', 'take.wav']);
  const take = files.find((f) => f.file === 'take.wav');
  assert.deepEqual([take.duration, take.channels, take.rate, take.bits, take.size], [1, 2, 48000, 24, 44 + 48000 * 6]);
  assert.ok(files.every((f, i) => i === 0 || files[i - 1].mtime >= f.mtime), 'newest first');

  const cached = index.cache.get(path.join(dir, 'take.wav'));
  index.list(dir);
  assert.strictEqual(index.cache.get(path.join(dir, 'take.wav')), cached, 'unchanged file: the same cache entry');
  fs.rmSync(path.join(dir, 'sfx', 'hit.wav'));
  index.list(dir);
  assert.ok(!index.cache.has(path.join(dir, 'sfx', 'hit.wav')), 'a file that went is forgotten');
});

test('mkdir needs its parent and a free name', () => {
  const dir = samplesDir();
  let before = 0;
  assert.equal(makeDir(dir, 'sfx', { before: () => before++ }), 'sfx');
  assert.equal(makeDir(dir, 'sfx/deep'), 'sfx/deep');
  assert.ok(folderExists(dir, 'sfx/deep'));
  assert.throws(() => makeDir(dir, 'nope/deep', { before: () => before++ }), (e) => e.status === 404 && e.detail.code === 'no-such-folder');
  assert.throws(() => makeDir(dir, 'sfx', { before: () => before++ }), (e) => e.status === 409 && e.detail.code === 'exists');
  put(dir, 'x.wav');
  assert.throws(() => makeDir(dir, 'x.wav'), (e) => e.status === 409, 'a file has that name');
  assert.throws(() => makeDir(dir, '.dot'), { status: 400 });
  assert.equal(before, 1, 'before runs only once every check passed');
});

test('move: files and folders, collisions, into itself, depth, and the moved list', () => {
  const dir = samplesDir();
  put(dir, 'a.wav');
  put(dir, 'sfx/hit.wav');
  put(dir, 'sfx/deep/low.wav');
  fs.mkdirSync(path.join(dir, 'music'));
  let kinds = [];
  const before = ({ kind }) => kinds.push(kind);
  assert.deepEqual(moveSample(dir, 'a.wav', 'music/a.wav', { before }), { from: 'a.wav', to: 'music/a.wav', kind: 'file', moved: [{ from: 'a.wav', to: 'music/a.wav' }] });
  assert.ok(fs.existsSync(path.join(dir, 'music', 'a.wav')));
  const r = moveSample(dir, 'sfx', 'music/sfx', { before });
  assert.equal(r.kind, 'dir');
  assert.deepEqual(r.moved.sort((x, y) => x.to.localeCompare(y.to)), [{ from: 'sfx/deep/low.wav', to: 'music/sfx/deep/low.wav' }, { from: 'sfx/hit.wav', to: 'music/sfx/hit.wav' }]);
  assert.deepEqual(kinds, ['file', 'dir']);
  kinds = [];
  assert.throws(() => moveSample(dir, 'music', 'music/sfx/music', { before }), (e) => e.status === 409 && e.detail.code === 'into-itself');
  put(dir, 'b.wav');
  assert.throws(() => moveSample(dir, 'b.wav', 'music/a.wav', { before }), (e) => e.status === 409 && e.detail.code === 'exists');
  assert.throws(() => moveSample(dir, 'b.wav', 'nowhere/b.wav', { before }), (e) => e.status === 404 && e.detail.code === 'no-such-folder');
  assert.throws(() => moveSample(dir, 'gone.wav', 'g.wav', { before }), (e) => e.status === 404 && e.detail.code === 'no-such-sample');
  assert.throws(() => moveSample(dir, 'b.wav', 'b.mp3', { before }), (e) => e.status === 400, 'a file keeps .wav');
  fs.mkdirSync(path.join(dir, ...'d1/d2/d3/d4/d5/d6/d7'.split('/')), { recursive: true });
  assert.throws(() => moveSample(dir, 'music', 'd1/d2/d3/d4/d5/d6/d7/music', { before }), (e) => e.status === 400, 'deeper than eight levels');
  assert.deepEqual(kinds, [], 'nothing refused ran before');
  assert.deepEqual(moveSample(dir, 'b.wav', 'b.wav', { before }).moved, [], 'to itself: nothing moves');
  assert.deepEqual(kinds, []);
});

test('an upload lands as a part file, then under a unique name in its folder', async () => {
  const dir = samplesDir();
  fs.mkdirSync(path.join(dir, 'sfx'));
  put(dir, 'sfx/Hit.wav');
  const body = wav(4800, 2);
  const got = await receiveImport(request(body), { samplesDir: dir });
  assert.deepEqual([got.channels, got.rate, got.bits, got.dataBytes, got.bytes], [2, 48000, 24, 4800 * 6, body.length]);
  assert.match(path.basename(got.tmp), /^\.import-[0-9a-f]{16}\.part$/);
  assert.deepEqual(fs.readFileSync(got.tmp), body);
  let placed = null;
  const rel = placeImport(got.tmp, dir, 'sfx', 'Hit.flac', { before: (r) => (placed = r) });
  assert.equal(rel, 'sfx/Hit_2.wav');
  assert.equal(placed, rel, 'before saw the final path');
  assert.deepEqual(fs.readFileSync(path.join(dir, 'sfx', 'Hit_2.wav')), body);
  assert.deepEqual(parts(dir), []);
  const top = await receiveImport(request(wav(10)), { samplesDir: dir });
  assert.equal(placeImport(top.tmp, dir, '', 'take.wav'), 'take.wav');
});

test('a refused upload leaves no part file', async () => {
  const dir = samplesDir();
  const refuse = async (req, opts, status, code) => {
    await assert.rejects(() => receiveImport(req, { samplesDir: dir, ...opts }), (e) => e.status === status && e.detail?.code === code);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(parts(dir), [], code);
  };
  await refuse(request(wav(480, 1, 44100)), {}, 400, 'not-wav');
  const sixteen = Buffer.concat([wavHeader({ rate: 48000, channels: 1, bits: 16, dataBytes: 960 }), Buffer.alloc(960)]);
  await refuse(request(sixteen), {}, 400, 'not-wav');
  await refuse(request(Buffer.from('RIFF')), {}, 400, 'not-wav');
  const short = wav(480).subarray(0, 44 + 600);
  await refuse(request(short, { headers: { 'content-length': String(short.length) } }), {}, 400, 'not-wav');
  const long = Buffer.concat([wav(480), Buffer.alloc(30)]);
  await refuse(request(long), {}, 400, 'not-wav');
  await refuse(request(wav(48000)), { limit: 10000 }, 413, 'too-large');
  const body = wav(48000);
  await refuse(request(body, { headers: { 'content-length': undefined } }), { limit: 10000 }, 413, 'too-large');
  await refuse(request(wav(48000), { abortAfter: 5000 }), {}, 400, 'aborted');
  const got = await receiveImport(request(wav(10)), { samplesDir: dir });
  assert.throws(() => placeImport(got.tmp, dir, 'gone', 'x.wav'), (e) => e.status === 404 && e.detail.code === 'no-such-folder');
  assert.deepEqual(parts(dir), [], 'placing in a missing folder removes the part file');
});

test('removeParts drops half-received uploads; repair touches only top-level takes', () => {
  const dir = samplesDir();
  put(dir, '.import-0123456789abcdef.part', 'x');
  put(dir, '.import-fedcba9876543210.part', 'y');
  put(dir, 'keep.wav');
  assert.equal(removeParts(dir), 2);
  assert.deepEqual(fs.readdirSync(dir), ['keep.wav']);
  // A take cut short: the header still says 0 data bytes.
  const take = put(dir, 'recording_2026-11-22_10-00-00.wav', Buffer.concat([wavHeader({ rate: 48000, channels: 1, bits: 24, dataBytes: 0 }), Buffer.alloc(300)]));
  const nested = put(dir, 'sfx/recording_x.wav', Buffer.concat([wavHeader({ rate: 48000, channels: 1, bits: 24, dataBytes: 0 }), Buffer.alloc(300)]));
  const before = fs.readFileSync(nested);
  assert.equal(repairTakes(dir), 1);
  assert.equal(fs.readFileSync(take).readUInt32LE(40), 300);
  assert.deepEqual(fs.readFileSync(nested), before, 'a file in a folder is left byte for byte');
});
