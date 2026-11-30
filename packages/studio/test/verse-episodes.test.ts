// The episodes of the Channelverse: what storing one leaves in its folder, that a later export of
// the project replaces it, that a store which fails or was interrupted leaves no half-written
// episode and never costs the one before, what an episode without a stage play (or without the
// play's script) holds, how a link to an entry that left the Channelverse is shown, deleting, and
// that the history, undo and the Channelverse's agents leave the folder alone. Then its routes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import path from 'node:path';
import test from 'node:test';
import type {EpisodeLink, EpisodeRecord, EpisodeView, Health} from '../shared/types';
import {comp, makeProject, statusOf, verseSandbox} from './fixtures/verse';
import {tinyMp4} from './helpers/video';

// The configuration is read when the server modules load, so the sandbox is set up first.
const box = verseSandbox('verse-episodes-test');
const {default: express} = await import('express');
const {CONFIG} = await import('../server/config');
const {hasUnrecorded, lastEntry, nextUndo} = await import('../server/history');
const {discardProject} = await import('../server/projects/discard');
const {apiRouter} = await import('../server/routes');
const episodes = await import('../server/verse/episodes');
const {VERSE_PROTECTED, readRegistry} = await import('../server/verse/registry');
const {syncVerse, undoVerse} = await import('../server/verse/sync');
const {EPISODE_JSON, EPISODE_PLAY, EPISODE_POSTER, EPISODE_VIDEO, SPACE_MARGIN_BYTES, deleteEpisode, episodeDeps, episodeDetail, episodeFile, episodesView, listEpisodes, parseEpisode, readEpisode, storeEpisode} = episodes;

const verse = box.verse;
const root = path.join(verse, 'episodes');
const exportsDir = path.join(box.root, 'exports');
const FIRST = path.join(exportsDir, 'first.mp4');
const SECOND = path.join(exportsDir, 'second.mp4');
const firstBytes = tinyMp4(FIRST, {seconds: 1});
const secondBytes = tinyMp4(SECOND, {seconds: 2, colour: '0x804020'});
const SCRIPT = '# The Lamp\n\nCAST\n@Ada — a tinkerer.\n\nSCENE 1\n@Ada{It works.}[She steps back.]\n';
const FORMAT = {duration: 1, width: 64, height: 36, fps: 10};
const link = (id: string, extra: Partial<EpisodeLink> = {}): EpisodeLink => ({id, category: 'props', stack: 'math', form: 'member', kind: 'prop', description: `a ${id}`, version: 'v'.repeat(64), origin: 'taken', ...extra});
const input = (projectId: string, extra: Partial<Parameters<typeof storeEpisode>[0]> = {}): Parameters<typeof storeEpisode>[0] => ({projectId, title: 'The Lamp', source: FIRST, video: FORMAT, links: [], play: null, ...extra});

const filesOf = (id: string) => fs.readdirSync(path.join(root, id)).sort();
const inRoot = () => (fs.existsSync(root) ? fs.readdirSync(root).sort() : []);
const leftovers = () => inRoot().filter((n) => n.startsWith('.'));
const recordOf = (id: string): EpisodeRecord => JSON.parse(fs.readFileSync(path.join(root, id, EPISODE_JSON), 'utf8')) as EpisodeRecord;

// What storing an episode needs of the machine, as it is and as each test bends it.
const real = {...episodeDeps};
const posterCalls: {video: string; at: number; out: string}[] = [];
/** A poster without ffmpeg: the tests that are not about the frame write a marker in its place. */
const fakePoster = async (video: string, at: number, out: string) => {
  posterCalls.push({video, at, out});
  fs.writeFileSync(out, 'poster');
};
test.beforeEach(() => {
  Object.assign(episodeDeps, real, {poster: fakePoster});
  posterCalls.length = 0;
});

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

