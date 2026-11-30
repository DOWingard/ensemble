// Ensemble's main process: one window with four tabs. Home is the window's own page; Scribe,
// Rekord and Studio are views onto their servers, which this process starts, locks to itself and
// stops. Scribe can also show its page in a second window, the pop-out.
import {app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, session, shell, WebContentsView} from 'electron';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {TOKEN_HEADER, newToken} from '@ensemble/lock';
import {appDataDir, isInside, logsDir} from '@ensemble/settings';
import {createLogger} from './log.js';
import {freePort} from './ports.js';
import {carriedFonts} from 'channel-stack/style/index.mjs';
import {ensureProfile, profilePaths} from './profiles.js';
import {createUpdater} from './updater.js';
import {createPreflight} from './preflight.js';
import {HOSTS, NEUTRAL_STYLE, PACKAGES_DIR, serverSpecs} from './servers.js';
import {createSettingsStore} from './settingsStore.js';
import {makeFishKey} from './fishKey.js';
import {createStyleFlow} from './styleFlow.js';
import {createKernelFlow} from './kernelFlow.js';
import {REKORD_ID_RE, makeCrossApp, readStageplay, readStageplayText} from './crossApp.js';
import {sheetOf} from '../ui/sheet/spec.js';
import {ServerProcess} from './supervisor.js';

const SHELL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** Height of the tab bar; the views start below it. */
const TAB_BAR_PX = 44;
const TABS = /** @type {const} */ (['home', 'scribe', 'rekord', 'studio']);
/** The programs that run as servers, each shown in a view, in tab order. */
const APPS = /** @type {const} */ (['scribe', 'rekord', 'studio']);
/** @typedef {(typeof APPS)[number]} App */
const NAMES = {scribe: 'Scribe', rekord: 'Rekord', studio: 'Studio'};
const PARTITION = 'persist:ensemble';
/** The window's own pages are served under this scheme, so they have a real origin and a strict
 * content policy instead of file://. */
const SCHEME = 'ensemble';
const UI_ROOTS = {shell: path.join(SHELL_DIR, 'ui'), theme: path.join(PACKAGES_DIR, 'theme')};
/** The application's own files; export and workspace folders may not be inside them. */
const APP_FILES = path.resolve(PACKAGES_DIR, '..');

app.setName('Ensemble');
// Chromium's own profile data goes in a subfolder; the data folder itself holds settings.json,
// profiles/ and logs/.
app.setPath('userData', path.join(appDataDir(), 'electron'));
const {log, file: logFile, close: closeLog} = createLogger({dir: logsDir(), level: process.env.ENSEMBLE_LOG_LEVEL});

process.on('uncaughtException', (e) => log('error', 'main', 'uncaught exception', {}, e));
process.on('unhandledRejection', (e) => log('error', 'main', 'unhandled promise rejection', {}, e));

if (!app.requestSingleInstanceLock()) {
  log('info', 'main', 'another instance is running; handing over to it');
  app.quit();
  process.exit(0);
}

protocol.registerSchemesAsPrivileged([{scheme: SCHEME, privileges: {standard: true, secure: true, supportFetchAPI: true}}]);

// Everything Chromium needs on its command line has to be decided before the app is ready, so
// the ports are picked here (top-level await holds the ready event back).
const ports = {scribe: /** @type {number} */ (await freePort()), studio: /** @type {number} */ (await freePort()), rekord: /** @type {number} */ (await freePort())};
const tokens = {scribe: newToken(), studio: newToken(), rekord: newToken()};
app.commandLine.appendSwitch('host-resolver-rules', APPS.map((n) => `MAP ${HOSTS[n]} 127.0.0.1:${ports[n]}`).join(', '));
log('info', 'main', 'starting', {version: app.getVersion(), electron: process.versions.electron, ports, appData: appDataDir(), logFile});

/** @type {BrowserWindow | null} */
let win = null;
/** @type {Record<App, WebContentsView | null>} */
const views = {scribe: null, rekord: null, studio: null};
/** @type {Record<App, ServerProcess | null>} */
const servers = {scribe: null, rekord: null, studio: null};
/** @type {Record<App, boolean>} */
const loaded = {scribe: false, rekord: false, studio: false};
/** Scribe's second window, showing the script beside the other tabs. */
/** @type {BrowserWindow | null} */
let popout = null;
/** @type {(typeof TABS)[number]} */
let activeTab = 'home';
/** True while the window's own page shows something that must sit above the views. */
let overlay = false;
/** Things Home should tell the user (a problem with settings, a missing folder). */
/** @type {{id: string, level: 'info' | 'warn' | 'error', text: string, action?: {id: string, label: string}}[]} */
let notices = [];
/** Replaces the notices of one kind (ids starting with `prefix`). */
const setNotices = (/** @type {string} */ prefix, /** @type {typeof notices} */ next) => {
  notices = [...notices.filter((n) => !n.id.startsWith(prefix)), ...next];
};
/** Folders "show in folder" may open. */
/** @type {string[]} */
let revealRoots = [];
let quitting = false;

let knownWhisperModel = '';
const store = createSettingsStore({
  log,
  appFiles: APP_FILES,
  onChange: (settings) => {
    void refreshFolderState();
    if (knownWhisperModel && settings.whisperModel !== knownWhisperModel) void fetchWhisperModel(settings.whisperModel);
    knownWhisperModel = settings.whisperModel;
  },
});

/** The Fish Audio key Scribe voices stage plays with; the window's page sees only its status. */
const fishKey = makeFishKey({log});

/** A Whisper model chosen in Settings is downloaded then, not in the middle of the next build. */
const fetchWhisperModel = async (/** @type {string} */ model) => {
  await preflight.check({quick: true});
  const item = preflight.view().items.find((i) => i.id === 'whisper-model');
  if (!item || !item.canInstall) return;
  const id = 'whisper-model';
  log('info', 'main', 'downloading the Whisper model chosen in Settings', {model, size: item.size});
  setNotices(id, [{id, level: 'info', text: `Downloading the “${model}” Whisper model (${item.size}). Builds can start when it is done.`}]);
  pushState();
  const results = await preflight.deps.install([id], () => {});
  await preflight.check({quick: true});
  const failed = results.find((r) => !r.ok);
  if (failed) log('warn', 'main', 'the Whisper model could not be downloaded', {model, error: failed.error});
  setNotices(id, failed ? [{id, level: 'warn', text: `The “${model}” Whisper model could not be downloaded: ${failed.error} Choose it again in Settings to retry.`}] : []);
  pushState();
};

/** After a settings change: what may be shown in the file manager, and the folder notices. */
const refreshFolderState = async () => {
  const folders = store.folders();
  revealRoots = [...new Set([...launchRoots, folders.workspace, folders.exports.audio.dir, folders.exports.video.dir])];
  const missing = await store.missingExportFolders();
  setNotices(
    'export-folder-',
    missing.map((m) => ({id: `export-folder-${m.kind}`, level: /** @type {const} */ ('warn'), text: `The ${m.kind} export folder ${m.dir} is unavailable (${m.reason}). The next export will ask where to go; nothing is written elsewhere on its own.`})),
  );
  setNotices('workspace-changed', store.view().workspaceChanged ? [{id: 'workspace-changed', level: 'info', text: 'The workspace folder was changed. Restart Ensemble to work in the new folder.'}] : []);
  pushState();
};
/** Folders the servers were started on; they stay showable even when a setting changes. */
/** @type {string[]} */
let launchRoots = [];

const serverOrigin = (/** @type {App} */ name) => `http://${HOSTS[name]}`;

// ---------------------------------------------------------------- state for the window's page

