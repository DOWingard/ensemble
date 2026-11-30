// Where the browser engines run: a page of the shared render browser, opened on a small HTTP
// listener of its own inside the Studio process (loopback, a random port, Host and Origin checked).
// The origin holds nothing but the static host page, the engine library and the one job a page was
// opened for, so code running there has nothing to reach: a strict content policy limits it to its
// own origin, job ids are 128 random bits, and the page is closed when the job ends for any reason.
import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import http, {type IncomingMessage, type ServerResponse} from 'node:http';
import {createRequire} from 'node:module';
import path from 'node:path';
import {hostsFor, lockServer} from '@ensemble/lock';
import {CONFIG} from '../../config';
import {log} from '../../log';
import {getBrowser, isBrowserFailure} from '../../render/browser';
import {SfxError} from './sandbox';

const PAGE_DIR = path.join(CONFIG.studioDir, 'server', 'sfx', 'page');
const ERROR_CAP = 16 * 1024;
const GOTO_TIMEOUT_MS = 15_000;
const BROWSER_TROUBLE_MS = 10 * 60_000;

const CSP = "default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; connect-src 'self'; media-src blob: data:";

const require = createRequire(import.meta.url);
const toneRoot = (() => {
  try {
    return path.dirname(require.resolve('tone/package.json'));
  } catch (e) {
    log('warn', 'sfx:page', 'the tone package cannot be found; the tone engine is unavailable', {}, e);
    return null;
  }
})();

/** The Tone.js release this installation carries, or null. */
export const TONE_VERSION: string | null = (() => {
  if (!toneRoot) return null;
  try {
    return (JSON.parse(fs.readFileSync(path.join(toneRoot, 'package.json'), 'utf8')) as {version: string}).version;
  } catch (e) {
    log('warn', 'sfx:page', 'the tone package manifest is unreadable', {root: toneRoot}, e);
    return null;
  }
})();

type PageLike = {goto: (o: {url: string; timeout: number}) => Promise<unknown>; close: () => Promise<void>};
type BrowserLike = {newPage: (o: {context: () => null; logLevel: 'error'; indent: false; pageIndex: number; onBrowserLog: null; onLog: () => undefined}) => Promise<PageLike>};

/** Replaced by tests: the browser pages are opened in, and where the engine files are. */
export const pageDeps = {
  browser: async (): Promise<BrowserLike> => (await getBrowser()) as unknown as BrowserLike,
  toneFile: (): string | null => {
    const f = toneRoot ? path.join(toneRoot, 'build', 'Tone.js') : null;
    return f && fs.existsSync(f) ? f : null;
  },
  /** Largest result body accepted (70 MiB: three minutes of stereo float samples, with room). */
  resultCapBytes: 70 * 1024 * 1024,
};

export type PageJob = {engine: 'tone' | 'csound'; code: string; durationSec: number; channels: 1 | 2; seed: number};
export type PageRun = {pcm: Float32Array; frames: number; channels: 1 | 2; userAgent: string};

type Pending = {job: PageJob; resolve: (r: PageRun) => void; reject: (e: Error) => void};
const pending = new Map<string, Pending>();

let server: http.Server | null = null;
let listening: Promise<number> | null = null;
let trouble: {at: number; reason: string} | null = null;

/** Why the render browser cannot run engine pages, when it failed to start recently; else null. */
export const browserTrouble = (): string | null => (trouble && Date.now() - trouble.at < BROWSER_TROUBLE_MS ? trouble.reason : null);