// ---- the routes, on the real router
const app = express();
app.use('/api', apiRouter({health: () => ({ok: true, tools: {claude: false, whisper: false, ffmpeg: true}}) as Health}));
const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as AddressInfo).port;
const call = (method: string, url: string, headers: Record<string, string> = {}): Promise<{status: number; headers: http.IncomingHttpHeaders; raw: Buffer; body: Record<string, unknown> | null}> =>
  new Promise((resolve, reject) => {
    // The API answers only to the studio's own host name, whatever port the test server got.
    const req = http.request({host: '127.0.0.1', port, path: `/api${url}`, method, headers: {host: `127.0.0.1:${CONFIG.port}`, ...headers}}, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        let body: Record<string, unknown> | null = null;
        if (String(res.headers['content-type'] ?? '').includes('json')) body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        resolve({status: res.statusCode ?? 0, headers: res.headers, raw, body});
      });
    });
    req.on('error', reject);
    req.end();
  });

test.after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  box.cleanup();
});

// ---------------------------------------------------------------- storing

test('an export is stored as a folder of its own: the video, a poster, the script and a record', async () => {
  episodeDeps.poster = real.poster;
  const links = [link('lamp'), link('founder', {category: 'characters', kind: 'figure', origin: 'given'})];
  const stored = await storeEpisode(input('lamp-ab12', {links, play: {title: 'The Lamp', script: SCRIPT}, exportedAt: '2026-03-01T10:00:00.000Z'}));
  assert.equal(stored.replaced, false);
  assert.equal(stored.dir, path.join(root, 'lamp-ab12'));
  assert.deepEqual(filesOf('lamp-ab12'), [EPISODE_JSON, EPISODE_PLAY, EPISODE_POSTER, EPISODE_VIDEO].sort());
  assert.ok(fs.readFileSync(path.join(root, 'lamp-ab12', EPISODE_VIDEO)).equals(firstBytes), 'the video is the export, byte for byte');
  assert.equal(fs.readFileSync(path.join(root, 'lamp-ab12', EPISODE_PLAY), 'utf8'), SCRIPT);
  // A real frame of the video.
  const poster = fs.readFileSync(path.join(root, 'lamp-ab12', EPISODE_POSTER));
  assert.deepEqual([...poster.subarray(0, 2)], [0xff, 0xd8], 'the poster is a JPEG');
  assert.deepEqual(recordOf('lamp-ab12'), {
    version: 1,
    projectId: 'lamp-ab12',
    title: 'The Lamp',
    exportedAt: '2026-03-01T10:00:00.000Z',
    exportPath: FIRST,
    video: {file: EPISODE_VIDEO, bytes: firstBytes.length, ...FORMAT},
    poster: EPISODE_POSTER,
    links,
    play: {title: 'The Lamp', script: EPISODE_PLAY},
  });
  assert.deepEqual(readEpisode('lamp-ab12'), recordOf('lamp-ab12'));
  assert.deepEqual(leftovers(), [], 'nothing temporary is left beside it');
  assert.ok(fs.readFileSync(FIRST).equals(firstBytes), 'the export itself is untouched');
});

test('a later export of the same project replaces its episode; the old script does not stay behind', async () => {
  const before = recordOf('lamp-ab12');
  const stored = await storeEpisode(input('lamp-ab12', {source: SECOND, title: 'The Lamp, recut', video: {...FORMAT, duration: 2}, exportedAt: '2026-03-02T10:00:00.000Z'}));
  assert.equal(stored.replaced, true);
  assert.deepEqual(inRoot(), ['lamp-ab12'], 'one episode per project, and nothing else');
  assert.deepEqual(filesOf('lamp-ab12'), [EPISODE_JSON, EPISODE_POSTER, EPISODE_VIDEO].sort(), 'this export has no play, so no script');
  assert.ok(fs.readFileSync(path.join(root, 'lamp-ab12', EPISODE_VIDEO)).equals(secondBytes));
  const now = recordOf('lamp-ab12');
  assert.notDeepEqual(now, before);
  assert.deepEqual([now.title, now.exportedAt, now.exportPath, now.video.bytes, now.video.duration, now.play], ['The Lamp, recut', '2026-03-02T10:00:00.000Z', SECOND, secondBytes.length, 2, null]);
});

