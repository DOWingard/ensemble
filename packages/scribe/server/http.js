// Small HTTP helpers for the server's routes: JSON bodies, routes with path parameters, and
// answers that are bytes rather than JSON.

export const httpError = (status, message, code, extra = {}) => Object.assign(new Error(message), { status, detail: { ...(code ? { code } : {}), ...extra } });

/** The request body as bytes. Rejects with 413 past `limit` bytes. */
export function readBytes(req, limit) {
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

/** The request's JSON body ({} when empty). Rejects with 413 past `limit` bytes and 400 for malformed JSON. */
export async function readJson(req, limit = 8 * 1024 * 1024) {
  const body = await readBytes(req, limit);
  try {
    return body.length ? JSON.parse(body.toString('utf8')) : {};
  } catch (err) {
    throw Object.assign(new Error('invalid JSON body'), { status: 400, cause: err });
  }
}

/** A route's answer sent as these bytes with this content type, instead of as JSON. */
export class Raw {
  /** @param {Buffer} body @param {string} type */
  constructor(body, type) {
    this.body = body;
    this.type = type;
  }
}

/**
 * Looks routes up by `METHOD /path`. A path segment written `:name` matches any one segment and
 * reaches the handler as `params.name`, decoded.
 * @param {Record<string, Function>} routes
 * @returns {(method: string, pathname: string) => null | {handler: Function, params: Record<string, string>}}
 */
export function compileRoutes(routes) {
  const exact = new Map();
  const patterns = [];
  for (const [key, handler] of Object.entries(routes)) {
    const [method, route] = key.split(' ');
    if (!route.includes('/:')) {
      exact.set(key, handler);
      continue;
    }
    const names = [];
    const source = route
      .split('/')
      .map((seg) => {
        if (!seg.startsWith(':')) return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        names.push(seg.slice(1));
        return '([^/]+)';
      })
      .join('/');
    patterns.push({ method, re: new RegExp(`^${source}$`), names, handler });
  }
  return (method, pathname) => {
    const handler = exact.get(`${method} ${pathname}`);
    if (handler) return { handler, params: {} };
    for (const p of patterns) {
      if (p.method !== method) continue;
      const m = p.re.exec(pathname);
      if (!m) continue;
      try {
        return { handler: p.handler, params: Object.fromEntries(p.names.map((n, i) => [n, decodeURIComponent(m[i + 1])])) };
      } catch {
        return null; // a malformed %-escape names nothing
      }
    }
    return null;
  };
}
