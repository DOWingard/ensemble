// The sound engines: the registry and its queue, the length rules, the job sandbox (folders,
// environment, limits, kill timer, process groups, bubblewrap arguments), the Python and Pure Data
// engines through stand-in programs, and the page engines through a stand-in browser that does in
// Node what the host page does. No real interpreter, Pure Data or browser runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

// ---------------------------------------------------------------- registry, sandbox, python and pd

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-sfxengines-'));
const tmpRoot = path.join(root, 'tmp');
fs.mkdirSync(tmpRoot);
process.env.TMPDIR = tmpRoot;
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
for (const k of ['STUDIO_SFX_DIR', 'STUDIO_SFX_PYTHON', 'STUDIO_PYTHON_DIR', 'STUDIO_CSOUND_DIR']) delete process.env[k];
const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'sfx');
const FAKE_PYTHON = path.join(FIXTURES, 'fake-python.mjs');
const FAKE_PD = path.join(FIXTURES, 'fake-pd.mjs');

const {sfxDeps} = await import('../server/sfx/deps');
sfxDeps.tmpRoot = () => tmpRoot;
const engines = await import('../server/sfx/engines/index');
const sandbox = await import('../server/sfx/engines/sandbox');
const {createPythonEngine} = await import('../server/sfx/engines/python');
const {createPdEngine} = await import('../server/sfx/engines/pd');
const {lintPd, lintPython} = await import('../server/sfx/engines/lint');
const {pcmSha256} = await import('../server/sfx/stats');
const {sweepStale} = await import('../server/mcp/launch');
const {ENGINE_CONTRACTS, SfxError, engineQueue, listEngines, queueOptions, registerEngine, renderWithEngine, settleLength, stopEngines} = engines;

// Jobs run with limits only here, whatever the machine offers.
sandbox.sandboxDeps.bwrapBin = () => null;
sandbox.resetSandboxProbe();

// The page engines never reach the real render browser here: every case installs a stand-in.
const pageHost = await import('../server/sfx/engines/pageHost');
const {createToneEngine} = await import('../server/sfx/engines/tone');
const {CSOUND_UNAVAILABLE} = await import('../server/sfx/engines/csound');
pageHost.pageDeps.browser = async () => {
  throw new Error('a test reached for the real render browser');
};

const fakePython = (o: {wallMs?: number} = {}) => createPythonEngine({interpreter: () => ({cmd: process.execPath, prefix: [FAKE_PYTHON], roBinds: [], version: 'python fake'}), wallMs: o.wallMs});
const fakePd = () => createPdEngine({program: () => ({cmd: process.execPath, prefix: [FAKE_PD]})});
const job = (over: Partial<Parameters<typeof renderWithEngine>[0]> = {}) => ({engine: 'python' as const, code: 'def render():\n    return x\n', durationSec: 0.5, channels: 2 as const, seed: 7, projectDir: root, fps: 30, ...over});
const leftovers = () => fs.readdirSync(tmpRoot).filter((n) => n.startsWith(sandbox.JOB_PREFIX));
const refusal = async (p: Promise<unknown>, code: string): Promise<SfxErrorT> => {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof SfxError, `expected an SfxError, got ${String(e)}`);
    assert.equal(e.code, code, e.message);
    return e;
  }
  throw new assert.AssertionError({message: `expected the refusal ${code}`});
};
type SfxErrorT = InstanceType<typeof SfxError>;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (cond: () => boolean, ms = 5000) => {
  const t0 = Date.now();
  while (!cond() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), 'condition reached in time');
};

test('registry: every engine is listed in order; without installs python and pd say why', async () => {
  const list = await listEngines();
  assert.deepEqual(
    list.map((e) => e.id),
    ['python', 'tone', 'csound', 'pd'],
  );
  const python = list[0];
  assert.equal(python.available, false);
  assert.match(python.reason ?? '', /not installed/);
  assert.equal(python.installable, true);
  const pd = await createPdEngine({program: () => null}).info();
  assert.equal(pd.available, false);
  assert.equal(pd.installable, false);
  assert.match(pd.reason ?? '', /Pure Data is not installed/);
  for (const id of ['python', 'tone', 'csound', 'pd'] as const) assert.ok(ENGINE_CONTRACTS[id].startsWith(`### ${id}`), id);
  const unavailable = await refusal(renderWithEngine(job()), 'engine-unavailable');
  assert.equal(unavailable.detail.engine, 'python');
  assert.equal(unavailable.detail.installable, true);
  assert.ok(Array.isArray(unavailable.detail.available));
});

