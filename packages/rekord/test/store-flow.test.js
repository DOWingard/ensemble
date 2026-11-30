// The page's own sample-store code against the real server, without a browser: the sidebar's
// move / rename / new folder / delete and their undo and redo, and an import from decode to
// upload. The server runs as a process on temporary folders (as in http.test.js). The page's
// modules run here with the real history, model, engine bookkeeping and player; what needs a
// browser is stood in for: the list is not drawn, `fetch` gets the server's address, and audio
// decoding answers a made-up buffer described by the "file".
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const PAGE_FX = new URL('../public/fx/', import.meta.url).href;
const FX_SRC = new URL('../../fx/src/', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if ((specifier.startsWith('.') || specifier.startsWith('/')) && context.parentURL) {
      const url = new URL(specifier, context.parentURL).href;
      if (url.startsWith(PAGE_FX)) return { url: FX_SRC + url.slice(PAGE_FX.length), shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { SamplesPanel } = await import('../public/js/sidebar.js');
const { SamplePlayer } = await import('../public/js/player.js');
const { Importer } = await import('../public/js/import.js');
const { Engine } = await import('../public/js/engine.js');
const { History, snapDocument, restoreDocument } = await import('../public/js/history.js');
const { defaultProject } = await import('../public/js/format.js');
const { filesOf } = await import('../public/js/model.js');

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let root;
let port;
let proc;
let output = '';

const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });

/** The page's `api`: JSON or a Blob out, JSON back; a refusal is an Error with the body as `detail`. */
async function api(method, url, body) {
  const res = await fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    headers: body && !(body instanceof Blob) ? { 'Content-Type': 'application/json' } : undefined,
    body: body instanceof Blob ? body : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { detail: data, status: res.status });
  return data;
}

// ---- the page's state and facade, as far as the sample store uses them

const S = { clips: [], tracks: defaultProject().tracks, fx: { devices: [] }, view: { openFolders: [] }, samples: { files: [], dirs: [] }, rec: null, importing: null, projectKey: '', fileManager: 'file manager', canPickDir: false };
const history = new History({
  snap: () => snapDocument({ clips: S.clips, tracks: S.tracks, master: S.fx.devices }),
  apply: (doc) => {
    const d = restoreDocument(doc);
    S.clips = d.clips;
    S.tracks = d.tracks;
    S.fx.devices = d.master;
  },
});
const engine = new Engine({ tracks: () => S.tracks, master: () => S.fx.devices });
const decodedAgain = [];
engine.load = async (file) => {
  decodedAgain.push(file);
  engine.sources.set(file, { buffer: { duration: 1 }, promise: Promise.resolve() });
};
const player = new SamplePlayer({ engine, order: () => [], onChange() {}, onError() {} });
const toasts = [];
const questions = [];
const projectJson = () => ({ ...defaultProject(), tracks: S.tracks, clips: S.clips, view: { ...defaultProject().view, openFolders: S.view.openFolders } });
const saveNow = () => api('PUT', `/api/project?${new URLSearchParams({ project: S.projectKey })}`, projectJson());
let storeChain = Promise.resolve();
const app = {
  S,
  history,
  engine,
  api,
  withProject: (url) => `${url}${url.includes('?') ? '&' : '?'}${new URLSearchParams({ project: S.projectKey })}`,
  storeOp(fn) {
    const run = async () => {
      await saveNow();
      return fn();
    };
    const out = storeChain.then(run, run);
    storeChain = out.catch(() => {});
    return out;
  },
  commit(clips, label, op = null) {
    S.clips = clips;
    history.commit(label, { op });
  },
  commitDoc: (label, { op = null } = {}) => history.commit(label, { op }),
  toast: (message, kind = 'info') => toasts.push([kind, message]),
  status() {},
  confirm: async (q) => {
    questions.push(q);
    return true;
  },
  undo: () => history.undo(),
  scheduleSave() {},
  setImporting(state) {
    S.importing = state;
  },
  async refreshSamples() {
    const prev = new Set(S.samples.files.map((f) => f.file));
    S.samples = await api('GET', '/api/samples');
    panel.setListing(S.samples, prev);
  },
};
// The panel without its list: everything but drawing.
const panel = Object.assign(Object.create(SamplesPanel.prototype), { app, player, files: [], dirs: [], byFile: new Map(), rows: [], fresh: new Set(), listed: false, edit: null, render() {} });

const listing = async () => {
  const l = await api('GET', '/api/samples');
  return { files: l.files.map((f) => f.file).sort(), dirs: [...l.dirs].sort() };
};
const used = () => [...filesOf(S.clips)].sort();
const lastToast = () => toasts.at(-1);