test('a store that is interrupted leaves no half-written episode and keeps the one before', async () => {
  const before = recordOf('lamp-ab12');
  // The copy dies half way: half the bytes are on disk when it throws.
  episodeDeps.clone = async () => {
    throw Object.assign(new Error('not supported'), {code: 'ENOTSUP'});
  };
  episodeDeps.copy = async (src, dest) => {
    fs.writeFileSync(dest, fs.readFileSync(src).subarray(0, 100));
    throw Object.assign(new Error('the disk went away'), {code: 'EIO'});
  };
  const lines = await captured(async () => {
    await assert.rejects(storeEpisode(input('lamp-ab12', {title: 'Never arrives'})), /the disk went away/);
    await assert.rejects(storeEpisode(input('brand-new-cd34')), /the disk went away/);
  });
  assert.deepEqual(inRoot(), ['lamp-ab12'], 'no folder for the project that had none, and nothing temporary');
  assert.deepEqual(recordOf('lamp-ab12'), before);
  assert.ok(fs.readFileSync(path.join(root, 'lamp-ab12', EPISODE_VIDEO)).equals(secondBytes));
  // The failure is on record, with what failed.
  const errors = lines.filter((l) => l.level === 'error' && l.context === 'episodes');
  assert.equal(errors.length, 2);
  assert.deepEqual([errors[0].id, errors[0].step, errors[0].error], ['lamp-ab12', 'video', 'the disk went away']);

  // A copy that comes out short is refused as well.
  episodeDeps.copy = async (src, dest) => fs.writeFileSync(dest, fs.readFileSync(src).subarray(0, 100));
  await assert.rejects(storeEpisode(input('lamp-ab12')), /the copy of the video is 100 bytes and the export is/);
  assert.deepEqual(inRoot(), ['lamp-ab12']);
  assert.deepEqual(recordOf('lamp-ab12'), before);

  // So is an export that is not there, or is empty.
  Object.assign(episodeDeps, real, {poster: fakePoster});
  await assert.rejects(storeEpisode(input('lamp-ab12', {source: path.join(exportsDir, 'gone.mp4')})), {code: 'ENOENT'});
  fs.writeFileSync(path.join(exportsDir, 'empty.mp4'), '');
  await assert.rejects(storeEpisode(input('lamp-ab12', {source: path.join(exportsDir, 'empty.mp4')})), /is empty/);
  assert.deepEqual(recordOf('lamp-ab12'), before);
  assert.deepEqual(inRoot(), ['lamp-ab12']);
});

test('what a run that died left behind is cleared: a half-written episode goes, one set aside for a replacement comes back', async () => {
  const dead = 999_999_999;
  // A process that died while writing a new episode, one that died between setting the old
  // episode aside and putting the new one in place, and one that died while deleting.
  fs.mkdirSync(path.join(root, `.tmp-${dead}-0a0b0c0d-new-half-ef56`));
  fs.writeFileSync(path.join(root, `.tmp-${dead}-0a0b0c0d-new-half-ef56`, EPISODE_VIDEO), 'half');
  const aside = path.join(root, `.tmp-${dead}-0a0b0c0d-old-aside-gh78`);
  fs.cpSync(path.join(root, 'lamp-ab12'), aside, {recursive: true});
  fs.writeFileSync(path.join(aside, EPISODE_JSON), JSON.stringify({...recordOf('lamp-ab12'), projectId: 'aside-gh78', title: 'Set aside'}));
  // The same for an episode whose replacement did arrive: the copy set aside is the old one.
  fs.cpSync(path.join(root, 'lamp-ab12'), path.join(root, `.tmp-${dead}-0a0b0c0d-old-lamp-ab12`), {recursive: true});
  fs.mkdirSync(path.join(root, `.tmp-${dead}-0a0b0c0d-del-gone-ij90`));
  // A writer that is alive is left alone, and so is anything that is not ours.
  const alive = `.tmp-${process.ppid}-0a0b0c0d-new-busy-kl12`;
  fs.mkdirSync(path.join(root, alive));
  fs.writeFileSync(path.join(root, '.notes'), 'mine');

  await storeEpisode(input('fresh-mn34'));
  assert.deepEqual(inRoot(), ['.notes', alive, 'aside-gh78', 'fresh-mn34', 'lamp-ab12'].sort());
  assert.equal(readEpisode('aside-gh78')?.title, 'Set aside');
  assert.equal(recordOf('lamp-ab12').title, 'The Lamp, recut', 'the episode that is in place is not replaced by the one set aside');
  fs.rmSync(path.join(root, alive), {recursive: true});
  fs.rmSync(path.join(root, '.notes'));
  assert.equal(await deleteEpisode('aside-gh78'), true);
  assert.equal(await deleteEpisode('fresh-mn34'), true);
});

