// The project undo history: plain files under .studio/history, no external program.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {HISTORY_DIR, MAX_FILE_BYTES, changedSince, ensureHistory, hasUnrecorded, lastEntry, record, revertTo, undoLast, type HistoryEntry, type PendingUndo} from '../server/history';

const project = (files: Record<string, string> = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-test-'));
  for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
  return dir;
};
const write = (dir: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), {recursive: true});
  fs.writeFileSync(path.join(dir, rel), text);
};
const read = (dir: string, rel: string) => (fs.existsSync(path.join(dir, rel)) ? fs.readFileSync(path.join(dir, rel), 'utf8') : null);
const entries = (dir: string): HistoryEntry[] =>
  fs
    .readFileSync(path.join(dir, HISTORY_DIR, 'log.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
const done = (dir: string) => fs.rmSync(dir, {recursive: true, force: true});

test('a new project starts at a root; recording without changes is a no-op', async () => {
  const dir = project({'brief.md': 'hello\n'});
  try {
    await ensureHistory(dir);
    assert.deepEqual(entries(dir).map((e) => e.kind), ['root']);
    assert.equal(await record(dir, 'nothing'), null);
    assert.equal(await hasUnrecorded(dir), false);
    assert.equal(entries(dir).length, 1);
    await ensureHistory(dir);
    assert.equal(entries(dir).length, 1, 'opening an existing history adds nothing');
  } finally {
    done(dir);
  }
});

test('record returns the entry number and stores each content once', async () => {
  const dir = project({'brief.md': 'same\n'});
  try {
    await ensureHistory(dir);
    write(dir, 'scenes/s01.tsx', 'same\n');
    assert.equal(await hasUnrecorded(dir), true);
    assert.equal(await record(dir, 'agent: add s01'), 2);
    assert.equal(await hasUnrecorded(dir), false);
    assert.equal(fs.readdirSync(path.join(dir, HISTORY_DIR, 'objects')).length, 1, 'identical content is one object');
    const last = entries(dir).at(-1)!;
    assert.equal(last.kind, 'change');
    assert.deepEqual(Object.keys(last.files), ['scenes/s01.tsx']);
    assert.equal(last.files['scenes/s01.tsx'][0], null);
  } finally {
    done(dir);
  }
});

test('undo restores an edit, a new file and a deleted file', async () => {
  const dir = project({'scenes/a.tsx': 'a1', 'scenes/b.tsx': 'b1'});
  try {
    await ensureHistory(dir);
    // The first entry of a project that already has scenes is a baseline; make these changes after it.
    write(dir, 'scenes/a.tsx', 'a2');
    write(dir, 'scenes/deep/c.tsx', 'c1');
    fs.rmSync(path.join(dir, 'scenes/b.tsx'));
    await record(dir, 'agent: three kinds');
    assert.equal(await undoLast(dir), 'agent: three kinds');
    assert.equal(read(dir, 'scenes/a.tsx'), 'a1');
    assert.equal(read(dir, 'scenes/b.tsx'), 'b1');
    assert.equal(read(dir, 'scenes/deep/c.tsx'), null);
    assert.equal(fs.existsSync(path.join(dir, 'scenes/deep')), false, 'a folder the undo emptied is removed');
    assert.equal(fs.existsSync(path.join(dir, 'scenes')), true, 'top-level folders stay');
    assert.equal(await hasUnrecorded(dir), false);
    const last = entries(dir).at(-1)!;
    assert.equal(last.kind, 'revert');
    assert.equal(last.reverts, 2);
  } finally {
    done(dir);
  }
});

test('three changes are undone in order, then undo stops at the root', async () => {
  const dir = project({'brief.md': 'v0'});
  try {
    await ensureHistory(dir);
    for (const v of ['v1', 'v2', 'v3']) {
      write(dir, 'brief.md', v);
      await record(dir, `agent: ${v}`);
    }
    assert.equal(await undoLast(dir), 'agent: v3');
    assert.equal(read(dir, 'brief.md'), 'v2');
    assert.equal(await undoLast(dir), 'agent: v2');
    assert.equal(read(dir, 'brief.md'), 'v1');
    assert.equal(await undoLast(dir), 'agent: v1');
    assert.equal(read(dir, 'brief.md'), 'v0');
    assert.equal(await undoLast(dir), null);
    assert.equal(read(dir, 'brief.md'), 'v0');
  } finally {
    done(dir);
  }
});

test('a change made after an undo is undone before the walk continues', async () => {
  const dir = project({'brief.md': 'v0'});
  try {
    await ensureHistory(dir);
    write(dir, 'brief.md', 'v1');
    await record(dir, 'agent: v1');
    write(dir, 'brief.md', 'v2');
    await record(dir, 'agent: v2');
    assert.equal(await undoLast(dir), 'agent: v2');
    write(dir, 'brief.md', 'v3');
    await record(dir, 'agent: v3');
    assert.equal(await undoLast(dir), 'agent: v3');
    assert.equal(read(dir, 'brief.md'), 'v1');
    assert.equal(await undoLast(dir), 'agent: v1');
    assert.equal(read(dir, 'brief.md'), 'v0');
  } finally {
    done(dir);
  }
});

test('undo stops at the baseline', async () => {
  const dir = project({'brief.md': 'v0'});
  try {
    await ensureHistory(dir);
    write(dir, 'brief.md', 'v1');
    await record(dir, 'agent: before the build finished');
    write(dir, 'scenes/s01.tsx', 'scene');
    await record(dir, 'build: initial scenes', {baseline: true});
    assert.equal(await undoLast(dir), null);
    write(dir, 'scenes/s01.tsx', 'scene edited');
    await record(dir, 'agent: edit');
    assert.equal(await undoLast(dir), 'agent: edit');
    assert.equal(await undoLast(dir), null, 'nothing below the baseline is undone');
    assert.equal(read(dir, 'scenes/s01.tsx'), 'scene');
    assert.equal(read(dir, 'brief.md'), 'v1');
  } finally {
    done(dir);
  }
});

test('a project that already has scenes starts at a baseline', async () => {
  const dir = project({'scenes/s01.tsx': 'written before the history was opened'});
  try {
    await ensureHistory(dir);
    assert.deepEqual(entries(dir).map((e) => e.kind), ['baseline']);
    assert.equal(await undoLast(dir), null);
    assert.equal(read(dir, 'scenes/s01.tsx'), 'written before the history was opened');
  } finally {
    done(dir);
  }
});

test('unrecorded edits are recorded and then undone', async () => {
  const dir = project({'brief.md': 'v0'});
  try {
    await ensureHistory(dir);
    write(dir, 'brief.md', 'typed by hand');
    assert.equal(await undoLast(dir), 'chore: snapshot unsaved changes');
    assert.equal(read(dir, 'brief.md'), 'v0');
    assert.deepEqual(entries(dir).map((e) => e.kind), ['root', 'change', 'revert']);
  } finally {
    done(dir);
  }
});

test('a file that no longer holds what the change left aborts the undo with nothing changed', async () => {
  const dir = project({'brief.md': 'v0', 'SCRIPT.md': 's0'});
  try {
    await ensureHistory(dir);
    write(dir, 'brief.md', 'v1');
    write(dir, 'SCRIPT.md', 's1');
    await record(dir, 'agent: two files');
    // Simulate a change the store has not seen by rewriting the log's view: record an edit of one
    // file, then drop that entry, so the tree is ahead of the newest change.
    write(dir, 'SCRIPT.md', 's2');
    await record(dir, 'agent: later');
    const log = path.join(dir, HISTORY_DIR, 'log.jsonl');
    fs.writeFileSync(log, fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).slice(0, 2).join('\n') + '\n');
    await assert.rejects(undoLast(dir), (e: Error & {status?: number}) => e.status === 409 && /conflicts with later changes/.test(e.message));
    assert.equal(read(dir, 'brief.md'), 'v1');
    assert.equal(read(dir, 'SCRIPT.md'), 's2');
    assert.equal(fs.existsSync(path.join(dir, HISTORY_DIR, 'pending.json')), false);
  } finally {
    done(dir);
  }
});

test('regenerated and Studio-owned files are outside the history', async () => {
  const dir = project({'brief.md': 'v0', 'CLAUDE.md': 'doc 1', 'tsconfig.json': '{}', 'project.json': '{"a":1}', 'assets/voice.wav': 'RIFF', '.studio/chat/x.json': '[]', '.env': 'KEY=1'});
  try {
    await ensureHistory(dir);
    assert.deepEqual(Object.keys(entries(dir)[0].files), ['brief.md']);
    write(dir, 'brief.md', 'v1');
    await record(dir, 'agent: v1');
    // A docs refresh and live state changing between a change and its undo must not get in the way.
    write(dir, 'CLAUDE.md', 'doc 2');
    write(dir, 'STACK.md', 'new doc');
    write(dir, 'STORY.md', 'story doc');
    write(dir, 'STORY-ART.md', 'story art guide');
    write(dir, 'project.json', '{"a":2}');
    assert.equal(await hasUnrecorded(dir), false);
    assert.equal(await undoLast(dir), 'agent: v1');
    assert.equal(read(dir, 'brief.md'), 'v0');
    assert.equal(read(dir, 'CLAUDE.md'), 'doc 2');
    assert.equal(read(dir, 'project.json'), '{"a":2}');
  } finally {
    done(dir);
  }
});

test('the stored audio of a project is outside the history: an undo or a return to an entry leaves it alone', async () => {
  const dir = project({'brief.md': 'v0', 'scenes/s01.tsx': 'one', 'audio/sfx/whoosh.wav': 'RIFF one'});
  try {
    await ensureHistory(dir);
    assert.deepEqual(Object.keys(entries(dir)[0].files).sort(), ['brief.md', 'scenes/s01.tsx']);
    const start = await lastEntry(dir);
    // Samples come and go without the history noticing.
    write(dir, 'audio/sfx/whoosh.wav', 'RIFF two');
    write(dir, 'audio/music/bed.wav', 'RIFF bed');
    assert.equal(await hasUnrecorded(dir), false);
    assert.equal(await record(dir, 'nothing to record'), null);
    assert.equal(await changedSince(dir, start), false);

    write(dir, 'brief.md', 'v1');
    await record(dir, 'agent: v1');
    fs.rmSync(path.join(dir, 'audio', 'sfx', 'whoosh.wav'));
    assert.equal(await undoLast(dir), 'agent: v1');
    assert.equal(read(dir, 'brief.md'), 'v0');
    assert.equal(read(dir, 'audio/sfx/whoosh.wav'), null);
    assert.equal(read(dir, 'audio/music/bed.wav'), 'RIFF bed');

    write(dir, 'brief.md', 'v2');
    await record(dir, 'agent: v2');
    await revertTo(dir, start, 'back to the start');
    assert.equal(read(dir, 'brief.md'), 'v0');
    assert.equal(read(dir, 'audio/music/bed.wav'), 'RIFF bed');
    // A folder of that name deeper in the project is an ordinary folder.
    write(dir, 'scenes/audio/notes.md', 'kept');
    assert.equal(await hasUnrecorded(dir), true);
    await record(dir, 'agent: notes');
    assert.ok(Object.keys(entries(dir).at(-1)!.files).includes('scenes/audio/notes.md'));
  } finally {
    done(dir);
  }
});

test('with head.json deleted or damaged the answers are the same', async () => {
  const dir = project({'brief.md': 'v0'});
  try {
    await ensureHistory(dir);
    write(dir, 'brief.md', 'v1');
    await record(dir, 'agent: v1');
    const head = path.join(dir, HISTORY_DIR, 'head.json');
    fs.rmSync(head);
    assert.equal(await hasUnrecorded(dir), false);
    assert.equal(fs.existsSync(head), true, 'the cache is rebuilt');
    fs.writeFileSync(head, '{not json');
    write(dir, 'brief.md', 'v2');
    assert.equal(await hasUnrecorded(dir), true);
    assert.equal(await record(dir, 'agent: v2'), 3);
    fs.rmSync(head);
    assert.equal(await undoLast(dir), 'agent: v2');
    assert.equal(read(dir, 'brief.md'), 'v1');
  } finally {
    done(dir);
  }
});

test('an edit that keeps size and time within the same instant is still seen', async () => {
  const dir = project({'brief.md': 'aaaa'});
  try {
    await ensureHistory(dir);
    const file = path.join(dir, 'brief.md');
    const st = fs.statSync(file);
    fs.writeFileSync(file, 'bbbb');
    fs.utimesSync(file, st.atime, st.mtime);
    assert.equal(await hasUnrecorded(dir), true);
  } finally {
    done(dir);
  }
});

test('an undo interrupted after pending.json is finished by the next operation', async () => {
  const dir = project({'brief.md': 'v0', 'SCRIPT.md': 's0'});
  try {
    await ensureHistory(dir);
    write(dir, 'brief.md', 'v1');
    write(dir, 'SCRIPT.md', 's1');
    write(dir, 'plan.json', 'new');
    await record(dir, 'agent: three files');
    const target = entries(dir).at(-1)!;
    // The state a kill leaves: the decision written, one of three files restored, no log entry.
    const pending: PendingUndo = {
      target: target.n,
      subject: target.subject,
      at: new Date().toISOString(),
      ops: Object.entries(target.files).map(([p, [before, after]]) => ({path: p, from: after, to: before})),
    };
    fs.writeFileSync(path.join(dir, HISTORY_DIR, 'pending.json'), JSON.stringify(pending));
    write(dir, 'brief.md', 'v0');
    assert.equal(await hasUnrecorded(dir), false, 'the undo is finished first, so nothing is unrecorded');
    assert.equal(read(dir, 'brief.md'), 'v0');
    assert.equal(read(dir, 'SCRIPT.md'), 's0');
    assert.equal(read(dir, 'plan.json'), null);
    assert.equal(fs.existsSync(path.join(dir, HISTORY_DIR, 'pending.json')), false);
    const last = entries(dir).at(-1)!;
    assert.equal(last.kind, 'revert');
    assert.equal(last.reverts, target.n);
    assert.equal(await undoLast(dir), null, 'the finished undo is not undone again');
  } finally {
    done(dir);
  }
});

test('finishing an interrupted undo leaves a file alone when it changed in between', async () => {
  const dir = project({'brief.md': 'v0'});
  try {
    await ensureHistory(dir);
    write(dir, 'brief.md', 'v1');
    await record(dir, 'agent: v1');
    const target = entries(dir).at(-1)!;
    const [before, after] = target.files['brief.md'];
    fs.writeFileSync(path.join(dir, HISTORY_DIR, 'pending.json'), JSON.stringify({target: target.n, subject: target.subject, at: '', ops: [{path: 'brief.md', from: after, to: before}]} satisfies PendingUndo));
    write(dir, 'brief.md', 'written after the crash');
    await ensureHistory(dir);
    assert.equal(read(dir, 'brief.md'), 'written after the crash');
    assert.equal(fs.existsSync(path.join(dir, HISTORY_DIR, 'pending.json')), false);
  } finally {
    done(dir);
  }
});

test('a torn last log line is dropped and the history keeps working', async () => {
  const dir = project({'brief.md': 'v0'});
  try {
    await ensureHistory(dir);
    write(dir, 'brief.md', 'v1');
    await record(dir, 'agent: v1');
    fs.appendFileSync(path.join(dir, HISTORY_DIR, 'log.jsonl'), '{"n":3,"at":"2026-01-01T00:00:00Z","kind":"cha');
    write(dir, 'brief.md', 'v2');
    assert.equal(await record(dir, 'agent: v2'), 3);
    assert.deepEqual(entries(dir).map((e) => e.n), [1, 2, 3]);
    assert.equal(await undoLast(dir), 'agent: v2');
    assert.equal(read(dir, 'brief.md'), 'v1');
  } finally {
    done(dir);
  }
});

test('a file over the size limit is not recorded and is named in the entry', async () => {
  const dir = project({'brief.md': 'v0'});
  try {
    await ensureHistory(dir);
    fs.writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(MAX_FILE_BYTES + 1));
    assert.equal(await hasUnrecorded(dir), false);
    write(dir, 'brief.md', 'v1');
    await record(dir, 'agent: v1');
    const last = entries(dir).at(-1)!;
    assert.deepEqual(Object.keys(last.files), ['brief.md']);
    assert.deepEqual(last.skipped, ['big.bin']);
    assert.equal(await undoLast(dir), 'agent: v1');
    assert.equal(fs.statSync(path.join(dir, 'big.bin')).size, MAX_FILE_BYTES + 1);
  } finally {
    done(dir);
  }
});

