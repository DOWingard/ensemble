import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {DepError, LOCK, PLATFORM, audioToolsHint, blocksLaunch, compareVersions, createDeps, download, installableNow, sha256File, soundTools, stripAnsi} from '../src/index.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-deps-'));
const quiet = () => {};
const APP_FILES = path.resolve(import.meta.dirname, '..', '..', '..');

const serve = async (/** @type {http.RequestListener} */ handler) => {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(null)));
  return {url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`, close: () => server.close()};
};

test('download: a file takes its name only when its checksum matches', async () => {
  const body = Buffer.from('pinned bytes');
  const sha = createHash('sha256').update(body).digest('hex');
  const s = await serve((req, res) => (req.url === '/gone' ? res.writeHead(404).end() : res.end(body)));
  const dir = tmp();
  try {
    const good = path.join(dir, 'good.bin');
    const seen = [];
    await download(`${s.url}/file`, good, {sha256: sha, onProgress: (done, total) => seen.push([done, total])});
    assert.equal(fs.readFileSync(good, 'utf8'), 'pinned bytes');
    assert.deepEqual(seen.at(-1), [body.length, body.length]);

    const bad = path.join(dir, 'bad.bin');
    await assert.rejects(download(`${s.url}/file`, bad, {sha256: '0'.repeat(64)}), (e) => e instanceof DepError && e.code === 'checksum' && /did not match its checksum/.test(e.message));
    assert.equal(fs.existsSync(bad), false);
    assert.equal(fs.existsSync(`${bad}.part`), false, 'the rejected bytes are discarded');

    await assert.rejects(download(`${s.url}/gone`, path.join(dir, 'gone.bin')), (e) => e instanceof DepError && e.code === 'http' && /404/.test(e.message));
  } finally {
    s.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('download: an unreachable host is a stated, retryable network failure', async () => {
  const dir = tmp();
  try {
    await assert.rejects(download('http://127.0.0.1:9/none', path.join(dir, 'x')), (e) => e instanceof DepError && e.code === 'network' && /Check the network connection and try again/.test(e.message));
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('compareVersions and stripAnsi', () => {
  assert.ok(compareVersions('2.1.328', '2.1.0') > 0);
  assert.ok(compareVersions('2.0.9', '2.1.0') < 0);
  assert.equal(compareVersions('2.1', '2.1.0'), 0);
  assert.equal(stripAnsi('\u001b[1mOpening\u001b[0m \u001b]8;;https://x.example/a\u0007link\u001b]8;;\u0007 > '), 'Opening link > ');
});

test('audioToolsHint names the distribution\'s own command', () => {
  assert.equal(audioToolsHint('NAME="Arch Linux"\nID=arch\n'), 'sudo pacman -S libpulse');
  assert.equal(audioToolsHint('ID=ubuntu\nID_LIKE=debian\n'), 'sudo apt install pulseaudio-utils');
  assert.equal(audioToolsHint('ID="linuxmint"\nID_LIKE="ubuntu debian"\n'), 'sudo apt install pulseaudio-utils');
  assert.equal(audioToolsHint('ID=fedora\n'), 'sudo dnf install pulseaudio-utils');
  assert.equal(audioToolsHint('ID=something-else\n'), null);
});

/** A stand-in for the claude command that answers the two questions the check asks. */
const fakeClaude = (dir, {version = '2.1.328 (Claude Code)', status, exit = 0}) => {
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo '${version}'; exit 0; fi\nif [ "$1" = "auth" ] && [ "$2" = "status" ]; then cat <<'JSON'\n${status}\nJSON\nexit ${exit}; fi\nexit 2\n`, {mode: 0o755});
  return bin;
};