// ---- audio decoding stood in: the "file" is a description of the audio it decodes to

const audioFile = (name, spec, type = '') => {
  const bytes = new TextEncoder().encode(JSON.stringify(spec));
  return { name, type, size: bytes.length, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
};
class FakeOfflineContext {
  async decodeAudioData(data) {
    const spec = JSON.parse(new TextDecoder().decode(data));
    if (spec.unreadable) throw new Error('EncodingError');
    const channels = Array.from({ length: spec.channels }, (_, c) => {
      const d = new Float32Array(spec.frames);
      for (let i = 0; i < d.length; i++) d[i] = spec.amp * Math.sin((2 * Math.PI * 440 * i) / 48000 + c);
      if (d.length) d[0] = spec.amp; // the peak itself, so a lowered file ends exactly at full scale
      return d;
    });
    return { numberOfChannels: spec.channels, length: spec.frames, sampleRate: 48000, duration: spec.frames / 48000, getChannelData: (i) => channels[i] };
  }
}
const fileEntry = (file) => ({ isFile: true, isDirectory: false, name: file.name, file: (ok) => ok(file) });
const dirEntry = (name, children) => ({
  isFile: false,
  isDirectory: true,
  name,
  createReader() {
    let given = false;
    return {
      readEntries(ok) {
        ok(given ? [] : children);
        given = true;
      },
    };
  },
});

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rekord-flow-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'pactl'), '#!/bin/sh\nif [ "$1" = "-f" ]; then echo "[]"; else echo ""; fi\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'parec'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  for (const d of ['home', 'config', 'appdata', 'projects']) fs.mkdirSync(path.join(root, d));
  port = await freePort();
  const env = {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HOME: path.join(root, 'home'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    ENSEMBLE_APP_DATA: path.join(root, 'appdata'),
    REKORD_PROJECTS_DIR: path.join(root, 'projects'),
    REKORD_PORT: String(port),
    REKORD_LOG_LEVEL: 'warn',
  };
  proc = spawn(process.execPath, [path.join(PKG, 'server', 'index.js')], { cwd: PKG, env, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', (d) => (output += d));
  proc.stderr.on('data', (d) => (output += d));
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`the server exited (${proc.exitCode}):\n${output}`);
    try {
      await api('GET', '/api/status');
      break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`the server did not start:\n${output}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  globalThis.OfflineAudioContext = FakeOfflineContext;
});

after(() => {
  proc?.kill('SIGTERM');
  delete globalThis.OfflineAudioContext;
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

test('an import: decoded here, sent as 48 kHz 24-bit WAV, taken by the server into the folder it was dropped on', async () => {
  const opened = [];
  const importer = new Importer({ app, onStart: (dir) => opened.push(dir) });
  const dropped = {
    files: [
      audioFile('Kick 01.mp3', { channels: 1, frames: 4800, amp: 0.5 }),
      audioFile('loud.flac', { channels: 2, frames: 9600, amp: 1.5 }),
      audioFile('notes.txt', {}, 'text/plain'),
      audioFile('broken.ogg', { unreadable: true }),
      audioFile('empty.wav', { channels: 1, frames: 0, amp: 0 }),
    ],
    entries: [dirEntry('Pack', [fileEntry(audioFile('snare.wav', { channels: 1, frames: 2400, amp: 0.25 }, 'audio/wav')), dirEntry('.cache', [])])],
  };
  importer.add(dropped, '');
  assert.ok(S.importing, 'the project is marked as importing at once, so nothing can leave it');
  while (importer.running) await new Promise((r) => setTimeout(r, 20));
  assert.equal(S.importing, null);
  assert.deepEqual(opened, ['']);

  const [kind, text] = lastToast();
  assert.equal(kind, 'error', 'some files failed');
  assert.equal(
    text,
    'Imported 3 samples. 2 could not be imported: broken.ogg (this audio format cannot be read), empty.wav (no audio in it). loud.flac was lowered by 3.5 dB so it does not clip. 1 file that is not audio was skipped. 1 dropped item could not be read.',
  );
  assert.deepEqual(await listing(), { files: ['Kick 01.wav', 'Pack/snare.wav', 'loud.wav'], dirs: ['Pack'] });
  const info = Object.fromEntries(S.samples.files.map((f) => [f.file, f]));
  assert.deepEqual([info['Kick 01.wav'].channels, info['Kick 01.wav'].rate, info['Kick 01.wav'].bits], [1, 48000, 24]);
  assert.ok(Math.abs(info['Kick 01.wav'].duration - 0.1) < 1e-9);
  assert.deepEqual([info['loud.wav'].channels, info['loud.wav'].size], [2, 44 + 9600 * 2 * 3]);
  assert.ok(Math.abs(info['Pack/snare.wav'].duration - 0.05) < 1e-9);
  assert.equal(panel.info('loud.wav').duration, info['loud.wav'].duration, 'the sidebar knows the new samples');

  // What the server stored is what was sent: the lowered file peaks exactly at full scale.
  const res = await fetch(`http://127.0.0.1:${port}/samples/loud.wav`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  let peak = 0;
  for (let p = 44; p < bytes.length; p += 3) {
    const v = ((bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16)) << 8) >> 8;
    peak = Math.max(peak, Math.abs(v));
  }
  assert.equal(peak, 8388607);
  const quiet = new Uint8Array(await (await fetch(`http://127.0.0.1:${port}/samples/${encodeURIComponent('Kick 01.wav')}`)).arrayBuffer());
  assert.equal(((quiet[44] | (quiet[45] << 8) | (quiet[46] << 16)) << 8) >> 8, Math.round(0.5 * 8388607), 'a file within full scale is not changed');

  // Imports are unsaved until Save.
  const st = await api('GET', '/api/status');
  assert.deepEqual([st.dirty, st.unsavedSamples], [true, 3]);
});