test('the video shares the export\'s blocks where the filesystem can; a plain copy needs the space, and says so when there is none', async () => {
  // A filesystem that can: no bytes are written, so the free space is never asked about.
  episodeDeps.clone = async (src, dest) => fs.copyFileSync(src, dest);
  episodeDeps.copy = async () => assert.fail('a video that shares its blocks is not copied');
  episodeDeps.freeBytes = () => assert.fail('the free space matters to a copy only');
  const shared = await storeEpisode(input('space-op56'));
  assert.equal(shared.reflink, true);

  // One that cannot: the copy is made when there is room for it and a margin.
  const before = recordOf('space-op56');
  episodeDeps.clone = async () => {
    throw Object.assign(new Error('not supported'), {code: 'ENOTSUP'});
  };
  let copies = 0;
  episodeDeps.copy = async (src, dest) => {
    copies++;
    fs.copyFileSync(src, dest);
  };
  episodeDeps.freeBytes = () => secondBytes.length + SPACE_MARGIN_BYTES - 1;
  await assert.rejects(storeEpisode(input('space-op56', {source: SECOND})), (e: Error) => {
    assert.match(e.message, /^there is not enough free space for it: the video is 0\.0 MB and 64 MB are free where the Channelverse is kept \(.+episodes\)$/);
    return true;
  });
  assert.equal(copies, 0, 'nothing is copied into a filesystem that is full');
  assert.deepEqual(recordOf('space-op56'), before);
  assert.deepEqual(leftovers(), []);
  episodeDeps.freeBytes = () => secondBytes.length + SPACE_MARGIN_BYTES;
  const copied = await storeEpisode(input('space-op56', {source: SECOND}));
  assert.deepEqual([copied.reflink, copied.replaced, copies], [false, true, 1]);
  // Free space that cannot be read does not stop a store.
  episodeDeps.freeBytes = () => {
    throw new Error('statfs failed');
  };
  assert.equal((await storeEpisode(input('space-op56'))).reflink, false);
  assert.equal(await deleteEpisode('space-op56'), true);
});

test('an episode is stored without a poster when no frame can be taken', async () => {
  episodeDeps.poster = async () => {
    throw new Error('ffmpeg produced no thumbnail');
  };
  const stored = await storeEpisode(input('dark-qr78', {video: {...FORMAT, duration: 30}}));
  assert.equal(stored.record.poster, null);
  assert.deepEqual(filesOf('dark-qr78'), [EPISODE_JSON, EPISODE_VIDEO].sort());
  assert.equal(recordOf('dark-qr78').poster, null);
  const view = (await episodesView()).find((e) => e.id === 'dark-qr78')!;
  assert.equal(view.posterUrl, null);
  assert.equal(await statusOf(() => episodeFile('dark-qr78', 'poster')), 404);
  assert.equal(await statusOf(() => episodeFile('dark-qr78', 'video')), undefined);
  // The frame is taken a third of the way in, and never past the end of a short video.
  episodeDeps.poster = fakePoster;
  await storeEpisode(input('dark-qr78', {video: {...FORMAT, duration: 30}}));
  await storeEpisode(input('dark-qr78', {video: {...FORMAT, duration: 0.6}}));
  assert.deepEqual(posterCalls.map((c) => Math.round(c.at * 100) / 100), [10, 0.1]);
  assert.equal(await deleteEpisode('dark-qr78'), true);
});

