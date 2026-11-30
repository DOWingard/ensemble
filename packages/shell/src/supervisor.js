// Starts one server as a child process and keeps it running: waits until it answers its health
// request, restarts it with a growing delay when it dies, and stops it cleanly (the server's own
// shutdown stops its agents and renders) before the application exits.
import {spawn} from 'node:child_process';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import {serveChild} from '@ensemble/bridge';
import {rotate} from './log.js';

const HEALTH_INTERVAL_MS = 250;
const HEALTH_TIMEOUT_MS = 2_000;
const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
/** This many unexpected exits inside the window means the server cannot run; stop trying. */
const CRASH_LIMIT = 5;
const CRASH_WINDOW_MS = 2 * 60_000;
/** A run this long counts as healthy and resets the restart delay. */
const STABLE_MS = 60_000;

/**
 * @typedef {{
 *   name: string,
 *   command: string,
 *   args: string[],
 *   cwd: string,
 *   env: NodeJS.ProcessEnv,
 *   healthUrl: string,
 *   healthHeaders: Record<string, string>,
 *   logFile: string,
 *   handlers: Record<string, (params: any) => unknown>,
 *   startTimeoutMs?: number,
 *   stopGraceMs?: number,
 * }} ServerSpec
 * @typedef {'stopped' | 'starting' | 'ready' | 'restarting' | 'failed' | 'stopping'} ServerState
 */

export class ServerProcess extends EventEmitter {
  /** @param {ServerSpec} spec @param {import('./log.js').Log} log */
  constructor(spec, log) {
    super();
    this.spec = spec;
    this.log = log;
    /** @type {ServerState} */
    this.state = 'stopped';
    /** @type {import('node:child_process').ChildProcess | null} */
    this.child = null;
    /** Why the server is 'failed', for the user. */
    this.failure = /** @type {string | null} */ (null);
    /** @type {number[]} */
    this.crashes = [];
    this.attempt = 0;
    this.startedAt = 0;
    /** @type {NodeJS.Timeout | null} */
    this.restartTimer = null;
    /** Last lines the server wrote to stderr, to explain a failed start. */
    this.stderrTail = '';
  }

  /** @param {ServerState} state */
  setState(state) {
    if (this.state === state) return;
    const from = this.state;
    this.state = state;
    this.log(state === 'failed' ? 'error' : 'info', 'supervisor', 'server state changed', {server: this.spec.name, from, to: state, failure: this.failure});
    this.emit('state', state);
  }

  /** Starts the server and resolves once it is ready (or rejects when the first start fails). */
  async start() {
    if (this.state === 'starting' || this.state === 'ready') return;
    this.failure = null;
    await this.spawnOnce();
  }

  async spawnOnce() {
    const {spec} = this;
    this.setState(this.attempt === 0 ? 'starting' : 'restarting');
    const t0 = performance.now();
    let out;
    try {
      rotate(spec.logFile);
      out = fs.openSync(spec.logFile, 'a');
    } catch (e) {
      this.log('error', 'supervisor', 'server log file unavailable; its output is discarded', {server: spec.name, file: spec.logFile}, e);
      out = null;
    }
    this.stderrTail = '';
    /** @type {import('node:child_process').ChildProcess} */
    let child;
    try {
      child = spawn(spec.command, spec.args, {cwd: spec.cwd, env: spec.env, stdio: ['ignore', out ?? 'ignore', 'pipe', 'ipc']});
    } catch (e) {
      if (out !== null) fs.closeSync(out);
      this.failure = `could not start: ${/** @type {Error} */ (e).message}`;
      this.log('error', 'supervisor', 'spawn threw', {server: spec.name, command: spec.command}, e);
      this.setState('failed');
      throw e;
    }
    if (out !== null) fs.closeSync(out);
    this.child = child;
    this.startedAt = Date.now();
    this.log('info', 'supervisor', 'server process started', {server: spec.name, pid: child.pid, command: spec.command, args: spec.args, cwd: spec.cwd, logFile: spec.logFile});
    serveChild(child, spec.handlers, (level, message, extra) => this.log(level, `bridge:${spec.name}`, message, extra));

    // stderr goes to the same log file, and its tail is kept to explain a failed start.
    const errStream = out !== null ? fs.createWriteStream(spec.logFile, {flags: 'a'}) : null;
    errStream?.on('error', (e) => this.log('warn', 'supervisor', 'server log write failed', {server: spec.name}, e));
    child.stderr?.on('data', (d) => {
      errStream?.write(d);
      this.stderrTail = (this.stderrTail + d.toString()).slice(-4000);
    });

    let spawnError = /** @type {Error | null} */ (null);
    child.once('error', (e) => {
      spawnError = e;
      this.log('error', 'supervisor', 'server process error', {server: spec.name, command: spec.command}, e);
    });
    const exited = new Promise((resolve) =>
      child.once('exit', (code, signal) => {
        errStream?.end();
        resolve({code, signal});
      }),
    );
    exited.then((/** @type {any} */ r) => this.onExit(child, r.code, r.signal));

    // Ready when the health request succeeds; a process that exits first has failed to start.
    const deadline = Date.now() + (spec.startTimeoutMs ?? 90_000);
    for (;;) {
      if (this.child !== child || child.exitCode !== null || child.signalCode !== null || spawnError) {
        const why = spawnError ? spawnError.message : this.lastErrorLine() || `exited with code ${child.exitCode ?? child.signalCode}`;
        throw new Error(`${spec.name} did not start: ${why}`);
      }
      if (await this.healthy()) break;
      if (Date.now() > deadline) {
        this.log('error', 'supervisor', 'server did not become ready in time; stopping it', {server: spec.name, timeoutMs: spec.startTimeoutMs ?? 90_000});
        child.kill('SIGKILL');
        throw new Error(`${spec.name} did not answer within ${Math.round((spec.startTimeoutMs ?? 90_000) / 1000)} s`);
      }
      await new Promise((r) => setTimeout(r, HEALTH_INTERVAL_MS));
    }
    this.log('info', 'supervisor', 'server ready', {server: spec.name, pid: child.pid, ms: Math.round(performance.now() - t0), attempt: this.attempt});
    this.setState('ready');
  }

