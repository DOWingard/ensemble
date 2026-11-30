// A project is a draft until it is saved; a saved project can discard what changed since its last
// save; a discarded draft is removed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {Project} from '../shared/types';
import {tone, writeWav} from './helpers/audio';

// CONFIG reads the projects folder at import time, so it is set before the modules load.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-saved-'));
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
const store = await import('../server/projects/store');
const {discardProject} = await import('../server/projects/discard');
const {ensureHistory, record} = await import('../server/history');
const audio = await import('../server/audio/ops');

const SCENE = (title: string) => `// @scene beat=0 title="${title}"\nexport default function S() {\n  return null;\n}\n`;

const makeProject = async (id: string, extra: Partial<Project> = {}) => {
  const dir = path.join(root, 'projects', id);
  fs.mkdirSync(path.join(dir, 'scenes'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'scenes', 's01.tsx'), SCENE('One'));
  const now = new Date().toISOString();
  const project: Project = {
    version: 1,
    id,
    name: 'Working title',
    createdAt: now,
    updatedAt: now,
    fps: 60,
    width: 1920,
    height: 1080,
    audio: null,
    brief: '',
    mode: 'quantitative',
    build: {state: 'done'},
    scenes: [{id: 's01', title: 'One', beat: 0, file: 'scenes/s01.tsx', origin: 'build', createdAt: now}],
    timeline: {slots: [{beat: 0, sceneId: 's01'}]},
    agent: {sessionId: null, sessionStartedAt: null},
    exports: {},
    ...extra,
  };
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(project, null, 2));
  await ensureHistory(dir);
  return dir;
};
const read = (dir: string, rel: string) => (fs.existsSync(path.join(dir, rel)) ? fs.readFileSync(path.join(dir, rel), 'utf8') : null);

test('a draft is unsaved, needs a name to be saved, and is a saved project afterwards', async () => {
  const id = 'draft-aaaa';
  await makeProject(id, {draft: true});
  assert.equal((await store.projectActivity(id)).draft, true);
  assert.equal(await store.hasUnsaved(await store.loadProject(id)), true);
  assert.equal((await store.listProjects()).find((p) => p.id === id)?.draft, true);
  await assert.rejects(store.saveProject(id), {status: 409, code: 'needs-name'});
  await assert.rejects(store.saveProject(id, '   '), {status: 409, code: 'needs-name'});

  const out = await store.saveProject(id, '  My   first video ');
  assert.equal(out.name, 'My first video');
  const saved = await store.loadProject(id);
  assert.equal(saved.draft, undefined);
  assert.equal(saved.name, 'My first video');
  assert.equal(typeof saved.savedEntry, 'number');
  assert.equal(await store.hasUnsaved(saved), false);
  assert.deepEqual(await store.projectActivity(id), {id, name: 'My first video', draft: false, unsaved: false, building: false, agentBusy: false});
  // A name given to a saved project's Save is ignored.
  assert.equal((await store.saveProject(id, 'Other')).name, 'My first video');
});

test('a saved project sees edits and a changed arrangement as unsaved, and a discard returns both', async () => {
  const id = 'saved-bbbb';
  const dir = await makeProject(id);
  await store.saveProject(id);
  assert.equal(await store.hasUnsaved(await store.loadProject(id)), false);

  // An edit the agent recorded, a new scene not recorded yet, and a slot emptied by hand.
  fs.writeFileSync(path.join(dir, 'scenes', 's01.tsx'), SCENE('One, edited'));
  await record(dir, 'agent: edit s01');
  fs.writeFileSync(path.join(dir, 'scenes', 's01b.tsx'), SCENE('Variant'));
  await store.updateProject(id, (p) => {
    p.timeline.slots[0].sceneId = null;
  });
  assert.equal(await store.hasUnsaved(await store.loadProject(id)), true);

  const out = await discardProject(id);
  assert.deepEqual(out, {deleted: false, files: 2, skipped: 0});
  assert.equal(read(dir, 'scenes/s01.tsx'), SCENE('One'));
  assert.equal(read(dir, 'scenes/s01b.tsx'), null);
  const after = await store.loadProject(id);
  assert.deepEqual(after.timeline.slots, [{beat: 0, sceneId: 's01'}]);
  assert.deepEqual(after.scenes.map((s) => s.id), ['s01']);
  assert.equal(await store.hasUnsaved(after), false);
});

test('an arrangement change alone is unsaved until saved', async () => {
  const id = 'slots-cccc';
  await makeProject(id);
  await store.saveProject(id);
  await store.updateProject(id, (p) => {
    p.timeline.slots[0].sceneId = null;
  });
  assert.equal(await store.hasUnsaved(await store.loadProject(id)), true);
  await store.saveProject(id);
  assert.equal(await store.hasUnsaved(await store.loadProject(id)), false);
});

