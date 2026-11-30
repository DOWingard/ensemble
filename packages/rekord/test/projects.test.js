import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProjectStore, validateName, contentOf, UNTITLED_DIR, UNTITLED_NAME } from '../server/projects.js';
import { listTrash, TRASH_DIR } from '../server/trash.js';
import { readLinks, upsertLink, RK_ID_RE, LINKS_FILE } from '../server/links.js';
import { defaultProject, defaultTracks } from '../public/js/format.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rekord-proj-'));
const write = (f, s = '') => (fs.mkdirSync(path.dirname(f), { recursive: true }), fs.writeFileSync(f, s));
const store = (opts = {}) => new ProjectStore({ projectsDir: path.join(tmp(), 'projects'), ...opts });
const clip = (id, file = 'a.wav', trackId = 't1') => ({ id, trackId, start: 0, segs: [{ file, offset: 0, dur: 1 }] });
const arrangement = (over = {}) => ({ ...defaultProject(), ...over });
const withTrack = (i, over) => defaultTracks().map((t, j) => (j === i ? { ...t, ...over } : t));
/** Every file and folder under the open project's samples, folders with a trailing slash. */
const tree = (s, dir = s.current.samples) => {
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
  walk(dir, '');
  return out;
};
/** Records a take the way the server does: the file appears and the store is told. */
const record = (s, file) => {
  write(path.join(s.current.samples, file), 'RIFF');
  s.sampleAdded(file);
};
/** A saved project called `name` with one clip and the samples given, open in `s`. */
const savedProject = async (s, name, files = ['a.wav']) => {
  for (const f of files) record(s, f);
  s.writeWorking('', arrangement({ clips: [clip('c1')] }));
  await s.saveAs(name);
  return s.current;
};
/** state() with the id checked and taken out. */
const stateOf = (s) => {
  const { id, ...rest } = s.state();
  assert.match(id, RK_ID_RE);
  return rest;
};
const code = (status, c) => (e) => e.status === status && e.detail?.code === c;

test('names are folder-safe', () => {
  assert.equal(validateName('  My Song 2 '), 'My Song 2');
  assert.equal(validateName('take_01.v2-final'), 'take_01.v2-final');
  for (const bad of ['', '.', '..', '.hidden', 'a/b', 'a\\b', 'end.', 'x'.repeat(65), 42, null]) {
    assert.throws(() => validateName(bad), { status: 400 }, String(bad));
  }
});

test('a fresh store opens an empty untitled project with an id, which no list shows', () => {
  const s = store();
  assert.deepEqual(stateOf(s), { name: UNTITLED_NAME, key: '', untitled: true, dirty: false, unsavedSamples: 0, rev: 1 });
  assert.equal(path.basename(s.current.dir), UNTITLED_DIR);
  assert.ok(fs.existsSync(s.current.samples) && fs.existsSync(s.current.exports));
  assert.equal(readLinks(s.current.dir).id, s.state().id);
  assert.deepEqual(s.list(), []);
  assert.equal(s.load(), null);
});

test('an untitled project is unsaved once any content changes, or a sample or folder exists', () => {
  const s = store();
  s.writeWorking('', arrangement({ view: { pps: 200, scrollX: 40, scrollY: 10, openFolders: [] }, playhead: 12, armed: 't2', automix: { mode: 'pre' }, fx: { devices: [], open: false, target: 't1' } }));
  assert.equal(s.state().dirty, false, 'view, playhead, armed channel, Automix mode and the rack shown are nothing to save');
  const changes = {
    'a mute': { tracks: withTrack(0, { muted: true }) },
    'a renamed channel': { tracks: withTrack(1, { name: 'Voice' }) },
    'a fourth channel': { tracks: [...defaultTracks(), { id: 'tx', name: 'Channel 4', muted: false, gain: 1, fx: { devices: [] } }] },
    'a fader': { tracks: withTrack(2, { gain: 0.5 }) },
    'a channel effect': { tracks: withTrack(0, { fx: { devices: [{ type: 'gate' }] } }) },
    'a clip': { clips: [clip('c1')] },
    'a master device': { fx: { devices: [{ type: 'eq8' }], open: true, target: 'master' } },
  };
  for (const [what, over] of Object.entries(changes)) {
    s.writeWorking('', arrangement(over));
    assert.equal(s.state().dirty, true, what);
  }
  s.writeWorking('', arrangement());
  assert.equal(s.state().dirty, false);
  fs.mkdirSync(path.join(s.current.samples, 'sfx'));
  assert.deepEqual([s.state().dirty, s.state().unsavedSamples], [true, 0], 'an empty folder alone');
  fs.rmdirSync(path.join(s.current.samples, 'sfx'));
  record(s, 'a.wav');
  assert.deepEqual([s.state().dirty, s.state().unsavedSamples], [true, 1]);
});