const publicState = () => ({
  tab: activeTab,
  version: app.getVersion(),
  servers: Object.fromEntries(
    APPS.map((n) => [n, {state: servers[n]?.state ?? 'stopped', failure: servers[n]?.failure ?? null, loaded: loaded[n]}]),
  ),
  // Whether the active profile has a video style of its own; without one Studio shows the neutral
  // base style and does not build.
  style: {confirmed: styleConfirmed, rev: styleFlow.rev()},
  notices,
  logsDir: logsDir(),
  preflight: preflight.view(),
});

const pushState = () => {
  if (win && !win.isDestroyed()) win.webContents.send('state', publicState());
};

// ---------------------------------------------------------------- views

const layoutViews = () => {
  if (!win || win.isDestroyed()) return;
  const [width, height] = win.getContentSize();
  for (const name of APPS) {
    const view = views[name];
    if (!view) continue;
    const visible = !overlay && !preflight.view().open && activeTab === name && loaded[name] && servers[name]?.state === 'ready';
    view.setBounds({x: 0, y: TAB_BAR_PX, width, height: Math.max(0, height - TAB_BAR_PX)});
    view.setVisible(visible);
  }
};

/** @param {string} tab */
const selectTab = (tab) => {
  if (!(/** @type {readonly string[]} */ (TABS).includes(tab))) {
    log('warn', 'main', 'ignored a request for an unknown tab', {tab});
    return;
  }
  activeTab = /** @type {(typeof TABS)[number]} */ (tab);
  layoutViews();
  if (tab !== 'home' && views[/** @type {App} */ (tab)]?.getVisible()) views[/** @type {App} */ (tab)]?.webContents.focus();
  else win?.webContents.focus();
  log('debug', 'main', 'tab selected', {tab});
  pushState();
};

/** Keyboard shortcuts that work whichever page has the focus. */
const attachShortcuts = (/** @type {Electron.WebContents} */ wc) => {
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.control && !input.shift && !input.alt && ['1', '2', '3', '4'].includes(input.key)) {
      event.preventDefault();
      selectTab(TABS[Number(input.key) - 1]);
    } else if (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i')) {
      event.preventDefault();
      wc.toggleDevTools();
    }
  });
};

/** Pages stay on their own origin; links to the web open in the system browser. */
const confine = (/** @type {Electron.WebContents} */ wc, /** @type {string} */ origin, /** @type {string} */ what) => {
  wc.setWindowOpenHandler(({url}) => {
    if (/^https?:\/\//.test(url) && !url.startsWith(origin)) {
      log('info', 'main', 'opening a link in the system browser', {from: what, url});
      void shell.openExternal(url);
    } else log('warn', 'main', 'blocked a new window', {from: what, url});
    return {action: 'deny'};
  });
  wc.on('will-navigate', (event, url) => {
    if (url.startsWith(origin)) return;
    event.preventDefault();
    log('warn', 'main', 'blocked navigation away from the page', {from: what, url});
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
  });
};

const createView = (/** @type {App} */ name) => {
  const view = new WebContentsView({webPreferences: {partition: PARTITION, contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false}});
  // Hidden tabs keep running at full speed: a recording goes on, agent output keeps streaming.
  view.webContents.setBackgroundThrottling(false);
  view.setBackgroundColor('#0D090A');
  view.setVisible(false);
  attachShortcuts(view.webContents);
  confine(view.webContents, serverOrigin(name), name);
  view.webContents.on('did-finish-load', () => {
    loaded[name] = true;
    log('info', 'main', 'view loaded', {view: name, url: view.webContents.getURL()});
    layoutViews();
    pushState();
  });
  view.webContents.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
    if (!isMainFrame) return;
    loaded[name] = false;
    log('error', 'main', 'view failed to load', {view: name, code, description, url});
    layoutViews();
    pushState();
  });
  view.webContents.on('render-process-gone', (_e, details) => {
    loaded[name] = false;
    log('error', 'main', 'view renderer gone; reloading', {view: name, reason: details.reason, exitCode: details.exitCode});
    layoutViews();
    pushState();
    if (servers[name]?.state === 'ready' && !quitting) void view.webContents.loadURL(serverOrigin(name) + '/');
  });
  /** @type {BrowserWindow} */ (win).contentView.addChildView(view);
  views[name] = view;
  return view;
};

// ---------------------------------------------------------------- requests from the servers

/** @param {string} target */
const assertRevealable = (target) => {
  let real;
  try {
    real = fs.realpathSync(target);
  } catch (e) {
    throw Object.assign(new Error(`${target} does not exist`), {code: 'missing'});
  }
  const ok = revealRoots.some((root) => {
    try {
      return isInside(fs.realpathSync(root), real);
    } catch {
      return false;
    }
  });
  if (!ok) {
    log('warn', 'main', 'refused to show a path outside the workspace and export folders', {target: real, roots: revealRoots});
    throw Object.assign(new Error('that path is outside the workspace and the export folders'), {code: 'outside'});
  }
  return real;
};

/** Shows a folder, or a file selected in its folder, in the desktop's file manager. */
const reveal = async (/** @type {string} */ target) => {
  const real = assertRevealable(target);
  if (fs.statSync(real).isDirectory()) {
    const err = await shell.openPath(real);
    if (err) throw new Error(err);
  } else shell.showItemInFolder(real);
  log('info', 'main', 'shown in the file manager', {target: real});
};

// Requests between the programs through the application: Open in Rekord, a new voiceover for a
// Studio project, the Studio projects an export can go to, Scribe's view of the Channelverse, and
// Settings opened for a program. Everything below is defined further down the file, so each
// dependency is looked up when it is called.
const cross = makeCrossApp({
  log,
  serverFetch: (name, route, init) => serverFetch(name, route, init),
  serverReady: (name) => servers[name]?.state === 'ready',
  selectTab: (tab) => selectTab(tab),
  activeTab: () => activeTab,
  callPage: async (name, hook, args) => {
    const view = views[name];
    if (!view || !loaded[name] || servers[name]?.state !== 'ready' || preflight.view().open) {
      log('warn', 'main', 'a page cannot be asked; its server decides', {page: name, hook, loaded: loaded[name], state: servers[name]?.state ?? 'stopped'});
      return null;
    }
    // A dialog of the window's own page would keep the view hidden; the page's question comes first.
    overlay = false;
    selectTab(name);
    return view.webContents.executeJavaScript(`(window.ensembleHost && window.ensembleHost.${hook}) ? window.ensembleHost.${hook}(${args.map((a) => JSON.stringify(a)).join(', ')}) : null`, true);
  },
  showStudioProject: (id) => showStudioProject(id),
  studioOpenProject: () => studioOpenProject(),
  leaveStudioProject: () => leaveStudioProject(),
  leaveAnswer: () => leaveAnswer,
  // Replacing a voiceover needs Studio, not the agent: Studio asks for Claude Code only when scenes are rebuilt.
  studioStatus: async () => {
    if (!preflight.librariesOk()) return {available: false, reason: 'Ensemble is still being set up.'};
    const studio = servers.studio;
    if (!studio || studio.state === 'failed') return {available: false, reason: 'Studio is not running. Open the Studio tab to see why.'};
    if (studio.state !== 'ready') return {available: false, reason: 'Studio is still starting.'};
    return {available: true};
  },
  showHome: (section, anchor) => {
    selectTab('home');
    if (!win || win.isDestroyed()) return;
    // Asked from Scribe's pop-out, the main window has to come forward to be seen.
    if (win.isMinimized()) win.restore();
    win.focus();
    win.webContents.send('home:section', section, anchor);
  },
});

