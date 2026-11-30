// An MP4 export becoming the project's episode in the Channelverse: on both ways an export can go
// (the standard folder and a folder the creator chose), with the entries the video uses and the
// stage play it was made from, and with the export standing whatever becomes of the episode. The
// render itself is a stand-in: no test renders a video.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {EpisodeRecord, Project, SceneMeta} from '../shared/types';
import {comp, makeProject, verseSandbox, writeFile} from './fixtures/verse';
import {tinyMp4} from './helpers/video';

// The configuration is read when the server modules load, so the sandbox is set up first.
const box = verseSandbox('export-episode-test');
const appData = path.join(box.root, 'app-data');
const workspace = path.join(box.root, 'workspace');
const settingsPath = path.join(appData, 'settings.json');
fs.mkdirSync(appData, {recursive: true});
fs.mkdirSync(workspace, {recursive: true});
const settings = (extra: Record<string, unknown> = {}) => fs.writeFileSync(settingsPath, JSON.stringify({workspaceDir: workspace, ...extra}));
settings();
process.env.ENSEMBLE_APP_DATA = appData;

const {ensureHistory} = await import('../server/history');
const {registerEpisode, episodeNotice} = await import('../server/export/episode');
const {ExportFolderError, projectExportDir} = await import('../server/export/folder');
const {exportDeps, exportJob, exportSettled, startExport} = await import('../server/export/jobs');
const {episodeLinks} = await import('../server/verse/episode-links');
const {EPISODE_JSON, EPISODE_PLAY, EPISODE_POSTER, EPISODE_VIDEO, episodeDeps, episodeDetail, readEpisode} = await import('../server/verse/episodes');
const {readRegistry} = await import('../server/verse/registry');
const {syncVerse} = await import('../server/verse/sync');
const {readBase, useInProject, writeBackOnSave} = await import('../server/verse/writeback');

test.after(() => box.cleanup());

const verse = box.verse;
const root = path.join(verse, 'episodes');
const ID = 'night-shift-ab12';
const PLAIN = 'plain-video-cd34';
const dirOf = (id: string) => path.join(box.projects, id);
const scene = (title: string, imports: string) => `// @scene beat=0 title="${title}"\n${imports}export default function Scene() {\n  return null;\n}\n`;
const meta = (id: string, beat: number): SceneMeta => ({id, title: id, beat, file: `scenes/${id}.tsx`, origin: 'user', createdAt: new Date().toISOString()});
const timings = (beats: number) => JSON.stringify({audio: {file: 'voice/voice.wav', duration: beats}, beats: Array.from({length: beats}, (_, i) => ({index: i, start: i, end: i + 1, text: `beat ${i}`})), words: []});
const recordOf = (id: string): EpisodeRecord => JSON.parse(fs.readFileSync(path.join(root, id, EPISODE_JSON), 'utf8')) as EpisodeRecord;
const PLAY = {
  format: 'ensemble-stageplay',
  version: 1,
  title: 'The Night Shift',
  subtitle: null,
  by: null,
  place: 'A lamp room',
  time: 'Night',
  cast: [{name: 'Ada', key: 'ada', description: 'A keeper.', lines: 1}],
  acts: [],
  scenes: [{id: 's1', act: null, label: '1', title: null, setting: 'A lamp room.', atRise: null, time: null, onStageAtRise: [], start: 0, end: 1, events: []}],
  duration: 1,
  voices: {},
};
const SCRIPT = '# The Night Shift\n\nCAST\n@Ada — a keeper.\n\nSCENE 1\nA lamp room.\n\n@Ada{Still burning.}[She trims the wick.]\n';

