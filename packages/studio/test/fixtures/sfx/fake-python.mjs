// A stand-in for the Python sound engine's interpreter, run as `node fake-python.mjs -I -B
// runner.py job.json`. It does what runner.py does with a job (writes out.f32 and out.json next to
// job.json) without Python: the sound is a windowed tone pitched by the seed. Markers in the job's
// code choose a failure, so tests can reach every path of the engine.
//   RAISE   the code raises (report with an error, exit 3)
//   MEMERR  the code raises MemoryError
//   HANG    never finishes (the wall clock must kill it); with CHILD it first starts a grandchild
//           and, given PIDFILE=<path>, writes the grandchild's pid there (the job's environment
//           carries nothing from the test)
//   CRASH   the interpreter dies with a message on stderr (exit 1)
//   SHORT   10 000 frames too few
//   MONO    one channel whatever was asked
//   STEREO  two channels whatever was asked
//   NAN     one sample is NaN
//   ENV     the report carries the environment and working directory it ran with
//   CLICK   starts at full scale (fails the start-click check)
//   SPIKE   a quiet tone with one sample near full scale (a loud level cannot be reached under −1 dBTP)
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const jobFile = process.argv.at(-1);
const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
const dir = path.dirname(jobFile);
const has = (m) => job.code.includes(m);
const report = (data) => fs.writeFileSync(path.join(dir, job.meta), JSON.stringify(data));
const versions = {python: '3.14.0', numpy: '2.5.5', scipy: '1.18.1', pedalboard: '0.9.26'};

if (has('HANG')) {
  if (has('CHILD')) {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
    const pidFile = /PIDFILE=(\S+)/.exec(job.code)?.[1];
    if (pidFile) fs.writeFileSync(pidFile, String(child.pid));
  }
  setInterval(() => {}, 1000);
} else if (has('CRASH')) {
  process.stderr.write('Fatal Python error: Segmentation fault\n');
  process.exit(1);
} else if (has('RAISE')) {
  report({error: {type: 'ValueError', message: 'operands could not be broadcast together', line: 3}, versions});
  process.exit(3);
} else if (has('MEMERR')) {
  report({error: {type: 'MemoryError', message: '', line: 2}, versions});
  process.exit(3);
} else {
  const want = Math.round(job.durationSec * job.sampleRate);
  const frames = has('SHORT') ? want - 10000 : want;
  const channels = has('MONO') ? 1 : has('STEREO') ? 2 : job.channels;
  const out = new Float32Array(frames * channels);
  // A tone under a raised-cosine window that ends 12 ms early: it starts and ends at zero, has no
  // DC and is the same on both sides (slightly quieter on the right), so it passes the blocking
  // checks. The seed picks the pitch, so another seed gives other samples.
  const hz = 300 + (job.seed % 97);
  const active = Math.max(1, frames - Math.round(0.012 * job.sampleRate));
  const amp = has('SPIKE') ? 0.005 : 0.5;
  for (let i = 0; i < frames; i++) {
    const w = i < active ? Math.sin((Math.PI * i) / active) ** 2 : 0;
    const v = amp * w * Math.sin((2 * Math.PI * hz * i) / job.sampleRate);
    for (let c = 0; c < channels; c++) out[i * channels + c] = c === 0 ? v : 0.9 * v;
  }
  if (has('CLICK')) out[0] = 0.9;
  if (has('SPIKE')) out[Math.floor(frames / 2) * channels] = 0.98;
  if (has('NAN')) out[Math.floor(out.length / 2)] = Number.NaN;
  fs.writeFileSync(path.join(dir, job.out), Buffer.from(out.buffer));
  report({frames, channels, versions, ...(has('ENV') ? {env: process.env, cwd: process.cwd(), args: process.argv.slice(2)} : {})});
  process.exit(0);
}
