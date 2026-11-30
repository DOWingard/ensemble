// Stand-ins for what the Studio page gets from a browser, so client modules (the store, the
// socket link, the request helper) can be imported and driven under `tsx --test`. Import this
// module before any client module: several of them read these globals when a call is made, and
// the store reads localStorage while it is created.
//
// Nothing here talks to a network: `fetch` answers from routes a test registers, `WebSocket` is a
// recorder whose frames the test delivers by hand, and `XMLHttpRequest` records the upload it is
// given.

export type LogEntry = {timestamp: string; level: 'debug' | 'info' | 'warn' | 'error'; context: string; message: string; [k: string]: unknown};
export type FetchCall = {method: string; url: string; body: unknown};
type RouteHandler = (call: FetchCall) => {status?: number; body?: unknown} | Promise<{status?: number; body?: unknown}>;

const g = globalThis as Record<string, unknown>;

// ---------------------------------------------------------------- logs
// Client code logs JSON lines to the console. They are collected here instead of printed, so a
// test can assert on them and the test report stays readable.
const logs: LogEntry[] = [];
const realConsole = {log: console.log, warn: console.warn, error: console.error};
const capture =
  (real: (...a: unknown[]) => void) =>
  (...args: unknown[]) => {
    const first = args[0];
    if (args.length === 1 && typeof first === 'string' && first.startsWith('{"timestamp"')) {
      try {
        logs.push(JSON.parse(first) as LogEntry);
        return;
      } catch {
        // Not a log line after all: print it.
      }
    }
    real(...args);
  };
console.log = capture(realConsole.log);
console.warn = capture(realConsole.warn);
console.error = capture(realConsole.error);

// ---------------------------------------------------------------- fetch
const routes: {method: string; match: RegExp | string; handler: RouteHandler}[] = [];
const fetchCalls: FetchCall[] = [];

const fakeFetch = async (input: unknown, init: {method?: string; body?: unknown} = {}): Promise<Response> => {
  const url = String(input);
  const method = (init.method ?? 'GET').toUpperCase();
  let body: unknown = init.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      // Left as text.
    }
  }
  const call: FetchCall = {method, url, body};
  // The client forwards its warnings to the server log; that is not a call a test asks about.
  if (url === '/api/log') return new Response(null, {status: 204});
  fetchCalls.push(call);
  // Newest route first, so a test can override an earlier answer.
  for (let i = routes.length - 1; i >= 0; i--) {
    const r = routes[i];
    if (r.method !== method) continue;
    if (typeof r.match === 'string' ? r.match !== url : !r.match.test(url)) continue;
    const out = await r.handler(call);
    const status = out.status ?? 200;
    if (status === 204 || out.body === undefined) return new Response(null, {status: status === 200 ? 204 : status});
    return new Response(JSON.stringify(out.body), {status, headers: {'content-type': 'application/json'}});
  }
  return new Response(JSON.stringify({error: `no fake route for ${method} ${url}`}), {status: 404, headers: {'content-type': 'application/json'}});
};
g.fetch = fakeFetch;

// ---------------------------------------------------------------- WebSocket
export class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly url: string;
  readyState: number = FakeSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((msg: {data: unknown}) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: {code: number; reason: string; wasClean: boolean}) => void) | null = null;
  /** What the page asked for: `close()` by the client, as opposed to `drop()` by the test. */
  closedByClient = false;

  constructor(url: string) {
    this.url = url;
    sockets.push(this);
  }

  close(): void {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.closedByClient = true;
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.({code: 1000, reason: '', wasClean: true});
  }

  // ----- driven by the test -----
  /** The server accepted the connection. */
  accept(): void {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  /** The server sent an event (any JSON value) or a raw text frame. */
  deliver(frame: unknown): void {
    this.onmessage?.({data: typeof frame === 'string' ? frame : JSON.stringify(frame)});
  }
  /** The connection was lost. */
  drop(): void {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.({code: 1006, reason: '', wasClean: false});
  }
}
const sockets: FakeSocket[] = [];
g.WebSocket = FakeSocket;

