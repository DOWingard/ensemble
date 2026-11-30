// The settings store's options: a valid value is saved, an invalid one refused with its reason and
// the saved value kept. Runs against a settings.json in a temporary app data folder.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

process.env.ENSEMBLE_APP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-store-'));
const {FISH_MODELS, readSettings} = await import('@ensemble/settings');
const {createSettingsStore} = await import('../src/settingsStore.js');

const store = () => {
  const w = {logs: /** @type {{level: string, message: string, extra: any}[]} */ ([]), changes: 0};
  w.store = createSettingsStore({log: (level, _c, message, extra) => void w.logs.push({level, message, extra}), appFiles: '/opt/ensemble', onChange: () => void w.changes++});
  w.store.load();
  return w;
};

test('fishModel: offered from FISH_MODELS, saved when listed, refused otherwise', () => {
  const w = store();
  const view = w.store.view();
  assert.deepEqual(view.choices.fishModels, FISH_MODELS);
  assert.equal(view.settings.fishModel, 's2.1-pro-free');
  assert.deepEqual(w.store.setOption('fishModel', 's2.1-pro'), {ok: true});
  assert.equal(readSettings().settings.fishModel, 's2.1-pro');
  assert.equal(w.changes, 1);
  for (const bad of ['s1', 's3-pro', '', null, 2]) {
    const r = w.store.setOption('fishModel', bad);
    assert.equal(r.ok, false, String(bad));
    assert.match(/** @type {any} */ (r).reason, /choose one of s2\.1-pro, s2\.1-pro-free, s2-pro, drama-3/);
  }
  assert.equal(readSettings().settings.fishModel, 's2.1-pro', 'a refused value leaves the saved one');
  assert.equal(w.changes, 1);
  assert.equal(w.logs.filter((l) => l.message === 'option refused').length, 5);
});

test('an unknown option is refused', () => {
  const w = store();
  assert.deepEqual(w.store.setOption(/** @type {any} */ ('fishAudioKey'), 'abcdefgh'), {ok: false, reason: 'unknown setting "fishAudioKey"'});
  assert.doesNotMatch(fs.readFileSync(readSettings().file, 'utf8'), /abcdefgh/);
});
