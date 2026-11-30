// The launch check: are the libraries there, is Claude Code installed, is it signed in. It decides
// when the servers may start (the libraries pass), runs the one-press install, and runs Claude
// Code's own sign-in command. Ensemble never reads, stores or logs Claude credentials: it asks the
// command "signed in or not" and shows the user what the sign-in command prints.
import path from 'node:path';
import {blocksLaunch, createDeps, installableNow, soundTools} from '@ensemble/deps';
import {appDataDir} from '@ensemble/settings';

/** @typedef {import('@ensemble/deps').DepReport & {progress?: string, fraction?: number, error?: string, busy?: boolean, lines?: string[]}} Item */
/** @typedef {Awaited<ReturnType<ReturnType<typeof createDeps>['claudeStatus']>>} ClaudeStatus */

/** How much of the sign-in command's output is kept for display. */
const LOGIN_OUTPUT_MAX = 6000;
const LOGIN_POLL_MS = 2000;
/** A sign-in status older than this is asked again before it is relied on. */
const CLAUDE_FRESH_MS = 20_000;

/**
 * @param {{
 *   log: import('./log.js').Log,
 *   appFiles: string,
 *   whisperModel: () => string,
 *   changed: () => void,
 *   librariesReady: () => void,
 * }} o `changed`: something the window shows has changed. `librariesReady`: called once, when the servers may start.
 */