test('python: a render returns the exact length, the runner versions and the sandbox mode; nothing stays behind', async () => {
  registerEngine(fakePython());
  const info = (await listEngines())[0];
  assert.deepEqual(info, {id: 'python', available: true, version: 'python fake', sandbox: 'limits-only'});
  const r = await renderWithEngine(job());
  assert.equal(r.frames, 24000);
  assert.equal(r.channels, 2);
  assert.equal(r.pcm.length, 48000);
  assert.equal(r.engineVersion, 'python 3.14.0 numpy 2.5.5 scipy 1.18.1 pedalboard 0.9.26');
  assert.equal(r.sandbox, 'limits-only');
  assert.equal(typeof r.ms, 'number');
  const again = await renderWithEngine(job());
  assert.equal(pcmSha256(again.pcm), pcmSha256(r.pcm), 'the same job gives the same samples');
  assert.notEqual(pcmSha256((await renderWithEngine(job({seed: 8}))).pcm), pcmSha256(r.pcm));
  assert.deepEqual(leftovers(), []);
  assert.deepEqual(sandbox.openJobDirs(), []);
});

test('python: the job sees a minimal environment, its own folder and the runner arguments', async () => {
  registerEngine(fakePython());
  let seen: {env: Record<string, string>; cwd: string; args: string[]} | null = null;
  process.env.STUDIO_TOKEN_SHOULD_NOT_LEAK = 'secret';
  const before = fs.readdirSync(tmpRoot);
  // Capture the report before the folder goes: the fake writes it, the engine reads it, then the folder is removed.
  const origRead = fs.readFileSync;
  (fs as {readFileSync: typeof fs.readFileSync}).readFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    const out = (origRead as (...a: unknown[]) => unknown)(p, ...rest);
    if (typeof p === 'string' && p.endsWith('out.json')) seen = JSON.parse(String(out));
    return out;
  }) as typeof fs.readFileSync;
  try {
    await renderWithEngine(job({code: '# ENV\ndef render(): pass'}));
  } finally {
    (fs as {readFileSync: typeof fs.readFileSync}).readFileSync = origRead;
    delete process.env.STUDIO_TOKEN_SHOULD_NOT_LEAK;
  }
  assert.ok(seen);
  const {env, cwd, args} = seen as {env: Record<string, string>; cwd: string; args: string[]};
  assert.equal(env.PATH, '/usr/bin:/bin');
  assert.equal(env.PYTHONHASHSEED, '0');
  assert.equal(env.OMP_NUM_THREADS, '1');
  assert.equal(env.HOME, cwd);
  assert.equal(env.STUDIO_TOKEN_SHOULD_NOT_LEAK, undefined);
  assert.equal(env.STUDIO_PROJECTS_DIR, undefined);
  assert.ok(path.basename(cwd).startsWith(sandbox.JOB_PREFIX));
  assert.equal(path.dirname(cwd), tmpRoot);
  assert.deepEqual(args.slice(0, 2), ['-I', '-B']);
  assert.match(args[2], /server\/sfx\/runner\/runner\.py$/);
  assert.equal(args[3], path.join(cwd, 'job.json'));
  assert.deepEqual(fs.readdirSync(tmpRoot), before, 'the folder is gone again');
});

test('python: failures of the code and of the engine each have their code', async () => {
  registerEngine(fakePython());
  const raised = await refusal(renderWithEngine(job({code: 'RAISE'})), 'engine-error');
  assert.equal(raised.message, 'ValueError: operands could not be broadcast together (line 3)');
  assert.equal(raised.detail.line, 3);
  await refusal(renderWithEngine(job({code: 'MEMERR'})), 'memory');
  const crashed = await refusal(renderWithEngine(job({code: 'CRASH'})), 'engine-error');
  assert.match(crashed.message, /Segmentation fault/);
  const short = await refusal(renderWithEngine(job({code: 'SHORT'})), 'bad-output');
  assert.deepEqual([short.detail.frames, short.detail.expected], [14000, 24000]);
  await refusal(renderWithEngine(job({code: 'STEREO', channels: 1})), 'bad-output');
  const mono = await renderWithEngine(job({code: 'MONO'}));
  assert.equal(mono.channels, 2);
  for (let i = 0; i < mono.frames; i += 997) assert.equal(mono.pcm[2 * i], mono.pcm[2 * i + 1], 'a mono result is copied to both sides');
  const rejected = await refusal(renderWithEngine(job({code: 'import os\ndef render(): pass'})), 'code-rejected');
  assert.deepEqual(rejected.detail, {token: 'import os', line: 1});
  assert.deepEqual(leftovers(), []);
});

