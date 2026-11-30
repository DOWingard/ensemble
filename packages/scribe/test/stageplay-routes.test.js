import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { wavHeader } from '../../rekord/server/wav.js';
import { createFish, NO_KEY_MESSAGE } from '../server/fish.js';
import { VoicesJob } from '../server/generate.js';
import { compileRoutes, Raw } from '../server/http.js';
import { ScriptStore } from '../server/scripts.js';
import { stageplayRoutes } from '../server/stageplay-routes.js';

const PLAY = `TITLE: Two

CAST:
@Ada: a founder
@Dr. Okafor: a doctor

SCENE 1
SETTING: A room.
AT RISE: +@Ada and +@Dr. Okafor stand.

@Ada{Hello there.}
@Dr. Okafor{Good morning.}
(END OF PLAY)
`;

const req = (body) => Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
const sample = (s) => {
  const n = Math.round(s * 48000) * 3;
  return Buffer.concat([wavHeader({ rate: 48000, channels: 1, bits: 24, dataBytes: n }), Buffer.alloc(n)]);
};
const failure = async (p) => {
  try {
    await p;
  } catch (err) {
    return { status: err.status, ...err.detail, message: err.message };
  }
  return 'ok';
};

/** The routes over a real store and job, with Fish Audio's fetch, the application and ffmpeg faked. */
function setup({ key = 'sk-test', verse = { available: true, characters: [{ id: 'drOkafor', stack: 'story', description: 'A doctor', status: 'active', voice: { provider: 'fish', id: 'vdoc', title: 'Doctor voice' } }] }, text = PLAY } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-routes-'));
  const store = new ScriptStore({ scriptsDir: path.join(root, 'scripts'), isBusy: () => (chat.busy ? 'The script agent is working; stop it first' : null) });
  const chat = { busy: null };
  const events = [];
  const hostCalls = [];
  const fetches = [];
  const state = { key, verse, setVoice: { ok: true }, gate: Promise.resolve() };
  const fish = createFish({
    readKey: () => state.key,
    readModel: () => 's2.1-pro-free',
    sleep: async () => {},
    fetch: async (url, init) => {
      fetches.push({ url, init });
      if (url.endsWith('/v1/tts')) return new Response(new Uint8Array([1, 2, 3]));
      if (url.includes('/model/')) return url.endsWith('/nope') ? new Response('', { status: 404 }) : Response.json({ _id: url.split('/').pop(), title: 'Found voice' });
      return Response.json({ total: 1, items: [{ _id: 'lib1', title: 'Library voice', author: { nickname: 'A' } }] });
    },
  });
  const host = {
    hasHost: () => true,
    callHost: async (method, params, o) => {
      hostCalls.push({ method, params, o });
      if (method === 'verse-characters') return state.verse;
      if (method === 'verse-set-voice') return state.setVoice;
      if (method === 'open-settings') return { ok: true };
      if (method === 'open-rekord-project') return { ok: true, name: 'x' };
      throw new Error(`unexpected ${method}`);
    },
  };
  const job = new VoicesJob({
    fish,
    convert: async (_in, out) => {
      await state.gate;
      fs.writeFileSync(out, sample(0.6));
    },
    cacheDir: path.join(root, 'cache'),
    projectsDir: () => path.join(root, 'rekord'),
    open: async () => ({ opened: true }),
    broadcast: (e) => events.push(e),
  });
  const routes = stageplayRoutes({ store, chat, fish, job, host, keyStatus: () => ({ set: Boolean(state.key), fromEnv: false, last4: null }), broadcast: (e) => events.push(e), broadcastState: () => events.push({ type: 'state' }) });
  const find = compileRoutes(routes);
  const call = (method, p, body) => {
    const url = new URL(p, 'http://x');
    const r = find(method, url.pathname);
    assert.ok(r, `no route for ${method} ${url.pathname}`);
    return r.handler(req(body), url, r.params);
  };
  store.write('', text, store.docRev);
  return { root, store, chat, events, hostCalls, fetches, state, job, call };
}

test('compileRoutes: exact routes, :params decoded, methods kept apart', () => {
  const find = compileRoutes({ 'GET /a': () => 1, 'PUT /v/:key': () => 2, 'POST /v/generate': () => 3 });
  assert.equal(find('GET', '/a').handler(), 1);
  assert.deepEqual(find('PUT', '/v/dr%C3%A9').params, { key: 'dré' });
  assert.equal(find('POST', '/v/generate').handler(), 3);
  assert.equal(find('GET', '/v/x'), null);
  assert.equal(find('PUT', '/v/a/b'), null);
  assert.equal(find('PUT', '/v/%E0%A4%A'), null);
});

