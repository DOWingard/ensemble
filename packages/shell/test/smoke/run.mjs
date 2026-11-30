#!/usr/bin/env node
// Runs the application's smoke test (packages/shell/src/smoke.js, started by ENSEMBLE_SMOKE) on a
// headless display, in a sandbox of its own: data folder, workspace, tools folder and a stand-in
// for the agent and transcription programs. Nothing of the user's own setup is read or changed,
// except an installed tools folder that `full` and `repair` use through read-only links.
//
//   npm run smoke                          no-style, then setup-fail
//   npm run smoke -- --mode full --style <tokens.json> [--tools <dir>]
//   npm run smoke -- --mode live --keep <dir> [--from <stage>] [--until <stage>]
//                                          the whole workflow with the real agent and Fish Audio
//   npm run smoke -- --help
//
// Progress is logged as JSON lines on stderr; the verdict of each mode is printed on stdout.
// Exit status: 0 every mode passed, 1 a mode failed, 2 the run could not start, 130 interrupted.
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {appDataDir, expandHome} from '@ensemble/settings';
import {shadowTools, unreachableLock, writeRekordProject, writeSettings, writeStudioProject} from './fixtures.mjs';
import {updateScenario} from './update.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..', '..');
/** The style a run uses when none is given: complete, valid and of no channel. */
const BASE_STYLE = path.join(REPO, 'packages', 'stack', 'style', 'neutral.style.json');
const STUB = path.join(HERE, 'stub-agent.mjs');
const LOCK_FILE = path.join(REPO, 'packages', 'deps', 'deps.lock.json');
const WIDTH = 1600;
const HEIGHT = 1000;
const DISPLAY_START_MS = 15_000;
/** How long a process group gets to quit after SIGTERM before it is killed. */
const STOP_GRACE_MS = 15_000;
const RUN_ID = randomUUID().slice(0, 8);
/**
 * The test never needs the graphics card, and a driver fault in a test must not be able to take
 * the desktop down with it. Unless --allow-gpu is given, the display server composites in software,
 * the application starts with --disable-gpu, anything that still asks for OpenGL gets the software
 * rasteriser, and the render browser uses its software backend.
 */
const SOFTWARE_ENV = {LIBGL_ALWAYS_SOFTWARE: '1', GALLIUM_DRIVER: 'llvmpipe', KWIN_COMPOSE: 'Q', WLR_RENDERER: 'pixman'};
const SOFTWARE_APP_ARGS = ['--disable-gpu'];
/** How often the processes of a run are looked over for an open graphics device. */
const GPU_WATCH_MS = 250;

/**
 * What each mode needs from the sandbox.
 *   style: 'env' passes --style to the check that adds one; 'profile' puts it in the profile.
 *   tools: 'empty' an empty folder; 'shadow' the installed folder through links; 'shadow-repair'
 *     the same with the Whisper model of `whisperModel` left out, for the repair to restore.
 *   whisperStub: the stand-in also answers for Whisper, so no transcriber is needed.
 *   standIn: false leaves the agent program to be found (or not) as on a user's machine.
 *   unreachable: every download address points at a closed port.
 * `tiny` is the smallest model, so a repair downloads as little as possible.
 */
const MODES = /** @type {const} */ ({
  'no-style': {style: 'env', tools: 'empty', whisperStub: true, unreachable: false, whisperModel: undefined},
  'setup-fail': {style: null, tools: 'empty', whisperStub: false, unreachable: true, whisperModel: undefined},
  full: {style: 'profile', tools: 'shadow', whisperStub: true, unreachable: false, whisperModel: undefined},
  repair: {style: 'profile', tools: 'shadow-repair', whisperStub: false, unreachable: false, whisperModel: 'tiny'},
  // Several launches of a packaged application against an update server the runner controls (update.mjs).
  update: {style: null, tools: 'empty', whisperStub: true, unreachable: false, whisperModel: undefined},
  // A first launch on a machine without Node, a transcriber or an agent program: everything is
  // really downloaded and installed, so no stand-in is used. Run in a container by test/clean.
  clean: {style: 'profile-optional', tools: 'empty', whisperStub: false, unreachable: false, whisperModel: undefined, standIn: false},
  // The whole workflow as a user runs it, from a style sheet to an exported video, with the real
  // agent program, the installed tools, the user's own skills and Fish Audio (smoke-live.js). It
  // costs agent use and Fish Audio credit, so it runs in stages on a kept sandbox and never by default.
  live: {style: null, tools: 'shadow', whisperStub: false, unreachable: false, whisperModel: undefined, standIn: false},
});
/** The stages of `live`, in their order; each records in the sandbox what the later ones need. */
const LIVE_STAGES = /** @type {const} */ (['style', 'scribe', 'voices', 'rekord', 'build', 'export']);
/** Where a live sandbox keeps what its finished stages recorded. */
const liveStateFile = (/** @type {string} */ dir) => path.join(dir, 'state.json');
/** The two modes that need nothing from outside the repository. */
const DEFAULT_MODES = ['no-style', 'setup-fail'];
/** Variables that change what the application or its servers read; only the runner sets them. */
const OVERRIDE_RE = /^(ENSEMBLE|STUDIO|REKORD|SCRIBE|CHANNEL|STUB)_|^STACK_DIR$|^ELECTRON_RUN_AS_NODE$|^FISH_AUDIO_API_KEY$/;
/** Variables of a Claude Code session the runner itself was started from. The application starts
 * agents of its own, which must not take themselves for a part of that session. */
const AGENT_SESSION_RE = /^CLAUDECODE$|^CLAUDE_(PID|EFFORT)$|^CLAUDE_CODE_(ENTRYPOINT|EXECPATH|SESSION_ID|SESSION_ATTENDED|CHILD_SESSION|CHILD_NOTES_DIR|BRIDGE_SESSION_ID|MESSAGING_SOCKET|MESSAGING_TOKEN)$/;
/** Machine settings the user may need to run anything at all; passed through. */
const PASS_THROUGH = new Set(['ENSEMBLE_NODE_BIN']);