test('the working arrangement is tagged with its project and validated as format 2', () => {
  const s = store();
  assert.throws(() => s.writeWorking('other', arrangement()), code(409, 'stale-project'));
  const bad = [
    { clips: 'no' },
    { version: 1 },
    { clips: [clip('c1', 'a.wav', 'nope')] },
    { tracks: withTrack(0, { gain: 2 }) },
    { clips: [clip('c1', '../a.wav')] },
  ];
  for (const over of bad) assert.throws(() => s.writeWorking('', arrangement(over)), code(400, 'bad-project'), JSON.stringify(over));
  assert.throws(() => s.writeWorking('', arrangement({ tracks: withTrack(0, { gain: 2 }) })), /tracks\[0\]\.gain must be a number from 0 to 1/);
  assert.equal(s.writeWorking('', arrangement({ clips: [clip('c1', 'sfx/hit.wav')] })), true, 'answers whether the project is unsaved');
  assert.equal(s.load().clips[0].segs[0].file, 'sfx/hit.wav');
});

test('an arrangement in another format is not overwritten unless the user agreed', async () => {
  const projectsDir = path.join(tmp(), 'projects');
  const old = { version: 1, clips: [{ id: 'c1', track: 0, start: 0, segs: [{ file: 'a.wav', offset: 0, dur: 1 }] }] };
  write(path.join(projectsDir, 'Old', 'project.json'), JSON.stringify(old));
  write(path.join(projectsDir, '.current'), 'Old');
  const s = new ProjectStore({ projectsDir });
  assert.equal(s.foreignVersion(), 1);
  assert.throws(() => s.writeWorking('Old', arrangement()), code(409, 'foreign-format'));
  assert.ok(!fs.existsSync(s.current.working), 'nothing on disk changed');
  assert.equal(s.writeWorking('Old', arrangement(), { replaceForeign: true }), true, 'replaced: now unlike the saved file');
  assert.equal(s.foreignVersion(), undefined);
  s.writeWorking('Old', arrangement({ playhead: 3 }));
  assert.deepEqual(JSON.parse(fs.readFileSync(s.current.file, 'utf8')), old, 'the saved file waits for Save');
  s.discard();
  assert.equal(s.foreignVersion(), 1, 'discard goes back to the old file');
  s.writeWorking('Old', arrangement(), { replaceForeign: true });
  s.save();
  assert.equal(JSON.parse(fs.readFileSync(s.current.file, 'utf8')).version, 2);
  assert.equal(s.state().dirty, false);
  // A file without any version is another format too.
  write(s.current.working, JSON.stringify({ clips: [] }));
  assert.throws(() => s.writeWorking('Old', arrangement()), code(409, 'foreign-format'));
});

test('saving an untitled project needs a name; save as gives it one in place and keeps its id', async () => {
  const s = store();
  const switched = [];
  s.onSwitch((p) => switched.push(p.name));
  const id = s.state().id;
  record(s, 'a.wav');
  s.writeWorking('', arrangement({ clips: [clip('c1')], exportDir: s.current.exports }));
  upsertLink(s.current.dir, { id: 'video-1', name: 'Video', export: '/x/a.wav', at: '2026-11-22T10:00:00.000Z' });
  assert.throws(() => s.save(), code(409, 'needs-name'));
  assert.throws(() => s.rename('x'), code(409, 'needs-name'));

  await s.saveAs('Song A');
  assert.deepEqual(s.state(), { name: 'Song A', key: 'Song A', id, untitled: false, dirty: false, unsavedSamples: 0, rev: 2 });
  assert.deepEqual(readLinks(s.current.dir).studio.map((l) => l.id), ['video-1'], 'the links came along');
  assert.ok(!fs.existsSync(path.join(s.projectsDir, UNTITLED_DIR)), 'the untitled folder became the project');
  assert.deepEqual(tree(s), ['a.wav']);
  const saved = JSON.parse(fs.readFileSync(s.current.file, 'utf8'));
  assert.equal(saved.clips.length, 1);
  assert.equal(saved.exportDir, null, 'an export folder inside the old folder is not carried along');
  assert.deepEqual(s.list().map((p) => [p.name, p.id, p.samples]), [['Song A', id, 1]]);
  assert.deepEqual(switched, ['Song A']);

  // The open project is remembered across restarts.
  const again = new ProjectStore({ projectsDir: s.projectsDir });
  assert.deepEqual([again.current.name, again.state().dirty, again.state().id], ['Song A', false, id]);
});

