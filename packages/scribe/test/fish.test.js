import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { createFish, FishError, NO_KEY_MESSAGE, parseVoiceRef, RETRY_DELAYS_MS } from '../server/fish.js';

const KEY = 'sk-secret-key-1234';

/** A client whose fetch answers from `answers` in turn (a Response, a function of the request, or an Error to throw). */
function client(answers, { key = KEY, model = 's2.1-pro-free' } = {}) {
  const calls = [];
  const sleeps = [];
  const queue = [...answers];
  const fish = createFish({
    readKey: () => key,
    readModel: () => model,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    fetch: async (url, init) => {
      calls.push({ url, init });
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next(url, init) : next;
    },
  });
  return { fish, calls, sleeps };
}

const audio = () => new Response(new Uint8Array([82, 73, 70, 70, 1, 2, 3]));
const status = (code, body = '{"message":"nope"}') => new Response(body, { status: code });

test('tts sends the contract request and returns the audio', async () => {
  const { fish, calls } = client([audio()]);
  const bytes = await fish.tts({ text: '[warm] Hello.', voiceId: 'abc123' });
  assert.deepEqual([...bytes], [82, 73, 70, 70, 1, 2, 3]);
  const { url, init } = calls[0];
  assert.equal(url, 'https://api.fish.audio/v1/tts');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(init.headers['Content-Type'], 'application/json');
  assert.equal(init.headers.model, 's2.1-pro-free');
  assert.deepEqual(JSON.parse(init.body), { text: '[warm] Hello.', reference_id: 'abc123', format: 'wav', sample_rate: 44100, normalize: true, latency: 'normal', chunk_length: 200 });
  const mp3 = client([audio()]);
  await mp3.fish.tts({ text: 'Hi', voiceId: 'abc', format: 'mp3', model: 'drama-3', apiKey: 'other' });
  assert.equal(JSON.parse(mp3.calls[0].init.body).format, 'mp3');
  assert.equal(mp3.calls[0].init.headers.model, 'drama-3');
  assert.equal(mp3.calls[0].init.headers.Authorization, 'Bearer other');
});

test('no key: the exact message and code, and nothing is sent', async () => {
  const { fish, calls } = client([], { key: null });
  await assert.rejects(fish.tts({ text: 'x', voiceId: 'a' }), (e) => e instanceof FishError && e.code === 'no-key' && e.message === NO_KEY_MESSAGE);
  assert.equal(NO_KEY_MESSAGE, 'No Fish Audio API key set. Add one in Home → Settings → Voices.');
  await assert.rejects(fish.listVoices(), (e) => e.code === 'no-key');
  assert.equal(calls.length, 0);
  const throwing = createFish({ readKey: () => { throw new Error('boom'); }, readModel: () => 's2-pro', fetch: async () => audio() });
  assert.throws(() => throwing.key(), (e) => e.code === 'no-key');
});

test('429 and 5xx are tried again after 1, 2, 4, 8 s; five tries in all', async () => {
  const ok = client([status(429), status(503), audio()]);
  await ok.fish.tts({ text: 'x', voiceId: 'v' });
  assert.equal(ok.calls.length, 3);
  assert.deepEqual(ok.sleeps, [1000, 2000]);
  const down = client([status(500), status(502), status(503), status(504), status(500), audio()]);
  await assert.rejects(down.fish.tts({ text: 'x', voiceId: 'v' }), (e) => e.code === 'unavailable' && /HTTP 500/.test(e.message));
  assert.equal(down.calls.length, 5);
  assert.deepEqual(down.sleeps, RETRY_DELAYS_MS);
  assert.deepEqual(RETRY_DELAYS_MS, [1000, 2000, 4000, 8000]);
  const net = client([Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }), audio()]);
  await net.fish.tts({ text: 'x', voiceId: 'v' });
  assert.equal(net.calls.length, 2, 'a dropped connection is tried again');
});

test('other 4xx are final, with the contract messages', async () => {
  const cases = [
    [401, 'bad-key', 'Fish Audio refused the API key.'],
    [402, 'no-credit', 'No Fish Audio credit for s2.1-pro-free. Add credit, or choose s2.1-pro-free in Settings.'],
    [400, 'no-voice', 'Fish Audio has no voice v9.'],
    [404, 'no-voice', 'Fish Audio has no voice v9.'],
    [403, 'refused', 'Fish Audio refused a voice line (HTTP 403).'],
  ];
  for (const [code, kind, message] of cases) {
    const c = client([status(code), audio()]);
    await assert.rejects(c.fish.tts({ text: 'x', voiceId: 'v9' }), (e) => e.code === kind && e.message === message, String(code));
    assert.equal(c.calls.length, 1, `${code} is not tried again`);
  }
});

