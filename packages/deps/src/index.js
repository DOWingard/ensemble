// Every program Ensemble needs besides its own code: where it lives, how it is checked against
// deps.lock.json, and how it is installed or repaired. The application's launch check, its Install
// button and `npm run setup` all go through this one module, so they cannot disagree.
//
// Layout of the tools folder (inside the application's data folder):
//   bin/            small launchers named ffmpeg, ffprobe, whisper; first on the servers' PATH
//   node/           the pinned Node.js, when the machine has none that is new enough
//   uv/<version>/   the pinned uv, which builds the Whisper environment
//   python/         the Python that uv downloads (never the system's)
//   whisper/venv    openai-whisper, installed from whisper.lock.txt (CPU-only PyTorch)
//   whisper/models  model files, verified by checksum
//   sfx/venv        numpy, scipy and pedalboard for generated sound effects (installed on demand)
//   csound/dist     the Csound WebAssembly build for generated sound effects (installed on demand)
//   stamp.json      size, time and checksum of files already verified, so a launch re-hashes nothing
//
// On-demand entries (`onDemand: true`) are reported like the others but never installed by the
// one-press install or a plain `npm run setup`: only when the user asks for them by name.
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {checkFonts, installFonts} from './fonts.js';
import {DepError, compareVersions, download, onPath, run, sha256File, shQuote, stripAnsi} from './util.js';

export {DepError, compareVersions, download, onPath, run, sha256File, stripAnsi} from './util.js';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require_ = createRequire(import.meta.url);

/** The pinned versions and checksums. ENSEMBLE_DEPS_LOCK names another file (a mirror, or a test). */
export const LOCK = JSON.parse(fs.readFileSync(process.env.ENSEMBLE_DEPS_LOCK ?? path.join(PKG, 'deps.lock.json'), 'utf8'));
export const PLATFORM = `${process.platform}-${process.arch}`;
const WHISPER_LOCK = path.join(PKG, LOCK.whisper.requirements);
/** The hashed package list of the sound-effects environment. A copy of Ensemble without it cannot
 * install that environment (the list is resolved with network access when the pins change). */
const SFX_LOCK = path.resolve(PKG, LOCK.sfx.requirements);
/** What the installed sound-effects environment must be able to import. */
const SFX_IMPORTS = 'import numpy, scipy.signal, pedalboard';

/** @typedef {import('./util.js').Log} Log */
/**
 * `unverified`: the program is there, but the lock records no checksum for this platform, so
 * nothing vouches for it. `unavailable`: it belongs to the system and is not installed.
 * @typedef {'ok' | 'missing' | 'damaged' | 'unverified' | 'external' | 'unavailable'} DepState
 */
/**
 * `onDemand`: installed only when asked for by name, never by the one-press install.
 * @typedef {{
 *   id: string, label: string, purpose: string, required: boolean, onDemand: boolean, state: DepState,
 *   version?: string, detail?: string, canInstall: boolean, size?: string, hint?: string,
 * }} DepReport
 */
/** @typedef {{id: string, phase: 'start' | 'progress' | 'line' | 'done' | 'failed', text?: string, fraction?: number, error?: string}} DepEvent */

/** The folder of an installed npm package, wherever the workspace hoisted it. */
const packageDir = (/** @type {string} */ name) => {
  try {
    return path.dirname(require_.resolve(`${name}/package.json`));
  } catch {
    // A package may not export its package.json; look for its folder instead.
    for (let dir = PKG; ; dir = path.dirname(dir)) {
      const candidate = path.join(dir, 'node_modules', name);
      if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
      if (dir === path.dirname(dir)) return path.join(PKG, 'node_modules', name);
    }
  }
};

/**
 * Whether a dependency in this state keeps the application from starting: a required one that is
 * absent, damaged, or cannot be verified. Every caller that gates on the check uses this.
 * @param {{required: boolean, state: DepState}} report
 */
export const blocksLaunch = (report) => report.required && (report.state === 'missing' || report.state === 'damaged' || report.state === 'unverified');

/**
 * What one press of Install (and a plain `npm run setup`) installs: everything installable that is
 * not an on-demand item.
 * @template {{canInstall: boolean, onDemand?: boolean}} R
 * @param {R[]} reports
 * @returns {R[]}
 */
export const installableNow = (reports) => reports.filter((r) => r.canInstall && !r.onDemand);

/**
 * The bubblewrap probe the sound engines run their jobs under: present on PATH, and allowed to make
 * the namespaces they need (some systems forbid unprivileged user namespaces).
 * @param {NodeJS.ProcessEnv} env
 * @param {Log} [log]
 * @returns {Promise<'bwrap' | 'limits-only'>}
 */
const probeIsolation = async (env, log) => {
  const bwrap = onPath('bwrap', env);
  if (!bwrap) return 'limits-only';
  try {
    const r = await run(bwrap, ['--unshare-all', '--die-with-parent', '--ro-bind', '/', '/', 'true'], {timeoutMs: 10_000, env});
    if (r.code === 0) return 'bwrap';
    log?.('info', 'deps', 'bubblewrap is installed but may not isolate here', {code: r.code, timedOut: r.timedOut, stderr: stripAnsi(r.stderr).slice(0, 300)});
  } catch (e) {
    log?.('warn', 'deps', 'bubblewrap could not be started', {bin: bwrap}, e);
  }
  return 'limits-only';
};

/**
 * The parts of sound-effect generation that belong to the system, for the settings page: the
 * Pure Data program, when one is on PATH, and whether jobs can be isolated with bubblewrap.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {Log} [log]
 * @returns {Promise<{pd: string | null, isolation: 'bwrap' | 'limits-only'}>}
 */
