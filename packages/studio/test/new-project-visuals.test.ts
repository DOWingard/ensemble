// A new project records the visuals of its storytelling scenes only when the creator chose them:
// a channel without the math stack, or a quantitative project, gets none.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {verseSandbox} from './fixtures/verse';

// The configuration is read when the server modules load, so the sandbox is set up first.
const box = verseSandbox('new-project-visuals-test');
const store = await import('../server/projects/store');

test.after(() => box.cleanup());

const make = async (name: string, extra: {mode?: 'auto' | 'quantitative'; visuals?: '2d' | '3d' | 'mixed'}) => {
  const tmp = path.join(box.projects, `${name}.wav`);
  fs.writeFileSync(tmp, 'riff');
  return store.createProject({name, brief: '', audioTmpPath: tmp, audioOriginalName: 'voice.wav', ...extra});
};

test('a new project stores visuals only when they are given, for a project that is not quantitative', async () => {
  assert.equal((await make('Visuals none', {mode: 'auto'})).visuals, undefined);
  assert.equal((await make('Visuals three', {mode: 'auto', visuals: '3d'})).visuals, '3d');
  assert.equal((await make('Visuals quant', {mode: 'quantitative', visuals: '3d'})).visuals, undefined);
});
