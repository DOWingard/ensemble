// rekord HTTP server: serves the UI, the open project's samples and arrangement, project
// management, the sample store (import, folders, moves, deletes), live input/recording events
// (SSE), export writes and the hand-off to Studio. Binds to localhost only, and answers only its
// own page: every request passes the server lock (host, origin and, when REKORD_TOKEN is set, the
// token).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { callHost, hasHost } from '@ensemble/bridge';
import { hostsFor, lockServer } from '@ensemble/lock';
import { readSettings, resolveFolders } from '@ensemble/settings';
import { defaultExportPath, resolveExportTarget, writeExport } from './exportFolder.js';
import { logger } from './log.js';
import { InputCapture, listSources } from './capture.js';
import { ProjectStore, projectPaths } from './projects.js';
import { SampleIndex, receiveImport, repairTakes, checkPath, sampleAbs } from './samples.js';
import { createHandoff } from './handoff.js';
import { fileManagerName } from './fileManager.js';
import { samplePathProblem } from '../public/js/format.js';

const log = logger('server');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const THEME = path.join(ROOT, '..', 'theme');
// The audio effects shared with Studio, served to the page at /fx/ from their package beside this one.
const FX = path.join(ROOT, '..', 'fx', 'src');
const PROJECTS = path.resolve(expandHome(process.env.REKORD_PROJECTS_DIR || path.join(ROOT, 'projects')));
const PORT = Number(process.env.REKORD_PORT || 5180);
const HOST = '127.0.0.1';
if (!Number.isInteger(PORT) || PORT <= 0 || PORT > 65535) {
  log.error('invalid REKORD_PORT', { value: process.env.REKORD_PORT });
  process.exit(1);
}
// Per-launch request token from the application; unset when rekord is started on its own.
const TOKEN = process.env.REKORD_TOKEN || null;

