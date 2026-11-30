// Runs the locally installed Claude Code CLI headlessly (`claude -p`, stream-json) on the user's
// logged-in subscription, and normalises its event stream.
//
// The prompt goes through stdin so long prompts never hit argv limits. `--bare` is never passed:
// it disables subscription OAuth.
import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {projectChannel} from '../channel';
import {CONFIG, agentCliEnv} from '../config';
import {log} from '../log';
import {stackProjectDocNames, stackReadDirs} from '../stacks';
import {STYLE_SNAPSHOT, styleFileOf} from '../style';

export type ClaudeEvent =
  /** `mcp`: the MCP servers the CLI loaded and their status ("connected", "failed", …), when it says. */
  | {type: 'init'; sessionId: string; model?: string; mcp?: {name: string; status: string}[]}
  /** Incremental text of one assistant text block; `block` identifies the block. */
  | {type: 'text-delta'; text: string; block?: string}
  /** Incremental thinking text; when no deltas streamed, the whole block arrives as one delta. */
  | {type: 'thinking-delta'; text: string; block?: string}
  /** A complete assistant text block (also emitted when partial deltas were not available). When
   * `block` matches earlier text-deltas, this full text replaces what they accumulated. */
  | {type: 'text'; text: string; block?: string}
  | {type: 'tool-use'; id: string; name: string; input: unknown}
  | {type: 'tool-result'; toolUseId: string; content: string; isError: boolean}
  | {type: 'result'; ok: boolean; sessionId: string; text: string; structured?: unknown; durationMs: number; costUsd?: number; error?: string};

export type ClaudeRunOptions = {
  /** Log label, e.g. "chat:margins", "build:plan", "build:scene:s03". */
  label: string;
  cwd: string;
  prompt: string;
  /** New conversation with this id (--session-id) … */
  sessionId?: string;
  /** … or continue an existing one (--resume). */
  resume?: string;
  appendSystemPrompt?: string;
  allowedTools?: string[];
  disallowedTools?: string[];
  addDirs?: string[];
  /** --tools: restrict the available built-in tools ("" disables all). */
  tools?: string;
  /** Structured output (--json-schema); the parsed object arrives as result.structured. */
  jsonSchema?: object;
  model?: string;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  env?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  onEvent?: (e: ClaudeEvent) => void;
  /** --setting-sources. Default "project,local": the user's personal settings (a broad global
   * allow-list such as "Bash"/"Edit") would otherwise override the tool policy, because allow
   * rules from any source are merged. Pass "user,project,local" to opt back in. */
  settingSources?: string;
  /** MCP servers this run may use. They are written to a private file passed with --mcp-config;
   * values may hold ${VAR} placeholders the CLI fills from the run's environment (`env`), so no
   * secret is in the file or on the command line. Every run gets --strict-mcp-config, so nothing
   * configured on the machine loads; a run without servers also denies every mcp__ tool. */
  mcpServers?: Record<string, McpServerConfig>;
  /** --no-session-persistence: the CLI keeps no transcript of the run on disk. For stateless runs
   * that are never resumed. */
  noSessionPersistence?: boolean;
  /** Claude Code auto-memory. Default false, so a cleared chat session really starts fresh. */
  autoMemory?: boolean;
  /** Default "acceptEdits". */
  permissionMode?: 'acceptEdits' | 'dontAsk' | 'default';
};
export type ClaudeResult = Extract<ClaudeEvent, {type: 'result'}>;

/** One MCP server entry of the CLI's configuration file (streamable HTTP). */
export type McpServerConfig = {type: 'http'; url: string; headers?: Record<string, string>; alwaysLoad?: boolean; timeout?: number};

/** Name prefix of the per-run MCP configuration files in the temporary folder. */
export const MCP_CONFIG_PREFIX = 'studio-mcp-';

/** `mcp`: a requested MCP server did not connect, so the agent would run without its tools. */
export type ClaudeRunErrorKind = 'spawn' | 'aborted' | 'timeout' | 'no-result' | 'mcp';
/** Rejection reason of runClaude; `kind` lets callers tell a user stop from a crash. */
export class ClaudeRunError extends Error {
  constructor(
    message: string,
    readonly kind: ClaudeRunErrorKind,
    readonly detail: {label: string; sessionId?: string; exitCode?: number | null; signal?: string | null; stderrTail?: string; costUsd?: number} = {label: ''},
  ) {
    super(message);
    this.name = 'ClaudeRunError';
  }
}

