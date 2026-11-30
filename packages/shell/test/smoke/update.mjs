// The update path, end to end, without a release host: a packaged older version is run against a
// web server on this machine that offers a newer one. Four launches:
//
//   announce   the newer version is offered, fetched only on request, and installed on quit
//   relaunch   the same file path now runs the newer version
//   offline    the server is down: nothing shown, a warning logged, the application works
//   mismatch   the offered file does not match its published checksum: refused, older version kept
//
// Both versions must have been built with ENSEMBLE_UPDATE_URL=http://127.0.0.1:<port>/.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

/** @typedef {(level: 'debug' | 'info' | 'warn' | 'error', context: string, message: string, fields?: Record<string, unknown>, error?: unknown) => void} Log */

const sha256File = (/** @type {string} */ file) =>
  new Promise((resolve, reject) => {
    const h = createHash('sha256');
    fs.createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });

/** `bytes=a-b, c-d` as inclusive ranges within `size`, or null when the header is absent or unusable. */
export const parseRanges = (/** @type {string | undefined} */ header, /** @type {number} */ size) => {
  const m = /^bytes=(.+)$/.exec(header ?? '');
  if (!m) return null;
  const out = [];
  for (const part of m[1].split(',')) {
    const r = /^\s*(\d*)-(\d*)\s*$/.exec(part);
    if (!r || (r[1] === '' && r[2] === '')) return null;
    const start = r[1] === '' ? Math.max(0, size - Number(r[2])) : Number(r[1]);
    const end = r[1] === '' || r[2] === '' ? size - 1 : Math.min(Number(r[2]), size - 1);
    if (start > end || start >= size) return null;
    out.push({start, end});
  }
  return out;
};

/**
 * Serves the files of `dir` on 127.0.0.1:`port`, with byte ranges (the updater fetches only the
 * blocks that differ from the installed version). `rewrite` may replace the text of a file by name.
 * @param {{dir: string, port: number, log: Log, rewrite?: (name: string, text: string) => string}} o
 * @returns {Promise<{requests: {at: number, name: string, range: string | null, status: number}[], close: () => Promise<void>}>}
 */