test('a video made from an ordinary script has no play; one whose play came without its text has no script', async () => {
  await storeEpisode(input('plain-st90'));
  assert.equal(recordOf('plain-st90').play, null);
  assert.equal(fs.existsSync(path.join(root, 'plain-st90', EPISODE_PLAY)), false);
  assert.deepEqual(episodeDetail('plain-st90').script, null);
  assert.equal(episodeDetail('plain-st90').episode.play, null);

  await storeEpisode(input('plain-st90', {play: {title: 'The Lamp', script: null}}));
  assert.deepEqual(recordOf('plain-st90').play, {title: 'The Lamp', script: null});
  assert.equal(fs.existsSync(path.join(root, 'plain-st90', EPISODE_PLAY)), false);
  assert.deepEqual(episodeDetail('plain-st90').episode.play, {title: 'The Lamp', script: false});
  assert.equal(episodeDetail('plain-st90').script, null);

  await storeEpisode(input('plain-st90', {play: {title: null, script: SCRIPT}}));
  assert.deepEqual(episodeDetail('plain-st90').episode.play, {title: null, script: true});
  assert.equal(episodeDetail('plain-st90').script, SCRIPT);
  // A script that has gone from the folder does not hide the episode.
  fs.rmSync(path.join(root, 'plain-st90', EPISODE_PLAY));
  assert.equal(episodeDetail('plain-st90').script, null);
  assert.equal(episodeDetail('plain-st90').episode.id, 'plain-st90');
  assert.equal(await deleteEpisode('plain-st90'), true);
});

// ---------------------------------------------------------------- the view

test('episodes are listed newest first, each with where its files are and how to fetch them', async () => {
  await storeEpisode(input('older-uv12', {title: 'Older', exportedAt: '2026-01-01T00:00:00.000Z'}));
  await storeEpisode(input('newest-wx34', {title: 'Newest', exportedAt: '2026-06-01T00:00:00.000Z'}));
  const records = await listEpisodes();
  assert.deepEqual(records.map((r) => r.projectId), ['newest-wx34', 'lamp-ab12', 'older-uv12']);
  const view = await episodesView();
  const lamp = view.find((e) => e.id === 'lamp-ab12')!;
  const at = Date.parse('2026-03-02T10:00:00.000Z');
  assert.deepEqual(lamp, {
    id: 'lamp-ab12',
    title: 'The Lamp, recut',
    exportedAt: '2026-03-02T10:00:00.000Z',
    exportPath: SECOND,
    file: path.join(root, 'lamp-ab12', EPISODE_VIDEO),
    bytes: secondBytes.length,
    duration: 2,
    width: 64,
    height: 36,
    fps: 10,
    videoUrl: `/api/verse/episodes/lamp-ab12/video?v=${at}`,
    posterUrl: `/api/verse/episodes/lamp-ab12/poster?v=${at}`,
    links: [],
    play: null,
    projectExists: false,
  } satisfies EpisodeView);
  assert.equal(await deleteEpisode('older-uv12'), true);
  assert.equal(await deleteEpisode('newest-wx34'), true);
});

