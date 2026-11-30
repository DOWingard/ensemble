import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHandoff, NO_HOST_REASON } from '../server/handoff.js';
import { ProjectStore } from '../server/projects.js';
import { readLinks, upsertLink } from '../server/links.js';

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const AT = new Date('2026-11-22T10:00:00.000Z');
const WAV = '/exports/audio/Song/Song_2026-11-22_10-00-00.wav';

/** A store with a saved project "Song" open, and a hand-off over a fake application. */
async function setup(answer, { host = true } = {}) {
  const store = new ProjectStore({ projectsDir: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rekord-handoff-')), 'projects') });
  await store.saveAs('Song');
  const calls = [];
  const callHost = async (method, params, opts) => {
    calls.push({ method, params, opts });
    if (typeof answer === 'function') return answer(method, params);
    return answer;
  };
  const h = createHandoff({ callHost, hasHost: () => host, store, log: quiet, now: () => AT });
  return { store, h, calls, id: store.state().id };
}
const code = (status, c) => (e) => e.status === status && e.detail?.code === c;

test('status asks Studio with the project id and always answers a target list', async () => {
  const targets = [{ id: 'video-1', name: 'Video', available: true, scenes: 3, duration: 42, updatedAt: '2026-11-22T09:00:00.000Z' }];
  const { h, calls, id } = await setup({ available: true, targets });
  assert.deepEqual(await h.status(), { available: true, targets });
  assert.deepEqual(calls, [{ method: 'handoff-status', params: { rekordId: id }, opts: { timeoutMs: 10_000 } }]);

  const none = await setup({ available: false, reason: 'Claude Code is signed out.' });
  assert.deepEqual(await none.h.status(), { available: false, reason: 'Claude Code is signed out.', targets: [] });

  const alone = await setup(null, { host: false });
  assert.deepEqual(await alone.h.status(), { available: false, reason: NO_HOST_REASON, targets: [] });
  assert.equal(alone.calls.length, 0);

  const broken = await setup(() => {
    throw Object.assign(new Error('timed out'), { code: 'timeout' });
  });
  const out = await broken.h.status();
  assert.deepEqual([out.available, out.targets], [false, []]);
  assert.match(out.reason, /timed out/);
});

test('a new Studio project: the shell gets the id, the name and Fill audio FX; the link is recorded', async () => {
  const { h, calls, id, store } = await setup({ ok: true, id: 'my-video-1a2b' });
  const out = await h.send({ path: WAV, name: ' My Video ', brief: 'notes', mode: 'auto', visuals: '2d', fillAudioFx: true });
  assert.deepEqual(calls, [
    {
      method: 'handoff-to-studio',
      params: { path: WAV, name: ' My Video ', brief: 'notes', mode: 'auto', visuals: '2d', fillAudioFx: true, rekordId: id, rekordName: 'Song' },
      opts: { timeoutMs: 0 },
    },
  ]);
  assert.ok(!('rekordProject' in calls[0].params));
  const link = { id: 'my-video-1a2b', name: 'My Video', export: WAV, at: AT.toISOString() };
  assert.deepEqual(out, { ok: true, id: 'my-video-1a2b', name: 'My Video', links: { id, studio: [link] } });
  assert.deepEqual(readLinks(store.current.dir).studio, [link]);
  await h.send({ path: WAV });
  assert.equal(calls[1].params.fillAudioFx, false, 'off unless asked for');
});

test('the link is recorded in the project the export came from, even when it was renamed during the call', async () => {
  let store;
  const ctx = await setup(() => {
    store.rename('Renamed');
    store.newProject();
    return { ok: true, id: 'v1' };
  });
  store = ctx.store;
  const out = await ctx.h.send({ path: WAV, name: '' });
  assert.equal(out.name, 'Song', 'no name given: the Rekord project name');
  assert.equal(out.links.id, ctx.id);
  assert.deepEqual(readLinks(path.join(store.projectsDir, 'Renamed')).studio.map((l) => l.id), ['v1']);
  assert.deepEqual(readLinks(store.current.dir).studio, [], 'not the project open now');
});

test('a voiceover sent to an existing Studio project updates its link', async () => {
  const { h, calls, id, store } = await setup({ ok: true, id: 'video-1', name: 'Video (new title)' });
  upsertLink(store.current.dir, { id: 'video-1', name: 'Video', export: '/old.wav', at: '2026-11-01T10:00:00.000Z' });
  const out = await h.send({ path: WAV, target: 'video-1', name: 'ignored', fillAudioFx: true });
  assert.deepEqual(calls, [{ method: 'revoice-studio-project', params: { path: WAV, target: 'video-1', rekordId: id, rekordName: 'Song' }, opts: { timeoutMs: 0 } }]);
  assert.deepEqual(out, { ok: true, id: 'video-1', name: 'Video (new title)', replaced: true, links: { id, studio: [{ id: 'video-1', name: 'Video (new title)', export: WAV, at: AT.toISOString() }] } });

  // A Studio project that is not in links.json (Studio's list is what counts) is recorded too.
  const other = await setup({ ok: true, id: 'video-9', name: 'Other' });
  assert.equal((await other.h.send({ path: WAV, target: 'video-9' })).links.studio[0].id, 'video-9');
});

test('cancelled, refused and failed exports leave the links alone; Studio saying "not this project" drops one', async () => {
  const before = { id: 'video-1', name: 'Video', export: '/old.wav', at: '2026-11-01T10:00:00.000Z' };
  const cancelled = await setup({ cancelled: true });
  upsertLink(cancelled.store.current.dir, before);
  assert.deepEqual(await cancelled.h.send({ path: WAV, target: 'video-1' }), { cancelled: true });
  assert.deepEqual(await cancelled.h.send({ path: WAV }), { cancelled: true });
  assert.deepEqual(readLinks(cancelled.store.current.dir).studio, [before]);

  const refused = await setup({ ok: false, code: 'building', reason: 'That Studio project is still building.' });
  upsertLink(refused.store.current.dir, before);
  assert.deepEqual(await refused.h.send({ path: WAV, target: 'video-1' }), { ok: false, code: 'building', reason: 'That Studio project is still building.' });
  assert.deepEqual(readLinks(refused.store.current.dir).studio, [before]);

  const vague = await setup({ ok: false });
  assert.deepEqual(await vague.h.send({ path: WAV }), { ok: false, reason: 'Studio did not take the export.' });

  for (const gone of ['not-found', 'not-linked']) {
    const g = await setup({ ok: false, code: gone, reason: 'no' });
    upsertLink(g.store.current.dir, before);
    await g.h.send({ path: WAV, target: 'video-1' });
    assert.deepEqual(readLinks(g.store.current.dir).studio, [], gone);
  }

  const failed = await setup(() => {
    throw Object.assign(new Error('the application closed the connection'), { code: 'disconnected' });
  });
  upsertLink(failed.store.current.dir, before);
  await assert.rejects(() => failed.h.send({ path: WAV, target: 'video-1' }), code(502, 'host-failed'));
  assert.deepEqual(readLinks(failed.store.current.dir).studio, [before]);
});

test('requests the hand-off cannot take are refused before the application is asked', async () => {
  const { h, calls } = await setup({ ok: true, id: 'x' });
  await assert.rejects(() => h.send({ path: 'relative.wav' }), code(400, 'bad-request'));
  await assert.rejects(() => h.send({}), code(400, 'bad-request'));
  for (const target of ['', 'Has Space', '../x', 42, '-leading']) await assert.rejects(() => h.send({ path: WAV, target }), code(400, 'bad-target'), String(target));
  assert.equal(calls.length, 0);
  const alone = await setup(null, { host: false });
  await assert.rejects(() => alone.h.send({ path: WAV }), code(501, 'no-host'));
  await assert.rejects(() => alone.h.send({ path: WAV, target: 'video-1' }), code(501, 'no-host'));
});

test('opening a Studio project waits for as long as the application takes', async () => {
  const { h, calls } = await setup({ ok: true });
  assert.deepEqual(await h.openStudio('video-1'), { ok: true });
  assert.deepEqual(calls, [{ method: 'open-studio-project', params: { id: 'video-1' }, opts: { timeoutMs: 0 } }]);
  await assert.rejects(() => h.openStudio(''), code(400, 'bad-request'));
  const alone = await setup(null, { host: false });
  await assert.rejects(() => alone.h.openStudio('video-1'), code(501, 'no-host'));
  const refused = await setup(() => {
    throw Object.assign(new Error('Studio is busy'), { code: 'refused' });
  });
  await assert.rejects(() => refused.h.openStudio('video-1'), { status: 409, message: 'Studio is busy' });
});

test('links answers the open project id and its recorded Studio projects', async () => {
  const { h, id, store } = await setup(null);
  assert.deepEqual(h.links(), { id, studio: [] });
  upsertLink(store.current.dir, { id: 'v', name: 'V', export: WAV, at: AT.toISOString() });
  assert.deepEqual(h.links().studio.map((l) => l.id), ['v']);
});
