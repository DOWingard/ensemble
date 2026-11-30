import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { trashPath, restoreToken, purgeToken, emptyTrash, listTrash, readMeta, TRASH_DIR, TOKEN_RE } from '../server/trash.js';

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rekord-trash-'));
  const samples = path.join(dir, 'samples');
  fs.mkdirSync(path.join(samples, 'sfx', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(samples, 'take.wav'), 'RIFF');
  fs.writeFileSync(path.join(samples, 'sfx', 'hit.wav'), 'HIT');
  fs.writeFileSync(path.join(samples, 'sfx', 'deep', 'low.wav'), 'LOW');
  fs.writeFileSync(path.join(samples, 'sfx', 'notes.txt'), 'x');
  return { dir, samples };
}

test('a file goes to the trash under a token with its meta, and comes back exactly', () => {
  const { dir, samples } = project();
  const r = trashPath(dir, samples, 'sfx/hit.wav');
  assert.match(r.token, TOKEN_RE);
  assert.deepEqual([r.kind, r.files], ['file', ['sfx/hit.wav']]);
  assert.ok(!fs.existsSync(path.join(samples, 'sfx', 'hit.wav')));
  const meta = readMeta(dir, r.token);
  assert.deepEqual([meta.path, meta.kind], ['sfx/hit.wav', 'file']);
  assert.ok(!Number.isNaN(Date.parse(meta.at)));
  assert.equal(fs.readFileSync(path.join(dir, TRASH_DIR, r.token, 'payload'), 'utf8'), 'HIT');

  assert.deepEqual(restoreToken(dir, samples, r.token), { path: 'sfx/hit.wav', kind: 'file', files: ['sfx/hit.wav'] });
  assert.equal(fs.readFileSync(path.join(samples, 'sfx', 'hit.wav'), 'utf8'), 'HIT');
  assert.ok(!fs.existsSync(path.join(dir, TRASH_DIR, r.token)), 'the entry is gone once restored');
  assert.throws(() => restoreToken(dir, samples, r.token), { status: 404 });
  const again = trashPath(dir, samples, 'sfx/hit.wav');
  assert.notEqual(again.token, r.token, 'a new token per delete');
});

test('a folder with its files is trashed and restored as one unit', () => {
  const { dir, samples } = project();
  const r = trashPath(dir, samples, 'sfx');
  assert.equal(r.kind, 'dir');
  assert.deepEqual(r.files.sort(), ['sfx/deep/low.wav', 'sfx/hit.wav']);
  assert.ok(!fs.existsSync(path.join(samples, 'sfx')));
  assert.deepEqual(listTrash(dir).map((e) => [e.path, e.kind, e.payload]), [['sfx', 'dir', true]]);
  const back = restoreToken(dir, samples, r.token);
  assert.deepEqual([back.path, back.kind, back.files.sort()], ['sfx', 'dir', ['sfx/deep/low.wav', 'sfx/hit.wav']]);
  assert.equal(fs.readFileSync(path.join(samples, 'sfx', 'notes.txt'), 'utf8'), 'x', 'everything in it came back');
});

test('restore refuses a taken place or a missing folder; a token can be reused once its payload is out', () => {
  const { dir, samples } = project();
  const r = trashPath(dir, samples, 'take.wav');
  fs.writeFileSync(path.join(samples, 'take.wav'), 'other');
  assert.throws(() => restoreToken(dir, samples, r.token), (e) => e.status === 409 && e.detail.code === 'exists');
  fs.rmSync(path.join(samples, 'take.wav'));
  const deep = trashPath(dir, samples, 'sfx/deep/low.wav');
  fs.rmSync(path.join(samples, 'sfx', 'deep'), { recursive: true });
  assert.throws(() => restoreToken(dir, samples, deep.token), (e) => e.status === 409 && e.detail.code === 'no-such-folder');
  assert.throws(() => trashPath(dir, samples, 'sfx/hit.wav', { token: deep.token }), (e) => e.status === 409, 'its payload is still there');
  restoreToken(dir, samples, r.token);
  const reused = trashPath(dir, samples, 'take.wav', { token: r.token });
  assert.equal(reused.token, r.token);
  assert.equal(readMeta(dir, r.token).path, 'take.wav');
});

test('purge and emptyTrash delete for good; foreign entries are ignored', () => {
  const { dir, samples } = project();
  const r = trashPath(dir, samples, 'take.wav');
  fs.mkdirSync(path.join(dir, TRASH_DIR, 'not-ours'));
  assert.deepEqual(listTrash(dir).map((e) => e.token), [r.token]);
  assert.equal(purgeToken(dir, r.token), true);
  assert.equal(purgeToken(dir, r.token), false);
  trashPath(dir, samples, 'sfx');
  assert.equal(emptyTrash(dir), 2);
  assert.ok(!fs.existsSync(path.join(dir, TRASH_DIR)));
  assert.equal(emptyTrash(dir), 0);
});

test('paths and tokens cannot escape their folders', () => {
  const { dir, samples } = project();
  for (const bad of ['../x.wav', '.hidden', 'a/../b.wav', 'a//b.wav', '/abs.wav', '', null, 'sfx/notes.txt']) {
    assert.throws(() => trashPath(dir, samples, bad), { status: 400 }, String(bad));
  }
  assert.throws(() => trashPath(dir, samples, 'missing.wav'), { status: 404 });
  for (const bad of ['nope', 'abc-12345678~../x', '42', 42, '../abc-12345678']) {
    assert.throws(() => restoreToken(dir, samples, bad), { status: 400 }, String(bad));
    assert.throws(() => purgeToken(dir, bad), { status: 400 }, String(bad));
  }
});