// ---- what an export job does its work with
const real = {render: exportDeps.render, episode: exportDeps.episode, store: {...episodeDeps}};
/** The stand-in for the render: an MP4 in the folder the export would write to, as the real one does. */
let rendered: {projectId: string; useDefaultFolder: boolean; path: string}[] = [];
/** Counts every render, so no two exports are the same bytes. */
let renders = 0;
let renderFails: string | null = null;
let renderBytes: ((file: string) => void) | null = null;
const fakeRender: typeof exportDeps.render = async (projectId, hooks = {}, opts = {}) => {
  hooks.onStage?.('rendering');
  hooks.onProgress?.(1);
  if (renderFails) throw new Error(renderFails);
  const file = path.join(await projectExportDir(projectId, {useDefault: opts.useDefaultFolder}), 'video.mp4');
  if (renderBytes) renderBytes(file);
  else tinyMp4(file, {seconds: 1, colour: `0x${(0x202020 + (renders++ % 12) * 0x101010).toString(16)}`});
  rendered.push({projectId, useDefaultFolder: !!opts.useDefaultFolder, path: file});
  return {path: file, warnings: []} as Awaited<ReturnType<typeof exportDeps.render>>;
};
/** What the creator is told, and the outcome of each episode, in the order they happened. */
let told: [string, string, string][] = [];
let changed = 0;
let outcomes: (Awaited<ReturnType<typeof registerEpisode>> & {jobStillRunning: boolean})[] = [];
episodeNotice.toProject = (id, level, text) => void told.push([id, level, text]);
episodeNotice.changed = async () => void changed++;
test.beforeEach(() => {
  rendered = [];
  renderFails = null;
  renderBytes = null;
  told = [];
  changed = 0;
  outcomes = [];
  Object.assign(episodeDeps, real.store);
  exportDeps.render = fakeRender;
  exportDeps.episode = async (projectId, exported, trace) => {
    // The export is over by the time its episode is stored.
    const jobStillRunning = exportJob(projectId) !== null;
    const out = await real.episode(projectId, exported, trace);
    outcomes.push({...out, jobStillRunning});
    return out;
  };
  settings();
});
const exportNow = async (id: string, opts: {useDefaultFolder?: boolean} = {}) => {
  const job = await startExport(id, opts);
  assert.equal(typeof job.startedAt, 'string');
  await exportSettled(id);
  assert.equal(exportJob(id), null);
  return rendered.at(-1)?.path ?? null;
};

/** The errors the server writes while `fn` runs (the tests run with only errors logged). Only
 * the server's own lines are held back: the test runner reports through the same streams. */
const captured = async (fn: () => Promise<unknown>): Promise<Record<string, unknown>[]> => {
  const parsed: Record<string, unknown>[] = [];
  const streams = [process.stderr, process.stdout] as const;
  const writes = streams.map((s) => s.write);
  streams.forEach((s, i) => {
    s.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      if (typeof chunk !== 'string' || !chunk.startsWith('{"timestamp"')) return (writes[i] as (...a: unknown[]) => boolean).call(s, chunk, ...rest);
      for (const l of chunk.split('\n')) if (l) parsed.push(JSON.parse(l) as Record<string, unknown>);
      return true;
    }) as typeof s.write;
  });
  try {
    await fn();
  } finally {
    streams.forEach((s, i) => (s.write = writes[i]));
  }
  return parsed;
};

// ---------------------------------------------------------------- the world the videos are made in

// The Channelverse holds a desk, a lamp and a kettle.
box.write('shared/cast/desk.tsx', comp('Desk'));
box.write('shared/cast/lamp.tsx', comp('Lamp'));
box.write('shared/cast/kettle.tsx', comp('Kettle'));
await syncVerse('test');

// A video with three scenes, two of them placed. It took the desk, the lamp and the kettle from
// the Channelverse and made a stool, which a Save gave; the crate it made since is its own still.
//   s01 (placed)      draws the desk and the stool
//   s02 (placed)      draws the crate, and the stool again through a file of its own
//   s03 (not placed)  draws the lamp
// Nothing draws the kettle.
makeProject(box.projects, ID, {}, {
  name: 'The Night Shift',
  fps: 30,
  audio: {file: 'voice/voice.wav', original: 'take.wav', duration: 3},
  scenes: [meta('s01', 0), meta('s02', 1), meta('s03', 2)],
  timeline: {slots: [{beat: 0, sceneId: 's01'}, {beat: 1, sceneId: 's02'}, {beat: 2, sceneId: null}]},
} as Partial<Project>);
await ensureHistory(dirOf(ID));
for (const id of ['desk', 'lamp', 'kettle']) await useInProject(ID, id);
writeFile(dirOf(ID), 'shared/cast/stool.tsx', comp('Stool'));
await writeBackOnSave(ID, 'save');
writeFile(dirOf(ID), 'shared/cast/crate.tsx', comp('Crate'));
writeFile(dirOf(ID), 'shared/corner.tsx', "import {Stool} from './cast/stool';\nexport const Corner = () => Stool({});\n");
writeFile(dirOf(ID), 'scenes/s01.tsx', scene('one', "import {Desk} from '../shared/cast/desk';\nimport {Stool} from '../shared/cast/stool';\n"));
writeFile(dirOf(ID), 'scenes/s02.tsx', scene('two', "import {Crate} from '../shared/cast/crate';\nimport {Corner} from '../shared/corner';\n"));
writeFile(dirOf(ID), 'scenes/s03.tsx', scene('three', "import {Lamp} from '../shared/cast/lamp';\n"));
writeFile(dirOf(ID), 'voice/timings.json', timings(3));

