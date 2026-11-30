import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as M from '../public/js/model.js';

const clip = (id, trackId, start, segs) => ({ id, trackId, start, segs });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const ORDER = ['a', 'b', 'c'];

test('split then splice restores the original segment list', () => {
  const c = clip('x', 'a', 2, [{ file: 'x.wav', offset: 1, dur: 4 }]);
  const [l, r] = M.splitClip(c, 3.5);
  near(M.clipDur(l), 1.5); near(r.start, 3.5); near(r.segs[0].offset, 2.5);
  assert.equal(l.trackId, 'a'); assert.equal(r.trackId, 'a');
  const { clip: j } = M.spliceClips([r, l]);
  assert.deepEqual(j.segs, [{ file: 'x.wav', offset: 1, dur: 4 }]);
  assert.equal(j.trackId, 'a');
  near(j.start, 2);
});

test('splice rejects gaps and mixed channels', () => {
  const a = clip('a', 'a', 0, [{ file: 'x', offset: 0, dur: 1 }]);
  assert.match(M.spliceClips([a, clip('b', 'a', 1.5, [{ file: 'y', offset: 0, dur: 1 }])]).error, /touching/);
  assert.match(M.spliceClips([a, clip('b', 'b', 1, [{ file: 'y', offset: 0, dur: 1 }])]).error, /same channel/);
  const { clip: j } = M.spliceClips([a, clip('b', 'a', 1, [{ file: 'y', offset: 0, dur: 1 }]), clip('c', 'a', 2, [{ file: 'x', offset: 5, dur: 1 }])]);
  assert.equal(j.segs.length, 3); near(M.clipDur(j), 3);
});

test('trim across segment boundaries and extend into the sample', () => {
  const c = clip('a', 'a', 10, [{ file: 'x', offset: 2, dur: 1 }, { file: 'y', offset: 0, dur: 2 }]);
  const t = M.trimLeft(c, 11.5);
  assert.equal(t.segs.length, 1); near(t.segs[0].offset, 0.5); near(M.clipEnd(t), 13);
  const ext = M.trimLeft(c, 7);
  near(ext.start, 8); near(ext.segs[0].offset, 0); // limited by the sample offset 2
  const r = M.trimRight(c, 10.5);
  assert.equal(r.segs.length, 1); near(M.clipDur(r), 0.5);
  near(M.rightSourceLimit(c, (f) => (f === 'y' ? 5 : 3)), 16);
});

test('resolveMove butts against the nearest neighbour on channels in lane order', () => {
  const o = clip('o', 'a', 5, [{ file: 'x', offset: 0, dur: 2 }]);
  const m = clip('m', 'a', 0, [{ file: 'y', offset: 0, dur: 1 }]);
  near(M.resolveMove([m], [o], 4.4, 0, ORDER), 4); // would overlap, pushed to touch o.start
  near(M.resolveMove([m], [o], 6.2, 0, ORDER), 7); // closer to o's end
  near(M.resolveMove([m], [o], 5, 1, ORDER), 5); // the next channel: free
  assert.equal(M.resolveMove([m], [o], 0, 3, ORDER), null, 'past the last channel');
  assert.equal(M.resolveMove([m], [o], 0, -1, ORDER), null, 'above the first channel');
  assert.equal(M.resolveMove([clip('z', 'gone', 0, [{ file: 'y', offset: 0, dur: 1 }])], [o], 0, 0, ORDER), null, 'a channel that is not in the list');
  // Lane order, not array position of ids, decides which channel is below.
  const onC = clip('p', 'c', 0, [{ file: 'x', offset: 0, dur: 2 }]);
  near(M.resolveMove([m], [onC], 0.5, 1, ['a', 'c', 'b']), 2);
  assert.equal(M.shiftTrack('a', 2, ['a', 'c', 'b']), 'b');
});

test('carve punches a hole on one channel only', () => {
  const c = clip('a', 'a', 0, [{ file: 'x', offset: 0, dur: 10 }]);
  const other = clip('b', 'b', 0, [{ file: 'x', offset: 0, dur: 10 }]);
  const out = M.carve([c, other], 'a', 3, 5);
  assert.equal(out.length, 3);
  const onA = out.filter((x) => x.trackId === 'a');
  near(M.clipEnd(onA[0]), 3); near(onA[1].start, 5); near(onA[1].segs[0].offset, 5);
  assert.strictEqual(out.find((x) => x.trackId === 'b'), other);
});

test('neighbourBounds looks only at the same channel', () => {
  const c = clip('c', 'a', 4, [{ file: 'x', offset: 0, dur: 1 }]);
  const left = clip('l', 'a', 0, [{ file: 'x', offset: 0, dur: 2 }]);
  const right = clip('r', 'a', 8, [{ file: 'x', offset: 0, dur: 2 }]);
  const elsewhere = clip('e', 'b', 3, [{ file: 'x', offset: 0, dur: 3 }]);
  assert.deepEqual(M.neighbourBounds(c, [c, left, right, elsewhere]), { lo: 2, hi: 8 });
});