const USAGE = `Usage: npm run smoke -- [options]

  --mode <name>    no-style | setup-fail | full | repair | update | clean | live
                   Without it: no-style, then setup-fail (they need nothing outside the repository).
  --style <file>   a style tokens JSON file for the profile in full, repair and clean
                   (default: the stack's base style, packages/stack/style/neutral.style.json)
  --tools <dir>    the installed libraries for full and repair
                   (default: the application's own tools folder, <app data>/tools)
  --app <path>     run a packaged application (an AppImage, or dist/out/linux-unpacked/ensemble)
                   instead of this clone
  --app-arg <arg>  an extra argument for the application (repeatable)
  --speech <wav>, --speech-words <a,b,…>, --project <dir>
                   for clean: a spoken file to transcribe and words expected in it, and a finished
                   Studio project to open, render a frame of and undo a change in (it is copied;
                   default: a one-scene project generated for the run, as in full)
  --allow-gpu      let the display server and the application use the graphics card. Without it
                   everything is drawn in software and the run stops if the card is used.
  --update-from <AppImage>, --update-to <dir>, --update-port <n>
                   for update: the older package, the folder holding latest-linux.yml and the newer
                   package, and the port both were built for with ENSEMBLE_UPDATE_URL (default 5199)
  --keep <dir>     build the sandbox in <dir> (absent or empty, outside the repository) and keep it
  --from <stage>, --until <stage>
                   for live: the first and the last stage to run, of ${LIVE_STAGES.join(', ')}
                   (default: all of them). live uses the real agent program and Fish Audio, which
                   cost money: it needs FISH_AUDIO_API_KEY in the environment and --keep <dir>. A
                   --keep folder that holds a live run continues it: --from a stage runs from there
                   on, every earlier stage having passed, and nothing already paid for is repeated.
  --skill <name>   for live: the skill of yours the script agent is told to use
                   (default language-filter; it must exist in ~/.claude/skills)
  --fish-model <m> for live: the Fish Audio model chosen in Settings before the voices are
                   made (default s2.1-pro-free, which costs nothing)
  --timeout <s>    seconds the application may run in each mode (default 300; 3600 for clean;
                   28800 for live)
  -h, --help       this text

The sandbox is a new temporary folder, removed after a passing or interrupted run and kept after a
failing one. Display servers, in order: kwin_wayland --virtual, weston --backend=headless, xvfb-run.`;

// ---------------------------------------------------------------- logging

const LEVELS = {debug: 10, info: 20, warn: 30, error: 40};
const threshold = LEVELS[/** @type {keyof typeof LEVELS} */ (process.env.ENSEMBLE_LOG_LEVEL)] ?? LEVELS.info;

/** One JSON line on stderr. */
const log = (/** @type {keyof typeof LEVELS} */ level, /** @type {string} */ context, /** @type {string} */ message, /** @type {Record<string, unknown>} */ fields = {}, /** @type {unknown} */ error = undefined) => {
  if (LEVELS[level] < threshold) return;
  /** @type {Record<string, unknown>} */
  const line = {timestamp: new Date().toISOString(), level, context, message, run: RUN_ID, ...fields};
  if (error !== undefined) {
    line.error = error instanceof Error ? error.message : String(error);
    line.stack = error instanceof Error ? error.stack : undefined;
  }
  process.stderr.write(`${JSON.stringify(line)}\n`);
};

/** Stops before anything is built: bad arguments or a missing prerequisite. */
const refuse = (/** @type {string} */ message, /** @type {Record<string, unknown>} */ fields = {}) => {
  log('error', 'args', message, fields);
  process.stderr.write(`\nsmoke: ${message}\n${fields.usage ? `\n${USAGE}\n` : ''}`);
  process.exit(2);
};

const seconds = (/** @type {number} */ ms) => `${(ms / 1000).toFixed(1)} s`;

// ---------------------------------------------------------------- paths

/** Arguments are relative to where the command was typed; npm runs scripts from the package root. */
const BASE_CWD = process.env.INIT_CWD ?? process.cwd();
const resolveArg = (/** @type {string} */ p) => path.resolve(BASE_CWD, expandHome(p));

