// The build's process runner: a run can be stopped on request, which is told apart from a failure.
import assert from 'node:assert/strict';
import os from 'node:os';
import test from 'node:test';

process.env.STUDIO_LOG_LEVEL ??= 'error';

const {ProcAbortedError, runProcess} = await import('../server/build/proc');

const IDLE = ['-e', 'setInterval(() => {}, 1000)'];
const opts = (signal?: AbortSignal) => ({label: 'idle', cwd: os.tmpdir(), timeoutMs: 30_000, signal});

test('a process that runs to its end resolves with its exit code, signal or not', async () => {
  const r = await runProcess(process.execPath, ['-e', 'console.log("done")'], opts(new AbortController().signal));
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), 'done');
});

test('aborting the signal terminates the process and rejects as stopped, not as failed', async () => {
  const controller = new AbortController();
  const t0 = performance.now();
  const run = runProcess(process.execPath, IDLE, opts(controller.signal));
  setTimeout(() => controller.abort(), 150);
  await assert.rejects(run, (e: Error) => e instanceof ProcAbortedError && e.message === 'idle: stopped');
  assert.ok(performance.now() - t0 < 10_000, 'it did not wait for the timeout');
});

test('a signal aborted beforehand starts nothing', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(runProcess('/nonexistent/binary', [], opts(controller.signal)), ProcAbortedError);
});