export const soundTools = async (env = process.env, log) => {
  const [isolation] = await Promise.all([probeIsolation(env, log)]);
  const pd = onPath('pd', env);
  log?.('debug', 'deps', 'sound tools probed', {pd, isolation});
  return {pd, isolation};
};

/** The npm-style integrity string ("sha512-<base64>") of a file. */
const integrityOf = (/** @type {string} */ file) =>
  new Promise((resolve, reject) => {
    const hash = createHash('sha512');
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(`sha512-${hash.digest('base64')}`))
      .on('error', reject);
  });

/** The install command for the PulseAudio tools on this distribution, from /etc/os-release. */
export const audioToolsHint = (/** @type {string} */ osRelease) => {
  const field = (/** @type {string} */ k) => (osRelease.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1] ?? '').replace(/^"|"$/g, '').toLowerCase();
  const ids = `${field('ID')} ${field('ID_LIKE')}`.split(/\s+/).filter(Boolean);
  const has = (/** @type {string[]} */ ...names) => names.some((n) => ids.includes(n));
  if (has('arch', 'manjaro', 'endeavouros')) return 'sudo pacman -S libpulse';
  if (has('debian', 'ubuntu', 'linuxmint', 'pop')) return 'sudo apt install pulseaudio-utils';
  if (has('fedora', 'rhel', 'centos')) return 'sudo dnf install pulseaudio-utils';
  if (has('opensuse', 'suse', 'opensuse-tumbleweed', 'opensuse-leap')) return 'sudo zypper install pulseaudio-utils';
  if (has('alpine')) return 'sudo apk add pulseaudio-utils';
  if (has('nixos')) return 'nix-env -iA nixos.pulseaudio';
  return null;
};

/**
 * @param {{
 *   toolsDir: string,
 *   appFiles: string,
 *   log: Log,
 *   env?: NodeJS.ProcessEnv,
 *   whisperModel?: () => string,
 * }} o `appFiles`: the application's own files (the folder holding `packages/`).
 */
