// A replaced voiceover and the save model: the previous voiceover, its timings and narration are
// kept until the next Save, so the replacement can be discarded; Save keeps the new one; neither
// is possible while a replacement is at work; and a replacement that a previous run of the
// application left unfinished is put into a state the creator can continue or discard from.
//
// No test asks for a project view or starts the render queue: nothing is rendered or encoded.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {RevoicePhase, RevoiceState} from '../shared/revoice';
import type {Project} from '../shared/types';

// CONFIG reads the projects folder at import time, so it is set before the modules load.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-revoice-save-'));
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
const snapshot = await import('../server/revoice/snapshot');
const store = await import('../server/projects/store');
const {ensureHistory, record} = await import('../server/history');
const {bus} = await import('../server/events');

test.after(() => fs.rmSync(root, {recursive: true, force: true}));

// ---------------------------------------------------------------- a project and a replacement

/** Where a recording came from, in the shape the project record keeps it. */
const sourceOf = (file: string) => ({rekordId: 'rk-0123456789abcdef', rekordName: 'Episode', export: file}) as unknown as NonNullable<Project['source']>;

const SCENE = (title: string, beat: number) => `// @scene beat=${beat} title="${title}"\nexport default function S() {\n  return null;\n}\n`;

/** Everything of a project a voiceover replacement can touch, as text. */
const FILES = {
  'assets/voiceover.wav': 'previous voiceover',
  'assets/original.wav': 'previous recording as it arrived',
  'voice/timings.json': '{"timings": "previous"}\n',
  'voice/timings.whisper.json': '{"transcript": "previous"}\n',
  'SCRIPT.md': '# Script\n\nPrevious narration.\n',
  'plan.json': '{"plan": "previous"}\n',
  '.studio/build/state.json': '{"sessions": {"s01": "previous"}}\n',
  'renders/s01-aaaaaaaa.mp4': 'clip of scene one',
  'renders/s02-bbbbbbbb.mp4': 'clip of scene two',
  'scenes/s01.tsx': SCENE('One', 0),
  'scenes/s02.tsx': SCENE('Two', 1),
};
const STAGED = {
  'voiceover.wav': 'new voiceover',
  'incoming.m4a': 'new recording as it arrived',
  'timings.json': '{"timings": "new"}\n',
  'timings.whisper.json': '{"transcript": "new"}\n',
  'SCRIPT.md': '# Script\n\nNew narration.\n',
  'plan.json': '{"plan": "new"}\n',
};

const write = (dir: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), {recursive: true});
  fs.writeFileSync(path.join(dir, rel), text);
};
const read = (dir: string, rel: string): string | null => (fs.existsSync(path.join(dir, rel)) ? fs.readFileSync(path.join(dir, rel), 'utf8') : null);
const contents = (dir: string) => Object.fromEntries([...Object.keys(FILES), 'assets/original.m4a'].map((rel) => [rel, read(dir, rel)]));
const PREVIOUS = {...FILES, 'assets/original.m4a': null};
const revoiceFolder = (dir: string) => path.join(dir, '.studio', 'revoice');

let hour = 0;
/** A saved project with nothing unsaved, built on a voiceover. Every file gets a time of its own
 * in the past, the timings later than the narration, so that times can be compared afterwards. */
const makeProject = async (id: string): Promise<string> => {
  const dir = path.join(root, 'projects', id);
  for (const [rel, text] of Object.entries(FILES)) write(dir, rel, text);
  const base = Date.UTC(2026, 0, 1, hour++);
  Object.keys(FILES).forEach((rel, k) => fs.utimesSync(path.join(dir, rel), new Date(base + k * 60_000), new Date(base + (rel === 'voice/timings.json' ? 3_600_000 : k * 60_000))));
  const now = new Date().toISOString();
  const project: Project = {
    version: 1,
    id,
    name: 'Working title',
    createdAt: now,
    updatedAt: now,
    fps: 30,
    width: 1920,
    height: 1080,
    audio: {file: 'assets/voiceover.wav', original: 'assets/original.wav', duration: 7},
    brief: '',
    mode: 'quantitative',
    build: {state: 'done'},
    scenes: [
      {id: 's01', title: 'One', beat: 0, file: 'scenes/s01.tsx', origin: 'build', createdAt: now},
      {id: 's02', title: 'Two', beat: 1, file: 'scenes/s02.tsx', origin: 'build', createdAt: now},
    ],
    timeline: {slots: [{beat: 0, sceneId: 's01'}, {beat: 1, sceneId: 's02'}]},
    agent: {sessionId: null, sessionStartedAt: null},
    exports: {},
    source: sourceOf('/exports/episode-1.wav'),
  };
  write(dir, 'project.json', JSON.stringify(project, null, 2));
  await ensureHistory(dir);
  await store.saveProject(id);
  assert.equal(await unsaved(id), false, 'the project starts saved');
  return dir;
};
const unsaved = async (id: string) => store.hasUnsaved(await store.loadProject(id));
const mtime = (dir: string, rel: string) => fs.statSync(path.join(dir, rel)).mtimeMs;