test('a saved project is unsaved only when its content differs from the save or its journal is not empty', async () => {
  const s = store();
  await savedProject(s, 'Song', ['a.wav', 'b.wav']);
  const base = arrangement({ clips: [clip('c1')] });

  s.writeWorking('Song', { ...base, view: { pps: 300, scrollX: 9, scrollY: 4, openFolders: ['sfx'] }, playhead: 4, device: 'mic', armed: 't2', playAlong: false, exportDir: '/x' });
  assert.equal(s.state().dirty, false, 'view, playhead, input, armed channel and export folder are not content');
  assert.equal(s.load().playhead, 4, 'but they are kept in the working arrangement');

  // Key order does not matter, only what is there.
  s.writeWorking('Song', { ...base, clips: [{ segs: [{ dur: 1, offset: 0, file: 'a.wav' }], start: 0, trackId: 't1', id: 'c1' }] });
  assert.equal(s.state().dirty, false);

  const content = {
    'a mute': { tracks: withTrack(0, { muted: true }) },
    'a channel name': { tracks: withTrack(0, { name: 'Voice' }) },
    'the channel order': { tracks: [...defaultTracks()].reverse() },
    'a gain': { tracks: withTrack(1, { gain: 0.25 }) },
    'a channel chain': { tracks: withTrack(2, { fx: { devices: [{ type: 'gate' }] } }) },
    'the master chain': { fx: { devices: [{ type: 'gate' }], open: false, target: 'master' } },
    'the clips': { clips: [] },
  };
  for (const [what, over] of Object.entries(content)) {
    s.writeWorking('Song', { ...base, ...over });
    assert.equal(s.state().dirty, true, what);
  }
  s.writeWorking('Song', base);
  assert.equal(s.state().dirty, false);

  record(s, 'c.wav');
  assert.deepEqual([s.state().dirty, s.state().unsavedSamples], [true, 1], 'a take recorded since the save');
  s.save();
  assert.deepEqual([s.state().dirty, s.state().unsavedSamples], [false, 0]);

  const { token } = s.trash('Song', 'a.wav');
  assert.equal(s.state().dirty, true, 'a saved sample was deleted');
  s.restore('Song', token);
  assert.equal(s.state().dirty, false, 'and brought back: the two cancel out');

  // A file copied into the folder from outside belongs to the save.
  write(path.join(s.current.samples, 'copied.wav'), 'RIFF');
  assert.equal(s.state().dirty, false);
});

test('save writes the working arrangement and keeps undo of a delete meaningful', async () => {
  const s = store();
  await savedProject(s, 'Song', ['a.wav', 'b.wav']);
  s.writeWorking('Song', arrangement({ clips: [clip('c1'), clip('c2', 'a.wav', 't2')] }));
  const { token } = s.trash('Song', 'b.wav');
  s.save();
  assert.equal(JSON.parse(fs.readFileSync(s.current.file, 'utf8')).clips.length, 2);
  assert.deepEqual([s.state().dirty, fs.existsSync(s.current.unsaved)], [false, false], 'the journal is emptied');
  assert.deepEqual(listTrash(s.current.dir).map((e) => e.token), [token], 'the trash stays for undo');
  // Undoing the delete after the save brings back a sample the save does not have.
  s.restore('Song', token);
  assert.deepEqual([s.state().dirty, s.state().unsavedSamples], [true, 1]);
  s.discard();
  assert.deepEqual(tree(s), ['a.wav'], 'and a discard removes it again');
});

