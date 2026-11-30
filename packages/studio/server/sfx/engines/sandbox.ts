// Where an agent's sound code runs when an engine is a native program (Python, Pure Data): a fresh
// job folder in the temporary folder, a child process in its own process group with a minimal
// environment and resource limits (memory, CPU time, file size), a wall clock that kills the whole
// group, and, when bubblewrap may make namespaces here, a sandbox with no network, a read-only
// system and nothing writable but the job folder. Without bubblewrap the limits and the kill timer
// still apply; the network is then not blocked (the mode is reported with every render).
//
// Nothing outlives a job: the folder is removed in a `finally` (retried while it cannot be), the
// group is killed when the job ends for any reason, folders an earlier process left are swept at
// start-up, and shutdown stops every running job.
import {spawn, type ChildProcess} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {trackChild} from '../../children';
import {log} from '../../log';
import {ToolError} from '../../mcp/registry';
import {sweepTemporaries} from '../../mcp/launch';
import {sfxDeps} from '../deps';

/** A refusal of a sound engine, shown to the agent with its code (engine-error, timeout, …). */
export class SfxError extends ToolError {}

/** Name prefix of job folders in the temporary folder. */
export const JOB_PREFIX = 'ensemble-sfx-';
/** A job folder older than this belongs to no running job (the longest wait plus run is minutes). */
const STALE_JOB_MS = 10 * 60_000;
const KILL_GRACE_MS = 2000;
const RETRY_REMOVE_MS = 60_000;
const OUTPUT_TAIL = 64 * 1024;

sweepTemporaries({what: 'sound engine job', prefix: JOB_PREFIX, dir: () => sfxDeps.tmpRoot(), maxAgeMs: STALE_JOB_MS});

export type SandboxMode = 'bwrap' | 'limits-only';

/** Replaced by tests: where bubblewrap is, and how it is probed. */
export const sandboxDeps = {
  /** bwrap on the PATH, or null. */
  bwrapBin: (): string | null => {
    for (const dir of (process.env.PATH ?? '/usr/bin:/bin').split(':')) {
      const p = path.join(dir || '.', 'bwrap');
      try {
        fs.accessSync(p, fs.constants.X_OK);
        return p;
      } catch {
        // not in this folder
      }
    }
    return null;
  },
  /** Whether bwrap may make the namespaces a job needs (some systems forbid unprivileged ones). */
  probe: (bin: string): Promise<boolean> =>
    new Promise((resolve) => {
      const child = spawn(bin, ['--unshare-all', '--die-with-parent', '--ro-bind', '/', '/', 'true'], {stdio: 'ignore', timeout: 10_000});
      child.on('error', () => resolve(false));
      child.on('exit', (code) => resolve(code === 0));
    }),
};

let probed: {at: number; ok: boolean; bin: string | null} | null = null;
let warnedLimitsOnly = false;
const REPROBE_FAILED_MS = 10 * 60_000;

/** The isolation jobs run under now: probed once, probed again ten minutes after a failure. */
export const sandboxMode = async (): Promise<SandboxMode> => {
  if (!probed || (!probed.ok && Date.now() - probed.at > REPROBE_FAILED_MS)) {
    const bin = sandboxDeps.bwrapBin();
    let ok = false;
    if (bin) {
      try {
        ok = await sandboxDeps.probe(bin);
      } catch (e) {
        log('warn', 'sfx', 'the bubblewrap probe failed to run', {bin}, e);
      }
    }
    probed = {at: Date.now(), ok, bin};
    if (!ok && !warnedLimitsOnly) {
      warnedLimitsOnly = true;
      log('warn', 'sfx', 'sound engines run with resource limits only: bubblewrap is missing or may not isolate here, so their network is not blocked', {bwrap: bin});
    } else if (ok) log('info', 'sfx', 'sound engines run under bubblewrap', {bwrap: bin});
  }
  return probed.ok ? 'bwrap' : 'limits-only';
};

/** Forgets the probe (tests, or a system that changed). */
export const resetSandboxProbe = () => {
  probed = null;
  warnedLimitsOnly = false;
};

/** The environment of a job: nothing of the Studio's (no token, no agent variables). */
export const minimalEnv = (home: string): Record<string, string> => ({
  PATH: '/usr/bin:/bin',
  HOME: home,
  LANG: 'C.UTF-8',
  PYTHONHASHSEED: '0',
  OPENBLAS_NUM_THREADS: '1',
  OMP_NUM_THREADS: '1',
  MKL_NUM_THREADS: '1',
  PYTHONDONTWRITEBYTECODE: '1',
});

type HostFs = {lstat: (p: string) => {isSymbolicLink(): boolean}; readlink: (p: string) => string; exists: (p: string) => boolean};
const realFs: HostFs = {lstat: (p) => fs.lstatSync(p), readlink: (p) => fs.readlinkSync(p), exists: (p) => fs.existsSync(p)};

/**
 * bubblewrap arguments for a job: all namespaces unshared (no network), a new session, the
 * minimal environment, the system read-only, `roBinds` read-only at their own paths, the runner
 * folder at /runner, the job folder writable at /job (the working directory), a private /tmp.
 */
