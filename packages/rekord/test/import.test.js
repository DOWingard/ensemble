import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitiseName, isAudioFile, pickAudio, folderName, foldersFor, importSummary, collectDropped, readDropped, IMPORT_EXT, MAX_SOURCE_BYTES, MAX_SECONDS, MAX_DROP_FILES } from '../public/js/import.js';
import { samplePathProblem, MAX_FOLDER_DEPTH } from '../public/js/format.js';

// ---------------------------------------------------------------- names

test('sanitiseName: the base name without its extension, as a .wav sample name', () => {
  const cases = {
    'kick.mp3': 'kick.wav',
    'my song.final.flac': 'my song.final.wav',
    'UPPER.WAV': 'UPPER.wav',
    noext: 'noext.wav',
    // Folders of the original path are dropped, whichever way the slashes lean.
    'C:\\takes\\b.wav': 'b.wav',
    '../../etc/passwd': 'passwd.wav',
    'a/b\\c.d.e.opus': 'c.d.e.wav',
    // Nothing a sample name cannot hold survives.
    '.hidden': 'hidden.wav',
    'tab\there.m4a': 'tab_here.wav',
    'bell\u0007.ogg': 'bell_.wav',
    '  spaced   out  .wav': 'spaced out.wav',
    'name. .mp3': 'name.wav',
    'trailing dot..flac': 'trailing dot.wav',
    // Nothing usable left.
    '   .  ': 'sample.wav',
    '': 'sample.wav',
  };
  for (const [from, to] of Object.entries(cases)) assert.equal(sanitiseName(from), to, JSON.stringify(from));
  assert.equal(sanitiseName(null), 'sample.wav');
  assert.equal(sanitiseName(undefined), 'sample.wav');
});

test('sanitiseName: every result is a valid sample path, and long names are cut to 80 characters', () => {
  const long = sanitiseName(`${'x'.repeat(200)}.aiff`);
  assert.equal(long, `${'x'.repeat(80)}.wav`);
  const cut = sanitiseName(`${'y'.repeat(79)} .tail.mp3`);
  assert.equal(cut, `${'y'.repeat(79)}.wav`, 'a cut never leaves a trailing space or dot');
  const odd = ['kick.mp3', '.wav', '..', '...', ' . ', 'a\u0000b', 'é ü.flac', '日本語.mp3', '🎵.wav', 'CON', `${'z'.repeat(300)}`, 'a/b/c/', '\\', '/'];
  for (const name of odd) assert.equal(samplePathProblem(sanitiseName(name), { kind: 'file' }), null, JSON.stringify(name));
});

test('folderName: a dropped folder`s name as a sample folder; hidden and empty names are not imported', () => {
  assert.equal(folderName('Drums'), 'Drums');
  assert.equal(folderName('  takes  2024 '), 'takes 2024');
  assert.equal(folderName('a/b\\c'), 'a_b_c');
  assert.equal(folderName('ends.'), 'ends');
  assert.equal(folderName('x'.repeat(100)), 'x'.repeat(80));
  assert.equal(folderName('.git'), null);
  assert.equal(folderName('..'), null);
  assert.equal(folderName(' . '), null);
  assert.equal(folderName(''), null);
  assert.equal(folderName(null), null);
  for (const name of ['Drums', '  a  ', 'tab\tname', 'ends. . ', 'é', 'x'.repeat(100)]) assert.equal(samplePathProblem(folderName(name), { kind: 'dir' }), null, JSON.stringify(name));
});

// ---------------------------------------------------------------- what is audio

test('isAudioFile: by extension, whatever its case, or by an audio type', () => {
  for (const ext of IMPORT_EXT) assert.equal(isAudioFile({ name: `take.${ext}`, type: '' }), true, ext);
  assert.equal(isAudioFile({ name: 'TAKE.FLAC', type: '' }), true);
  assert.equal(isAudioFile({ name: 'voice memo', type: 'audio/x-aiff' }), true, 'no extension, audio type');
  assert.equal(isAudioFile({ name: 'clip.aif', type: 'audio/aiff' }), true);
  assert.equal(isAudioFile({ name: 'clip.bin', type: 'AUDIO/WAV' }), true);
  assert.equal(isAudioFile({ name: 'notes.txt', type: 'text/plain' }), false);
  assert.equal(isAudioFile({ name: 'cover.png', type: 'image/png' }), false);
  assert.equal(isAudioFile({ name: 'film.mov', type: 'video/quicktime' }), false);
  assert.equal(isAudioFile({ name: 'mp3', type: '' }), false, 'a name that is only an extension`s letters');
  assert.equal(isAudioFile({ name: '.mp3', type: '' }), false, 'a hidden file without a name');
  assert.equal(isAudioFile({ name: 'archive.wav.zip', type: 'application/zip' }), false);
  assert.equal(isAudioFile({}), false);
  assert.equal(isAudioFile(null), false);
});