/** Matches the error a `--resume` of an unknown session produces (session file gone or moved). */
export const isMissingSessionError = (text: string | undefined) => !!text && /no conversation found/i.test(text);

const KILL_GRACE_MS = 5000;
/** After the result event the CLI normally exits at once; don't wait on a straggler forever. */
const EXIT_AFTER_RESULT_MS = 15000;
const STDERR_TAIL_BYTES = 8192;
const STDIO_CLOSE_GRACE_MS = 3000;
/** Linux MAX_ARG_STRLEN is 128 KiB per argument; stay well below it. */
const MAX_INLINE_SYSTEM_PROMPT = 100_000;

/** Identity variables of a parent Claude Code session. When the studio itself runs inside Claude
 * Code (development), inheriting them would make every agent look like a child of that session. */
const PARENT_SESSION_ENV = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_BRIDGE_SESSION_ID',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
];

const childEnv = (opts: ClaudeRunOptions): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {...process.env};
  for (const k of PARENT_SESSION_ENV) delete env[k];
  if (!opts.autoMemory) env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  return {...env, ...(opts.env ?? {})};
};

export const buildArgs = (opts: ClaudeRunOptions, systemPromptFile: string | null, mcpConfigFile: string | null = null): string[] => {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
  args.push('--permission-mode', opts.permissionMode ?? 'acceptEdits', '--permission-prompts', 'none');
  args.push('--setting-sources', opts.settingSources ?? 'project,local');
  // Only the servers a run is given ever load; the user's own MCP configuration never does.
  if (mcpConfigFile) args.push('--mcp-config', mcpConfigFile);
  args.push('--strict-mcp-config');
  if (opts.noSessionPersistence) args.push('--no-session-persistence');
  if (opts.sessionId) args.push('--session-id', opts.sessionId);
  if (opts.resume) args.push('--resume', opts.resume);
  if (systemPromptFile) args.push('--append-system-prompt-file', systemPromptFile);
  else if (opts.appendSystemPrompt) args.push('--append-system-prompt', opts.appendSystemPrompt);
  // Variadic flags take one argv element per rule; rules never start with "-", so the list ends
  // at the next flag. Rules may contain spaces ("Bash(node /x/studio.mjs *)").
  if (opts.allowedTools?.length) args.push('--allowedTools', ...opts.allowedTools);
  const disallowed = [...(opts.disallowedTools ?? []), ...(mcpConfigFile ? [] : ['mcp__*'])];
  if (disallowed.length) args.push('--disallowedTools', ...disallowed);
  if (opts.addDirs?.length) args.push('--add-dir', ...opts.addDirs);
  if (opts.tools !== undefined) args.push('--tools', opts.tools);
  if (opts.jsonSchema) args.push('--json-schema', JSON.stringify(opts.jsonSchema));
  const model = opts.model ?? CONFIG.model;
  if (model) args.push('--model', model);
  args.push('--effort', opts.effort ?? CONFIG.effort);
  return args;
};

/** Flattens tool_result content (string, or an array of text/image blocks) into text. */
export const stringifyToolContent = (content: unknown): string => {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (b && typeof b === 'object') {
          const block = b as {type?: string; text?: string};
          if (block.type === 'text' && typeof block.text === 'string') return block.text;
          if (block.type === 'image') return '[image]';
        }
        return typeof b === 'string' ? b : JSON.stringify(b);
      })
      .join('\n');
  }
  return JSON.stringify(content);
};

type StreamBlock = {key: string; type: string; text: string; reconciled: boolean; toolId?: string};

/** Converts raw stream-json objects into ClaudeEvents, reconciling streamed partial blocks with the
 * complete assistant messages so text and tool calls are neither duplicated nor lost. */
export class StreamNormalizer {
  private blocks = new Map<string, StreamBlock[]>(); // api message id → blocks by stream index
  private currentMessage: string | null = null;
  private emittedTools = new Set<string>();
  private completeCounter = 0;
  result: ClaudeResult | null = null;
  sessionId: string | undefined;
  rateLimitWarned = false;

  constructor(
    private readonly label: string,
    private readonly emit: (e: ClaudeEvent) => void,
  ) {}

  private blocksOf(messageId: string) {
    let list = this.blocks.get(messageId);
    if (!list) this.blocks.set(messageId, (list = []));
    return list;
  }