const bridgeHandlers = {
  reveal: async (/** @type {{path?: unknown}} */ p) => {
    if (typeof p.path !== 'string' || !path.isAbsolute(p.path)) throw Object.assign(new Error('an absolute path is required'), {code: 'bad-request'});
    await reveal(p.path);
    return {ok: true};
  },
  'pick-dir': async (/** @type {{start?: unknown, title?: unknown}} */ p) => {
    if (!win) throw new Error('the window is closed');
    const r = await dialog.showOpenDialog(win, {
      title: typeof p.title === 'string' ? p.title.slice(0, 80) : 'Choose a folder',
      defaultPath: typeof p.start === 'string' && path.isAbsolute(p.start) ? p.start : undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    log('debug', 'main', 'folder chooser closed', {cancelled: r.canceled, dir: r.filePaths[0] ?? null});
    return {dir: r.canceled ? null : (r.filePaths[0] ?? null)};
  },
  // Asked by a server when an export's folder is unusable: the user picks another, and it is
  // saved only when it passes the folder check.
  'choose-export-folder': async (/** @type {{kind?: unknown}} */ p) => {
    if (p.kind !== 'audio' && p.kind !== 'video') throw Object.assign(new Error('unknown export folder'), {code: 'bad-request'});
    return pickExportDir(p.kind);
  },
  // Rekord asks whether an export can become a Studio project right now, and then to make it so;
  // with its project's id it also learns which Studio projects can take the export as their voiceover.
  'handoff-status': async (/** @type {{rekordId?: unknown} | undefined} */ p) => ({...(await handoffStatus()), targets: await cross.revoiceTargets(p?.rekordId)}),
  // Studio's Open in Rekord: the Rekord project a voiceover came from.
  'open-rekord-project': async (/** @type {{id?: unknown}} */ p) => cross.openRekordProject(p),
  // Rekord's export as the new voiceover of a Studio project made from it.
  'revoice-studio-project': async (/** @type {Record<string, unknown>} */ p) => cross.revoiceStudioProject(p),
  // Studio's notice that the profile has no style leads here.
  'open-style': async () => {
    selectTab('home');
    win?.webContents.send('home:section', 'style');
    log('info', 'main', 'style page opened at Studio\'s request');
    return {ok: true};
  },
  'open-studio-project': async (/** @type {{id?: unknown}} */ p) => {
    if (typeof p.id !== 'string') throw Object.assign(new Error('a project id is required'), {code: 'bad-request'});
    return openProject('studio', p.id);
  },
  'handoff-to-studio': async (/** @type {Record<string, unknown>} */ p) => handoffToStudio(p),
  // Scribe's stage play: the Channelverse characters its @Names are matched to, and the Fish Audio
  // voice stored on one; Studio keeps the Channelverse.
  'verse-characters': async () => cross.verseCharacters(),
  'verse-set-voice': async (/** @type {{id?: unknown, voice?: unknown}} */ p) => cross.verseSetVoice(p),
  // Scribe's notice that no Fish Audio key is set leads here.
  'open-settings': async (/** @type {{section?: unknown}} */ p) => cross.openSettings(p),
  // Scribe's Open…: a native file chooser.
  'pick-file': async (/** @type {{start?: unknown, title?: unknown, extensions?: unknown}} */ p) => {
    if (!win) throw new Error('the window is closed');
    const extensions = Array.isArray(p.extensions) ? p.extensions.filter((e) => typeof e === 'string' && /^[a-z0-9]{1,8}$/i.test(e)) : [];
    const r = await dialog.showOpenDialog(win, {
      title: typeof p.title === 'string' ? p.title.slice(0, 80) : 'Choose a file',
      defaultPath: typeof p.start === 'string' && path.isAbsolute(p.start) ? p.start : undefined,
      properties: ['openFile'],
      filters: extensions.length ? [{name: 'Scripts', extensions}] : [],
    });
    log('debug', 'main', 'file chooser closed', {cancelled: r.canceled, file: r.filePaths[0] ?? null});
    return {file: r.canceled ? null : (r.filePaths[0] ?? null)};
  },
  'scribe-popout': async () => openPopout(),
  'scribe-popout-on-top': async (/** @type {{on?: unknown}} */ p) => {
    if (!popout || popout.isDestroyed()) throw Object.assign(new Error('the pop-out window is not open'), {code: 'no-popout'});
    popout.setAlwaysOnTop(p.on === true);
    log('info', 'main', 'pop-out window keep-on-top changed', {on: p.on === true});
    return {ok: true, on: popout.isAlwaysOnTop()};
  },
  // Asked before a Scribe agent turn, so a missing or signed-out Claude Code is said plainly.
  'claude-status': async () => {
    const c = await preflight.claudeNow();
    return {installed: c.installed === true, signedIn: c.signedIn === true};
  },
  // Studio asks for a sound engine the user chose to install (New Project, Settings › Sound
  // engines). It waits for the whole install; one install runs at a time.
  'install-sound-engine': async (/** @type {{id?: unknown}} */ p) => installSoundEngine(p.id),
};

/** The optional downloads Studio can ask for. */
const SOUND_ENGINE_IDS = ['sfx', 'csound'];

/** Installs a sound engine; the answer says why when it could not be installed. */
const installSoundEngine = async (/** @type {unknown} */ id) => {
  if (typeof id !== 'string' || !SOUND_ENGINE_IDS.includes(id)) throw Object.assign(new Error('unknown sound engine'), {code: 'bad-request'});
  log('info', 'bridge', 'install-sound-engine called', {id});
  try {
    const r = await preflight.installOptional(id);
    log(r.ok ? 'info' : 'warn', 'bridge', 'install-sound-engine result', {id, ok: r.ok, reason: r.ok ? undefined : r.reason});
    return r;
  } catch (e) {
    log('error', 'bridge', 'install-sound-engine handler threw', {id}, e);
    return {ok: false, reason: /** @type {Error} */ (e).message};
  }
};

/** Where Studio finds the sound engines once they are installed (it reads their records at each use). */
const soundEngineDirs = () => ({sfxDir: preflight.deps.paths.sfxDir, pythonDir: preflight.deps.paths.python, csoundDir: preflight.deps.paths.csoundDir});

// ---------------------------------------------------------------- Scribe's pop-out window

/** Opens Scribe's page in a window of its own, or brings the open one forward. */
const openPopout = () => {
  if (popout && !popout.isDestroyed()) {
    if (popout.isMinimized()) popout.restore();
    popout.focus();
    return {ok: true, already: true};
  }
  if (servers.scribe?.state !== 'ready') throw Object.assign(new Error('Scribe is not running'), {code: 'not-running'});
  const w = new BrowserWindow({
    width: 620,
    height: 860,
    minWidth: 360,
    minHeight: 320,
    show: false,
    title: 'Scribe',
    backgroundColor: '#0D090A',
    autoHideMenuBar: true,
    webPreferences: {partition: PARTITION, contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false},
  });
  popout = w;
  attachShortcuts(w.webContents);
  confine(w.webContents, serverOrigin('scribe'), 'scribe-popout');
  w.once('ready-to-show', () => w.show());
  w.on('closed', () => {
    if (popout === w) popout = null;
    log('info', 'main', 'pop-out window closed');
  });
  w.webContents.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
    if (isMainFrame) log('error', 'main', 'pop-out window failed to load', {code, description, url});
  });
  w.webContents.on('render-process-gone', (_e, details) => {
    log('error', 'main', 'pop-out window renderer gone; reloading', {reason: details.reason, exitCode: details.exitCode});
    if (!w.isDestroyed() && servers.scribe?.state === 'ready' && !quitting) void w.loadURL(`${serverOrigin('scribe')}/?popout=1`);
  });
  void w.loadURL(`${serverOrigin('scribe')}/?popout=1`).catch((e) => log('error', 'main', 'pop-out window load rejected', {}, e));
  log('info', 'main', 'pop-out window opened');
  return {ok: true, already: false};
};