test('claudeStatus reads only whether and how the user is signed in', async () => {
  const dir = tmp();
  try {
    const signedIn = fakeClaude(dir, {status: JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'someone@example.com', orgName: 'Private Org'})});
    const deps = createDeps({toolsDir: path.join(dir, 'tools'), appFiles: APP_FILES, log: quiet, env: {PATH: '/usr/bin:/bin', STUDIO_CLAUDE_BIN: signedIn}});
    const s = await deps.claudeStatus();
    assert.deepEqual(s, {installed: true, bin: signedIn, version: '2.1.328', note: null, signedIn: true, method: 'claude.ai', problem: null});
    assert.equal(JSON.stringify(s).includes('example.com'), false);

    // Signed out: the command exits 1 and still prints its JSON.
    const out = fakeClaude(dir, {status: JSON.stringify({loggedIn: false, authMethod: 'none'}), exit: 1});
    const s2 = await createDeps({toolsDir: path.join(dir, 'tools'), appFiles: APP_FILES, log: quiet, env: {PATH: '/usr/bin:/bin', STUDIO_CLAUDE_BIN: out}}).claudeStatus();
    assert.equal(s2.installed, true);
    assert.equal(s2.signedIn, false);

    const old = fakeClaude(dir, {version: '1.0.44 (Claude Code)', status: 'not json'});
    const s3 = await createDeps({toolsDir: path.join(dir, 'tools'), appFiles: APP_FILES, log: quiet, env: {PATH: '/usr/bin:/bin', STUDIO_CLAUDE_BIN: old}}).claudeStatus();
    assert.match(s3.note ?? '', /older than the oldest version/);
    assert.equal(s3.signedIn, false);
    assert.match(s3.problem ?? '', /did not report its sign-in status/);

    const none = await createDeps({toolsDir: path.join(dir, 'tools'), appFiles: APP_FILES, log: quiet, env: {PATH: dir + '/empty', STUDIO_CLAUDE_BIN: path.join(dir, 'nope')}}).claudeStatus();
    assert.equal(none.installed, false);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('checkAll: an empty tools folder reports Whisper and its model missing and installable; an external Whisper is left alone', async () => {
  const dir = tmp();
  try {
    const deps = createDeps({toolsDir: dir, appFiles: APP_FILES, log: quiet, env: {PATH: process.env.PATH}});
    const reports = Object.fromEntries((await deps.checkAll({quick: true})).map((r) => [r.id, r]));
    assert.equal(reports.whisper.state, 'missing');
    assert.equal(reports.whisper.canInstall, true);
    assert.match(reports.whisper.size ?? '', /GB on disk/);
    assert.equal(reports['whisper-model'].state, 'missing');
    assert.equal(reports.audio.required, false);
    assert.equal(reports.audio.canInstall, false);

    const external = createDeps({toolsDir: dir, appFiles: APP_FILES, log: quiet, env: {PATH: process.env.PATH, STUDIO_WHISPER_BIN: '/opt/whisper'}});
    const r2 = Object.fromEntries((await external.checkAll({quick: true})).map((r) => [r.id, r]));
    assert.equal(r2.whisper.state, 'external');
    assert.equal(r2['whisper-model'].state, 'external');
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('a damaged model file is detected even when a stale verification record exists', async () => {
  const dir = tmp();
  try {
    const deps = createDeps({toolsDir: dir, appFiles: APP_FILES, log: quiet, env: {PATH: process.env.PATH}});
    fs.mkdirSync(deps.paths.models, {recursive: true});
    const model = path.join(deps.paths.models, 'base.pt');
    fs.writeFileSync(model, 'half a download');
    const state = async (quick) => (await deps.checkAll({quick})).find((r) => r.id === 'whisper-model')?.state;
    assert.equal(await state(true), 'damaged');
    // The record made by that check is keyed to size and time, so it cannot vouch for new bytes.
    fs.writeFileSync(model, 'different bytes, new size');
    assert.equal(await state(true), 'damaged');
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('writeShims: launchers for the pinned programs, and none for what is not installed', () => {
  const dir = tmp();
  try {
    const deps = createDeps({toolsDir: dir, appFiles: APP_FILES, log: quiet, env: {PATH: process.env.PATH}});
    const bin = deps.writeShims();
    const names = fs.readdirSync(bin).sort();
    // Whisper is not installed in this empty tools folder, so its plain name must stay unclaimed.
    assert.equal(names.includes('whisper'), false);
    for (const name of names) {
      const text = fs.readFileSync(path.join(bin, name), 'utf8');
      assert.match(text, /^#!\/bin\/sh\n/);
      assert.match(text, /exec '.*' "\$@"\n$/);
      assert.ok(fs.statSync(path.join(bin, name)).mode & 0o100, `${name} is executable`);
    }
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

// ---------------------------------------------------------------- pinned programs

test('pinned programs: every build the ffprobe package carries is in the lock, and the ffmpeg installed here is its pinned build', async () => {
  const dir = tmp();
  const deps = createDeps({toolsDir: dir, appFiles: APP_FILES, log: quiet, env: {PATH: process.env.PATH}});
  try {
    // .../bin/<platform>/<arch>/ffprobe: the package holds every platform's build side by side.
    const bin = path.resolve(path.dirname(deps.paths.ffprobe), '..', '..');
    let builds = 0;
    for (const platform of fs.readdirSync(bin)) {
      for (const arch of fs.readdirSync(path.join(bin, platform))) {
        const file = path.join(bin, platform, arch, platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
        assert.equal(await sha256File(file), LOCK.ffprobe[`${platform}-${arch}`]?.sha256, `ffprobe for ${platform}-${arch} is not the build the lock pins; run "npm run pin -w @ensemble/deps"`);
        builds++;
      }
    }
    assert.ok(builds >= 1);
    assert.equal(await sha256File(deps.paths.ffmpeg), LOCK.ffmpeg[PLATFORM]?.sha256);
    for (const id of ['ffmpeg', 'ffprobe']) {
      const pins = Object.entries(LOCK[id]).filter(([, v]) => v && typeof v === 'object');
      assert.ok(pins.length >= 2, `${id} is pinned for more than one platform`);
      for (const [platform, pin] of pins) assert.match(pin.sha256, /^[0-9a-f]{64}$/, `${id} ${platform}`);
    }
    const reports = Object.fromEntries((await deps.checkAll({quick: false})).map((r) => [r.id, r]));
    assert.equal(reports.ffmpeg.state, 'ok');
    assert.equal(reports.ffmpeg.version, LOCK.ffmpeg[PLATFORM].version);
    assert.equal(reports.ffprobe.state, 'ok');
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('pinned programs: a platform without a recorded checksum is unverified, which blocks the launch and offers no install', async () => {
  const dir = tmp();
  try {
    // The lock is read when the module loads, so another lock means another process.
    const lock = structuredClone(LOCK);
    delete lock.ffmpeg[PLATFORM];
    const lockFile = path.join(dir, 'deps.lock.json');
    fs.writeFileSync(lockFile, JSON.stringify(lock));
    const program = `
      import {blocksLaunch, createDeps} from ${JSON.stringify(path.resolve(import.meta.dirname, '..', 'src', 'index.js'))};
      const logged = [];
      const deps = createDeps({toolsDir: ${JSON.stringify(path.join(dir, 'tools'))}, appFiles: ${JSON.stringify(APP_FILES)}, log: (level, context, message, data) => logged.push({level, message, ...data}), env: {PATH: process.env.PATH}});
      const reports = await deps.checkAll({quick: true});
      console.log(JSON.stringify({reports: reports.map((r) => ({...r, blocks: blocksLaunch(r)})), logged}));`;
    const {stdout} = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', program], {env: {...process.env, ENSEMBLE_DEPS_LOCK: lockFile}});
    const {reports, logged} = JSON.parse(stdout);
    const ffmpeg = reports.find((r) => r.id === 'ffmpeg');
    assert.equal(ffmpeg.state, 'unverified');
    assert.match(ffmpeg.detail, new RegExp(`no checksum is pinned for ${PLATFORM}`));
    assert.equal(ffmpeg.version, undefined, 'no version is claimed for a build nothing vouches for');
    assert.equal(ffmpeg.canInstall, false);
    assert.equal(ffmpeg.blocks, true);
    assert.equal(reports.find((r) => r.id === 'ffprobe').state, 'ok');
    assert.ok(logged.some((l) => l.level === 'warn' && /no checksum is pinned/.test(l.message) && l.platform === PLATFORM), 'the missing pin is logged');
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('blocksLaunch: only a required dependency that is missing, damaged or unverified', () => {
  const blocks = (required, state) => blocksLaunch({required, state});
  assert.deepEqual(['ok', 'external', 'missing', 'damaged', 'unverified', 'unavailable'].map((s) => blocks(true, s)), [false, false, true, true, true, false]);
  assert.deepEqual(['missing', 'damaged', 'unverified', 'unavailable'].map((s) => blocks(false, s)), [false, false, false, false]);
});

// ---------------------------------------------------------------- fonts

const {checkFonts, fontFiles, fontModules, installFonts, readFontsLock} = await import('../src/fonts.js');

test('fonts lock: every file has an https address, a checksum and a unique name', () => {
  const lock = readFontsLock();
  const files = fontFiles('/app', lock);
  assert.ok(files.length >= 2);
  assert.equal(new Set(files.map((f) => f.dest)).size, files.length);
  for (const f of files) {
    assert.match(f.url, /^https:\/\//);
    assert.match(f.sha256, /^[0-9a-f]{64}$/);
    assert.ok(f.bytes > 0);
    assert.match(f.file, /\.woff2$/);
  }
});

test('fonts: missing, damaged and stale are told apart, and an install with every file present fetches nothing', async () => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'fonts-test-'));
  try {
    const sha = (/** @type {string} */ s) => createHash('sha256').update(s).digest('hex');
    const face = (/** @type {string} */ file, /** @type {string} */ body) => ({file, url: 'https://unreachable.invalid/' + file, sha256: sha(body), bytes: body.length});
    const lock = {
      theme: [face('ui.woff2', 'ui-bytes')],
      families: {Demo: {fontFamily: 'Demo Sans', version: 'v1', faces: [{...face('demo-normal-latin-00000000.woff2', 'demo-bytes'), style: 'normal', subset: 'latin', weights: ['400', '700'], unicodeRange: 'U+0000-00FF'}]}},
    };
    assert.deepEqual(await checkFonts(app, lock), {missing: ['ui.woff2', 'demo-normal-latin-00000000.woff2'], damaged: [], modules: ['Demo.ts', 'families.json'], files: 2});
    for (const f of fontFiles(app, lock)) {
      fs.mkdirSync(path.dirname(f.dest), {recursive: true});
      fs.writeFileSync(f.dest, f.file === 'ui.woff2' ? 'tampered' : 'demo-bytes');
    }
    assert.deepEqual((await checkFonts(app, lock)).damaged, ['ui.woff2']);
    // A damaged file is fetched again; with the address unreachable that fails and says so.
    await assert.rejects(installFonts(app, {}, lock), (e) => e.code === 'network');
    fs.writeFileSync(path.join(app, 'packages/theme/fonts/ui.woff2'), 'ui-bytes');
    const r = await installFonts(app, {}, lock);
    assert.deepEqual(r, {fetched: [], written: ['Demo.ts', 'families.json']});
    const module = fs.readFileSync(path.join(app, 'packages/stack/src/fonts/Demo.ts'), 'utf8');
    assert.match(module, /import file0 from '\.\/files\/demo-normal-latin-00000000\.woff2';/);
    assert.match(module, /localFont\("Demo Sans", \[/);
    assert.equal(fs.readFileSync(path.join(app, 'packages/stack/src/fonts/families.json'), 'utf8'), fontModules(lock)['families.json']);
    assert.deepEqual(await checkFonts(app, lock), {missing: [], damaged: [], modules: [], files: 2});
    assert.deepEqual(await installFonts(app, {}, lock), {fetched: [], written: []});
  } finally {
    fs.rmSync(app, {recursive: true, force: true});
  }
});

// ---------------------------------------------------------------- on-demand sound engines

/** A fresh copy of the module that reads `lock` as its lock file (the lock is read at import). */
const withLock = async (/** @type {Record<string, unknown>} */ patch) => {
  const dir = tmp();
  const file = path.join(dir, 'deps.lock.json');
  fs.writeFileSync(file, JSON.stringify({...LOCK, ...patch}));
  const before = process.env.ENSEMBLE_DEPS_LOCK;
  process.env.ENSEMBLE_DEPS_LOCK = file;
  try {
    const mod = await import(`../src/index.js?lock=${encodeURIComponent(file)}`);
    return {mod, dir};
  } finally {
    if (before === undefined) delete process.env.ENSEMBLE_DEPS_LOCK;
    else process.env.ENSEMBLE_DEPS_LOCK = before;
  }
};

test('sound engines are reported as optional on-demand items and left out of the one-press install', async () => {
  const dir = tmp();
  try {
    const deps = createDeps({toolsDir: dir, appFiles: APP_FILES, log: quiet, env: {PATH: process.env.PATH}});
    const reports = await deps.checkAll({quick: true});
    const by = Object.fromEntries(reports.map((r) => [r.id, r]));
    for (const id of ['sfx', 'csound']) {
      assert.equal(by[id].required, false, id);
      assert.equal(by[id].onDemand, true, id);
      assert.equal(by[id].state, 'missing', id);
      assert.equal(blocksLaunch(by[id]), false, `${id} never blocks the launch`);
      assert.ok(deps.ids.includes(id), `${id} can be named for an install`);
    }
    assert.equal(by.csound.canInstall, true);
    assert.equal(by.csound.size, `${LOCK.csound.mb} MB`);
    // The Python engine is installable exactly when its hashed package list is part of this copy.
    const haveLock = fs.existsSync(path.join(import.meta.dirname, '..', LOCK.sfx.requirements));
    assert.equal(by.sfx.canInstall, haveLock);
    if (!haveLock) assert.match(by.sfx.detail ?? '', /cannot be installed/);
    assert.match(by.sfx.size ?? '', /about \d+ MB to download, \d+ MB on disk/);
    for (const r of reports.filter((x) => x.id !== 'sfx' && x.id !== 'csound')) assert.equal(r.onDemand, false, r.id);
    const now = installableNow(reports).map((r) => r.id);
    assert.equal(now.includes('sfx'), false);
    assert.equal(now.includes('csound'), false);
    assert.ok(now.includes('whisper'), 'everything else that is installable stays in the one press');

    const external = createDeps({toolsDir: dir, appFiles: APP_FILES, log: quiet, env: {PATH: process.env.PATH, STUDIO_SFX_PYTHON: '/opt/py'}});
    const sfx = (await external.checkAll({quick: true})).find((r) => r.id === 'sfx');
    assert.equal(sfx?.state, 'external');
    assert.equal(sfx?.canInstall, false);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('the Python sound engine: an install record for another package list is damaged; the pinned one is ok', async () => {
  const dir = tmp();
  const lockFile = path.join(dir, 'sfx.lock.txt');
  fs.writeFileSync(lockFile, 'numpy==2.5.5 \\\n    --hash=sha256:00\n');
  const patched = await withLock({sfx: {...LOCK.sfx, requirements: lockFile}});
  try {
    const deps = patched.mod.createDeps({toolsDir: dir, appFiles: APP_FILES, log: quiet, env: {PATH: process.env.PATH}});
    const state = async () => (await deps.checkAll({quick: true})).find((r) => r.id === 'sfx');
    assert.equal((await state())?.canInstall, true, 'with its package list it can be installed');
    fs.mkdirSync(path.dirname(deps.paths.sfxPython), {recursive: true});
    fs.writeFileSync(deps.paths.sfxPython, '#!/bin/sh\nexit 0\n', {mode: 0o755});
    fs.writeFileSync(deps.paths.sfxStamp, JSON.stringify({version: '0', packages: {pedalboard: '0.9.0'}, lockSha256: 'f'.repeat(64)}));
    const damaged = await state();
    assert.equal(damaged?.state, 'damaged');
    assert.match(damaged?.detail ?? '', /older set of packages/);
    assert.equal(damaged?.canInstall, true, 'a damaged engine is offered for reinstall');
    fs.writeFileSync(deps.paths.sfxStamp, JSON.stringify({version: '1', packages: {pedalboard: '0.9.26'}, lockSha256: await sha256File(lockFile)}));
    const ok = await state();
    assert.equal(ok?.state, 'ok');
    assert.equal(ok?.version, 'pedalboard 0.9.26');
    fs.writeFileSync(deps.paths.sfxStamp, '{half');
    assert.equal((await state())?.state, 'damaged');
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
    fs.rmSync(patched.dir, {recursive: true, force: true});
  }
});

/** A .tar.gz shaped like an npm tarball: package/dist/csound.js and package/package.json. */
const npmTarball = (/** @type {string} */ dir) => {
  const src = path.join(dir, 'src');
  fs.mkdirSync(path.join(src, 'package', 'dist'), {recursive: true});
  fs.writeFileSync(path.join(src, 'package', 'dist', 'csound.js'), 'export const Csound = () => null;\n');
  fs.writeFileSync(path.join(src, 'package', 'package.json'), '{"name":"@csound/browser","version":"7.0.0"}');
  const file = path.join(dir, 'browser-7.0.0.tgz');
  return promisify(execFile)('tar', ['-czf', file, '-C', src, 'package']).then(() => fs.readFileSync(file));
};

test('Csound: the pinned package is downloaded, checked by its integrity, and only dist/ is kept', async () => {
  const work = tmp();
  const body = await npmTarball(work);
  const integrity = `sha512-${createHash('sha512').update(body).digest('base64')}`;
  const s = await serve((req, res) => res.end(body));
  const {mod, dir} = await withLock({csound: {...LOCK.csound, url: `${s.url}/browser-7.0.0.tgz`, integrity}});
  try {
    const deps = mod.createDeps({toolsDir: dir, appFiles: APP_FILES, log: quiet, env: {PATH: process.env.PATH}});
    const events = [];
    const results = await deps.install(['csound'], (e) => events.push(e));
    assert.deepEqual(results, [{id: 'csound', ok: true}]);
    assert.ok(fs.existsSync(path.join(deps.paths.csoundDir, 'dist', 'csound.js')));
    assert.deepEqual(fs.readdirSync(deps.paths.csoundDir).sort(), ['dist', 'installed.json'], 'nothing but dist/ and the record stays');
    assert.deepEqual(fs.readdirSync(deps.paths.downloads), [], 'the download is removed');
    const report = (await deps.checkAll({quick: true})).find((r) => r.id === 'csound');
    assert.equal(report?.state, 'ok');
    assert.equal(report?.version, '7.0.0');
    assert.equal(report?.canInstall, false);
    assert.ok(events.some((e) => e.phase === 'done' && e.id === 'csound'));

    // A record of another build is damaged and offered for reinstall.
    fs.writeFileSync(deps.paths.csoundStamp, JSON.stringify({version: '6.18.0', integrity: 'sha512-other'}));
    const damaged = (await deps.checkAll({quick: true})).find((r) => r.id === 'csound');
    assert.equal(damaged?.state, 'damaged');
    assert.equal(damaged?.canInstall, true);
  } finally {
    s.close();
    fs.rmSync(dir, {recursive: true, force: true});
    fs.rmSync(work, {recursive: true, force: true});
  }
});

test('Csound: a package that fails its integrity is discarded and nothing is installed', async () => {
  const work = tmp();
  const body = await npmTarball(work);
  const s = await serve((req, res) => res.end(body));
  const {mod, dir} = await withLock({csound: {...LOCK.csound, url: `${s.url}/browser-7.0.0.tgz`, integrity: `sha512-${Buffer.alloc(64).toString('base64')}`}});
  try {
    const deps = mod.createDeps({toolsDir: dir, appFiles: APP_FILES, log: quiet, env: {PATH: process.env.PATH}});
    const [r] = await deps.install(['csound'], () => {});
    assert.equal(r.ok, false);
    assert.match(r.error ?? '', /did not match its checksum/);
    assert.equal(fs.existsSync(deps.paths.csoundDir), false);
    assert.deepEqual(fs.readdirSync(deps.paths.downloads), []);
  } finally {
    s.close();
    fs.rmSync(dir, {recursive: true, force: true});
    fs.rmSync(work, {recursive: true, force: true});
  }
});

test('soundTools: Pure Data is found on PATH; bubblewrap counts only when its probe succeeds', async () => {
  const dir = tmp();
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const env = {PATH: `${bin}:/usr/bin:/bin`};
    // Only the empty folder: neither program (the system's /usr/bin may hold either, so it is left out).
    assert.deepEqual(await soundTools({PATH: bin}), {pd: null, isolation: 'limits-only'});
    fs.writeFileSync(path.join(bin, 'pd'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
    fs.writeFileSync(path.join(bin, 'bwrap'), '#!/bin/sh\nexit 1\n', {mode: 0o755});
    assert.deepEqual(await soundTools(env), {pd: path.join(bin, 'pd'), isolation: 'limits-only'}, 'a bubblewrap that may not isolate is not counted');
    fs.writeFileSync(path.join(bin, 'bwrap'), '#!/bin/sh\n[ "$1" = "--unshare-all" ] && exit 0\nexit 1\n', {mode: 0o755});
    assert.deepEqual(await soundTools(env), {pd: path.join(bin, 'pd'), isolation: 'bwrap'});
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
