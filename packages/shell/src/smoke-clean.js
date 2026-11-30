// Smoke checks of a first launch on a machine that has never had the application: no Node, no
// transcription library, no agent program, no git. Started by the test runner inside a container
// with the packaged application, a sound server and a display.
//
//   1. the setup screen lists what is missing, with sizes, and blocks the launch
//   2. one press installs everything from the pinned addresses, verified by checksum
//   3. the servers start on the Node that was just installed
//   4. Rekord records from the sound server's default input
//   5. the installed transcription library transcribes a spoken file, on its own Python
//   6. Studio renders a frame of a project (software rendering where there is no GPU) and undoes
//      a saved change, with no git on the machine
//
// ENSEMBLE_SMOKE_SPEECH names the spoken file (and optionally ENSEMBLE_SMOKE_SPEECH_WORDS the
// words expected in it); ENSEMBLE_SMOKE_PROJECT names a Studio project already in the workspace.
// Parts whose input is absent are skipped and say so.
import {nativeImage} from 'electron';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {TOKEN_HEADER} from '@ensemble/lock';

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
const until = async (/** @type {() => Promise<unknown> | unknown} */ fn, ms = 30_000, every = 250) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await sleep(every);
  }
  return false;
};

/** Whether `name` is found on PATH. */
const onPath = (/** @type {string} */ name) => (process.env.PATH ?? '').split(path.delimiter).some((d) => d && fs.existsSync(path.join(d, name)));
const inside = (/** @type {string} */ child, /** @type {string} */ parent) => !path.relative(parent, child).startsWith('..');

/** Runs a program to its end, keeping the tail of what it printed. */
const run = (/** @type {string} */ command, /** @type {string[]} */ args, /** @type {{timeoutMs: number, env?: NodeJS.ProcessEnv}} */ o) =>
  new Promise((resolve) => {
    let out = '';
    const keep = (/** @type {Buffer} */ d) => {
      out = (out + d.toString('utf8')).slice(-4000);
    };
    let child;
    try {
      child = spawn(command, args, {stdio: ['ignore', 'pipe', 'pipe'], env: o.env ?? process.env});
    } catch (e) {
      resolve({code: null, out: /** @type {Error} */ (e).message});
      return;
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), o.timeoutMs);
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.once('error', (e) => {
      clearTimeout(timer);
      resolve({code: null, out: e.message});
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({code, signal, out});
    });
  });

/** Peak and RMS of a 16-bit PCM WAV, as fractions of full scale. */
const wavLevel = (/** @type {string} */ file) => {
  const b = fs.readFileSync(file);
  const at = b.indexOf('data', 12, 'ascii');
  if (at < 0) return {samples: 0, peak: 0, rms: 0};
  const pcm = b.subarray(at + 8);
  const n = Math.floor(pcm.length / 2);
  let peak = 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = pcm.readInt16LE(i * 2) / 32768;
    peak = Math.max(peak, Math.abs(v));
    sum += v * v;
  }
  return {samples: n, peak: Number(peak.toFixed(4)), rms: Number(Math.sqrt(sum / Math.max(1, n)).toFixed(4))};
};

/**
 * The fraction of a contact sheet's pixels that are neither of its two most common colours (the
 * sheet's own background and the canvas of the frames): what is drawn in the frames, plus the
 * sheet's labels. A sheet of empty frames measures about 0.004.
 */
