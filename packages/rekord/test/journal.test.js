import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { append, reusableToken, tokensIn, readJournal, writeJournal, replay, revert, unsavedSamples, validOp } from '../server/journal.js';
import { trashPath, restoreToken, TRASH_DIR } from '../server/trash.js';

const T1 = 'm3k2a0-1a2b3c4d';
const T2 = 'm3k2a1-5e6f7a8b';

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rekord-journal-'));
  const p = { name: 'P', dir, samples: path.join(dir, 'samples'), working: path.join(dir, 'working.json'), unsaved: path.join(dir, '.unsaved.json') };
  fs.mkdirSync(p.samples);
  return p;
}
const put = (p, rel, text = 'RIFF') => {
  const f = path.join(p.samples, ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};
const tree = (p) => {
  const out = [];
  const walk = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        out.push(`${r}/`);
        walk(path.join(abs, e.name), r);
      } else out.push(r);
    }
  };
  walk(p.samples, '');
  return out;
};

test('append cancels an op by its inverse and pushes everything else', () => {
  const add = { op: 'add', path: 'a.wav' };
  const mkdir = { op: 'mkdir', path: 'sfx' };
  const mv = { op: 'move', from: 'a.wav', to: 'sfx/a.wav', kind: 'file' };
  const back = { op: 'move', from: 'sfx/a.wav', to: 'a.wav', kind: 'file' };
  const trash = { op: 'trash', path: 'old.wav', token: T1, kind: 'file' };
  const restore = { op: 'restore', path: 'old.wav', token: T1, kind: 'file' };

  assert.deepEqual(append([mv], back), [], 'move a→b then b→a');
  assert.deepEqual(append([mv], { ...back, kind: 'dir' }), [mv, { ...back, kind: 'dir' }], 'another kind is another thing');
  assert.deepEqual(append([trash], restore), [], 'restore of what was just deleted');
  assert.deepEqual(append([trash], { ...restore, token: T2 }).length, 2, 'another token is another delete');
  assert.deepEqual(append([trash, restore], { ...trash }), [trash], 'deleted again: back to the first delete');
  assert.throws(() => append([trash, restore], { ...trash, token: T2 }), /reuse its trash token/);
  assert.equal(reusableToken([trash, restore], 'old.wav'), T1);
  assert.equal(reusableToken([trash, restore], 'other.wav'), null);
  assert.equal(reusableToken([trash], 'old.wav'), null);
  assert.deepEqual(append([add], { op: 'trash', path: 'a.wav', token: T2, kind: 'file' }), [], 'a new file deleted');
  assert.deepEqual(append([mkdir], { op: 'trash', path: 'sfx', token: T2, kind: 'dir' }), [], 'a new folder deleted');
  assert.deepEqual(append([mkdir], { op: 'trash', path: 'sfx/a.wav', token: T2, kind: 'file' }).length, 2, 'a file in the new folder');
  assert.deepEqual(append([add], mkdir), [add, mkdir]);
  assert.deepEqual(append([], add), [add]);
  assert.throws(() => append([], { op: 'add', path: '../x.wav' }), /not a journal op/);
  assert.deepEqual([...tokensIn([trash, mv, { ...trash, token: T2, path: 'b.wav' }, restore])], [T1, T2]);
  assert.equal(validOp({ op: 'trash', path: 'x.wav', token: 'bad', kind: 'file' }), false);
});

test('the journal file: written, read back, removed when empty, moved aside when unreadable', () => {
  const p = project();
  assert.deepEqual(readJournal(p.unsaved), []);
  const ops = [{ op: 'add', path: 'a.wav' }, { op: 'mkdir', path: 'sfx' }];
  writeJournal(p.unsaved, ops);
  assert.deepEqual(JSON.parse(fs.readFileSync(p.unsaved, 'utf8')), { version: 2, ops });
  assert.deepEqual(readJournal(p.unsaved), ops);
  writeJournal(p.unsaved, []);
  assert.ok(!fs.existsSync(p.unsaved));
  for (const bad of ['{nope', JSON.stringify({ version: 1, ops: [] }), JSON.stringify({ version: 2, ops: [{ op: 'rm', path: 'x' }] })]) {
    fs.writeFileSync(p.unsaved, bad);
    assert.deepEqual(readJournal(p.unsaved), []);
    assert.ok(!fs.existsSync(p.unsaved));
  }
  assert.equal(fs.readdirSync(p.dir).filter((f) => f.startsWith('.unsaved.json.corrupt-')).length, 3);
});