test('a folder that is not an episode is not shown, and is left for a person to look at', async () => {
  fs.mkdirSync(path.join(root, 'broken-yz56'));
  fs.writeFileSync(path.join(root, 'broken-yz56', EPISODE_JSON), '{"version": 1, "projectId": "broken-yz56"');
  fs.mkdirSync(path.join(root, 'other-ab78'));
  fs.writeFileSync(path.join(root, 'other-ab78', EPISODE_JSON), JSON.stringify({...recordOf('lamp-ab12'), projectId: 'lamp-ab12'}));
  fs.mkdirSync(path.join(root, 'Not An Id'));
  assert.deepEqual((await listEpisodes()).map((r) => r.projectId), ['lamp-ab12']);
  assert.equal(readEpisode('never-cd90'), null);
  for (const name of ['broken-yz56', 'other-ab78', 'Not An Id']) {
    assert.equal(fs.existsSync(path.join(root, name)), true, name);
    fs.rmSync(path.join(root, name), {recursive: true});
  }
  // What a record must hold.
  const good = recordOf('lamp-ab12');
  assert.deepEqual(parseEpisode(JSON.stringify(good)), good);
  for (const [why, bad] of Object.entries({
    version: {...good, version: 2},
    projectId: {...good, projectId: '../up'},
    exportedAt: {...good, exportedAt: 'yesterday'},
    video: {...good, video: {...good.video, bytes: -1}},
    links: {...good, links: [{id: 'lamp'}]},
    'a link of an impossible id': {...good, links: [link('../../etc')]},
    play: {...good, play: {title: 7, script: null}},
  })) assert.throws(() => parseEpisode(JSON.stringify(bad)), why);
  // The file names a record gives are never followed: an episode's files have fixed names.
  const sly = parseEpisode(JSON.stringify({...good, poster: '../../../etc/passwd', video: {...good.video, file: '/etc/passwd'}, play: {title: null, script: '../../secret'}}));
  assert.deepEqual([sly.poster, sly.video.file, sly.play?.script], [EPISODE_POSTER, EPISODE_VIDEO, EPISODE_PLAY]);
  for (const id of ['', '../lamp-ab12', 'Lamp', 'a/b', '.tmp-1-ab-new-x']) {
    assert.throws(() => readEpisode(id), {status: 400}, id);
    await assert.rejects(deleteEpisode(id), {status: 400}, id);
    await assert.rejects(storeEpisode(input(id)), {status: 400}, id);
  }
});

test('a linked entry that has left the Channelverse is shown as no longer there; the episode is whole', async () => {
  box.write('shared/cast/lamp.tsx', comp('Lamp'));
  box.write('shared/cast/kettle.tsx', comp('Kettle'));
  await syncVerse('test');
  assert.deepEqual(readRegistry(verse).entries.map((e) => e.id), ['kettle', 'lamp']);
  await storeEpisode(input('linked-ef12', {links: [link('lamp'), link('kettle'), link('ghost')]}));
  const states = async () => (await episodesView()).find((e) => e.id === 'linked-ef12')!.links.map((l) => [l.id, l.present, l.status]);
  assert.deepEqual(await states(), [['lamp', true, 'active'], ['kettle', true, 'active'], ['ghost', false, null]]);
  // Retired is still there; an entry taken out of the registry is not.
  const registryText = box.read('registry.json');
  const registry = readRegistry(verse);
  fs.writeFileSync(path.join(verse, 'registry.json'), JSON.stringify({version: 1, entries: registry.entries.filter((e) => e.id !== 'kettle').map((e) => ({...e, status: 'retired'}))}));
  assert.deepEqual(await states(), [['lamp', true, 'retired'], ['kettle', false, null], ['ghost', false, null]]);
  assert.deepEqual(episodeDetail('linked-ef12').episode.links.map((l) => l.present), [true, false, false]);
  // What the record says of the entry is kept, so it can still be named.
  assert.deepEqual(recordOf('linked-ef12').links.map((l) => [l.id, l.description]), [['lamp', 'a lamp'], ['kettle', 'a kettle'], ['ghost', 'a ghost']]);
  // A registry that cannot be read does not hide the episode: its links count as there.
  fs.writeFileSync(path.join(verse, 'registry.json'), '{not a registry');
  await captured(async () => assert.deepEqual(await states(), [['lamp', true, null], ['kettle', true, null], ['ghost', true, null]]));
  fs.writeFileSync(path.join(verse, 'registry.json'), registryText);
});

// ---------------------------------------------------------------- deleting

test('deleting an episode removes its folder and nothing else; a project without one has none to delete', async () => {
  const before = inRoot();
  assert.ok(before.includes('linked-ef12'));
  assert.equal(await deleteEpisode('linked-ef12'), true);
  assert.deepEqual(inRoot(), before.filter((n) => n !== 'linked-ef12'));
  assert.equal(await deleteEpisode('linked-ef12'), false);
  assert.equal(readEpisode('linked-ef12'), null);
  assert.ok(fs.existsSync(FIRST), 'the export in the export folder is never touched');
});