test('a project last saved before save points were kept loses only its unrecorded changes', async () => {
  const id = 'older-dddd';
  const dir = await makeProject(id, {savedAt: new Date().toISOString()});
  fs.writeFileSync(path.join(dir, 'scenes', 's01.tsx'), SCENE('Recorded edit'));
  await record(dir, 'agent: edit s01');
  assert.equal(await store.hasUnsaved(await store.loadProject(id)), false, 'recorded changes count as saved');
  fs.writeFileSync(path.join(dir, 'scenes', 's01.tsx'), SCENE('Loose edit'));
  assert.equal(await store.hasUnsaved(await store.loadProject(id)), true);
  await discardProject(id);
  assert.equal(read(dir, 'scenes/s01.tsx'), SCENE('Recorded edit'));
});

test('discarding a draft removes the project and everything in it', async () => {
  const id = 'gone-eeee';
  const dir = await makeProject(id, {draft: true});
  fs.mkdirSync(path.join(dir, 'renders'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'renders', 's01.mp4'), 'clip');
  assert.deepEqual(await discardProject(id), {deleted: true, files: 0, skipped: 0});
  assert.equal(fs.existsSync(dir), false);
  await assert.rejects(store.loadProject(id), {status: 404});
  assert.equal((await store.listProjects()).some((p) => p.id === id), false);
});

// ---------------------------------------------------------------- the project's audio

const user = {by: 'user' as const, trace: 'test'};
let sounds = 0;
/** A short sound file to import; every call makes another sound. */
const soundFile = (): string => {
  const file = path.join(root, 'in', `sound${sounds}.wav`);
  writeWav(file, {frames: 4800, channels: 1, encoding: 's16'}, tone(200 + 25 * sounds++, 0.2));
  return file;
};
const importSound = async (id: string, name: string, folder = '') => (await audio.importSample(id, {file: soundFile(), name, folder, origin: 'import'}, user)).sample;
const unsaved = async (id: string) => store.hasUnsaved(await store.loadProject(id));
const audioFiles = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const e of fs.existsSync(path.join(dir, rel)) ? fs.readdirSync(path.join(dir, rel), {withFileTypes: true}) : []) {
      if (e.isDirectory()) walk(`${rel}/${e.name}`);
      else out.push(`${rel}/${e.name}`);
    }
  };
  walk('audio');
  return out.sort();
};

test('an imported sample makes a saved project unsaved until it is saved', async () => {
  const id = 'sound-ffff';
  const dir = await makeProject(id);
  await store.saveProject(id);
  assert.equal(await unsaved(id), false);

  const s = await importSound(id, 'whoosh', 'sfx');
  assert.equal(await unsaved(id), true, 'the stored audio differs from the save');
  assert.equal((await audio.listAudio(id)).samples[0].unsaved, true);
  await store.saveProject(id);
  assert.equal(await unsaved(id), false);
  assert.deepEqual((await audio.listAudio(id)).samples.map((v) => [v.id, v.unsaved]), [[s.id, false]]);

  // Renamed, replaced or deleted: unsaved again each time, and saved again by a save.
  await audio.renameSample(id, s.id, 'swoosh', user);
  assert.equal(await unsaved(id), true);
  await audio.renameSample(id, s.id, 'whoosh', user);
  assert.equal(await unsaved(id), false, 'back as it was saved');
  await audio.replaceSample(id, s.id, soundFile(), user);
  assert.equal(await unsaved(id), true);
  await store.saveProject(id);
  assert.equal(await unsaved(id), false);
  await audio.deleteSample(id, s.id, user);
  assert.equal(await unsaved(id), true);
  await store.saveProject(id);
  assert.equal(await unsaved(id), false);
  assert.deepEqual(audioFiles(dir), []);
  // Nothing of the files the save no longer needs is kept.
  assert.equal(fs.existsSync(path.join(dir, '.studio', 'audio', 'trash')), false);
});

test('a change to the mix alone is unsaved until saved', async () => {
  const id = 'mixonly-gggg';
  await makeProject(id);
  await store.saveProject(id);
  await audio.setDuck(id, {amount: 0.5}, user);
  assert.equal(await unsaved(id), true);
  await store.saveProject(id);
  assert.equal(await unsaved(id), false);
  await audio.addChannel(id, user);
  assert.equal(await unsaved(id), true);
  // Taken back, the project is as it was saved.
  await audio.undoMix(id, user);
  assert.equal(await unsaved(id), false);
  // A save ends what can be taken back.
  await audio.setChannel(id, 'a1', {gain: 0.5}, user);
  assert.equal(audio.undoDepth(id), 1);
  await store.saveProject(id);
  assert.equal(audio.undoDepth(id), 0);
});

