import assert from 'node:assert/strict';
import {fork, spawn} from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {serveChild} from '../src/index.js';

const childFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'child.js');
const stdoutOf = (child) =>
  new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('error', reject);
    child.on('exit', () => resolve(JSON.parse(out)));
  });

test('a child calls the host: results, refusals with their code, unknown methods, timeouts', async () => {
  const child = fork(childFile, [], {env: {...process.env, ENSEMBLE_HOST: '1'}, stdio: ['ignore', 'pipe', 'inherit', 'ipc']});
  serveChild(
    child,
    {
      add: ({a, b}) => a + b,
      refuse: () => {
        throw Object.assign(new Error('outside the workspace'), {code: 'outside'});
      },
      slow: () => new Promise((r) => setTimeout(r, 2000)),
    },
    () => {},
  );
  assert.deepEqual(await stdoutOf(child), {hasHost: true, sum: 5, refused: {message: 'outside the workspace', code: 'outside'}, unknown: 'unknown-method', timeout: 'timeout'});
});

test('without the application every call is refused as no-host', async () => {
  const env = {...process.env};
  delete env.ENSEMBLE_HOST;
  const out = await stdoutOf(spawn(process.execPath, [childFile], {env, stdio: ['ignore', 'pipe', 'inherit']}));
  assert.equal(out.hasHost, false);
  assert.equal(out.sumError, 'no-host');
  assert.equal(out.timeout, 'no-host');
});
