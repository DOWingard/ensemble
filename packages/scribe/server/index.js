// Scribe's HTTP server: serves the page (the tab and the pop-out window load the same one), the
// script being worked on, script management, the agent chat and its standing instructions, the
// stage play mode (voices, Fish Audio, the export to Rekord), and an event stream (SSE) that keeps
// every open window on the same text. Binds to localhost only and
// answers only its own page: every request passes the server lock (host, origin and, when
// SCRIBE_TOKEN is set, the token).
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callHost, hasHost } from '@ensemble/bridge';
import { hostsFor, lockServer } from '@ensemble/lock';
import { appDataDir, fishKeyStatus, readFishKey, readSettings, resolveFolders } from '@ensemble/settings';
import { stopAllAgents } from './agent.js';
import { convertToSample } from './audio.js';
import { Chat } from './chat.js';
import { createFish } from './fish.js';
import { VoicesJob } from './generate.js';
import { compileRoutes, Raw, readBytes, readJson } from './http.js';
import { IMAGE_MIME, MAX_IMAGE_BYTES } from './images.js';
import { importInstructions, readInstructions, writeInstructions } from './instructions.js';
import { describeSources, findSkillRefs, listSkills, skillSources } from './skills.js';
import { logger } from './log.js';
import { ScriptStore } from './scripts.js';
import { stageplayRoutes } from './stageplay-routes.js';

const log = logger('server');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const THEME = path.join(ROOT, '..', 'theme');
const HOST = '127.0.0.1';
const PORT = Number(process.env.SCRIBE_PORT || 5190);
if (!Number.isInteger(PORT) || PORT <= 0 || PORT > 65535) {
  log.error('invalid SCRIBE_PORT', { value: process.env.SCRIBE_PORT });
  process.exit(1);
}
// Per-launch request token from the application; unset when Scribe is started on its own.
const TOKEN = process.env.SCRIBE_TOKEN || null;
const expandHome = (p) => (p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p);
const SCRIPTS = path.resolve(expandHome(process.env.SCRIBE_SCRIPTS_DIR || path.join(resolveFolders(readSettings().settings).workspace, 'scribe')));
/** The agent's working folder: application data, not the user's documents. */
const DATA = path.resolve(expandHome(process.env.SCRIBE_DATA_DIR || path.join(appDataDir(), 'scribe')));
const CLAUDE_BIN = process.env.SCRIBE_CLAUDE_BIN || 'claude';
/** Where a play's voices become a Rekord project: REKORD_PROJECTS_DIR (set by the application), else Rekord's folder from the settings. */
const rekordProjectsDir = () => path.resolve(expandHome(process.env.REKORD_PROJECTS_DIR || resolveFolders(readSettings().settings).rekordProjects));

if (!hasHost()) log.warn('started without the Ensemble application; Open…, the pop-out window and the Claude Code check are unavailable');

// ---- SSE ----
const clients = new Set();
function broadcast(event) {
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of clients) res.write(data);
}

let chat = null;
const store = new ScriptStore({ scriptsDir: SCRIPTS, isBusy: () => (chat?.busy ? 'The script agent is working; stop it first' : null) });
const host = { hasHost, callHost };
const fish = createFish({
  readKey: () => readFishKey(),
  readModel: () => {
    const r = readSettings();
    if (r.error) log.error('settings unreadable; Fish Audio uses its default model', { error: r.error });
    return r.settings.fishModel;
  },
});

/** Opens a new Rekord project in the Rekord tab, or says why it stays where it was written. */
async function openRekord(id, dir) {
  if (!hasHost()) return { opened: false, reason: `Saved in ${dir}. Open it from Rekord.` };
  const r = await callHost('open-rekord-project', { id }, { timeoutMs: 0 });
  if (r?.ok === true && r.cancelled !== true) return { opened: true };
  if (r?.ok === true) return { opened: false, reason: `Rekord kept the project it had open. ${path.basename(dir)} is in its project list.` };
  log.warn('Rekord did not open the new project', { id, code: r?.code, reason: r?.reason });
  return { opened: false, reason: `${r?.reason ?? 'Rekord did not open it.'} It is saved in ${dir}.` };
}

const job = new VoicesJob({
  fish,
  convert: (input, output, o) => convertToSample(input, output, o),
  cacheDir: path.join(DATA, 'voices'),
  projectsDir: rekordProjectsDir,
  open: openRekord,
  broadcast,
});

function broadcastState() {
  const st = store.state();
  broadcast({ type: 'state', ...st, agentBusy: Boolean(chat?.busy) });
  return st;
}

/** Every window gets the new text; the one that wrote it (`origin`) knows it already. */
function docChanged(origin, extra = {}) {
  const st = store.state();
  broadcast({ type: 'doc', key: st.key, rev: st.docRev, text: store.text(), origin, ...extra });
  broadcastState();
}

store.onSwitch((p) => broadcast({ type: 'switched', key: p.key, name: p.name, rev: store.rev }));