test('discard returns a saved project to its last save: arrangement, samples and folders; id and links stay', async () => {
  const s = store();
  await savedProject(s, 'Song', ['a.wav', 'b.wav', 'old/x.wav', 'old/y.wav']);
  const id = s.state().id;
  upsertLink(s.current.dir, { id: 'video-1', name: 'Video', export: '/x/a.wav', at: '2026-11-22T10:00:00.000Z' });
  const revBefore = s.rev;
  const switched = [];
  s.onSwitch((p) => switched.push(p.name));

  record(s, 'new1.wav');
  record(s, 'new2.wav');
  s.trash('Song', 'new2.wav'); // recorded, then deleted
  s.trash('Song', 'b.wav'); // a saved sample deleted
  s.mkdir('Song', 'sfx');
  s.move('Song', 'a.wav', 'sfx/a.wav');
  s.trash('Song', 'old'); // a saved folder with its files
  s.writeWorking('Song', arrangement({ clips: [] }));
  assert.equal(s.state().dirty, true);

  s.discard();
  assert.deepEqual(tree(s), ['a.wav', 'b.wav', 'old/', 'old/x.wav', 'old/y.wav'], 'what was added went, what moved or was deleted is back');
  assert.deepEqual(listTrash(s.current.dir), []);
  assert.equal(s.load().clips.length, 1, 'the saved arrangement is what loads');
  assert.deepEqual(s.state(), { name: 'Song', key: 'Song', id, untitled: false, dirty: false, unsavedSamples: 0, rev: revBefore + 1 });
  assert.deepEqual(readLinks(s.current.dir).studio.map((l) => l.id), ['video-1'], 'links are outside the save model');
  assert.deepEqual(switched, ['Song'], 'the page is told to load the project again');
});

test('a project without a journal loses nothing on discard', () => {
  const projectsDir = path.join(tmp(), 'projects');
  const dir = path.join(projectsDir, 'Old');
  write(path.join(dir, 'samples', 'one.wav'), 'RIFF');
  write(path.join(dir, 'samples', 'sfx', 'two.wav'), 'RIFF');
  write(path.join(dir, 'project.json'), JSON.stringify(arrangement({ clips: [clip('c1', 'one.wav')] })));
  write(path.join(projectsDir, '.current'), 'Old');
  const s = new ProjectStore({ projectsDir });
  assert.deepEqual(stateOf(s), { name: 'Old', key: 'Old', untitled: false, dirty: false, unsavedSamples: 0, rev: 1 });
  s.writeWorking('Old', arrangement({ clips: [] }));
  assert.equal(s.state().dirty, true);
  s.discard();
  assert.deepEqual(tree(s), ['one.wav', 'sfx/', 'sfx/two.wav']);
  assert.equal(s.load().clips.length, 1);
});

test('discard deletes an untitled project whole, its id with it, and starts an empty one', () => {
  const s = store();
  const id = s.state().id;
  record(s, 'a.wav');
  write(path.join(s.current.exports, 'mix.wav'), 'RIFF');
  s.writeWorking('', arrangement({ clips: [clip('c1')] }));
  s.trash('', 'a.wav');
  s.discard();
  assert.deepEqual(tree(s), []);
  assert.deepEqual(fs.readdirSync(s.current.exports), []);
  assert.ok(!fs.existsSync(path.join(s.current.dir, TRASH_DIR)));
  assert.equal(s.load(), null);
  assert.deepEqual(stateOf(s), { name: UNTITLED_NAME, key: '', untitled: true, dirty: false, unsavedSamples: 0, rev: 2 });
  assert.notEqual(s.state().id, id, 'the next untitled project is another project');
});

