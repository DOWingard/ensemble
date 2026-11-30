// The servers run as child processes of the application. A few things only the application can
// do (a native folder chooser, showing a file in the file manager, switching tabs), so a server
// asks for them over the process IPC channel and awaits the answer:
//
//   server → host   {ensemble: 'call', id, method, params}
//   host → server   {ensemble: 'reply', id, ok: true, result} | {ensemble: 'reply', id, ok: false, error, code?}
//
// A server started on its own (no application around it) has no channel; `hasHost()` is false and
// `callHost` rejects with code 'no-host', which callers turn into a clear message.
import crypto from 'node:crypto';

const DEFAULT_TIMEOUT_MS = 30_000;

export class HostError extends Error {
  /** @param {string} message @param {string} code */
  constructor(message, code) {
    super(message);
    this.name = 'HostError';
    this.code = code;
  }
}

/** True when this process was started by the application and can ask it for things. */
export const hasHost = () => typeof process.send === 'function' && process.connected === true && process.env.ENSEMBLE_HOST === '1';

/** @type {Map<string, {resolve: (v: unknown) => void, reject: (e: Error) => void, timer: NodeJS.Timeout | null}>} */
const pending = new Map();
let listening = false;

const listen = () => {
  if (listening) return;
  listening = true;
  process.on('message', (/** @type {any} */ m) => {
    if (!m || m.ensemble !== 'reply' || typeof m.id !== 'string') return;
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (p.timer) clearTimeout(p.timer);
    if (m.ok) p.resolve(m.result);
    else p.reject(new HostError(String(m.error ?? 'the application refused the request'), String(m.code ?? 'refused')));
  });
  process.on('disconnect', () => {
    for (const [id, p] of pending) {
      pending.delete(id);
      if (p.timer) clearTimeout(p.timer);
      p.reject(new HostError('the application closed the connection', 'disconnected'));
    }
  });
};

/**
 * Asks the application to do something and resolves with its answer.
 * @param {string} method
 * @param {Record<string, unknown>} [params]
 * @param {{timeoutMs?: number}} [opts] timeoutMs: 0 waits for as long as the user takes (dialogs)
 * @returns {Promise<any>}
 */
export const callHost = (method, params = {}, opts = {}) =>
  new Promise((resolve, reject) => {
    if (!hasHost()) {
      reject(new HostError('this action needs the Ensemble application (the server was started on its own)', 'no-host'));
      return;
    }
    listen();
    const id = crypto.randomUUID();
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            pending.delete(id);
            reject(new HostError(`the application did not answer "${method}" within ${Math.round(timeoutMs / 1000)} s`, 'timeout'));
          }, timeoutMs)
        : null;
    timer?.unref();
    pending.set(id, {resolve, reject, timer});
    /** @type {NonNullable<typeof process.send>} */ (process.send)({ensemble: 'call', id, method, params}, (/** @type {Error | null} */ err) => {
      if (!err) return;
      pending.delete(id);
      if (timer) clearTimeout(timer);
      reject(new HostError(`could not reach the application: ${err.message}`, 'send-failed'));
    });
  });

/**
 * Host side: answers a child's calls with the given handlers. A handler's thrown error becomes a
 * refusal; `error.code` travels with it.
 * @param {import('node:child_process').ChildProcess} child
 * @param {Record<string, (params: any) => unknown>} handlers
 * @param {(level: 'debug' | 'info' | 'warn' | 'error', message: string, extra?: Record<string, unknown>) => void} log
 */
export const serveChild = (child, handlers, log) => {
  child.on('message', (/** @type {any} */ m) => {
    if (!m || m.ensemble !== 'call' || typeof m.id !== 'string' || typeof m.method !== 'string') return;
    const reply = (/** @type {Record<string, unknown>} */ body) => {
      if (!child.connected) {
        log('warn', 'child disconnected before its call was answered', {method: m.method});
        return;
      }
      child.send({ensemble: 'reply', id: m.id, ...body}, (err) => {
        if (err) log('warn', 'could not answer a child call', {method: m.method, error: err.message});
      });
    };
    const handler = Object.hasOwn(handlers, m.method) ? handlers[m.method] : null;
    if (!handler) {
      log('warn', 'child called an unknown method', {method: m.method});
      reply({ok: false, error: `unknown method "${m.method}"`, code: 'unknown-method'});
      return;
    }
    const t0 = performance.now();
    Promise.resolve()
      .then(() => handler(m.params ?? {}))
      .then((result) => {
        log('debug', 'child call answered', {method: m.method, ms: Math.round(performance.now() - t0)});
        reply({ok: true, result: result ?? null});
      })
      .catch((e) => {
        log('warn', 'child call refused', {method: m.method, error: e?.message ?? String(e), code: e?.code});
        reply({ok: false, error: e?.message ?? String(e), code: typeof e?.code === 'string' ? e.code : 'refused'});
      });
  });
};