// ---------------------------------------------------------------- Rekord → Studio

/** Whether Rekord's "new Studio project" action can run, and the reason shown when it cannot. */
const handoffStatus = async () => {
  if (!preflight.librariesOk()) return {available: false, reason: 'Ensemble is still being set up.'};
  const claude = await preflight.claudeNow();
  if (!claude.installed) return {available: false, reason: 'Claude Code is not installed. Home shows how to install it.'};
  if (!claude.signedIn) return {available: false, reason: 'Claude Code is not signed in. Sign in from Home.'};
  if (!styleConfirmed) return {available: false, reason: 'This profile has no video style yet. Set one up under Home → Style.'};
  const studio = servers.studio;
  if (!studio || studio.state === 'failed') return {available: false, reason: 'Studio is not running. Open the Studio tab to see why.'};
  if (studio.state !== 'ready') return {available: false, reason: 'Studio is still starting.'};
  return {available: true};
};

/** The project the Studio page has open (it keeps the id in its address), or null. */
const studioOpenProject = () => {
  try {
    const id = new URL(views.studio?.webContents.getURL() ?? '').searchParams.get('project');
    return id && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id) ? id : null;
  } catch {
    return null; // the page has not loaded an address yet: nothing is open
  }
};

// ---------------------------------------------------------------- unsaved work

/** Set by the smoke test in place of Studio's own prompt (see leaveStudioProject). */
/** @type {null | ((activity: {name: string, draft: boolean, unsaved: boolean, building: boolean, agentBusy: boolean}) => 'save' | 'discard' | 'cancel')} */
let leaveAnswer = null;

/** Whether a server has work that is not saved: Rekord's open project, or the project Studio shows. */
const hasUnsaved = async (/** @type {App} */ name) => {
  if (servers[name]?.state !== 'ready') return false;
  try {
    if (name === 'rekord' || name === 'scribe') return (await serverFetch(name, '/api/status')).dirty === true;
    const open = studioOpenProject();
    return open ? (await serverFetch('studio', `/api/projects/${open}/activity`)).unsaved === true : false;
  } catch (e) {
    // A project that is gone has nothing to save; anything else is reported and not held against quitting.
    if (/** @type {any} */ (e).status !== 404) log('warn', 'main', 'could not ask a server about unsaved work; treating it as saved', {server: name}, e);
    return false;
  }
};

/**
 * Has a page ask its own question about the unsaved work of its open project (save, discard or
 * cancel) and waits for the answer. The page's tab is shown for it. 'ok' means the project may be
 * left. A page that cannot show the question (not loaded, covered by the setup screen, crashed)
 * answers 'ok': its unsaved work is on disk and is still unsaved at the next start.
 * @param {App} name
 * @param {'beforeQuit' | 'beforeLeave'} hook
 * @returns {Promise<'ok' | 'cancel'>}
 */
const askPage = async (name, hook) => {
  const view = views[name];
  if (!view || !loaded[name] || servers[name]?.state !== 'ready' || preflight.view().open) {
    log('warn', 'main', 'a page with unsaved work cannot ask about it; the work stays on disk as unsaved', {page: name, hook, loaded: loaded[name], state: servers[name]?.state ?? 'stopped'});
    return 'ok';
  }
  const before = {tab: activeTab, overlay};
  // A dialog of the window's own page would keep the view hidden; the question comes first.
  overlay = false;
  selectTab(name);
  const t0 = performance.now();
  let answer = 'ok';
  try {
    answer = await view.webContents.executeJavaScript(`(window.ensembleHost && window.ensembleHost.${hook}) ? window.ensembleHost.${hook}() : 'ok'`, true);
  } catch (e) {
    log('error', 'main', 'the page could not ask about its unsaved work; the work stays on disk as unsaved', {page: name, hook}, e);
  }
  log('info', 'main', 'unsaved-work question answered', {page: name, hook, answer, ms: Math.round(performance.now() - t0)});
  if (answer !== 'cancel') return 'ok';
  overlay = before.overlay;
  selectTab(before.tab);
  return 'cancel';
};

/** Before another project takes the Studio window: the open one is saved, discarded, or kept open. */
const leaveStudioProject = async () => {
  if (!leaveAnswer) return (await hasUnsaved('studio')) ? askPage('studio', 'beforeLeave') : 'ok';
  const open = studioOpenProject();
  if (!open) return 'ok';
  const activity = await serverFetch('studio', `/api/projects/${open}/activity`);
  if (!activity.unsaved) return 'ok';
  const answer = leaveAnswer(activity);
  log('info', 'handoff', 'unsaved-work question answered by the test', {open, answer, draft: activity.draft, building: activity.building});
  if (answer === 'cancel') return 'cancel';
  await serverFetch('studio', `/api/projects/${open}/${answer}`, {method: 'POST', body: JSON.stringify(answer === 'save' ? {name: activity.name} : {}), timeoutMs: 300_000});
  return 'ok';
};

/**
 * Makes a Studio project from a WAV Rekord has already written, starts its build and shows it.
 * The export is never touched here: whatever happens, the file stays where Rekord put it.
 * @returns {Promise<{ok: true, id: string} | {ok: false, reason: string} | {cancelled: true}>}
 */
const handoffToStudio = async (/** @type {Record<string, unknown>} */ p) => {
  const t0 = performance.now();
  const status = await handoffStatus();
  if (!status.available) {
    log('warn', 'handoff', 'refused: Studio cannot take a project now', {reason: status.reason});
    return {ok: false, reason: /** @type {string} */ (status.reason)};
  }
  if (typeof p.path !== 'string' || !path.isAbsolute(p.path)) throw Object.assign(new Error('path must be an absolute file path'), {code: 'bad-request'});
  // The Rekord project's id links the Studio project to it, so a later export can replace its voiceover.
  const linked = typeof p.rekordId === 'string' && REKORD_ID_RE.test(p.rekordId);
  if (p.rekordId !== undefined && p.rekordId !== null && !linked) log('warn', 'handoff', 'a malformed Rekord project id was left out; the project is linked to nothing', {rekordId: String(p.rekordId).slice(0, 40)});
  const body = {
    path: p.path,
    name: typeof p.name === 'string' ? p.name : '',
    brief: typeof p.brief === 'string' ? p.brief : '',
    mode: p.mode,
    visuals: p.visuals,
    fillAudioFx: p.fillAudioFx === true,
    ...(linked ? {rekordId: p.rekordId, rekordName: typeof p.rekordName === 'string' ? p.rekordName.slice(0, 200) : ''} : {}),
  };
  // A Rekord project voiced from a Scribe stage play carries the play; Studio gets it with the
  // audio, and the audio goes without it when the play cannot be used.
  const from = {rekordProjects: launchSpecs?.dirs.rekordProjects ?? null, rekordName: p.rekordName, rekordId: p.rekordId, log};
  const stageplay = readStageplay(from);
  // The play's script goes with the play, never alone.
  const script = stageplay ? readStageplayText(from) : null;

  // A file Studio would refuse is refused now, before the user is asked anything.
  try {
    await serverFetch('studio', '/api/projects/from-export/check', {method: 'POST', body: JSON.stringify(body)});
  } catch (e) {
    const refused = /** @type {any} */ (e).status >= 400 && /** @type {any} */ (e).status < 500;
    log(refused ? 'warn' : 'error', 'handoff', 'Studio did not create the project; the export is kept', {file: p.path, refused}, e);
    return {ok: false, reason: /** @type {Error} */ (e).message};
  }
  // The project Studio has open is settled next: saved, discarded, or the handoff is cancelled.
  try {
    if ((await leaveStudioProject()) === 'cancel') {
      log('info', 'handoff', 'cancelled at the unsaved-work question; nothing changed in Studio');
      return {cancelled: true};
    }
  } catch (e) {
    // A project that no longer exists has nothing to save; anything else stops the handoff.
    if (/** @type {any} */ (e).status !== 404) {
      log('error', 'handoff', 'the open Studio project could not be settled; the new project was not created', {}, e);
      return {ok: false, reason: `Studio's open project could not be saved or discarded: ${/** @type {Error} */ (e).message}`};
    }
  }

  let id;
  let withPlay = false;
  let withScript = false;
  try {
    ({id, stageplay: withPlay, script: withScript} = await cross.createFromExport(body, stageplay, script));
  } catch (e) {
    // A refusal (a 4xx: wrong folder, missing file) is an answer; anything else is a fault.
    const refused = /** @type {any} */ (e).status >= 400 && /** @type {any} */ (e).status < 500;
    log(refused ? 'warn' : 'error', 'handoff', 'Studio did not create the project; the export is kept', {file: p.path, refused}, e);
    return {ok: false, reason: /** @type {Error} */ (e).message};
  }
  try {
    await showStudioProject(id);
  } catch (e) {
    // The project exists and is building; only showing it failed.
    log('warn', 'handoff', 'the new project could not be shown; it is in Studio\'s project list', {id}, e);
  }
  log('info', 'handoff', 'Studio project created from a Rekord export', {id, rekordId: body.rekordId ?? null, stageplay: withPlay, script: withScript, ms: Math.round(performance.now() - t0)});
  return {ok: true, id};
};

