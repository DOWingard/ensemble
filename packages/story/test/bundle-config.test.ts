// The story bundles take the math stack's aliases. The bundler asks for the configuration from
// this package's folder, not from the stack's, so the aliases must not depend on where the process
// happens to be.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
// @ts-expect-error a plain script module without types
import {root, stackRoot, webpackOverride} from '../scripts/bundle-config.mjs';

test('the story bundle resolves the style, the stack and its fonts from any working directory', () => {
  const cwd = process.cwd();
  const style = process.env.CHANNEL_STYLE;
  const project = process.env.VIDEO_PROJECT;
  process.env.CHANNEL_STYLE = path.join(stackRoot, 'style', 'neutral.style.json');
  delete process.env.VIDEO_PROJECT;
  try {
    // Where the bundler stands when it asks, then somewhere unrelated.
    for (const dir of [root, os.tmpdir()]) {
      process.chdir(dir);
      const config = webpackOverride({resolve: {alias: {kept: '/kept'}, modules: ['node_modules']}});
      const alias = config.resolve.alias as Record<string, string>;
      assert.equal(alias.kept, '/kept');
      assert.equal(alias['channel-style'], process.env.CHANNEL_STYLE);
      assert.equal(alias['@stack'], path.join(stackRoot, 'src'));
      assert.equal(alias['@story'], path.join(root, 'src'));
      assert.equal(alias['video-project'], path.join(stackRoot, 'src', 'no-project.tsx'));
      const fonts = Object.entries(alias).filter(([name]) => name.startsWith('@remotion/google-fonts/'));
      assert.ok(fonts.length > 0, 'the local font families are aliased');
      for (const [name, file] of fonts) assert.ok(fs.existsSync(file), `${name} points at a file of the stack (${file})`);
      assert.deepEqual(config.resolve.modules, ['node_modules', path.join(stackRoot, 'node_modules'), path.join(root, 'node_modules')]);
    }
  } finally {
    process.chdir(cwd);
    if (style === undefined) delete process.env.CHANNEL_STYLE;
    else process.env.CHANNEL_STYLE = style;
    if (project !== undefined) process.env.VIDEO_PROJECT = project;
  }
});