/** The path with symbolic links resolved as far as it exists. */
const realish = (/** @type {string} */ p) => {
  let head = path.resolve(p);
  const tail = [];
  while (!fs.existsSync(head) && path.dirname(head) !== head) {
    tail.unshift(path.basename(head));
    head = path.dirname(head);
  }
  try {
    return path.join(fs.realpathSync(head), ...tail);
  } catch {
    return path.resolve(p);
  }
};
const isInside = (/** @type {string} */ child, /** @type {string} */ parent) => {
  const rel = path.relative(realish(parent), realish(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** The executable `name` on PATH, or null. */
const onPath = (/** @type {string} */ name) => {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      // not in this folder
    }
  }
  return null;
};

// ---------------------------------------------------------------- arguments

/** @returns {{modes: (keyof typeof MODES)[], style: string | null, tools: string | null, app: string | null, keep: string | null, timeoutMs: number}} */
const readArgs = () => {
  let values;
  try {
    ({values} = parseArgs({
      args: process.argv.slice(2),
      options: {
        mode: {type: 'string'},
        style: {type: 'string'},
        tools: {type: 'string'},
        app: {type: 'string'},
        'app-arg': {type: 'string', multiple: true},
        'allow-gpu': {type: 'boolean'},
        speech: {type: 'string'},
        'speech-words': {type: 'string'},
        project: {type: 'string'},
        'update-from': {type: 'string'},
        'update-to': {type: 'string'},
        'update-port': {type: 'string'},
        keep: {type: 'string'},
        from: {type: 'string'},
        until: {type: 'string'},
        skill: {type: 'string'},
        'fish-model': {type: 'string'},
        timeout: {type: 'string'},
        help: {type: 'boolean', short: 'h'},
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (e) {
    refuse(/** @type {Error} */ (e).message, {usage: true});
    throw e;
  }
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }

  if (values.mode !== undefined && !Object.hasOwn(MODES, values.mode)) refuse(`unknown mode "${values.mode}"; the modes are ${Object.keys(MODES).join(', ')}`, {usage: true});
  const modes = /** @type {(keyof typeof MODES)[]} */ (values.mode ? [values.mode] : DEFAULT_MODES);

  let style = null;
  if (values.style !== undefined) {
    style = resolveArg(values.style);
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(style, 'utf8'));
    } catch (e) {
      refuse(`--style ${style} cannot be used: ${/** @type {Error} */ (e).message}`, {style});
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) refuse(`--style ${style} is not a JSON object, so it is not a style tokens file`, {style});
  }
  for (const mode of modes) {
    // A mode that needs a profile with a style uses the stack's base style unless another is given.
    if (MODES[mode].style === 'profile' && !style) style = BASE_STYLE;
    if (!MODES[mode].style && style) log('warn', 'args', '--style is not used by this mode', {mode});
  }

  /** @type {{speech: string | null, words: string, project: string | null} | null} */
  let clean = null;
  if (modes.includes('clean')) {
    const speech = values.speech !== undefined ? resolveArg(values.speech) : null;
    if (speech && !fs.existsSync(speech)) refuse(`--speech ${speech} does not exist`, {speech});
    const project = values.project !== undefined ? resolveArg(values.project) : null;
    if (project && !fs.existsSync(path.join(project, 'project.json'))) refuse(`--project ${project} is not a Studio project folder (it holds no project.json)`, {project});
    // A project carries the style it was made with, and the profile needs one for Studio to build.
    if (project && !fs.existsSync(path.join(project, 'style.json'))) refuse(`--project ${project} has no style.json of its own, so it is not a finished Studio project`, {project});
    if (project && !style) style = path.join(project, 'style.json');
    // Without a project of the user's, the run generates one and needs a style to pin it to.
    if (!project && !style) style = BASE_STYLE;
    clean = {speech, words: values['speech-words'] ?? '', project};
  }

  let tools = null;
  const needsTools = modes.filter((m) => MODES[m].tools !== 'empty');
  if (needsTools.length) {
    // The application's own default: <app data>/tools, from this user's environment.
    tools = values.tools !== undefined ? resolveArg(values.tools) : path.join(appDataDir(), 'tools');
    if (!fs.existsSync(tools) || !fs.statSync(tools).isDirectory()) refuse(`--mode ${needsTools[0]} needs an installed tools folder and there is none at ${tools}: install the libraries with \`npm run setup\` (or the application's Install button), or name the folder with --tools <dir>`, {tools, flag: values.tools !== undefined});
    if (needsTools.includes('repair') && !fs.existsSync(path.join(tools, 'whisper', 'installed.json'))) refuse(`--mode repair needs Whisper installed in the tools folder, and ${tools} has none`, {tools});
    log('info', 'args', 'tools folder chosen', {tools, from: values.tools !== undefined ? '--tools' : 'application default'});
  } else if (values.tools !== undefined) log('warn', 'args', '--tools is not used by these modes; they use an empty tools folder', {modes});

  let app = null;
  if (values.app !== undefined) {
    app = resolveArg(values.app);
    try {
      fs.accessSync(app, fs.constants.X_OK);
      if (!fs.statSync(app).isFile()) throw new Error('it is not a file');
    } catch (e) {
      refuse(`--app ${app} is not an executable file (${/** @type {Error} */ (e).message})`, {app});
    }
  }

  /** @type {{from: string, to: string, port: number} | null} */
  let update = null;
  if (modes.includes('update')) {
    if (!values['update-from'] || !values['update-to']) refuse('--mode update needs --update-from <the older AppImage> and --update-to <the folder holding latest-linux.yml and the newer AppImage>', {usage: true});
    const from = resolveArg(/** @type {string} */ (values['update-from']));
    const to = resolveArg(/** @type {string} */ (values['update-to']));
    if (!fs.existsSync(from) || !fs.statSync(from).isFile()) refuse(`--update-from ${from} is not a file`, {from});
    if (!fs.existsSync(path.join(to, 'latest-linux.yml'))) refuse(`--update-to ${to} holds no latest-linux.yml; build the newer version with ENSEMBLE_UPDATE_URL set`, {to});
    const port = Number(values['update-port'] ?? 5199);
    if (!Number.isInteger(port) || port < 1 || port > 65535) refuse(`--update-port must be a port number, not "${values['update-port']}"`, {usage: true});
    update = {from, to, port};
  }

  /** @type {{from: typeof LIVE_STAGES[number], until: typeof LIVE_STAGES[number], skill: string, fishModel: string, resume: boolean} | null} */
  let live = null;
  if (modes.includes('live')) {
    const stage = (/** @type {string | undefined} */ v, /** @type {string} */ flag, /** @type {string} */ fallback) => {
      const name = v ?? fallback;
      if (!(/** @type {readonly string[]} */ (LIVE_STAGES)).includes(name)) refuse(`${flag} must be one of ${LIVE_STAGES.join(', ')}, not "${name}"`, {usage: true});
      return /** @type {typeof LIVE_STAGES[number]} */ (name);
    };
    const from = stage(values.from, '--from', LIVE_STAGES[0]);
    const until = stage(values.until, '--until', /** @type {string} */ (LIVE_STAGES.at(-1)));
    if (LIVE_STAGES.indexOf(from) > LIVE_STAGES.indexOf(until)) refuse(`--from ${from} comes after --until ${until}`, {usage: true});
    const skill = values.skill ?? 'language-filter';
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(skill)) refuse(`--skill must be the name of one of your skills, not "${skill}"`, {usage: true});
    // Whether the application offers the model is found out where it is chosen, in Settings.
    const fishModel = values['fish-model'] ?? 's2.1-pro-free';
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(fishModel)) refuse(`--fish-model must be the name of a Fish Audio model, not "${fishModel}"`, {usage: true});
    // Only whether it is set is ever looked at or logged, never its value.
    if (!process.env.FISH_AUDIO_API_KEY?.trim()) refuse('--mode live makes the voices with Fish Audio and needs FISH_AUDIO_API_KEY in the environment; it is passed to the application for this mode only and is never logged');
    const skillFile = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'skills', skill, 'SKILL.md');
    if (!fs.existsSync(skillFile)) refuse(`--mode live has the script agent use your skill /${skill}, and there is no ${skillFile}; name another with --skill <name>`, {skill, skillFile});
    if (values.keep === undefined) refuse('--mode live needs --keep <dir>: the sandbox holds what each finished stage recorded, which is what --from <stage> continues from', {usage: true});
    live = {from, until, skill, fishModel, resume: false};
  } else {
    for (const flag of /** @type {const} */ (['from', 'until', 'skill', 'fish-model'])) if (values[flag] !== undefined) log('warn', 'args', `--${flag} is only used by --mode live`, {modes});
  }

  let keep = null;
  if (values.keep !== undefined) {
    keep = resolveArg(values.keep);
    // A check in `full` refuses export folders inside the application's own files.
    if (isInside(keep, REPO)) refuse(`--keep ${keep} is inside the repository; the sandbox must be outside it`, {keep, repo: REPO});
    const stateFile = liveStateFile(path.join(keep, 'live'));
    if (live && fs.existsSync(stateFile)) {
      // A folder that holds a live run continues it: every stage before --from must have passed there.
      let state;
      try {
        state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      } catch (e) {
        refuse(`${keep} holds a live run whose record cannot be read (${/** @type {Error} */ (e).message}); start again in a new folder`, {keep, stateFile});
      }
      const missing = LIVE_STAGES.slice(0, LIVE_STAGES.indexOf(live.from)).filter((s) => state?.stages?.[s]?.ok !== true);
      if (missing.length) refuse(`--from ${live.from} needs every earlier stage to have passed in ${keep}, and ${missing.join(', ')} ${missing.length === 1 ? 'has' : 'have'} not; continue with --from ${missing[0]}`, {keep, missing});
      live.resume = true;
    } else if (live && live.from !== LIVE_STAGES[0]) refuse(`--from ${live.from} continues a live run, and ${keep} holds none; start with --from ${LIVE_STAGES[0]}`, {keep, stateFile});
    else if (fs.existsSync(keep) && (!fs.statSync(keep).isDirectory() || fs.readdirSync(keep).length)) refuse(`--keep ${keep} must be an empty folder or not exist yet, so no earlier run leaks into this one`, {keep});
  }

  // A real install downloads several hundred megabytes and unpacks more than a gigabyte; a live
  // run waits for many agent turns and for every scene to be rendered.
  let timeoutMs = modes.includes('live') ? 28_800_000 : modes.includes('clean') ? 3_600_000 : 300_000;
  if (values.timeout !== undefined) {
    const s = Number(values.timeout);
    if (!Number.isFinite(s) || s <= 0) refuse(`--timeout must be a number of seconds above 0, not "${values.timeout}"`, {usage: true});
    timeoutMs = Math.round(s * 1000);
  }
  return {modes, style, tools, app, appArgs: values['app-arg'] ?? [], allowGpu: values['allow-gpu'] === true, update, clean, live, keep, timeoutMs};
};