test('a sample moves into a new folder, the folder is renamed and deleted; clips, audio and player follow; undo and redo walk it all', async () => {
  const t1 = S.tracks[0].id;
  const t2 = S.tracks[1].id;
  S.clips = [
    { id: 'a', trackId: t1, start: 0, segs: [{ file: 'Kick 01.wav', offset: 0, dur: 0.1 }] },
    { id: 'b', trackId: t2, start: 1, segs: [{ file: 'Kick 01.wav', offset: 0, dur: 0.05 }, { file: 'Pack/snare.wav', offset: 0, dur: 0.05 }] },
  ];
  history.commit('add');
  engine.sources.set('Kick 01.wav', { buffer: { duration: 0.1 }, promise: Promise.resolve() });
  player.file = 'Kick 01.wav';
  const steps = history.rev;

  await panel.makeFolder('drums');
  assert.deepEqual((await listing()).dirs, ['Pack', 'drums']);
  assert.equal(history.undoLabel, 'new folder');

  await panel.move('Kick 01.wav', 'drums/Kick 01.wav', 'move Kick 01');
  assert.deepEqual((await listing()).files, ['Pack/snare.wav', 'drums/Kick 01.wav', 'loud.wav']);
  assert.deepEqual(used(), ['Pack/snare.wav', 'drums/Kick 01.wav']);
  assert.ok(engine.entry('drums/Kick 01.wav') && !engine.entry('Kick 01.wav'), 'the decoded audio is known under the new path');
  assert.equal(player.file, 'drums/Kick 01.wav');
  assert.deepEqual(S.view.openFolders, ['drums'], 'the folder it went into opens');
  // The server moved the clips of its working copy too, so a reload shows the same thing.
  assert.deepEqual([...filesOf((await api('GET', '/api/project')).clips)].sort(), used());

  await panel.move('drums', 'kit', 'rename drums');
  assert.deepEqual(used(), ['Pack/snare.wav', 'kit/Kick 01.wav']);
  assert.equal(player.file, 'kit/Kick 01.wav');
  assert.deepEqual(S.view.openFolders, ['kit']);
  assert.ok(engine.entry('kit/Kick 01.wav'));

  await panel.remove('kit', 'dir');
  assert.deepEqual(questions.at(-1), { title: 'Delete folder “kit”?', text: 'It holds 1 sample; 2 clips use them and are removed from the timeline.', detail: 'Undo brings everything back.', ok: 'Delete folder' });
  assert.deepEqual(lastToast(), ['ok', 'Deleted kit and 2 clips using it']);
  assert.deepEqual(await listing(), { files: ['Pack/snare.wav', 'loud.wav'], dirs: ['Pack'] });
  assert.deepEqual(S.clips.map((c) => [c.trackId, c.start, c.segs.map((g) => g.file)]), [[t2, 1.05, ['Pack/snare.wav']]], 'the part of the spliced clip that plays another sample stays where it was');
  assert.equal(engine.entry('kit/Kick 01.wav'), undefined, 'the deleted audio is forgotten');
  assert.equal(player.file, null);
  assert.equal(history.rev, steps + 4, 'each change is one step');
  await saveNow();

  // Undo, step by step.
  await history.undo();
  assert.deepEqual(await listing(), { files: ['Pack/snare.wav', 'kit/Kick 01.wav', 'loud.wav'], dirs: ['Pack', 'kit'] });
  assert.deepEqual(used(), ['Pack/snare.wav', 'kit/Kick 01.wav']);
  assert.equal(S.clips.length, 2);
  assert.deepEqual(decodedAgain, ['kit/Kick 01.wav'], 'what was decoded is decoded again before its clips return');
  await history.undo();
  assert.deepEqual((await listing()).files, ['Pack/snare.wav', 'drums/Kick 01.wav', 'loud.wav']);
  assert.deepEqual(used(), ['Pack/snare.wav', 'drums/Kick 01.wav']);
  assert.ok(engine.entry('drums/Kick 01.wav'));
  await history.undo();
  assert.deepEqual(await listing(), { files: ['Kick 01.wav', 'Pack/snare.wav', 'loud.wav'], dirs: ['Pack', 'drums'] });
  assert.deepEqual(used(), ['Kick 01.wav', 'Pack/snare.wav']);
  await history.undo();
  assert.deepEqual((await listing()).dirs, ['Pack'], 'the new folder is gone again');
  await saveNow();
  assert.deepEqual([...filesOf((await api('GET', '/api/project')).clips)].sort(), ['Kick 01.wav', 'Pack/snare.wav']);

  // And forward again.
  for (let i = 0; i < 4; i++) await history.redo();
  assert.equal(history.canRedo, false);
  assert.deepEqual(await listing(), { files: ['Pack/snare.wav', 'loud.wav'], dirs: ['Pack'] });
  assert.deepEqual(S.clips.map((c) => c.segs.map((g) => g.file)), [['Pack/snare.wav']]);
  await saveNow();
  assert.deepEqual([...filesOf((await api('GET', '/api/project')).clips)], ['Pack/snare.wav']);
});