// ---- startup checks: capture depends on these binaries; fail fast if absent ----
// PATH is searched here, not by the `which` program: a minimal system may not have one, and its
// absence would be reported as the audio tools missing.
const onPath = (bin) =>
  (process.env.PATH || '').split(path.delimiter).some((dir) => {
    if (!dir) return false;
    try {
      fs.accessSync(path.join(dir, bin), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
for (const bin of ['parec', 'pactl']) {
  if (onPath(bin)) continue;
  log.error('required binary not found on PATH', { bin, path: process.env.PATH, hint: 'install pulseaudio-utils / libpulse (works with PipeWire)' });
  process.exit(1);
}
if (!fs.existsSync(path.join(FX, 'chain.js'))) {
  log.error('the effects package is missing', { dir: FX });
  process.exit(1);
}
// The folder chooser is the application's native dialog; on its own, rekord has none.
const canPickDir = hasHost();
if (!canPickDir) log.warn('started without the Ensemble application; the export folder must be typed');
// Switching projects mid-take would split one recording across two folders, and a save or a
// discard mid-take would have to decide about a take that is still being written.
const projects = new ProjectStore({ projectsDir: PROJECTS, isBusy: () => (capture?.rec ? 'Stop recording first' : null) });
const cur = () => projects.current;

// Takes cut short by a crash get their header sizes fixed before anything reads them.
for (const dir of new Set([...projects.list().map((p) => projectPaths(PROJECTS, p.name).samples), cur().samples])) {
  const n = repairTakes(dir);
  if (n) log.info('repaired takes cut short by a crash', { dir, files: n });
}
const FILE_MANAGER = fileManagerName();
const sampleIndex = new SampleIndex();
const handoff = createHandoff({ callHost, hasHost, store: projects, log: logger('handoff') });

// ---- SSE ----
const sseClients = new Set();
function broadcast(event) {
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of sseClients) res.write(data);
}

const capture = new InputCapture({ samplesDir: cur().samples, broadcast });

// Tell the page when the open project's sample tree changes: new takes, imports, copies from
// outside. The watch covers sub-folders; if it fails it is re-armed a few times, after which the
// broadcasts of the sample routes are what keeps the sidebar current.
const WATCH_REARMS = 3;
let watcher = null;
let watchTimer = null;
let rearmTimer = null;
function watchSamples(dir, attempt = 0) {
  watcher?.close();
  watcher = null;
  clearTimeout(rearmTimer);
  const changed = (_event, filename) => {
    // Dot entries are the store's own (uploads in progress, the trash lives outside samples/).
    if (typeof filename === 'string' && filename.split(path.sep).some((s) => s.startsWith('.'))) return;
    clearTimeout(watchTimer);
    watchTimer = setTimeout(() => broadcast({ type: 'samples-changed' }), 300);
  };
  const rearm = (err) => {
    watcher?.close();
    watcher = null;
    if (dir !== cur().samples) return;
    if (attempt >= WATCH_REARMS) {
      log.info('gave up watching the samples folder; the sidebar refreshes after each change made here', { dir, attempts: attempt });
      return;
    }
    log.warn('the samples folder watch failed; trying again', { err, dir, attempt: attempt + 1 });
    rearmTimer = setTimeout(() => dir === cur().samples && watchSamples(dir, attempt + 1), 1000);
  };
  try {
    watcher = fs.watch(dir, { recursive: true }, changed);
    watcher.on('error', rearm);
  } catch (err) {
    rearm(err);
  }
}
watchSamples(cur().samples);
projects.onSwitch((p) => {
  capture.samplesDir = p.samples;
  watchSamples(p.samples);
  broadcast({ type: 'project-changed', name: p.name, id: projects.idOf(p), untitled: p.untitled, rev: projects.rev });
});

/** Tells the page whether the open project has unsaved changes, after anything here that can change that. */
function broadcastState() {
  const st = projects.state();
  broadcast({ type: 'project-state', name: st.name, id: st.id, untitled: st.untitled, dirty: st.dirty, unsavedSamples: st.unsavedSamples });
  return st;
}

/** After a change to the sample tree: the sidebar and the unsaved state. */
function samplesChanged() {
  broadcast({ type: 'samples-changed' });
  broadcastState();
}

// ---- helpers ----
function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(status, { 'Content-Type': isJson ? 'application/json' : 'text/plain', ...headers });
  res.end(isJson ? JSON.stringify(body) : body);
}

function readBody(req, limit = 4 * 1024 ** 3) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req, 16 * 1024 * 1024);
  try {
    return buf.length ? JSON.parse(buf.toString('utf8')) : {};
  } catch (err) {
    throw Object.assign(new Error('invalid JSON body'), { status: 400, cause: err });
  }
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.wav': 'audio/wav', '.woff2': 'font/woff2', '.json': 'application/json' };

function serveFile(res, full) {
  fs.stat(full, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'not found');
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(full)
      .on('error', (e) => {
        log.error('stream failed while serving file', { err: e, full });
        res.destroy();
      })
      .pipe(res);
  });
}

/** Resolve `name` inside `dir`, rejecting traversal. */
function safeJoin(dir, name) {
  const full = path.resolve(dir, name);
  if (!full.startsWith(dir + path.sep)) return null;
  return full;
}

/**
 * The file a `/samples/<path>` URL names: each segment URI-decoded, the whole a valid sample path
 * (so no dot entries, no `..`), and its real location inside the samples folder (no links out).
 * Null when it is none of that.
 */
function sampleFileOf(rawPath) {
  let segs;
  try {
    segs = rawPath.split('/').map(decodeURIComponent);
  } catch {
    return null;
  }
  if (segs.some((s) => /[/\\]/.test(s))) return null;
  const rel = segs.join('/');
  if (samplePathProblem(rel, { kind: 'file' }) !== null) return null;
  const root = cur().samples;
  const full = sampleAbs(root, rel);
  try {
    const real = fs.realpathSync(full);
    if (!real.startsWith(fs.realpathSync(root) + path.sep)) return null;
  } catch {
    return full; // missing: serveFile answers 404
  }
  return full;
}