// ---------------------------------------------------------------- XMLHttpRequest (uploads with progress)
export type Upload = {method: string; url: string; fields: Record<string, string>; files: Record<string, {name: string; size: number}>};
const uploads: Upload[] = [];
const uploadAnswer: {fn: (u: Upload) => {status: number; body?: unknown}} = {fn: () => ({status: 201, body: {id: 'uploaded'}})};

class FakeXhr {
  upload: {onprogress?: (ev: {lengthComputable: boolean; loaded: number; total: number}) => void; onload?: () => void} = {};
  responseType = '';
  status = 0;
  statusText = '';
  responseText = '';
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  private method = 'GET';
  private url = '';

  open(method: string, url: string): void {
    this.method = method.toUpperCase();
    this.url = url;
  }

  send(body: FormData): void {
    const upload: Upload = {method: this.method, url: this.url, fields: {}, files: {}};
    for (const [name, value] of body.entries()) {
      if (typeof value === 'string') upload.fields[name] = value;
      else upload.files[name] = {name: value.name, size: value.size};
    }
    uploads.push(upload);
    setTimeout(() => {
      this.upload.onprogress?.({lengthComputable: true, loaded: 1, total: 2});
      this.upload.onload?.();
      const out = uploadAnswer.fn(upload);
      this.status = out.status;
      this.responseText = out.body === undefined ? '' : JSON.stringify(out.body);
      this.onload?.();
    }, 0);
  }
}
g.XMLHttpRequest = FakeXhr;

// ---------------------------------------------------------------- storage, location, history, frames
const storage = new Map<string, string>();
g.localStorage = {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => void storage.set(k, String(v)),
  removeItem: (k: string) => void storage.delete(k),
  clear: () => storage.clear(),
  key: (i: number) => [...storage.keys()][i] ?? null,
  get length() {
    return storage.size;
  },
};

const assigned: string[] = [];
const location = {
  href: 'http://studio.test/',
  protocol: 'http:',
  host: 'studio.test',
  pathname: '/',
  search: '',
  /** A page load: recorded, never performed. */
  assign: (url: unknown) => void assigned.push(String(url)),
};
g.location = location;
g.history = {
  replaceState: (_state: unknown, _title: string, url: unknown) => {
    const next = new URL(String(url), location.href);
    location.href = next.href;
    location.pathname = next.pathname;
    location.search = next.search;
  },
};
// The store defers one seek to the next frame; under test the next frame is the next macrotask.
g.requestAnimationFrame = (fn: (t: number) => void) => setTimeout(() => fn(performance.now()), 0);
g.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => clearTimeout(id);

export const env = {
  /** Every JSON log line the client wrote since the last `reset()`. */
  logs,
  /** Every request the client made since the last `reset()`, oldest first. */
  fetchCalls,
  /** Every socket the client opened since the last `reset()`, oldest first. */
  sockets,
  /** Every multipart upload the client sent since the last `reset()`, oldest first. */
  uploads,
  /** Decides what the server answers to an upload (default: 201 with the id `uploaded`). */
  answerUploads(fn: (u: Upload) => {status: number; body?: unknown}): void {
    uploadAnswer.fn = fn;
  },
  /** What localStorage holds. */
  storage,
  /** Page loads the client asked for. */
  assigned,
  location,
  /** Answers `method` requests whose URL equals `match` (or matches it) from `handler`. */
  route(method: string, match: RegExp | string, handler: RouteHandler): void {
    routes.push({method: method.toUpperCase(), match, handler});
  },
  /** Log lines of one context, optionally one message. */
  logged(context: string, message?: string): LogEntry[] {
    return logs.filter((l) => l.context === context && (message === undefined || l.message === message));
  },
  /** Forgets recorded logs, requests, sockets, uploads, routes and stored values. */
  reset(): void {
    logs.length = 0;
    fetchCalls.length = 0;
    sockets.length = 0;
    uploads.length = 0;
    uploadAnswer.fn = () => ({status: 201, body: {id: 'uploaded'}});
    routes.length = 0;
    assigned.length = 0;
    storage.clear();
    location.href = 'http://studio.test/';
    location.pathname = '/';
    location.search = '';
  },
  /** Lets promise chains and zero-delay timers that are already queued run. */
  async settle(): Promise<void> {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  },
};