test('removeTrack drops the clips of one channel and keeps the rest as they are', () => {
  const clips = [clip('a', 'a', 0, [{ file: 'x', offset: 0, dur: 1 }]), clip('b', 'b', 0, [{ file: 'x', offset: 0, dur: 1 }])];
  const out = M.removeTrack(clips, 'a');
  assert.deepEqual(out.map((c) => c.id), ['b']);
  assert.strictEqual(out[0], clips[1]);
  assert.strictEqual(M.removeTrack(clips, 'none'), clips, 'nothing on that channel: the same list');
});

test('renameRefs follows a renamed file and a moved folder', () => {
  const clips = [
    clip('a', 'a', 0, [{ file: 'take.wav', offset: 0, dur: 1 }]),
    clip('b', 'a', 2, [{ file: 'sfx/hit.wav', offset: 0, dur: 1 }, { file: 'take.wav', offset: 1, dur: 1 }]),
    clip('c', 'b', 0, [{ file: 'sfxbig/boom.wav', offset: 0, dur: 1 }]),
    clip('d', 'b', 3, [{ file: 'sfx/deep/low.wav', offset: 0, dur: 1 }]),
  ];
  const f = M.renameRefs(clips, 'take.wav', 'voice/take.wav', 'file');
  assert.equal(f[0].segs[0].file, 'voice/take.wav');
  assert.deepEqual(f[1].segs.map((g) => g.file), ['sfx/hit.wav', 'voice/take.wav']);
  assert.strictEqual(f[2], clips[2], 'clips without the file keep their identity');
  assert.equal(clips[0].segs[0].file, 'take.wav', 'the input is not changed');

  const d = M.renameRefs(clips, 'sfx', 'fx/sfx', 'dir');
  assert.deepEqual(d[1].segs.map((g) => g.file), ['fx/sfx/hit.wav', 'take.wav']);
  assert.equal(d[3].segs[0].file, 'fx/sfx/deep/low.wav');
  assert.strictEqual(d[2], clips[2], '"sfx/" is not a prefix of "sfxbig/"');
  assert.strictEqual(d[0], clips[0]);

  assert.strictEqual(M.renameRefs(clips, 'nope.wav', 'x.wav', 'file'), clips, 'no hit: the same list');
  assert.strictEqual(M.renameRefs(clips, 'take.wav', 'x.wav', 'dir'), clips, 'a file path is not a folder prefix');
});

test('removeFile drops whole clips and keeps the rest of spliced clips in place', () => {
  const clips = [
    clip('a', 'a', 0, [{ file: 'x', offset: 0, dur: 2 }]),
    clip('b', 'b', 1, [{ file: 'y', offset: 0, dur: 1 }, { file: 'x', offset: 2, dur: 1 }, { file: 'z', offset: 0, dur: 2 }, { file: 'y', offset: 1, dur: 1 }]),
    clip('c', 'c', 5, [{ file: 'z', offset: 0, dur: 1 }]),
  ];
  const out = M.removeFile(clips, 'x');
  assert.equal(out.length, 3);
  assert.equal(out.find((c) => c.id === 'a'), undefined);
  const b = out.filter((c) => c.trackId === 'b').sort((p, q) => p.start - q.start);
  assert.equal(b.length, 2);
  assert.equal(b[0].id, 'b');
  near(b[0].start, 1); assert.deepEqual(b[0].segs, [{ file: 'y', offset: 0, dur: 1 }]);
  near(b[1].start, 3); assert.notEqual(b[1].id, 'b');
  assert.deepEqual(b[1].segs, [{ file: 'z', offset: 0, dur: 2 }, { file: 'y', offset: 1, dur: 1 }]);
  assert.strictEqual(out.find((c) => c.id === 'c'), clips[2]);
  assert.strictEqual(M.removeFile(clips, 'nope'), clips);
  // The general form gives the same result as the single-file one.
  assert.deepEqual(M.removeFiles(clips, (f) => f === 'x').map((c) => c.segs), out.map((c) => c.segs));
});

test('removeFiles takes a whole folder away and clipsUsing counts what it hits', () => {
  const clips = [
    clip('a', 'a', 0, [{ file: 'sfx/a.wav', offset: 0, dur: 1 }]),
    clip('b', 'a', 2, [{ file: 'take.wav', offset: 0, dur: 1 }, { file: 'sfx/b.wav', offset: 0, dur: 1 }]),
    clip('c', 'b', 0, [{ file: 'take.wav', offset: 0, dur: 1 }]),
  ];
  const inSfx = (f) => f.startsWith('sfx/');
  assert.equal(M.clipsUsing(clips, inSfx), 2);
  const out = M.removeFiles(clips, inSfx);
  assert.deepEqual(out.map((c) => c.id), ['b', 'c']);
  assert.deepEqual(out[0].segs, [{ file: 'take.wav', offset: 0, dur: 1 }]);
  assert.deepEqual([...M.filesOf(clips)].sort(), ['sfx/a.wav', 'sfx/b.wav', 'take.wav']);
});