  handle(obj: Record<string, unknown>) {
    const type = obj.type as string | undefined;
    if (typeof obj.session_id === 'string') this.sessionId = obj.session_id;
    // Subagent traffic (Task tool) belongs to the subagent's own transcript; its outcome reaches the
    // main conversation as the Task tool result.
    if (obj.parent_tool_use_id) {
      log('debug', 'claude', 'skipping subagent event', {label: this.label, type});
      return;
    }
    switch (type) {
      case 'system':
        if (obj.subtype === 'init') {
          const servers = Array.isArray(obj.mcp_servers)
            ? (obj.mcp_servers as unknown[]).filter((x): x is Record<string, unknown> => !!x && typeof x === 'object').map((x) => ({name: String(x.name ?? ''), status: String(x.status ?? '')}))
            : undefined;
          this.emit({type: 'init', sessionId: String(obj.session_id ?? ''), model: typeof obj.model === 'string' ? obj.model : undefined, ...(servers ? {mcp: servers} : {})});
        } else {
          log('debug', 'claude', 'system event', {label: this.label, subtype: obj.subtype});
        }
        return;
      case 'stream_event':
        this.handleStreamEvent(obj);
        return;
      case 'assistant':
        this.handleAssistant(obj);
        return;
      case 'user':
        this.handleUser(obj);
        return;
      case 'result':
        this.handleResult(obj);
        return;
      case 'rate_limit_event': {
        const info = (obj.rate_limit_info ?? {}) as {status?: string; rateLimitType?: string; utilization?: number; resetsAt?: number};
        if (info.status && info.status !== 'allowed' && !this.rateLimitWarned) {
          this.rateLimitWarned = true;
          log('warn', 'claude', 'subscription rate limit status', {
            label: this.label,
            status: info.status,
            window: info.rateLimitType,
            utilization: info.utilization,
            resetsAt: info.resetsAt ? new Date(info.resetsAt * 1000).toISOString() : undefined,
          });
        }
        return;
      }
      default:
        log('debug', 'claude', 'unhandled stream-json event', {label: this.label, type});
    }
  }