const drawnFraction = (/** @type {string} */ file) => {
  const image = nativeImage.createFromPath(file);
  const {width, height} = image.getSize();
  const px = image.toBitmap();
  if (!width || !height) return 0;
  /** @type {Map<number, number>} */
  const counts = new Map();
  for (let i = 0; i < px.length; i += 4) {
    // Colours are grouped coarsely so that dithering and compression noise do not count as drawing.
    const key = ((px[i] >> 4) << 8) | ((px[i + 1] >> 4) << 4) | (px[i + 2] >> 4);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const [first = 0, second = 0] = [...counts.values()].sort((a, b) => b - a);
  return Number((1 - (first + second) / (width * height)).toFixed(4));
};

/**
 * @param {{check: (name: string, ok: boolean, detail?: unknown) => void, shot: (name: string) => Promise<void>, ctx: any}} o
 */
export const cleanChecks = async ({check, shot, ctx}) => {
  const {win, servers, views, ports, tokens, log} = ctx;
  const toolsDir = process.env.ENSEMBLE_TOOLS_DIR;
  if (!toolsDir) throw new Error('ENSEMBLE_TOOLS_DIR names the tools folder of the run');
  const shell = (/** @type {string} */ js) => win.webContents.executeJavaScript(js);
  const pf = async () => (await shell('window.ensemble.getState()')).preflight;
  const dom = () =>
    shell(`({open: !document.getElementById('setup').hidden, size: document.getElementById('setup-size').textContent, install: {hidden: document.getElementById('setup-install').hidden, disabled: document.getElementById('setup-install').disabled}, errors: [...document.querySelectorAll('.dep-error')].map((e) => e.textContent), rows: [...document.querySelectorAll('.dep')].map((e) => e.dataset.state + ':' + e.querySelector('.dep-name').textContent)})`);

  // 0. The machine itself.
  const present = ['node', 'git', 'ffmpeg', 'claude'].filter(onPath);
  check('clean: the machine has no Node, git, ffmpeg or Claude Code', present.length === 0, {present, systemPython: onPath('python3')});

  // 1. What is missing.
  await until(async () => (await pf()).phase !== 'checking', 30_000);
  await sleep(900);
  const first = await pf();
  const shown = await dom();
  const states = Object.fromEntries(first.items.map((/** @type {any} */ i) => [i.id, i.state]));
  check('clean: the launch is blocked and the servers are not started', first.phase === 'blocked' && shown.open && !servers.studio && !servers.rekord, {phase: first.phase, blocked: first.blocked});
  check('clean: Node, Whisper and its model are listed as missing', ['node', 'whisper', 'whisper-model'].every((id) => states[id] === 'missing'), states);
  check('clean: Claude Code is listed as not installed', first.claude?.installed === false, first.claude);
  check('clean: what Install will download is stated, with sizes, before anything is fetched', /Install downloads: .*\(.*MB/.test(shown.size) && !shown.install.hidden && !shown.install.disabled, shown.size);
  await shot('clean-setup-before');

  // 2. One press.
  const t0 = Date.now();
  await shell(`document.getElementById('setup-install').click()`);
  await until(async () => (await pf()).phase === 'installing', 10_000);
  await sleep(1500);
  await shot('clean-setup-installing');
  const settled = await until(
    async () => {
      const s = await pf();
      return s.phase !== 'installing' && s.phase !== 'checking' && !s.claudeInstall?.busy;
    },
    45 * 60_000,
    1000,
  );
  const after = await pf();
  const installMs = Date.now() - t0;
  const failures = after.items.filter((/** @type {any} */ i) => i.error).map((/** @type {any} */ i) => ({id: i.id, error: i.error}));
  log('info', 'smoke', 'install finished', {phase: after.phase, ms: installMs, failures: failures.length});
  check('clean: one press installs every library, each passing its checksum', settled && after.phase === 'ready' && failures.length === 0, {phase: after.phase, blocked: after.blocked, failures, seconds: Math.round(installMs / 1000), errors: (await dom()).errors});
  check("clean: Claude Code is installed by Anthropic's own installer", after.claude?.installed === true && !after.claudeInstall?.error, {claude: after.claude, error: after.claudeInstall?.error ?? null});
  // The sound engines are optional downloads: the one press leaves them out, and the setup screen
  // has no row for them (they are installed from Settings when wanted).
  const optional = after.items.filter((/** @type {any} */ i) => i.id === 'sfx' || i.id === 'csound').map((/** @type {any} */ i) => ({id: i.id, state: i.state, onDemand: i.onDemand}));
  const rowNames = (await dom()).rows.map((/** @type {string} */ r) => r.slice(r.indexOf(':') + 1));
  const optionalLabels = after.items.filter((/** @type {any} */ i) => i.onDemand).map((/** @type {any} */ i) => i.label);
  check('clean: the optional sound engines are still missing after the one press, and the setup screen lists none of them', optional.length === 2 && optional.every((o) => o.state === 'missing' && o.onDemand === true) && optionalLabels.every((l) => !rowNames.includes(l)), {optional, rows: rowNames});
  await shot('clean-setup-after');
  if (after.phase !== 'ready') return;

  // Nobody can sign in here, so the sign-in is set aside as a user would.
  const signIn = await until(async () => (await pf()).open && (await pf()).claude?.signedIn === false, 20_000);
  if (signIn) {
    await shell(`document.getElementById('setup-skip').click()`);
    const closed = await until(async () => !(await pf()).open, 10_000);
    const notices = await shell(`document.getElementById('notices').textContent`);
    check('clean: without a sign-in, "Not now" leaves the application usable and says so on Home', closed && /Claude Code/.test(notices), {closed, notices});
  }

  // 3. The servers, on the installed Node.
  const style = (await shell('window.ensemble.getState()')).servers?.studio?.state;
  const wantStudio = style !== undefined;
  const up = await until(() => servers.rekord?.state === 'ready' && (!wantStudio || servers.studio?.state === 'ready'), 180_000);
  const commands = Object.fromEntries(['rekord', 'studio'].filter((n) => servers[n]).map((n) => [n, servers[n].spec.command]));
  check('clean: the servers start once the libraries are installed', up, {rekord: servers.rekord?.state, studio: servers.studio?.state ?? (wantStudio ? 'absent' : 'held: no video style in this run'), failure: servers.rekord?.failure ?? servers.studio?.failure});
  check('clean: they run on the Node that was installed, not one of the system', Object.keys(commands).length > 0 && Object.values(commands).every((c) => inside(fs.realpathSync(c), fs.realpathSync(toolsDir))), commands);
  await shot('clean-home');

  // 4. Rekord records from the default input.
  if (servers.rekord?.state === 'ready') {
    await until(() => views.rekord && !views.rekord.webContents.isLoading(), 30_000);
    const rk = (/** @type {string} */ js) => views.rekord.webContents.executeJavaScript(js);
    const call = (/** @type {string} */ method, /** @type {string} */ route, /** @type {unknown} */ body = undefined) =>
      rk(`fetch(${JSON.stringify(route)}, {method: ${JSON.stringify(method)}, headers: {'content-type': 'application/json'}, body: ${body === undefined ? 'undefined' : JSON.stringify(JSON.stringify(body))}}).then(async (r) => ({status: r.status, body: await r.json().catch(() => null)})).catch((e) => ({status: 0, body: String(e)}))`);
    const sources = await call('GET', '/api/sources');
    const list = sources.body?.sources ?? [];
    const input = list.find((/** @type {any} */ s) => s.name === sources.body?.defaultSource) ?? list[0];
    check('clean: Rekord lists the inputs of the sound server', sources.status === 200 && Boolean(input), {status: sources.status, defaultSource: sources.body?.defaultSource, names: list.map((/** @type {any} */ s) => s.name)});
    if (input) {
      await call('POST', '/api/input', {device: input.name, channels: input.channels});
      const status = (await call('GET', '/api/status')).body;
      const started = await call('POST', '/api/record/start');
      await sleep(2500);
      const stopped = await call('POST', '/api/record/stop');
      const file = stopped.body?.file ? path.join(status.samplesDir, stopped.body.file) : null;
      const level = file && fs.existsSync(file) ? wavLevel(file) : null;
      const seconds = level && stopped.body ? level.samples / (stopped.body.rate * stopped.body.channels) : 0;
      // A silent input would also give a file; the spoken fixture plays into the input all along.
      check('clean: Rekord records two seconds of sound from the default input', started.status === 200 && stopped.status === 200 && seconds > 1.5 && (level?.peak ?? 0) > 0.01, {input: input.name, file, seconds: Number(seconds.toFixed(2)), level, started: started.status, stopped: stopped.body});
      await shot('clean-rekord');
    }
    // The arrangement of the open project, mixed down by the page and written by the server.
    const status = (await call('GET', '/api/status')).body;
    const exported = () => (status?.exportsDir && fs.existsSync(status.exportsDir) ? fs.readdirSync(status.exportsDir).filter((f) => f.endsWith('.wav')) : []);
    const clips = await rk(`fetch('/api/project').then((r) => r.json()).then((p) => p?.clips?.length ?? 0).catch(() => 0)`);
    if (!clips) check('clean: the WAV export was skipped because the Rekord project has no arrangement', true);
    else {
      await rk(`document.getElementById('btn-export').click()`);
      await until(() => rk(`document.getElementById('export-dialog').open && !document.getElementById('btn-export-go').disabled`), 10_000);
      await rk(`document.getElementById('btn-export-go').click()`);
      const written = await until(() => exported().length > 0, 60_000);
      const file = written ? path.join(status.exportsDir, exported()[0]) : null;
      check('clean: Rekord exports the arrangement as a WAV into the audio export folder', written && fs.statSync(/** @type {string} */ (file)).size > 44 && wavLevel(/** @type {string} */ (file)).peak > 0.01, {folder: status?.exportsDir, files: exported(), problem: await rk(`document.getElementById('export-folder-problem').hidden ? null : document.getElementById('export-folder-problem-reason').textContent`)});
    }
  }

  // 5. Transcription, by the installed library on its own Python.
  const speech = process.env.ENSEMBLE_SMOKE_SPEECH;
  if (!speech) check('clean: transcription was skipped because no spoken file was given', true, 'ENSEMBLE_SMOKE_SPEECH is not set');
  else {
    const python = path.join(toolsDir, 'whisper', 'venv', 'bin', 'python');
    const realPython = fs.existsSync(python) ? fs.realpathSync(python) : null;
    check("clean: Whisper runs on the application's own Python, not the system's", realPython !== null && inside(realPython, fs.realpathSync(toolsDir)), {python, realPython});
    const outDir = path.join(ctx.outDir, 'whisper');
    fs.mkdirSync(outDir, {recursive: true});
    const model = (await shell('window.ensemble.settings.get()')).settings.whisperModel ?? 'base';
    const t1 = Date.now();
    // As the servers run it: the application's launchers first on PATH (Whisper calls ffmpeg by name).
    const r = await run(path.join(toolsDir, 'bin', 'whisper'), [speech, '--model', model, '--language', 'en', '--word_timestamps', 'True', '--output_format', 'json', '--output_dir', outDir, '--fp16', 'False'], {timeoutMs: 15 * 60_000, env: {...process.env, ELECTRON_RUN_AS_NODE: undefined, PATH: `${path.join(toolsDir, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`}});
    let text = '';
    let words = 0;
    try {
      const json = JSON.parse(fs.readFileSync(path.join(outDir, `${path.basename(speech, path.extname(speech))}.json`), 'utf8'));
      text = String(json.text ?? '');
      words = (json.segments ?? []).reduce((/** @type {number} */ n, /** @type {any} */ s) => n + (s.words?.length ?? 0), 0);
    } catch (e) {
      log('warn', 'smoke', 'no transcript was written', {outDir}, e);
    }
    const expected = (process.env.ENSEMBLE_SMOKE_SPEECH_WORDS ?? '').split(',').map((w) => w.trim().toLowerCase()).filter(Boolean);
    const heard = expected.filter((w) => text.toLowerCase().includes(w));
    // A synthetic voice is not transcribed word for word; most of the expected words must be there.
    check('clean: the installed Whisper transcribes the spoken file, with word timings', r.code === 0 && words > 0 && (expected.length ? heard.length >= Math.ceil(expected.length * 0.6) : text.trim().length > 0), {code: r.code, model, seconds: Math.round((Date.now() - t1) / 1000), text, words, expected, heard, tail: r.code === 0 && words > 0 ? undefined : r.out.slice(-600)});
  }

  // 6. Studio: a rendered frame and an undo.
  await projectChecks({check, shot, ctx, label: 'clean', bare: true});
};

/**
 * A finished Studio project (ENSEMBLE_SMOKE_PROJECT, already in the workspace): it opens with its
 * own style copy and a history, frames of its first scene are rendered and are not empty, a saved
 * change is undone, and the editor loads with it. `bare` adds what only holds on a machine with
 * no graphics card and no git.
 * @param {{check: (name: string, ok: boolean, detail?: unknown) => void, shot: (name: string) => Promise<void>, ctx: any, label: string, bare?: boolean}} o
 */
export const projectChecks = async ({check, shot, ctx, label, bare = false}) => {
  const {win, servers, views, ports, tokens} = ctx;
  const shell = (/** @type {string} */ js) => win.webContents.executeJavaScript(js);
  const projectId = process.env.ENSEMBLE_SMOKE_PROJECT;
  if (!projectId || servers.studio?.state !== 'ready') {
    check(`${label}: rendering and undo were skipped because no Studio project was given`, true, projectId ? `Studio is ${servers.studio?.state ?? 'not started'}` : 'ENSEMBLE_SMOKE_PROJECT is not set');
    return;
  }
  const studio = async (/** @type {string} */ method, /** @type {string} */ route, /** @type {unknown} */ body = undefined) => {
    const r = await fetch(`http://127.0.0.1:${ports.studio}${route}`, {method, headers: {[TOKEN_HEADER]: tokens.studio, ...(body === undefined ? {} : {'content-type': 'application/json'})}, body: body === undefined ? undefined : JSON.stringify(body)});
    return {status: r.status, body: await r.json().catch(() => null)};
  };
  const folders = (await shell('window.ensemble.settings.get()')).folders;
  const dir = path.join(folders.studioProjects, projectId);
  // The project carries its own style copy; opening it starts its history when it has none yet.
  await shell(`window.ensemble.projects.open('studio', ${JSON.stringify(projectId)})`);
  const opened = await until(async () => (await studio('GET', `/api/projects/${projectId}/style`)).status === 200, 60_000);
  const scenes = fs.existsSync(path.join(dir, 'scenes')) ? fs.readdirSync(path.join(dir, 'scenes')).filter((f) => /^s\d+[a-z0-9-]*\.tsx$/.test(f)).sort() : [];
  // The first history entry is written just after the project is opened, not before the answer.
  const has = () => ({style: fs.existsSync(path.join(dir, 'style.json')), history: fs.existsSync(path.join(dir, '.studio', 'history', 'log.jsonl')), git: fs.existsSync(path.join(dir, '.git'))});
  await until(() => has().style && has().history, 30_000);
  check(`${label}: the Studio project opens with its own style copy and a history made without git`, opened && has().style && has().history && !has().git && scenes.length > 0, {opened, ...has(), scenes: scenes.length});
  if (!scenes.length) return;

  const sceneId = path.basename(scenes[0], '.tsx');
  const t2 = Date.now();
  // Frames past the end of the scene are drawn as its last one, so these are safe for any length.
  const sheet = await studio('POST', `/api/projects/${projectId}/contact`, {rows: [{sceneId, frames: [20, 150, 300]}]});
  const sheetFile = sheet.body?.sheets?.[0]?.path;
  const sheetBytes = sheetFile && fs.existsSync(sheetFile) ? fs.statSync(sheetFile).size : 0;
  const studioLog = fs.readFileSync(servers.studio.spec.logFile, 'utf8').split('\n');
  // A frame that fails leaves an empty tile and a warning, and the sheet is still written.
  const frameFailures = studioLog.filter((l) => l.includes('contact frame failed') || l.includes('scene composition unavailable'));
  const drawn = sheetBytes ? drawnFraction(sheetFile) : 0;
  check(`${label}: Studio renders frames of a scene, and they are not empty`, sheet.status === 200 && sheetBytes > 2000 && frameFailures.length === 0 && drawn > 0.015, {status: sheet.status, sceneId, bytes: sheetBytes, drawn, frameFailures: frameFailures.length, seconds: Math.round((Date.now() - t2) / 1000), error: sheet.status === 200 ? undefined : sheet.body});
  if (sheetBytes) fs.copyFileSync(sheetFile, path.join(ctx.outDir, `${label}-rendered-frames.png`));
  const fallback = studioLog.filter((l) => l.includes('falling back to software rendering'));
  const noContext = studioLog.filter((l) => l.includes('cannot create a WebGL context either') || l.includes('the software graphics backend cannot create'));
  // Only a machine without a graphics card is certain to take the fallback.
  if (bare) check(`${label}: with no GPU the software rendering fallback is taken and logged`, fallback.length > 0 && noContext.length === 0, {fallback: fallback.slice(-1), noContext: noContext.slice(-1)});

  const target = path.join(dir, 'scenes', scenes[0]);
  const original = fs.readFileSync(target, 'utf8');
  await studio('POST', `/api/projects/${projectId}/save`);
  fs.writeFileSync(target, `${original}\n// a change made by the smoke test\n`);
  const saved = await studio('POST', `/api/projects/${projectId}/save`);
  const undone = await studio('POST', `/api/projects/${projectId}/undo`);
  check(`${label}: a saved change is undone${bare ? ', with no git on the machine' : ''}`, saved.status === 200 && typeof saved.body?.commit === 'number' && undone.status === 200 && fs.readFileSync(target, 'utf8') === original && (!bare || !onPath('git')), {saved: saved.body, undone: undone.body, restored: fs.readFileSync(target, 'utf8') === original});
  // The editor itself: compiled by the server on first load, which takes a while without a cache.
  await shell(`window.ensemble.selectTab('studio')`);
  const wc = views.studio.webContents;
  const t3 = Date.now();
  const editor = () => wc.executeJavaScript(`(() => { const root = document.querySelector('#root'); return {children: root?.childElementCount ?? 0, failed: root?.querySelector(':scope > [role="alert"]')?.textContent ?? null, project: new URL(location.href).searchParams.get('project')}; })()`).catch(() => ({children: 0, failed: null, project: null}));
  await until(async () => (await editor()).children > 0, 180_000, 500);
  await sleep(3000);
  const drawnEditor = await editor();
  check(`${label}: the Studio editor loads with the project open`, drawnEditor.children > 0 && drawnEditor.failed === null && drawnEditor.project === projectId, {...drawnEditor, seconds: Math.round((Date.now() - t3) / 1000)});
  await shot(`${label}-studio`);
  const {capture} = await import('./smoke.js');
  await capture(wc, path.join(ctx.outDir, `${label}-studio-view.png`), ctx.log);
};