test('python: the wall clock kills the whole process group; cancelling does the same', async () => {
  registerEngine(fakePython({wallMs: 1500}));
  const pidFile = path.join(root, 'grandchild.pid');
  const t = await refusal(renderWithEngine(job({code: `HANG CHILD PIDFILE=${pidFile}`})), 'timeout');
  assert.equal(t.detail.limitSec, 2);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 0);
  await until(() => !alive(pid));
  assert.deepEqual(leftovers(), []);

  registerEngine(fakePython({wallMs: 30_000}));
  const stop = new AbortController();
  const running = renderWithEngine(job({code: 'HANG', signal: stop.signal}));
  await until(() => sandbox.runningJobs() === 1);
  stop.abort();
  await refusal(running, 'cancelled');
  assert.deepEqual(leftovers(), []);
  assert.equal(sandbox.runningJobs(), 0);
});

test('stopEngines kills a running job and removes its folder', async () => {
  registerEngine(fakePython({wallMs: 30_000}));
  const running = renderWithEngine(job({code: 'HANG'})).catch((e: Error) => e);
  await until(() => sandbox.runningJobs() === 1 && leftovers().length === 1);
  await stopEngines();
  const outcome = await running;
  assert.ok(outcome instanceof SfxError, 'the render fails');
  assert.equal(sandbox.runningJobs(), 0);
  assert.deepEqual(leftovers(), []);
});

test('queue: two jobs run at once, a third waits, and one that waits too long is busy', async () => {
  const gates: (() => void)[] = [];
  let started = 0;
  registerEngine({
    id: 'pd',
    info: async () => ({id: 'pd', available: true, version: 'gate', sandbox: 'limits-only'}),
    render: () =>
      new Promise((resolve) => {
        started++;
        gates.push(() => resolve({pcm: new Float32Array(9600), frames: 4800, channels: 2, engineVersion: 'gate', sandbox: 'limits-only', log: ''}));
      }),
  });
  const pdJob = job({engine: 'pd', durationSec: 0.1});
  try {
    const a = renderWithEngine(pdJob);
    const b = renderWithEngine(pdJob);
    const c = renderWithEngine(pdJob);
    await until(() => started === 2);
    assert.deepEqual(engineQueue(), {running: 2, waiting: 1});
    gates.shift()?.();
    await a;
    await until(() => started === 3);
    gates.splice(0).forEach((g) => g());
    await Promise.all([b, c]);
    assert.deepEqual(engineQueue(), {running: 0, waiting: 0});

    queueOptions.waitMs = 50;
    const d = renderWithEngine(pdJob);
    const e = renderWithEngine(pdJob);
    await until(() => started === 5);
    await refusal(renderWithEngine(pdJob), 'busy');
    const stop = new AbortController();
    const cancelled = renderWithEngine({...pdJob, signal: stop.signal});
    stop.abort();
    await refusal(cancelled, 'cancelled');
    gates.splice(0).forEach((g) => g());
    await Promise.all([d, e]);
    assert.deepEqual(engineQueue(), {running: 0, waiting: 0});
  } finally {
    gates.splice(0).forEach((g) => g());
    queueOptions.waitMs = engines.QUEUE_WAIT_MS;
    registerEngine(fakePd());
  }
});

