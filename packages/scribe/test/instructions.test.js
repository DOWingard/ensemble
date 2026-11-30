import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-profiles-'));
process.env.ENSEMBLE_APP_DATA = appData;
const { importInstructions, readInstructions, writeInstructions } = await import('../server/instructions.js');

const profile = (id, name, text) => {
  fs.mkdirSync(path.join(appData, 'profiles', id), { recursive: true });
  fs.writeFileSync(path.join(appData, 'profiles', id, 'profile.json'), JSON.stringify({ name }));
  if (text !== undefined) fs.writeFileSync(path.join(appData, 'profiles', id, 'scribe-agent.md'), text);
};
const activate = (id) => fs.writeFileSync(path.join(appData, 'settings.json'), JSON.stringify({ activeProfile: id }));
const status = (fn) => {
  try {
    fn();
  } catch (err) {
    return `${err.status} ${err.detail?.code ?? ''}`.trim();
  }
  return 'ok';
};

test('instructions are per profile; an empty one offers the profiles that have some', () => {
  profile('main', 'Main Channel');
  profile('zeta', 'Zeta', 'Use incredible-writing-skill.\n');
  profile('alpha', 'Alpha', 'Short sentences.\n');
  profile('blank', 'Blank', '   \n');
  activate('main');
  const r = readInstructions();
  assert.deepEqual(r.profile, { id: 'main', name: 'Main Channel' });
  assert.equal(r.text, '');
  assert.equal(r.file, path.join(appData, 'profiles', 'main', 'scribe-agent.md'));
  assert.deepEqual(r.importable, [{ id: 'alpha', name: 'Alpha' }, { id: 'zeta', name: 'Zeta' }]);

  assert.deepEqual(importInstructions('zeta'), { from: { id: 'zeta', name: 'Zeta' }, text: 'Use incredible-writing-skill.\n' });
  assert.equal(readInstructions().text, '', 'importing writes nothing');
  assert.equal(status(() => importInstructions('blank')), '404');
  assert.equal(status(() => importInstructions('../etc')), '400');

  const saved = writeInstructions('main', 'Use incredible-writing-skill.\n');
  assert.equal(saved.text, 'Use incredible-writing-skill.\n');
  assert.deepEqual(saved.importable, [], 'nothing is offered once there are instructions');
});

test('a dialog opened before a profile switch cannot write into the new profile', () => {
  profile('one', 'One');
  profile('two', 'Two');
  activate('two');
  assert.equal(status(() => writeInstructions('one', 'x')), '409 profile-changed');
  assert.equal(fs.existsSync(path.join(appData, 'profiles', 'two', 'scribe-agent.md')), false);
  assert.equal(status(() => writeInstructions('two', 'x'.repeat(256 * 1024 + 1))), '413');
  assert.equal(status(() => writeInstructions('two', 'fine')), 'ok');
  assert.equal(readInstructions('two').text, 'fine');
});