test('deleting the project an episode came from leaves the episode', async () => {
  makeProject(box.projects, 'draft-gh34', {}, {name: 'A draft', draft: true, savedAt: undefined});
  await storeEpisode(input('draft-gh34', {title: 'A draft'}));
  assert.equal((await episodesView()).find((e) => e.id === 'draft-gh34')!.projectExists, true);
  assert.deepEqual(await discardProject('draft-gh34'), {deleted: true, files: 0, skipped: 0});
  assert.equal(fs.existsSync(path.join(box.projects, 'draft-gh34')), false);
  const view = (await episodesView()).find((e) => e.id === 'draft-gh34')!;
  assert.deepEqual([view.title, view.projectExists], ['A draft', false]);
  assert.ok(fs.readFileSync(view.file).equals(firstBytes));
  assert.equal(await deleteEpisode('draft-gh34'), true);
});

// ---------------------------------------------------------------- the history, undo and the agents

test('the history of the Channelverse leaves the episodes out, and an undo never takes one back', async () => {
  // The entries added above are one recorded step; the episode stored now is not a change.
  assert.equal(await hasUnrecorded(verse), false);
  const n = await lastEntry(verse);
  await storeEpisode(input('kept-ij56', {play: {title: 'The Lamp', script: SCRIPT}}));
  assert.equal(await hasUnrecorded(verse), false, 'an episode is not a change to the Channelverse');
  assert.equal(await lastEntry(verse), n);
  // A sync finds nothing new either: an episode is no entry.
  const ids = readRegistry(verse).entries.map((e) => e.id);
  const synced = await syncVerse('test');
  assert.equal(synced.wrote, false);
  assert.deepEqual(readRegistry(verse).entries.map((e) => e.id), ids);

  // A change to the entries, then its undo: the entry goes, the episode stays as it is.
  box.write('shared/cast/crate.tsx', comp('Crate'));
  await syncVerse('test');
  assert.ok(readRegistry(verse).entries.some((e) => e.id === 'crate'));
  const record = recordOf('kept-ij56');
  assert.match((await nextUndo(verse))!.subject, /sync \(test\)/);
  await undoVerse();
  assert.equal(box.exists('shared/cast/crate.tsx'), false);
  assert.deepEqual(filesOf('kept-ij56'), [EPISODE_JSON, EPISODE_PLAY, EPISODE_POSTER, EPISODE_VIDEO].sort());
  assert.deepEqual(recordOf('kept-ij56'), record);
  // Undone further back, the episodes are still all there.
  for (let i = 0; i < 3 && (await undoVerse()) !== null; i++);
  assert.deepEqual(inRoot(), ['kept-ij56', 'lamp-ab12']);
  assert.ok(fs.readFileSync(path.join(root, 'kept-ij56', EPISODE_VIDEO)).equals(firstBytes));
});

test('the Channelverse\'s agents may not write in the episodes folder', () => {
  assert.ok(VERSE_PROTECTED.includes('episodes/**'));
  assert.deepEqual(VERSE_PROTECTED.slice(0, 2), ['registry.json', 'scenes/**']);
});

// ---------------------------------------------------------------- the routes

test('routes: the list and one episode, with its script', async () => {
  const list = await call('GET', '/verse/episodes');
  assert.equal(list.status, 200);
  assert.deepEqual((list.body!.episodes as EpisodeView[]).map((e) => e.id), ['lamp-ab12', 'kept-ij56'].sort((a, b) => (recordOf(a).exportedAt < recordOf(b).exportedAt ? 1 : -1)));
  const one = await call('GET', '/verse/episodes/kept-ij56');
  assert.equal(one.status, 200);
  assert.equal((one.body!.episode as EpisodeView).id, 'kept-ij56');
  assert.deepEqual((one.body!.episode as EpisodeView).play, {title: 'The Lamp', script: true});
  assert.equal(one.body!.script, SCRIPT);
  assert.equal((await call('GET', '/verse/episodes/lamp-ab12')).body!.script, null);
  assert.equal((await call('GET', '/verse/episodes/never-kl78')).status, 404);
  for (const bad of ['Not-An-Id', '..%2Fregistry.json', 'a.b']) assert.equal((await call('GET', `/verse/episodes/${bad}`)).status, 400, bad);
});