test('save as from a saved project: the copy is a project of its own and the original goes back to its last save', async () => {
  const s = store();
  await savedProject(s, 'Song', ['a.wav', 'b.wav']);
  const originalId = s.state().id;
  upsertLink(s.current.dir, { id: 'video-1', name: 'Video', export: '/x/a.wav', at: '2026-11-22T10:00:00.000Z' });
  write(path.join(s.current.exports, 'e1.wav'), 'RIFF');
  record(s, 'new.wav');
  s.trash('Song', 'b.wav');
  s.mkdir('Song', 'sfx');
  s.move('Song', 'a.wav', 'sfx/a.wav');
  write(path.join(s.current.samples, '.import-0123456789abcdef.part'), 'half');
  s.writeWorking('Song', arrangement({ clips: [clip('c1', 'sfx/a.wav'), clip('c2', 'new.wav')], exportDir: s.current.exports }));

  await s.saveAs('Song 2');
  assert.deepEqual(stateOf(s), { name: 'Song 2', key: 'Song 2', untitled: false, dirty: false, unsavedSamples: 0, rev: 3 });
  const copyLinks = readLinks(s.current.dir);
  assert.notEqual(copyLinks.id, originalId, 'a new id');
  assert.deepEqual(copyLinks.studio, [], 'Studio accepts audio only from the project it was made from');
  assert.deepEqual(tree(s), ['new.wav', 'sfx/', 'sfx/a.wav'], 'the copy has the samples as they are now, without the half upload');
  assert.ok(fs.existsSync(path.join(s.current.exports, 'e1.wav')));
  assert.ok(!fs.existsSync(path.join(s.current.dir, TRASH_DIR)), 'the trash stays with the original');
  assert.ok(!fs.existsSync(s.current.unsaved), 'so does the journal');
  const copy = JSON.parse(fs.readFileSync(s.current.file, 'utf8'));
  assert.deepEqual([copy.clips.length, copy.exportDir], [2, null]);

  const original = path.join(s.projectsDir, 'Song');
  assert.deepEqual(tree(s, path.join(original, 'samples')), ['a.wav', 'b.wav'], 'the original is back at its last save');
  assert.equal(JSON.parse(fs.readFileSync(path.join(original, 'project.json'), 'utf8')).clips.length, 1);
  assert.ok(!fs.existsSync(path.join(original, 'working.json')));
  assert.deepEqual(readLinks(original), { version: 1, id: originalId, studio: readLinks(original).studio });
  assert.equal(readLinks(original).studio.length, 1, 'the original keeps its links');

  await assert.rejects(() => s.saveAs('Song'), code(409, 'exists'));
  s.open('Song');
  assert.deepEqual([s.state().dirty, s.state().id], [false, originalId]);
});

test('new and open are refused while the open project is unsaved, and an untitled project is not kept', async () => {
  const s = store();
  await savedProject(s, 'One');
  s.newProject();
  assert.equal(s.current.untitled, true);
  record(s, 'x.wav');
  assert.throws(() => s.newProject(), code(409, 'unsaved'));
  assert.throws(() => s.open('One'), code(409, 'unsaved'));
  assert.throws(() => s.open('nope'), code(404, 'no-such-project'));
  s.discard();
  s.open('One');
  assert.equal(s.current.name, 'One');
  assert.ok(!fs.existsSync(path.join(s.projectsDir, UNTITLED_DIR)), 'the empty untitled project is gone');

  s.writeWorking('One', arrangement({ clips: [] }));
  assert.throws(() => s.newProject(), code(409, 'unsaved'));
  s.save();
  s.newProject();
  assert.deepEqual(stateOf(s), { name: UNTITLED_NAME, key: '', untitled: true, dirty: false, unsavedSamples: 0, rev: s.rev });
  s.open('One');
  s.open('One'); // already open: nothing happens
  assert.equal(s.current.name, 'One');
});

test('rename moves the folder and keeps the id and unsaved changes; recording holds everything back', async () => {
  let busy = null;
  const s = store({ isBusy: () => busy });
  await savedProject(s, 'One');
  const id = s.state().id;
  record(s, 'new.wav');
  s.rename('Two');
  assert.ok(!fs.existsSync(path.join(s.projectsDir, 'One')));
  assert.deepEqual([s.current.name, s.state().id, s.state().dirty, s.state().unsavedSamples], ['Two', id, true, 1]);
  s.rename('Two'); // its own name: nothing happens
  assert.equal(s.current.name, 'Two');
  fs.mkdirSync(path.join(s.projectsDir, 'Taken'));
  assert.throws(() => s.rename('Taken'), code(409, 'exists'));

  busy = 'Stop recording first';
  for (const fn of [() => s.open('Two'), () => s.newProject(), () => s.save(), () => s.discard(), () => s.rename('Three')]) {
    assert.throws(fn, { status: 409, message: 'Stop recording first' });
  }
  await assert.rejects(() => s.saveAs('Three'), { status: 409, message: 'Stop recording first' });
  for (const fn of [() => s.mkdir('Two', 'sfx'), () => s.move('Two', 'a.wav', 'b.wav'), () => s.trash('Two', 'a.wav'), () => s.beginImport('Two', '')]) {
    assert.throws(fn, code(409, 'recording'));
  }
});

