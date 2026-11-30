// The Pure Data engine, offered only when a `pd` program is installed on the system. The agent's
// abstraction becomes sound~.pd in a job folder; host.pd records its outlets to out.wav for the
// job's duration and quits (batch mode: no audio device, as fast as the machine runs).
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {SfxEngineInfo} from '../../../shared/sound';
import {log} from '../../log';
import {decodeWav} from '../wav';
import type {Engine, EngineJob, RawRender} from './index';
import {lintPd} from './lint';
import {RUNNER_DIR} from './python';
import {SfxError, sandboxMode, spawnJob, withJobDir} from './sandbox';

const WALL_MS = 60_000;
const SHOWN = 2000;

export type PdProgram = {cmd: string; prefix: string[]} | null;

const onPath = (name: string): string | null => {
  for (const dir of (process.env.PATH ?? '/usr/bin:/bin').split(':')) {
    const p = path.join(dir || '.', name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // not here
    }
  }
  return null;
};

/** The system's pd, or null. */
export const systemPd = (): PdProgram => {
  const bin = onPath('pd');
  return bin ? {cmd: bin, prefix: []} : null;
};

/** First line of `pd -version` (it prints to either stream). */
const probeVersion = (p: NonNullable<PdProgram>): Promise<string> =>
  new Promise((resolve) => {
    let out = '';
    const child = spawn(p.cmd, [...p.prefix, '-version'], {stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000});
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', (e) => {
      log('warn', 'sfx', 'pd -version failed', {cmd: p.cmd}, e);
      resolve('pd');
    });
    child.on('close', () => resolve(out.split('\n').find((l) => l.trim())?.trim().slice(0, 120) || 'pd'));
  });

export const createPdEngine = (o: {program?: () => PdProgram; hostPatch?: string; wallMs?: number} = {}): Engine => {
  const program = o.program ?? systemPd;
  const hostPatch = o.hostPatch ?? path.join(RUNNER_DIR, 'host.pd');
  const wallMs = o.wallMs ?? WALL_MS;
  let version: {cmd: string; text: Promise<string>} | null = null;
  const versionOf = (p: NonNullable<PdProgram>) => {
    if (!version || version.cmd !== p.cmd) version = {cmd: p.cmd, text: probeVersion(p)};
    return version.text;
  };
  return {
    id: 'pd',
    info: async (): Promise<SfxEngineInfo> => {
      const p = program();
      if (!p) return {id: 'pd', available: false, reason: 'Pure Data is not installed on this computer (install the system "pd" package)', installable: false};
      return {id: 'pd', available: true, version: await versionOf(p), sandbox: await sandboxMode()};
    },
    render: async (job: EngineJob): Promise<RawRender> => {
      const problem = lintPd(job.code);
      if (problem) throw new SfxError('code-rejected', `"${problem.token}" is not allowed in a sound abstraction (line ${problem.line})`, {token: problem.token, line: problem.line});
      const p = program();
      if (!p) throw new SfxError('engine-unavailable', 'Pure Data is not installed on this computer', {engine: 'pd', reason: 'not installed', installable: false});
      const mode = await sandboxMode();
      const engineVersion = await versionOf(p);
      return withJobDir('pd', async (dir) => {
        fs.writeFileSync(path.join(dir, 'sound~.pd'), job.code, {mode: 0o600});
        fs.copyFileSync(hostPatch, path.join(dir, 'host.pd'));
        const ms = Math.round(job.durationSec * 1000);
        const args = [...p.prefix, '-nogui', '-noaudio', '-batch', '-r', '48000', '-send', `ensemble-dur ${ms}`, '-open', 'host.pd'];
        const r = await spawnJob({engine: 'pd', cmd: p.cmd, args, dir, projectDir: job.projectDir, mode, wallMs, signal: job.signal});
        const shown = (r.stdout + r.stderr).trim().slice(-SHOWN);
        if (r.code !== 0) {
          log('warn', 'sfx', 'the Pure Data engine failed', {code: r.code, signal: r.signal, output: shown.slice(-500)});
          throw new SfxError('engine-error', `Pure Data exited with ${r.signal ?? `code ${r.code}`}${shown ? `: ${shown}` : ''}`);
        }
        let wav;
        try {
          wav = decodeWav(fs.readFileSync(path.join(dir, 'out.wav')));
        } catch (e) {
          log('warn', 'sfx', 'Pure Data wrote no readable recording', {}, e);
          throw new SfxError('bad-output', `the patch produced no recording${shown ? `: ${shown}` : ''}`, {frames: 0, expected: Math.round(job.durationSec * 48000)});
        }
        if (wav.sampleRate !== 48000) throw new SfxError('bad-output', `the recording is at ${wav.sampleRate} Hz, not 48000`, {frames: wav.frames, expected: Math.round(job.durationSec * 48000)});
        // host.pd always records two channels; an abstraction with one outlet~ is mono.
        const outlets = (job.code.match(/\boutlet~/g) ?? []).length;
        let pcm = wav.pcm;
        let channels = wav.channels;
        if (channels === 2 && outlets < 2) {
          pcm = new Float32Array(wav.frames);
          for (let i = 0; i < wav.frames; i++) pcm[i] = wav.pcm[2 * i];
          channels = 1;
        }
        return {pcm, frames: wav.frames, channels, engineVersion, sandbox: mode, log: shown};
      });
    },
  };
};