test('settleLength: within one frame the length is made exact; beyond it the sound is refused', () => {
  const raw = (frames: number, channels: 1 | 2) => ({pcm: Float32Array.from({length: frames * channels}, (_, i) => i + 1), frames, channels, engineVersion: 'v', sandbox: 'page' as const, log: ''});
  const long = settleLength(raw(4800 + 1600, 1), {durationSec: 0.1, channels: 1, fps: 30});
  assert.equal(long.frames, 4800);
  assert.equal(long.pcm.length, 4800);
  const short = settleLength(raw(4800 - 1600, 1), {durationSec: 0.1, channels: 1, fps: 30});
  assert.equal(short.pcm[4799], 0, 'padded with silence');
  assert.equal(short.pcm[3199], 3200);
  assert.throws(() => settleLength(raw(4800 + 1601, 1), {durationSec: 0.1, channels: 1, fps: 30}), /4800 were asked for/);
  assert.throws(() => settleLength(raw(0, 1), {durationSec: 0.1, channels: 1, fps: 30}), SfxError);
  const copied = settleLength(raw(4800, 1), {durationSec: 0.1, channels: 2, fps: 30});
  assert.deepEqual([...copied.pcm.slice(0, 4)], [1, 1, 2, 2]);
});

test('sandbox: bubblewrap arguments isolate everything but the job folder', () => {
  const links: Record<string, string> = {'/lib': 'usr/lib', '/lib64': 'usr/lib', '/bin': 'usr/bin', '/sbin': 'usr/bin'};
  const hostFs = {lstat: (p: string) => ({isSymbolicLink: () => p in links}), readlink: (p: string) => links[p], exists: (p: string) => p !== '/missing'};
  const args = sandbox.bwrapArgs({jobDir: '/tmp/ensemble-sfx-abc', roBinds: ['/opt/venv', '/missing', '/opt/venv'], runnerDir: '/app/runner'}, hostFs);
  const text = args.join(' ');
  for (const flag of ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv']) assert.ok(args.includes(flag), flag);
  assert.match(text, /--setenv PATH \/usr\/bin:\/bin/);
  assert.match(text, /--setenv HOME \/job/);
  assert.match(text, /--ro-bind \/usr \/usr/);
  assert.match(text, /--symlink usr\/lib \/lib /);
  assert.match(text, /--symlink usr\/bin \/sbin/);
  assert.equal(text.match(/--ro-bind \/opt\/venv \/opt\/venv/g)?.length, 1, 'each path once');
  assert.ok(!text.includes('/missing'), 'paths that do not exist are left out');
  assert.match(text, /--ro-bind \/app\/runner \/runner/);
  assert.match(text, /--bind \/tmp\/ensemble-sfx-abc \/job --tmpfs \/tmp --proc \/proc --dev \/dev --chdir \/job$/);
  assert.ok(!args.includes('--share-net'));
  const plain = sandbox.bwrapArgs({jobDir: '/j', roBinds: []}, {lstat: () => ({isSymbolicLink: () => false}), readlink: () => '', exists: () => true});
  assert.match(plain.join(' '), /--ro-bind-try \/lib \/lib/);
});

test('sandbox: the mode follows the probe, and a failed probe is tried again later', async () => {
  const saved = {...sandbox.sandboxDeps};
  try {
    sandbox.sandboxDeps.bwrapBin = () => '/usr/bin/bwrap';
    sandbox.sandboxDeps.probe = async () => true;
    sandbox.resetSandboxProbe();
    assert.equal(await sandbox.sandboxMode(), 'bwrap');
    sandbox.sandboxDeps.probe = async () => false;
    sandbox.resetSandboxProbe();
    assert.equal(await sandbox.sandboxMode(), 'limits-only');
    sandbox.sandboxDeps.probe = async () => true;
    assert.equal(await sandbox.sandboxMode(), 'limits-only', 'not probed again at once');
  } finally {
    Object.assign(sandbox.sandboxDeps, saved);
    sandbox.sandboxDeps.bwrapBin = () => null;
    sandbox.resetSandboxProbe();
  }
});

test('sweep: job folders an earlier run left are removed once stale; fresh ones stay', async () => {
  const stale = path.join(tmpRoot, `${sandbox.JOB_PREFIX}old`);
  const fresh = path.join(tmpRoot, `${sandbox.JOB_PREFIX}new`);
  for (const d of [stale, fresh]) {
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'out.f32'), 'x');
  }
  const old = new Date(Date.now() - 20 * 60_000);
  fs.utimesSync(stale, old, old);
  await sweepStale();
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(fresh), true);
  fs.rmSync(fresh, {recursive: true});
});