// ---------------------------------------------------------------- the entries a video uses

test('the entries a video uses are the Channelverse\'s that its placed scenes draw', () => {
  const base = readBase(dirOf(ID));
  assert.deepEqual([[...base.reused].sort(), [...base.shared].sort()], [['desk', 'kettle', 'lamp'], ['desk', 'kettle', 'lamp', 'stool']], 'what the project holds in common with the Channelverse');
  assert.deepEqual(readRegistry(verse).entries.map((e) => e.id), ['desk', 'kettle', 'lamp', 'stool']);

  const links = episodeLinks(dirOf(ID), ['s01', 's02']);
  // Not the lamp (its scene is not placed), not the kettle (nothing draws it), not the crate
  // (the Channelverse does not have it yet).
  assert.deepEqual(links.map((l) => [l.id, l.origin, l.category, l.stack, l.form]), [
    ['desk', 'taken', 'props', 'math', 'member'],
    ['stool', 'given', 'props', 'math', 'member'],
  ]);
  for (const l of links) {
    assert.match(l.version, /^[0-9a-f]{64}$/, l.id);
    assert.equal(l.version, readRegistry(verse).entries.find((e) => e.id === l.id)!.version, `${l.id}: the version the video drew is the Channelverse's`);
    assert.equal(l.description, readRegistry(verse).entries.find((e) => e.id === l.id)!.description, l.id);
  }
  // A scene reaches an entry through any file between them.
  assert.deepEqual(episodeLinks(dirOf(ID), ['s02']).map((l) => l.id), ['stool']);
  assert.deepEqual(episodeLinks(dirOf(ID), ['s03']).map((l) => l.id), ['lamp']);
  assert.deepEqual(episodeLinks(dirOf(ID), ['s01', 's02', 's03']).map((l) => l.id), ['desk', 'lamp', 'stool']);
  // Nothing placed, or a video that shares nothing: no links.
  assert.deepEqual(episodeLinks(dirOf(ID), []), []);
  makeProject(box.projects, PLAIN, {'scenes/s01.tsx': scene('one', ''), 'voice/timings.json': timings(1)}, {name: 'Plain', audio: {file: 'voice/voice.wav', original: 'take.wav', duration: 1}, scenes: [meta('s01', 0)], timeline: {slots: [{beat: 0, sceneId: 's01'}]}} as Partial<Project>);
  assert.deepEqual(episodeLinks(dirOf(PLAIN), ['s01']), []);
});

// ---------------------------------------------------------------- both ways an export can go

test('an export to the standard folder becomes the project\'s episode, after the export itself is over', async () => {
  const mp4 = (await exportNow(ID))!;
  assert.equal(mp4, path.join(fs.realpathSync(workspace), 'exports', 'video', ID, 'video.mp4'));
  assert.deepEqual(outcomes, [{ok: true, replaced: false, jobStillRunning: false}]);
  assert.deepEqual(fs.readdirSync(path.join(root, ID)).sort(), [EPISODE_JSON, EPISODE_POSTER, EPISODE_VIDEO].sort());
  assert.ok(fs.readFileSync(path.join(root, ID, EPISODE_VIDEO)).equals(fs.readFileSync(mp4)), 'the episode\'s video is the export');
  const record = recordOf(ID);
  assert.deepEqual([record.projectId, record.title, record.exportPath, record.play], [ID, 'The Night Shift', mp4, null]);
  // What the file is, read from the file and not from the project (which is 1920×1080 at 30).
  assert.deepEqual(record.video, {file: EPISODE_VIDEO, bytes: fs.statSync(mp4).size, duration: 1, width: 64, height: 36, fps: 10});
  assert.deepEqual(record.links.map((l) => [l.id, l.origin]), [['desk', 'taken'], ['stool', 'given']]);
  assert.deepEqual(told, [[ID, 'info', 'The video is now an episode in the Channelverse.']]);
  assert.equal(changed, 1, 'the open Channelverse tabs are sent the new list');
});