  private handleStreamEvent(obj: Record<string, unknown>) {
    const ev = (obj.event ?? {}) as {type?: string; index?: number; message?: {id?: string}; content_block?: {type?: string; id?: string}; delta?: {type?: string; text?: string; thinking?: string}};
    const apiId = (typeof obj.api_message_id === 'string' && obj.api_message_id) || this.currentMessage;
    switch (ev.type) {
      case 'message_start':
        this.currentMessage = ev.message?.id ?? (typeof obj.api_message_id === 'string' ? obj.api_message_id : null) ?? `m${this.completeCounter++}`;
        this.blocksOf(this.currentMessage);
        return;
      case 'content_block_start': {
        if (!apiId || ev.index === undefined) return;
        const list = this.blocksOf(apiId);
        list[ev.index] = {key: `${apiId}:${ev.index}`, type: ev.content_block?.type ?? 'unknown', text: '', reconciled: false, toolId: ev.content_block?.id};
        return;
      }
      case 'content_block_delta': {
        if (!apiId || ev.index === undefined) return;
        const list = this.blocksOf(apiId);
        const delta = ev.delta ?? {};
        if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
          const b = (list[ev.index] ??= {key: `${apiId}:${ev.index}`, type: 'text', text: '', reconciled: false});
          b.text += delta.text;
          this.emit({type: 'text-delta', text: delta.text, block: b.key});
        } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
          const b = (list[ev.index] ??= {key: `${apiId}:${ev.index}`, type: 'thinking', text: '', reconciled: false});
          b.text += delta.thinking;
          this.emit({type: 'thinking-delta', text: delta.thinking, block: b.key});
        }
        return;
      }
      default:
        return;
    }
  }

  /** First streamed block of `type` in the message that a complete block has not claimed yet. */
  private claim(messageId: string | undefined, type: string): StreamBlock | undefined {
    if (!messageId) return undefined;
    const b = this.blocks.get(messageId)?.find((x) => x && x.type === type && !x.reconciled);
    if (b) b.reconciled = true;
    return b;
  }

  private handleAssistant(obj: Record<string, unknown>) {
    const msg = (obj.message ?? {}) as {id?: string; content?: unknown};
    const content = Array.isArray(msg.content) ? (msg.content as Record<string, unknown>[]) : [];
    for (const block of content) {
      switch (block.type) {
        case 'text': {
          const text = typeof block.text === 'string' ? block.text : '';
          const streamed = this.claim(msg.id, 'text');
          const key = streamed?.key ?? `${msg.id ?? 'msg'}:c${this.completeCounter++}`;
          if (!streamed && !text) break;
          this.emit({type: 'text', text, block: key});
          break;
        }
        case 'thinking': {
          const full = typeof block.thinking === 'string' ? block.thinking : '';
          const streamed = this.claim(msg.id, 'thinking');
          const key = streamed?.key ?? `${msg.id ?? 'msg'}:c${this.completeCounter++}`;
          const have = streamed?.text ?? '';
          // Only the part the deltas did not deliver; summarised/redacted thinking can be shorter
          // than what streamed, in which case the streamed text stands.
          if (full.length > have.length && full.startsWith(have)) this.emit({type: 'thinking-delta', text: full.slice(have.length), block: key});
          else if (!have && full) this.emit({type: 'thinking-delta', text: full, block: key});
          break;
        }
        case 'tool_use': {
          const id = String(block.id ?? '');
          if (!id || this.emittedTools.has(id)) break;
          this.emittedTools.add(id);
          const streamed = msg.id ? this.blocks.get(msg.id)?.find((x) => x && x.toolId === id) : undefined;
          if (streamed) streamed.reconciled = true;
          this.emit({type: 'tool-use', id, name: String(block.name ?? 'tool'), input: block.input ?? {}});
          break;
        }
        default:
          break;
      }
    }
  }

  private handleUser(obj: Record<string, unknown>) {
    const msg = (obj.message ?? {}) as {content?: unknown};
    if (!Array.isArray(msg.content)) return;
    for (const block of msg.content as Record<string, unknown>[]) {
      if (block?.type !== 'tool_result') continue;
      this.emit({
        type: 'tool-result',
        toolUseId: String(block.tool_use_id ?? ''),
        content: stringifyToolContent(block.content),
        isError: block.is_error === true,
      });
    }
  }

  private handleResult(obj: Record<string, unknown>) {
    const ok = obj.is_error !== true && obj.subtype === 'success';
    const errors = Array.isArray(obj.errors) ? (obj.errors as unknown[]).map(String).filter(Boolean) : [];
    const text = typeof obj.result === 'string' ? obj.result : '';
    const result: ClaudeResult = {
      type: 'result',
      ok,
      sessionId: String(obj.session_id ?? this.sessionId ?? ''),
      text,
      durationMs: typeof obj.duration_ms === 'number' ? obj.duration_ms : 0,
      costUsd: typeof obj.total_cost_usd === 'number' ? obj.total_cost_usd : undefined,
    };
    if (obj.structured_output !== undefined && obj.structured_output !== null) result.structured = obj.structured_output;
    if (!ok) result.error = errors.join('; ') || text || `claude finished with ${String(obj.subtype ?? 'an error')}`;
    const denials = Array.isArray(obj.permission_denials) ? obj.permission_denials.length : 0;
    if (denials) log('info', 'claude', 'tool calls denied by policy during run', {label: this.label, denials, details: obj.permission_denials});
    this.result = result;
    this.emit(result);
  }
}

/** Splits a byte stream into lines, keeping a partial trailing line until the next chunk. */
export class LineSplitter {
  private buf = '';
  push(chunk: string, onLine: (line: string) => void) {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).replace(/\r$/, '');
      this.buf = this.buf.slice(nl + 1);
      if (line.trim()) onLine(line);
    }
  }
  flush(onLine: (line: string) => void) {
    const rest = this.buf.trim();
    this.buf = '';
    if (rest) onLine(rest);
  }
}

const tail = (s: string, n = 1200) => (s.length > n ? '…' + s.slice(-n) : s);

/** Resolves with the final result event. Rejects (after logging) on spawn failure, timeout, abort,
 * or a process exit without a result. Non-JSON stdout lines are logged at warn and skipped. */