test('pickAudio keeps the order and splits audio from the rest, for files and for {file, dir} records', () => {
  const files = [
    { name: 'a.wav', type: 'audio/wav' },
    { name: 'readme.md', type: 'text/markdown' },
    { name: 'b.MP3', type: '' },
    { name: 'memo', type: 'audio/mp4' },
    { name: '.DS_Store', type: '' },
  ];
  const plain = pickAudio(files);
  assert.deepEqual(plain.audio.map((f) => f.name), ['a.wav', 'b.MP3', 'memo']);
  assert.deepEqual(plain.skipped.map((f) => f.name), ['readme.md', '.DS_Store']);
  const records = files.map((file, i) => ({ file, dir: i % 2 ? 'sfx' : '' }));
  const picked = pickAudio(records);
  assert.deepEqual(picked.audio, [records[0], records[2], records[3]]);
  assert.deepEqual(picked.skipped, [records[1], records[4]]);
  assert.deepEqual(pickAudio([]), { audio: [], skipped: [] });
  assert.deepEqual(pickAudio(undefined), { audio: [], skipped: [] });
});

test('the limits are the ones the texts name', () => {
  assert.equal(MAX_SOURCE_BYTES, 1024 ** 3);
  assert.equal(MAX_SECONDS, 60 * 60);
  assert.equal(MAX_DROP_FILES, 500);
});

// ---------------------------------------------------------------- folders

test('foldersFor: every folder between the drop target and the files, parents first, each once', () => {
  assert.deepEqual(foldersFor(['', 'a/b', 'c', 'a/b', 'a'], ''), ['a', 'c', 'a/b']);
  assert.deepEqual(foldersFor(['sfx/hits/hard', 'sfx', 'sfx/hits', 'sfx/loops'], 'sfx'), ['sfx/hits', 'sfx/loops', 'sfx/hits/hard']);
  assert.deepEqual(foldersFor(['sfx/pack/one/two'], 'sfx'), ['sfx/pack', 'sfx/pack/one', 'sfx/pack/one/two']);
  assert.deepEqual(foldersFor(['sfx', 'sfx'], 'sfx'), [], 'files dropped straight into the target need no folder');
  assert.deepEqual(foldersFor([], ''), []);
  assert.deepEqual(foldersFor(['elsewhere/x'], 'sfx'), [], 'nothing outside the target is made');
});

/** A dropped tree as the browser hands it out: entries with file() / createReader(). */
const fileEntry = (name, type = '') => ({ isFile: true, isDirectory: false, name, file: (ok) => ok({ name, type, size: 10 }) });
const dirEntry = (name, children, batch = 2) => ({
  isFile: false,
  isDirectory: true,
  name,
  createReader() {
    let at = 0;
    return {
      readEntries(ok) {
        const part = children.slice(at, at + batch);
        at += batch;
        ok(part);
      },
    };
  },
});

test('readDropped walks dropped folders into files with their sample folders', async () => {
  const dropped = {
    files: [{ name: 'loose.wav', type: 'audio/wav', size: 1 }],
    entries: [
      fileEntry('top.mp3'),
      dirEntry('Pack  One.', [fileEntry('a.wav'), fileEntry('b.wav'), fileEntry('notes.txt'), dirEntry('deep', [fileEntry('c.flac')]), dirEntry('.git', [fileEntry('x.wav')])]),
    ],
  };
  const read = await readDropped(dropped, 'sfx');
  assert.deepEqual(
    read.items.map((i) => [i.dir, i.file.name]),
    [
      ['sfx', 'loose.wav'],
      ['sfx', 'top.mp3'],
      ['sfx/Pack One', 'a.wav'],
      ['sfx/Pack One', 'b.wav'],
      ['sfx/Pack One', 'notes.txt'],
      ['sfx/Pack One/deep', 'c.flac'],
    ],
  );
  assert.equal(read.unread, 1, 'the hidden folder is counted, not walked');
  assert.equal(read.truncated, false);
  const { audio, skipped } = pickAudio(read.items);
  assert.equal(audio.length, 5);
  assert.deepEqual(skipped.map((s) => s.file.name), ['notes.txt']);
  assert.deepEqual(foldersFor(audio.map((a) => a.dir), 'sfx'), ['sfx/Pack One', 'sfx/Pack One/deep']);
});