test('a discard returns the mix and the stored audio to the save together', async () => {
  const id = 'sounds-hhhh';
  const dir = await makeProject(id);
  const kept = await importSound(id, 'bed', 'music');
  const {channel} = await audio.addChannel(id, user);
  const clip = (await audio.placeClip(id, channel, {sample: kept.id, start: 1}, user)).clip;
  await store.saveProject(id);
  const savedMix = await audio.readMix(id);
  const savedBytes = fs.readFileSync(path.join(dir, 'audio', 'music', 'bed.wav'));

  // Since the save: a new sample with a clip, the saved one renamed, moved, given new content
  // and its clip moved, a fader changed, a folder made.
  const added = await importSound(id, 'hit', 'sfx');
  await audio.placeClip(id, channel, {sample: added.id, start: 2}, user);
  await audio.renameSample(id, kept.id, 'bed two', user);
  await audio.moveSample(id, kept.id, 'sfx', user);
  await audio.replaceSample(id, kept.id, soundFile(), user);
  await audio.updateClip(id, clip.id, {start: 3, gain: 0.5}, user);
  await audio.setChannel(id, 'a1', {gain: 0.3}, user);
  await audio.createFolder(id, 'empty', user);
  assert.equal(await unsaved(id), true);
  assert.deepEqual(audioFiles(dir), ['audio/sfx/bed two.wav', 'audio/sfx/hit.wav']);

  assert.deepEqual(await discardProject(id), {deleted: false, files: 0, skipped: 0});
  assert.deepEqual(await audio.readMix(id), savedMix);
  assert.deepEqual(audioFiles(dir), ['audio/music/bed.wav']);
  assert.ok(fs.readFileSync(path.join(dir, 'audio', 'music', 'bed.wav')).equals(savedBytes));
  const view = await audio.listAudio(id);
  assert.deepEqual(view.samples.map((v) => [v.id, v.path, v.hash, v.uses, v.unsaved, v.missing]), [[kept.id, 'audio/music/bed.wav', kept.hash, 1, false, false]]);
  assert.deepEqual([view.folders, view.dirty, view.undo], [['music'], false, 0]);
  assert.equal(await unsaved(id), false);

  // A sample deleted since the save, with its clip, comes back with it.
  await audio.deleteSample(id, kept.id, user, {clips: 'remove'});
  assert.deepEqual([audioFiles(dir), (await audio.readMix(id)).channels[1].clips], [[], []]);
  await discardProject(id);
  assert.deepEqual(await audio.readMix(id), savedMix);
  assert.ok(fs.readFileSync(path.join(dir, 'audio', 'music', 'bed.wav')).equals(savedBytes));
  assert.equal(await unsaved(id), false);
});

test('a draft that is discarded takes its audio with it', async () => {
  const id = 'draftsound-iiii';
  const dir = await makeProject(id, {draft: true});
  const s = await importSound(id, 'hit');
  const {channel} = await audio.addChannel(id, user);
  await audio.placeClip(id, channel, {sample: s.id, start: 0}, user);
  assert.equal(audio.undoDepth(id), 2);
  assert.deepEqual(await discardProject(id), {deleted: true, files: 0, skipped: 0});
  assert.equal(fs.existsSync(dir), false);
  assert.equal(audio.undoDepth(id), 0);
});

test('Save As: the copy holds the audio as it stands, and the original returns to its save', async () => {
  const id = 'copysound-jjjj';
  const dir = await makeProject(id);
  const kept = await importSound(id, 'bed', 'music');
  const {channel} = await audio.addChannel(id, user);
  await audio.placeClip(id, channel, {sample: kept.id, start: 1}, user);
  await store.saveProject(id);
  const savedMix = await audio.readMix(id);
  // Not saved yet: one sample more, with a clip.
  const added = await importSound(id, 'hit', 'sfx');
  await audio.placeClip(id, channel, {sample: added.id, start: 2}, user);
  const working = await audio.readMix(id);

  const copy = await store.saveProjectAs(id, 'A copy with sound');
  const copyDir = store.projectDir(copy.id);
  // The copy: both samples under their ids, the mix as it stood, and all of it saved.
  assert.deepEqual(await audio.readMix(copy.id), working);
  assert.deepEqual(audioFiles(copyDir), ['audio/music/bed.wav', 'audio/sfx/hit.wav']);
  const copied = await audio.listAudio(copy.id);
  assert.deepEqual(copied.samples.map((v) => [v.id, v.path, v.hash, v.uses, v.unsaved]), [[kept.id, 'audio/music/bed.wav', kept.hash, 1, false], [added.id, 'audio/sfx/hit.wav', added.hash, 1, false]]);
  assert.deepEqual([copied.dirty, await unsaved(copy.id)], [false, false]);
  // The original: back at its save.
  assert.deepEqual(await audio.readMix(id), savedMix);
  assert.deepEqual(audioFiles(dir), ['audio/music/bed.wav']);
  assert.equal(await unsaved(id), false);

  // The two share the file of the sample both have, and neither can change it for the other:
  // new content in the copy is a new file.
  const shared = path.join('audio', 'music', 'bed.wav');
  assert.equal(fs.statSync(path.join(copyDir, shared)).ino, fs.statSync(path.join(dir, shared)).ino);
  const original = fs.readFileSync(path.join(dir, shared));
  await audio.replaceSample(copy.id, kept.id, soundFile(), user);
  assert.ok(fs.readFileSync(path.join(dir, shared)).equals(original));
  assert.ok(!fs.readFileSync(path.join(copyDir, shared)).equals(original));
  assert.equal(await unsaved(id), false);
  assert.equal(await unsaved(copy.id), true);
  // A discard in the copy brings the shared content back there.
  await discardProject(copy.id);
  assert.ok(fs.readFileSync(path.join(copyDir, shared)).equals(original));
});

test.after(() => fs.rmSync(root, {recursive: true, force: true}));