/** The native chooser for an export folder. The choice is validated before it is saved. */
const pickExportDir = async (/** @type {'audio' | 'video'} */ kind) => {
  if (!win) throw new Error('the window is closed');
  const current = store.folders().exports[kind].dir;
  const r = await dialog.showOpenDialog(win, {
    title: `Choose the ${kind} export folder`,
    defaultPath: fs.existsSync(current) ? current : store.folders().workspace,
    properties: ['openDirectory', 'createDirectory'],
  });
  if (r.canceled || !r.filePaths[0]) return {cancelled: true};
  return store.setExportDir(kind, r.filePaths[0]);
};

// ---------------------------------------------------------------- startup

/** Creates the folders the application owns. A workspace the user chose is never created. */
const prepareFolders = (/** @type {import('@ensemble/settings').Folders} */ folders) => {
  if (!folders.workspaceIsDefault && !fs.existsSync(folders.workspace)) {
    log('error', 'main', 'the chosen workspace folder is missing; the servers are not started', {workspace: folders.workspace});
    return `The workspace folder ${folders.workspace} is missing. Reconnect it, or choose another folder in Settings.`;
  }
  const own = [folders.scribeScripts, folders.studioProjects, folders.rekordProjects, folders.audioLibrary];
  if (!folders.exports.audio.custom) own.push(folders.exports.audio.dir);
  if (!folders.exports.video.custom) own.push(folders.exports.video.dir);
  for (const dir of own) {
    try {
      fs.mkdirSync(dir, {recursive: true});
    } catch (e) {
      log('error', 'main', 'could not create a workspace folder', {dir}, e);
      return `The folder ${dir} could not be created (${/** @type {Error} */ (e).message}).`;
    }
  }
  return null;
};

const startServer = async (/** @type {App} */ name) => {
  const server = servers[name];
  if (!server) return;
  try {
    await server.start();
  } catch (e) {
    log('error', 'main', 'server failed to start', {server: name}, e);
    if (server.state !== 'failed') {
      server.failure = /** @type {Error} */ (e).message;
      server.setState('failed');
    }
  }
};

/** What the servers are started with, fixed when the settings are read at launch. */
/** @type {null | {settings: import('@ensemble/settings').Settings, folders: import('@ensemble/settings').Folders, folderProblem: string | null}} */
let launchContext = null;

/** Starts Scribe, Rekord and Studio. Called once, when the launch check finds every library in place. */
const startServers = async () => {
  if (!launchContext || quitting) return;
  const {settings, folders, folderProblem} = launchContext;
  const node = await preflight.deps.findNode();
  if (!node) {
    log('error', 'main', 'no Node.js to run the servers on');
    notices.push({id: 'node', level: 'error', text: 'Node.js was not found, so Rekord and Studio cannot start. Press Install on the setup screen, or set ENSEMBLE_NODE_BIN.'});
    pushState();
    return;
  }
  log('info', 'main', 'node runtime resolved', {bin: node.bin, version: node.version, source: node.source});
  if (folderProblem) return;
  launchNode = node.bin;
  const profile = ensureProfile(store.get().activeProfile, {seedKeywordsFrom: path.join(PACKAGES_DIR, 'studio', 'keywords'), log});
  const specs = serverSpecs({nodeBin: node.bin, toolsBin: preflight.deps.binDir, ports, tokens, folders, profile, handlers: bridgeHandlers, tools: soundEngineDirs()});
  launchSpecs = specs;
  launchRoots = [folders.workspace, specs.dirs.scribeScripts, specs.dirs.studioProjects, specs.dirs.rekordProjects, specs.dirs.audioLibrary, specs.dirs.episodes];
  createServer('scribe');
  createServer('rekord');
  // A profile without a style of its own still opens Studio, on the neutral base style: existing
  // projects can be opened and the style can be set up. Building waits for the profile's style.
  styleConfirmed = styleFile(profile) !== null;
  if (!styleConfirmed) log('warn', 'main', 'the active profile has no video style; studio starts on the neutral base style and does not build', {profile: profile.id, expected: profile.style, neutral: NEUTRAL_STYLE});
  createServer('studio');
  await refreshFolderState();
};

/** Whether the active profile has a video style of its own (a development variable counts as one). */
let styleConfirmed = false;
/** The Node.js the servers were started on. */
/** @type {string | null} */
let launchNode = null;
/** @type {ReturnType<typeof serverSpecs> | null} */
let launchSpecs = null;

/**
 * Stops Studio and starts it again for the active profile, so it reads that profile's style,
 * keywords and rules afresh. Used when a profile gets or changes its style and when the active
 * profile changes. Rekord is not touched.
 */
const restartStudio = async (/** @type {string} */ reason) => {
  if (!launchContext || !launchNode || !launchSpecs || quitting) return {ok: false, reason: 'the servers are not running'};
  const t0 = performance.now();
  const old = servers.studio;
  if (old) {
    old.removeAllListeners('state');
    try {
      await old.stop();
    } catch (e) {
      log('error', 'main', 'studio did not stop cleanly before its restart', {reason}, e);
    }
    delete servers.studio;
  }
  const view = views.studio;
  if (view) {
    /** @type {BrowserWindow} */ (win).contentView.removeChildView(view);
    view.webContents.close();
    delete views.studio;
  }
  loaded.studio = false;
  const profile = ensureProfile(store.get().activeProfile, {seedKeywordsFrom: path.join(PACKAGES_DIR, 'studio', 'keywords'), log});
  launchSpecs = {...launchSpecs, studio: serverSpecs({nodeBin: launchNode, toolsBin: preflight.deps.binDir, ports, tokens, folders: launchContext.folders, profile, handlers: bridgeHandlers, tools: soundEngineDirs()}).studio};
  styleConfirmed = styleFile(profile) !== null;
  createServer('studio');
  layoutViews();
  pushState();
  log('info', 'main', 'studio restarted', {reason, profile: profile.id, styleConfirmed, ms: Math.round(performance.now() - t0)});
  return {ok: true};
};

/** The style file in effect (a development variable wins), or null when there is none. */
const styleFile = (/** @type {ReturnType<typeof profilePaths>} */ profile) => {
  const file = process.env.CHANNEL_STYLE ?? profile.style;
  return fs.existsSync(file) ? file : null;
};

