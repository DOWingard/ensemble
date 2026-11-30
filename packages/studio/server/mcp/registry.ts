// A tools-only MCP server over Streamable HTTP, stateless and without SSE: the transport (one POST
// per JSON-RPC message or batch), the per-launch bearer token, the tool registry, dispatch with
// input validation, and the launches themselves.
//
// Part of the MCP core with schema.ts: it imports only Node built-ins and schema.ts, and takes its
// logger and its tools as arguments, so the two files can move to a shared package as they are.
// The handler is a plain Node (req, res) function; any HTTP framework can mount it.
//
// A launch is one agent run's right to call tools: a random token, the tool names it may list and
// call, and whatever the application attaches (`context`). Requests without a live launch's token
// get 401, so a process that can reach the port but was not given a token can do nothing.
import {createHash, randomBytes} from 'node:crypto';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {schemaProblems, validate, type JsonSchema} from './schema';

export type {JsonSchema} from './schema';

/** Protocol revisions this server speaks, newest first. */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
/** Largest request body accepted. */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** Largest text a tool result may carry; tools that list things truncate their own lists below it. */
export const RESULT_TEXT_CAP = 36_000;

const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

export type McpLogLevel = 'debug' | 'info' | 'warn' | 'error';
/** The logger the core writes through: one JSON line per call, never a token or tool arguments. */
export type McpLog = (level: McpLogLevel, context: string, message: string, extra?: Record<string, unknown>, error?: unknown) => void;

/** A refusal a tool reports to the agent: `code` is stable, `message` says what to do instead. */
export class ToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ToolError';
  }
}

/** What the core keeps on every launch; the application's own fields (`C`) sit beside these. */
export type McpLaunchBase = {
  role: string;
  /** Bare tool names this launch may list and call. */
  tools: ReadonlySet<string>;
  trace: string;
  createdAt: number;
  closed: boolean;
  /** Aborts when the launch is closed. */
  signal: AbortSignal;
};
export type McpLaunch<C extends object = object> = McpLaunchBase & C;

export type McpToolContext<C extends object> = {
  launch: McpLaunch<C>;
  log: McpLog;
  /** Aborts when the request is closed early, cancelled by the client, or the launch is closed. */
  signal: AbortSignal;
};

export type McpTool<C extends object = object> = {
  name: string;
  title?: string;
  description: string;
  inputSchema: JsonSchema;
  annotations?: {readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean};
  /** Gets arguments that already passed `inputSchema`. Returns the result object, or throws a
   * ToolError for a refusal the agent should read. Anything else thrown is reported as internal. */
  handler: (args: any, ctx: McpToolContext<C>) => unknown;
};

export type McpServerOptions = {
  /** serverInfo.name, also the prefix of the agent's tool names (mcp__<name>__<tool>). */
  name: string;
  version: string;
  log: McpLog;
  /** `context` of the log lines. Default "mcp". */
  logContext?: string;
  /** The message of an unexpected failure, pointing the reader at the log. */
  internalMessage?: string;
};

export type OpenLaunchOptions<C extends object> = {
  role: string;
  tools: readonly string[];
  trace: string;
  context: C;
  /** Fields added to every log line of this launch (identifiers only). */
  logFields?: Record<string, unknown>;
  /** Runs once when the launch closes, for any reason (drop what it held). */
  onClose?: (launch: McpLaunch<C>, reason: string) => void;
};

export type McpServer<C extends object> = {
  registerTools: (tools: readonly McpTool<C>[]) => void;
  /** The descriptors a launch would list, in registration order. */
  toolNames: () => string[];
  openLaunch: (o: OpenLaunchOptions<C>) => {launch: McpLaunch<C>; token: string};
  launchOf: (token: string) => McpLaunch<C> | undefined;
  /** Revokes the launch's token and aborts its running calls. Idempotent. */
  closeLaunch: (launch: McpLaunch<C>, reason?: string) => void;
  closeAll: (reason?: string) => number;
  /** Closes launches older than `maxAgeMs`; returns how many. */
  sweepAged: (maxAgeMs: number, now?: number) => number;
  openLaunches: () => number;
  /** The HTTP endpoint. Never throws; every failure becomes a response and a log line. */
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
};

type RpcId = string | number | null;
type RpcMessage = {jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown};
type RpcResponse = {jsonrpc: '2.0'; id: RpcId} & ({result: unknown} | {error: {code: number; message: string; data?: unknown}});

type LaunchState<C extends object> = {
  launch: McpLaunch<C>;
  key: string;
  abort: AbortController;
  /** Calls of one launch run one at a time, in arrival order. */
  chain: Promise<unknown>;
  inFlight: Map<string, AbortController>;
  logFields: Record<string, unknown>;
  onClose?: (launch: McpLaunch<C>, reason: string) => void;
};