test('sample changes name the project they are for and are refused while Save As copies', async () => {
  const s = store();
  await savedProject(s, 'Song');
  assert.throws(() => s.mkdir('Other', 'sfx'), code(409, 'stale-project'));
  assert.throws(() => s.mkdir(undefined, 'sfx'), code(400, 'bad-request'));
  const copying = s.saveAs('Copy');
  assert.equal(s.copying, true);
  assert.throws(() => s.mkdir('Song', 'sfx'), code(409, 'busy'));
  assert.throws(() => s.beforeTake(), code(409, 'busy'));
  assert.throws(() => s.discard(), code(409, 'busy'));
  await copying;
  assert.equal(s.copying, false);
  assert.equal(s.mkdir('Copy', 'sfx'), 'sfx');
});

test('an upload binds to its project: leaving is refused while it arrives, and it never lands elsewhere', async () => {
  const s = store();
  await savedProject(s, 'One');
  s.newProject();
  await savedProject(s, 'Two');
  fs.mkdirSync(path.join(s.current.samples, 'sfx'));
  assert.throws(() => s.beginImport('Two', 'nope'), code(404, 'no-such-folder'));
  assert.throws(() => s.beginImport('Two', '../x'), code(400, 'bad-path'));
  const ticket = s.beginImport('Two', 'sfx');
  for (const fn of [() => s.open('One'), () => s.newProject(), () => s.discard(), () => s.rename('Three')]) assert.throws(fn, code(409, 'importing'));
  await assert.rejects(() => s.saveAs('Three'), code(409, 'importing'));
  const part = path.join(s.current.samples, '.import-0123456789abcdef.part');
  write(part, 'RIFF');
  assert.equal(s.finishImport(ticket, part, 'Hit (final).flac'), 'sfx/Hit (final).wav');
  s.endImport(ticket);
  assert.equal(s.state().unsavedSamples, 1, 'the import is unsaved');
  s.discard();
  assert.deepEqual(tree(s), ['a.wav', 'sfx/'], 'a discard deletes it');

  // Were the project switched anyway, the file would not land in the other one.
  const late = s.beginImport('Two', '');
  s.endImport(late);
  s.open('One');
  const part2 = path.join(s.projectsDir, 'Two', 'samples', '.import-fedcba9876543210.part');
  write(part2, 'RIFF');
  assert.throws(() => s.finishImport(late, part2, 'x.wav'), code(409, 'stale-project'));
  assert.ok(!fs.existsSync(part2), 'the part file is removed');
  assert.deepEqual(tree(s), ['a.wav']);
});

test('a move rewrites the working arrangement, made from the saved one when there is none', async () => {
  const s = store();
  await savedProject(s, 'Song', ['a.wav', 'b.wav']);
  fs.rmSync(s.current.working); // Save keeps it; without one the saved arrangement is what loads
  s.mkdir('Song', 'sfx');
  const r = s.move('Song', 'a.wav', 'sfx/a.wav');
  assert.deepEqual(r, { from: 'a.wav', to: 'sfx/a.wav', kind: 'file', moved: [{ from: 'a.wav', to: 'sfx/a.wav' }] });
  assert.equal(s.load().clips[0].segs[0].file, 'sfx/a.wav');
  assert.equal(JSON.parse(fs.readFileSync(s.current.file, 'utf8')).clips[0].segs[0].file, 'a.wav', 'the save is untouched');
  s.writeWorking('Song', arrangement({ clips: [clip('c1', 'sfx/a.wav'), clip('c2', 'b.wav', 't2')], playhead: 7 }));
  const d = s.move('Song', 'sfx', 'fx');
  assert.deepEqual([d.kind, d.moved], ['dir', [{ from: 'sfx/a.wav', to: 'fx/a.wav' }]]);
  const after = s.load();
  assert.deepEqual(after.clips.map((c) => c.segs[0].file), ['fx/a.wav', 'b.wav']);
  assert.equal(after.playhead, 7, 'the rest of the arrangement is kept');
  s.discard();
  assert.deepEqual(tree(s), ['a.wav', 'b.wav']);
  assert.equal(s.load().clips[0].segs[0].file, 'a.wav');
});

