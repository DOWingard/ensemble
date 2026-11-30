#!/usr/bin/env node
// Runs the packaged application on a machine that has never had it: a container with a stock
// distribution, no Node, no git, no ffmpeg and no agent program. Inside, the smoke runner goes
// through a first launch for real (packages/shell/src/smoke-clean.js): everything is downloaded
// and installed, a recording is made, a spoken file is transcribed, a frame is rendered.
//
//   npm run smoke:clean -- --app dist/out/Ensemble-<version>-x86_64.AppImage
//   npm run smoke:clean -- --app <AppImage> --image fedora --project <a finished Studio project>
//
// Each image downloads the libraries again (several hundred megabytes): that is the test.
// Exit status: 0 every image passed, 1 one failed, 2 the run could not start.
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..', '..');
const IMAGES = ['debian', 'fedora'];
const tag = (/** @type {string} */ image) => `ensemble-clean:${image}`;

const USAGE = `Usage: npm run smoke:clean -- --app <AppImage> [options]

  --app <AppImage>   the package to test (required)
  --image <name>     ${IMAGES.join(' | ')}; without it, each in turn
  --project <dir>    a finished Studio project: it is opened, a frame of it is rendered and a
                     change to it is undone. Without one, those checks are skipped and say so.
  --out <dir>        where the reports, screenshots and logs go (default: a new temporary folder)
  --rebuild          build the images again even when they exist
  --timeout <s>      seconds a container may run (default 4500)
  -h, --help         this text`;

const log = (/** @type {'debug' | 'info' | 'warn' | 'error'} */ level, /** @type {string} */ context, /** @type {string} */ message, /** @type {Record<string, unknown>} */ fields = {}, /** @type {unknown} */ error = undefined) => {
  /** @type {Record<string, unknown>} */
  const line = {timestamp: new Date().toISOString(), level, context, message, ...fields};
  if (error !== undefined) {
    line.error = error instanceof Error ? error.message : String(error);
    if (error instanceof Error) line.stack = error.stack;
  }
  process.stderr.write(`${JSON.stringify(line)}\n`);
};
const refuse = (/** @type {string} */ message, usage = false) => {
  log('error', 'args', message);
  process.stderr.write(`\n${message}\n${usage ? `\n${USAGE}\n` : ''}`);
  process.exit(2);
};
const seconds = (/** @type {number} */ ms) => `${(ms / 1000).toFixed(0)} s`;

/** Runs a program; its output goes to `logFile` when given, else is kept (the last 4000 characters). */
const run = (/** @type {string} */ command, /** @type {string[]} */ args, /** @type {{logFile?: string, timeoutMs?: number}} */ o = {}) =>
  new Promise((resolve) => {
    const fd = o.logFile ? fs.openSync(o.logFile, 'a') : null;
    let out = '';
    const child = spawn(command, args, {stdio: ['ignore', fd ?? 'pipe', fd ?? 'pipe']});
    if (fd === null) for (const s of [child.stdout, child.stderr]) s?.on('data', (d) => (out = (out + d.toString('utf8')).slice(-4000)));
    const timer = o.timeoutMs ? setTimeout(() => child.kill('SIGKILL'), o.timeoutMs) : undefined;
    const done = (/** @type {{code: number | null, error?: Error}} */ r) => {
      clearTimeout(timer);
      if (fd !== null) fs.closeSync(fd);
      resolve({...r, out});
    };
    child.once('error', (error) => done({code: null, error}));
    child.once('exit', (code) => done({code}));
  });

const args = (() => {
  let values;
  try {
    ({values} = parseArgs({
      args: process.argv.slice(2),
      options: {app: {type: 'string'}, image: {type: 'string'}, project: {type: 'string'}, out: {type: 'string'}, rebuild: {type: 'boolean'}, timeout: {type: 'string'}, help: {type: 'boolean', short: 'h'}},
      strict: true,
      allowPositionals: false,
    }));
  } catch (e) {
    refuse(/** @type {Error} */ (e).message, true);
    throw e;
  }
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }
  const base = process.env.INIT_CWD ?? process.cwd();
  const at = (/** @type {string} */ p) => path.resolve(base, p);
  if (!values.app) refuse('--app <AppImage> is required: build one with `npm run package`', true);
  const app = at(/** @type {string} */ (values.app));
  if (!fs.existsSync(app) || !fs.statSync(app).isFile()) refuse(`--app ${app} is not a file`);
  if (values.image !== undefined && !IMAGES.includes(values.image)) refuse(`unknown image "${values.image}"; the images are ${IMAGES.join(', ')}`, true);
  const project = values.project !== undefined ? at(values.project) : null;
  if (project && !fs.existsSync(path.join(project, 'project.json'))) refuse(`--project ${project} is not a Studio project folder (it holds no project.json)`);
  if (project && !fs.existsSync(path.join(project, 'style.json'))) refuse(`--project ${project} has no style.json of its own; open it once in Studio so it gets one`);
  const out = values.out !== undefined ? at(values.out) : fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-clean-'));
  const timeoutMs = Math.round(Number(values.timeout ?? 4500) * 1000);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) refuse(`--timeout must be a number of seconds above 0, not "${values.timeout}"`, true);
  return {app, images: values.image ? [values.image] : IMAGES, project, out, rebuild: values.rebuild === true, timeoutMs};
})();