test('pd: a mono and a stereo abstraction through the stand-in; failures and refused objects', async () => {
  registerEngine(fakePd());
  const pd = (await listEngines())[3];
  assert.equal(pd.available, true);
  assert.equal(pd.version, 'Pd-0.55.2 ("fake") compiled for tests');
  const mono = '#N canvas 0 0 450 300 12;\n#X obj 10 10 osc~ 220;\n#X obj 10 40 outlet~;\n#X connect 0 0 1 0;\n';
  const r1 = await renderWithEngine(job({engine: 'pd', code: mono, channels: 1, durationSec: 0.4}));
  assert.equal(r1.channels, 1);
  assert.equal(r1.frames, 19200);
  assert.equal(r1.engineVersion, 'Pd-0.55.2 ("fake") compiled for tests');
  const stereo = `${mono}#X obj 60 40 outlet~;\n#X connect 0 0 2 0;\n`;
  const r2 = await renderWithEngine(job({engine: 'pd', code: stereo, channels: 2, durationSec: 0.4}));
  assert.equal(r2.channels, 2);
  assert.notEqual(r2.pcm[2 * 1000 + 1], 0, 'the right outlet is recorded');
  const r3 = await renderWithEngine(job({engine: 'pd', code: mono, channels: 2, durationSec: 0.4}));
  assert.equal(r3.pcm[2 * 1000], r3.pcm[2 * 1000 + 1], 'a mono abstraction plays on both sides');
  await refusal(renderWithEngine(job({engine: 'pd', code: `${mono}#X obj 10 80 FAILME;\n`, durationSec: 0.2})), 'engine-error');
  const file = await refusal(renderWithEngine(job({engine: 'pd', code: `${mono}#X obj 10 80 soundfiler;\n`})), 'code-rejected');
  assert.deepEqual(file.detail, {token: 'soundfiler', line: 5});
  await refusal(renderWithEngine(job({engine: 'pd', code: `${mono}#X msg 10 80 \\; pd quit;\n`})), 'code-rejected');
  assert.deepEqual(leftovers(), []);
});

test('lint: allowed imports pass; others, file access and code loading are refused with their line', () => {
  assert.equal(lintPython('import numpy as np, scipy.signal as sig\nfrom scipy import signal\nfrom pedalboard import Reverb\nimport math\n'), null);
  assert.deepEqual(lintPython('import numpy\nfrom os import path\n'), {token: 'from os import', line: 2});
  assert.deepEqual(lintPython('import numpy; import subprocess\n'), {token: 'import subprocess', line: 1});
  assert.deepEqual(lintPython('x = 1\ny = open ("f")\n'), {token: 'open(', line: 2});
  assert.deepEqual(lintPython('getattr(np, "x")'), {token: 'getattr(', line: 1});
  assert.deepEqual(lintPython('().__class__.__subclasses__'), {token: '__subclasses__', line: 1});
  assert.deepEqual(lintPython('from . import x'), {token: 'from . import', line: 1});
  assert.equal(lintPd('#X obj 0 0 osc~ 440;\n#X obj 0 0 outlet~;'), null);
  assert.deepEqual(lintPd('#X obj 0 0 osc~ 440;'), {token: 'no [outlet~]', line: 1});
  assert.deepEqual(lintPd('#X obj 0 0 outlet~;\n#X obj 1 1 netsend;'), {token: 'netsend', line: 2});
  assert.deepEqual(lintPd('#X obj 0 0 outlet~;\n#X obj 1 1 s pd;'), {token: 'pd message', line: 2});
});

// ---------------------------------------------------------------- page engines