function expandHome(p) {
  return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
}

/** Show a file selected in the desktop's file manager, through the application. */
async function reveal(target) {
  try {
    // The application refuses anything outside the workspace and the export folders.
    await callHost('reveal', { path: target });
  } catch (err) {
    log.warn('could not show the file in its folder', { err, code: err.code, target });
    throw Object.assign(new Error(err.code === 'no-host' ? 'showing a file needs the Ensemble application' : err.message), { status: err.code === 'no-host' ? 501 : 409 });
  }
  return { ok: true };
}

const httpError = (status, message, code) => Object.assign(new Error(message), { status, ...(code ? { detail: { code } } : {}) });
const keyOf = (url) => url.searchParams.get('project');

// ---- routes ----
const routes = {
  'GET /api/status': () => {
    const st = projects.state();
    return { ...capture.status(), ...st, project: st.name, projectKey: st.key, projectsDir: PROJECTS, samplesDir: cur().samples, exportsDir: defaultExportPath(st.name), canPickDir, fileManager: FILE_MANAGER };
  },
  'GET /api/sources': () => listSources(),
  // Every folder and sample of the open project; the take being written is left out.
  'GET /api/samples': () => sampleIndex.list(cur().samples, { skip: new Set(capture.rec ? [capture.rec.file] : []) }),

  'POST /api/input': async (req) => {
    const { device, channels } = await readJson(req);
    if (typeof device !== 'string' || !device) throw Object.assign(new Error('device required'), { status: 400 });
    capture.setDevice(device, channels === 2 ? 2 : 1);
    return capture.status();
  },
  'POST /api/record/start': () => {
    projects.beforeTake();
    const started = capture.startRecording();
    try {
      projects.sampleAdded(started.file);
    } catch (err) {
      // The take is still recorded; it would only count as part of the last save.
      log.error('could not note the new take as unsaved', { err, file: started.file });
    }
    broadcastState();
    return started;
  },
  'POST /api/record/pause': () => capture.setPaused(true),
  'POST /api/record/resume': () => capture.setPaused(false),
  'POST /api/record/stop': () => {
    const result = capture.stopRecording();
    samplesChanged();
    return result;
  },

  // The saved projects, most recent first; the page shows the first few, Home its own number.
  'GET /api/projects': () => {
    const st = projects.state();
    return { current: st.untitled ? null : st.name, currentId: st.id, untitled: st.untitled, dirty: st.dirty, projects: projects.list() };
  },
  // The project with a stable id, for "Open in Rekord" from Studio. A malformed id is just unknown.
  'GET /api/projects/find': (_req, url) => {
    const found = projects.findById(url.searchParams.get('id'));
    if (!found) throw httpError(404, 'The Rekord project this audio came from no longer exists', 'no-such-project');
    return found;
  },
  // Each of these answers with the open project's state: {name, key, id, untitled, dirty, unsavedSamples, rev}.
  'POST /api/projects/new': () => {
    projects.newProject();
    return projects.state();
  },
  'POST /api/projects/open': async (req) => {
    const body = await readJson(req);
    if (body.id !== undefined) projects.openById(body.id);
    else projects.open(body.name);
    return projects.state();
  },
  'POST /api/projects/save': () => {
    projects.save();
    return broadcastState();
  },
  'POST /api/projects/save-as': async (req) => {
    await projects.saveAs((await readJson(req)).name);
    return broadcastState();
  },
  'POST /api/projects/discard': () => {
    projects.discard();
    broadcast({ type: 'samples-changed' });
    return broadcastState();
  },
  'POST /api/projects/rename': async (req) => {
    projects.rename((await readJson(req)).name);
    return projects.state();
  },
  // The application's folder chooser, started in the projects folder. The user may also delete
  // projects there, the open one included.
  'POST /api/projects/browse': async () => {
    if (!canPickDir) throw Object.assign(new Error('browsing for a project needs the Ensemble application'), { status: 501 });
    projects.guard();
    let picked;
    try {
      // No timeout: the dialog stays open for as long as the user takes.
      picked = await callHost('pick-dir', { start: PROJECTS, title: 'Open project' }, { timeoutMs: 0 });
    } catch (err) {
      log.warn('project chooser failed', { err, code: err.code });
      throw Object.assign(new Error(`the folder chooser could not be opened: ${err.message}`), { status: 502 });
    } finally {
      // Whatever came of the dialog: the open project may be gone now.
      projects.ensureCurrentExists();
    }
    const out = { ...projects.state() };
    if (!picked?.dir) return { cancelled: true, state: out };
    const name = projects.resolvePicked(picked.dir);
    log.info('project chosen in the folder chooser', { name, picked: picked.dir });
    return { name, state: out };
  },

  // The arrangement being worked on (the saved one when nothing was changed since).
  'GET /api/project': () => projects.load(),
  // `replace=foreign`: the user agreed to replace an arrangement in another format.
  'PUT /api/project': async (req, url) => ({
    ok: true,
    dirty: projects.writeWorking(keyOf(url) ?? '', await readJson(req), { replaceForeign: url.searchParams.get('replace') === 'foreign' }),
  }),

  // ---- the sample store of the open project; every change answers after the journal and disk agree ----
  'POST /api/samples/import': async (req, url) => {
    const dir = url.searchParams.get('dir') ?? '';
    const original = url.searchParams.get('name') ?? '';
    let ticket;
    try {
      ticket = projects.beginImport(keyOf(url), dir);
    } catch (err) {
      req.resume(); // the body is not wanted; let the connection finish cleanly
      throw err;
    }
    const t0 = performance.now();
    try {
      const got = await receiveImport(req, { samplesDir: ticket.p.samples });
      const file = projects.finishImport(ticket, got.tmp, original);
      const info = sampleIndex.info(sampleAbs(ticket.p.samples, file));
      const seconds = got.dataBytes / (got.channels * 3 * got.rate);
      log.info('import done', { file, bytes: got.bytes, seconds: Math.round(seconds * 1000) / 1000, ms: Math.round(performance.now() - t0) });
      samplesChanged();
      return { file, duration: info?.duration ?? seconds, channels: got.channels, rate: got.rate, bits: got.bits, size: got.bytes };
    } finally {
      projects.endImport(ticket);
    }
  },
  'POST /api/samples/mkdir': async (req, url) => {
    const { dir } = await readJson(req);
    const out = projects.mkdir(keyOf(url), dir);
    samplesChanged();
    return { dir: out };
  },
  'POST /api/samples/move': async (req, url) => {
    const { from, to } = await readJson(req);
    const out = projects.move(keyOf(url), from, to);
    samplesChanged();
    return out;
  },
  'POST /api/samples/trash': async (req, url) => {
    const out = projects.trash(keyOf(url), (await readJson(req)).path);
    samplesChanged();
    return out;
  },
  'POST /api/samples/restore': async (req, url) => {
    const out = projects.restore(keyOf(url), (await readJson(req)).token);
    samplesChanged();
    return out;
  },
  'POST /api/samples/purge': async (req, url) => {
    const purged = projects.purge(keyOf(url), (await readJson(req)).token);
    broadcastState();
    return { ok: true, purged };
  },
  // '' shows the samples folder itself.
  'POST /api/samples/reveal': async (req) => {
    const { path: rel } = await readJson(req);
    if (rel !== '') checkPath(rel, 'any');
    const full = sampleAbs(cur().samples, rel);
    if (!fs.existsSync(full)) throw httpError(404, `“${rel}” is not in this project's samples`, 'no-such-sample');
    return reveal(full);
  },

  // The open project's id and the Studio projects recorded as made from it.
  'GET /api/links': () => handoff.links(),

  'POST /api/pick-dir': async (req) => {
    if (!canPickDir) throw Object.assign(new Error('the folder chooser needs the Ensemble application'), { status: 501 });
    const { start } = await readJson(req);
    const from = start && fs.existsSync(expandHome(start)) ? expandHome(start) : resolveFolders(readSettings().settings).exports.audio.dir;
    try {
      // No timeout: the dialog stays open for as long as the user takes.
      const picked = await callHost('pick-dir', { start: from, title: 'Export to…' }, { timeoutMs: 0 });
      if (!picked?.dir) return { cancelled: true };
      return { dir: picked.dir };
    } catch (err) {
      log.warn('folder chooser failed', { err, code: err.code });
      throw Object.assign(new Error(`the folder chooser could not be opened: ${err.message}`), { status: 502 });
    }
  },

  // Asked before the client renders, so an unusable folder costs no rendering time.
  'POST /api/export/check': async (req) => {
    const { dir, useDefault } = await readJson(req);
    return resolveExportTarget({ project: cur().name, dir, useDefault: useDefault === true });
  },

  'POST /api/export': async (req, url) => {
    let name = (url.searchParams.get('name') || '').trim();
    if (!name || /[/\\\0]/.test(name) || name.startsWith('.')) throw Object.assign(new Error('invalid file name'), { status: 400 });
    if (!name.toLowerCase().endsWith('.wav')) name += '.wav';
    // Checked again on write: the folder may have gone while the client rendered.
    const target = await resolveExportTarget({ project: cur().name, dir: url.searchParams.get('dir'), useDefault: url.searchParams.get('useDefault') === '1', create: true });
    if (!target.ok) {
      req.resume(); // the body is not wanted; let the connection finish cleanly
      throw Object.assign(new Error(`The export folder cannot be used: ${target.reason}`), { status: 409, detail: { code: 'export-folder', folder: target.folder, reason: target.reason, custom: target.custom, isDefault: target.isDefault } });
    }
    const body = await readBody(req);
    if (body.length < 44 || body.toString('ascii', 0, 4) !== 'RIFF') throw Object.assign(new Error('body is not a WAV file'), { status: 400 });
    const written = writeExport(target.dir, name, body);
    log.info('export written', { target: written, bytes: body.length, defaultFolder: target.isDefault });
    return { path: written };
  },

  // The application's folder chooser for the audio export folder. The application validates the
  // choice and saves it (it is the only writer of the settings), or says why it was refused.
  'POST /api/export-folder/choose': async () => {
    if (!canPickDir) throw Object.assign(new Error('choosing a folder needs the Ensemble application'), { status: 501 });
    try {
      const out = await callHost('choose-export-folder', { kind: 'audio' }, { timeoutMs: 0 });
      log.info('export folder chooser closed', { result: out });
      return { ...out, exportsDir: defaultExportPath(cur().name) };
    } catch (err) {
      log.error('export folder chooser failed', { err, code: err.code });
      throw Object.assign(new Error(`the folder chooser could not be opened: ${err.message}`), { status: 502 });
    }
  },

  // Shows a Studio project made from this recording, in the Studio tab.
  'POST /api/studio/open': async (req) => handoff.openStudio((await readJson(req)).id),
  // Whether an export can go to Studio now, and which Studio projects were made from this one.
  'GET /api/handoff/status': () => handoff.status(),
  // Sends a WAV this server exported to Studio: a new project, or with `target` the new voiceover
  // of an existing one.
  'POST /api/handoff': async (req) => handoff.send(await readJson(req)),

  'POST /api/reveal': async (req) => {
    const { path: target } = await readJson(req);
    if (typeof target !== 'string' || !path.isAbsolute(target)) throw Object.assign(new Error('an absolute path is required'), { status: 400 });
    return reveal(target);
  },

  'POST /api/log': async (req) => {
    const entry = await readJson(req);
    const lvl = ['debug', 'info', 'warn', 'error'].includes(entry.level) ? entry.level : 'info';
    logger(`client:${String(entry.context || 'ui').slice(0, 40)}`)[lvl](String(entry.message || '').slice(0, 2000), {
      error: entry.error,
      stack: entry.stack,
      data: entry.data,
    });
    return { ok: true };
  },
};