const send = (res: ServerResponse, status: number, body: string | Buffer, type = 'text/plain; charset=utf-8') => {
  res.writeHead(status, {'Content-Type': type, 'Content-Length': Buffer.byteLength(body), 'Content-Security-Policy': CSP, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'});
  res.end(body);
};

class TooLarge extends Error {}

const readBody = (req: IncomingMessage, limit: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      reject(new TooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      if (over) return;
      size += c.length;
      if (size > limit) {
        over = true;
        reject(new TooLarge());
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!over) resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });

const serveFile = (res: ServerResponse, file: string | null, type: string) => {
  if (!file) return send(res, 404, 'not found');
  fs.readFile(file, (err, data) => {
    if (err) {
      log('error', 'sfx:page', 'an engine page file could not be read', {file}, err);
      send(res, 500, 'unreadable');
      return;
    }
    send(res, 200, data, type);
  });
};

const settle = (id: string): Pending | null => {
  const p = pending.get(id) ?? null;
  if (p) pending.delete(id);
  return p;
};

const onRequest = async (req: IncomingMessage, res: ServerResponse) => {
  const url = (req.url ?? '/').split('?')[0];
  const [, route, id] = /^\/(job|result|error)\/([0-9a-f]{32})$/.exec(url) ?? [];
  try {
    if (req.method === 'GET' && url === '/host.html') return serveFile(res, path.join(PAGE_DIR, 'host.html'), 'text/html; charset=utf-8');
    if (req.method === 'GET' && url === '/host.js') return serveFile(res, path.join(PAGE_DIR, 'host.js'), 'text/javascript; charset=utf-8');
    if (req.method === 'GET' && url === '/tone.js') return serveFile(res, pageDeps.toneFile(), 'text/javascript; charset=utf-8');
    if (!route) return send(res, 404, 'not found');
    if (route === 'job' ? req.method !== 'GET' : req.method !== 'POST') return send(res, 405, 'method not allowed');
    const p = pending.get(id);
    if (!p) {
      log('warn', 'sfx:page', 'request for an unknown sound job', {route, method: req.method});
      return send(res, 404, 'unknown job');
    }
    if (route === 'job') {
      log('debug', 'sfx:page', 'job served', {engine: p.job.engine});
      return send(res, 200, JSON.stringify({...p.job, sampleRate: 48000}), 'application/json');
    }
    if (route === 'error') {
      const body = await readBody(req, ERROR_CAP);
      let message = 'the page failed';
      let line: number | null = null;
      try {
        const e = JSON.parse(body.toString('utf8')) as {message?: unknown; line?: unknown};
        if (typeof e.message === 'string' && e.message) message = e.message.slice(0, 2000);
        if (typeof e.line === 'number' && Number.isInteger(e.line) && e.line > 0) line = e.line;
      } catch (err) {
        log('warn', 'sfx:page', 'an engine page reported an error that is not JSON', {bytes: body.length}, err);
      }
      send(res, 204, '');
      settle(id)?.reject(new SfxError('engine-error', `${message}${line ? ` (line ${line})` : ''}`, line ? {line} : {}));
      return;
    }
    const body = await readBody(req, pageDeps.resultCapBytes);
    const frames = Number(req.headers['x-frames']);
    const channels = Number(req.headers['x-channels']);
    if (!Number.isInteger(frames) || frames < 0 || !(channels === 1 || channels === 2) || body.length !== frames * channels * 4) {
      log('warn', 'sfx:page', 'an engine page posted a malformed result', {frames, channels, bytes: body.length});
      send(res, 400, 'malformed result');
      settle(id)?.reject(new SfxError('bad-output', `the page posted ${body.length} bytes for ${frames} frames of ${channels} channels`, {frames: Number.isFinite(frames) ? frames : 0, expected: Math.round(p.job.durationSec * 48000)}));
      return;
    }
    const pcm = new Float32Array(frames * channels);
    new Uint8Array(pcm.buffer).set(body);
    log('debug', 'sfx:page', 'result received', {engine: p.job.engine, frames, channels});
    send(res, 204, '');
    settle(id)?.resolve({pcm, frames, channels, userAgent: String(req.headers['x-ua'] ?? '')});
  } catch (e) {
    if (e instanceof TooLarge) {
      log('warn', 'sfx:page', 'an engine page posted more than allowed', {route, cap: route === 'error' ? ERROR_CAP : pageDeps.resultCapBytes});
      send(res, 413, 'too large');
      settle(id)?.reject(new SfxError('bad-output', 'the sound is larger than a page may return', {frames: 0, expected: 0}));
      return;
    }
    log('error', 'sfx:page', 'an engine page request failed', {route, method: req.method}, e);
    if (!res.headersSent) send(res, 500, 'failed');
  }
};

/** Starts the listener when it is not running; resolves with its port. */
export const ensurePageHost = (): Promise<number> => {
  if (listening) return listening;
  const hosts = new Set<string>();
  const s = http.createServer((req, res) => void onRequest(req, res));
  // No token on this origin: it holds nothing worth taking, and the page could not send one.
  lockServer(s, {hosts, token: null, log: (level, message, extra) => log(message.startsWith('server lock:') ? 'debug' : level, 'sfx:page', message, extra)});
  server = s;
  listening = new Promise<number>((resolve, reject) => {
    s.once('error', (e) => {
      log('error', 'sfx:page', 'the engine page listener failed', {}, e);
      server = null;
      listening = null;
      reject(new SfxError('engine-error', 'the engine page could not be served'));
    });
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as {port: number}).port;
      for (const h of hostsFor(port)) hosts.add(h);
      log('info', 'sfx:page', 'engine page listener started', {port});
      resolve(port);
    });
  });
  return listening;
};