test('an export to a folder the creator chose becomes the episode just the same, replacing the earlier one', async () => {
  const custom = path.join(box.root, 'my videos');
  fs.mkdirSync(custom);
  settings({exports: {videoDir: custom}});
  const before = recordOf(ID);
  const mp4 = (await exportNow(ID))!;
  assert.equal(mp4, path.join(fs.realpathSync(custom), ID, 'video.mp4'));
  assert.deepEqual(outcomes, [{ok: true, replaced: true, jobStillRunning: false}]);
  const record = recordOf(ID);
  assert.equal(record.exportPath, mp4);
  assert.notEqual(record.exportedAt, undefined);
  assert.ok(Date.parse(record.exportedAt) >= Date.parse(before.exportedAt));
  assert.ok(fs.readFileSync(path.join(root, ID, EPISODE_VIDEO)).equals(fs.readFileSync(mp4)));
  assert.ok(!fs.readFileSync(mp4).equals(fs.readFileSync(before.exportPath)), 'the two exports differ, and the earlier MP4 is still where it was written');
  assert.deepEqual(fs.readdirSync(root), [ID], 'one episode per project');
  assert.deepEqual(told, [[ID, 'info', "The video replaced this project's episode in the Channelverse."]]);

  // The chosen folder is gone: nothing starts, and no episode is touched.
  fs.rmSync(custom, {recursive: true});
  await assert.rejects(startExport(ID), (e: unknown) => e instanceof ExportFolderError);
  await exportSettled(ID);
  assert.equal(rendered.length, 1);
  assert.deepEqual(recordOf(ID), record);
  // "The standard folder this once" is an export like any other.
  const fallback = (await exportNow(ID, {useDefaultFolder: true}))!;
  assert.equal(fallback, path.join(fs.realpathSync(workspace), 'exports', 'video', ID, 'video.mp4'));
  assert.equal(recordOf(ID).exportPath, fallback);
  assert.deepEqual(outcomes.map((o) => [o.ok, o.ok && o.replaced]), [[true, true], [true, true]]);
});

// ---------------------------------------------------------------- the stage play

test('a video made from a stage play keeps the play\'s script in its episode; without the text it links the play alone', async () => {
  // Handed over with the play and without its script.
  fs.writeFileSync(path.join(dirOf(ID), 'stageplay.json'), JSON.stringify(PLAY));
  await exportNow(ID);
  assert.deepEqual(recordOf(ID).play, {title: 'The Night Shift', script: null});
  assert.equal(fs.existsSync(path.join(root, ID, EPISODE_PLAY)), false);
  assert.deepEqual(episodeDetail(ID).episode.play, {title: 'The Night Shift', script: false});
  assert.equal(episodeDetail(ID).script, null);

  // With the script.
  fs.writeFileSync(path.join(dirOf(ID), 'stageplay.md'), SCRIPT);
  await exportNow(ID);
  assert.deepEqual(recordOf(ID).play, {title: 'The Night Shift', script: EPISODE_PLAY});
  assert.equal(fs.readFileSync(path.join(root, ID, EPISODE_PLAY), 'utf8'), SCRIPT);
  assert.equal(episodeDetail(ID).script, SCRIPT);
  // The episode's copy is its own: the project's script changing later does not change it.
  fs.writeFileSync(path.join(dirOf(ID), 'stageplay.md'), `${SCRIPT}\n@Ada{One more line.}\n`);
  assert.equal(episodeDetail(ID).script, SCRIPT);

  // A script without a play is nothing: the project was not made from one.
  fs.rmSync(path.join(dirOf(ID), 'stageplay.json'));
  await exportNow(ID);
  assert.equal(recordOf(ID).play, null);
  assert.equal(fs.existsSync(path.join(root, ID, EPISODE_PLAY)), false);
  fs.rmSync(path.join(dirOf(ID), 'stageplay.md'));

  // A video made from an ordinary script.
  await exportNow(PLAIN);
  assert.deepEqual([recordOf(PLAIN).play, recordOf(PLAIN).links, recordOf(PLAIN).title], [null, [], 'Plain']);
});

// ---------------------------------------------------------------- the export stands