const server = http.createServer(async (req, res) => {
  const reqId = crypto.randomUUID().slice(0, 8);
  // URL parsing would quietly resolve dot segments, encoded ones too ("/samples/%2e%2e/x" becomes
  // "/x"); a request that carries them is refused instead of being answered for another path.
  if (/(^|\/)(\.|%2e)(\.|%2e)?(\/|$)/i.test(req.url.split('?')[0])) {
    log.warn('refused a path with dot segments', { reqId, path: req.url.slice(0, 600) });
    req.resume();
    return send(res, 400, { error: 'bad path', code: 'bad-path' });
  }
  const url = new URL(req.url, `http://${HOST}`);
  const t0 = Date.now();

  if (req.method === 'GET' && url.pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify({ type: 'hello', ...capture.status() })}\n\n`);
    sseClients.add(res);
    capture.clientConnected();
    log.info('ui connected', { clients: sseClients.size });
    req.on('close', () => {
      sseClients.delete(res);
      capture.clientDisconnected();
      log.info('ui disconnected', { clients: sseClients.size });
    });
    return;
  }

  const handler = routes[`${req.method} ${url.pathname}`];
  if (handler) {
    try {
      const result = await handler(req, url);
      send(res, 200, result ?? null);
      const ms = Date.now() - t0;
      (ms > 1000 ? log.info : log.debug)('request ok', { reqId, method: req.method, path: url.pathname, ms });
    } catch (err) {
      const status = err.status || 500;
      log[status >= 500 ? 'error' : 'warn']('request failed', { reqId, method: req.method, path: url.pathname, status, code: err.detail?.code, err });
      // A refused upload may still be arriving: close rather than read the rest.
      send(res, status, { error: err.message, ...(err.detail ?? {}) }, status === 413 ? { Connection: 'close' } : {});
    }
    return;
  }

  if (req.method === 'GET' && url.pathname.startsWith('/samples/')) {
    const full = sampleFileOf(url.pathname.slice('/samples/'.length));
    if (!full) {
      log.warn('refused a sample URL', { reqId, path: url.pathname.slice(0, 600) });
      return send(res, 400, { error: 'bad sample path', code: 'bad-path' });
    }
    return serveFile(res, full);
  }
  // The application's shared theme (tokens and fonts), from its package beside this one.
  if (req.method === 'GET' && url.pathname.startsWith('/theme/')) {
    const full = safeJoin(THEME, decodeURIComponent(url.pathname.slice('/theme/'.length)));
    return full ? serveFile(res, full) : send(res, 400, 'bad path');
  }
  if (req.method === 'GET' && url.pathname.startsWith('/fx/')) {
    const full = safeJoin(FX, decodeURIComponent(url.pathname.slice('/fx/'.length)));
    return full ? serveFile(res, full) : send(res, 400, 'bad path');
  }
  if (req.method === 'GET') {
    let rel;
    try {
      rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
    } catch {
      return send(res, 400, 'bad path');
    }
    const full = safeJoin(PUBLIC, rel);
    return full ? serveFile(res, full) : send(res, 400, 'bad path');
  }
  send(res, 404, 'not found');
});

lockServer(server, { hosts: hostsFor(PORT, process.env.REKORD_HOSTS), token: TOKEN, log: (level, message, extra) => logger('lock')[level](message, extra) });

server.on('error', (err) => {
  log.error('http server error', { err, port: PORT });
  process.exit(1);
});
server.listen(PORT, HOST, () => log.info('rekord listening', { url: `http://${HOST}:${PORT}`, project: cur().name, projectsDir: PROJECTS }));

function shutdown(signal) {
  log.info('shutting down', { signal });
  try {
    capture.shutdown();
  } catch (err) {
    log.error('error during capture shutdown', { err });
  }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
  log.error('uncaught exception', { err });
  try {
    capture.shutdown();
  } finally {
    process.exit(1);
  }
});