export const runClaude = async (opts: ClaudeRunOptions): Promise<ClaudeResult> => {
  if (opts.sessionId && opts.resume) throw new Error('runClaude: pass sessionId or resume, not both');
  if (opts.signal?.aborted) {
    log('info', 'claude', 'run not started: already aborted', {label: opts.label});
    throw new ClaudeRunError('claude run aborted before it started', 'aborted', {label: opts.label});
  }

  // Very long system prompts go through a temp file to stay under the per-argument limit.
  let systemPromptFile: string | null = null;
  if (opts.appendSystemPrompt && Buffer.byteLength(opts.appendSystemPrompt) > MAX_INLINE_SYSTEM_PROMPT) {
    systemPromptFile = path.join(os.tmpdir(), `studio-claude-${randomUUID()}.md`);
    fs.writeFileSync(systemPromptFile, opts.appendSystemPrompt);
    log('debug', 'claude', 'system prompt passed via file', {label: opts.label, bytes: Buffer.byteLength(opts.appendSystemPrompt)});
  }
  // The run's MCP servers go through a private file; their secrets stay ${VAR} placeholders that the
  // CLI fills from the run's environment.
  let mcpConfigFile: string | null = null;
  if (opts.mcpServers && Object.keys(opts.mcpServers).length) {
    mcpConfigFile = path.join(os.tmpdir(), `${MCP_CONFIG_PREFIX}${randomUUID()}.json`);
    try {
      fs.writeFileSync(mcpConfigFile, JSON.stringify({mcpServers: opts.mcpServers}), {mode: 0o600, flag: 'wx'});
    } catch (e) {
      log('error', 'claude', 'could not write the MCP configuration file', {label: opts.label, file: mcpConfigFile}, e);
      if (systemPromptFile) fs.rm(systemPromptFile, {force: true}, () => {});
      throw new ClaudeRunError(`could not prepare the agent's tools: ${(e as Error).message}`, 'spawn', {label: opts.label});
    }
    log('debug', 'claude', 'MCP servers passed via file', {label: opts.label, servers: Object.keys(opts.mcpServers)});
  }
  const args = buildArgs(opts, systemPromptFile, mcpConfigFile);
  const session = opts.sessionId ?? opts.resume;
  const t0 = performance.now();
  log('info', 'claude', 'run started', {
    label: opts.label,
    session,
    resume: !!opts.resume,
    model: opts.model ?? CONFIG.model,
    effort: opts.effort ?? CONFIG.effort,
    cwd: opts.cwd,
    promptChars: opts.prompt.length,
    timeoutMs: opts.timeoutMs,
  });
  log('debug', 'claude', 'spawn arguments', {label: opts.label, bin: CONFIG.claudeBin, args: args.map((a) => (a.length > 300 ? a.slice(0, 300) + '…' : a))});

  return new Promise<ClaudeResult>((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    if (shuttingDown) {
      cleanupFile();
      reject(new ClaudeRunError('the studio is shutting down', 'aborted', {label: opts.label}));
      return;
    }
    try {
      child = spawn(CONFIG.claudeBin, args, {cwd: opts.cwd, env: childEnv(opts), stdio: ['pipe', 'pipe', 'pipe']});
      track(child, opts.label, opts.cwd);
    } catch (e) {
      log('error', 'claude', 'spawn threw', {label: opts.label, bin: CONFIG.claudeBin, cwd: opts.cwd}, e);
      cleanupFile();
      reject(new ClaudeRunError(`could not start ${CONFIG.claudeBin}: ${(e as Error).message}`, 'spawn', {label: opts.label}));
      return;
    }

    let stderr = '';
    let settled = false;
    let stopReason: 'aborted' | 'timeout' | 'mcp' | null = null;
    let mcpFailure = '';
    let killTimer: NodeJS.Timeout | null = null;
    let exitTimer: NodeJS.Timeout | null = null;
    let nonJson = 0;
    let lastNonJson = '';
    const splitter = new LineSplitter();
    const normalizer = new StreamNormalizer(opts.label, (e) => {
      if (e.type === 'init' && opts.mcpServers) {
        const wanted = Object.keys(opts.mcpServers);
        if (!e.mcp) log('debug', 'claude', 'init event without MCP server status; assuming the servers load', {label: opts.label, servers: wanted});
        else {
          const bad = wanted.map((name) => e.mcp?.find((s) => s.name === name) ?? {name, status: 'missing'}).filter((s) => s.status !== 'connected');
          if (bad.length) {
            mcpFailure = bad.map((s) => `${s.name}: ${s.status}`).join(', ');
            log('error', 'claude', 'the agent could not reach its tools; stopping the run', {label: opts.label, servers: bad});
            stop('mcp');
          }
        }
      }
      if (e.type === 'result') {
        // The result is final; give the process a moment to exit on its own.
        exitTimer = setTimeout(() => {
          log('warn', 'claude', 'process still running after result; terminating', {label: opts.label, pid: child.pid});
          child.kill('SIGTERM');
        }, EXIT_AFTER_RESULT_MS);
      }
      try {
        opts.onEvent?.(e);
      } catch (err) {
        log('error', 'claude', 'onEvent handler threw', {label: opts.label, event: e.type}, err);
      }
    });

    function cleanupFile() {
      if (systemPromptFile) {
        fs.rm(systemPromptFile, {force: true}, (err) => {
          if (err) log('warn', 'claude', 'could not remove temp system prompt file', {file: systemPromptFile}, err);
        });
      }
      if (mcpConfigFile) {
        // Removed before the run settles, so a caller that sees the end of the run sees no file.
        try {
          fs.rmSync(mcpConfigFile, {force: true});
        } catch (err) {
          log('warn', 'claude', 'could not remove the MCP configuration file', {file: mcpConfigFile}, err);
        }
      }
    }

    const onLine = (line: string) => {
      let obj: unknown;
      try {
        obj = JSON.parse(line);
      } catch {
        nonJson++;
        lastNonJson = line.slice(0, 500);
        log('warn', 'claude', 'non-JSON line on stdout', {label: opts.label, line: line.slice(0, 300)});
        return;
      }
      if (!obj || typeof obj !== 'object') return;
      try {
        normalizer.handle(obj as Record<string, unknown>);
      } catch (err) {
        log('error', 'claude', 'failed to normalise stream event', {label: opts.label, line: line.slice(0, 300)}, err);
      }
    };

    const stop = (reason: 'aborted' | 'timeout' | 'mcp') => {
      if (stopReason || settled) return;
      stopReason = reason;
      log(reason === 'aborted' ? 'info' : 'warn', 'claude', reason === 'timeout' ? 'run timed out; interrupting' : reason === 'mcp' ? 'run without its tools; interrupting' : 'run aborted; interrupting', {
        label: opts.label,
        session,
        pid: child.pid,
        timeoutMs: opts.timeoutMs,
      });
      child.kill('SIGINT');
      killTimer = setTimeout(() => {
        log('warn', 'claude', 'process ignored SIGINT; sending SIGKILL', {label: opts.label, pid: child.pid});
        child.kill('SIGKILL');
      }, KILL_GRACE_MS);
    };

    const onAbort = () => stop('aborted');
    opts.signal?.addEventListener('abort', onAbort, {once: true});
    const timeoutTimer = opts.timeoutMs ? setTimeout(() => stop('timeout'), opts.timeoutMs) : null;

    const finish = () => {
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (exitTimer) clearTimeout(exitTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      cleanupFile();
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => splitter.push(chunk, onLine));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
      if (stderr.length > STDERR_TAIL_BYTES) stderr = stderr.slice(-STDERR_TAIL_BYTES);
    });
    child.stdin.on('error', (err) => {
      // EPIPE when the CLI exits before reading the whole prompt; the exit path reports the cause.
      log('warn', 'claude', 'stdin write failed', {label: opts.label, pid: child.pid}, err);
    });

    child.on('error', (err) => {
      if (settled) return;
      finish();
      log('error', 'claude', 'failed to start claude CLI', {label: opts.label, bin: CONFIG.claudeBin, cwd: opts.cwd}, err);
      reject(new ClaudeRunError(`could not start ${CONFIG.claudeBin}: ${err.message}`, 'spawn', {label: opts.label}));
    });

    // 'close' waits for stdio to close; a grandchild that inherited stdout (a background tool
    // process) could hold it open after the CLI itself exited, so 'exit' arms a fallback.
    child.on('exit', (code, signal) => {
      if (settled) return;
      setTimeout(() => {
        if (settled) return;
        log('warn', 'claude', 'stdout still open after the CLI exited; finishing without waiting for it', {label: opts.label, pid: child.pid});
        child.stdout.destroy();
        child.stderr.destroy();
        onClose(code, signal);
      }, STDIO_CLOSE_GRACE_MS);
    });
    child.on('close', (code, signal) => onClose(code, signal));

    function onClose(code: number | null, signal: NodeJS.Signals | null) {
      if (settled) return;
      splitter.flush(onLine);
      finish();
      const ms = Math.round(performance.now() - t0);
      const result = normalizer.result;
      const sessionId = result?.sessionId ?? normalizer.sessionId ?? session;
      // An interrupted CLI still reports an (error) result; the caller asked for the stop, so it
      // gets the stop. A result that succeeded before the interrupt landed stands, except when the
      // run had no tools: then whatever it reported was done without them.
      if (result && stopReason !== 'mcp' && (result.ok || !stopReason)) {
        log(result.ok ? 'info' : 'warn', 'claude', result.ok ? 'run finished' : 'run finished with an error result', {
          label: opts.label,
          session: sessionId,
          ms,
          durationMs: result.durationMs,
          costUsd: result.costUsd,
          exitCode: code,
          error: result.error,
          stderrTail: result.ok ? undefined : tail(stderr),
        });
        resolve(result);
        return;
      }
      const detail = {label: opts.label, sessionId, exitCode: code, signal, stderrTail: tail(stderr), costUsd: result?.costUsd};
      if (stopReason === 'mcp') {
        log('error', 'claude', 'run stopped: the agent could not reach its tools', {...detail, ms, servers: mcpFailure});
        reject(new ClaudeRunError(`the agent could not reach its tools (${mcpFailure})`, 'mcp', detail));
        return;
      }
      if (stopReason) {
        log(stopReason === 'timeout' ? 'error' : 'info', 'claude', stopReason === 'timeout' ? 'run timed out' : 'run stopped', {...detail, ms, interruptedResult: result?.error});
        reject(
          stopReason === 'timeout'
            ? new ClaudeRunError(`claude run timed out after ${Math.round((opts.timeoutMs ?? 0) / 1000)} s`, 'timeout', detail)
            : new ClaudeRunError('claude run was stopped', 'aborted', detail),
        );
        return;
      }
      const why = tail(stderr.trim(), 400) || (nonJson ? `unexpected output: ${lastNonJson}` : 'no output');
      log('error', 'claude', 'process exited without a result', {...detail, ms, nonJsonLines: nonJson});
      reject(new ClaudeRunError(`claude exited (${signal ?? `code ${code}`}) without a result: ${why}`, 'no-result', detail));
    }

    child.stdin.end(opts.prompt);
  });
};