const keyOf = (token: string) => createHash('sha256').update(token).digest('hex');
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const validId = (v: unknown): v is string | number => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
const rpcError = (id: RpcId, code: number, message: string, data?: unknown): RpcResponse => ({jsonrpc: '2.0', id, error: data === undefined ? {code, message} : {code, message, data}});

class BodyTooLarge extends Error {}

/** Reads the whole body, refusing more than `limit` bytes before reading them all. */
const readBody = (req: IncomingMessage, limit: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      reject(new BodyTooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (e) => {
      if (done) return;
      done = true;
      reject(e);
    });
  });

const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  if (res.headersSent || res.writableEnded) return;
  if (body === undefined) {
    res.writeHead(status, headers);
    res.end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, {'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(text)), 'Cache-Control': 'no-store', ...headers});
  res.end(text);
};

export const createMcpServer = <C extends object>(o: McpServerOptions): McpServer<C> => {
  const ctx = o.logContext ?? 'mcp';
  const log = o.log;
  const internalMessage = o.internalMessage ?? 'the tool failed; see the application log';
  const tools = new Map<string, McpTool<C>>();
  const launches = new Map<string, LaunchState<C>>();
  const byLaunch = new WeakMap<object, LaunchState<C>>();

  const registerTools = (list: readonly McpTool<C>[]) => {
    for (const tool of list) {
      if (!TOOL_NAME_RE.test(tool.name)) throw new Error(`tool name "${tool.name}" is not 1-64 letters, digits, "_" or "-"`);
      if (tools.has(tool.name)) throw new Error(`tool "${tool.name}" is registered twice`);
      const problems = schemaProblems(tool.inputSchema);
      if (tool.inputSchema.type !== 'object') problems.push('inputSchema: the type must be "object"');
      if (problems.length) throw new Error(`tool "${tool.name}": ${problems.join('; ')}`);
      tools.set(tool.name, tool);
    }
    log('debug', ctx, 'tools registered', {tools: list.map((t) => t.name)});
  };

  const openLaunch = (lo: OpenLaunchOptions<C>) => {
    const unknown = lo.tools.filter((t) => !tools.has(t));
    if (unknown.length) throw new Error(`cannot open a launch with unregistered tools: ${unknown.join(', ')}`);
    const token = randomBytes(32).toString('base64url');
    const abort = new AbortController();
    const base: McpLaunchBase = {role: lo.role, tools: new Set(lo.tools), trace: lo.trace, createdAt: Date.now(), closed: false, signal: abort.signal};
    const launch = Object.assign(lo.context, base) as McpLaunch<C>;
    const state: LaunchState<C> = {launch, key: keyOf(token), abort, chain: Promise.resolve(), inFlight: new Map(), logFields: lo.logFields ?? {}, onClose: lo.onClose};
    launches.set(state.key, state);
    byLaunch.set(launch, state);
    log('info', ctx, 'launch opened', {role: lo.role, trace: lo.trace, tools: lo.tools.length, ...state.logFields});
    return {launch, token};
  };

  const launchOf = (token: string) => (typeof token === 'string' && token ? launches.get(keyOf(token))?.launch : undefined);

  const closeLaunch = (launch: McpLaunch<C>, reason = 'closed') => {
    const state = byLaunch.get(launch);
    if (!state || launch.closed) return;
    launch.closed = true;
    launches.delete(state.key);
    state.abort.abort(new Error(`launch ${reason}`));
    try {
      state.onClose?.(launch, reason);
    } catch (e) {
      log('error', ctx, 'a launch close hook threw', {role: launch.role, trace: launch.trace, reason, ...state.logFields}, e);
    }
    log('info', ctx, 'launch closed', {role: launch.role, trace: launch.trace, reason, ageMs: Date.now() - launch.createdAt, ...state.logFields});
  };

  const closeAll = (reason = 'shutdown') => {
    const all = [...launches.values()];
    for (const s of all) closeLaunch(s.launch, reason);
    return all.length;
  };

  const sweepAged = (maxAgeMs: number, now = Date.now()) => {
    const old = [...launches.values()].filter((s) => now - s.launch.createdAt > maxAgeMs);
    for (const s of old) {
      log('warn', ctx, 'a launch outlived its agent run and was closed', {role: s.launch.role, trace: s.launch.trace, ageMs: now - s.launch.createdAt, ...s.logFields});
      closeLaunch(s.launch, 'expired');
    }
    return old.length;
  };

  const descriptor = (t: McpTool<C>) => ({
    name: t.name,
    ...(t.title ? {title: t.title} : {}),
    description: t.description,
    inputSchema: t.inputSchema,
    ...(t.annotations ? {annotations: t.annotations} : {}),
  });

  /** A tool result in the wire form: the payload as text for the model and as structured content. */
  const wire = (payload: Record<string, unknown>, isError: boolean) => ({content: [{type: 'text', text: JSON.stringify(payload)}], structuredContent: payload, isError});

  const callTool = async (state: LaunchState<C>, id: string | number, params: Record<string, unknown>, requestSignal: AbortSignal): Promise<RpcResponse> => {
    const {launch} = state;
    const name = typeof params.name === 'string' ? params.name : '';
    const tool = tools.get(name);
    if (!tool || !launch.tools.has(name)) {
      log('warn', ctx, 'call of a tool the launch does not have', {tool: name.slice(0, 64), role: launch.role, trace: launch.trace, ...state.logFields});
      return rpcError(id, -32602, 'unknown tool', {name: name.slice(0, 64)});
    }
    const args = params.arguments === undefined ? {} : params.arguments;
    const t0 = performance.now();
    const line = (ok: boolean, code?: string) =>
      log('info', ctx, 'tool call', {tool: name, role: launch.role, trace: launch.trace, ...state.logFields, ms: Math.round(performance.now() - t0), ok, ...(code ? {code} : {})});

    const problems = validate(tool.inputSchema, args);
    if (problems.length) {
      line(false, 'invalid-input');
      log('debug', ctx, 'tool input refused', {tool: name, trace: launch.trace, problems: problems.join('; ').slice(0, 600)});
      return {jsonrpc: '2.0', id, result: wire({error: {code: 'invalid-input', message: problems.join('; ')}}, true)};
    }

    const calls = new AbortController();
    const key = String(id);
    state.inFlight.set(key, calls);
    const signal = AbortSignal.any([requestSignal, launch.signal, calls.signal]);
    const run = async (): Promise<RpcResponse> => {
      if (signal.aborted) {
        line(false, 'cancelled');
        return {jsonrpc: '2.0', id, result: wire({error: {code: 'cancelled', message: 'the call was cancelled before it started'}}, true)};
      }
      try {
        const out = await tool.handler(args, {launch, log, signal});
        const payload = isRecord(out) ? out : out === undefined ? {} : {value: out};
        const result = wire(payload, false);
        if (result.content[0].text.length > RESULT_TEXT_CAP) {
          line(false, 'too-large');
          log('error', ctx, 'a tool result exceeded the text cap; the tool must shorten its own lists', {tool: name, trace: launch.trace, chars: result.content[0].text.length, cap: RESULT_TEXT_CAP});
          return {jsonrpc: '2.0', id, result: wire({error: {code: 'too-large', message: `the result was longer than ${RESULT_TEXT_CAP} characters; ask for less`}}, true)};
        }
        line(true);
        return {jsonrpc: '2.0', id, result};
      } catch (e) {
        if (e instanceof ToolError) {
          line(false, e.code);
          return {jsonrpc: '2.0', id, result: wire({error: {...e.detail, code: e.code, message: e.message}}, true)};
        }
        if (signal.aborted) {
          line(false, 'cancelled');
          log('info', ctx, 'tool call cancelled', {tool: name, trace: launch.trace, why: launch.closed ? 'launch closed' : calls.signal.aborted ? 'client cancelled' : 'request closed'});
          return {jsonrpc: '2.0', id, result: wire({error: {code: 'cancelled', message: 'the call was cancelled'}}, true)};
        }
        line(false, 'internal');
        log('error', ctx, 'tool failed', {tool: name, role: launch.role, trace: launch.trace, ...state.logFields}, e);
        return {jsonrpc: '2.0', id, result: wire({error: {code: 'internal', message: internalMessage}}, true)};
      }
    };
    const next = state.chain.then(run, run);
    state.chain = next.catch(() => undefined);
    try {
      return await next;
    } finally {
      if (state.inFlight.get(key) === calls) state.inFlight.delete(key);
    }
  };

  /** One JSON-RPC message; null when it needs no response (a notification). */
  const handleMessage = async (state: LaunchState<C>, m: unknown, requestSignal: AbortSignal): Promise<RpcResponse | null> => {
    if (!isRecord(m)) return rpcError(null, -32600, 'invalid request');
    const msg = m as RpcMessage;
    const hasId = 'id' in msg;
    const id: RpcId = hasId && validId(msg.id) ? msg.id : null;
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || (hasId && !validId(msg.id))) {
      // A response or garbage: responses are never expected, since this server sends no requests.
      if (!hasId || 'result' in msg || 'error' in msg) {
        log('debug', ctx, 'message without a method ignored', {trace: state.launch.trace});
        return null;
      }
      return rpcError(id, -32600, 'invalid request');
    }
    const params = isRecord(msg.params) ? msg.params : {};
    if (!hasId) {
      if (msg.method === 'notifications/cancelled' && validId(params.requestId)) {
        const c = state.inFlight.get(String(params.requestId));
        if (c) {
          log('info', ctx, 'client cancelled a call', {trace: state.launch.trace, requestId: String(params.requestId).slice(0, 40)});
          c.abort(new Error('cancelled by the client'));
        }
      } else log('debug', ctx, 'notification', {method: msg.method.slice(0, 60), trace: state.launch.trace});
      return null;
    }
    const answerId = id as string | number;
    switch (msg.method) {
      case 'initialize': {
        const asked = params.protocolVersion;
        const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly unknown[]).includes(asked) ? (asked as string) : SUPPORTED_PROTOCOL_VERSIONS[0];
        log('debug', ctx, 'initialize', {asked: typeof asked === 'string' ? asked.slice(0, 20) : undefined, protocolVersion, trace: state.launch.trace});
        return {jsonrpc: '2.0', id: answerId, result: {protocolVersion, capabilities: {tools: {listChanged: false}}, serverInfo: {name: o.name, version: o.version}}};
      }
      case 'ping':
        return {jsonrpc: '2.0', id: answerId, result: {}};
      case 'tools/list':
        return {jsonrpc: '2.0', id: answerId, result: {tools: [...tools.values()].filter((t) => state.launch.tools.has(t.name)).map(descriptor)}};
      case 'tools/call':
        return callTool(state, answerId, params, requestSignal);
      default:
        log('debug', ctx, 'unknown method', {method: msg.method.slice(0, 60), trace: state.launch.trace});
        return rpcError(answerId, -32601, 'method not found');
    }
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (req.method !== 'POST') {
        send(res, 405, {jsonrpc: '2.0', id: null, error: {code: -32000, message: 'method not allowed'}}, {Allow: 'POST'});
        return;
      }
      const auth = req.headers.authorization ?? '';
      const token = /^Bearer\s+(\S+)$/i.exec(auth)?.[1] ?? '';
      const state = token ? launches.get(keyOf(token)) : undefined;
      if (!state) {
        log('warn', ctx, 'request without a live launch refused', {hasToken: Boolean(token)});
        req.resume();
        send(res, 401, rpcError(null, -32001, 'unknown or closed launch'), {'WWW-Authenticate': 'Bearer'});
        return;
      }
      const version = req.headers['mcp-protocol-version'];
      if (version !== undefined && !(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(String(version))) {
        log('warn', ctx, 'unsupported protocol version', {version: String(version).slice(0, 20), trace: state.launch.trace});
        req.resume();
        send(res, 400, rpcError(null, -32600, `unsupported protocol version; supported: ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')}`));
        return;
      }
      let body: unknown;
      try {
        const raw = await readBody(req, MAX_BODY_BYTES);
        body = JSON.parse(raw.toString('utf8'));
      } catch (e) {
        if (e instanceof BodyTooLarge) {
          log('warn', ctx, 'request body too large', {limit: MAX_BODY_BYTES, trace: state.launch.trace});
          send(res, 413, rpcError(null, -32600, `the request is larger than ${MAX_BODY_BYTES} bytes`), {Connection: 'close'});
          return;
        }
        if (e instanceof SyntaxError) {
          log('warn', ctx, 'request body is not JSON', {trace: state.launch.trace});
          send(res, 400, rpcError(null, -32700, 'parse error'));
          return;
        }
        throw e;
      }
      const batch = Array.isArray(body);
      const messages = batch ? (body as unknown[]) : [body];
      if (!messages.length || !messages.every((m) => isRecord(m))) {
        log('warn', ctx, 'request is not a JSON-RPC message or batch', {trace: state.launch.trace});
        send(res, 400, rpcError(null, -32600, 'invalid request'));
        return;
      }
      // A client that gives up closes the connection; running calls see it through their signal.
      const request = new AbortController();
      const onClose = () => {
        if (!res.writableFinished) request.abort(new Error('the request was closed'));
      };
      res.on('close', onClose);
      try {
        const responses: RpcResponse[] = [];
        for (const m of messages) {
          const r = await handleMessage(state, m, request.signal);
          if (r) responses.push(r);
        }
        if (request.signal.aborted) {
          log('info', ctx, 'the client left before the response', {trace: state.launch.trace, messages: messages.length});
          return;
        }
        if (!responses.length) send(res, 202, undefined);
        else send(res, 200, batch ? responses : responses[0]);
      } finally {
        res.off('close', onClose);
      }
    } catch (e) {
      log('error', ctx, 'request failed', {method: req.method}, e);
      send(res, 500, rpcError(null, -32603, 'internal error'));
    }
  };

  return {
    registerTools,
    toolNames: () => [...tools.keys()],
    openLaunch,
    launchOf,
    closeLaunch,
    closeAll,
    sweepAged,
    openLaunches: () => launches.size,
    handle,
  };
};
