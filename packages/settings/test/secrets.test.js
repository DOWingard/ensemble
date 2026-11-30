import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {FISH_MODELS, defaultSettings, fishKeyStatus, loadFishKey, normalizeSettings, readFishKey, readSettings, secretsFile, settingsFile, writeFishKey, writeSettings} from '../src/index.js';

const KEY = 'fa-0123456789abcdefWXYZ';
/** An environment whose app data lives in a fresh temporary folder, with no key of its own. */
const sandbox = () => ({ENSEMBLE_APP_DATA: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-secrets-')), 'appdata')});

test('fishModel: s2.1-pro-free by default; a listed model is kept; anything else is replaced and said', () => {
  assert.deepEqual(FISH_MODELS, ['s2.1-pro', 's2.1-pro-free', 's2-pro', 'drama-3']);
  assert.equal(defaultSettings().fishModel, 's2.1-pro-free');
  const env = sandbox();
  const s = defaultSettings();
  s.fishModel = 'drama-3';
  writeSettings(s, {env});
  assert.equal(readSettings({env}).settings.fishModel, 'drama-3');
  for (const bad of ['s1', 's3-pro', '', 7, null]) {
    const r = normalizeSettings({fishModel: bad});
    assert.equal(r.settings.fishModel, 's2.1-pro-free', String(bad));
    assert.equal(r.problems.length, 1, String(bad));
    assert.match(r.problems[0], /fishModel must be one of s2\.1-pro, s2\.1-pro-free, s2-pro, drama-3/);
  }
});

test('Fish key: none anywhere is null and "not set"', () => {
  const env = sandbox();
  assert.equal(readFishKey(env), null);
  assert.deepEqual(fishKeyStatus(env), {set: false, fromEnv: false, last4: null});
  assert.deepEqual(loadFishKey(env), {key: null, fromEnv: false, error: null}, 'a missing file is not an error');
});

test('Fish key: saved in secrets.json, owner-only and atomically; never in settings.json', () => {
  const env = sandbox();
  const file = writeFishKey(KEY, env);
  assert.equal(file, secretsFile(env));
  assert.equal(path.dirname(file), env.ENSEMBLE_APP_DATA);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {fishAudioKey: KEY});
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['secrets.json'], 'no temporary file is left behind');
  assert.equal(readFishKey(env), KEY);
  assert.deepEqual(fishKeyStatus(env), {set: true, fromEnv: false, last4: 'WXYZ'});
  // A settings file that somehow carries the key drops it on the next write.
  writeSettings(/** @type {any} */ ({...defaultSettings(), fishAudioKey: KEY}), {env});
  assert.doesNotMatch(fs.readFileSync(settingsFile(env), 'utf8'), new RegExp(KEY));
});

test('Fish key: a leftover temporary file with loose permissions does not loosen the saved file', () => {
  const env = sandbox();
  fs.mkdirSync(env.ENSEMBLE_APP_DATA, {recursive: true});
  const tmp = `${secretsFile(env)}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, 'stale', {mode: 0o644});
  writeFishKey(KEY, env);
  assert.equal(fs.statSync(secretsFile(env)).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(tmp), false);
});

test('Fish key: FISH_AUDIO_API_KEY wins over the file; a blank one does not count', () => {
  const env = sandbox();
  writeFishKey(KEY, env);
  const dev = {...env, FISH_AUDIO_API_KEY: '  env-key-9876 \n'};
  assert.equal(readFishKey(dev), 'env-key-9876');
  assert.deepEqual(fishKeyStatus(dev), {set: true, fromEnv: true, last4: '9876'});
  assert.equal(readFishKey({...env, FISH_AUDIO_API_KEY: '   '}), KEY);
  assert.equal(fishKeyStatus({...env, FISH_AUDIO_API_KEY: ''}).fromEnv, false);
});

test('Fish key: null removes it, keeping other entries; the file goes when nothing is left', () => {
  const env = sandbox();
  writeFishKey(KEY, env);
  fs.writeFileSync(secretsFile(env), JSON.stringify({fishAudioKey: KEY, other: 'kept'}));
  writeFishKey(null, env);
  assert.deepEqual(JSON.parse(fs.readFileSync(secretsFile(env), 'utf8')), {other: 'kept'});
  assert.equal(readFishKey(env), null);
  fs.writeFileSync(secretsFile(env), JSON.stringify({fishAudioKey: KEY}));
  writeFishKey(null, env);
  assert.equal(fs.existsSync(secretsFile(env)), false);
  writeFishKey(null, env); // removing what is not there is not an error
});

test('Fish key: a broken secrets file reads as no key, with a reason that never quotes the file', () => {
  const env = sandbox();
  fs.mkdirSync(env.ENSEMBLE_APP_DATA, {recursive: true});
  const cases = [`{"fishAudioKey": "${KEY}"`, '[1, 2]', JSON.stringify({fishAudioKey: 42}), JSON.stringify({fishAudioKey: '   '})];
  for (const text of cases) {
    fs.writeFileSync(secretsFile(env), text);
    assert.equal(readFishKey(env), null, text);
    const r = loadFishKey(env);
    assert.equal(r.key, null);
    assert.match(r.error ?? '', /secrets file|fishAudioKey/, text);
    assert.doesNotMatch(r.error ?? '', new RegExp(KEY), 'the reason never repeats the key');
  }
  // A broken file is replaced by the next save.
  writeFishKey(KEY, env);
  assert.equal(readFishKey(env), KEY);
});

test('Fish key: an unreadable file never throws on read', (t) => {
  if (process.getuid?.() === 0) return t.skip('root ignores permission bits');
  const env = sandbox();
  writeFishKey(KEY, env);
  fs.chmodSync(secretsFile(env), 0o000);
  t.after(() => fs.chmodSync(secretsFile(env), 0o600));
  assert.equal(readFishKey(env), null);
  assert.match(loadFishKey(env).error ?? '', /cannot be read \(EACCES\)/);
});

test('Fish key: a malformed key is refused before writing; a failed write throws', (t) => {
  const env = sandbox();
  for (const bad of ['has space', '', 'tab\there', 'ünïcode-key', /** @type {any} */ (42)]) assert.throws(() => writeFishKey(bad, env), TypeError, String(bad));
  assert.equal(fs.existsSync(secretsFile(env)), false);
  if (process.getuid?.() === 0) return t.skip('root ignores permission bits');
  fs.mkdirSync(env.ENSEMBLE_APP_DATA, {recursive: true});
  fs.chmodSync(env.ENSEMBLE_APP_DATA, 0o555);
  t.after(() => fs.chmodSync(env.ENSEMBLE_APP_DATA, 0o755));
  assert.throws(() => writeFishKey(KEY, env), /EACCES/);
});