// ---------------------------------------------------------------------------------------------
// Tool policy for agents that edit a project.
//
// Rule syntax verified empirically against Claude Code 2.1.325 with --model haiku, a scratch
// project, a fake stack dir and the exact flags runClaude passes (acceptEdits, prompts "none"):
//   - "//abs/path/**" is the absolute-path form in Read/Edit rules. Edit deny rules also stop
//     Write and shell redirections ("echo x > project.json" and ">>" were denied).
//   - Observed: Read + Grep of a stack file ALLOWED (Read rule; the stack is not a working dir);
//     Edit of a stack file, project.json or voice/timings.json DENIED ("directory that is denied
//     by your permission settings"); Edit of scenes/x.tsx ALLOWED; Write outside the project and
//     Read of /etc/hostname DENIED (outside the working dirs, nobody to approve).
//   - "Bash(node /abs/studio.mjs *)" ALLOWED "node /abs/studio.mjs check x"; the bare form needs
//     its own rule. "cd elsewhere && node …" and "cat /etc/hostname" were DENIED.
//   - acceptEdits auto-approves filesystem commands in the working dir: "touch" and
//     "node … && touch …" went through until FS_MUTATING_COMMANDS were denied explicitly; with
//     the deny list touch/sed -i/cp and the compound form are DENIED. Read-only commands inside
//     the project ("ls") and redirects into allowed files (scenes/) remain possible, which equals
//     what Read/Write already permit.
//   - The user's own settings are not loaded (settingSources "project,local" in runClaude): a
//     global allow of "Bash"/"Edit"/"Write" there re-opens everything, because allow rules from
//     all sources are merged.
//   - The default tool set of this CLI has no Glob/Grep (it searches through Bash); since Bash is
//     restricted, the policy enables them explicitly with --tools.
// ---------------------------------------------------------------------------------------------