type FakeMode = 'ok' | 'error' | 'hang' | 'crash' | 'manual';
const pages = {opened: 0, closed: 0, urls: [] as string[], csp: [] as string[]};
let pageMode: FakeMode = 'ok';
const fakeBrowser = {
  newPage: async () => {
    pages.opened++;
    return {
      goto: async ({url}: {url: string; timeout: number}) => {
        pages.urls.push(url);
        // A cancelled job can settle while this page is still loading; the next test's mode must not reach it.
        const mode = pageMode;
        if (mode === 'crash') throw new Error('Protocol error (Page.navigate): Target closed.');
        const u = new URL(url);
        const id = u.hash.slice(1);
        const html = await fetch(`${u.origin}/host.html`);
        pages.csp.push(html.headers.get('content-security-policy') ?? '');
        await html.text();
        if (mode === 'manual' || mode === 'hang') return null;
        // What host.js does once the page has loaded.
        void (async () => {
          const res = await fetch(`${u.origin}/job/${id}`);
          if (!res.ok) return; // the job was cancelled before the page asked for it
          const j = (await res.json()) as {durationSec: number; channels: number; seed: number; sampleRate: number};
          if (mode === 'error') {
            await fetch(`${u.origin}/error/${id}`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({message: 'ReferenceError: osc is not defined', line: 2})});
            return;
          }
          const frames = Math.round(j.durationSec * j.sampleRate);
          const out = new Float32Array(frames * j.channels);
          for (let i = 0; i < frames; i++) for (let c = 0; c < j.channels; c++) out[i * j.channels + c] = 0.3 * Math.sin((2 * Math.PI * (220 + j.seed) * i) / j.sampleRate);
          await fetch(`${u.origin}/result/${id}`, {method: 'POST', headers: {'x-frames': String(frames), 'x-channels': String(j.channels), 'x-ua': 'Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/140.0.7339.0 Safari/537.36'}, body: Buffer.from(out.buffer)});
        })();
        return null;
      },
      close: async () => {
        pages.closed++;
      },
    };
  },
};
const useFakeBrowser = (mode: FakeMode) => {
  pageMode = mode;
  pageHost.pageDeps.browser = async () => fakeBrowser;
};
const toneJob = (over: Partial<Parameters<typeof renderWithEngine>[0]> = {}) => job({engine: 'tone', code: 'new Tone.Oscillator(220).toDestination().start(0);', durationSec: 0.25, ...over});
const raw = (port: number, o: {method?: string; path: string; headers?: Record<string, string>; body?: Buffer}) =>
  new Promise<{status: number; headers: Record<string, unknown>; body: string}>((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, method: o.method ?? 'GET', path: o.path, headers: o.headers}, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (d: string) => (body += d));
      res.on('end', () => resolve({status: res.statusCode ?? 0, headers: res.headers, body}));
    });
    req.on('error', reject);
    req.end(o.body);
  });

test('page host: the content policy, unknown jobs, the result cap and foreign hosts', async () => {
  useFakeBrowser('manual');
  const port = await pageHost.ensurePageHost();
  const html = await raw(port, {path: '/host.html'});
  assert.equal(html.status, 200);
  assert.match(String(html.headers['content-security-policy']), /^default-src 'none'; script-src 'self' 'unsafe-eval'/);
  assert.equal(html.headers['cache-control'], 'no-store');
  assert.match(html.body, /<script src="\/host\.js"><\/script>/);
  const js = await raw(port, {path: '/host.js'});
  assert.equal(js.status, 200);
  assert.match(String(js.headers['content-type']), /^text\/javascript/);
  assert.equal((await raw(port, {path: '/tone.js'})).status, 200);
  const unknown = 'ab'.repeat(16);
  assert.equal((await raw(port, {path: `/job/${unknown}`})).status, 404);
  assert.equal((await raw(port, {method: 'POST', path: `/result/${unknown}`, body: Buffer.alloc(8)})).status, 404);
  assert.equal((await raw(port, {path: '/etc/passwd'})).status, 404);
  assert.equal((await raw(port, {path: '/host.html', headers: {host: 'evil.example'}})).status, 403);
  assert.equal((await raw(port, {path: '/host.html', headers: {origin: 'http://evil.example'}})).status, 403);

  const savedCap = pageHost.pageDeps.resultCapBytes;
  pageHost.pageDeps.resultCapBytes = 1024;
  try {
    const opened = pages.urls.length;
    const rendering = refusal(createToneEngine({wallMs: 5000}).render(toneJob()), 'bad-output');
    await until(() => pages.urls.length > opened && pageHost.pendingPageJobs() === 1);
    const id = new URL(pages.urls.at(-1)!).hash.slice(1);
    assert.match(id, /^[0-9a-f]{32}$/);
    const served = await raw(port, {path: `/job/${id}`});
    assert.equal(served.status, 200);
    assert.deepEqual(JSON.parse(served.body), {engine: 'tone', code: toneJob().code, durationSec: 0.25, channels: 2, seed: 7, sampleRate: 48000});
    assert.equal((await raw(port, {path: `/result/${id}`})).status, 405);
    const big = await raw(port, {method: 'POST', path: `/result/${id}`, headers: {'x-frames': '256', 'x-channels': '2'}, body: Buffer.alloc(2048)});
    assert.equal(big.status, 413);
    await rendering;
    assert.equal(pages.closed, pages.opened, 'the page is closed');
    assert.equal(pageHost.pendingPageJobs(), 0);
  } finally {
    pageHost.pageDeps.resultCapBytes = savedCap;
  }
});