test('readDropped stops at the depth sample folders may nest, at the file limit, and survives unreadable entries', async () => {
  let chain = dirEntry('leaf', [fileEntry('too-deep.wav')]);
  for (let i = MAX_FOLDER_DEPTH; i >= 1; i--) chain = dirEntry(`d${i}`, [fileEntry(`f${i}.wav`), chain]);
  const deep = await readDropped({ files: [], entries: [chain] }, '');
  assert.deepEqual(deep.items.map((i) => i.file.name), Array.from({ length: MAX_FOLDER_DEPTH }, (_, i) => `f${i + 1}.wav`));
  assert.equal(deep.items.at(-1).dir.split('/').length, MAX_FOLDER_DEPTH);
  assert.equal(deep.unread, 1);
  for (const item of deep.items) assert.equal(samplePathProblem(`${item.dir}/x.wav`, { kind: 'file' }), null);

  const many = dirEntry('many', Array.from({ length: MAX_DROP_FILES + 20 }, (_, i) => fileEntry(`s${i}.wav`)), 100);
  const cut = await readDropped({ files: [], entries: [many] }, '');
  assert.equal(cut.items.length, MAX_DROP_FILES);
  assert.equal(cut.truncated, true);

  const broken = { isFile: true, isDirectory: false, name: 'gone.wav', file: (_ok, fail) => fail(new Error('NotFoundError')) };
  const unreadable = { isFile: false, isDirectory: true, name: 'locked', createReader: () => ({ readEntries: (_ok, fail) => fail(new Error('SecurityError')) }) };
  const rest = await readDropped({ files: [], entries: [broken, unreadable, fileEntry('fine.wav')] }, 'in');
  assert.deepEqual(rest.items.map((i) => [i.dir, i.file.name]), [['in', 'fine.wav']]);
  assert.equal(rest.unread, 2);
});

test('collectDropped takes entries where the browser has them and plain files where it has not', () => {
  const file = { name: 'a.wav' };
  const entry = { isFile: true, name: 'a.wav' };
  const withEntries = {
    items: [
      { kind: 'string', webkitGetAsEntry: () => assert.fail('text items are not files') },
      { kind: 'file', webkitGetAsEntry: () => entry, getAsFile: () => file },
      { kind: 'file', webkitGetAsEntry: () => null, getAsFile: () => file },
    ],
    files: [file, file],
  };
  assert.deepEqual(collectDropped(withEntries), { entries: [entry], files: [file] });
  assert.deepEqual(collectDropped({ items: [{ kind: 'file', getAsFile: () => file }], files: [file] }), { entries: [], files: [file] });
  assert.deepEqual(collectDropped({ files: [file] }), { entries: [], files: [file] });
  assert.deepEqual(collectDropped(null), { entries: [], files: [] });
});

// ---------------------------------------------------------------- the closing message

test('importSummary: what was imported and where', () => {
  assert.deepEqual(importSummary({ imported: 12, into: 'sfx' }), { text: 'Imported 12 samples into “sfx”.', kind: 'ok' });
  assert.deepEqual(importSummary({ imported: 1 }), { text: 'Imported 1 sample.', kind: 'ok' });
});

test('importSummary: failures are named with their reason and make it an error', () => {
  const r = importSummary({
    imported: 10,
    into: 'sfx',
    failed: [
      { name: 'a.aif', why: 'this audio format cannot be read' },
      { name: 'b.wav', why: 'longer than 60 minutes' },
    ],
  });
  assert.equal(r.text, 'Imported 10 samples into “sfx”. 2 could not be imported: a.aif (this audio format cannot be read), b.wav (longer than 60 minutes).');
  assert.equal(r.kind, 'error');
  const none = importSummary({ imported: 0, failed: [{ name: 'x.mp3', why: 'no audio in it' }] });
  assert.equal(none.text, 'Nothing imported. 1 could not be imported: x.mp3 (no audio in it).');
  assert.equal(none.kind, 'error');
  const many = importSummary({ imported: 0, failed: Array.from({ length: 8 }, (_, i) => ({ name: `f${i}.wav`, why: 'larger than 1 GB' })) });
  assert.match(many.text, /^Nothing imported\. 8 could not be imported: f0\.wav \(larger than 1 GB\), .*f4\.wav \(larger than 1 GB\) and 3 more\.$/);
});

test('importSummary: lowered samples, files that are not audio, unread items and the file limit', () => {
  assert.equal(importSummary({ imported: 1, lowered: [{ name: 'hot.wav', db: 2.06 }] }).text, 'Imported 1 sample. hot.wav was lowered by 2.1 dB so it does not clip.');
  assert.equal(importSummary({ imported: 2, skipped: 1 }).text, 'Imported 2 samples. 1 file that is not audio was skipped.');
  assert.equal(importSummary({ imported: 2, skipped: 3 }).text, 'Imported 2 samples. 3 files that are not audio were skipped.');
  assert.deepEqual(importSummary({ imported: 0, skipped: 1 }), { text: 'Nothing imported: the dropped file is not audio.', kind: 'error' });
  assert.deepEqual(importSummary({ imported: 0, skipped: 4 }), { text: 'Nothing imported: none of the 4 dropped files is audio.', kind: 'error' });
  assert.deepEqual(importSummary({ imported: 0 }), { text: 'Nothing imported.', kind: 'error' });
  assert.equal(importSummary({ imported: 3, unread: 1 }).text, 'Imported 3 samples. 1 dropped item could not be read.');
  assert.equal(importSummary({ imported: 500, truncated: true }).text, 'Imported 500 samples. Only the first 500 files were taken.');
  const lowered = Array.from({ length: 7 }, (_, i) => ({ name: `l${i}.wav`, db: 1 }));
  assert.match(importSummary({ imported: 7, lowered }).text, /l4\.wav was lowered by 1\.0 dB so it does not clip\. 2 more were lowered so they do not clip\.$/);
});