test('the mode switch: stale, busy, broadcast', async () => {
  const t = setup();
  assert.deepEqual(await t.call('PUT', '/api/stageplay', { key: '', on: true }), { stageplay: true });
  assert.deepEqual(t.events.find((e) => e.type === 'mode'), { type: 'mode', key: '', stageplay: true });
  assert.equal(t.store.state().stageplay, true);
  assert.equal((await failure(t.call('PUT', '/api/stageplay', { key: 'Other', on: false }))).code, 'stale');
  t.chat.busy = {};
  assert.equal((await failure(t.call('PUT', '/api/stageplay', { key: '', on: false }))).code, 'busy');
});

test('GET /api/voices: characters, Channelverse matches, prefill, key status and model', async () => {
  const t = setup();
  const r = await t.call('GET', '/api/voices');
  assert.deepEqual(r.verse, { available: true });
  assert.deepEqual(r.fish, { set: true, fromEnv: false, model: 's2.1-pro-free' });
  assert.deepEqual(
    r.characters.map((c) => [c.name, c.key, c.lines, c.inCast, c.member?.id ?? null, c.voice, c.voiceFrom]),
    [
      ['Ada', 'ada', 1, true, null, null, null],
      ['Dr. Okafor', 'drokafor', 1, true, 'drOkafor', { id: 'vdoc', title: 'Doctor voice' }, 'channelverse'],
    ],
  );
  t.state.verse = { available: false, reason: 'Studio is not running.' };
  t.state.key = null;
  const off = await t.call('GET', '/api/voices');
  assert.deepEqual(off.verse, { available: false, reason: 'Studio is not running.' });
  assert.equal(off.fish.set, false);
  assert.ok(off.characters.every((c) => c.member === null));
});

test('PUT /api/voices/:key: stored in the script, written to the Channelverse for a member', async () => {
  const t = setup();
  const ada = await t.call('PUT', '/api/voices/ada', { voice: { id: 'va', title: 'Ada voice' } });
  assert.deepEqual(ada, { character: { ...ada.character, voice: { id: 'va', title: 'Ada voice' }, voiceFrom: 'script' }, verseSaved: false });
  assert.equal(t.hostCalls.filter((c) => c.method === 'verse-set-voice').length, 0, 'a new character is not written to the Channelverse');
  assert.deepEqual(t.store.readMeta().voices, { ada: { id: 'va', title: 'Ada voice' } });

  const doc = await t.call('PUT', '/api/voices/drokafor', { voice: { id: 'v2', title: 'New doctor' }, script: '' });
  assert.equal(doc.verseSaved, true);
  assert.deepEqual(t.hostCalls.find((c) => c.method === 'verse-set-voice').params, { id: 'drOkafor', voice: { provider: 'fish', id: 'v2', title: 'New doctor' } });
  assert.deepEqual(doc.character.voice, { id: 'v2', title: 'New doctor' });

  t.state.setVoice = { ok: false, code: 'busy', reason: 'The Channelverse is being changed.' };
  const cleared = await t.call('PUT', '/api/voices/drokafor', { voice: null });
  assert.equal(cleared.verseSaved, false);
  assert.equal(cleared.verseError, 'The Channelverse is being changed.');
  assert.deepEqual(cleared.character.voice, { id: 'vdoc', title: 'Doctor voice' }, 'the Channelverse still has its old voice');
  assert.equal(cleared.character.voiceFrom, 'channelverse');

  assert.equal((await failure(t.call('PUT', '/api/voices/nobody', { voice: null }))).status, 404);
  assert.equal((await failure(t.call('PUT', '/api/voices/ada', { voice: { id: 'bad id' } }))).status, 400);
  assert.equal((await failure(t.call('PUT', '/api/voices/ada', {}))).status, 400);
  assert.equal((await failure(t.call('PUT', '/api/voices/ada', { voice: null, script: 'Other' }))).code, 'stale');
  assert.equal((await failure(t.call('PUT', '/api/voices/a%20b', { voice: null }))).status, 400);
});