// ---------------------------------------------------------------- processes

/** Every process group started here, so none outlives the runner. */
/** @type {Set<import('node:child_process').ChildProcess>} */
const groups = new Set();

/** Starts `command` as the leader of a new process group, its output appended to `logFile`. */
const startGroup = (/** @type {string} */ command, /** @type {string[]} */ args, /** @type {{env: NodeJS.ProcessEnv, logFile: string, cwd?: string}} */ o) => {
  const fd = fs.openSync(o.logFile, 'a');
  try {
    const child = spawn(command, args, {detached: true, stdio: ['ignore', fd, fd], env: o.env, cwd: o.cwd ?? REPO});
    groups.add(child);
    /** @type {Promise<{code: number | null, signal: NodeJS.Signals | null}>} */
    const exited = new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({code, signal}));
      child.once('error', (e) => {
        log('error', 'process', 'could not start a program', {command, args}, e);
        resolve({code: null, signal: null});
      });
    });
    return {child, exited};
  } finally {
    fs.closeSync(fd);
  }
};

const signalGroup = (/** @type {import('node:child_process').ChildProcess} */ child, /** @type {NodeJS.Signals} */ signal) => {
  if (!child.pid) return false;
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ESRCH') log('warn', 'process', 'could not signal a process group', {pid: child.pid, signal}, e);
    return false;
  }
};

/** Whether any process of the group is still alive. */
const groupAlive = (/** @type {import('node:child_process').ChildProcess} */ child) => {
  if (!child.pid) return false;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Ends a process group: SIGTERM, then SIGKILL after `graceMs`. Also ends what the leader left
 * behind after it exited (servers, a stand-in agent still "working").
 */
const stopGroup = async (/** @type {import('node:child_process').ChildProcess} */ child, /** @type {string} */ what, graceMs = STOP_GRACE_MS) => {
  if (!groupAlive(child)) {
    groups.delete(child);
    return;
  }
  const t0 = performance.now();
  signalGroup(child, 'SIGTERM');
  while (groupAlive(child) && performance.now() - t0 < graceMs) await new Promise((r) => setTimeout(r, 100));
  if (groupAlive(child)) {
    log('warn', 'process', 'process group did not stop on SIGTERM; killing it', {what, pid: child.pid, graceMs});
    signalGroup(child, 'SIGKILL');
  }
  groups.delete(child);
  log('debug', 'process', 'process group stopped', {what, pid: child.pid, ms: Math.round(performance.now() - t0)});
};

const killAllNow = () => {
  for (const child of groups) signalGroup(child, 'SIGKILL');
  groups.clear();
};

/**
 * Processes of the group led by `pgid` that hold a graphics device open (/dev/dri/*, /dev/nvidia*).
 * Opening the device is harmless (toolkits look at what is there, and the driver sets aside a
 * little memory for every opener); giving it work is what the run must not do. `used` is true
 * when the driver's accounting for that descriptor shows time spent on one of the card's engines.
 * `accounted` is false for a driver that keeps no such figures, where use cannot be told. A
 * process whose descriptors cannot be listed is counted in `unreadable`, not guessed at.
 */
const gpuHolders = (/** @type {number} */ pgid) => {
  /** @type {{pid: number, name: string, device: string, used: boolean, accounted: boolean, figures: string[]}[]} */
  const holders = [];
  let unreadable = 0;
  let pids;
  try {
    pids = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n));
  } catch {
    return {holders, unreadable: -1};
  }
  for (const pid of pids) {
    let stat;
    try {
      stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    } catch {
      continue; // gone meanwhile
    }
    const close = stat.lastIndexOf(')');
    if (Number(stat.slice(close + 2).split(' ')[2]) !== pgid) continue;
    const name = stat.slice(stat.indexOf('(') + 1, close);
    let fds;
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch {
      unreadable++;
      continue;
    }
    for (const fd of fds) {
      try {
        const target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
        if (!/^\/dev\/(dri\/|nvidia)/.test(target)) continue;
        const info = fs.readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8');
        const figures = info.split('\n').filter((l) => /^drm-engine-[^:]*:\s*[1-9]/.test(l)).map((l) => l.replace(/\s+/g, ' '));
        holders.push({pid: Number(pid), name, device: target, used: figures.length > 0, accounted: /^drm-driver:/m.test(info), figures});
      } catch {
        // closed meanwhile
      }
    }
  }
  return {holders, unreadable};
};

// ---------------------------------------------------------------- display servers

/**
 * @typedef {{name: string, kind: 'wayland' | 'x11', bin: string, needs: string[]}} DisplayCandidate
 * @typedef {{name: string, kind: 'wayland', socket: string, logFile: string, child: import('node:child_process').ChildProcess}
 *   | {name: string, kind: 'x11', wrapper: string, logFile: string}} Display
 */

/** The display servers this machine has, in the order they are tried. */
const findDisplays = () => {
  /** @type {DisplayCandidate[]} */
  const wanted = [
    {name: 'kwin_wayland', kind: 'wayland', bin: 'kwin_wayland', needs: []},
    {name: 'weston', kind: 'wayland', bin: 'weston', needs: []},
    // xvfb-run starts Xvfb and authorises the client with xauth.
    {name: 'xvfb-run', kind: 'x11', bin: 'xvfb-run', needs: ['Xvfb', 'xauth']},
  ];
  /** @type {(DisplayCandidate & {path: string})[]} */
  const found = [];
  for (const d of wanted) {
    const bin = onPath(d.bin);
    const missing = [d.bin, ...d.needs].filter((n) => !onPath(n));
    if (bin && d.kind === 'wayland' && !process.env.XDG_RUNTIME_DIR) {
      log('warn', 'display', 'a Wayland display server is installed but XDG_RUNTIME_DIR is not set, so its socket has no place', {display: d.name});
      continue;
    }
    if (bin && !missing.length) found.push({...d, path: bin});
    else log('debug', 'display', 'display server not available', {display: d.name, missing});
  }
  return found;
};