test('an episode that cannot be stored does not fail the export: the MP4 is there, the creator is told, the earlier episode stays', async () => {
  const before = recordOf(ID);
  const beforeVideo = fs.readFileSync(path.join(root, ID, EPISODE_VIDEO));
  episodeDeps.clone = async () => {
    throw Object.assign(new Error('not supported'), {code: 'ENOTSUP'});
  };
  episodeDeps.copy = async () => {
    throw Object.assign(new Error('ENOSPC: no space left on device'), {code: 'ENOSPC'});
  };
  let mp4: string | null = null;
  const lines = await captured(async () => {
    mp4 = await exportNow(ID);
  });
  // The export: finished, where it should be, and over before the episode was tried.
  assert.ok(mp4 && fs.statSync(mp4).size > 0);
  assert.equal(outcomes.length, 1);
  assert.deepEqual([outcomes[0].ok, outcomes[0].jobStillRunning], [false, false]);
  assert.match((outcomes[0] as {error: string}).error, /no space left on device/);
  assert.equal(lines.filter((l) => l.context === 'export.job' && l.level === 'error').length, 0, 'the export itself did not fail');
  // The episode: the earlier one, whole, and nothing half-written beside it.
  assert.deepEqual(recordOf(ID), before);
  assert.ok(fs.readFileSync(path.join(root, ID, EPISODE_VIDEO)).equals(beforeVideo));
  assert.deepEqual(fs.readdirSync(root).sort(), [ID, PLAIN].sort());
  // Said plainly, and on record.
  assert.equal(told.length, 1);
  assert.deepEqual(told[0].slice(0, 2), [ID, 'warn']);
  assert.match(told[0][2], /^The MP4 was exported, but it could not be added to the Channelverse's episodes: .*no space left on device.*\. Export again to retry\.$/);
  const error = lines.find((l) => l.context === 'export.episode' && l.level === 'error')!;
  assert.equal(error.message, 'the export succeeded but could not be stored as an episode of the Channelverse');
  assert.deepEqual([error.projectId, error.exported], [ID, mp4]);
  assert.equal(typeof error.stack, 'string');
  assert.equal(changed, 0);

  // Not enough room for a copy says how much is missing.
  episodeDeps.copy = real.store.copy;
  episodeDeps.freeBytes = () => 1024;
  told = [];
  await captured(() => exportNow(ID));
  assert.match(told[0][2], /could not be added to the Channelverse's episodes: there is not enough free space for it/);
  assert.deepEqual(recordOf(ID), before);

  // Exporting again once the trouble is gone stores it.
  Object.assign(episodeDeps, real.store);
  await exportNow(ID);
  assert.equal(outcomes.at(-1)!.ok, true);
  assert.notDeepEqual(recordOf(ID), before);
});

test('whatever the episode step does, the job ends: a step that throws is logged and the next export starts', async () => {
  exportDeps.episode = async () => {
    throw new Error('the episode step itself broke');
  };
  const lines = await captured(() => exportNow(ID));
  assert.equal(lines.filter((l) => l.message === 'the export job ended with an error of its own').length, 1);
  assert.equal(exportJob(ID), null);
  // registerEpisode itself never throws, even for a project that is not there.
  let out: Awaited<ReturnType<typeof registerEpisode>> | null = null;
  await captured(async () => {
    out = await registerEpisode('never-made-zz99', path.join(box.root, 'nothing.mp4'), 'test');
  });
  assert.equal(out!.ok, false);
  assert.equal(readEpisode('never-made-zz99'), null);
  // And one whose way of telling the creator fails still answers.
  episodeNotice.toProject = () => {
    throw new Error('no socket');
  };
  await captured(async () => {
    out = await registerEpisode('never-made-zz99', path.join(box.root, 'nothing.mp4'), 'test');
  });
  assert.equal(out!.ok, false);
  episodeNotice.toProject = (id, level, text) => void told.push([id, level, text]);
});

test('an export that fails makes no episode and leaves the earlier one', async () => {
  const before = recordOf(ID);
  renderFails = 'the render ran out of memory';
  let episodeAsked = 0;
  const inner = exportDeps.episode;
  exportDeps.episode = async (...a) => {
    episodeAsked++;
    return inner(...a);
  };
  const lines = await captured(() => exportNow(ID));
  assert.equal(lines.filter((l) => l.context === 'export.job' && l.message === 'export failed').length, 1);
  assert.equal(episodeAsked, 0);
  assert.deepEqual(told, []);
  assert.deepEqual(recordOf(ID), before);
});

test('a file that cannot be probed is stored with the project\'s own format, and without a poster', async () => {
  // Not a video at all: the store still keeps what was exported.
  renderBytes = (file) => {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, 'not really an mp4');
  };
  await captured(() => exportNow(ID));
  assert.equal(outcomes.at(-1)!.ok, true);
  const record = recordOf(ID);
  // The length is the scenes channel's: the three beats and what the timeline adds after the last.
  assert.deepEqual({...record.video, duration: Math.floor(record.video.duration)}, {file: EPISODE_VIDEO, bytes: 17, duration: 3, width: 1920, height: 1080, fps: 30});
  assert.equal(record.poster, null);
  assert.equal(fs.readFileSync(path.join(root, ID, EPISODE_VIDEO), 'utf8'), 'not really an mp4');
});
