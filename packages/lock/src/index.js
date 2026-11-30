// Locks a loopback HTTP server to the application that started it.
//
// A server bound to 127.0.0.1 is unreachable from other machines, but any web page open in the
// user's browser can still send it requests. Three checks close that, in this order, before the
// server's own handlers (static files, API, WebSocket upgrades) see anything:
//   1. Host   — must be one of the server's own names (stops DNS rebinding).
//   2. Origin — when present, must be one of the server's own origins (stops cross-site requests).
//   3. Token  — when the server was given one, every request carries it in the `x-ensemble-token`
//               header (or the `ensemble_token` query parameter, for loaders that cannot set
//               headers). A web page cannot learn the token, so it cannot pass this check.
import crypto from 'node:crypto';

export const TOKEN_HEADER = 'x-ensemble-token';
export const TOKEN_QUERY = 'ensemble_token';

/** @param {string} a @param {string} b */
const sameSecret = (a, b) => {
  const x = crypto.createHash('sha256').update(a).digest();
  const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
};

/** A new per-launch token: 256 random bits, URL-safe. */
export const newToken = () => crypto.randomBytes(32).toString('base64url');

/**
 * Host names (with port, as sent in the Host header) a server on `port` answers to, plus any
 * extra names it is reached by (comma-separated, e.g. a name the application maps to it).
 * @param {number} port
 * @param {string | undefined} [extra]
 */
export const hostsFor = (port, extra) => {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  for (const h of (extra ?? '').split(',')) if (h.trim()) hosts.add(h.trim().toLowerCase());
  return hosts;
};

/**
 * Decides one request. Pure, so it can be tested without a socket.
 * @param {{host?: string, origin?: string, token?: string | string[], url?: string}} req
 * @param {{hosts: Set<string>, token: string | null}} lock
 * @returns {{ok: true} | {ok: false, status: 401 | 403, reason: string}}
 */
export const checkRequest = (req, lock) => {
  const host = (req.host ?? '').toLowerCase();
  if (!lock.hosts.has(host)) return {ok: false, status: 403, reason: 'foreign host'};
  if (req.origin !== undefined && req.origin !== '') {
    let originHost = null;
    try {
      const u = new URL(req.origin);
      if (u.protocol === 'http:' || u.protocol === 'https:') originHost = u.host.toLowerCase();
    } catch {
      // an unparsable Origin ("null", garbage) is foreign
    }
    if (!originHost || !lock.hosts.has(originHost)) return {ok: false, status: 403, reason: 'foreign origin'};
  }
  if (lock.token === null) return {ok: true};
  let given = Array.isArray(req.token) ? req.token[0] : req.token;
  if (!given && req.url) {
    const q = req.url.indexOf('?');
    if (q >= 0) given = new URLSearchParams(req.url.slice(q + 1)).get(TOKEN_QUERY) ?? undefined;
  }
  if (!given) return {ok: false, status: 401, reason: 'missing token'};
  if (!sameSecret(given, lock.token)) return {ok: false, status: 401, reason: 'wrong token'};
  return {ok: true};
};

/**
 * Installs the checks on an http.Server so they run before every 'request' and 'upgrade'
 * listener, whenever those were or will be added (frameworks, WebSocket servers, dev middleware).
 *
 * @param {import('node:http').Server} server
 * @param {{
 *   hosts: Set<string>,
 *   token: string | null,
 *   log: (level: 'debug' | 'info' | 'warn' | 'error', message: string, extra?: Record<string, unknown>) => void,
 * }} opts
 */
export const lockServer = (server, opts) => {
  const lock = {hosts: opts.hosts, token: opts.token};
  const emit = server.emit.bind(server);
  const describe = (/** @type {import('node:http').IncomingMessage} */ req) => ({
    method: req.method,
    // The query may carry the token; never log it.
    path: (req.url ?? '').split('?')[0],
    host: req.headers.host,
    origin: req.headers.origin,
  });
  const verdict = (/** @type {import('node:http').IncomingMessage} */ req) =>
    checkRequest({host: req.headers.host, origin: req.headers.origin, token: req.headers[TOKEN_HEADER], url: req.url}, lock);

  // @ts-ignore the overloads of emit cannot be restated here
  server.emit = (event, ...args) => {
    if (event === 'request') {
      const [req, res] = /** @type {[import('node:http').IncomingMessage, import('node:http').ServerResponse]} */ (args);
      const v = verdict(req);
      if (!v.ok) {
        opts.log('warn', 'request refused by the server lock', {...describe(req), status: v.status, reason: v.reason});
        const body = JSON.stringify({error: v.status === 401 ? 'unauthorized' : 'forbidden'});
        res.writeHead(v.status, {'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Connection: 'close'});
        res.end(body);
        return true;
      }
    } else if (event === 'upgrade') {
      const [req, socket] = /** @type {[import('node:http').IncomingMessage, import('node:stream').Duplex]} */ (args);
      const v = verdict(req);
      if (!v.ok) {
        opts.log('warn', 'upgrade refused by the server lock', {...describe(req), status: v.status, reason: v.reason});
        const text = v.status === 401 ? 'Unauthorized' : 'Forbidden';
        try {
          socket.write(`HTTP/1.1 ${v.status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        } catch (e) {
          opts.log('debug', 'could not write the upgrade refusal', {error: /** @type {Error} */ (e).message});
        }
        socket.destroy();
        return true;
      }
    }
    return emit(event, ...args);
  };
  opts.log(lock.token === null ? 'warn' : 'info', lock.token === null ? 'server lock: host and origin checks only (no token was given)' : 'server lock: host, origin and token checks', {
    hosts: [...lock.hosts],
  });
};