test('a copied project folder keeps its undo steps', async () => {
  const dir = project({'brief.md': 'v0'});
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'history-copy-'));
  try {
    await ensureHistory(dir);
    write(dir, 'brief.md', 'v1');
    await record(dir, 'agent: v1');
    fs.cpSync(dir, copy, {recursive: true});
    assert.equal(await record(copy, 'chore: saved as "copy"'), null, 'the copy matches its history');
    assert.equal(await undoLast(copy), 'agent: v1');
    assert.equal(read(copy, 'brief.md'), 'v0');
    assert.equal(read(dir, 'brief.md'), 'v1', 'the original is untouched');
  } finally {
    done(dir);
    done(copy);
  }
});

test('operations started together run one after another', async () => {
  const dir = project({'brief.md': 'v0'});
  try {
    await ensureHistory(dir);
    write(dir, 'brief.md', 'v1');
    const [a, b, dirty] = await Promise.all([record(dir, 'first'), record(dir, 'second'), hasUnrecorded(dir)]);
    assert.equal(a, 2);
    assert.equal(b, null, 'the second finds the first already recorded');
    assert.equal(dirty, false);
    write(dir, 'brief.md', 'v2');
    const [n, undone] = await Promise.all([record(dir, 'third'), undoLast(dir)]);
    assert.equal(n, 3);
    assert.equal(undone, 'third');
    assert.equal(read(dir, 'brief.md'), 'v1');
    assert.deepEqual(entries(dir).map((e) => e.n), [1, 2, 3, 4]);
  } finally {
    done(dir);
  }
});