test('revert puts the saved layout back: adds go, moves return, deletes come back, new folders go', () => {
  const p = project();
  put(p, 'saved.wav', 'S');
  put(p, 'keep/inner.wav', 'K');
  put(p, 'gone.wav', 'G');
  put(p, 'olddir/x.wav', 'X');
  let ops = [];
  const log = (x) => (ops = append(ops, x));
  // A take recorded, a folder made, a saved file moved into it, a saved folder renamed,
  // a saved file and a saved folder deleted, a deleted-before-save file restored.
  put(p, 'take.wav');
  log({ op: 'add', path: 'take.wav' });
  fs.mkdirSync(path.join(p.samples, 'sfx'));
  log({ op: 'mkdir', path: 'sfx' });
  fs.renameSync(path.join(p.samples, 'saved.wav'), path.join(p.samples, 'sfx', 'saved.wav'));
  log({ op: 'move', from: 'saved.wav', to: 'sfx/saved.wav', kind: 'file' });
  fs.renameSync(path.join(p.samples, 'keep'), path.join(p.samples, 'kept'));
  log({ op: 'move', from: 'keep', to: 'kept', kind: 'dir' });
  const g = trashPath(p.dir, p.samples, 'gone.wav');
  log({ op: 'trash', path: 'gone.wav', token: g.token, kind: 'file' });
  const d = trashPath(p.dir, p.samples, 'olddir');
  log({ op: 'trash', path: 'olddir', token: d.token, kind: 'dir' });
  put(p, 'restored.wav', 'R'); // brought back from a delete made before the save
  log({ op: 'restore', path: 'restored.wav', token: T2, kind: 'file' });
  writeJournal(p.unsaved, ops);
  fs.writeFileSync(p.working, '{}');
  fs.writeFileSync(path.join(p.samples, '.import-0123456789abcdef.part'), 'half');

  assert.equal(unsavedSamples(p, ops), 2, 'the take and the restored file');
  const r = revert(p);
  assert.deepEqual(r, { undone: 7, failed: 0 });
  assert.deepEqual(tree(p), ['gone.wav', 'keep/', 'keep/inner.wav', 'olddir/', 'olddir/x.wav', 'saved.wav']);
  assert.equal(fs.readFileSync(path.join(p.samples, 'gone.wav'), 'utf8'), 'G');
  assert.ok(!fs.existsSync(p.working));
  assert.ok(!fs.existsSync(p.unsaved));
  assert.ok(!fs.existsSync(path.join(p.dir, TRASH_DIR)));
});

test('the replay goes on after an inverse that fails', () => {
  const p = project();
  put(p, 'a.wav');
  put(p, 'sfx/new.wav'); // a folder the journal made, now holding a file nobody journaled
  const ops = [
    { op: 'mkdir', path: 'sfx' },
    { op: 'move', from: 'b.wav', to: 'a.wav', kind: 'file' },
    { op: 'trash', path: 'c.wav', token: T1, kind: 'file' }, // its payload is gone
    { op: 'add', path: 'x.wav' },
  ];
  put(p, 'b.wav'); // the old place of the move is taken
  const r = replay(ops, p);
  assert.deepEqual(r, { undone: 1, failed: 3 });
  assert.deepEqual(tree(p), ['a.wav', 'b.wav', 'sfx/', 'sfx/new.wav']);
});

test('unsavedSamples follows moves and deletes, and counts the files of a restored folder', () => {
  const p = project();
  put(p, 'saved.wav');
  let ops = [];
  const log = (x) => (ops = append(ops, x));
  put(p, 'take1.wav');
  log({ op: 'add', path: 'take1.wav' });
  put(p, 'take2.wav');
  log({ op: 'add', path: 'take2.wav' });
  fs.mkdirSync(path.join(p.samples, 'sfx'));
  log({ op: 'mkdir', path: 'sfx' });
  fs.renameSync(path.join(p.samples, 'take1.wav'), path.join(p.samples, 'sfx', 'take1.wav'));
  log({ op: 'move', from: 'take1.wav', to: 'sfx/take1.wav', kind: 'file' });
  fs.renameSync(path.join(p.samples, 'saved.wav'), path.join(p.samples, 'sfx', 'saved.wav'));
  log({ op: 'move', from: 'saved.wav', to: 'sfx/saved.wav', kind: 'file' });
  fs.renameSync(path.join(p.samples, 'sfx'), path.join(p.samples, 'fx'));
  log({ op: 'move', from: 'sfx', to: 'fx', kind: 'dir' });
  assert.equal(unsavedSamples(p, ops), 2, 'a saved file moved into a new folder is not unsaved');
  const t = trashPath(p.dir, p.samples, 'take2.wav');
  log({ op: 'trash', path: 'take2.wav', token: t.token, kind: 'file' });
  assert.equal(ops.length, 7, 'the delete is not next to the add, so both stay');
  assert.equal(unsavedSamples(p, ops), 1);
  put(p, 'back/a.wav');
  put(p, 'back/b/c.wav');
  log({ op: 'restore', path: 'back', token: T2, kind: 'dir' });
  assert.equal(unsavedSamples(p, ops), 3);
  restoreToken(p.dir, p.samples, t.token);
  log({ op: 'restore', path: 'take2.wav', token: t.token, kind: 'file' });
  assert.equal(unsavedSamples(p, ops), 4);
});