/** The studio CLI agents may run through Bash. */
export const studioCliPath = () => path.join(CONFIG.studioDir, 'bin', 'studio.mjs');

/** Commands acceptEdits auto-approves inside the working directory (plus close relatives); they
 * could overwrite project.json or delete voice/ through Bash, so they are denied outright. */
const FS_MUTATING_COMMANDS = ['touch', 'mkdir', 'rm', 'rmdir', 'mv', 'cp', 'sed', 'ln', 'chmod', 'tee', 'truncate', 'dd', 'install', 'rsync'];

/** `//abs/path` form used by permission rules for absolute paths. */
const abs = (p: string) => '/' + path.resolve(p);

/** Tool permissions for agents that edit a project: read/write inside the project, read-only
 * stack + channel files, the studio CLI via Bash, nothing else. The stacks readable are those the
 * project's channel allows (and the default stack, which the runtime and promo assets use).
 * `opts.protect`: further project-relative globs the agent may read but not edit. */
export const projectToolPolicy = (
  projectDir: string,
  opts: {protect?: string[]} = {},
): Pick<ClaudeRunOptions, 'allowedTools' | 'disallowedTools' | 'addDirs' | 'env' | 'tools' | 'settingSources'> => {
  const dir = path.resolve(projectDir);
  const readOnly = [...stackReadDirs(projectChannel(dir).stacks), path.join(CONFIG.studioDir, 'runtime'), path.join(CONFIG.studioDir, 'server', 'prompts', 'promo')];
  const readOnlyFiles = [styleFileOf(dir), CONFIG.specFile];
  const cli = studioCliPath();
  const allowedTools = [
    `Read(${abs(dir)}/**)`,
    `Edit(${abs(dir)}/**)`,
    `Write(${abs(dir)}/**)`,
    ...readOnly.map((d) => `Read(${abs(d)}/**)`),
    ...readOnlyFiles.map((f) => `Read(${abs(f)})`),
    `Bash(node ${cli} *)`,
    `Bash(node ${cli})`,
  ];
  // The stack documents are generated on every open; an edit there would be lost and could mislead later agents.
  // The project's stored audio is changed through the studio (which keeps its registry and the
  // mix in step), never by editing files.
  const protectedInProject = ['project.json', STYLE_SNAPSHOT, 'tsconfig.json', ...stackProjectDocNames(), 'voice/**', 'assets/**', 'audio/**', '.studio/**', '.git/**', 'renders/**', 'exports/**', ...(opts.protect ?? [])];
  const disallowedTools = [
    ...protectedInProject.map((p) => `Edit(${abs(dir)}/${p})`),
    ...readOnly.map((d) => `Edit(${abs(d)}/**)`),
    ...readOnlyFiles.map((f) => `Edit(${abs(f)})`),
    ...FS_MUTATING_COMMANDS.map((c) => `Bash(${c} *)`),
    'WebFetch',
    'WebSearch',
  ];
  return {
    allowedTools,
    disallowedTools,
    addDirs: [],
    tools: 'Read,Edit,Write,Glob,Grep,Bash',
    settingSources: 'project,local',
    env: agentCliEnv(path.basename(dir)),
  };
};