test('a project with no history reports nothing unrecorded and nothing to undo', async () => {
  const dir = project({'brief.md': 'v0'});
  try {
    assert.equal(await hasUnrecorded(dir), false);
    assert.equal(fs.existsSync(path.join(dir, HISTORY_DIR)), false, 'asking does not create the store');
    assert.equal(await undoLast(dir), null);
    assert.equal(read(dir, 'brief.md'), 'v0');
  } finally {
    done(dir);
  }
});

test('changes since an entry are seen whether recorded or not, and cancel out when undone', async () => {
  const dir = project({'scenes/s01.tsx': 'v0'});
  try {
    await ensureHistory(dir);
    const saved = await lastEntry(dir);
    assert.equal(saved, 1);
    assert.equal(await changedSince(dir, saved), false);
    write(dir, 'scenes/s01.tsx', 'v1');
    assert.equal(await changedSince(dir, saved), true, 'an edit not recorded yet');
    await record(dir, 'agent: edit');
    assert.equal(await changedSince(dir, saved), true, 'the same edit once recorded');
    await undoLast(dir);
    assert.equal(await changedSince(dir, saved), false, 'undone: the files are as they were at the entry');
    // An undo that reaches behind the entry is a change since it.
    write(dir, 'scenes/s01.tsx', 'v2');
    const later = (await record(dir, 'agent: edit again'))!;
    assert.equal(await changedSince(dir, later), false);
    await undoLast(dir);
    assert.equal(await changedSince(dir, later), true);
  } finally {
    done(dir);
  }
});