const stateOf = (phase: RevoicePhase, extra: Partial<RevoiceState> = {}): RevoiceState => ({
  id: 'revoice-test',
  phase,
  stage: 'diff',
  outcome: null,
  beats: [],
  changed: 0,
  retimed: 0,
  total: 2,
  ask: null,
  progress: {},
  snapshot: false,
  export: '/exports/episode-2.wav',
  rekordId: 'rk-0123456789abcdef',
  rekordName: 'Episode',
  startedAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  costUsd: 0,
  entries: [],
  ...extra,
});

/** The job's first half: the build is marked as a running replacement and the new recording is staged. */
const stage = async (id: string, dir: string, names: (keyof typeof STAGED)[] = Object.keys(STAGED) as (keyof typeof STAGED)[]) => {
  await store.updateProject(id, (p) => {
    p.build = {state: 'running', kind: 'revoice', stage: 'diff'};
  });
  snapshot.writeState(dir, stateOf('analysing'));
  for (const name of names) write(snapshot.stagingDir(dir), name, STAGED[name]);
};

/** The job's second half for a replacement that reworded scene one: the swap, the scene written
 * again and placed, and the job finished. */
const replaceChanged = async (id: string, dir: string, finish: RevoicePhase = 'done') => {
  await stage(id, dir);
  await snapshot.swapIn(id, {outcome: 'changed', duration: 7.6, source: sourceOf('/exports/episode-2.wav')});
  snapshot.updateState(dir, (s) => {
    s.phase = 'agents';
    s.outcome = 'changed';
    s.changed = 1;
  });
  write(dir, 'scenes/s01.tsx', SCENE('One, said differently', 0));
  write(dir, '.studio/build/state.json', '{"sessions": {}}\n');
  // The reworded scene renders under a new key; its old clip is dropped as the queue does.
  fs.rmSync(path.join(dir, 'renders/s01-aaaaaaaa.mp4'));
  write(dir, 'renders/s01-cccccccc.mp4', 'clip of the reworded scene one');
  const entry = await record(dir, 'revoice: rebuilt s01');
  await store.updateProject(id, (p) => {
    p.timeline.slots = [{beat: 0, sceneId: 's01'}, {beat: 1, sceneId: 's01'}];
    if (finish !== 'agents') p.build = {state: 'done', kind: 'revoice'};
  });
  snapshot.updateState(dir, (s) => {
    s.phase = finish;
    s.entries = entry === null ? [] : [entry];
  });
};

const NEW = {
  ...FILES,
  'assets/voiceover.wav': STAGED['voiceover.wav'],
  'assets/original.wav': null,
  'assets/original.m4a': STAGED['incoming.m4a'],
  'voice/timings.json': STAGED['timings.json'],
  'voice/timings.whisper.json': STAGED['timings.whisper.json'],
  'SCRIPT.md': STAGED['SCRIPT.md'],
  'plan.json': STAGED['plan.json'],
};

// ---------------------------------------------------------------- the record of a replacement