// ---------- live process registry ----------
// Every CLI process (chat turns and build agents alike) is tracked so a studio shutdown never
// leaves an agent running unattended, still editing files and spending the subscription.
const live = new Map<ChildProcessWithoutNullStreams, {label: string; cwd: string}>();
let shuttingDown = false;

function track(child: ChildProcessWithoutNullStreams, label: string, cwd: string) {
  live.set(child, {label, cwd: path.resolve(cwd)});
  child.once('exit', () => live.delete(child));
}

/** Interrupts the agent processes working in `dir` (SIGINT, then SIGKILL after `graceMs`) and
 * waits for them to exit. Runs started afterwards are not affected. */
export const terminateClaudeIn = async (dir: string, graceMs = 4000): Promise<number> => {
  const root = path.resolve(dir);
  const mine = [...live].filter(([, v]) => v.cwd === root || v.cwd.startsWith(root + path.sep));
  if (!mine.length) return 0;
  log('info', 'claude', 'terminating the agent processes of one project', {dir: root, count: mine.length, labels: mine.map(([, v]) => v.label)});
  const exits = mine.map(([c]) => new Promise<void>((r) => (c.exitCode !== null || c.signalCode !== null ? r() : c.once('exit', () => r()))));
  for (const [c] of mine) c.kill('SIGINT');
  const timer = setTimeout(() => {
    for (const [c, v] of mine) {
      if (c.exitCode !== null || c.signalCode !== null) continue;
      log('warn', 'claude', 'agent process ignored SIGINT; sending SIGKILL', {label: v.label, pid: c.pid});
      c.kill('SIGKILL');
    }
  }, graceMs);
  await Promise.all(exits);
  clearTimeout(timer);
  return mine.length;
};

/** Interrupts every running agent process (SIGINT, then SIGKILL after `graceMs`) and refuses new runs. */
export const terminateAllClaude = async (graceMs = 4000): Promise<void> => {
  shuttingDown = true;
  if (!live.size) return;
  log('info', 'claude', 'terminating running agent processes', {count: live.size, labels: [...live.values()].map((v) => v.label)});
  const exits = [...live.keys()].map((c) => new Promise<void>((r) => (c.exitCode !== null || c.signalCode !== null ? r() : c.once('exit', () => r()))));
  for (const c of live.keys()) c.kill('SIGINT');
  const timer = setTimeout(() => {
    for (const [c, {label}] of live) {
      log('warn', 'claude', 'agent process ignored SIGINT at shutdown; sending SIGKILL', {label, pid: c.pid});
      c.kill('SIGKILL');
    }
  }, graceMs);
  await Promise.all(exits);
  clearTimeout(timer);
};

process.once('exit', () => {
  for (const c of live.keys()) c.kill('SIGKILL');
});