test('the Fish Audio routes: library, lookup by reference, preview; no key everywhere', async () => {
  const t = setup();
  const lib = await t.call('GET', '/api/fish/voices?q=warm&mine=1&page=2');
  assert.deepEqual(lib.items, [{ id: 'lib1', title: 'Library voice', description: '', languages: [], author: 'A' }]);
  const u = new URL(t.fetches[0].url);
  assert.deepEqual([u.searchParams.get('title'), u.searchParams.get('self'), u.searchParams.get('page_number')], ['warm', 'true', '2']);
  assert.deepEqual(await t.call('GET', '/api/fish/voice?ref=' + encodeURIComponent('https://fish.audio/m/abc123/')), { id: 'abc123', title: 'Found voice' });
  assert.deepEqual(await failure(t.call('GET', '/api/fish/voice?ref=nope')), { status: 404, code: 'no-voice', message: 'Fish Audio has no voice nope.' });
  assert.equal((await failure(t.call('GET', '/api/fish/voice?ref=' + encodeURIComponent('not a ref')))).status, 400);

  const audio = await t.call('POST', '/api/fish/preview', { voiceId: 'va', text: 'word '.repeat(80) });
  assert.ok(audio instanceof Raw);
  assert.equal(audio.type, 'audio/mpeg');
  const sent = JSON.parse(t.fetches.at(-1).init.body);
  assert.equal(sent.format, 'mp3');
  assert.ok(sent.text.length <= 200 && sent.text.endsWith('word'));
  assert.equal((await failure(t.call('POST', '/api/fish/preview', { voiceId: '../x' }))).status, 400);

  t.state.key = null;
  for (const p of [t.call('GET', '/api/fish/voices'), t.call('GET', '/api/fish/voice?ref=abc'), t.call('POST', '/api/fish/preview', { voiceId: 'va' })]) {
    assert.deepEqual(await failure(p), { status: 409, code: 'no-key', message: NO_KEY_MESSAGE });
  }
});

test('generate: every refusal with its code, then a job that ends in Rekord', async () => {
  const t = setup();
  const gen = (key = '') => failure(t.call('POST', '/api/voices/generate', { key }));
  assert.equal((await gen('Other')).code, 'stale');
  t.chat.busy = {};
  assert.equal((await gen()).code, 'busy');
  t.chat.busy = null;
  t.state.key = null;
  assert.deepEqual(await gen(), { status: 409, code: 'no-key', message: NO_KEY_MESSAGE });
  t.state.key = 'sk-test';
  assert.equal((await gen()).code, 'not-stageplay');
  t.store.setStageplay('', true);
  t.store.write('', PLAY.replace('@Ada{Hello there.}', '@Ada{Hello there.}\n@Bob{Who?}'), t.store.docRev);
  assert.deepEqual(await gen(), { status: 409, code: 'problems', count: 1, message: 'The play has 1 error. Fix it before making the voices.' });
  t.store.write('', PLAY, t.store.docRev);
  assert.deepEqual(await gen(), { status: 409, code: 'missing-voices', names: ['Ada'], message: 'Choose a voice for Ada in the Voices tab.' });
  t.store.write('', 'TITLE: Silent\n\nCAST:\n@Ada: a founder\n\nSCENE 1\nSETTING: s\nAT RISE: +@Ada sits.\n\n[@Ada waits. ~2s]\n(END OF PLAY)\n', t.store.docRev);
  assert.equal((await gen()).code, 'empty');
  t.store.write('', PLAY, t.store.docRev);

  await t.call('PUT', '/api/voices/ada', { voice: { id: 'va', title: 'Ada voice' } });
  let release;
  t.state.gate = new Promise((r) => (release = r));
  assert.deepEqual(await t.call('POST', '/api/voices/generate', { key: '' }), { ok: true });
  assert.equal((await gen()).code, 'busy', 'one job at a time');
  release();
  await t.job.current.done;
  const last = t.events.filter((e) => e.type === 'voices-job').at(-1);
  assert.equal(last.state, 'done', JSON.stringify(last));
  assert.match(last.rekord.name, /^Play \d{4}-\d{2}-\d{2}$/, 'the untitled script makes a dated project');
  const stage = JSON.parse(fs.readFileSync(path.join(t.root, 'rekord', last.rekord.name, 'stageplay', 'stage.json'), 'utf8'));
  assert.deepEqual(stage.voices, { ada: { provider: 'fish', id: 'va', title: 'Ada voice' }, drokafor: { provider: 'fish', id: 'vdoc', title: 'Doctor voice' } });
  assert.deepEqual(await t.call('POST', '/api/voices/generate/stop'), { ok: true, running: false });

  // A saved script, asked for without a key: the open script is meant.
  t.store.saveAs('Two acts');
  assert.deepEqual(await t.call('POST', '/api/voices/generate'), { ok: true });
  await t.job.current.done;
  assert.equal(t.events.filter((e) => e.type === 'voices-job').at(-1).rekord.name, 'Two acts');
  assert.equal((await gen('')).code, 'stale', 'a key that is not the open script is refused');
});

test('open-settings asks the application for the Voices section', async () => {
  const t = setup();
  assert.deepEqual(await t.call('POST', '/api/open-settings'), { ok: true });
  assert.deepEqual(t.hostCalls.at(-1).params, { section: 'voices' });
});