export const serveUpdates = async ({dir, port, log, rewrite}) => {
  /** @type {{at: number, name: string, range: string | null, status: number}[]} */
  const requests = [];
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname).replace(/^\/+/, '');
    const range = typeof req.headers.range === 'string' ? req.headers.range : null;
    const answer = (/** @type {number} */ status, /** @type {http.OutgoingHttpHeaders} */ headers = {}) => {
      requests.push({at: Date.now(), name, range, status});
      res.writeHead(status, headers);
    };
    const file = path.join(dir, name);
    // Only plain names in the folder: nothing above it can be asked for.
    if (!name || name.includes('/') || name.includes('..') || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      answer(404);
      res.end();
      return;
    }
    if (rewrite && /\.ya?ml$/.test(name)) {
      const text = rewrite(name, fs.readFileSync(file, 'utf8'));
      answer(200, {'content-type': 'text/yaml', 'content-length': Buffer.byteLength(text)});
      res.end(text);
      return;
    }
    const size = fs.statSync(file).size;
    const ranges = parseRanges(range ?? undefined, size);
    const pipe = (/** @type {{start: number, end: number}} */ r, /** @type {boolean} */ last) =>
      new Promise((resolve, reject) => fs.createReadStream(file, r).on('error', reject).on('end', resolve).pipe(res, {end: last}));
    const failed = (/** @type {unknown} */ e) => {
      log('error', 'update-server', 'could not send a file', {name, range}, e);
      res.destroy();
    };
    if (range && !ranges) {
      answer(416, {'content-range': `bytes */${size}`});
      res.end();
    } else if (!ranges) {
      answer(200, {'content-type': 'application/octet-stream', 'content-length': size, 'accept-ranges': 'bytes'});
      pipe({start: 0, end: size - 1}, true).catch(failed);
    } else if (ranges.length === 1) {
      const [r] = ranges;
      answer(206, {'content-type': 'application/octet-stream', 'content-length': r.end - r.start + 1, 'content-range': `bytes ${r.start}-${r.end}/${size}`, 'accept-ranges': 'bytes'});
      pipe(r, true).catch(failed);
    } else {
      const boundary = `ensemble-smoke-${ranges.length}-${size}`;
      const head = (/** @type {{start: number, end: number}} */ r) => `--${boundary}\r\nContent-Type: application/octet-stream\r\nContent-Range: bytes ${r.start}-${r.end}/${size}\r\n\r\n`;
      const tail = `--${boundary}--\r\n`;
      const length = ranges.reduce((n, r) => n + Buffer.byteLength(head(r)) + (r.end - r.start + 1) + 2, 0) + Buffer.byteLength(tail);
      answer(206, {'content-type': `multipart/byteranges; boundary=${boundary}`, 'content-length': length});
      (async () => {
        for (const r of ranges) {
          res.write(head(r));
          await pipe(r, false);
          res.write('\r\n');
        }
        res.end(tail);
      })().catch(failed);
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', () => resolve(null)));
  log('info', 'update-server', 'serving updates', {dir, port, rewriting: Boolean(rewrite)});
  return {
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};

/**
 * @param {{
 *   spec: any, sb: any, display: any, abort: AbortSignal, log: Log,
 *   args: {update: {from: string, to: string, port: number} | null, [k: string]: any},
 *   launch: (o: any) => Promise<{reason: string | null, report: {ok: boolean, checks: {name: string, ok: boolean, detail?: unknown}[]} | null, reportFile: string}>,
 * }} o
 */
export const updateScenario = async ({spec, sb, args, display, abort, launch, log}) => {
  const {from, to, port} = /** @type {{from: string, to: string, port: number}} */ (args.update);
  const reportFile = path.join(sb.out, 'report.json');
  /** @type {{name: string, ok: boolean, detail?: unknown}[]} */
  const checks = [];
  const finish = () => {
    const failed = checks.filter((c) => !c.ok);
    const report = {ok: failed.length === 0, checks};
    fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
    return {reason: failed.length ? `${failed.length} of ${checks.length} checks failed` : null, report, reportFile};
  };

  const yml = fs.readFileSync(path.join(to, 'latest-linux.yml'), 'utf8');
  const toVersion = /^version:\s*(\S+)/m.exec(yml)?.[1];
  const toName = /^path:\s*(\S+)/m.exec(yml)?.[1];
  const fromVersion = /-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)-[^-]+\.AppImage$/.exec(path.basename(from))?.[1];
  if (!toVersion || !toName || !fs.existsSync(path.join(to, toName)) || !fromVersion) {
    checks.push({name: 'update: the two packages can be told apart', ok: false, detail: {from, fromVersion: fromVersion ?? null, to, toVersion: toVersion ?? null, toFile: toName ?? null}});
    return finish();
  }
  const t0 = performance.now();
  const [fromHash, toHash] = await Promise.all([sha256File(from), sha256File(path.join(to, toName))]);
  log('info', 'update', 'packages read', {from, fromVersion, to: path.join(to, toName), toVersion, ms: Math.round(performance.now() - t0)});

  // The application under test: the updater replaces this file, so it is never the caller's own.
  const appFile = path.join(sb.dir, 'app', 'Ensemble.AppImage');
  const cache = path.join(sb.dir, 'cache');
  const place = () => {
    fs.rmSync(path.dirname(appFile), {recursive: true, force: true});
    fs.rmSync(cache, {recursive: true, force: true});
    fs.mkdirSync(path.dirname(appFile), {recursive: true});
    fs.mkdirSync(cache, {recursive: true});
    try {
      fs.linkSync(from, appFile);
    } catch (e) {
      log('debug', 'update', 'hard link not possible; copying the package', {from, code: /** @type {NodeJS.ErrnoException} */ (e).code});
      fs.copyFileSync(from, appFile);
    }
  };
  const run = async (/** @type {string} */ label, /** @type {string} */ smokeMode) => {
    const r = await launch({
      smokeMode,
      spec,
      sb,
      outDir: path.join(sb.out, label),
      args,
      display,
      abort,
      command: {command: appFile, args: []},
      extraEnv: {ENSEMBLE_SMOKE_UPDATE_FROM: fromVersion, ENSEMBLE_SMOKE_UPDATE_TO: toVersion, XDG_CACHE_HOME: cache},
    });
    for (const c of r.report?.checks ?? []) checks.push({...c, name: `[${label}] ${c.name}`});
    if (!r.report) checks.push({name: `[${label}] the application ran to a report`, ok: false, detail: r.reason});
    return r;
  };
  const serve = async (/** @type {((name: string, text: string) => string) | undefined} */ rewrite = undefined) => {
    try {
      return await serveUpdates({dir: to, port, log, rewrite});
    } catch (e) {
      log('error', 'update-server', 'could not listen', {port}, e);
      checks.push({name: `update: the update server can listen on 127.0.0.1:${port}`, ok: false, detail: /** @type {Error} */ (e).message});
      return null;
    }
  };

  // 1 and 2: offered, fetched on request, installed on quit, and running afterwards.
  let server = await serve();
  if (!server) return finish();
  try {
    place();
    await run('announce', 'update');
    const fetchedBeforeAsk = server.requests.filter((r) => r.name === toName && r.status < 400);
    checks.push({name: '[announce] the update server was asked for the description of the new version', ok: server.requests.some((r) => r.name === 'latest-linux.yml' && r.status === 200), detail: server.requests.slice(0, 6)});
    const after = fs.existsSync(appFile) ? await sha256File(appFile) : null;
    checks.push({name: '[announce] after quitting, the file at the same path is the new version', ok: after === toHash, detail: {was: fromHash.slice(0, 16), is: after?.slice(0, 16) ?? null, wanted: toHash.slice(0, 16), requestsForTheFile: fetchedBeforeAsk.length}});
    if (abort.aborted) return finish();
    if (after === toHash) await run('relaunch', 'update-after');
  } finally {
    await server.close();
  }
  if (abort.aborted) return finish();

  // 3: no server.
  place();
  await run('offline', 'update-offline');
  checks.push({name: '[offline] the installed version is untouched', ok: (await sha256File(appFile)) === fromHash});
  if (abort.aborted) return finish();

  // 4: the description names a checksum the file does not have, as after a damaged upload.
  const wrong = createHash('sha512').update('not the file that is offered').digest('base64');
  server = await serve((_name, text) => text.replace(/^(\s*sha512:\s*).+$/gm, `$1${wrong}`));
  if (!server) return finish();
  try {
    place();
    await run('mismatch', 'update-corrupt');
    checks.push({name: '[mismatch] the installed version is untouched', ok: (await sha256File(appFile)) === fromHash});
  } finally {
    await server.close();
  }
  return finish();
};