test('trash, restore and purge: a delete undone and redone reuses its token; purge keeps what a discard needs', async () => {
  const s = store();
  await savedProject(s, 'Song', ['a.wav', 'b.wav']);
  const first = s.trash('Song', 'b.wav');
  s.restore('Song', first.token); // cancels the delete in the journal
  const again = s.trash('Song', 'b.wav');
  assert.notEqual(again.token, first.token, 'a new delete');
  s.restore('Song', again.token);

  const del = s.trash('Song', 'a.wav');
  record(s, 'c.wav');
  s.restore('Song', del.token); // the delete stays in the journal, with the restore after it
  const redo = s.trash('Song', 'a.wav');
  assert.equal(redo.token, del.token, 'deleting right after undoing the delete puts it back under its token');
  assert.equal(s.purge('Song', redo.token), false, 'a saved sample stays in the trash for a discard');
  record(s, 'd.wav');
  const fresh = s.trash('Song', 'd.wav');
  assert.equal(s.purge('Song', fresh.token), true, 'a sample added since the save goes for good');
  assert.equal(s.purge('Song', fresh.token), false);
  assert.throws(() => s.purge('Song', '../x'), { status: 400 });
  s.discard();
  assert.deepEqual(tree(s), ['a.wav', 'b.wav']);
});

test('a start or a switch drops trash entries no discard needs, and half-received uploads', async () => {
  const s = store();
  await savedProject(s, 'Song', ['a.wav', 'b.wav']);
  record(s, 'new.wav');
  const neverSaved = s.trash('Song', 'new.wav'); // cancels its add: unreachable once the page is gone
  const saved = s.trash('Song', 'b.wav'); // of the last save: a discard needs it
  write(path.join(s.current.samples, '.import-0123456789abcdef.part'), 'half');

  const again = new ProjectStore({ projectsDir: s.projectsDir });
  assert.deepEqual(listTrash(again.current.dir).map((t) => t.token), [saved.token]);
  assert.ok(!listTrash(again.current.dir).some((t) => t.token === neverSaved.token));
  assert.ok(!fs.existsSync(path.join(again.current.samples, '.import-0123456789abcdef.part')));
  assert.deepEqual([again.state().dirty, again.state().unsavedSamples], [true, 0], 'unsaved work is still unsaved after a restart');
  again.discard();
  assert.deepEqual(tree(again), ['a.wav', 'b.wav']);

  // After a save the deleted sample is no longer part of the project; leaving the project drops it.
  again.trash('Song', 'b.wav');
  again.save();
  const dir = again.current.dir;
  again.newProject();
  assert.deepEqual(listTrash(dir), []);
  assert.ok(!fs.existsSync(path.join(dir, '.unsaved.json')));
});

test('projects are found by id: the open one first, then the newest; unknown and malformed ids are not found', async () => {
  const s = store();
  await savedProject(s, 'One');
  const one = s.state().id;
  s.newProject();
  await savedProject(s, 'Two');
  const two = s.state().id;
  assert.deepEqual(s.findById(two), { name: 'Two', key: 'Two', untitled: false, current: true });
  assert.deepEqual(s.findById(one), { name: 'One', key: 'One', untitled: false, current: false });
  for (const bad of ['rk-0000000000000000', 'rk_missing', '', null, 42]) assert.equal(s.findById(bad), null, String(bad));
  assert.throws(() => s.openById('rk-0000000000000000'), code(404, 'no-such-project'));
  assert.equal(s.openById(two).name, 'Two', 'the open one: nothing happens');
  const rev = s.rev;
  s.openById(one);
  assert.deepEqual([s.current.name, s.rev], ['One', rev + 1]);
  s.newProject();
  const untitledId = s.state().id;
  assert.deepEqual(s.findById(untitledId), { name: UNTITLED_NAME, key: '', untitled: true, current: true });

  // A folder copied by hand shares the id: the open one wins, else the most recently changed.
  fs.cpSync(path.join(s.projectsDir, 'One'), path.join(s.projectsDir, 'One copy'), { recursive: true });
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(s.projectsDir, 'One copy'), later, later);
  assert.equal(s.findById(one).name, 'One copy');
  s.openById(one);
  assert.equal(s.findById(one).name, 'One copy');
  s.open('One');
  assert.deepEqual(s.findById(one), { name: 'One', key: 'One', untitled: false, current: true });
});

