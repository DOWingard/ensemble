import { test } from 'node:test';
import assert from 'node:assert/strict';
import { History, snapDocument, restoreDocument, COALESCE_MS } from '../public/js/history.js';

/** A page: its state, a clock and a history over clips, channels and the master chain. */
function page({ limit } = {}) {
  const S = { clips: [], tracks: [{ id: 't1', name: 'Channel 1', muted: false, gain: 1, fx: { devices: [] } }], master: [] };
  let t = 1000;
  const applied = [];
  const h = new History({
    snap: () => snapDocument(S),
    apply: (doc, info) => {
      Object.assign(S, restoreDocument(doc));
      applied.push(info);
    },
    now: () => t,
    limit,
  });
  return { S, h, applied, tick: (ms) => (t += ms) };
}

test('commit, undo and redo walk the document back and forth in order', async () => {
  const { S, h, applied } = page();
  S.clips = [{ id: 'a' }];
  h.commit('add');
  S.tracks = [...S.tracks, { id: 't2', name: 'Channel 2', muted: false, gain: 1, fx: { devices: [] } }];
  h.commit('add channel');
  S.master = [{ uid: 'm1', type: 'gate', params: {} }];
  h.commit('effect');
  assert.equal(h.rev, 3);
  assert.deepEqual([h.canUndo, h.canRedo, h.undoLabel], [true, false, 'effect']);

  assert.equal((await h.undo()).label, 'effect');
  assert.deepEqual(S.master, []);
  await h.undo();
  assert.equal(S.tracks.length, 1);
  await h.undo();
  assert.deepEqual(S.clips, []);
  assert.equal(await h.undo(), null, 'nothing left');
  assert.deepEqual(applied.map((a) => a.dir + ' ' + a.label), ['undo effect', 'undo add channel', 'undo add']);

  await h.redo();
  await h.redo();
  assert.deepEqual([S.clips.length, S.tracks.length, S.master.length], [1, 2, 0]);
  assert.equal(h.redoLabel, 'effect');
  S.clips = [];
  h.commit('delete');
  assert.equal(h.canRedo, false, 'a new edit clears redo');
  assert.equal(h.rev, 9);
});

test('a fader drag coalesces into one step until sealed or a second passes', async () => {
  const { S, h, tick } = page();
  for (const g of [0.9, 0.8, 0.7]) {
    S.tracks[0].gain = g;
    h.commit('volume', { coalesce: 'gain:t1' });
    tick(100);
  }
  assert.equal(h.undoStack.length, 1);
  h.seal();
  S.tracks[0].gain = 0.5;
  h.commit('volume', { coalesce: 'gain:t1' });
  assert.equal(h.undoStack.length, 2, 'sealed: a new gesture is a new step');
  tick(COALESCE_MS);
  S.tracks[0].gain = 0.4;
  h.commit('volume', { coalesce: 'gain:t1' });
  assert.equal(h.undoStack.length, 3, 'too old to coalesce');
  tick(10);
  S.tracks[0].gain = 0.3;
  h.commit('volume', { coalesce: 'gain:t2' });
  assert.equal(h.undoStack.length, 4, 'another key');
  await h.undo();
  await h.undo();
  await h.undo();
  assert.equal(S.tracks[0].gain, 0.7);
  await h.undo();
  assert.equal(S.tracks[0].gain, 1);
  // After an undo nothing coalesces into the step that can be redone.
  await h.redo();
  S.tracks[0].gain = 0.2;
  h.commit('volume', { coalesce: 'gain:t1' });
  assert.equal(h.undoStack.length, 2);
});

test('an op runs before the document is applied, and a failing op keeps the step', async () => {
  const { S, h } = page();
  const calls = [];
  let fail = true;
  S.clips = [{ id: 'gone' }];
  h.commit('seed');
  S.clips = [];
  h.commit('delete sample', {
    op: {
      undo: async () => {
        calls.push(['undo', S.clips.length]);
        if (fail) throw new Error('restore refused');
      },
      redo: async () => calls.push(['redo', S.clips.length]),
    },
  });
  await assert.rejects(() => h.undo(), (err) => err.message === 'restore refused' && err.label === 'delete sample' && err.dir === 'undo');
  assert.deepEqual(S.clips, [], 'nothing applied');
  assert.equal(h.undoLabel, 'delete sample', 'the step is still there');
  assert.equal(h.busy, false);
  fail = false;
  await h.undo();
  assert.deepEqual(S.clips, [{ id: 'gone' }]);
  await h.redo();
  assert.deepEqual(calls, [['undo', 0], ['undo', 0], ['redo', 1]], 'each op saw the document before it was applied');
});

test('while an op runs the history is busy and refuses another step', async () => {
  const { S, h } = page();
  let release;
  S.clips = [{ id: 'x' }];
  h.commit('new folder', { op: { undo: () => new Promise((r) => (release = r)) } });
  const pending = h.undo();
  assert.equal(h.busy, true);
  assert.equal(h.canUndo, false);
  assert.equal(await h.undo(), null);
  assert.equal(await h.redo(), null);
  release();
  await pending;
  assert.equal(h.busy, false);
  assert.equal(h.canRedo, true);
});

test('the oldest step falls off at the limit and its op is told to discard', () => {
  const { S, h } = page({ limit: 3 });
  const discarded = [];
  for (let i = 0; i < 5; i++) {
    S.clips = [{ id: `c${i}` }];
    h.commit(`edit ${i}`, { op: { discard: () => discarded.push(i) } });
  }
  assert.equal(h.undoStack.length, 3);
  assert.deepEqual(discarded, [0, 1]);
  assert.equal(h.undoStack[0].label, 'edit 2');
});

test('documents are not aliased: editing the live chain after a commit leaves the history as it was', async () => {
  const { S, h } = page();
  S.master = [{ uid: 'm1', type: 'eq8', params: { gain: 0 } }];
  S.tracks[0].fx.devices.push({ uid: 'd1', type: 'gate', params: { threshold: -40 } });
  h.commit('effects');
  S.master[0].params.gain = 6; // the rack edits device objects in place
  S.tracks[0].fx.devices[0].params.threshold = -10;
  h.commit('params', { coalesce: 'params:m1:1' });
  await h.undo();
  assert.equal(S.master[0].params.gain, 0);
  assert.equal(S.tracks[0].fx.devices[0].params.threshold, -40);
  S.master[0].params.gain = 99; // editing what undo handed back must not reach the history either
  await h.redo();
  await h.undo();
  assert.equal(S.master[0].params.gain, 0);
});

test('reset forgets every step and starts from the document now', async () => {
  const { S, h } = page();
  S.clips = [{ id: 'a' }];
  h.commit('add');
  S.clips = [{ id: 'loaded' }];
  h.reset();
  assert.deepEqual([h.canUndo, h.canRedo], [false, false]);
  S.clips = [];
  h.commit('delete');
  await h.undo();
  assert.deepEqual(S.clips, [{ id: 'loaded' }]);
});
