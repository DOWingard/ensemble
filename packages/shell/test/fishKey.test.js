// The Fish Audio key behind Settings › Voices: what the page may see, saving and removing, and the
// test against Fish Audio's credit endpoint, with Fish Audio stood in for by a fake fetch. No test
// here reaches the network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {secretsFile} from '@ensemble/settings';
import {FISH_CREDIT_URL, NO_KEY_MESSAGE, fishKeyProblem, makeFishKey} from '../src/fishKey.js';

const KEY = 'fa-secret-0123456789-LAST';

/**
 * A key store over a fresh app data folder. `answer` plays Fish Audio: a function of the request
 * returning a Response, or throwing.
 */
const keys = ({answer = () => new Response('{}'), env: extra = {}, timeoutMs} = {}) => {
  const env = {ENSEMBLE_APP_DATA: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-fish-')), 'appdata'), ...extra};
  const w = {
    env,
    logs: /** @type {{level: string, message: string, extra: any, error: unknown}[]} */ ([]),
    requests: /** @type {{url: string, init: RequestInit}[]} */ ([]),
  };
  w.fish = makeFishKey({
    log: (level, _context, message, extra = {}, error) => void w.logs.push({level, message, extra, error}),
    env,
    timeoutMs,
    fetch: /** @type {typeof fetch} */ (
      async (url, init = {}) => {
        w.requests.push({url: String(url), init});
        return answer(String(url), init);
      }
    ),
  });
  return w;
};

/** Every log line, error included, as one string: the key must not be in it. */
const logText = (w) => JSON.stringify(w.logs.map((l) => ({...l, error: l.error instanceof Error ? `${l.error.message} ${l.error.stack}` : l.error})));

test('a key is 8 to 200 printable ASCII characters with no spaces', () => {
  assert.equal(fishKeyProblem('abcdefgh'), null);
  assert.equal(fishKeyProblem('x'.repeat(200)), null);
  assert.match(fishKeyProblem('short') ?? '', /8 to 200/);
  assert.match(fishKeyProblem('x'.repeat(201)) ?? '', /8 to 200/);
  assert.match(fishKeyProblem('has a space') ?? '', /no spaces/);
  assert.match(fishKeyProblem('ünïcode-key') ?? '', /printable ASCII/);
});

test('saving: a valid key is trimmed and saved; the status shows its last four characters only', () => {
  const w = keys();
  assert.deepEqual(w.fish.status(), {set: false, fromEnv: false, last4: null});
  const r = w.fish.set(`  ${KEY}\n`);
  assert.deepEqual(r, {ok: true, status: {set: true, fromEnv: false, last4: 'LAST'}});
  assert.deepEqual(JSON.parse(fs.readFileSync(secretsFile(w.env), 'utf8')), {fishAudioKey: KEY});
  assert.equal(fs.statSync(secretsFile(w.env)).mode & 0o777, 0o600);
  assert.doesNotMatch(JSON.stringify(r), new RegExp(KEY), 'the answer to the page never holds the key');
  assert.doesNotMatch(logText(w), new RegExp(KEY));
  assert.equal(w.logs.at(-1).message, 'Fish Audio key saved');
});

test('saving: a malformed key or a non-string is refused with a reason, and nothing is written', () => {
  const w = keys();
  for (const bad of ['short', 'has a space in it', 'x'.repeat(201), 42, undefined, {key: KEY}]) {
    const r = w.fish.set(bad);
    assert.equal(r.ok, false, String(bad));
    assert.equal(typeof r.reason, 'string');
  }
  assert.equal(fs.existsSync(secretsFile(w.env)), false);
  assert.ok(w.logs.every((l) => l.level === 'warn'), 'each refusal is logged');
  assert.doesNotMatch(logText(w), /has a space in it/, 'a refused key is not logged either');
});

test('removing: null removes the saved key; FISH_AUDIO_API_KEY still applies and the status says so', () => {
  const w = keys({env: {FISH_AUDIO_API_KEY: 'env-key-abcd1234'}});
  assert.deepEqual(w.fish.status(), {set: true, fromEnv: true, last4: '1234'});
  assert.deepEqual(w.fish.set(KEY), {ok: true, status: {set: true, fromEnv: true, last4: '1234'}});
  assert.equal(w.logs.at(-1).extra.environmentWins, true);
  assert.deepEqual(w.fish.set(null), {ok: true, status: {set: true, fromEnv: true, last4: '1234'}});
  assert.equal(fs.existsSync(secretsFile(w.env)), false);
  const plain = keys();
  plain.fish.set(KEY);
  assert.deepEqual(plain.fish.set(null), {ok: true, status: {set: false, fromEnv: false, last4: null}});
  assert.equal(plain.logs.at(-1).message, 'Fish Audio key removed');
});

test('saving: a write that fails is reported and logged, without the key', (t) => {
  if (process.getuid?.() === 0) return t.skip('root ignores permission bits');
  const w = keys();
  fs.mkdirSync(w.env.ENSEMBLE_APP_DATA, {recursive: true});
  fs.chmodSync(w.env.ENSEMBLE_APP_DATA, 0o555);
  t.after(() => fs.chmodSync(w.env.ENSEMBLE_APP_DATA, 0o755));
  const r = w.fish.set(KEY);
  assert.equal(r.ok, false);
  assert.match(r.reason, /could not be saved: .*EACCES/);
  assert.equal(w.logs.at(-1).level, 'error');
  assert.doesNotMatch(logText(w), new RegExp(KEY));
});

test('status: a broken secrets file reads as not set and is logged', () => {
  const w = keys();
  fs.mkdirSync(w.env.ENSEMBLE_APP_DATA, {recursive: true});
  fs.writeFileSync(secretsFile(w.env), `{"fishAudioKey": "${KEY}"`);
  assert.deepEqual(w.fish.status(), {set: false, fromEnv: false, last4: null});
  assert.equal(w.logs.at(-1).level, 'warn');
  assert.doesNotMatch(logText(w), new RegExp(KEY));
});

test('test: asks the credit endpoint with the key as a bearer token and shows the credit', async () => {
  const w = keys({answer: () => Response.json({credit: '9.950000', user_id: 'u1'})});
  w.fish.set(KEY);
  const r = await w.fish.test();
  assert.deepEqual(r, {ok: true, credit: '9.950000'});
  assert.equal(w.requests.length, 1);
  assert.equal(w.requests[0].url, FISH_CREDIT_URL);
  assert.equal(FISH_CREDIT_URL, 'https://api.fish.audio/wallet/self/api-credit');
  assert.equal(/** @type {any} */ (w.requests[0].init.headers).Authorization, `Bearer ${KEY}`);
  assert.ok(w.requests[0].init.signal instanceof AbortSignal, 'the request has a timeout');
  assert.doesNotMatch(logText(w), new RegExp(KEY));
  // Without a credit figure the key still counts as accepted.
  const bare = keys({answer: () => new Response('')});
  bare.fish.set(KEY);
  assert.deepEqual(await bare.fish.test(), {ok: true, credit: null});
});

test('test: no key is the exact no-key message, and nothing is sent', async () => {
  const w = keys();
  assert.deepEqual(await w.fish.test(), {ok: false, code: 'no-key', reason: NO_KEY_MESSAGE});
  assert.equal(NO_KEY_MESSAGE, 'No Fish Audio API key set. Add one in Home → Settings → Voices.');
  assert.equal(w.requests.length, 0);
});

test('test: FISH_AUDIO_API_KEY is the key tested when it is set', async () => {
  const w = keys({env: {FISH_AUDIO_API_KEY: 'env-key-abcd1234'}, answer: () => Response.json({credit: 3})});
  w.fish.set(KEY);
  assert.deepEqual(await w.fish.test(), {ok: true, credit: 3});
  assert.equal(/** @type {any} */ (w.requests[0].init.headers).Authorization, 'Bearer env-key-abcd1234');
});

test('test: 401 is a refused key; other answers and network failures say what happened', async () => {
  const refused = keys({answer: () => new Response('{"message":"invalid token"}', {status: 401})});
  refused.fish.set(KEY);
  assert.deepEqual(await refused.fish.test(), {ok: false, reason: 'Fish Audio refused this key.'});

  const failing = keys({answer: () => Response.json({message: 'upstream unavailable'}, {status: 503})});
  failing.fish.set(KEY);
  assert.deepEqual(await failing.fish.test(), {ok: false, reason: 'Fish Audio answered 503: upstream unavailable.'});

  const html = keys({answer: () => new Response('<html>bad gateway</html>', {status: 502})});
  html.fish.set(KEY);
  assert.deepEqual(await html.fish.test(), {ok: false, reason: 'Fish Audio answered 502.'});

  const offline = keys({
    answer: () => {
      throw Object.assign(new TypeError('fetch failed'), {cause: Object.assign(new Error('getaddrinfo ENOTFOUND api.fish.audio'), {code: 'ENOTFOUND'})});
    },
  });
  offline.fish.set(KEY);
  assert.deepEqual(await offline.fish.test(), {ok: false, reason: 'Fish Audio could not be reached (ENOTFOUND).'});

  for (const w of [refused, failing, html, offline]) {
    assert.equal(w.logs.at(-1).level, 'warn');
    assert.doesNotMatch(logText(w), new RegExp(KEY));
  }
});

test('test: an answer that does not come in time is a timeout', async () => {
  const w = keys({
    timeoutMs: 30,
    answer: (_url, init) =>
      new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      }),
  });
  w.fish.set(KEY);
  // AbortSignal.timeout's timer does not hold the event loop open; without a timer that does,
  // Node 22's test runner sees an empty loop and cancels the test before the abort fires.
  const keepAlive = setTimeout(() => {}, 5000);
  const r = await w.fish.test().finally(() => clearTimeout(keepAlive));
  assert.equal(r.ok, false);
  assert.match(/** @type {any} */ (r).reason, /did not answer within 0 s/);
  assert.equal(w.logs.at(-1).extra.timedOut, true);
});