const createServer = (/** @type {App} */ name) => {
  if (!launchSpecs || servers[name]) return;
  const server = new ServerProcess(launchSpecs[name], log);
  servers[name] = server;
  const view = createView(name);
  server.on('state', (state) => {
    if (state === 'ready' && !quitting) {
      loaded[name] = false;
      void view.webContents.loadURL(serverOrigin(name) + '/').catch((e) => log('error', 'main', 'view load rejected', {view: name}, e));
      // A restarted Scribe has a new process behind the same name; the pop-out starts over on it.
      if (name === 'scribe' && popout && !popout.isDestroyed()) void popout.loadURL(`${serverOrigin('scribe')}/?popout=1`).catch((e) => log('warn', 'main', 'the pop-out window could not reload', {}, e));
      // A Channelverse build waiting for Studio is sent now, and one a restart interrupted resumes.
      if (name === 'studio') void kernel.studioReady().catch((e) => log('error', 'kernel', 'the Channelverse build could not be picked up after Studio started', {}, e));
    }
    layoutViews();
    pushState();
  });
  void startServer(name);
};

// ---------------------------------------------------------------- the Channelverse build

/** Resolves true once Studio is ready, false when it is not within `ms` or the application is quitting. */
const whenStudioReady = (/** @type {number} */ ms) =>
  new Promise((resolve) => {
    const until = Date.now() + ms;
    const check = () => {
      if (quitting) return resolve(false);
      if (servers.studio?.state === 'ready') return resolve(true);
      if (Date.now() >= until) return resolve(false);
      setTimeout(check, 250);
    };
    check();
  });

const kernel = createKernelFlow({
  log,
  studio: (route, init = {}) => serverFetch('studio', route, init),
  whenStudioReady,
  sheet: () => {
    const data = styleFlow.answers();
    return {sheet: sheetOf(data.answers), comments: data.comments};
  },
  agentAvailable: async () => {
    const claude = await preflight.claudeNow();
    return claude.installed === true && claude.signedIn === true;
  },
  profileId: () => store.get().activeProfile,
  // The Style page redraws when the style side's revision moves.
  changed: () => styleFlow.touch(),
});

// ---------------------------------------------------------------- the video style of the profile

const styleFlow = createStyleFlow({
  log,
  activeProfile: () => store.get().activeProfile,
  setActiveProfile: (id) => store.setActiveProfile(id),
  ensureProfile: (id) => ensureProfile(id, {seedKeywordsFrom: path.join(PACKAGES_DIR, 'studio', 'keywords'), log}),
  // Compiling and rendering can outlast what the built-in fetch waits for.
  studio: (route, init = {}) => ((init.timeoutMs ?? 0) > 60_000 ? serverRequestLong('studio', route, {method: init.method, body: /** @type {string | undefined} */ (init.body), timeoutMs: /** @type {number} */ (init.timeoutMs)}) : serverFetch('studio', route, init)),
  studioReady: () => servers.studio?.state === 'ready',
  restartStudio: (reason) => restartStudio(reason),
  studioProjectsDir: () => launchSpecs?.dirs.studioProjects ?? null,
  changed: () => pushState(),
  kernel,
});

const preflight = createPreflight({
  log,
  appFiles: APP_FILES,
  whisperModel: () => store.get().whisperModel,
  changed: () => {
    layoutViews();
    pushState();
  },
  librariesReady: () => void startServers(),
});

const start = async () => {
  await app.whenReady();
  Menu.setApplicationMenu(null);

  protocol.handle(SCHEME, async (request) => {
    const url = new URL(request.url);
    // The theme is served under the window's own host (/theme/…), so its sheet and font files
    // are same-origin for the page; fonts from another host would need cross-origin permission.
    const themed = url.hostname === 'shell' && url.pathname.startsWith('/theme/');
    const root = themed ? UI_ROOTS.theme : url.hostname === 'shell' ? UI_ROOTS.shell : null;
    const rel = themed ? url.pathname.slice('/theme'.length) : url.pathname === '/' ? '/index.html' : url.pathname;
    const file = root ? path.resolve(root, '.' + decodeURIComponent(rel)) : null;
    if (!root || !file || !isInside(root, file)) {
      log('warn', 'main', 'refused an application page request', {url: request.url});
      return new Response('not found', {status: 404});
    }
    try {
      return await net.fetch(pathToFileURL(file).toString());
    } catch (e) {
      log('warn', 'main', 'an application page file could not be read', {file}, e);
      return new Response('not found', {status: 404});
    }
  });

  // The token never reaches page code: Chromium adds it to the views' own requests here, HTTP and
  // WebSocket alike.
  const ses = session.fromPartition(PARTITION);
  const urls = APPS.flatMap((n) => [`http://${HOSTS[n]}/*`, `ws://${HOSTS[n]}/*`]);
  ses.webRequest.onBeforeSendHeaders({urls}, (details, callback) => {
    const host = new URL(details.url).hostname;
    const name = APPS.find((n) => HOSTS[n] === host) ?? null;
    if (name) details.requestHeaders[TOKEN_HEADER] = tokens[name];
    callback({requestHeaders: details.requestHeaders});
  });
  // The pages need no device or notification permissions: capture happens in the Rekord server.
  ses.setPermissionRequestHandler((wc, permission, callback) => {
    log('warn', 'main', 'denied a permission request', {permission, url: wc.getURL()});
    callback(false);
  });

  const loadedSettings = store.load();
  const settings = loadedSettings.settings;
  knownWhisperModel = settings.whisperModel;
  notices.push(...loadedSettings.notices);
  const folders = store.folders();
  const folderProblem = prepareFolders(folders);
  if (folderProblem) notices.push({id: 'workspace', level: 'error', text: folderProblem});

  win = new BrowserWindow({
    width: 1600,
    height: 1000,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    title: 'Ensemble',
    backgroundColor: '#0D090A',
    webPreferences: {preload: path.join(SHELL_DIR, 'src', 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false},
  });
  attachShortcuts(win.webContents);
  confine(win.webContents, `${SCHEME}://shell`, 'shell');
  win.on('resize', layoutViews);
  // Closing the window is how the application is quit: unsaved work is settled first.
  win.on('close', (event) => {
    if (closeSettled || quitting) return;
    event.preventDefault();
    void settleUnsaved('close').then((go) => {
      if (!go) return;
      closeSettled = true;
      win?.close();
    });
  });
  win.once('ready-to-show', () => win?.show());
  win.on('closed', () => {
    win = null;
    if (popout && !popout.isDestroyed()) popout.destroy();
  });
  await win.loadURL(`${SCHEME}://shell/index.html`);

  launchContext = {settings, folders, folderProblem};
  // The libraries are checked first; the servers start when they pass (see startServers).
  await preflight.check({quick: true});
  await refreshFolderState();
  void updater.start();
  if (process.env.ENSEMBLE_SMOKE) {
    const {runSmoke} = await import('./smoke.js');
    void runSmoke({win, views, servers, ports, tokens, log, logFile, selectTab, outDir: process.env.ENSEMBLE_SMOKE, setLeaveAnswer: (fn) => (leaveAnswer = fn), studioOpenProject});
  }
};

// ---------------------------------------------------------------- projects on Home

/** A request to one of the servers from the main process, with that server's token. */
const serverFetch = async (/** @type {App} */ name, /** @type {string} */ route, /** @type {RequestInit & {timeoutMs?: number}} */ {timeoutMs = 15_000, ...init} = {}) => {
  if (servers[name]?.state !== 'ready') throw Object.assign(new Error(`${name} is not running`), {code: 'not-running'});
  const res = await fetch(`http://127.0.0.1:${ports[name]}${route}`, {...init, headers: {...(init.body ? {'content-type': 'application/json'} : {}), ...init.headers, [TOKEN_HEADER]: tokens[name]}, signal: AbortSignal.timeout(timeoutMs)});
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // a non-JSON body is reported through the status below
  }
  if (!res.ok) throw Object.assign(new Error(data?.error ?? `${name} answered ${res.status}`), {status: res.status, detail: data});
  return data;
};