/** Whether Claude Code can run a turn now, as the application's launch check sees it. */
async function claudeStatus() {
  if (!hasHost()) return { ok: true };
  try {
    const s = await callHost('claude-status', {}, { timeoutMs: 10_000 });
    if (!s.installed) return { ok: false, reason: 'Claude Code is not installed. Home shows how to install it.' };
    if (!s.signedIn) return { ok: false, reason: 'Claude Code is not signed in. Sign in from Home.' };
    return { ok: true };
  } catch (err) {
    // The run itself reports a missing or signed-out CLI; a slow answer must not block the chat.
    log.warn('could not ask the application about Claude Code; trying the turn anyway', { err, code: err.code });
    return { ok: true };
  }
}

chat = new Chat({
  store,
  agentDir: path.join(DATA, 'agent'),
  broadcast,
  docChanged,
  claudeStatus,
  claudeBin: CLAUDE_BIN,
  blocked: () => (job.running ? 'Voices are being made; wait for them or stop them first.' : null),
});

// ---- helpers ----
function send(res, status, body, headers = {}) {
  if (body instanceof Raw) {
    res.writeHead(status, { 'Content-Type': body.type, 'Content-Length': body.body.length, ...headers });
    return res.end(body.body);
  }
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(status, { 'Content-Type': isJson ? 'application/json' : 'text/plain', ...headers });
  res.end(isJson ? JSON.stringify(body) : body);
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', ...IMAGE_MIME };

function serveFile(res, full) {
  fs.stat(full, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-cache' });
    fs.createReadStream(full)
      .on('error', (e) => {
        log.error('stream failed while serving a file', { err: e, full });
        res.destroy();
      })
      .pipe(res);
  });
}

function safeJoin(dir, name) {
  const full = path.resolve(dir, name);
  return full.startsWith(dir + path.sep) ? full : null;
}

const needsHost = (what) => Object.assign(new Error(`${what} needs the Ensemble application`), { status: 501 });

/** A project change answers with the new state; every window is told by the switch event. */
const switching = (fn) => async (req) => {
  const out = await fn(req);
  broadcastState();
  return out;
};

const nameOf = async (req) => (await readJson(req)).name;

// ---- routes ----
/** Besides the instructions: the names skills answer to (for flagging unknown /names in the dialog) and the /names in the text that match none. */
function withSkills(info) {
  const sources = skillSources();
  const skills = listSkills(sources);
  return { ...info, skillsDirs: describeSources(sources), skills: skills.map((s) => ({ name: s.name, aliases: s.aliases })), unknownSkills: findSkillRefs(info.text, skills).unknown };
}

/** A voices job's latest progress while one runs, for a window that connects or reloads during it. */
const voicesJob = () => (job.running ? job.last : null);