test('tone: the page posts the samples, the version names the browser, and the page is closed', async () => {
  useFakeBrowser('ok');
  registerEngine(createToneEngine());
  const info = (await listEngines())[1];
  assert.deepEqual(info, {id: 'tone', available: true, version: 'tone 15.1.22', sandbox: 'page'});
  const r = await renderWithEngine(toneJob());
  assert.equal(r.frames, 12000);
  assert.equal(r.channels, 2);
  assert.equal(r.sandbox, 'page');
  assert.equal(r.engineVersion, 'tone 15.1.22 chrome 140.0.7339.0');
  assert.ok(Math.abs(r.pcm[2 * 100] - 0.3 * Math.sin((2 * Math.PI * 227 * 100) / 48000)) < 1e-6);
  assert.match(pages.csp.at(-1) ?? '', /connect-src 'self'/);
  assert.equal(pages.closed, pages.opened);
  assert.equal(pageHost.pendingPageJobs(), 0);
  assert.equal((await listEngines())[1].version, 'tone 15.1.22 chrome 140.0.7339.0');
});

test('tone: a timeout, a page error, a cancel and a browser failure each close the page', async () => {
  useFakeBrowser('hang');
  const t = await refusal(createToneEngine({wallMs: 300}).render(toneJob()), 'timeout');
  assert.equal(t.detail.limitSec, 0);
  assert.equal(pages.closed, pages.opened);

  useFakeBrowser('error');
  const e = await refusal(createToneEngine().render(toneJob()), 'engine-error');
  assert.equal(e.message, 'ReferenceError: osc is not defined (line 2)');
  assert.equal(e.detail.line, 2);
  assert.equal(pages.closed, pages.opened);

  useFakeBrowser('hang');
  const stop = new AbortController();
  const cancelled = createToneEngine().render(toneJob({signal: stop.signal}));
  await until(() => pageHost.pendingPageJobs() === 1 && pages.urls.length === pages.opened);
  stop.abort();
  await refusal(cancelled, 'cancelled');
  assert.equal(pages.closed, pages.opened);

  useFakeBrowser('crash');
  const crashed = await refusal(createToneEngine().render(toneJob()), 'engine-error');
  assert.equal(crashed.detail.retry, true);
  assert.equal(pages.closed, pages.opened);

  pageHost.pageDeps.browser = async () => {
    throw new Error('Failed to launch the browser process');
  };
  const tone = createToneEngine();
  const down = await refusal(tone.render(toneJob()), 'engine-error');
  assert.equal(down.detail.retry, true);
  const info = await tone.info();
  assert.equal(info.available, false);
  assert.match(info.reason ?? '', /could not start: Failed to launch/);
  useFakeBrowser('ok');
  await tone.render(toneJob());
  assert.equal((await tone.info()).available, true, 'a browser that starts again clears the trouble');
  assert.equal(pageHost.pendingPageJobs(), 0);
});

test('tone: unavailable without the Tone.js build', async () => {
  const saved = pageHost.pageDeps.toneFile;
  pageHost.pageDeps.toneFile = () => null;
  try {
    const info = await createToneEngine().info();
    assert.deepEqual(info, {id: 'tone', available: false, reason: 'Tone.js is missing from this installation', installable: false});
  } finally {
    pageHost.pageDeps.toneFile = saved;
  }
});

test('csound: registered, and unavailable with the reason', async () => {
  const csound = (await listEngines())[2];
  assert.deepEqual(csound, {id: 'csound', available: false, reason: CSOUND_UNAVAILABLE, installable: false});
  const refused = await refusal(renderWithEngine(job({engine: 'csound', code: '<CsoundSynthesizer></CsoundSynthesizer>'})), 'engine-unavailable');
  assert.equal(refused.detail.reason, CSOUND_UNAVAILABLE);
});

test.after(async () => {
  await stopEngines();
  fs.rmSync(root, {recursive: true, force: true});
});