/**
 * A request to a server that may take many minutes to answer (an agent run, a render). The
 * built-in fetch gives up when no response headers arrive within five minutes; this waits for as
 * long as `timeoutMs` allows.
 */
const serverRequestLong = (/** @type {App} */ name, /** @type {string} */ route, /** @type {{method?: string, body?: string, timeoutMs: number}} */ o) =>
  new Promise((resolve, reject) => {
    if (servers[name]?.state !== 'ready') return reject(Object.assign(new Error(`${name} is not running`), {code: 'not-running'}));
    const req = http.request({host: '127.0.0.1', port: ports[name], path: route, method: o.method ?? 'GET', headers: {...(o.body ? {'content-type': 'application/json', 'content-length': Buffer.byteLength(o.body)} : {}), [TOKEN_HEADER]: tokens[name]}}, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('error', reject);
      res.on('end', () => {
        clearTimeout(timer);
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          // a non-JSON body is reported through the status below
        }
        if ((res.statusCode ?? 500) >= 400) reject(Object.assign(new Error(data?.error ?? `${name} answered ${res.statusCode}`), {status: res.statusCode, detail: data}));
        else resolve(data);
      });
    });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error(`${name} did not answer within ${Math.round(o.timeoutMs / 60_000)} minutes`), {name: 'TimeoutError'})), o.timeoutMs);
    req.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    req.end(o.body);
  });

/** Recent projects of every program for Home. A server that is not running contributes an error line. */
const listProjects = async () => {
  /** @type {{scribe: any[], studio: any[], rekord: any[], errors: Record<string, string>}} */
  const out = {scribe: [], studio: [], rekord: [], errors: {}};
  await Promise.all([
    serverFetch('scribe', '/api/scripts').then(
      (r) => {
        out.scribe = (Array.isArray(r?.scripts) ? r.scripts : []).map((/** @type {any} */ p) => ({...p, current: p.name === r.current})).slice(0, 12);
      },
      (e) => {
        if (e.code !== 'not-running') log('warn', 'main', 'could not list Scribe scripts', {}, e);
        out.errors.scribe = e.message;
      },
    ),
    serverFetch('studio', '/api/projects').then(
      (list) => {
        out.studio = (Array.isArray(list) ? list : []).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, 12);
      },
      (e) => {
        if (e.code !== 'not-running') log('warn', 'main', 'could not list Studio projects', {}, e);
        out.errors.studio = e.message;
      },
    ),
    serverFetch('rekord', '/api/projects').then(
      (r) => {
        out.rekord = (Array.isArray(r?.projects) ? r.projects : []).map((/** @type {any} */ p) => ({...p, current: p.name === r.current})).slice(0, 12);
      },
      (e) => {
        if (e.code !== 'not-running') log('warn', 'main', 'could not list Rekord projects', {}, e);
        out.errors.rekord = e.message;
      },
    ),
  ]);
  return out;
};

/** Loads the Studio page on a project and shows the tab. Asks nothing: the caller has settled
 * what was open. */
const showStudioProject = async (/** @type {string} */ id) => {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) throw new Error('not a Studio project id');
  const view = views.studio;
  if (!view || servers.studio?.state !== 'ready') throw new Error('Studio is not running');
  if (studioOpenProject() !== id) await view.webContents.loadURL(`${serverOrigin('studio')}/?project=${encodeURIComponent(id)}`);
  selectTab('studio');
};

/**
 * Opens a project in its tab, through the page: it asks about unsaved work in the project it has
 * open before letting go of it. A page that is not loaded cannot ask; the server is told directly
 * and refuses if that would lose something.
 * @returns {Promise<{ok: true} | {ok: false, reason: string}>}
 */
const openProject = async (/** @type {string} */ which, /** @type {string} */ id) => {
  if (which !== 'studio' && which !== 'rekord' && which !== 'scribe') throw new Error('unknown application');
  if (typeof id !== 'string' || !id) throw new Error('a project is required');
  if (which === 'studio' && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) throw new Error('not a Studio project id');
  const view = views[which];
  if (servers[which]?.state !== 'ready') return {ok: false, reason: `${NAMES[which]} is not running`};
  if (view && loaded[which] && !preflight.view().open) {
    selectTab(which);
    try {
      const r = await view.webContents.executeJavaScript(`(window.ensembleHost && window.ensembleHost.openProject) ? window.ensembleHost.openProject(${JSON.stringify(id)}) : null`, true);
      if (r) {
        log('info', 'main', 'project opened through its page', {app: which, id, ok: r.ok, reason: r.reason});
        // Cancelling at the page's question is an answer, not a failure to report.
        return r.ok || r.cancelled === true || r.reason === 'cancelled' ? {ok: true} : {ok: false, reason: String(r.reason ?? 'the project could not be opened')};
      }
    } catch (e) {
      log('warn', 'main', 'the page could not open the project; asking the server directly', {app: which, id}, e);
    }
  }
  if (which === 'studio') {
    await showStudioProject(id);
    log('info', 'main', 'studio project opened by loading its page', {id});
    return {ok: true};
  }
  try {
    await serverFetch(which, which === 'rekord' ? '/api/projects/open' : '/api/scripts/open', {method: 'POST', body: JSON.stringify({name: id})});
  } catch (e) {
    log('warn', 'main', `could not open the ${NAMES[which]} ${which === 'rekord' ? 'project' : 'script'}`, {name: id}, e);
    return {ok: false, reason: /** @type {Error} */ (e).message};
  }
  log('info', 'main', `${which} ${which === 'rekord' ? 'project' : 'script'} opened by its server`, {name: id});
  selectTab(which);
  return {ok: true};
};

// ---------------------------------------------------------------- requests from the window's page

/** Only the window's own page may call these. */
const fromShell = (/** @type {Electron.IpcMainInvokeEvent | Electron.IpcMainEvent} */ event) => {
  const url = event.senderFrame?.url ?? '';
  const ok = url.startsWith(`${SCHEME}://shell/`);
  if (!ok) log('warn', 'main', 'refused a request from a foreign frame', {url});
  return ok;
};
/** @param {string} channel @param {(...args: any[]) => unknown} fn */
const handle = (channel, fn) =>
  ipcMain.handle(channel, async (event, ...args) => {
    if (!fromShell(event)) throw new Error('forbidden');
    try {
      return await fn(...args);
    } catch (e) {
      log('error', 'ipc', 'request failed', {channel}, e);
      throw e;
    }
  });