test('the key never reaches a log line, at any level, even when requests fail', () => {
  // The logger reads its level once, so the scenario runs in a process of its own at debug level.
  const script = `
    const { createFish } = await import(${JSON.stringify(new URL('../server/fish.js', import.meta.url).href)});
    const answers = [new Response('', { status: 503 }), new Response('ok'), new Response('', { status: 401 }), ...Array(5).fill(null)];
    const fish = createFish({ readKey: () => ${JSON.stringify(KEY)}, readModel: () => 's2-pro', sleep: async () => {},
      fetch: async () => { const a = answers.shift(); if (!a) throw new TypeError('fetch failed'); return a; } });
    await fish.tts({ text: 'x', voiceId: 'v' });
    await fish.tts({ text: 'x', voiceId: 'v' }).catch(() => {});
    await fish.listVoices({ q: 'warm' }).catch(() => {});
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, SCRIBE_LOG_LEVEL: 'debug' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const logs = r.stdout + r.stderr;
  for (const level of ['debug', 'warn', 'error']) assert.match(logs, new RegExp(`"level":"${level}"`), `${level} lines are written`);
  assert.ok(!logs.includes(KEY), 'no key in the logs');
  assert.ok(!/Bearer/i.test(logs), 'no Authorization header in the logs');
});

test('a timeout is reported as such; a stop is final at once', async () => {
  const slow = createFish({
    readKey: () => KEY,
    readModel: () => 's2-pro',
    timeoutMs: 20,
    sleep: async () => {},
    fetch: (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))),
  });
  // The request timeout's timer does not hold the event loop open; without a timer that does,
  // Node 22's test runner sees an empty loop and cancels the test before the abort fires.
  const keepAlive = setTimeout(() => {}, 5000);
  await assert.rejects(slow.tts({ text: 'x', voiceId: 'v' }), (e) => e.code === 'timeout' && /did not answer a voice line within/.test(e.message))
    .finally(() => clearTimeout(keepAlive));
  const ac = new AbortController();
  const stopped = createFish({ readKey: () => KEY, readModel: () => 's2-pro', fetch: (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))) });
  const p = stopped.tts({ text: 'x', voiceId: 'v', signal: ac.signal });
  ac.abort();
  await assert.rejects(p, (e) => e.code === 'stopped');
});

test('the voice library: query, mine, paging and the item shape', async () => {
  const { fish, calls } = client([
    Response.json({ total: 45, items: [{ _id: 'aa11', title: 'Warm narrator', description: 'd', languages: ['en'], author: { nickname: 'Kim' } }, { _id: 'bad id', title: 'x' }] }),
    Response.json({ total: 2, items: [{ _id: 'mine1', title: 'Me' }] }),
  ]);
  const r = await fish.listVoices({ q: ' warm ', page: 2 });
  assert.deepEqual(r, { items: [{ id: 'aa11', title: 'Warm narrator', description: 'd', languages: ['en'], author: 'Kim' }], total: 45, hasMore: true });
  const u = new URL(calls[0].url);
  assert.equal(u.pathname, '/model');
  assert.deepEqual(Object.fromEntries(u.searchParams), { page_size: '20', page_number: '2', title: 'warm' });
  const mine = await fish.listVoices({ mine: true });
  assert.equal(new URL(calls[1].url).searchParams.get('self'), 'true');
  assert.equal(mine.hasMore, false);
});

test('one voice by id, and the ids a pasted reference names', async () => {
  const { fish, calls } = client([Response.json({ _id: 'aa11', title: 'Warm narrator' }), status(404)]);
  assert.deepEqual(await fish.getVoice('aa11'), { id: 'aa11', title: 'Warm narrator' });
  assert.equal(calls[0].url, 'https://api.fish.audio/model/aa11');
  await assert.rejects(fish.getVoice('zz'), (e) => e.code === 'no-voice' && e.message === 'Fish Audio has no voice zz.');
  await assert.rejects(fish.getVoice('../x'), (e) => e.code === 'no-voice');
  assert.equal(parseVoiceRef(' 802e3bc2b27e49c2995d23ef70e6ac89 '), '802e3bc2b27e49c2995d23ef70e6ac89');
  assert.equal(parseVoiceRef('https://fish.audio/app/text-to-speech/?modelId=802e3bc2'), '802e3bc2');
  assert.equal(parseVoiceRef('https://fish.audio/m/802e3bc2/'), '802e3bc2');
  assert.equal(parseVoiceRef('https://evil.example/?modelId=802e3bc2'), null);
  assert.equal(parseVoiceRef('not an id'), null);
  assert.equal(parseVoiceRef(''), null);
});