const docker = await run('docker', ['version', '--format', '{{.Server.Version}}']);
if (docker.code !== 0) refuse(`docker is not usable here (${docker.error?.message ?? docker.out.trim().split('\n').pop()}); the clean-machine test needs it`);
log('info', 'run', 'clean-machine run started', {app: args.app, images: args.images, project: args.project, out: args.out, docker: docker.out.trim()});

/** @type {{image: string, ok: boolean, reason: string | null, checks: {name: string, ok: boolean, detail?: unknown}[], dir: string, ms: number}[]} */
const results = [];
let current = null;
const stop = () => {
  if (current) spawn('docker', ['kill', current], {stdio: 'ignore'});
};
for (const s of /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) {
  process.on(s, () => {
    log('warn', 'run', 'signal received; stopping the container', {signal: s, container: current});
    stop();
    process.exitCode = 130;
  });
}

for (const image of args.images) {
  if (process.exitCode === 130) break;
  const t0 = performance.now();
  const dir = path.join(args.out, image);
  fs.mkdirSync(dir, {recursive: true});
  const result = (/** @type {string | null} */ reason, /** @type {any[]} */ checks = []) => results.push({image, ok: !reason, reason, checks, dir, ms: performance.now() - t0});

  const exists = (await run('docker', ['image', 'inspect', tag(image), '--format', '{{.Id}}'])).code === 0;
  if (!exists || args.rebuild) {
    const buildLog = path.join(dir, 'image-build.log');
    log('info', 'image', 'building the image', {image, log: buildLog});
    const b = await run('docker', ['build', '--build-arg', `UID=${process.getuid?.() ?? 1000}`, '-t', tag(image), '-f', path.join(HERE, `Dockerfile.${image}`), HERE], {logFile: buildLog});
    if (b.code !== 0) {
      log('error', 'image', 'the image could not be built', {image, code: b.code, log: buildLog}, b.error);
      result(`the image could not be built; see ${buildLog}`);
      continue;
    }
    log('info', 'image', 'image built', {image, ms: Math.round(performance.now() - t0)});
  }

  current = `ensemble-clean-${image}-${process.pid}`;
  const containerLog = path.join(dir, 'container.log');
  // No device of the host is passed in: the container has no graphics card and its own sound server.
  const dockerArgs = ['run', '--rm', '--name', current, '--shm-size=1g', '-v', `${REPO}:/repo:ro`, '-v', `${args.app}:/app/Ensemble.AppImage:ro`, '-v', `${dir}:/out`];
  if (args.project) dockerArgs.push('-v', `${args.project}:/fixtures/project:ro`);
  dockerArgs.push(tag(image));
  log('info', 'container', 'container started', {image, name: current, log: containerLog, timeoutMs: args.timeoutMs});
  const r = await run('docker', dockerArgs, {logFile: containerLog, timeoutMs: args.timeoutMs});
  if (r.code === null) stop();
  current = null;
  log(r.code === 0 ? 'info' : 'error', 'container', 'container finished', {image, code: r.code, ms: Math.round(performance.now() - t0)}, r.error);

  const reportFile = path.join(dir, 'run', 'clean', 'out', 'report.json');
  let report;
  try {
    report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  } catch (e) {
    log('error', 'report', 'no readable report', {image, reportFile, log: containerLog}, e);
    result(r.code === null ? `the container did not finish within ${seconds(args.timeoutMs)}; see ${containerLog}` : `no report was written (exit ${r.code}); see ${containerLog}`);
    continue;
  }
  const failed = report.checks.filter((/** @type {{ok: boolean}} */ c) => !c.ok);
  result(failed.length || !report.ok ? `${failed.length} of ${report.checks.length} checks failed` : r.code !== 0 ? `every check passed but the container exited with ${r.code}; see ${containerLog}` : null, report.checks);
}

process.stdout.write('\n');
for (const r of results) {
  const counts = r.checks.length ? `${r.checks.filter((c) => c.ok).length} of ${r.checks.length} checks passed` : 'no report';
  process.stdout.write(`clean ${r.image}: ${r.ok ? 'passed' : 'FAILED'}, ${counts} (${seconds(r.ms)})${r.ok ? '' : ` - ${r.reason}`}\n`);
  for (const c of r.checks) if (!c.ok) process.stdout.write(`  failed: ${c.name}${c.detail === undefined ? '' : ` - ${JSON.stringify(c.detail).slice(0, 300)}`}\n`);
  for (const c of r.checks) if (c.ok && /skipped/.test(c.name)) process.stdout.write(`  ${c.name.replace(/^clean: /, '')}\n`);
  process.stdout.write(`  output: ${r.dir}\n`);
}
const ok = results.length === args.images.length && results.every((r) => r.ok);
log(ok ? 'info' : 'error', 'run', 'clean-machine run finished', {ok, images: results.map((r) => ({image: r.image, ok: r.ok}))});
if (process.exitCode !== 130) process.exitCode = ok ? 0 : 1;