  /** The last error the server logged before dying (its own JSON line), in plain words. */
  lastErrorLine() {
    const lines = this.stderrTail.trim().split('\n').reverse();
    for (const line of lines) {
      try {
        const e = JSON.parse(line);
        if (e.level === 'error') return [e.message, e.error].filter(Boolean).join(': ');
      } catch {
        // not a JSON line
      }
    }
    return lines[0]?.slice(0, 300) ?? '';
  }

  async healthy() {
    try {
      const res = await fetch(this.spec.healthUrl, {headers: this.spec.healthHeaders, signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)});
      return res.ok;
    } catch {
      return false;
    }
  }

  /** @param {import('node:child_process').ChildProcess} child @param {number | null} code @param {string | null} signal */
  onExit(child, code, signal) {
    if (this.child !== child) return;
    this.child = null;
    const ranMs = Date.now() - this.startedAt;
    if (this.state === 'stopping' || this.state === 'stopped') {
      this.log('info', 'supervisor', 'server exited', {server: this.spec.name, code, signal});
      this.setState('stopped');
      return;
    }
    const wasStarting = this.state === 'starting';
    this.log('error', 'supervisor', 'server exited unexpectedly', {server: this.spec.name, code, signal, ranMs, lastError: this.lastErrorLine()});
    if (wasStarting) {
      // The first start failed: this is a configuration problem, not a crash to retry blindly.
      this.failure = this.lastErrorLine() || `exited with code ${code ?? signal}`;
      this.setState('failed');
      return;
    }
    const now = Date.now();
    this.crashes = this.crashes.filter((t) => now - t < CRASH_WINDOW_MS);
    this.crashes.push(now);
    if (this.crashes.length >= CRASH_LIMIT) {
      this.failure = `stopped ${this.crashes.length} times within ${CRASH_WINDOW_MS / 60_000} minutes: ${this.lastErrorLine() || `exit code ${code ?? signal}`}`;
      this.setState('failed');
      return;
    }
    if (ranMs > STABLE_MS) this.attempt = 0;
    const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)];
    this.attempt++;
    this.setState('restarting');
    this.log('warn', 'supervisor', 'restarting the server', {server: this.spec.name, attempt: this.attempt, delayMs: delay, backoff: 'stepped, 1 s to 30 s'});
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.spawnOnce().catch((e) => {
        this.log('error', 'supervisor', 'restart failed', {server: this.spec.name, attempt: this.attempt}, e);
        if (this.state !== 'failed' && !this.child && !this.restartTimer) {
          this.failure = /** @type {Error} */ (e).message;
          this.setState('failed');
        }
      });
    }, delay);
  }

  /** Restart after a failure, at the user's request. */
  async retry() {
    if (this.child) return;
    this.crashes = [];
    this.attempt = 0;
    this.failure = null;
    this.state = 'stopped';
    await this.spawnOnce();
  }

  /** Asks the server to shut down and waits; kills it when the grace period runs out. */
  async stop() {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.child;
    if (!child) {
      this.setState('stopped');
      return;
    }
    this.setState('stopping');
    const grace = this.spec.stopGraceMs ?? 15_000;
    const t0 = performance.now();
    const gone = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    const timer = setTimeout(() => {
      this.log('error', 'supervisor', 'server did not stop in time; killing it', {server: this.spec.name, graceMs: grace, pid: child.pid});
      child.kill('SIGKILL');
    }, grace);
    await gone;
    clearTimeout(timer);
    this.log('info', 'supervisor', 'server stopped', {server: this.spec.name, ms: Math.round(performance.now() - t0)});
  }
}