export const bwrapArgs = (o: {jobDir: string; roBinds: string[]; runnerDir?: string}, hostFs: HostFs = realFs): string[] => {
  const args = ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv'];
  for (const [k, v] of Object.entries(minimalEnv('/job'))) args.push('--setenv', k, v);
  args.push('--ro-bind', '/usr', '/usr');
  for (const name of ['lib', 'lib64', 'bin', 'sbin']) {
    const p = `/${name}`;
    let link: string | null = null;
    try {
      if (hostFs.lstat(p).isSymbolicLink()) link = hostFs.readlink(p);
    } catch {
      continue;
    }
    if (link) args.push('--symlink', link, p);
    else args.push('--ro-bind-try', p, p);
  }
  args.push('--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache');
  for (const p of [...new Set(o.roBinds)]) if (p && hostFs.exists(p)) args.push('--ro-bind', p, p);
  if (o.runnerDir) args.push('--ro-bind', o.runnerDir, '/runner');
  args.push('--bind', o.jobDir, '/job', '--tmpfs', '/tmp', '--proc', '/proc', '--dev', '/dev', '--chdir', '/job');
  return args;
};

// ---------------------------------------------------------------- job folders

const liveDirs = new Set<string>();
const pendingRemoval = new Set<string>();
let retryTimer: NodeJS.Timeout | null = null;

const removeDir = async (dir: string): Promise<boolean> => {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await fs.promises.rm(dir, {recursive: true, force: true});
      return true;
    } catch (e) {
      if (attempt === 3) {
        log('error', 'sfx', 'a job folder could not be removed; retrying every minute', {dir}, e);
        return false;
      }
      await new Promise((r) => setTimeout(r, 100 * attempt));
    }
  }
  return false;
};

const scheduleRetry = () => {
  if (retryTimer || !pendingRemoval.size) return;
  retryTimer = setInterval(() => {
    void retryRemovals();
  }, RETRY_REMOVE_MS);
  retryTimer.unref();
};

const retryRemovals = async () => {
  for (const dir of [...pendingRemoval]) if (await removeDir(dir)) pendingRemoval.delete(dir);
  if (!pendingRemoval.size && retryTimer) {
    clearInterval(retryTimer);
    retryTimer = null;
  }
};

/** Runs `fn` with a fresh private job folder, removed afterwards whatever happens. */
export const withJobDir = async <T>(engine: string, fn: (dir: string) => Promise<T>): Promise<T> => {
  const root = sfxDeps.tmpRoot();
  const dir = await fs.promises.mkdtemp(path.join(root, JOB_PREFIX));
  liveDirs.add(dir);
  log('debug', 'sfx', 'job folder made', {engine, dir});
  try {
    return await fn(dir);
  } finally {
    killJobsIn(dir);
    await waitJobsIn(dir);
    if (!(await removeDir(dir))) {
      pendingRemoval.add(dir);
      scheduleRetry();
    }
    liveDirs.delete(dir);
  }
};

// ---------------------------------------------------------------- processes

type LiveJob = {child: ChildProcess; dir: string; engine: string; exited: Promise<void>};
const liveJobs = new Set<LiveJob>();

const killGroup = (child: ChildProcess, signal: NodeJS.Signals) => {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ESRCH') log('warn', 'sfx', 'could not signal a job process group', {pid: child.pid, signal}, e);
  }
};

/** Ends the process groups of the jobs in `dir`: SIGTERM, then SIGKILL after a grace period. */
const killJobsIn = (dir: string) => {
  for (const job of liveJobs) {
    if (job.dir !== dir) continue;
    killGroup(job.child, 'SIGTERM');
    const t = setTimeout(() => killGroup(job.child, 'SIGKILL'), KILL_GRACE_MS);
    t.unref();
    void job.exited.then(() => clearTimeout(t));
  }
};
const waitJobsIn = async (dir: string) => {
  await Promise.all([...liveJobs].filter((j) => j.dir === dir).map((j) => j.exited));
};

export type JobResult = {code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; ms: number};

export type JobSpec = {
  engine: string;
  cmd: string;
  args: string[];
  dir: string;
  projectDir?: string;
  mode: SandboxMode;
  wallMs: number;
  /** Address space in KiB, CPU seconds, largest file in shell blocks. */
  limits?: {memoryKb: number; cpuSec: number; fileBlocks: number};
  /** Read-only paths the program needs inside the sandbox (an interpreter outside /usr). */
  roBinds?: string[];
  runnerDir?: string;
  signal?: AbortSignal;
};

const ULIMIT = (l: NonNullable<JobSpec['limits']>) => `ulimit -v ${l.memoryKb}; ulimit -t ${l.cpuSec}; ulimit -f ${l.fileBlocks}; exec "$@"`;

/**
 * Runs one job program and resolves with its exit and output tails. Rejects with SfxError
 * "timeout" when the wall clock runs out, "cancelled" when `signal` aborts (the group is killed in
 * both cases), "memory" when it died of exhausted memory, "engine-error" when it could not start.
 */