handle('state:get', () => publicState());
handle('tab:select', (/** @type {string} */ tab) => selectTab(tab));
handle('overlay:set', (/** @type {boolean} */ on) => {
  overlay = on === true;
  layoutViews();
});
handle('server:retry', async (/** @type {string} */ name) => {
  if (!(/** @type {readonly string[]} */ (APPS).includes(name))) throw new Error('unknown server');
  log('info', 'main', 'retrying a server at the user\'s request', {server: name});
  try {
    await servers[name]?.retry();
  } catch (e) {
    const s = servers[name];
    if (s && s.state !== 'failed') {
      s.failure = /** @type {Error} */ (e).message;
      s.setState('failed');
    }
  }
  return publicState();
});
handle('preflight:install', () => preflight.install());
handle('soundEngines:status', () => preflight.soundEngines());
handle('soundEngines:install', (/** @type {unknown} */ id) => installSoundEngine(id));
handle('preflight:recheck', () => preflight.check({quick: false}));
handle('preflight:login', (/** @type {any} */ method) => preflight.startLogin(method));
// A pasted sign-in code goes straight to Claude Code's own command; it is not logged or kept.
handle('preflight:loginInput', (/** @type {string} */ text) => preflight.loginInput(text));
handle('preflight:loginCancel', () => preflight.cancelLogin());
handle('preflight:updateClaude', () => preflight.updateClaude());
handle('preflight:skipClaude', (/** @type {boolean} */ skip) => preflight.skipClaude(skip === true));
handle('preflight:openLink', async (/** @type {string} */ url) => {
  if (typeof url !== 'string' || !preflight.isLoginLink(url)) {
    log('warn', 'main', 'refused to open a link the sign-in command did not print');
    return {ok: false};
  }
  await shell.openExternal(url);
  return {ok: true};
});
const updater = createUpdater({
  log,
  notify: (next) => {
    setNotices('update', next);
    pushState();
  },
});
// A notice may carry one action; the window sends back its id.
handle('notice:action', (/** @type {string} */ id) => {
  if (id === 'update:download') return updater.download();
  log('warn', 'main', 'unknown notice action', {id});
  return {ok: false};
});
handle('style:status', () => styleFlow.status());
handle('style:answers', () => styleFlow.answers());
handle('style:setAnswer', (/** @type {string} */ id, /** @type {string} */ value) => styleFlow.setAnswer(id, value));
handle('style:estimate', () => styleFlow.estimate());
handle('style:compile', () => styleFlow.compile());
handle('style:stop', () => styleFlow.stop());
handle('style:previews', (/** @type {{stack?: string} | undefined} */ opts) => styleFlow.previews(opts));
handle('style:discard', () => styleFlow.discard());
handle('style:confirm', () => styleFlow.confirm());
handle('style:createProfile', (/** @type {string} */ name) => styleFlow.createProfile(name));
handle('style:fonts', () => carriedFonts());
handle('style:switchProfile', (/** @type {string} */ id) => styleFlow.switchProfile(id));
handle('style:deleteProfile', (/** @type {string} */ id) => styleFlow.deleteProfile(id));
handle('style:readFile', (/** @type {string} */ kind) => styleFlow.readFile(kind));
handle('style:saveFile', (/** @type {string} */ kind, /** @type {string} */ text, /** @type {{profile: string, hash: string}} */ opened) => styleFlow.saveFile(kind, text, opened));
handle('style:kernelStart', () => kernel.start('manual'));
handle('style:kernelStop', () => kernel.stop());
handle('style:kernelResume', () => kernel.resume());
handle('settings:get', () => store.view());
handle('settings:setRole', (/** @type {string} */ id, /** @type {unknown} */ value) => store.setRole(id, value));
handle('settings:setOption', (/** @type {any} */ key, /** @type {unknown} */ value) => store.setOption(key, value));
// The key is passed to the main process to be saved and is never sent back; no handler logs its arguments.
handle('secrets:fishStatus', () => fishKey.status());
handle('secrets:setFishKey', (/** @type {unknown} */ key) => fishKey.set(key));
handle('secrets:testFishKey', () => fishKey.test());
handle('settings:setExportDir', (/** @type {any} */ kind, /** @type {string | null} */ dir) => store.setExportDir(kind, dir));
handle('settings:pickExportDir', (/** @type {any} */ kind) => {
  if (kind !== 'audio' && kind !== 'video') throw new Error('unknown export folder');
  return pickExportDir(kind);
});
handle('settings:setWorkspace', (/** @type {string | null} */ dir) => store.setWorkspace(dir));
handle('settings:pickWorkspace', async () => {
  if (!win) throw new Error('the window is closed');
  const r = await dialog.showOpenDialog(win, {title: 'Choose the workspace folder', defaultPath: store.folders().workspace, properties: ['openDirectory', 'createDirectory']});
  if (r.canceled || !r.filePaths[0]) return {cancelled: true};
  return store.setWorkspace(r.filePaths[0]);
});
handle('settings:setOnboarding', (/** @type {any} */ flag, /** @type {boolean} */ value) => {
  if (flag !== 'rolesShown' && flag !== 'styleSkipped') throw new Error('unknown onboarding flag');
  store.setOnboarding(flag, value);
  return store.view();
});
handle('folder:show', async (/** @type {string} */ which) => {
  const folders = store.folders();
  const dir = which === 'audio' ? folders.exports.audio.dir : which === 'video' ? folders.exports.video.dir : which === 'workspace' ? folders.workspace : null;
  if (!dir) throw new Error('unknown folder');
  // A default folder belongs to the application: make sure it is there to be opened.
  const custom = which === 'workspace' ? !folders.workspaceIsDefault : folders.exports[/** @type {'audio' | 'video'} */ (which)].custom;
  if (!custom) fs.mkdirSync(dir, {recursive: true});
  if (!fs.existsSync(dir)) return {ok: false, reason: `${dir} does not exist`};
  const err = await shell.openPath(dir);
  if (err) return {ok: false, reason: err};
  log('info', 'main', 'folder opened in the file manager', {which, dir});
  return {ok: true};
});
handle('app:restart', async () => {
  if (!(await settleUnsaved('restart'))) return {ok: false, cancelled: true};
  log('info', 'main', 'restarting at the user\'s request');
  closeSettled = true;
  app.relaunch();
  app.quit();
  return {ok: true};
});
handle('projects:list', () => listProjects());
handle('projects:open', (/** @type {string} */ app_, /** @type {string} */ id) => openProject(app_, id));
handle('logs:open', async () => {
  const err = await shell.openPath(logsDir());
  if (err) throw new Error(err);
});

// ---------------------------------------------------------------- lifecycle

/** True once the user has answered for all unsaved work (or there was none): the window may close. */
let closeSettled = false;
let settling = false;

/**
 * Before the application closes or restarts: Scribe, Rekord, then Studio, ask about their unsaved work.
 * Resolves false when the user cancels at either. A termination signal does not come through
 * here: unsaved work stays on disk as it is, still unsaved at the next start.
 * @param {'close' | 'restart'} why
 */
const settleUnsaved = async (why) => {
  if (settling) return false;
  settling = true;
  try {
    for (const name of APPS) {
      if (!(await hasUnsaved(name))) continue;
      log('info', 'main', 'unsaved work found before quitting', {why, in: name});
      if ((await askPage(name, 'beforeQuit')) === 'cancel') {
        log('info', 'main', 'quit cancelled at the unsaved-work question', {why, in: name});
        return false;
      }
    }
    return true;
  } catch (e) {
    log('error', 'main', 'settling unsaved work failed; quitting is not held back', {why}, e);
    return true;
  } finally {
    settling = false;
  }
};

app.on('second-instance', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

app.on('window-all-closed', () => app.quit());

app.on('before-quit', (event) => {
  if (quitting) return;
  quitting = true;
  event.preventDefault();
  log('info', 'main', 'quitting: stopping the servers');
  preflight.stop();
  const t0 = performance.now();
  if (popout && !popout.isDestroyed()) popout.destroy();
  Promise.allSettled(APPS.map((n) => servers[n]?.stop())).then((results) => {
    for (const r of results) if (r.status === 'rejected') log('error', 'main', 'a server did not stop cleanly', {}, r.reason);
    log('info', 'main', 'servers stopped; exiting', {ms: Math.round(performance.now() - t0)});
    closeLog();
    app.exit(typeof process.exitCode === 'number' ? process.exitCode : 0);
  });
});

for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM'])) process.on(signal, () => app.quit());

start().catch((e) => {
  log('error', 'main', 'startup failed', {}, e);
  dialog.showErrorBox('Ensemble could not start', /** @type {Error} */ (e).message);
  app.exit(1);
});
