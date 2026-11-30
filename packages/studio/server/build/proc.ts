// Async child processes for the build (Whisper, the stack's alignment script). Never blocks the
// server's event loop, keeps bounded output tails for error reports, and kills on timeout.
import {spawn} from 'node:child_process';
import path from 'node:path';
import {log} from '../log';
import {trackChild} from '../children';

export type ProcResult = {code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; ms: number};
export type ProcOptions = {
  label: string;
  cwd: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  /** Called with each complete stdout line (progress parsing). */
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  /** Bytes of each stream kept for the result (the tail). */
  keepBytes?: number;
  /** Aborting it terminates the process; the run then rejects with a `ProcAbortedError`. */
  signal?: AbortSignal;
};

/** The run was stopped on request (its `signal` was aborted), not by a failure of the process. */
export class ProcAbortedError extends Error {
  constructor(label: string) {
    super(`${label}: stopped`);
    this.name = 'ProcAbortedError';
  }
}

const KILL_GRACE_MS = 5000;

export const runProcess = (cmd: string, args: string[], opts: ProcOptions): Promise<ProcResult> =>
  new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      log('info', 'build:proc', 'process not started: already stopped', {label: opts.label, cmd});
      reject(new ProcAbortedError(opts.label));
      return;
    }
    const t0 = performance.now();
    const keep = opts.keepBytes ?? 256 * 1024;
    let stdout = '';
    let stderr = '';
    let outBuf = '';
    let errBuf = '';
    log('debug', 'build:proc', 'spawning', {label: opts.label, cmd, args, cwd: opts.cwd});
    const child = trackChild(spawn(cmd, args, {cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe']}), path.basename(cmd), [opts.cwd, ...args]);
    let timedOut = false;
    let aborted = false;
    const terminate = () => {
      child.kill('SIGTERM');
      setTimeout(() => child.exitCode === null && child.signalCode === null && child.kill('SIGKILL'), KILL_GRACE_MS).unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      log('error', 'build:proc', 'process timed out; terminating', {label: opts.label, cmd, timeoutMs: opts.timeoutMs});
      terminate();
    }, opts.timeoutMs);
    const onAbort = () => {
      aborted = true;
      log('info', 'build:proc', 'process stopped on request; terminating', {label: opts.label, cmd, pid: child.pid, ms: Math.round(performance.now() - t0)});
      terminate();
    };
    opts.signal?.addEventListener('abort', onAbort, {once: true});
    const lines = (chunk: string, buf: string, fn?: (l: string) => void) => {
      const all = buf + chunk;
      const parts = all.split(/\r?\n|\r/);
      const rest = parts.pop() ?? '';
      if (fn) for (const l of parts) if (l.trim()) fn(l);
      return rest;
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c: string) => {
      stdout = (stdout + c).slice(-keep);
      outBuf = lines(c, outBuf, opts.onStdoutLine);
    });
    child.stderr.on('data', (c: string) => {
      stderr = (stderr + c).slice(-keep);
      errBuf = lines(c, errBuf, opts.onStderrLine);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      log('error', 'build:proc', 'process could not be started', {label: opts.label, cmd, args}, e);
      reject(new Error(`${opts.label}: could not run ${cmd}: ${e.message}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (outBuf.trim()) opts.onStdoutLine?.(outBuf);
      if (errBuf.trim()) opts.onStderrLine?.(errBuf);
      const ms = Math.round(performance.now() - t0);
      if (timedOut) {
        reject(new Error(`${opts.label}: timed out after ${Math.round(opts.timeoutMs / 1000)} s`));
        return;
      }
      if (aborted) {
        reject(new ProcAbortedError(opts.label));
        return;
      }
      log(code === 0 ? 'debug' : 'warn', 'build:proc', 'process exited', {label: opts.label, code, signal, ms});
      resolve({code, signal, stdout, stderr, ms});
    });
  });

/** Last `n` characters of a stream for error messages, trimmed to whole lines. */
export const tail = (s: string, n = 1500) => {
  const t = s.slice(-n);
  const nl = t.indexOf('\n');
  return (s.length > n && nl >= 0 ? t.slice(nl + 1) : t).trim();
};