/** Starts a Wayland compositor on its own socket and waits until the socket accepts clients. */
const startWayland = async (/** @type {DisplayCandidate & {path: string}} */ d, /** @type {string} */ outDir, /** @type {boolean} */ allowGpu) => {
  const runtime = /** @type {string} */ (process.env.XDG_RUNTIME_DIR);
  const socket = `wl-ensemble-smoke-${process.pid}-${randomUUID().slice(0, 6)}`;
  const logFile = path.join(outDir, `${d.name}.log`);
  const args =
    d.name === 'kwin_wayland'
      ? ['--virtual', '--socket', socket, '--no-lockscreen', '--width', String(WIDTH), '--height', String(HEIGHT)]
      : // weston: no weston.ini of the user's, and no screen blanking during a long run.
        ['--backend=headless', `--socket=${socket}`, `--width=${WIDTH}`, `--height=${HEIGHT}`, '--idle-time=0', '--no-config'];
  const t0 = performance.now();
  const {child, exited} = startGroup(d.path, args, {env: allowGpu ? process.env : {...process.env, ...SOFTWARE_ENV}, logFile});
  let exit = null;
  void exited.then((e) => (exit = e));
  const socketPath = path.join(runtime, socket);
  while (performance.now() - t0 < DISPLAY_START_MS && !exit) {
    try {
      if (fs.statSync(socketPath).isSocket()) {
        log('info', 'display', 'display server started', {display: d.name, socket, logFile, ms: Math.round(performance.now() - t0)});
        return /** @type {Display} */ ({name: d.name, kind: 'wayland', socket, logFile, child});
      }
    } catch {
      // not there yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  log('error', 'display', 'display server did not open its socket', {display: d.name, socket: socketPath, exit, waitedMs: Math.round(performance.now() - t0), logFile});
  await stopGroup(child, d.name, 3000);
  return null;
};

/** The first display server that comes up. xvfb-run cannot be tried ahead: it wraps the application. */
const startDisplay = async (/** @type {(DisplayCandidate & {path: string})[]} */ candidates, /** @type {string} */ outDir, /** @type {boolean} */ allowGpu) => {
  for (const d of candidates) {
    if (d.kind === 'x11') {
      const logFile = path.join(outDir, 'xvfb.log');
      log('info', 'display', 'display server chosen; it starts with the application', {display: d.name, logFile});
      return /** @type {Display} */ ({name: d.name, kind: 'x11', wrapper: d.path, logFile});
    }
    const display = await startWayland(d, outDir, allowGpu);
    if (display) return display;
  }
  return null;
};

const stopDisplay = async (/** @type {Display | null} */ display) => {
  if (display?.kind === 'wayland') await stopGroup(display.child, display.name, 5000);
};

// ---------------------------------------------------------------- one mode

/** The environment the application starts with: the user's, minus every development override. */
const baseEnv = () => {
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  const dropped = [];
  for (const [k, v] of Object.entries(process.env)) {
    if ((OVERRIDE_RE.test(k) && !PASS_THROUGH.has(k)) || AGENT_SESSION_RE.test(k)) dropped.push(k);
    else env[k] = v;
  }
  if (dropped.length) log('info', 'sandbox', 'development variables not passed to the application', {names: dropped});
  // The stand-in is a Node script; Node is on PATH for anyone running npm, but not always first.
  const nodeDir = path.dirname(process.execPath);
  const pathList = (env.PATH ?? '').split(path.delimiter);
  if (!pathList.includes(nodeDir)) env.PATH = [...pathList.filter(Boolean), nodeDir].join(path.delimiter);
  return env;
};

/**
 * Builds the sandbox of one mode in `dir`.
 * @param {keyof typeof MODES} mode @param {string} dir @param {ReturnType<typeof readArgs>} args
 */
const buildSandbox = (mode, dir, args) => {
  const t0 = performance.now();
  const spec = MODES[mode];
  const sb = {
    dir,
    appData: path.join(dir, 'appdata'),
    workspace: path.join(dir, 'workspace'),
    out: path.join(dir, 'out'),
    tools: path.join(dir, 'tools'),
    lock: spec.unreachable ? path.join(dir, 'deps.lock.json') : null,
    stubState: path.join(dir, 'stub-claude-state'),
    stub: 'standIn' in spec && spec.standIn === false ? null : STUB,
    /** @type {string | null} */
    project: null,
  };
  fs.mkdirSync(sb.out, {recursive: true});
  if (mode === 'live' && args.live?.resume) {
    // Continuing a live run: the sandbox is used as the earlier stages left it.
    for (const dir of [sb.appData, sb.workspace, sb.tools]) if (!fs.existsSync(dir)) throw new Error(`the sandbox to continue in has no ${path.relative(sb.dir, dir)} folder`);
    log('info', 'sandbox', 'sandbox of an earlier launch reused', {mode, dir, from: args.live.from});
    return sb;
  }
  writeSettings(sb.appData, {workspace: sb.workspace, whisperModel: spec.whisperModel, styleOffer: mode === 'no-style'});
  // A live run makes its own Rekord project from the play's voices; its workspace starts empty.
  if (mode === 'live') fs.mkdirSync(sb.workspace, {recursive: true});
  else writeRekordProject(sb.workspace);
  if (spec.style === 'profile' || (spec.style === 'profile-optional' && args.style)) {
    const profile = path.join(sb.appData, 'profiles', 'default');
    fs.mkdirSync(profile, {recursive: true});
    fs.copyFileSync(/** @type {string} */ (args.style), path.join(profile, 'style.json'));
  }
  /** @type {Record<string, unknown>} */
  let tools = {kind: 'empty'};
  if (spec.tools === 'empty') fs.mkdirSync(sb.tools, {recursive: true});
  else {
    const lock = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    const withoutModel = spec.tools === 'shadow-repair' ? lock.whisperModels[/** @type {string} */ (spec.whisperModel)].file : undefined;
    const shadow = shadowTools(/** @type {string} */ (args.tools), sb.tools, {withoutModel});
    tools = {kind: 'shadow', of: args.tools, ...shadow};
  }
  if ((mode === 'clean' || mode === 'full') && !args.clean?.project && args.style) {
    // No project was given: a generated one, pinned to the profile's style.
    sb.project = writeStudioProject(path.join(sb.workspace, 'studio'), {styleFile: /** @type {string} */ (args.style)});
  }
  if (mode === 'clean' && args.clean?.project) {
    // Only what makes the project: nothing rendered, exported or recorded about it earlier, so the
    // run renders for itself and starts its own history.
    const skip = new Set(['renders', 'exports', '.studio', '.git', 'node_modules', 'CONTEXT']);
    // The folder is named by the project's id, whatever the folder it is copied from is called.
    sb.project = String(JSON.parse(fs.readFileSync(path.join(args.clean.project, 'project.json'), 'utf8')).id ?? path.basename(args.clean.project));
    const source = args.clean.project;
    fs.cpSync(source, path.join(sb.workspace, 'studio', sb.project), {recursive: true, filter: (from) => from === source || !skip.has(path.relative(source, from).split(path.sep)[0])});
  }
  if (sb.lock) fs.writeFileSync(sb.lock, JSON.stringify(unreachableLock(JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'))), null, 1));
  log('info', 'sandbox', 'sandbox built', {mode, dir, tools, unreachableLock: Boolean(sb.lock), styleInProfile: spec.style === 'profile', ms: Math.round(performance.now() - t0)});
  return sb;
};

/** The application command: a packaged build, or this clone under its own Electron. */
const appCommand = (/** @type {string | null} */ app) => {
  if (app) return {command: app, args: []};
  let electron;
  try {
    electron = /** @type {string} */ (createRequire(path.join(REPO, 'package.json'))('electron'));
  } catch (e) {
    log('error', 'app', 'Electron is not installed in this clone', {}, e);
    return null;
  }
  return {command: electron, args: [path.join(REPO, 'packages', 'shell')]};
};

/**
 * @typedef {{mode: string, ok: boolean, reason: string | null, reportFile: string, report: {ok: boolean, checks: {name: string, ok: boolean, detail?: unknown}[]} | null, ms: number}} ModeResult
 */

/**
 * One run of the application on `display`, from start to its report. `smokeMode` is what the
 * checks inside the application are told to do; `outDir` receives the report, screenshots and log.
 * @param {{
 *   smokeMode: string, spec: {whisperStub: boolean, style: string | null}, sb: ReturnType<typeof buildSandbox>, outDir: string,
 *   args: ReturnType<typeof readArgs>, display: Display, abort: AbortSignal,
 *   command?: {command: string, args: string[]}, extraEnv?: NodeJS.ProcessEnv,
 * }} o
 * @returns {Promise<{reason: string | null, report: ModeResult['report'], reportFile: string}>}
 */
const launch = async ({smokeMode, spec, sb, outDir, args, display, abort, command: given, extraEnv}) => {
  fs.mkdirSync(outDir, {recursive: true});
  const reportFile = path.join(outDir, 'report.json');
  const done = (/** @type {string | null} */ reason, /** @type {ModeResult['report']} */ report = null) => ({reason, report, reportFile});
  const cmd = given ?? appCommand(args.app);
  if (!cmd) return done('Electron is not installed in this clone; run npm install');

  const env = baseEnv();
  Object.assign(env, {
    ENSEMBLE_SMOKE: outDir,
    ENSEMBLE_SMOKE_MODE: smokeMode,
    ENSEMBLE_APP_DATA: sb.appData,
    ENSEMBLE_TOOLS_DIR: sb.tools,
    ENSEMBLE_LOG_LEVEL: 'debug',
  });
  if (sb.stub) Object.assign(env, {STUDIO_CLAUDE_BIN: sb.stub, SCRIBE_CLAUDE_BIN: sb.stub, STUB_CLAUDE_STATE: sb.stubState});
  if (spec.whisperStub && sb.stub) env.STUDIO_WHISPER_BIN = sb.stub;
  if (smokeMode === 'clean' && args.clean?.speech) Object.assign(env, {ENSEMBLE_SMOKE_SPEECH: args.clean.speech, ENSEMBLE_SMOKE_SPEECH_WORDS: args.clean.words});
  if (sb.project) env.ENSEMBLE_SMOKE_PROJECT = sb.project;
  if (sb.lock) env.ENSEMBLE_DEPS_LOCK = sb.lock;
  if (spec.style === 'env' && args.style) env.ENSEMBLE_SMOKE_STYLE = args.style;
  if (smokeMode === 'live' && args.live) {
    // The one mode that reaches Fish Audio. The key goes to the application's environment only:
    // it is in no argument, no log line and no file of the sandbox.
    Object.assign(env, {ENSEMBLE_SMOKE_FROM: args.live.from, ENSEMBLE_SMOKE_UNTIL: args.live.until, ENSEMBLE_SMOKE_SKILL: args.live.skill, ENSEMBLE_SMOKE_FISH_MODEL: args.live.fishModel, ENSEMBLE_SMOKE_STATE: liveStateFile(sb.dir), FISH_AUDIO_API_KEY: process.env.FISH_AUDIO_API_KEY});
    // The servers' logs are the evidence of what each agent was given.
    Object.assign(env, {SCRIBE_LOG_LEVEL: 'debug', STUDIO_LOG_LEVEL: 'debug'});
  }
  if (!args.allowGpu) Object.assign(env, SOFTWARE_ENV, {STUDIO_GL: 'swangle'});
  Object.assign(env, extraEnv ?? {});
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  let {command} = cmd;
  let appArgs = [...cmd.args, ...(args.allowGpu ? [] : SOFTWARE_APP_ARGS), ...args.appArgs];
  if (display.kind === 'wayland') {
    env.WAYLAND_DISPLAY = display.socket;
    appArgs.push('--ozone-platform=wayland');
  } else {
    appArgs = ['-a', '-e', display.logFile, '-s', `-screen 0 ${WIDTH}x${HEIGHT}x24 -nolisten tcp`, command, ...appArgs, '--ozone-platform=x11'];
    command = display.wrapper;
  }

  // A report left by an earlier launch into the same folder must not be read as this one's.
  fs.rmSync(reportFile, {force: true});
  // smoke.js reads electron.log back (the typed sign-in code must not be in it).
  const appLog = path.join(outDir, 'electron.log');
  const started = performance.now();
  const {child, exited} = startGroup(command, appArgs, {env, logFile: appLog});
  log('info', 'app', 'application started', {mode: smokeMode, command, args: appArgs, pid: child.pid, display: display.name, log: appLog, timeoutMs: args.timeoutMs});

  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), args.timeoutMs);
  });
  const aborted = new Promise((resolve) => abort.addEventListener('abort', () => resolve('interrupted'), {once: true}));
  // The settings above keep the application off the graphics card; this stops the run if they did not.
  /** @type {NodeJS.Timeout | undefined} */
  let watch;
  let unreadable = 0;
  /** @type {Set<string>} */
  const opened = new Set();
  const onGpu = new Promise((resolve) => {
    if (args.allowGpu || !child.pid) return;
    watch = setInterval(() => {
      const seen = gpuHolders(/** @type {number} */ (child.pid));
      unreadable = Math.max(unreadable, seen.unreadable);
      for (const h of seen.holders) {
        if (opened.has(`${h.pid}:${h.device}`)) continue;
        opened.add(`${h.pid}:${h.device}`);
        if (h.accounted) log('debug', 'app', 'a process of the application holds a graphics device open', {mode: smokeMode, pid: h.pid, name: h.name, device: h.device});
        else log('warn', 'app', 'a process of the application holds a graphics device whose driver keeps no usage figures; whether the card is used cannot be watched', {mode: smokeMode, pid: h.pid, name: h.name, device: h.device});
      }
      const using = seen.holders.filter((h) => h.used);
      if (!using.length) return;
      log('error', 'app', 'a process of the application is using the graphics card; stopping the run', {mode: smokeMode, holders: using});
      signalGroup(child, 'SIGKILL');
      resolve({gpu: using});
    }, GPU_WATCH_MS);
  });
  const outcome = await Promise.race([exited, timedOut, aborted, onGpu]);
  clearTimeout(timer);
  clearInterval(watch);
  if (unreadable) log('debug', 'app', 'some processes of the application could not be looked over for a graphics device', {mode: smokeMode, most: unreadable});
  if (outcome && typeof outcome === 'object' && 'gpu' in outcome) {
    await stopGroup(child, 'application');
    return done(`the application used the graphics card (${/** @type {{gpu: {name: string, device: string, figures: string[]}[]}} */ (outcome).gpu.map((h) => `${h.name}: ${h.device} ${h.figures.join('; ')}`).join(', ')}) although the run is set up to draw in software; it was stopped at once`);
  }
  const ranMs = Math.round(performance.now() - started);

  if (outcome === 'timeout' || outcome === 'interrupted') {
    if (outcome === 'timeout') log('error', 'app', 'application did not finish in time; stopping it', {mode: smokeMode, timeoutMs: args.timeoutMs, log: appLog});
    else log('warn', 'app', 'run interrupted; stopping the application', {mode: smokeMode, ms: ranMs});
    await stopGroup(child, 'application');
    return done(outcome === 'timeout' ? `the application did not finish within ${seconds(args.timeoutMs)}; see ${appLog}` : 'interrupted');
  }
  const {code, signal} = /** @type {{code: number | null, signal: NodeJS.Signals | null}} */ (outcome);
  log(code === 0 ? 'info' : 'error', 'app', 'application exited', {mode: smokeMode, code, signal, ms: ranMs});
  await stopGroup(child, 'application leftovers', 5000);

  let report = null;
  try {
    report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  } catch (e) {
    log('error', 'report', 'no readable report', {mode: smokeMode, reportFile, log: appLog}, e);
    return done(`the application wrote no readable report (exit ${code ?? signal}); see ${appLog}`);
  }
  const failed = report.checks.filter((/** @type {{ok: boolean}} */ c) => !c.ok);
  log(report.ok ? 'info' : 'error', 'report', 'report read', {mode: smokeMode, ok: report.ok, passed: report.checks.length - failed.length, failed: failed.length, reportFile});
  if (!report.ok || failed.length) return done(`${failed.length} of ${report.checks.length} checks failed`, report);
  if (code !== 0) return done(`every check passed but the application exited with ${code ?? signal}; see ${appLog}`, report);
  return done(null, report);
};

/**
 * @param {keyof typeof MODES} mode @param {string} dir @param {ReturnType<typeof readArgs>} args
 * @param {(DisplayCandidate & {path: string})[]} displays @param {AbortSignal} abort
 * @returns {Promise<ModeResult>}
 */
const runMode = async (mode, dir, args, displays, abort) => {
  const t0 = performance.now();
  const spec = MODES[mode];
  const sb = buildSandbox(mode, dir, args);
  const result = (/** @type {{reason: string | null, report: ModeResult['report'], reportFile: string}} */ r) => ({mode, ok: !r.reason, reason: r.reason, reportFile: r.reportFile, report: r.report, ms: performance.now() - t0});
  const display = await startDisplay(displays, sb.out, args.allowGpu);
  if (!display) return result({reason: `no display server could be started (tried ${displays.map((d) => d.name).join(', ')}; their logs are in ${sb.out})`, report: null, reportFile: path.join(sb.out, 'report.json')});
  try {
    if (mode === 'update') return result(await updateScenario({spec, sb, args, display, abort, launch, log}));
    return result(await launch({smokeMode: mode, spec, sb, outDir: sb.out, args, display, abort}));
  } finally {
    await stopDisplay(display);
  }
};

// ---------------------------------------------------------------- the run

/** Removes the sandbox, also where the checks left a folder read-only. */
const removeTree = (/** @type {string} */ dir) => {
  try {
    fs.rmSync(dir, {recursive: true, force: true});
    return true;
  } catch (e) {
    log('warn', 'sandbox', 'sandbox could not be removed at once; making it writable and trying again', {dir}, e);
  }
  const open = (/** @type {string} */ d) => {
    fs.chmodSync(d, 0o755);
    for (const entry of fs.readdirSync(d, {withFileTypes: true})) if (entry.isDirectory()) open(path.join(d, entry.name));
  };
  try {
    open(dir);
    fs.rmSync(dir, {recursive: true, force: true});
    return true;
  } catch (e) {
    log('error', 'sandbox', 'sandbox could not be removed', {dir}, e);
    return false;
  }
};

/**
 * The render browser is part of a clone's node_modules but is not fetched by `npm install`, and
 * the application will not start its servers without it. A fresh clone therefore gets it here,
 * once, by the same step as the application's Install button; nothing else is installed.
 * Returns why the run cannot go on, or null.
 */
const ensureRenderBrowser = async () => {
  const t0 = performance.now();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-smoke-deps-'));
  try {
    const {createDeps} = await import('@ensemble/deps');
    const quiet = (/** @type {string} */ level, /** @type {string} */ context, /** @type {string} */ message, /** @type {Record<string, unknown>} */ data = {}, /** @type {unknown} */ error = undefined) => {
      if (level === 'error' || (level === 'warn' && context !== 'deps')) log(/** @type {'warn' | 'error'} */ (level), context, message, data, error);
    };
    const deps = createDeps({toolsDir: scratch, appFiles: REPO, log: quiet});
    const state = async () => (await deps.checkAll({quick: true})).find((/** @type {{id: string}} */ r) => r.id === 'chrome');
    const before = await state();
    if (before?.state === 'ok') return null;
    log('warn', 'setup', 'this clone has no usable render browser; downloading it into node_modules (about 110 MB, once)', {state: before?.state, detail: before?.detail});
    const results = await deps.install(['chrome'], (/** @type {{phase: string, text?: string}} */ e) => {
      if (e.phase === 'line' && e.text) log('debug', 'setup', e.text);
    });
    const after = await state();
    if (after?.state !== 'ok') {
      const why = results.find((/** @type {{ok: boolean}} */ r) => !r.ok)?.error ?? after?.detail ?? 'unknown reason';
      log('error', 'setup', 'the render browser could not be installed', {state: after?.state, why});
      return `the render browser is missing from this clone and could not be downloaded (${why}); run \`npm run setup\` with network access`;
    }
    log('info', 'setup', 'render browser installed', {version: after.version, ms: Math.round(performance.now() - t0)});
    return null;
  } catch (e) {
    log('error', 'setup', 'the render browser could not be checked', {}, e);
    return `the render browser of this clone could not be checked: ${/** @type {Error} */ (e).message}`;
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
};

const main = async () => {
  const t0 = performance.now();
  const args = readArgs();
  const displays = findDisplays();
  if (!displays.length) refuse('no headless display server was found. Looked for, in order: kwin_wayland (--virtual), weston (--backend=headless), xvfb-run (with Xvfb and xauth); Wayland servers also need XDG_RUNTIME_DIR. Install one of them.', {path: process.env.PATH});
  log('info', 'display', 'display servers found', {displays: displays.map((d) => ({name: d.name, path: d.path}))});
  // A package brings its own render browser; setup-fail is about an install that cannot happen.
  if (!args.app && args.modes.some((m) => !['setup-fail', 'update', 'clean'].includes(m))) {
    const problem = await ensureRenderBrowser();
    if (problem) refuse(problem);
  }

  let root;
  if (args.keep) {
    root = args.keep;
    fs.mkdirSync(root, {recursive: true});
  } else {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-smoke-'));
    if (isInside(root, REPO)) {
      removeTree(root);
      refuse(`the temporary folder ${os.tmpdir()} is inside the repository; set TMPDIR to a folder outside it, or use --keep <dir>`);
    }
  }
  log('info', 'run', 'smoke run started', {modes: args.modes, root, keep: Boolean(args.keep), app: args.app ?? 'this clone', repo: REPO});

  const controller = new AbortController();
  const onSignal = (/** @type {NodeJS.Signals} */ signal) => {
    if (controller.signal.aborted) {
      log('error', 'run', 'second signal: killing everything now', {signal});
      killAllNow();
      process.exit(130);
    }
    log('warn', 'run', 'signal received; stopping the application and the display server', {signal});
    controller.abort();
  };
  for (const s of /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) process.on(s, onSignal);

  /** @type {ModeResult[]} */
  const results = [];
  try {
    for (const mode of args.modes) {
      if (controller.signal.aborted) break;
      const dir = path.join(root, mode);
      log('info', 'run', 'mode started', {mode, dir});
      let r;
      try {
        r = await runMode(mode, dir, args, displays, controller.signal);
      } catch (e) {
        log('error', 'run', 'mode could not be run', {mode, dir}, e);
        r = {mode, ok: false, reason: `the runner failed: ${/** @type {Error} */ (e).message}`, reportFile: path.join(dir, 'out', 'report.json'), report: null, ms: 0};
      }
      results.push(r);
      log(r.ok ? 'info' : 'error', 'run', 'mode finished', {mode, ok: r.ok, reason: r.reason, ms: Math.round(r.ms)});
    }
  } finally {
    killAllNow();
  }

  const interrupted = controller.signal.aborted;
  const allOk = !interrupted && results.length === args.modes.length && results.every((r) => r.ok);
  // A failed run keeps its sandbox: the report, screenshots and logs are the evidence.
  const keepSandbox = Boolean(args.keep) || (!allOk && !interrupted);
  const removed = keepSandbox ? false : removeTree(root);

  process.stdout.write('\n');
  for (const r of results) {
    const counts = r.report ? `${r.report.checks.filter((c) => c.ok).length} of ${r.report.checks.length} checks passed` : 'no report';
    process.stdout.write(`smoke ${r.mode}: ${r.ok ? 'passed' : 'FAILED'}, ${counts} (${seconds(r.ms)})${r.ok ? '' : ` - ${r.reason}`}\n`);
    for (const c of r.report?.checks ?? []) {
      if (!c.ok) process.stdout.write(`  failed: ${c.name}${c.detail === undefined ? '' : ` - ${JSON.stringify(c.detail).slice(0, 200)}`}\n`);
    }
    // A live run: how each stage went and how long it took, also those passed in an earlier launch.
    for (const s of /** @type {{stages?: {name: string, state: string, ms?: number, checks?: number, failed?: number}[]}} */ (r.report ?? {}).stages ?? []) {
      process.stdout.write(`  stage ${s.name}: ${s.state}${typeof s.ms === 'number' ? ` (${seconds(s.ms)})` : ''}${s.checks ? `, ${s.checks - (s.failed ?? 0)} of ${s.checks} checks passed` : ''}\n`);
    }
    for (const f of /** @type {{findings?: {stage: string, text: string}[]}} */ (r.report ?? {}).findings ?? []) process.stdout.write(`  finding (${f.stage}): ${f.text}\n`);
    if (!removed) process.stdout.write(r.report ? `  report: ${r.reportFile}\n` : `  output: ${path.dirname(r.reportFile)}\n`);
  }
  if (removed) process.stdout.write(`sandbox removed; pass --keep <dir> to keep the reports, screenshots and logs\n`);
  else process.stdout.write(`sandbox kept: ${root}${args.keep ? '' : ' (remove it when done)'}\n`);
  log(allOk ? 'info' : 'error', 'run', 'smoke run finished', {ok: allOk, interrupted, modes: results.map((r) => ({mode: r.mode, ok: r.ok})), sandbox: removed ? 'removed' : root, ms: Math.round(performance.now() - t0)});
  process.exitCode = interrupted ? 130 : allOk ? 0 : 1;
};

// No process group outlives the runner, however it ends.
process.on('exit', killAllNow);
process.on('uncaughtException', (e) => {
  log('error', 'run', 'runner crashed', {}, e);
  killAllNow();
  process.exit(1);
});

await main();