test('routes: the video is served whole and in ranges, so a player can seek; the poster as an image', async () => {
  const view = ((await call('GET', '/verse/episodes')).body!.episodes as EpisodeView[]).find((e) => e.id === 'lamp-ab12')!;
  const whole = await call('GET', view.videoUrl.replace('/api', ''));
  assert.equal(whole.status, 200);
  assert.equal(whole.headers['content-type'], 'video/mp4');
  assert.equal(whole.headers['accept-ranges'], 'bytes');
  assert.ok(whole.raw.equals(secondBytes));
  const part = await call('GET', '/verse/episodes/lamp-ab12/video', {range: 'bytes=100-299'});
  assert.equal(part.status, 206);
  assert.equal(part.headers['content-range'], `bytes 100-299/${secondBytes.length}`);
  assert.ok(part.raw.equals(secondBytes.subarray(100, 300)));
  const tail = await call('GET', '/verse/episodes/lamp-ab12/video', {range: 'bytes=-50'});
  assert.equal(tail.status, 206);
  assert.ok(tail.raw.equals(secondBytes.subarray(secondBytes.length - 50)));
  assert.equal((await call('GET', '/verse/episodes/lamp-ab12/video', {range: `bytes=${secondBytes.length + 10}-`})).status, 416);
  assert.equal((await call('HEAD', '/verse/episodes/lamp-ab12/video')).headers['content-length'], String(secondBytes.length));

  const poster = await call('GET', view.posterUrl!.replace('/api', ''));
  assert.equal(poster.status, 200);
  assert.equal(poster.headers['content-type'], 'image/jpeg');
  assert.match(String(poster.headers['cache-control']), /immutable/, 'a poster is named by the export it is of');
  assert.doesNotMatch(String(whole.headers['cache-control'] ?? ''), /immutable/);

  for (const which of ['video', 'poster']) {
    assert.equal((await call('GET', `/verse/episodes/never-kl78/${which}`)).status, 404, which);
    assert.equal((await call('GET', `/verse/episodes/Bad_Id/${which}`)).status, 400, which);
  }
  // A video that has gone from its folder is a 404 with its reason, not a broken stream.
  fs.renameSync(path.join(root, 'lamp-ab12', EPISODE_VIDEO), path.join(root, 'lamp-ab12', 'moved.mp4'));
  const gone = await call('GET', '/verse/episodes/lamp-ab12/video');
  assert.deepEqual([gone.status, gone.body!.error], [404, 'the video of the episode "lamp-ab12" is no longer in its folder']);
  fs.renameSync(path.join(root, 'lamp-ab12', 'moved.mp4'), path.join(root, 'lamp-ab12', EPISODE_VIDEO));
});

test('routes: showing the file needs the application; deleting answers with what is left', async () => {
  const reveal = await call('POST', '/verse/episodes/lamp-ab12/reveal');
  assert.equal(reveal.status, 409);
  assert.match(String(reveal.body!.error), /needs the Ensemble application/);
  assert.equal((await call('POST', '/verse/episodes/never-kl78/reveal')).status, 404);

  const deleted = await call('DELETE', '/verse/episodes/lamp-ab12');
  assert.equal(deleted.status, 200);
  assert.deepEqual((deleted.body!.episodes as EpisodeView[]).map((e) => e.id), ['kept-ij56']);
  assert.equal(fs.existsSync(path.join(root, 'lamp-ab12')), false);
  assert.equal((await call('DELETE', '/verse/episodes/lamp-ab12')).status, 404);
  assert.equal((await call('DELETE', '/verse/episodes/Bad_Id')).status, 400);
  assert.equal((await call('GET', '/verse/episodes/lamp-ab12/video')).status, 404);
  // The Channelverse is no project: its episodes are not reached through the project routes.
  assert.equal((await call('DELETE', '/projects/verse')).status >= 400, true);
  assert.deepEqual(inRoot(), ['kept-ij56']);
});