export const createDeps = (o) => {
  const {toolsDir, log} = o;
  const env = o.env ?? process.env;
  const whisperModel = () => o.whisperModel?.() ?? 'base';
  const studioDir = path.join(o.appFiles, 'packages', 'studio');
  const binDir = path.join(toolsDir, 'bin');
  const paths = {
    node: path.join(toolsDir, 'node', 'bin', 'node'),
    uv: path.join(toolsDir, 'uv', LOCK.uv.version, 'uv'),
    python: path.join(toolsDir, 'python'),
    whisperDir: path.join(toolsDir, 'whisper'),
    venv: path.join(toolsDir, 'whisper', 'venv'),
    whisper: path.join(toolsDir, 'whisper', 'venv', 'bin', 'whisper'),
    whisperStamp: path.join(toolsDir, 'whisper', 'installed.json'),
    models: path.join(toolsDir, 'whisper', 'models'),
    downloads: path.join(toolsDir, 'downloads'),
    ffmpeg: path.join(packageDir('ffmpeg-static'), 'ffmpeg'),
    ffprobe: path.join(packageDir('ffprobe-static'), 'bin', process.platform, process.arch, 'ffprobe'),
    sfxDir: path.join(toolsDir, 'sfx'),
    sfxVenv: path.join(toolsDir, 'sfx', 'venv'),
    sfxPython: path.join(toolsDir, 'sfx', 'venv', 'bin', 'python'),
    sfxStamp: path.join(toolsDir, 'sfx', 'installed.json'),
    csoundDir: path.join(toolsDir, 'csound'),
    csoundStamp: path.join(toolsDir, 'csound', 'installed.json'),
  };

  // ------------------------------------------------------------ verified-file stamps

  const stampFile = path.join(toolsDir, 'stamp.json');
  /** @type {Record<string, {size: number, mtimeMs: number, sha256: string}> | null} */
  let stamps = null;
  const loadStamps = () => {
    if (stamps) return stamps;
    try {
      stamps = JSON.parse(fs.readFileSync(stampFile, 'utf8'));
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') log('warn', 'deps', 'verification stamps unreadable; every file is hashed again', {file: stampFile}, e);
      stamps = {};
    }
    return /** @type {NonNullable<typeof stamps>} */ (stamps);
  };
  const saveStamps = () => {
    try {
      fs.mkdirSync(toolsDir, {recursive: true});
      fs.writeFileSync(`${stampFile}.tmp`, JSON.stringify(stamps, null, 1));
      fs.renameSync(`${stampFile}.tmp`, stampFile);
    } catch (e) {
      log('warn', 'deps', 'could not save the verification stamps; the next launch hashes again', {file: stampFile}, e);
    }
  };
  /** The file's checksum; with `quick`, the recorded one when its size and time are unchanged. */
  const checksum = async (/** @type {string} */ file, /** @type {boolean} */ quick) => {
    const st = fs.statSync(file);
    const all = loadStamps();
    const rec = all[file];
    if (quick && rec && rec.size === st.size && rec.mtimeMs === st.mtimeMs) return rec.sha256;
    const t0 = performance.now();
    const sha256 = await sha256File(file);
    all[file] = {size: st.size, mtimeMs: st.mtimeMs, sha256};
    saveStamps();
    log('debug', 'deps', 'file hashed', {file, bytes: st.size, ms: Math.round(performance.now() - t0)});
    return sha256;
  };

  /**
   * A program that ships inside an npm package, pinned by the package lock and by checksum. The
   * lock records a checksum for every platform the package ships (scripts/pin-binaries.mjs), so
   * a platform without one has no pin at all, and the program is not run on trust.
   */
  const checkPinnedFile = async (/** @type {string} */ file, /** @type {any} */ lock, /** @type {boolean} */ quick) => {
    if (!fs.existsSync(file)) return {state: /** @type {DepState} */ ('missing'), detail: `${file} is not there`};
    const pinned = lock[PLATFORM];
    if (!pinned?.sha256) {
      log('warn', 'deps', 'no checksum is pinned for this platform; the program is not verified and not used', {file, package: lock.package, platform: PLATFORM});
      return {state: /** @type {DepState} */ ('unverified'), detail: `no checksum is pinned for ${PLATFORM}, so this build cannot be verified`, hint: 'npm run pin -w @ensemble/deps'};
    }
    const got = await checksum(file, quick);
    if (got !== pinned.sha256) return {state: /** @type {DepState} */ ('damaged'), detail: `its checksum differs from the pinned build (${got.slice(0, 12)}… instead of ${pinned.sha256.slice(0, 12)}…)`};
    return {state: /** @type {DepState} */ ('ok'), version: pinned.version};
  };

  const emitLines = (/** @type {string} */ id, /** @type {(e: DepEvent) => void} */ emit) => (/** @type {string} */ line) => emit({id, phase: 'line', text: stripAnsi(line).slice(0, 300)});

  /** Runs a step of an install; a non-zero exit is a failure quoted from the program's own output. */
  const step = async (/** @type {string} */ what, /** @type {string} */ bin, /** @type {string[]} */ args, /** @type {Parameters<typeof run>[2]} */ opts) => {
    const t0 = performance.now();
    let r;
    try {
      r = await run(bin, args, opts);
    } catch (e) {
      log('error', 'deps', `${what}: the program could not be started`, {bin}, e);
      throw new DepError('failed', `${what}: ${path.basename(bin)} could not be started (${/** @type {Error} */ (e).message}).`);
    }
    if (r.code !== 0) {
      const tail = stripAnsi(`${r.stderr}\n${r.stdout}`).trim().split('\n').slice(-6).join('\n');
      log('error', 'deps', `${what} failed`, {bin, args, code: r.code, timedOut: r.timedOut, tail});
      throw new DepError('failed', `${what} failed${r.timedOut ? ' (it took too long)' : ''}:\n${tail || `exit ${r.code}`}`);
    }
    log('info', 'deps', `${what} done`, {ms: Math.round(performance.now() - t0)});
    return r;
  };

  /** Unpacks a .tar.gz into a fresh `dest`, replacing what was there only when it unpacked fully. */
  const unpack = async (/** @type {string} */ archive, /** @type {string} */ dest) => {
    const tmp = `${dest}.new`;
    fs.rmSync(tmp, {recursive: true, force: true});
    fs.mkdirSync(tmp, {recursive: true});
    await step(`unpacking ${path.basename(archive)}`, 'tar', ['-xzf', archive, '-C', tmp, '--strip-components=1'], {timeoutMs: 300_000});
    fs.rmSync(dest, {recursive: true, force: true});
    fs.renameSync(tmp, dest);
    fs.rmSync(archive, {force: true});
  };

  const fetchPinned = async (/** @type {string} */ id, /** @type {any} */ lock, /** @type {(e: DepEvent) => void} */ emit) => {
    const pinned = lock[PLATFORM];
    // A download nothing vouches for is never run.
    if (!pinned?.url || !pinned.sha256) throw new DepError('unsupported', `There is no pinned ${id} build for ${PLATFORM}.`);
    const file = path.join(paths.downloads, path.basename(new URL(pinned.url).pathname));
    await download(pinned.url, file, {sha256: pinned.sha256, log, onProgress: (done, total) => emit({id, phase: 'progress', fraction: total ? done / total : undefined, text: `${Math.round(done / 1e6)} MB${total ? ` of ${Math.round(total / 1e6)}` : ''}`})});
    return file;
  };

  // ------------------------------------------------------------ Node

  /**
   * The Node.js the servers run on: ENSEMBLE_NODE_BIN, else the application's own copy, else
   * `node` on PATH when it is new enough. Electron's built-in Node is not used: a native image
   * library Studio depends on crashes inside it.
   * @returns {Promise<{bin: string, version: string, source: 'env' | 'own' | 'system'} | null>}
   */
  const findNode = async () => {
    /** @type {[string | undefined | null, 'env' | 'own' | 'system'][]} */
    const candidates = [
      [env.ENSEMBLE_NODE_BIN, 'env'],
      [paths.node, 'own'],
      [onPath('node', env), 'system'],
    ];
    for (const [bin, source] of candidates) {
      if (!bin || !fs.existsSync(bin)) continue;
      try {
        const r = await run(bin, ['--version'], {timeoutMs: 10_000, env: {...env, ELECTRON_RUN_AS_NODE: undefined}});
        const version = r.stdout.trim().replace(/^v/, '');
        if (r.code === 0 && Number.parseInt(version, 10) >= LOCK.node.minimumMajor) return {bin, version, source};
        log('warn', 'deps', 'node candidate unusable', {bin, source, code: r.code, version});
      } catch (e) {
        log('warn', 'deps', 'node candidate could not be run', {bin, source}, e);
      }
    }
    return null;
  };

  // ------------------------------------------------------------ Claude Code

  /** Where Claude Code is: the development override, PATH, then the places its installer uses. */
  const findClaude = () => {
    const override = env.STUDIO_CLAUDE_BIN;
    if (override) return path.isAbsolute(override) ? (fs.existsSync(override) ? override : null) : onPath(override, env);
    const found = onPath('claude', env);
    if (found) return found;
    // A desktop launcher starts the application without the shell's PATH additions.
    for (const candidate of [path.join(os.homedir(), '.local', 'bin', 'claude'), path.join(os.homedir(), '.claude', 'local', 'claude')]) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  };

  /**
   * Whether Claude Code is installed and signed in. Only two fields of its status are read
   * (signed in or not, and by which method); nothing else it prints is kept, logged or returned.
   * @returns {Promise<{installed: boolean, bin: string | null, version: string | null, note: string | null, signedIn: boolean, method: string | null, problem: string | null}>}
   */
  const claudeStatus = async () => {
    const bin = findClaude();
    if (!bin) return {installed: false, bin: null, version: null, note: null, signedIn: false, method: null, problem: null};
    const t0 = performance.now();
    const [ver, auth] = await Promise.all([
      run(bin, ['--version'], {timeoutMs: 15_000, env}).catch((e) => ({code: -1, stdout: '', stderr: String(e), timedOut: false})),
      run(bin, ['auth', 'status', '--json'], {timeoutMs: 20_000, env}).catch((e) => ({code: -1, stdout: '', stderr: String(e), timedOut: false})),
    ]);
    const version = ver.stdout.match(/(\d+\.\d+\.\d+)/)?.[1] ?? null;
    if (ver.code !== 0 || !version) {
      log('error', 'deps', 'claude is present but did not report a version', {bin, code: ver.code, timedOut: ver.timedOut});
      return {installed: false, bin, version: null, note: null, signedIn: false, method: null, problem: `${bin} could not be run`};
    }
    let note = null;
    if (compareVersions(version, LOCK.claude.minimum) < 0) note = `Claude Code ${version} is older than the oldest version Ensemble was tested with (${LOCK.claude.minimum}).`;
    else if (Number.parseInt(version, 10) > Number.parseInt(LOCK.claude.tested, 10)) note = `Claude Code ${version} is a newer major version than Ensemble was tested with (${LOCK.claude.tested}).`;
    let signedIn = false;
    let method = null;
    let problem = null;
    try {
      // The command exits non-zero when signed out and still prints its JSON.
      const status = JSON.parse(auth.stdout);
      signedIn = status.loggedIn === true;
      method = typeof status.authMethod === 'string' ? status.authMethod : null;
    } catch (e) {
      problem = 'Claude Code did not report its sign-in status';
      log('error', 'deps', 'claude auth status gave no readable answer', {code: auth.code, timedOut: auth.timedOut, bytes: auth.stdout.length}, e);
    }
    log('info', 'deps', 'claude checked', {bin, version, signedIn, method, note, ms: Math.round(performance.now() - t0)});
    return {installed: true, bin, version, note, signedIn, method, problem};
  };

  /** Runs Anthropic's own installer. Ensemble never bundles Claude Code. */
  const installClaude = async (/** @type {(e: DepEvent) => void} */ emit) => {
    const script = path.join(paths.downloads, 'claude-install.sh');
    await download(LOCK.claude.installer, script, {log});
    await step("Anthropic's Claude Code installer", 'bash', [script], {env, timeoutMs: 600_000, onLine: emitLines('claude', emit)});
    fs.rmSync(script, {force: true});
    if (!findClaude()) throw new DepError('failed', "Anthropic's installer finished, but the claude command is still not found.");
  };

  /** Runs Claude Code's own updater and returns the version it then reports. */
  const updateClaude = async (/** @type {(line: string) => void} */ onLine) => {
    const bin = findClaude();
    if (!bin) throw new DepError('failed', 'Claude Code is not installed.');
    await step('updating Claude Code', bin, ['update'], {env, timeoutMs: 600_000, onLine: (line) => onLine(stripAnsi(line).slice(0, 300))});
    return (await claudeStatus()).version;
  };

  /**
   * Starts `claude auth login`. The command opens the system browser itself; its output (and the
   * sign-in link it prints) is passed on for display, and `write` sends a line to it in case it
   * asks for a pasted code. Nothing typed or printed is logged or kept.
   * @param {'claudeai' | 'console' | 'sso'} method
   * @param {{onOutput: (text: string, links: string[]) => void}} h
   */
  const startClaudeLogin = (method, h) => {
    const bin = findClaude();
    if (!bin) throw new DepError('failed', 'Claude Code is not installed.');
    if (!['claudeai', 'console', 'sso'].includes(method)) throw new DepError('failed', `unknown sign-in method "${method}"`);
    const child = spawn(bin, ['auth', 'login', `--${method}`], {env, stdio: ['pipe', 'pipe', 'pipe']});
    log('info', 'deps', 'claude sign-in started', {method, pid: child.pid});
    const forward = (/** @type {Buffer} */ d) => {
      const raw = d.toString();
      const links = [...raw.matchAll(/https:\/\/[^\s\u0007\u001b]+/g)].map((m) => m[0]);
      h.onOutput(stripAnsi(raw), [...new Set(links)]);
    };
    child.stdout.on('data', forward);
    child.stderr.on('data', forward);
    /** @type {Promise<number>} */
    const exited = new Promise((resolve) => {
      child.on('error', (e) => {
        log('error', 'deps', 'claude sign-in could not be started', {method}, e);
        h.onOutput(`Could not start the sign-in: ${e.message}\n`, []);
        resolve(-1);
      });
      child.on('close', (code) => {
        log('info', 'deps', 'claude sign-in command ended', {method, code});
        resolve(code ?? 1);
      });
    });
    return {
      write: (/** @type {string} */ line) => {
        if (child.stdin.writable) child.stdin.write(`${line}\n`);
      },
      stop: () => {
        if (child.exitCode === null) child.kill('SIGTERM');
      },
      exited,
    };
  };

  // ------------------------------------------------------------ the dependencies

  const whisperExternal = () => Boolean(env.STUDIO_WHISPER_BIN);
  const modelLock = () => LOCK.whisperModels[whisperModel()] ?? LOCK.whisperModels.base;
  const chromeBinary = () => {
    const root = path.join(studioDir, 'node_modules', '.remotion', 'chrome-headless-shell');
    try {
      for (const platform of fs.readdirSync(root, {withFileTypes: true})) {
        if (!platform.isDirectory()) continue;
        for (const build of fs.readdirSync(path.join(root, platform.name))) {
          const bin = path.join(root, platform.name, build, 'chrome-headless-shell');
          if (fs.existsSync(bin)) return {bin, version: fs.existsSync(path.join(root, 'VERSION')) ? fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim() : null};
        }
      }
    } catch {
      // the folder appears with the first download
    }
    return null;
  };

  /** Runs a script of an installed npm package with the application's Node. */
  const nodeScript = async (/** @type {string} */ what, /** @type {string} */ cwd, /** @type {string[]} */ args, /** @type {string} */ id, /** @type {(e: DepEvent) => void} */ emit) => {
    const node = await findNode();
    if (!node) throw new DepError('failed', `${what} needs Node.js, which is not installed yet.`);
    await step(what, node.bin, args, {cwd, env: {...env, ELECTRON_RUN_AS_NODE: undefined}, timeoutMs: 900_000, onLine: emitLines(id, emit)});
  };

  /** The pinned uv, downloaded once; it builds the Python environments. */
  const ensureUv = async (/** @type {string} */ id, /** @type {(e: DepEvent) => void} */ emit) => {
    if (fs.existsSync(paths.uv)) return;
    emit({id, phase: 'line', text: `downloading uv ${LOCK.uv.version}`});
    const archive = await fetchPinned(id, LOCK.uv, emit);
    await unpack(archive, path.dirname(paths.uv));
  };

  /** uv works only inside the tools folder: its own Python, its own cache, no user or system configuration. */
  const uvEnvFor = (/** @type {string} */ cache) => ({...env, UV_PYTHON_INSTALL_DIR: paths.python, UV_CACHE_DIR: cache, UV_NO_CONFIG: '1', UV_PYTHON_PREFERENCE: 'only-managed', UV_NO_PROGRESS: '1'});

  /** An install record of an on-demand item, or null when it cannot be read (logged). */
  const readStamp = (/** @type {string} */ file, /** @type {string} */ what) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      log('warn', 'deps', `${what} install record unreadable`, {file}, e);
      return null;
    }
  };

  /** Development: an interpreter that already has the sound-effects packages. */
  const sfxExternal = () => Boolean(env.STUDIO_SFX_PYTHON);

  /**
   * @type {{
   *   id: string, label: string, purpose: string, required: boolean, onDemand?: boolean, size?: () => string,
   *   check: (quick: boolean) => Promise<{state: DepState, version?: string, detail?: string, hint?: string}>,
   *   install?: (emit: (e: DepEvent) => void) => Promise<void>,
   * }[]}
   */
  const DEPS = [
    {
      id: 'node',
      label: 'Node.js',
      purpose: 'runs Rekord and Studio',
      required: true,
      size: () => '30 MB',
      check: async () => {
        const node = await findNode();
        if (!node) return {state: 'missing', detail: `no Node.js ${LOCK.node.minimumMajor} or newer was found`};
        return {state: node.source === 'own' ? 'ok' : 'external', version: node.version, detail: node.source === 'own' ? undefined : `using ${node.bin}`};
      },
      install: async (emit) => {
        const archive = await fetchPinned('node', LOCK.node, emit);
        await unpack(archive, path.join(toolsDir, 'node'));
      },
    },
    {
      id: 'ffmpeg',
      label: 'ffmpeg',
      purpose: 'converts audio and assembles the video',
      required: true,
      size: () => '80 MB',
      check: (quick) => checkPinnedFile(paths.ffmpeg, LOCK.ffmpeg, quick),
      install: async (emit) => {
        fs.rmSync(paths.ffmpeg, {force: true});
        await nodeScript('downloading ffmpeg', path.dirname(paths.ffmpeg), ['install.js'], 'ffmpeg', emit);
      },
    },
    {
      id: 'ffprobe',
      label: 'ffprobe',
      purpose: 'measures audio and video files',
      required: true,
      check: (quick) => checkPinnedFile(paths.ffprobe, LOCK.ffprobe, quick),
      // The binary ships inside its npm package; only reinstalling the package restores it.
      install: async () => {
        throw new DepError('failed', `ffprobe is part of the ${LOCK.ffprobe.package} package. Run "npm install" in the application folder (or reinstall Ensemble) to restore it.`);
      },
    },
    {
      id: 'fonts',
      label: 'Fonts',
      purpose: 'the typefaces of the application and of the videos it renders',
      required: true,
      size: () => '1 MB',
      check: async () => {
        const r = await checkFonts(o.appFiles);
        const n = r.missing.length + r.damaged.length;
        if (n && r.missing.length === r.files) return {state: 'missing', detail: 'the font files have not been fetched'};
        if (n) return {state: 'damaged', detail: `${n} of ${r.files} font files ${n === 1 ? 'is' : 'are'} missing or fail${n === 1 ? 's' : ''} the checksum`};
        if (r.modules.length) return {state: 'damaged', detail: 'the font modules are out of date'};
        return {state: 'ok'};
      },
      install: async (emit) => {
        await installFonts(o.appFiles, {log, onLine: (text) => emit({id: 'fonts', phase: 'line', text})});
      },
    },
    {
      id: 'chrome',
      label: 'Render browser',
      purpose: 'draws every frame of a video (headless Chrome)',
      required: true,
      size: () => '110 MB',
      check: async () => {
        const chrome = chromeBinary();
        if (!chrome) return {state: 'missing', detail: 'it has not been downloaded'};
        if (chrome.version && chrome.version !== LOCK.chrome.version) return {state: 'damaged', detail: `version ${chrome.version} is installed, ${LOCK.chrome.version} is needed`};
        return {state: 'ok', version: chrome.version ?? undefined};
      },
      install: (emit) => nodeScript('downloading the render browser', studioDir, ['--input-type=module', '-e', "import {ensureBrowser} from '@remotion/renderer'; await ensureBrowser(); console.log('render browser ready');"], 'chrome', emit),
    },
    {
      id: 'whisper',
      label: 'Whisper',
      purpose: 'transcribes the voiceover and times every word',
      required: true,
      size: () => `about ${LOCK.whisper.downloadMB} MB to download, ${(LOCK.whisper.installedMB / 1000).toFixed(1)} GB on disk`,
      check: async (quick) => {
        if (whisperExternal()) return {state: 'external', detail: `using ${env.STUDIO_WHISPER_BIN}`};
        if (!fs.existsSync(paths.whisperStamp) || !fs.existsSync(paths.whisper)) return {state: 'missing', detail: 'it has not been installed'};
        let stamp;
        try {
          stamp = JSON.parse(fs.readFileSync(paths.whisperStamp, 'utf8'));
        } catch (e) {
          log('warn', 'deps', 'whisper install record unreadable', {file: paths.whisperStamp}, e);
          return {state: 'damaged', detail: 'its install record is unreadable'};
        }
        const lockSha = await checksum(WHISPER_LOCK, quick);
        if (stamp.lockSha256 !== lockSha) return {state: 'damaged', detail: `an older set of packages is installed (${stamp.version}); ${LOCK.whisper.version} is pinned`};
        if (!quick) {
          const r = await run(paths.whisper, ['--help'], {timeoutMs: 120_000, env}).catch(() => ({code: -1}));
          if (r.code !== 0) return {state: 'damaged', detail: 'the installed program does not start'};
        }
        return {state: 'ok', version: stamp.version};
      },
      install: async (emit) => {
        await ensureUv('whisper', emit);
        const cache = path.join(paths.whisperDir, '.uv-cache');
        const uvEnv = uvEnvFor(cache);
        const lines = emitLines('whisper', emit);
        fs.rmSync(paths.whisperStamp, {force: true});
        fs.rmSync(paths.venv, {recursive: true, force: true});
        fs.mkdirSync(paths.whisperDir, {recursive: true});
        emit({id: 'whisper', phase: 'line', text: `installing Python ${LOCK.python.version}`});
        await step(`installing Python ${LOCK.python.version}`, paths.uv, ['python', 'install', LOCK.python.version], {env: uvEnv, timeoutMs: 900_000, onLine: lines});
        await step('creating the Whisper environment', paths.uv, ['venv', '--python', LOCK.python.version, '--no-project', paths.venv], {env: uvEnv, timeoutMs: 120_000, onLine: lines});
        emit({id: 'whisper', phase: 'line', text: `downloading ${LOCK.whisper.package} ${LOCK.whisper.version} and PyTorch ${LOCK.whisper.torch}`});
        // --no-deps: the lock file lists every package, each with its hashes; nothing else is resolved or fetched.
        await step('installing Whisper', paths.uv, ['pip', 'install', '--python', path.join(paths.venv, 'bin', 'python'), '--no-deps', '--require-hashes', '--torch-backend', 'cpu', '-r', WHISPER_LOCK], {env: uvEnv, timeoutMs: 3_600_000, onLine: lines});
        await step('starting Whisper once', paths.whisper, ['--help'], {env, timeoutMs: 300_000});
        fs.rmSync(cache, {recursive: true, force: true});
        fs.writeFileSync(paths.whisperStamp, JSON.stringify({package: LOCK.whisper.package, version: LOCK.whisper.version, torch: LOCK.whisper.torch, python: LOCK.python.version, uv: LOCK.uv.version, lockSha256: await checksum(WHISPER_LOCK, false), at: new Date().toISOString()}, null, 1));
      },
    },
    {
      id: 'whisper-model',
      label: 'Whisper model',
      purpose: 'the speech model Whisper transcribes with',
      required: true,
      size: () => `${modelLock().mb} MB`,
      check: async (quick) => {
        if (whisperExternal()) return {state: 'external', detail: 'the external Whisper manages its own models'};
        const m = modelLock();
        const file = path.join(paths.models, m.file);
        if (!fs.existsSync(file)) return {state: 'missing', version: whisperModel(), detail: `the "${whisperModel()}" model has not been downloaded`};
        const got = await checksum(file, quick);
        if (got !== m.sha256) return {state: 'damaged', version: whisperModel(), detail: 'its checksum is wrong (an interrupted download?)'};
        return {state: 'ok', version: whisperModel()};
      },
      install: async (emit) => {
        const m = modelLock();
        await download(`${LOCK.whisperModelsUrl}/${m.sha256}/${m.file}`, path.join(paths.models, m.file), {sha256: m.sha256, log, onProgress: (done, total) => emit({id: 'whisper-model', phase: 'progress', fraction: total ? done / total : undefined, text: `${Math.round(done / 1e6)} MB${total ? ` of ${Math.round(total / 1e6)}` : ''}`})});
      },
    },
    {
      id: 'audio',
      label: 'Audio capture tools',
      purpose: 'Rekord records through PulseAudio or PipeWire (parec, pactl)',
      required: false,
      check: async () => {
        const missing = ['parec', 'pactl'].filter((tool) => !onPath(tool, env));
        if (!missing.length) return {state: 'ok'};
        let hint = null;
        try {
          hint = audioToolsHint(fs.readFileSync('/etc/os-release', 'utf8'));
        } catch (e) {
          log('debug', 'deps', 'could not read /etc/os-release for the install hint', {}, e);
        }
        // These belong to the system: they need root to install, so the application only says how.
        return {state: 'unavailable', detail: `${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not installed; recording will not work`, hint: hint ?? "Install the PulseAudio command-line tools (parec, pactl) with your distribution's package manager."};
      },
    },
    {
      id: 'sfx',
      label: 'Python sound engine',
      purpose: 'makes sound effects with numpy, scipy and pedalboard',
      required: false,
      onDemand: true,
      size: () => `about ${LOCK.sfx.downloadMB} MB to download, ${LOCK.sfx.installedMB} MB on disk`,
      check: async (quick) => {
        if (sfxExternal()) return {state: 'external', detail: `using ${env.STUDIO_SFX_PYTHON}`};
        const haveLock = fs.existsSync(SFX_LOCK);
        if (!fs.existsSync(paths.sfxStamp) || !fs.existsSync(paths.sfxPython)) {
          return {state: 'missing', detail: haveLock ? 'it has not been installed' : `it has not been installed, and this copy of Ensemble lacks its pinned package list (${LOCK.sfx.requirements}), so it cannot be installed`};
        }
        const stamp = readStamp(paths.sfxStamp, 'sound engine');
        if (!stamp) return {state: 'damaged', detail: 'its install record is unreadable'};
        if (!haveLock) return {state: 'unverified', version: stamp.packages?.pedalboard ? `pedalboard ${stamp.packages.pedalboard}` : undefined, detail: `the pinned package list (${LOCK.sfx.requirements}) is missing, so the installed set cannot be verified`};
        const lockSha = await checksum(SFX_LOCK, quick);
        if (stamp.lockSha256 !== lockSha) return {state: 'damaged', detail: `an older set of packages is installed (${stamp.version ?? 'unknown'}); set ${LOCK.sfx.version} is pinned`};
        if (!quick) {
          const r = await run(paths.sfxPython, ['-I', '-c', SFX_IMPORTS], {timeoutMs: 120_000, env}).catch((e) => ({code: -1, stderr: String(e), stdout: '', timedOut: false}));
          if (r.code !== 0) {
            const why = stripAnsi(r.stderr).trim().split('\n').pop() ?? '';
            log('warn', 'deps', 'the sound engine does not import its packages', {code: r.code, why: why.slice(0, 300)});
            return {state: 'damaged', detail: `its packages do not load${why ? ` (${why.slice(0, 160)})` : ''}`};
          }
        }
        return {state: 'ok', version: `pedalboard ${stamp.packages?.pedalboard ?? LOCK.sfx.packages.pedalboard}`};
      },
      // Without the pinned list there is nothing it could install with its hashes checked.
      install: fs.existsSync(SFX_LOCK)
        ? async (emit) => {
            await ensureUv('sfx', emit);
            const cache = path.join(paths.sfxDir, '.uv-cache');
            const uvEnv = uvEnvFor(cache);
            const lines = emitLines('sfx', emit);
            fs.rmSync(paths.sfxStamp, {force: true});
            fs.rmSync(paths.sfxVenv, {recursive: true, force: true});
            fs.mkdirSync(paths.sfxDir, {recursive: true});
            try {
              emit({id: 'sfx', phase: 'line', text: `installing Python ${LOCK.python.version}`});
              await step(`installing Python ${LOCK.python.version}`, paths.uv, ['python', 'install', LOCK.python.version], {env: uvEnv, timeoutMs: 900_000, onLine: lines});
              await step('creating the sound engine environment', paths.uv, ['venv', '--python', LOCK.python.version, '--no-project', paths.sfxVenv], {env: uvEnv, timeoutMs: 120_000, onLine: lines});
              emit({id: 'sfx', phase: 'line', text: `downloading ${Object.entries(LOCK.sfx.packages).map(([k, v]) => `${k} ${v}`).join(', ')}`});
              // --no-deps: the lock file lists every package, each with its hashes; nothing else is resolved or fetched.
              await step('installing the sound engine packages', paths.uv, ['pip', 'install', '--python', paths.sfxPython, '--no-deps', '--require-hashes', '-r', SFX_LOCK], {env: uvEnv, timeoutMs: 1_800_000, onLine: lines});
              await step('loading the sound engine packages once', paths.sfxPython, ['-I', '-c', SFX_IMPORTS], {env, timeoutMs: 300_000});
            } finally {
              fs.rmSync(cache, {recursive: true, force: true});
            }
            fs.writeFileSync(paths.sfxStamp, JSON.stringify({version: LOCK.sfx.version, packages: LOCK.sfx.packages, python: LOCK.python.version, uv: LOCK.uv.version, lockSha256: await checksum(SFX_LOCK, false), at: new Date().toISOString()}, null, 1));
          }
        : undefined,
    },
    {
      id: 'csound',
      label: 'Csound',
      purpose: 'makes sound effects from Csound code',
      required: false,
      onDemand: true,
      size: () => `${LOCK.csound.mb} MB`,
      check: async () => {
        if (!fs.existsSync(paths.csoundStamp) || !fs.existsSync(path.join(paths.csoundDir, 'dist', 'csound.js'))) return {state: 'missing', detail: 'it has not been installed'};
        const stamp = readStamp(paths.csoundStamp, 'Csound');
        if (!stamp) return {state: 'damaged', detail: 'its install record is unreadable'};
        if (stamp.integrity !== LOCK.csound.integrity) return {state: 'damaged', detail: `another build is installed (${stamp.version ?? 'unknown'}); ${LOCK.csound.version} is pinned`};
        return {state: 'ok', version: stamp.version};
      },
      // A pinned file, not an npm dependency: the package's manifest pulls in a compiler toolchain
      // that the WebAssembly build does not need. Only its dist/ folder is kept.
      install: async (emit) => {
        const archive = path.join(paths.downloads, path.basename(new URL(LOCK.csound.url).pathname));
        await download(LOCK.csound.url, archive, {log, onProgress: (done, total) => emit({id: 'csound', phase: 'progress', fraction: total ? done / total : undefined, text: `${(done / 1e6).toFixed(1)} MB${total ? ` of ${(total / 1e6).toFixed(1)}` : ''}`})});
        const got = await integrityOf(archive);
        if (got !== LOCK.csound.integrity) {
          fs.rmSync(archive, {force: true});
          log('error', 'deps', 'the Csound package failed its checksum; it was discarded', {expected: LOCK.csound.integrity, got});
          throw new DepError('checksum', `${path.basename(archive)} did not match its checksum. The file was discarded; try again.`);
        }
        fs.rmSync(paths.csoundStamp, {force: true});
        const unpacked = path.join(paths.csoundDir, 'package');
        const dist = path.join(paths.csoundDir, 'dist');
        try {
          await unpack(archive, unpacked);
          if (!fs.existsSync(path.join(unpacked, 'dist', 'csound.js'))) throw new DepError('failed', 'The Csound package has no dist/csound.js; it cannot be used.');
          fs.rmSync(dist, {recursive: true, force: true});
          fs.renameSync(path.join(unpacked, 'dist'), dist);
        } finally {
          fs.rmSync(unpacked, {recursive: true, force: true});
          fs.rmSync(archive, {force: true});
        }
        fs.writeFileSync(paths.csoundStamp, JSON.stringify({package: LOCK.csound.package, version: LOCK.csound.version, integrity: LOCK.csound.integrity, at: new Date().toISOString()}, null, 1));
      },
    },
  ];

  /** One installed-or-not report per dependency. `quick`: trust files verified before whose size and time are unchanged. */
  const checkAll = async ({quick = true} = {}) => {
    const t0 = performance.now();
    /** @type {DepReport[]} */
    const reports = await Promise.all(
      DEPS.map(async (dep) => {
        /** @type {Awaited<ReturnType<typeof dep.check>>} */
        let r;
        try {
          r = await dep.check(quick);
        } catch (e) {
          log('error', 'deps', 'dependency check threw; reported as damaged', {id: dep.id}, e);
          r = {state: 'damaged', detail: `it could not be checked (${/** @type {Error} */ (e).message})`};
        }
        return {id: dep.id, label: dep.label, purpose: dep.purpose, required: dep.required, onDemand: dep.onDemand === true, state: r.state, version: r.version, detail: r.detail, hint: r.hint, canInstall: Boolean(dep.install) && (r.state === 'missing' || r.state === 'damaged'), size: dep.size?.()};
      }),
    );
    // An on-demand item that was never asked for is not a problem.
    const bad = reports.filter((r) => (r.state === 'missing' && !r.onDemand) || r.state === 'damaged' || r.state === 'unverified');
    log(bad.length ? 'warn' : 'info', 'deps', 'dependencies checked', {quick, ms: Math.round(performance.now() - t0), states: Object.fromEntries(reports.map((r) => [r.id, r.state]))});
    return reports;
  };

  /**
   * Installs or repairs the named dependencies, in order. One failing does not stop the others;
   * each failure is reported with its exact reason.
   * @param {string[]} ids @param {(e: DepEvent) => void} onEvent
   * @returns {Promise<{id: string, ok: boolean, error?: string}[]>}
   */
  const install = async (ids, onEvent) => {
    const results = [];
    for (const dep of DEPS) {
      if (!ids.includes(dep.id) || !dep.install) continue;
      const t0 = performance.now();
      onEvent({id: dep.id, phase: 'start'});
      log('info', 'deps', 'install started', {id: dep.id});
      try {
        await dep.install(onEvent);
        onEvent({id: dep.id, phase: 'done'});
        log('info', 'deps', 'install finished', {id: dep.id, ms: Math.round(performance.now() - t0)});
        results.push({id: dep.id, ok: true});
      } catch (e) {
        const error = e instanceof DepError ? e.message : `${dep.label} could not be installed: ${/** @type {Error} */ (e).message}`;
        if (!(e instanceof DepError)) log('error', 'deps', 'install failed unexpectedly', {id: dep.id}, e);
        else log('warn', 'deps', 'install failed', {id: dep.id, code: e.code, ms: Math.round(performance.now() - t0)});
        onEvent({id: dep.id, phase: 'failed', error});
        results.push({id: dep.id, ok: false, error});
      }
    }
    return results;
  };

  /**
   * Writes the launchers in <tools>/bin and returns that folder. Programs the servers start by
   * their plain name (ffmpeg, ffprobe, whisper) then resolve to the pinned builds, for the
   * servers and for everything they start in turn.
   */
  const writeShims = () => {
    /** @type {Record<string, string | null>} */
    const shims = {
      ffmpeg: fs.existsSync(paths.ffmpeg) ? `exec ${shQuote(paths.ffmpeg)} "$@"` : null,
      ffprobe: fs.existsSync(paths.ffprobe) ? `exec ${shQuote(paths.ffprobe)} "$@"` : null,
      whisper: !whisperExternal() && fs.existsSync(paths.whisper) ? `exec ${shQuote(paths.whisper)} --model_dir ${shQuote(paths.models)} "$@"` : null,
    };
    fs.mkdirSync(binDir, {recursive: true});
    const written = [];
    for (const [name, body] of Object.entries(shims)) {
      const file = path.join(binDir, name);
      if (!body) {
        // No pinned build to point at: the plain name must not resolve to a stale launcher.
        fs.rmSync(file, {force: true});
        continue;
      }
      const text = `#!/bin/sh\n# Written by Ensemble at every launch; edits are overwritten.\n${body}\n`;
      if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) fs.writeFileSync(file, text, {mode: 0o755});
      fs.chmodSync(file, 0o755);
      written.push(name);
    }
    log('debug', 'deps', 'launchers written', {dir: binDir, names: written});
    return binDir;
  };

  return {paths, binDir, checkAll, install, writeShims, findNode, findClaude, claudeStatus, installClaude, updateClaude, startClaudeLogin, ids: DEPS.map((d) => d.id)};
};