export const createPreflight = (o) => {
  const {log} = o;
  const toolsDir = process.env.ENSEMBLE_TOOLS_DIR ?? path.join(appDataDir(), 'tools');
  const deps = createDeps({toolsDir, appFiles: o.appFiles, log, whisperModel: o.whisperModel});

  /** @type {'checking' | 'blocked' | 'installing' | 'ready'} */
  let phase = 'checking';
  /** @type {Item[]} */
  let items = [];
  /** @type {ClaudeStatus | null} */
  let claude = null;
  let claudeAt = 0;
  let claudeSkipped = false;
  let claudeInstall = /** @type {{busy: boolean, lines: string[], error: string | null}} */ ({busy: false, lines: [], error: null});
  /** @type {null | {method: string, output: string, links: string[], running: boolean, proc: ReturnType<typeof deps.startClaudeLogin>, timer: NodeJS.Timeout | null}} */
  let login = null;
  let claudeUpdate = /** @type {{busy: boolean, lines: string[], error: string | null, result: string | null}} */ ({busy: false, lines: [], error: null, result: null});
  let started = false;
  /** @type {NodeJS.Timeout | null} */
  let pushTimer = null;
  /** The on-demand item being installed at the user's request (Settings, or Studio asking). */
  /** @type {string | null} */
  let optionalBusy = null;

  /** Progress arrives many times a second; the window hears about it a few times a second. */
  const changedSoon = () => {
    pushTimer ??= setTimeout(() => {
      pushTimer = null;
      o.changed();
    }, 150);
  };

  const blocking = () => items.filter(blocksLaunch);
  const claudeOk = () => Boolean(claude?.installed && claude.signedIn);

  const settle = () => {
    if (phase === 'installing') return;
    phase = blocking().length ? 'blocked' : 'ready';
    if (phase === 'ready' && !started) {
      started = true;
      try {
        deps.writeShims();
      } catch (e) {
        log('error', 'preflight', 'could not write the program launchers; the servers fall back to programs on PATH', {dir: deps.binDir}, e);
      }
      o.librariesReady();
    }
  };

  const checkClaude = async () => {
    try {
      claude = await deps.claudeStatus();
    } catch (e) {
      log('error', 'preflight', 'claude check failed', {}, e);
      claude = {installed: false, bin: null, version: null, note: null, signedIn: false, method: null, problem: /** @type {Error} */ (e).message};
    }
    claudeAt = Date.now();
    return claude;
  };

  /** @param {{quick?: boolean}} [opts] */
  const check = async ({quick = true} = {}) => {
    const t0 = performance.now();
    if (phase !== 'installing') phase = started ? phase : 'checking';
    const [reports] = await Promise.all([deps.checkAll({quick}), checkClaude()]);
    // Keep what the last install said about an item until it is fine again.
    items = reports.map((r) => {
      const before = items.find((i) => i.id === r.id);
      return r.state === 'ok' || r.state === 'external' ? r : {...r, error: before?.error, lines: before?.lines};
    });
    settle();
    log('info', 'preflight', 'launch check finished', {quick, phase, ms: Math.round(performance.now() - t0), blocking: blocking().map((i) => i.id), claudeInstalled: claude?.installed, claudeSignedIn: claude?.signedIn});
    o.changed();
  };

  /** Applies one install event to the item it is about. */
  const onInstallEvent = (/** @type {import('@ensemble/deps').DepEvent} */ e) => {
    const item = items.find((i) => i.id === e.id);
    if (!item) return;
    if (e.phase === 'start') Object.assign(item, {busy: true, progress: 'starting', error: undefined});
    else if (e.phase === 'progress') Object.assign(item, {progress: e.text, fraction: e.fraction});
    else if (e.phase === 'line') {
      item.lines = [...(item.lines ?? []), e.text ?? ''].slice(-4);
      item.progress = e.text;
      item.fraction = undefined;
    } else if (e.phase === 'done') Object.assign(item, {busy: false, progress: 'installed', fraction: 1});
    else if (e.phase === 'failed') Object.assign(item, {busy: false, progress: undefined, fraction: undefined, error: e.error});
    changedSoon();
  };

  /** The one press: everything missing or damaged that can be installed (on-demand items only
   * when asked for by name, see installOptional), and Claude Code when absent. */
  const install = async () => {
    if (phase === 'installing' || claudeInstall.busy || optionalBusy) return {ok: false, reason: 'an install is already running'};
    const wanted = installableNow(items).map((i) => i.id);
    const wantClaude = claude !== null && !claude.installed;
    if (!wanted.length && !wantClaude) return {ok: true};
    const was = phase;
    if (wanted.length) phase = 'installing';
    for (const item of items) if (wanted.includes(item.id)) Object.assign(item, {error: undefined, progress: 'waiting', fraction: undefined, lines: []});
    o.changed();

    const libraries = wanted.length ? deps.install(wanted, onInstallEvent) : Promise.resolve([]);

    const claudeRun = wantClaude
      ? (async () => {
          claudeInstall = {busy: true, lines: [], error: null};
          o.changed();
          try {
            await deps.installClaude((e) => {
              if (e.phase === 'line') claudeInstall.lines = [...claudeInstall.lines, e.text ?? ''].slice(-4);
              changedSoon();
            });
          } catch (e) {
            claudeInstall.error = /** @type {Error} */ (e).message;
            log('warn', 'preflight', 'claude install failed', {}, e);
          }
          claudeInstall.busy = false;
        })()
      : Promise.resolve();

    const [results] = await Promise.all([libraries, claudeRun]);
    phase = was === 'ready' ? 'ready' : 'checking';
    await check({quick: true});
    const failed = results.filter((r) => !r.ok);
    return failed.length || claudeInstall.error ? {ok: false, reason: 'some items could not be installed'} : {ok: true};
  };

  /**
   * Installs one on-demand item (a sound engine) at the user's request. One install runs at a
   * time, this one or the one press; the launch check and the overlay are not involved.
   * @param {string} id
   * @returns {Promise<{ok: true} | {ok: false, reason: string}>}
   */
  const installOptional = async (id) => {
    if (phase === 'installing' || claudeInstall.busy || optionalBusy) {
      log('warn', 'preflight', 'a second install was refused while one runs', {id, running: optionalBusy ?? phase});
      return {ok: false, reason: 'another install is running; try again when it has finished'};
    }
    if (!items.length) await check({quick: true});
    const item = items.find((i) => i.id === id);
    if (!item || !item.onDemand) return {ok: false, reason: `"${String(id).slice(0, 40)}" is not an optional item`};
    if (item.state === 'ok' || item.state === 'external') return {ok: true};
    if (!item.canInstall) return {ok: false, reason: item.detail ?? `${item.label} cannot be installed here`};
    const t0 = performance.now();
    optionalBusy = id;
    Object.assign(item, {error: undefined, progress: 'waiting', fraction: undefined, lines: []});
    log('info', 'preflight', 'optional install started', {id});
    o.changed();
    let results;
    try {
      results = await deps.install([id], onInstallEvent);
    } catch (e) {
      log('error', 'preflight', 'optional install threw', {id}, e);
      results = [{id, ok: false, error: /** @type {Error} */ (e).message}];
    } finally {
      optionalBusy = null;
    }
    await check({quick: true});
    const failed = results.find((r) => !r.ok);
    log(failed ? 'warn' : 'info', 'preflight', failed ? 'optional install failed' : 'optional install finished', {id, ms: Math.round(performance.now() - t0), error: failed?.error});
    return failed ? {ok: false, reason: failed.error ?? `${item.label} could not be installed`} : {ok: true};
  };

  /**
   * The sound engines for the settings page: the two optional downloads as the check last saw
   * them, the system's Pure Data, and whether jobs can be isolated.
   */
  const soundEngines = async () => {
    if (!items.length) await check({quick: true});
    const tools = await soundTools(process.env, log).catch((e) => {
      log('error', 'preflight', 'the sound tools could not be probed', {}, e);
      return {pd: null, isolation: /** @type {const} */ ('limits-only')};
    });
    return {
      items: items
        .filter((i) => i.id === 'sfx' || i.id === 'csound')
        .map((i) => ({id: i.id, label: i.label, state: i.state, detail: i.detail, version: i.version, size: i.size, canInstall: i.canInstall, busy: i.busy ? (i.progress ?? 'working…') : undefined, error: i.error})),
      pd: tools.pd,
      isolation: tools.isolation,
    };
  };

  // ------------------------------------------------------------ sign-in

  const stopLogin = () => {
    if (!login) return;
    if (login.timer) clearInterval(login.timer);
    login.proc.stop();
    login = null;
  };

  /** @param {'claudeai' | 'console' | 'sso'} method */
  const startLogin = (method) => {
    stopLogin();
    let proc;
    try {
      proc = deps.startClaudeLogin(method, {
        onOutput: (text, links) => {
          if (!login) return;
          login.output = (login.output + text).slice(-LOGIN_OUTPUT_MAX);
          for (const link of links) if (!login.links.includes(link)) login.links.push(link);
          changedSoon();
        },
      });
    } catch (e) {
      log('error', 'preflight', 'sign-in could not be started', {method}, e);
      return {ok: false, reason: /** @type {Error} */ (e).message};
    }
    const mine = (login = {method, output: '', links: [], running: true, proc, timer: null});
    // The command reports success by exiting, but the status is the truth: poll it either way.
    mine.timer = setInterval(async () => {
      const status = await checkClaude();
      if (login !== mine) return;
      if (status.signedIn) {
        log('info', 'preflight', 'claude reports signed in', {method: status.method});
        stopLogin();
        o.changed();
      }
    }, LOGIN_POLL_MS);
    void proc.exited.then(async (code) => {
      if (login !== mine) return;
      mine.running = false;
      await checkClaude();
      if (login !== mine) return;
      if (claudeOk()) stopLogin();
      else {
        if (mine.timer) clearInterval(mine.timer);
        mine.output = `${mine.output}\n${code === 0 ? 'The sign-in command finished, but Claude Code still reports signed out.' : `The sign-in command ended (exit ${code}) without signing in.`}`.slice(-LOGIN_OUTPUT_MAX);
      }
      o.changed();
    });
    o.changed();
    return {ok: true};
  };

  return {
    deps,
    toolsDir,
    check,
    install,
    installOptional,
    soundEngines,
    startLogin,
    /** Settings → Update Claude Code: runs its own updater and says what it said. */
    updateClaude: async () => {
      if (claudeUpdate.busy) return {ok: false, reason: 'an update is already running'};
      const before = claude?.version ?? null;
      claudeUpdate = {busy: true, lines: [], error: null, result: null};
      o.changed();
      try {
        const version = await deps.updateClaude((line) => {
          claudeUpdate.lines = [...claudeUpdate.lines, line].slice(-4);
          changedSoon();
        });
        claudeUpdate.result = version && version !== before ? `Updated from ${before} to ${version}.` : `Already up to date (${version}).`;
        log('info', 'preflight', 'claude update finished', {before, version});
      } catch (e) {
        claudeUpdate.error = /** @type {Error} */ (e).message;
        log('warn', 'preflight', 'claude update failed', {before}, e);
      }
      claudeUpdate.busy = false;
      await checkClaude();
      o.changed();
      return {ok: !claudeUpdate.error};
    },
    /** Sends a line to the sign-in command (a pasted code). It is not logged or kept. */
    loginInput: (/** @type {string} */ text) => {
      if (!login?.running || typeof text !== 'string') return {ok: false};
      login.proc.write(text.trim());
      return {ok: true};
    },
    cancelLogin: () => {
      stopLogin();
      o.changed();
    },
    /** A link may be opened only if the sign-in command itself printed it. */
    isLoginLink: (/** @type {string} */ url) => Boolean(login?.links.includes(url)) && url.startsWith('https://'),
    skipClaude: (/** @type {boolean} */ skip) => {
      claudeSkipped = skip;
      o.changed();
    },
    /** For decisions that depend on the sign-in: asks again when the last answer is old. */
    claudeNow: async () => (claude && Date.now() - claudeAt < CLAUDE_FRESH_MS ? claude : checkClaude()),
    claudeOk,
    librariesOk: () => started,
    stop: stopLogin,
    /** What the window shows. No path to a credential and nothing Claude Code printed about the account. */
    view: () => ({
      phase,
      items,
      blocked: blocking().map((i) => i.id),
      installable: installableNow(items).map((i) => i.id),
      optionalBusy,
      claude: claude ? {installed: claude.installed, version: claude.version, note: claude.note, signedIn: claude.signedIn, method: claude.method, problem: claude.problem} : null,
      claudeInstall,
      claudeUpdate,
      claudeSkipped,
      login: login ? {method: login.method, output: login.output, links: login.links, running: login.running} : null,
      // The overlay is up until the libraries pass and Claude is ready, or the user sets Claude aside.
      open: phase !== 'ready' || !(claudeOk() || claudeSkipped),
    }),
  };
};