export const spawnJob = (spec: JobSpec): Promise<JobResult> => {
  const limits = spec.limits ?? {memoryKb: 4194304, cpuSec: Math.ceil(spec.wallMs / 1000) + 5, fileBlocks: 262144};
  const inner = ['sh', '-c', ULIMIT(limits), 'sh', spec.cmd, ...spec.args];
  const bwrap = spec.mode === 'bwrap' ? (probed?.bin ?? sandboxDeps.bwrapBin()) : null;
  const argv = bwrap ? [bwrap, ...bwrapArgs({jobDir: spec.dir, roBinds: spec.roBinds ?? [], runnerDir: spec.runnerDir}), '--', ...inner] : inner;
  const t0 = performance.now();
  return new Promise<JobResult>((resolve, reject) => {
    if (spec.signal?.aborted) {
      reject(new SfxError('cancelled', 'the render was cancelled'));
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(argv[0], argv.slice(1), {cwd: spec.dir, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: minimalEnv(spec.dir)});
    } catch (e) {
      log('error', 'sfx', 'a sound engine could not be started', {engine: spec.engine, cmd: argv[0]}, e);
      reject(new SfxError('engine-error', `the ${spec.engine} engine could not be started`));
      return;
    }
    trackChild(child, `sfx:${spec.engine}`, [spec.dir, ...(spec.projectDir ? [spec.projectDir] : [])]);
    const exited = new Promise<void>((r) => child.once('close', () => r()));
    const job: LiveJob = {child, dir: spec.dir, engine: spec.engine, exited};
    liveJobs.add(job);
    void exited.then(() => liveJobs.delete(job));
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (d: string) => (stdout = (stdout + d).slice(-OUTPUT_TAIL)));
    child.stderr?.setEncoding('utf8').on('data', (d: string) => (stderr = (stderr + d).slice(-OUTPUT_TAIL)));
    let stopped: 'timeout' | 'cancelled' | null = null;
    const stop = (why: 'timeout' | 'cancelled') => {
      if (stopped) return;
      stopped = why;
      log(why === 'timeout' ? 'warn' : 'info', 'sfx', why === 'timeout' ? 'a sound job ran out of time; killing it' : 'a sound job was cancelled; killing it', {engine: spec.engine, pid: child.pid, wallMs: spec.wallMs});
      killGroup(child, 'SIGKILL');
    };
    const timer = setTimeout(() => stop('timeout'), spec.wallMs);
    const onAbort = () => stop('cancelled');
    spec.signal?.addEventListener('abort', onAbort, {once: true});
    child.once('error', (e) => {
      clearTimeout(timer);
      spec.signal?.removeEventListener('abort', onAbort);
      log('error', 'sfx', 'a sound engine failed to start', {engine: spec.engine, cmd: argv[0]}, e);
      reject(new SfxError('engine-error', `the ${spec.engine} engine could not be started: ${e.message}`));
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      spec.signal?.removeEventListener('abort', onAbort);
      // Whatever the program left running in its group goes with it.
      killGroup(child, 'SIGKILL');
      const ms = Math.round(performance.now() - t0);
      if (stopped === 'timeout') {
        reject(new SfxError('timeout', `the code ran longer than ${Math.round(spec.wallMs / 1000)} s and was stopped`, {limitSec: Math.round(spec.wallMs / 1000)}));
        return;
      }
      if (stopped === 'cancelled') {
        reject(new SfxError('cancelled', 'the render was cancelled'));
        return;
      }
      if ((signal === 'SIGKILL' || signal === 'SIGSEGV' || code === 137 || code === 139) && /MemoryError|Cannot allocate|out of memory/i.test(stderr)) {
        log('warn', 'sfx', 'a sound job ran out of memory', {engine: spec.engine, code, signal, ms});
        reject(new SfxError('memory', 'the code needed more memory than a sound may use and was stopped'));
        return;
      }
      log('debug', 'sfx', 'sound job finished', {engine: spec.engine, code, signal, ms});
      resolve({code, signal, stdout, stderr, ms});
    });
  });
};

/** Shutdown: kills every running job and removes every job folder, including ones that could not
 * be removed earlier. */
export const stopJobs = async (): Promise<void> => {
  const jobs = [...liveJobs];
  if (jobs.length) log('info', 'sfx', 'stopping running sound jobs', {count: jobs.length, engines: jobs.map((j) => j.engine)});
  for (const j of jobs) killGroup(j.child, 'SIGKILL');
  await Promise.all(jobs.map((j) => j.exited));
  for (const dir of [...liveDirs, ...pendingRemoval]) {
    if (await removeDir(dir)) pendingRemoval.delete(dir);
  }
  if (retryTimer) clearInterval(retryTimer);
  retryTimer = null;
};

/** Job folders that exist now (made and not yet removed), for tests and the shutdown log. */
export const openJobDirs = (): string[] => [...liveDirs, ...pendingRemoval];
export const runningJobs = (): number => liveJobs.size;