test('returning to an entry restores edits, new files and deleted files in one undoable entry', async () => {
  const dir = project({'scenes/s01.tsx': 'one v0', 'scenes/s02.tsx': 'two v0'});
  try {
    await ensureHistory(dir);
    const saved = await lastEntry(dir);
    write(dir, 'scenes/s01.tsx', 'one v1');
    await record(dir, 'agent: edit s01');
    fs.rmSync(path.join(dir, 'scenes/s02.tsx'));
    write(dir, 'scenes/s03.tsx', 'three');
    await record(dir, 'agent: swap s02 for s03');
    write(dir, 'scenes/s01.tsx', 'one v2'); // not recorded when the return is asked for
    const out = await revertTo(dir, saved, 'discard unsaved changes');
    assert.equal(out.files, 3);
    assert.equal(out.skipped, 0);
    assert.equal(read(dir, 'scenes/s01.tsx'), 'one v0');
    assert.equal(read(dir, 'scenes/s02.tsx'), 'two v0');
    assert.equal(read(dir, 'scenes/s03.tsx'), null);
    assert.equal(await changedSince(dir, saved), false);
    const last = entries(dir).at(-1)!;
    assert.equal(last.kind, 'change');
    assert.equal(last.subject, 'discard unsaved changes');
    assert.equal(last.n, out.entry);
    assert.deepEqual(await revertTo(dir, saved, 'discard unsaved changes'), {files: 0, skipped: 0, entry: null}, 'a second return has nothing to do');
    // Undo takes the return back: the project is as it was just before it.
    assert.equal(await undoLast(dir), 'discard unsaved changes');
    assert.equal(read(dir, 'scenes/s01.tsx'), 'one v2');
    assert.equal(read(dir, 'scenes/s02.tsx'), null);
    assert.equal(read(dir, 'scenes/s03.tsx'), 'three');
    assert.equal(await changedSince(dir, saved), true);
  } finally {
    done(dir);
  }
});

test('a return to an entry never reaches behind a build that finished since', async () => {
  const dir = project({'brief.md': 'notes'});
  try {
    await ensureHistory(dir);
    const saved = await lastEntry(dir);
    write(dir, 'scenes/s01.tsx', 'built');
    await record(dir, 'build: scenes', {baseline: true});
    assert.equal(await changedSince(dir, saved), false, 'the build is not a change to discard');
    write(dir, 'scenes/s01.tsx', 'edited');
    await record(dir, 'agent: edit');
    assert.equal(await changedSince(dir, saved), true);
    await revertTo(dir, saved, 'discard unsaved changes');
    assert.equal(read(dir, 'scenes/s01.tsx'), 'built');
  } finally {
    done(dir);
  }
});