test('the state of a replacement is stored whole, read back, and shown without what only the server needs', async () => {
  const id = 'rv-state-aaaa';
  const dir = await makeProject(id);
  assert.equal(snapshot.readState(dir), null);
  assert.equal(snapshot.revoiceView(dir), null);
  assert.equal(snapshot.revoiceActive(dir), false);
  assert.equal(snapshot.updateState(dir, () => {}), null);

  const written = snapshot.writeState(dir, stateOf('analysing', {error: 'x'}));
  assert.notEqual(written.updatedAt, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(snapshot.readState(dir), written);
  assert.deepEqual(fs.readdirSync(revoiceFolder(dir)), ['state.json'], 'nothing temporary is left beside the state');
  assert.deepEqual(snapshot.revoiceView(dir), {id: 'revoice-test', phase: 'analysing', stage: 'diff', outcome: null, beats: [], changed: 0, retimed: 0, total: 2, ask: null, progress: {}, error: 'x', snapshot: false});

  const next = snapshot.updateState(dir, (s) => {
    s.phase = 'asking';
    s.stage = 'align';
    delete s.error;
  });
  assert.equal(next?.phase, 'asking');
  assert.equal(snapshot.readState(dir)?.stage, 'align');
  assert.equal('error' in (snapshot.revoiceView(dir) ?? {}), false);
  // What was read is not changed by changing what was returned.
  written.beats.push({} as never);
  assert.deepEqual(snapshot.readState(dir)?.beats, []);

  for (const phase of ['analysing', 'asking', 'swapped', 'agents'] as const) {
    snapshot.writeState(dir, stateOf(phase));
    assert.equal(snapshot.revoiceActive(dir), true, phase);
  }
  for (const phase of ['done', 'failed'] as const) {
    snapshot.writeState(dir, stateOf(phase));
    assert.equal(snapshot.revoiceActive(dir), false, phase);
  }
});

test('a record that cannot be read is treated as absent, and one changed behind the module is read again', async () => {
  const id = 'rv-state-bbbb';
  const dir = await makeProject(id);
  snapshot.writeState(dir, stateOf('agents'));
  assert.equal(snapshot.revoiceActive(dir), true);
  const file = path.join(revoiceFolder(dir), 'state.json');
  fs.writeFileSync(file, '{"id": "revoice-test", "phase": "nonsense"}');
  assert.equal(snapshot.readState(dir), null);
  assert.equal(snapshot.revoiceActive(dir), false);
  fs.writeFileSync(file, 'not json at all');
  assert.equal(snapshot.revoiceView(dir), null);
  fs.writeFileSync(file, JSON.stringify(stateOf('done', {changed: 4})));
  assert.equal(snapshot.readState(dir)?.changed, 4);
  await snapshot.clearRevoice(dir);
  assert.equal(snapshot.readState(dir), null);
  assert.equal(fs.existsSync(revoiceFolder(dir)), false);
});

// ---------------------------------------------------------------- the swap

test('the swap sets the previous voiceover aside, then puts the staged one in place', async () => {
  const id = 'rv-swap-aaaa';
  const dir = await makeProject(id);
  // A time that is not a whole millisecond, as files written by a build have.
  const fine = (Date.UTC(2026, 0, 2) + 0.375) / 1000;
  fs.utimesSync(path.join(dir, 'voice/timings.json'), fine, fine);
  const before = {timings: mtime(dir, 'voice/timings.json'), script: mtime(dir, 'SCRIPT.md')};
  await stage(id, dir);
  assert.equal(snapshot.hasSnapshot(dir), false);

  const out = await snapshot.swapIn(id, {outcome: 'changed', duration: 7.6, source: sourceOf('/exports/episode-2.wav')});
  assert.deepEqual(out.moved, ['assets/voiceover.wav', 'assets/original.m4a', 'voice/timings.whisper.json', 'voice/timings.json', 'SCRIPT.md', 'plan.json']);
  assert.deepEqual(out.removed, ['assets/original.wav']);
  assert.deepEqual(contents(dir), NEW);
  assert.equal(snapshot.hasSnapshot(dir), true);
  assert.equal(snapshot.revoiceView(dir)?.snapshot, true);
  assert.deepEqual(fs.readdirSync(snapshot.stagingDir(dir)), [], 'everything staged was used');

  const project = await store.loadProject(id);
  assert.deepEqual(project.audio, {file: 'assets/voiceover.wav', original: 'assets/original.m4a', duration: 7.6});
  assert.deepEqual(project.source, sourceOf('/exports/episode-2.wav'));

  // What was set aside: every file the swap touched, the build's memory, every clip.
  const manifest = JSON.parse(fs.readFileSync(path.join(revoiceFolder(dir), 'prev', 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.files.sort(), ['.studio/build/state.json', 'SCRIPT.md', 'assets/original.wav', 'assets/voiceover.wav', 'plan.json', 'voice/timings.json', 'voice/timings.whisper.json']);
  assert.deepEqual(manifest.absent, ['assets/original.m4a']);
  assert.deepEqual(manifest.clips, ['renders/s01-aaaaaaaa.mp4', 'renders/s02-bbbbbbbb.mp4']);
  assert.deepEqual(manifest.audio, {file: 'assets/voiceover.wav', original: 'assets/original.wav', duration: 7});
  assert.deepEqual(manifest.source, sourceOf('/exports/episode-1.wav'));
  assert.equal(manifest.savedEntry, project.savedEntry);
  const kept = (rel: string) => path.join(revoiceFolder(dir), 'prev', 'files', rel);
  for (const rel of manifest.files) assert.equal(fs.readFileSync(kept(rel), 'utf8'), FILES[rel as keyof typeof FILES], rel);
  assert.ok(Math.abs(fs.statSync(kept('voice/timings.json')).mtimeMs - before.timings) < 0.002, 'a kept file keeps its time, to less than a millisecond');
  assert.notEqual(before.timings % 1, 0);
  assert.equal(fs.statSync(kept('SCRIPT.md')).mtimeMs, before.script);
  // Clips share their storage with the kept copy; nothing large is duplicated.
  assert.equal(fs.statSync(kept('renders/s02-bbbbbbbb.mp4')).ino, fs.statSync(path.join(dir, 'renders/s02-bbbbbbbb.mp4')).ino);
  // The timings in place are not older than the narration they were made from.
  assert.ok(mtime(dir, 'voice/timings.json') >= mtime(dir, 'SCRIPT.md'));
});

test('a recording with the same words in the same places replaces only the audio', async () => {
  const id = 'rv-swap-bbbb';
  const dir = await makeProject(id);
  await stage(id, dir);
  const out = await snapshot.swapIn(id, {outcome: 'same', duration: 7});
  assert.deepEqual(out.moved, ['assets/voiceover.wav', 'assets/original.m4a']);
  assert.deepEqual(contents(dir), {...FILES, 'assets/voiceover.wav': STAGED['voiceover.wav'], 'assets/original.wav': null, 'assets/original.m4a': STAGED['incoming.m4a']});
  // Where the project came from stays as it was when no new origin is given.
  assert.deepEqual((await store.loadProject(id)).source, sourceOf('/exports/episode-1.wav'));
  assert.equal(await unsaved(id), true, 'no file the history follows changed, and the project still differs from its save');

  await store.updateProject(id, (p) => {
    p.build = {state: 'done', kind: 'revoice'};
  });
  snapshot.updateState(dir, (s) => {
    s.phase = 'done';
  });
  await store.discardChanges(id);
  assert.deepEqual(contents(dir), PREVIOUS);
  assert.equal(fs.existsSync(revoiceFolder(dir)), false);
  assert.equal(await unsaved(id), false);
});

test('a swap that cannot start leaves the project untouched; one that fails half way puts everything back', async () => {
  const id = 'rv-swap-cccc';
  const dir = await makeProject(id);
  const record0 = fs.readFileSync(path.join(dir, 'project.json'), 'utf8');

  // Nothing staged, then timings missing for a recording whose words moved.
  snapshot.writeState(dir, stateOf('analysing'));
  await assert.rejects(snapshot.swapIn(id, {outcome: 'changed', duration: 7.6}), /no new voiceover is staged/);
  write(snapshot.stagingDir(dir), 'voiceover.wav', STAGED['voiceover.wav']);
  await assert.rejects(snapshot.swapIn(id, {outcome: 'retimed', duration: 7.6}), /has no timings.whisper.json/);
  assert.equal(snapshot.hasSnapshot(dir), false);
  assert.deepEqual(contents(dir), PREVIOUS);
  assert.equal(fs.readFileSync(path.join(dir, 'project.json'), 'utf8'), record0);

  // The plan cannot be moved into place (it is staged as a folder): four files are already in.
  for (const name of ['incoming.m4a', 'timings.json', 'timings.whisper.json', 'SCRIPT.md'] as const) write(snapshot.stagingDir(dir), name, STAGED[name]);
  fs.mkdirSync(path.join(snapshot.stagingDir(dir), 'plan.json'));
  await assert.rejects(snapshot.swapIn(id, {outcome: 'changed', duration: 7.6, source: sourceOf('/exports/episode-2.wav')}));
  assert.deepEqual(contents(dir), PREVIOUS);
  assert.equal(snapshot.hasSnapshot(dir), false);
  assert.equal(fs.existsSync(revoiceFolder(dir)), false, 'nothing of the failed replacement is left');
  const project = await store.loadProject(id);
  assert.deepEqual([project.audio, project.source], [{file: 'assets/voiceover.wav', original: 'assets/original.wav', duration: 7}, sourceOf('/exports/episode-1.wav')]);
});

test('a second replacement cannot set a voiceover aside while one is still kept', async () => {
  const id = 'rv-swap-dddd';
  const dir = await makeProject(id);
  await stage(id, dir);
  await snapshot.swapIn(id, {outcome: 'changed', duration: 7.6});
  write(snapshot.stagingDir(dir), 'voiceover.wav', 'a third voiceover');
  await assert.rejects(snapshot.swapIn(id, {outcome: 'same', duration: 7}), /already kept/);
  // The kept one is still the voiceover of the last save, and the project the first replacement's.
  assert.equal(fs.readFileSync(path.join(revoiceFolder(dir), 'prev', 'files', 'assets/voiceover.wav'), 'utf8'), FILES['assets/voiceover.wav']);
  assert.equal(read(dir, 'assets/voiceover.wav'), STAGED['voiceover.wav']);
});

// ---------------------------------------------------------------- Discard

test('after a replacement that only moved beats, the project is unsaved and Discard returns the previous voiceover', async () => {
  const id = 'rv-discard-aaaa';
  const dir = await makeProject(id);
  const times = Object.fromEntries(['voice/timings.json', 'voice/timings.whisper.json', 'assets/voiceover.wav'].map((rel) => [rel, mtime(dir, rel)]));
  // Only the recording and its timings are staged: the narration did not change.
  await stage(id, dir, ['voiceover.wav', 'incoming.m4a', 'timings.json', 'timings.whisper.json']);
  await snapshot.swapIn(id, {outcome: 'retimed', duration: 7.6, source: sourceOf('/exports/episode-2.wav')});
  await store.updateProject(id, (p) => {
    p.build = {state: 'done', kind: 'revoice'};
  });
  snapshot.updateState(dir, (s) => {
    s.phase = 'done';
    s.outcome = 'retimed';
  });
  assert.equal(read(dir, 'voice/timings.json'), STAGED['timings.json']);
  assert.equal(read(dir, 'SCRIPT.md'), FILES['SCRIPT.md']);
  assert.equal(await unsaved(id), true);

  const out = await store.discardChanges(id);
  assert.deepEqual(out, {files: 0, skipped: 0}, 'no file the history follows had changed');
  assert.deepEqual(contents(dir), PREVIOUS);
  for (const [rel, t] of Object.entries(times)) assert.equal(mtime(dir, rel), t, `${rel} has the time it had`);
  const project = await store.loadProject(id);
  assert.deepEqual(project.audio, {file: 'assets/voiceover.wav', original: 'assets/original.wav', duration: 7});
  assert.deepEqual(project.source, sourceOf('/exports/episode-1.wav'));
  assert.equal(fs.existsSync(revoiceFolder(dir)), false);
  assert.equal(snapshot.revoiceView(dir), null);
  assert.equal(await unsaved(id), false);
});

test('after a replacement that reworded a scene, Discard returns the voiceover, the narration, the scene, the arrangement and the clips', async () => {
  const id = 'rv-discard-bbbb';
  const dir = await makeProject(id);
  const savedTimeline = (await store.loadProject(id)).timeline;
  const times = {timings: mtime(dir, 'voice/timings.json'), script: mtime(dir, 'SCRIPT.md')};
  await replaceChanged(id, dir);
  assert.deepEqual(contents(dir), {...NEW, 'scenes/s01.tsx': SCENE('One, said differently', 0), '.studio/build/state.json': '{"sessions": {}}\n', 'renders/s01-aaaaaaaa.mp4': null});
  assert.equal(await unsaved(id), true);

  const turns: string[] = [];
  const onStart = (e: {projectId: string; label: string}) => void (e.projectId === id && turns.push(`start ${e.label}`));
  const onEnd = (e: {projectId: string; label: string; ok: boolean}) => void (e.projectId === id && turns.push(`end ${e.label} ${e.ok}`));
  bus.onEvent('agent-turn-start', onStart);
  bus.onEvent('agent-turn-end', onEnd);
  try {
    await store.discardChanges(id);
  } finally {
    bus.off('agent-turn-start', onStart);
    bus.off('agent-turn-end', onEnd);
  }
  // Renders wait while the files, the recording and the arrangement come back.
  assert.deepEqual(turns, ['start revoice', 'end revoice true']);

  assert.deepEqual(contents(dir), PREVIOUS);
  const project = await store.loadProject(id);
  assert.deepEqual(project.timeline, savedTimeline);
  assert.deepEqual(project.audio, {file: 'assets/voiceover.wav', original: 'assets/original.wav', duration: 7});
  assert.deepEqual(project.source, sourceOf('/exports/episode-1.wav'));
  // The timings are again not older than the narration: aligning is not due.
  assert.deepEqual([mtime(dir, 'voice/timings.json'), mtime(dir, 'SCRIPT.md')], [times.timings, times.script]);
  // The clip of the reworded scene that the queue had dropped is back; the newer one is the queue's to drop.
  assert.equal(read(dir, 'renders/s01-aaaaaaaa.mp4'), 'clip of scene one');
  assert.equal(fs.existsSync(revoiceFolder(dir)), false);
  assert.equal(await unsaved(id), false);

  // Nothing is left to discard: a second Discard changes nothing.
  await store.discardChanges(id);
  assert.deepEqual(contents(dir), PREVIOUS);
});

test('putting the previous voiceover back can be repeated after an interruption', async () => {
  const id = 'rv-discard-cccc';
  const dir = await makeProject(id);
  await replaceChanged(id, dir);
  // An earlier run got as far as two files.
  const kept = (rel: string) => path.join(revoiceFolder(dir), 'prev', 'files', rel);
  fs.renameSync(kept('assets/voiceover.wav'), path.join(dir, 'assets/voiceover.wav'));
  fs.renameSync(kept('voice/timings.json'), path.join(dir, 'voice/timings.json'));

  // Two calls at once are one restore.
  const [a, b] = await Promise.all([snapshot.restoreVoice(id), snapshot.restoreVoice(id)]);
  assert.deepEqual([a, b], [true, true]);
  const now = contents(dir);
  for (const rel of ['assets/voiceover.wav', 'assets/original.wav', 'assets/original.m4a', 'voice/timings.json', 'voice/timings.whisper.json', 'SCRIPT.md', 'plan.json', '.studio/build/state.json', 'renders/s01-aaaaaaaa.mp4'] as const) {
    assert.equal(now[rel], PREVIOUS[rel], rel);
  }
  assert.equal(fs.existsSync(revoiceFolder(dir)), false);
  assert.equal(await snapshot.restoreVoice(id), false, 'nothing is kept any more');
});

test('a list of kept files that points outside the project is refused', async () => {
  const id = 'rv-discard-dddd';
  const dir = await makeProject(id);
  await replaceChanged(id, dir);
  const outside = path.join(root, 'outside.txt');
  fs.writeFileSync(outside, 'not the project');
  const file = path.join(revoiceFolder(dir), 'prev', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({...manifest, absent: ['../../outside.txt']}));
  await assert.rejects(snapshot.restoreVoice(id), /is not a file of the project/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'not the project');
  fs.writeFileSync(file, 'broken');
  await assert.rejects(snapshot.restoreVoice(id), /list of kept files is unreadable/);
});

// ---------------------------------------------------------------- Save

test('Save keeps the new voiceover: what was kept is removed and Discard has nothing to return to', async () => {
  const id = 'rv-save-aaaa';
  const dir = await makeProject(id);
  await replaceChanged(id, dir);
  await store.saveProject(id);
  assert.equal(fs.existsSync(revoiceFolder(dir)), false);
  assert.equal(snapshot.hasSnapshot(dir), false);
  assert.equal(snapshot.revoiceView(dir), null);
  assert.equal(await unsaved(id), false);
  const saved = contents(dir);
  assert.equal(saved['assets/voiceover.wav'], STAGED['voiceover.wav']);

  await store.discardChanges(id);
  assert.deepEqual(contents(dir), saved);
  const project = await store.loadProject(id);
  assert.deepEqual(project.audio, {file: 'assets/voiceover.wav', original: 'assets/original.m4a', duration: 7.6});
  assert.deepEqual(project.source, sourceOf('/exports/episode-2.wav'));
});

test('Save and Save As are refused while a replacement is at work, and possible once it failed or finished', async () => {
  const id = 'rv-save-bbbb';
  const dir = await makeProject(id);
  await replaceChanged(id, dir, 'agents');
  const refused = (e: unknown) => (e as {status?: number}).status === 409 && (e as {code?: string}).code === 'revoice-running';
  for (const phase of ['analysing', 'asking', 'swapped', 'agents'] as const) {
    snapshot.updateState(dir, (s) => {
      s.phase = phase;
    });
    await assert.rejects(store.saveProject(id), refused, phase);
    await assert.rejects(store.saveProjectAs(id, 'A copy'), refused, phase);
  }
  assert.equal(snapshot.hasSnapshot(dir), true, 'a refused save removed nothing');

  // The replacement failed after the swap: saving keeps the project as it stands.
  await store.updateProject(id, (p) => {
    p.build = {state: 'done', kind: 'revoice'};
  });
  snapshot.updateState(dir, (s) => {
    s.phase = 'failed';
    s.error = 'a scene could not be written';
  });
  await store.saveProject(id);
  assert.equal(fs.existsSync(revoiceFolder(dir)), false);
  assert.equal(read(dir, 'assets/voiceover.wav'), STAGED['voiceover.wav']);
  assert.equal(await unsaved(id), false);
});

test('Save As gives the copy the new voiceover and nothing of the replacement, and returns the original to its previous one', async () => {
  const id = 'rv-save-cccc';
  const dir = await makeProject(id);
  await replaceChanged(id, dir);
  const copy = await store.saveProjectAs(id, 'With the new voiceover');
  const copyDir = store.projectDir(copy.id);

  assert.equal(fs.existsSync(revoiceFolder(copyDir)), false);
  assert.equal(snapshot.hasSnapshot(copyDir), false);
  const copied = contents(copyDir);
  for (const rel of ['assets/voiceover.wav', 'assets/original.m4a', 'voice/timings.json', 'voice/timings.whisper.json', 'SCRIPT.md', 'plan.json', 'scenes/s01.tsx'] as const) {
    assert.equal(copied[rel], {...NEW, 'scenes/s01.tsx': SCENE('One, said differently', 0)}[rel], rel);
  }
  assert.equal(copied['assets/original.wav'], null);
  assert.deepEqual((await store.loadProject(copy.id)).audio, {file: 'assets/voiceover.wav', original: 'assets/original.m4a', duration: 7.6});
  assert.equal(await unsaved(copy.id), false);

  // The original is at its last save again, and what it shares with the copy is not disturbed.
  assert.deepEqual(contents(dir), PREVIOUS);
  assert.equal(fs.existsSync(revoiceFolder(dir)), false);
  assert.deepEqual((await store.loadProject(id)).audio, {file: 'assets/voiceover.wav', original: 'assets/original.wav', duration: 7});
  assert.equal(await unsaved(id), false);
  assert.equal(read(copyDir, 'assets/voiceover.wav'), STAGED['voiceover.wav']);
});

// ---------------------------------------------------------------- Discard while a replacement is at work

test('Discard is refused while a replacement is at work; giving the replacement up returns the project to its last save', async () => {
  const id = 'rv-cancel-aaaa';
  const dir = await makeProject(id);
  await replaceChanged(id, dir, 'agents');
  assert.equal((await store.loadProject(id)).build.state, 'running');
  const during = contents(dir);
  await assert.rejects(store.discardChanges(id), (e: unknown) => (e as {status?: number}).status === 409);
  assert.deepEqual(contents(dir), during, 'a refused discard changed nothing');
  assert.equal(snapshot.hasSnapshot(dir), true);

  // The job has returned; now the replacement is given up.
  assert.equal(await snapshot.abandonRevoice(id, 'cancelled'), true);
  assert.deepEqual(contents(dir), PREVIOUS);
  const project = await store.loadProject(id);
  assert.equal(project.build.state, 'done');
  assert.deepEqual(project.timeline.slots, [{beat: 0, sceneId: 's01'}, {beat: 1, sceneId: 's02'}]);
  assert.deepEqual(project.audio, {file: 'assets/voiceover.wav', original: 'assets/original.wav', duration: 7});
  assert.equal(fs.existsSync(revoiceFolder(dir)), false);
  assert.equal(await unsaved(id), false);
});

test('giving up a replacement before its voiceover is in place only removes what was staged', async () => {
  const id = 'rv-cancel-bbbb';
  const dir = await makeProject(id);
  await stage(id, dir);
  snapshot.updateState(dir, (s) => {
    s.phase = 'asking';
  });
  const record0 = (await store.loadProject(id)).savedEntry;
  assert.equal(await snapshot.abandonRevoice(id, 'cancelled'), false);
  assert.deepEqual(contents(dir), PREVIOUS);
  assert.equal(fs.existsSync(revoiceFolder(dir)), false);
  const project = await store.loadProject(id);
  assert.deepEqual([project.build.state, project.savedEntry], ['done', record0]);
  assert.deepEqual([project.build.kind, project.build.stage], [undefined, undefined], 'the build no longer reads as a replacement');
  assert.equal(await unsaved(id), false);
});

// ---------------------------------------------------------------- start-up after an interruption

test('start-up: nothing to do for a project without a replacement, or with one that finished or failed', async () => {
  const id = 'rv-boot-aaaa';
  const dir = await makeProject(id);
  assert.equal(await snapshot.recoverRevoice(id), 'none');

  await replaceChanged(id, dir, 'done');
  const before = contents(dir);
  assert.equal(await snapshot.recoverRevoice(id), 'kept');
  assert.deepEqual(contents(dir), before);
  assert.equal(snapshot.readState(dir)?.phase, 'done');
  assert.equal(snapshot.hasSnapshot(dir), true);

  snapshot.updateState(dir, (s) => {
    s.phase = 'failed';
    s.error = 'a scene could not be written';
  });
  assert.equal(await snapshot.recoverRevoice(id), 'kept');
  assert.deepEqual([snapshot.readState(dir)?.phase, snapshot.readState(dir)?.error], ['failed', 'a scene could not be written']);
});

test('start-up: a replacement that had not touched the project is removed, and the project is free again', async () => {
  for (const [id, phase] of [['rv-boot-bbbb', 'analysing'], ['rv-boot-cccc', 'asking']] as const) {
    const dir = await makeProject(id);
    await stage(id, dir);
    snapshot.updateState(dir, (s) => {
      s.phase = phase;
    });
    assert.equal(await snapshot.recoverRevoice(id), 'cleared', phase);
    assert.equal(fs.existsSync(revoiceFolder(dir)), false);
    assert.deepEqual(contents(dir), PREVIOUS);
    assert.equal((await store.loadProject(id)).build.state, 'done');
    assert.equal(await unsaved(id), false);
  }
});

test('start-up: a replacement that stopped in the middle of the swap is undone', async () => {
  const id = 'rv-boot-dddd';
  const dir = await makeProject(id);
  await stage(id, dir);
  // The previous voiceover was set aside and three of six files were moved when the application stopped.
  await snapshot.makeSnapshot(id, {replace: ['assets/voiceover.wav', 'assets/original.m4a', 'voice/timings.whisper.json', 'voice/timings.json', 'SCRIPT.md', 'plan.json'], remove: ['assets/original.wav']});
  for (const [name, to] of [['voiceover.wav', 'assets/voiceover.wav'], ['incoming.m4a', 'assets/original.m4a'], ['SCRIPT.md', 'SCRIPT.md']] as const) fs.renameSync(path.join(snapshot.stagingDir(dir), name), path.join(dir, to));
  assert.equal(snapshot.readState(dir)?.phase, 'analysing');
  assert.equal(snapshot.hasSnapshot(dir), true);

  assert.equal(await snapshot.recoverRevoice(id), 'restored');
  assert.deepEqual(contents(dir), PREVIOUS);
  assert.equal(fs.existsSync(revoiceFolder(dir)), false);
  const project = await store.loadProject(id);
  assert.equal(project.build.state, 'done');
  assert.deepEqual(project.audio, {file: 'assets/voiceover.wav', original: 'assets/original.wav', duration: 7});
  assert.equal(await unsaved(id), false);
});

test('start-up: a replacement interrupted after the swap is marked as failed and can be discarded or saved', async () => {
  for (const [id, phase, end] of [['rv-boot-eeee', 'swapped', 'discard'], ['rv-boot-ffff', 'agents', 'save']] as const) {
    const dir = await makeProject(id);
    await replaceChanged(id, dir, 'agents');
    snapshot.updateState(dir, (s) => {
      s.phase = phase;
    });
    const during = contents(dir);

    assert.equal(await snapshot.recoverRevoice(id), 'interrupted', phase);
    assert.deepEqual(contents(dir), during, 'the files are left as the replacement had them');
    assert.deepEqual([snapshot.readState(dir)?.phase, snapshot.readState(dir)?.error], ['failed', 'interrupted — retry to continue']);
    assert.equal(snapshot.revoiceActive(dir), false);
    assert.equal(snapshot.revoiceView(dir)?.snapshot, true);
    assert.equal((await store.loadProject(id)).build.state, 'done');
    assert.equal(await unsaved(id), true);
    // Looking again changes nothing.
    assert.equal(await snapshot.recoverRevoice(id), 'kept');

    if (end === 'discard') {
      await store.discardChanges(id);
      assert.deepEqual(contents(dir), PREVIOUS);
    } else {
      await store.saveProject(id);
      assert.deepEqual(contents(dir), during);
    }
    assert.equal(fs.existsSync(revoiceFolder(dir)), false);
    assert.equal(await unsaved(id), false);
  }
});

test('start-up: leftovers without a readable record', async () => {
  // Nothing set aside: the leftovers go.
  const stray = 'rv-boot-gggg';
  const strayDir = await makeProject(stray);
  await stage(stray, strayDir);
  fs.writeFileSync(path.join(revoiceFolder(strayDir), 'state.json'), 'broken');
  assert.equal(await snapshot.recoverRevoice(stray), 'cleared');
  assert.equal(fs.existsSync(revoiceFolder(strayDir)), false);
  assert.equal((await store.loadProject(stray)).build.state, 'done');

  // A voiceover is kept: the project stays unsaved, and both ways out still work.
  const id = 'rv-boot-hhhh';
  const dir = await makeProject(id);
  await replaceChanged(id, dir, 'agents');
  fs.writeFileSync(path.join(revoiceFolder(dir), 'state.json'), 'broken');
  assert.equal(await snapshot.recoverRevoice(id), 'kept');
  assert.equal(snapshot.hasSnapshot(dir), true);
  assert.equal((await store.loadProject(id)).build.state, 'done');
  assert.equal(await unsaved(id), true);
  await store.discardChanges(id);
  assert.deepEqual(contents(dir), PREVIOUS);
  assert.equal(fs.existsSync(revoiceFolder(dir)), false);
});