test('links are recorded by id, wherever the project is now', async () => {
  const s = store();
  await savedProject(s, 'One');
  const id = s.state().id;
  s.rename('Renamed');
  const link = { id: 'video-1', name: 'Video', export: '/x/a.wav', at: '2026-11-22T10:00:00.000Z' };
  s.newProject();
  assert.deepEqual(s.recordLink(id, link).studio.map((l) => l.id), ['video-1'], 'found though it is neither open nor under its old name');
  assert.equal(readLinks(path.join(s.projectsDir, 'Renamed')).studio.length, 1);
  assert.equal(s.recordLink('rk-0000000000000000', link), null);
  assert.deepEqual(s.dropLinks(id, ['video-1']).studio, []);
  assert.deepEqual(s.links().studio, [], 'the open project has its own');
  assert.ok(fs.existsSync(path.join(s.current.dir, LINKS_FILE)));
});

test('a path from the folder chooser maps to the project it lies in', async () => {
  const s = store();
  await savedProject(s, 'Song A');
  const dir = path.join(s.projectsDir, 'Song A');
  assert.equal(s.resolvePicked(dir), 'Song A');
  assert.equal(s.resolvePicked(path.join(dir, 'samples')), 'Song A');
  assert.equal(s.resolvePicked(path.join(dir, 'samples', 'a.wav')), 'Song A');
  assert.throws(() => s.resolvePicked(s.projectsDir), { status: 400 });
  assert.throws(() => s.resolvePicked(path.dirname(s.projectsDir)), { status: 400 });
  assert.throws(() => s.resolvePicked(os.tmpdir()), { status: 400 });
  assert.throws(() => s.resolvePicked(path.join(s.projectsDir, UNTITLED_DIR)), { status: 400 });
  assert.throws(() => s.resolvePicked(path.join(s.projectsDir, 'missing')), { status: 404 });
  assert.throws(() => s.resolvePicked('relative/path'), { status: 400 });
  assert.throws(() => s.resolvePicked(null), { status: 400 });
});

test('an open project deleted from outside is replaced by an empty untitled one', async () => {
  const s = store();
  await savedProject(s, 'Gone');
  const switched = [];
  s.onSwitch((p) => switched.push(p.name));
  assert.equal(s.ensureCurrentExists(), true);
  fs.rmSync(s.current.dir, { recursive: true });
  assert.equal(s.ensureCurrentExists(), false);
  assert.deepEqual([s.current.untitled, s.state().dirty], [true, false]);
  assert.deepEqual(switched, [UNTITLED_NAME]);
  assert.deepEqual(s.list(), []);
  // The next start does not look for the deleted project.
  assert.equal(new ProjectStore({ projectsDir: s.projectsDir }).current.untitled, true);
});

test('an untitled project left by a crash is still there, and still unsaved, at the next start', () => {
  const s = store();
  const id = s.state().id;
  record(s, 'a.wav');
  s.writeWorking('', arrangement({ clips: [clip('c1')] }));
  const again = new ProjectStore({ projectsDir: s.projectsDir });
  assert.deepEqual([again.current.untitled, again.state().dirty, again.state().unsavedSamples, again.state().id], [true, true, 1, id]);
  assert.equal(again.load().clips.length, 1);
});

test('content ignores what is not the project', () => {
  assert.equal(contentOf(null), contentOf({ version: 2, clips: [], fx: { devices: [], open: false }, playhead: 3 }));
  assert.equal(contentOf(null), contentOf({ version: 2, tracks: defaultTracks(), clips: [] }));
  assert.notEqual(contentOf({ clips: [clip('a')] }), contentOf({ clips: [clip('b')] }));
});