test('a sample is renamed and deleted on its own; a refusal changes nothing and says why', async () => {
  const steps = history.rev;
  await panel.move('loud.wav', 'Loud One.wav', 'rename loud');
  assert.deepEqual((await listing()).files, ['Loud One.wav', 'Pack/snare.wav']);

  // A name that is taken: the server refuses, nothing is recorded as a step.
  const before = history.rev;
  await panel.move('Loud One.wav', 'Pack/snare.wav', 'move Loud One');
  assert.deepEqual(lastToast(), ['error', 'Could not move Loud One.wav: A sample or folder called “snare.wav” already exists here']);
  assert.equal(history.rev, before);
  assert.deepEqual((await listing()).files, ['Loud One.wav', 'Pack/snare.wav']);

  const asked = questions.length;
  await panel.remove('Loud One.wav', 'file');
  assert.equal(questions.length, asked, 'a single sample is deleted without a question');
  assert.deepEqual(lastToast(), ['ok', 'Deleted Loud One']);
  assert.deepEqual((await listing()).files, ['Pack/snare.wav']);
  await history.undo();
  assert.deepEqual((await listing()).files, ['Loud One.wav', 'Pack/snare.wav']);
  await history.redo();
  assert.deepEqual((await listing()).files, ['Pack/snare.wav']);
  assert.equal(history.rev, steps + 4);

  // An empty folder goes without a question.
  await panel.makeFolder('Pack/empty');
  await panel.remove('Pack/empty', 'dir');
  assert.equal(questions.length, asked);
  assert.deepEqual((await listing()).dirs, ['Pack']);
});

test('while a take records or an import runs the sample store is left alone', async () => {
  const before = history.rev;
  const was = await listing();
  for (const [state, why] of [[{ rec: { file: 'x.wav' } }, 'Stop recording first'], [{ importing: { done: 0, total: 1, name: 'x' } }, 'Wait for the import to finish']]) {
    Object.assign(S, state);
    try {
      await panel.move('Pack/snare.wav', 'snare.wav', 'move snare');
      assert.deepEqual(lastToast(), ['error', why]);
      await panel.remove('Pack/snare.wav', 'file');
      assert.deepEqual(lastToast(), ['error', why]);
      await panel.makeFolder('more');
      assert.deepEqual(lastToast(), ['error', why]);
      assert.equal(panel.blocked(), why);
    } finally {
      Object.assign(S, { rec: null, importing: null });
    }
  }
  assert.equal(panel.blocked(), null);
  assert.equal(history.rev, before);
  assert.deepEqual(await listing(), was);
});
