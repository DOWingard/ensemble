// The Python engine: numpy, scipy and pedalboard in the environment Ensemble installs on demand
// (or an interpreter named by STUDIO_SFX_PYTHON in development), running the agent's render()
// through runner.py in a job folder.
import fs from 'node:fs';
import path from 'node:path';
import type {SfxEngineInfo} from '../../../shared/sound';
import {CONFIG} from '../../config';
import {log} from '../../log';
import type {Engine, EngineJob, RawRender} from './index';
import {lintPython} from './lint';
import {SfxError, sandboxMode, spawnJob, withJobDir} from './sandbox';

export const RUNNER_DIR = path.join(CONFIG.studioDir, 'server', 'sfx', 'runner');
const WALL_MS = 90_000;
const STDERR_SHOWN = 2000;

/** How to start the interpreter: a program, arguments before the runner's, and the folders it
 * needs read-only inside the sandbox. Or why there is none. */
export type Interpreter = {cmd: string; prefix: string[]; roBinds: string[]; version: string} | {unavailable: string; installable: boolean};

/** The interpreter of this installation, read at every use (an install may finish meanwhile). */
export const installedInterpreter = (): Interpreter => {
  if (CONFIG.sfxPython) {
    if (!fs.existsSync(CONFIG.sfxPython)) return {unavailable: `STUDIO_SFX_PYTHON points at ${CONFIG.sfxPython}, which does not exist`, installable: false};
    const real = fs.realpathSync(CONFIG.sfxPython);
    // A virtual environment and the interpreter it links to: both folders two levels above bin/python.
    return {cmd: CONFIG.sfxPython, prefix: [], roBinds: [path.dirname(path.dirname(CONFIG.sfxPython)), path.dirname(path.dirname(real))], version: 'python (external)'};
  }
  if (!CONFIG.sfxDir) return {unavailable: 'the Python sound engine is not installed (Settings › Sound engines)', installable: true};
  const python = path.join(CONFIG.sfxDir, 'venv', 'bin', 'python');
  const stampFile = path.join(CONFIG.sfxDir, 'installed.json');
  if (!fs.existsSync(python) || !fs.existsSync(stampFile)) return {unavailable: 'the Python sound engine is not installed (Settings › Sound engines)', installable: true};
  let version = 'python';
  try {
    const stamp = JSON.parse(fs.readFileSync(stampFile, 'utf8')) as {python?: string; packages?: Record<string, string>};
    version = [`python ${stamp.python ?? '?'}`, ...Object.entries(stamp.packages ?? {}).map(([k, v]) => `${k} ${v}`)].join(' ');
  } catch (e) {
    log('warn', 'sfx', 'the Python sound engine install record is unreadable', {file: stampFile}, e);
    return {unavailable: 'the Python sound engine is damaged; reinstall it (Settings › Sound engines)', installable: true};
  }
  return {cmd: python, prefix: [], roBinds: [path.join(CONFIG.sfxDir, 'venv'), ...(CONFIG.pythonDir ? [CONFIG.pythonDir] : [])], version};
};

type RunnerReport = {frames?: number; channels?: number; versions?: Record<string, string | null>; error?: {type: string; message: string; line: number | null}};

const versionOf = (v: RunnerReport['versions'], fallback: string) =>
  v ? [`python ${v.python ?? '?'}`, ...['numpy', 'scipy', 'pedalboard'].filter((k) => v[k]).map((k) => `${k} ${v[k]}`)].join(' ') : fallback;

export const createPythonEngine = (o: {interpreter?: () => Interpreter; runnerDir?: string; wallMs?: number} = {}): Engine => {
  const interpreter = o.interpreter ?? installedInterpreter;
  const runnerDir = o.runnerDir ?? RUNNER_DIR;
  const wallMs = o.wallMs ?? WALL_MS;
  return {
    id: 'python',
    info: async (): Promise<SfxEngineInfo> => {
      const i = interpreter();
      if ('unavailable' in i) return {id: 'python', available: false, reason: i.unavailable, installable: i.installable};
      return {id: 'python', available: true, version: i.version, sandbox: await sandboxMode()};
    },
    render: async (job: EngineJob): Promise<RawRender> => {
      const problem = lintPython(job.code);
      if (problem) throw new SfxError('code-rejected', `"${problem.token}" is not allowed in sound code (line ${problem.line})`, {token: problem.token, line: problem.line});
      const i = interpreter();
      if ('unavailable' in i) throw new SfxError('engine-unavailable', i.unavailable, {engine: 'python', reason: i.unavailable, installable: i.installable});
      const mode = await sandboxMode();
      return withJobDir('python', async (dir) => {
        fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({code: job.code, durationSec: job.durationSec, sampleRate: 48000, channels: job.channels, seed: job.seed, out: 'out.f32', meta: 'out.json'}), {mode: 0o600});
        const boxed = mode === 'bwrap';
        const args = [...i.prefix, '-I', '-B', boxed ? '/runner/runner.py' : path.join(runnerDir, 'runner.py'), boxed ? '/job/job.json' : path.join(dir, 'job.json')];
        const r = await spawnJob({engine: 'python', cmd: i.cmd, args, dir, projectDir: job.projectDir, mode, wallMs, roBinds: i.roBinds, runnerDir, signal: job.signal});
        let report: RunnerReport = {};
        try {
          report = JSON.parse(fs.readFileSync(path.join(dir, 'out.json'), 'utf8')) as RunnerReport;
        } catch (e) {
          if (r.code === 0) log('warn', 'sfx', 'the Python runner exited without a readable report', {code: r.code}, e);
        }
        if (r.code === 3 && report.error) {
          const {type, message, line} = report.error;
          if (type === 'MemoryError') throw new SfxError('memory', 'the code needed more memory than a sound may use');
          throw new SfxError('engine-error', `${type}: ${message}${line ? ` (line ${line})` : ''}`, line ? {line} : {});
        }
        if (r.code !== 0) {
          const tail = r.stderr.trim().slice(-STDERR_SHOWN);
          log('warn', 'sfx', 'the Python engine failed', {code: r.code, signal: r.signal, stderr: tail.slice(-500)});
          throw new SfxError('engine-error', `the Python engine exited with ${r.signal ?? `code ${r.code}`}${tail ? `: ${tail}` : ''}`);
        }
        const frames = Number(report.frames);
        const channels = Number(report.channels);
        let bytes: Buffer;
        try {
          bytes = fs.readFileSync(path.join(dir, 'out.f32'));
        } catch (e) {
          log('warn', 'sfx', 'the Python engine wrote no samples', {}, e);
          throw new SfxError('bad-output', 'the engine wrote no samples', {frames: 0, expected: Math.round(job.durationSec * 48000)});
        }
        if (!(channels === 1 || channels === 2) || !Number.isInteger(frames) || bytes.length !== frames * channels * 4) {
          throw new SfxError('bad-output', `the engine reported ${frames} frames of ${channels} channels but wrote ${bytes.length} bytes`, {frames, expected: Math.round(job.durationSec * 48000)});
        }
        const pcm = new Float32Array(frames * channels);
        new Uint8Array(pcm.buffer).set(bytes);
        return {pcm, frames, channels: channels as 1 | 2, engineVersion: versionOf(report.versions, i.version), sandbox: mode, log: (r.stdout + r.stderr).slice(-STDERR_SHOWN)};
      });
    },
  };
};