/**
 * Runs one job in a fresh page: opens it on the job's address, waits for the page to post the
 * samples or an error, and closes it. `timeout` when `wallMs` passes, `cancelled` on `signal`,
 * `engine-error` with `retry: true` when the browser itself failed.
 */
export const runInPage = async (job: PageJob, o: {wallMs: number; signal?: AbortSignal}): Promise<PageRun> => {
  if (o.signal?.aborted) throw new SfxError('cancelled', 'the render was cancelled');
  const port = await ensurePageHost();
  const id = randomBytes(16).toString('hex');
  const result = new Promise<PageRun>((resolve, reject) => pending.set(id, {job, resolve, reject}));
  result.catch(() => undefined);
  let page: PageLike | null = null;
  let timer: NodeJS.Timeout | null = null;
  let onAbort: (() => void) | null = null;
  const stopped = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SfxError('timeout', `the code ran longer than ${Math.round(o.wallMs / 1000)} s and was stopped`, {limitSec: Math.round(o.wallMs / 1000)})), o.wallMs);
    onAbort = () => reject(new SfxError('cancelled', 'the render was cancelled'));
    o.signal?.addEventListener('abort', onAbort, {once: true});
  });
  stopped.catch(() => undefined);
  try {
    let browser: BrowserLike;
    try {
      browser = await pageDeps.browser();
      trouble = null;
    } catch (e) {
      const reason = `the render browser could not start: ${(e as Error)?.message ?? String(e)}`.slice(0, 300);
      trouble = {at: Date.now(), reason};
      log('error', 'sfx:page', 'the render browser could not start for a sound job', {engine: job.engine}, e);
      throw new SfxError('engine-error', reason, {retry: true});
    }
    page = await browser.newPage({context: () => null, logLevel: 'error', indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => undefined});
    await Promise.race([page.goto({url: `http://127.0.0.1:${port}/host.html#${id}`, timeout: GOTO_TIMEOUT_MS}), stopped]);
    return await Promise.race([result, stopped]);
  } catch (e) {
    if (e instanceof SfxError) {
      if (e.code === 'timeout' || e.code === 'cancelled') log(e.code === 'timeout' ? 'warn' : 'info', 'sfx:page', e.code === 'timeout' ? 'a sound page ran out of time; closing it' : 'a sound page was cancelled; closing it', {engine: job.engine, wallMs: o.wallMs});
      throw e;
    }
    if (isBrowserFailure(e)) {
      log('error', 'sfx:page', 'the render browser failed during a sound job', {engine: job.engine}, e);
      throw new SfxError('engine-error', `the render browser failed: ${(e as Error).message}`, {retry: true});
    }
    log('error', 'sfx:page', 'a sound page could not be run', {engine: job.engine}, e);
    throw new SfxError('engine-error', `the engine page failed: ${(e as Error)?.message ?? String(e)}`);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) o.signal?.removeEventListener('abort', onAbort);
    pending.delete(id);
    if (page) {
      try {
        await page.close();
      } catch (e) {
        log('warn', 'sfx:page', 'a sound page could not be closed', {engine: job.engine}, e);
      }
    }
  }
};

/** Shutdown: fails the jobs that wait and closes the listener. */
export const stopPageHost = async (): Promise<void> => {
  for (const id of [...pending.keys()]) settle(id)?.reject(new SfxError('cancelled', 'the Studio is shutting down'));
  const s = server;
  server = null;
  listening = null;
  if (!s) return;
  await new Promise<void>((resolve) => {
    s.close(() => resolve());
    s.closeAllConnections();
  });
  log('info', 'sfx:page', 'engine page listener stopped');
};

/** Jobs waiting for their page now, for tests. */
export const pendingPageJobs = () => pending.size;
