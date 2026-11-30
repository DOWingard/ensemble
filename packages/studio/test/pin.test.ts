// A clip is pinned for an export by a hard link, or by a copy when the two folders are on
// different filesystems (a workspace on a second disk, an export folder on a removable one).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {pin} from '../server/render/assemble';

const tmpIn = (base: string) => fs.mkdtempSync(path.join(base, 'pin-test-'));

test('pin links within one filesystem', () => {
  const dir = tmpIn(os.tmpdir());
  try {
    fs.writeFileSync(path.join(dir, 'a.mp4'), 'clip');
    assert.equal(pin(path.join(dir, 'a.mp4'), path.join(dir, 'b.mp4')), 'linked');
    assert.equal(fs.statSync(path.join(dir, 'b.mp4')).ino, fs.statSync(path.join(dir, 'a.mp4')).ino);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('pin copies across filesystems, and the copy survives the original being removed', (t) => {
  // Two folders on different devices: the temporary folder and this package's folder.
  const here = path.resolve(import.meta.dirname, '..');
  const candidates = [os.tmpdir(), '/dev/shm', here].filter((d) => fs.existsSync(d));
  const byDev = new Map(candidates.map((d) => [fs.statSync(d).dev, d]));
  if (byDev.size < 2) return t.skip('this machine has one filesystem to test with');
  const [baseA, baseB] = [...byDev.values()];
  const a = tmpIn(baseA);
  const b = tmpIn(baseB);
  try {
    fs.writeFileSync(path.join(a, 'clip.mp4'), 'clip bytes');
    assert.equal(pin(path.join(a, 'clip.mp4'), path.join(b, 'clip.mp4')), 'copied');
    fs.rmSync(path.join(a, 'clip.mp4'));
    assert.equal(fs.readFileSync(path.join(b, 'clip.mp4'), 'utf8'), 'clip bytes');
  } finally {
    fs.rmSync(a, {recursive: true, force: true});
    fs.rmSync(b, {recursive: true, force: true});
  }
});

test('pin does not hide other failures', () => {
  const dir = tmpIn(os.tmpdir());
  try {
    assert.throws(() => pin(path.join(dir, 'missing.mp4'), path.join(dir, 'b.mp4')), {code: 'ENOENT'});
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