const routes = {
  'GET /api/status': () => ({ ...store.state(), agentBusy: Boolean(chat.busy), voicesJob: voicesJob(), scriptsDir: SCRIPTS, canPickFile: hasHost(), canPopOut: hasHost() }),

  'GET /api/script': () => store.load(),
  'PUT /api/script': async (req) => {
    const { key, text, rev, client } = await readJson(req);
    const st = store.write(key ?? '', text, rev);
    docChanged(typeof client === 'string' ? client.slice(0, 40) : 'page');
    return st;
  },

  'GET /api/scripts': () => {
    const st = store.state();
    return { current: st.untitled ? null : st.name, untitled: st.untitled, dirty: st.dirty, scripts: store.list() };
  },
  'POST /api/scripts/new': switching(() => store.newScript()),
  'POST /api/scripts/open': switching(async (req) => store.open(await nameOf(req))),
  'POST /api/scripts/save': switching(() => store.save()),
  'POST /api/scripts/save-as': switching(async (req) => store.saveAs(await nameOf(req))),
  'POST /api/scripts/discard': switching(() => store.discard()),
  // The application's file chooser, started in the scripts folder. The user may delete files there,
  // the open script included.
  'POST /api/scripts/browse': async () => {
    if (!hasHost()) throw needsHost('Opening a script');
    store.guard();
    let picked;
    try {
      // No timeout: the dialog stays open for as long as the user takes.
      picked = await callHost('pick-file', { start: SCRIPTS, title: 'Open script', extensions: ['md'] }, { timeoutMs: 0 });
    } catch (err) {
      log.warn('the file chooser failed', { err, code: err.code });
      throw Object.assign(new Error(`the file chooser could not be opened: ${err.message}`), { status: 502 });
    } finally {
      if (!store.ensureCurrentExists()) broadcastState();
    }
    const state = store.state();
    if (!picked?.file) return { cancelled: true, state };
    const name = store.resolvePicked(picked.file);
    log.info('script chosen in the file chooser', { name });
    return { name, state };
  },

  'GET /api/chat': () => chat.view(),
  'POST /api/chat/send': async (req) => {
    const { key, rev, message, where, images } = await readJson(req);
    const out = await chat.send({ key: key ?? '', rev, message, where, images });
    broadcastState();
    return out;
  },
  // One image of a message that is about to be sent, as the bytes of the file. The answer is the
  // name the message then lists in `images`.
  'POST /api/chat/images': async (req) => ({ name: chat.images.save(await readBytes(req, MAX_IMAGE_BYTES)) }),
  'POST /api/chat/stop': () => chat.stop(),
  'POST /api/chat/undo': async (req) => chat.step((await readJson(req)).editId, 'undo'),
  'POST /api/chat/redo': async (req) => chat.step((await readJson(req)).editId, 'redo'),
  'POST /api/chat/clear': () => chat.clear(),

  // The standing instructions of the active profile, with the profiles to import from when empty.
  'GET /api/instructions': () => withSkills(readInstructions()),
  'PUT /api/instructions': async (req) => {
    const { profile, text } = await readJson(req);
    return withSkills(writeInstructions(profile, text));
  },
  'GET /api/instructions/import': (req, url) => importInstructions(url.searchParams.get('profile')),

  'POST /api/popout': async () => {
    if (!hasHost()) throw needsHost('The pop-out window');
    return callHost('scribe-popout', {}, { timeoutMs: 15_000 });
  },
  'POST /api/popout/on-top': async (req) => {
    if (!hasHost()) throw needsHost('The pop-out window');
    return callHost('scribe-popout-on-top', { on: (await readJson(req)).on === true }, { timeoutMs: 5_000 });
  },

  'POST /api/log': async (req) => {
    const entry = await readJson(req);
    const lvl = ['debug', 'info', 'warn', 'error'].includes(entry.level) ? entry.level : 'info';
    logger(`client:${String(entry.context || 'ui').slice(0, 40)}`)[lvl](String(entry.message || '').slice(0, 2000), { error: entry.error, stack: entry.stack, data: entry.data });
    return { ok: true };
  },

  ...stageplayRoutes({ store, chat, fish, job, host, keyStatus: () => fishKeyStatus(), broadcast, broadcastState }),
};
const findRoute = compileRoutes(routes);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}`);
  const reqId = crypto.randomUUID().slice(0, 8);
  const t0 = Date.now();

  if (req.method === 'GET' && url.pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify({ type: 'hello', ...store.state(), agentBusy: Boolean(chat.busy), voicesJob: voicesJob() })}\n\n`);
    clients.add(res);
    log.info('window connected', { windows: clients.size });
    req.on('close', () => {
      clients.delete(res);
      log.info('window disconnected', { windows: clients.size });
    });
    return;
  }

  const route = findRoute(req.method, url.pathname);
  if (route) {
    try {
      const result = await route.handler(req, url, route.params);
      send(res, 200, result ?? null);
      const ms = Date.now() - t0;
      (ms > 1000 ? log.info : log.debug)('request ok', { reqId, method: req.method, path: url.pathname, ms });
    } catch (err) {
      const status = err.status || 500;
      log[status >= 500 ? 'error' : 'warn']('request failed', { reqId, method: req.method, path: url.pathname, status, err });
      send(res, status, { error: err.message, ...(err.detail ?? {}) });
    }
    return;
  }

  // An image attached to a chat message, by the name the message lists.
  if (req.method === 'GET' && url.pathname.startsWith('/api/chat/images/')) {
    const full = chat.images.file(decodeURIComponent(url.pathname.slice('/api/chat/images/'.length)));
    if (full) return serveFile(res, full);
    log.warn('an attached image that is asked for is not stored', { reqId, path: url.pathname });
    return send(res, 404, 'not found');
  }

  // The application's shared theme (tokens and fonts), from its package beside this one.
  if (req.method === 'GET' && url.pathname.startsWith('/theme/')) {
    const full = safeJoin(THEME, decodeURIComponent(url.pathname.slice('/theme/'.length)));
    return full ? serveFile(res, full) : send(res, 400, 'bad path');
  }
  if (req.method === 'GET') {
    const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
    const full = safeJoin(PUBLIC, rel);
    return full ? serveFile(res, full) : send(res, 400, 'bad path');
  }
  send(res, 404, 'not found');
});

lockServer(server, { hosts: hostsFor(PORT, process.env.SCRIBE_HOSTS), token: TOKEN, log: (level, message, extra) => logger('lock')[level](message, extra) });

server.on('error', (err) => {
  log.error('http server error', { err, port: PORT });
  process.exit(1);
});
server.listen(PORT, HOST, () => log.info('scribe listening', { url: `http://${HOST}:${PORT}`, scriptsDir: SCRIPTS, dataDir: DATA, rekordProjectsDir: rekordProjectsDir(), fishKey: fishKeyStatus().set, skillsDirs: describeSources(skillSources()), skills: listSkills().length, open: store.current.name }));

async function shutdown(signal) {
  log.info('shutting down', { signal });
  try {
    await chat.shutdown();
    await stopAllAgents();
  } catch (err) {
    log.error('error while stopping the agent', { err });
  }
  if (job.running) {
    // A stopped job writes nothing; give it a moment to say so to the windows.
    const done = job.current.done;
    job.stop();
    await Promise.race([done, new Promise((r) => setTimeout(r, 3000))]);
  }
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
  log.error('uncaught exception', { err });
  void stopAllAgents().finally(() => process.exit(1));
});
process.on('unhandledRejection', (err) => log.error('unhandled promise rejection', { err }));
