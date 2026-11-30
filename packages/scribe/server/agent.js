// Runs the script agent: the locally installed Claude Code CLI, headless (`claude -p`, stream-json),
// on the user's own sign-in.
//
// The agent is sandboxed by the CLI itself (behaviour checked against Claude Code 2.1.329):
//   --restricted        no user, project or local settings files (so no hooks, no global allow
//                       rules, no CLAUDE.md), and the file tools are confined to the working
//                       directories; reads and writes elsewhere are denied.
//   --tools             file tools only: nothing that runs programs, reaches the web or loads a
//                       skill. Skills the user names reach the agent as text in the system prompt.
//   --add-dir + deny    the folders of those skills are readable (skills refer to their own files)
//                       but Edit/Write there are denied through --settings, which restricted mode keeps.
//   --system-prompt-snapshot off
//                       the appended system prompt is sent fresh each turn; with the default, a
//                       resumed conversation would keep the instructions of its first turn.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { logger } from './log.js';

const log = logger('agent');
export const TOOLS = 'Read,Edit,Write,Glob,Grep';
const KILL_GRACE_MS = 5000;
const EXIT_AFTER_RESULT_MS = 15000;
const STDERR_TAIL = 8192;
/** Linux MAX_ARG_STRLEN is 128 KiB per argument; a longer system prompt goes through a file. */
const MAX_INLINE_PROMPT = 100_000;

/** Identity variables of a parent Claude Code session (when Ensemble itself runs inside one). */
const PARENT_SESSION_ENV = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_BRIDGE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_PID', 'CLAUDE_EFFORT'];

/** `//abs/path` is the absolute-path form of permission rules. */
const ruleAbs = (p) => `/${path.resolve(p)}`;

/**
 * The CLI arguments of one run. Pure.
 * @param {{model: string, effort: string, sessionId?: string, resume?: string, fork?: boolean, systemPromptFile?: string | null, systemPrompt?: string, readDirs?: string[]}} o
 *   readDirs: folders the agent may read but not change (the folders of the skills in the prompt)
 */
export function buildArgs(o) {
  const settings = {
    // Restricted mode reads no settings files; these exclusions are a second line for CLAUDE.md files above the working folder.
    claudeMdExcludes: ['**/CLAUDE.md', '**/CLAUDE.local.md'],
    ...(o.readDirs?.length ? { permissions: { deny: o.readDirs.flatMap((d) => [`Edit(${ruleAbs(d)}/**)`, `Write(${ruleAbs(d)}/**)`]) } } : {}),
  };
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--restricted'];
  args.push('--permission-mode', 'acceptEdits', '--permission-prompts', 'none', '--strict-mcp-config', '--tools', TOOLS);
  args.push('--system-prompt-snapshot', 'off', '--settings', JSON.stringify(settings));
  for (const d of o.readDirs ?? []) args.push('--add-dir', d);
  if (o.resume) {
    args.push('--resume', o.resume);
    if (o.fork) args.push('--fork-session');
  } else if (o.sessionId) args.push('--session-id', o.sessionId);
  if (o.systemPromptFile) args.push('--append-system-prompt-file', o.systemPromptFile);
  else if (o.systemPrompt) args.push('--append-system-prompt', o.systemPrompt);
  args.push('--model', o.model, '--effort', o.effort);
  return args;
}

/** A tool call as a few words for the chat. */
export function activityLabel(name, input) {
  const file = typeof input?.file_path === 'string' ? path.basename(input.file_path) : '';
  if (name === 'Read') return file === 'script.md' ? 'Reading the script' : `Reading ${file || 'a file'}`;
  if (name === 'Edit' || name === 'Write') return file === 'script.md' ? 'Editing the script' : `Writing ${file || 'a file'}`;
  if (name === 'Grep' || name === 'Glob') return 'Searching';
  return `Using ${name}`;
}

/**
 * Turns stream-json objects into the events the chat needs. Streamed text arrives as deltas; a
 * complete assistant message repeats it, and is used only for text that was not streamed.
 */
export class StreamParser {
  /** @param {(e: object) => void} emit */
  constructor(emit) {
    this.emit = emit;
    this.message = null;
    /** api message id → the streamed text of each block */
    this.streamed = new Map();
    this.blocks = new Map();
    this.result = null;
    this.sessionId = null;
  }

  handle(obj) {
    if (typeof obj.session_id === 'string') this.sessionId = obj.session_id;
    if (obj.parent_tool_use_id) return; // subagent traffic
    switch (obj.type) {
      case 'system':
        if (obj.subtype === 'init') this.emit({ type: 'init', sessionId: String(obj.session_id ?? ''), model: obj.model, skills: Array.isArray(obj.skills) ? obj.skills.length : 0 });
        return;
      case 'stream_event': {
        const ev = obj.event ?? {};
        if (ev.type === 'message_start') {
          this.message = ev.message?.id ?? `m${this.streamed.size}`;
          this.streamed.set(this.message, new Map());
        } else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text && this.message) {
          const blocks = this.streamed.get(this.message);
          const key = `${this.message}:${ev.index}`;
          blocks.set(ev.index, (blocks.get(ev.index) ?? '') + ev.delta.text);
          this.emit({ type: 'text-delta', text: ev.delta.text, block: key });
        }
        return;
      }
      case 'assistant': {
        const id = obj.message?.id;
        const streamedTexts = new Set(id && this.streamed.has(id) ? this.streamed.get(id).values() : []);
        for (const [i, b] of (obj.message?.content ?? []).entries()) {
          if (b?.type === 'text' && typeof b.text === 'string' && b.text && !streamedTexts.has(b.text)) this.emit({ type: 'text', text: b.text, block: `${id}:full${i}` });
          else if (b?.type === 'tool_use') this.emit({ type: 'tool', name: b.name, input: b.input });
        }
        return;
      }
      case 'result': {
        const ok = obj.subtype === 'success' && obj.is_error !== true;
        const errors = Array.isArray(obj.errors) ? obj.errors.map(String) : [];
        this.result = {
          type: 'result',
          ok,
          text: typeof obj.result === 'string' ? obj.result : '',
          sessionId: String(obj.session_id ?? this.sessionId ?? ''),
          costUsd: typeof obj.total_cost_usd === 'number' ? obj.total_cost_usd : undefined,
          durationMs: typeof obj.duration_ms === 'number' ? obj.duration_ms : undefined,
          denials: Array.isArray(obj.permission_denials) ? obj.permission_denials.length : 0,
          error: ok ? undefined : errors.join('; ') || (typeof obj.result === 'string' && obj.result) || `the agent finished with ${obj.subtype ?? 'an error'}`,
        };
        this.emit(this.result);
        return;
      }
      default:
        return;
    }
  }
}

export class AgentRunError extends Error {
  /** @param {string} message @param {'spawn' | 'aborted' | 'timeout' | 'no-result'} kind @param {object} [detail] */
  constructor(message, kind, detail = {}) {
    super(message);
    this.name = 'AgentRunError';
    this.kind = kind;
    this.detail = detail;
  }
}

export const isMissingSession = (text) => typeof text === 'string' && /no conversation found/i.test(text);

const live = new Set();
let shuttingDown = false;

/**
 * Runs one turn. Resolves with the result event (which may report an error); rejects with an
 * AgentRunError when the CLI cannot start, is stopped, times out or ends without a result.
 * @param {{label: string, cwd: string, prompt: string, claudeBin?: string, signal?: AbortSignal, timeoutMs?: number, onEvent?: (e: any) => void} & Parameters<typeof buildArgs>[0]} o
 */
export function runClaude(o) {
  const bin = o.claudeBin ?? 'claude';
  let promptFile = null;
  if (o.systemPrompt && Buffer.byteLength(o.systemPrompt) > MAX_INLINE_PROMPT) {
    promptFile = path.join(os.tmpdir(), `scribe-agent-${process.pid}-${Date.now()}.md`);
    fs.writeFileSync(promptFile, o.systemPrompt);
  }
  const args = buildArgs({ ...o, systemPromptFile: promptFile });
  const env = { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
  for (const k of PARENT_SESSION_ENV) delete env[k];
  const t0 = performance.now();
  log.info('agent run started', { label: o.label, model: o.model, effort: o.effort, resume: Boolean(o.resume), fork: Boolean(o.fork), promptChars: o.prompt.length, systemChars: o.systemPrompt?.length ?? 0 });
  log.debug('agent arguments', { label: o.label, bin, args: args.map((a) => (a.length > 300 ? `${a.slice(0, 300)}…` : a)) });

  return new Promise((resolve, reject) => {
    const cleanup = () => promptFile && fs.rm(promptFile, { force: true }, (err) => err && log.warn('could not remove a temporary prompt file', { err, file: promptFile }));
    if (shuttingDown) {
      cleanup();
      return reject(new AgentRunError('Scribe is shutting down', 'aborted'));
    }
    if (o.signal?.aborted) {
      cleanup();
      return reject(new AgentRunError('stopped before it started', 'aborted'));
    }
    let child;
    try {
      child = spawn(bin, args, { cwd: o.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      cleanup();
      log.error('the agent could not be started', { err, bin });
      return reject(new AgentRunError(`could not start ${bin}: ${err.message}`, 'spawn'));
    }
    live.add(child);
    let stderr = '';
    let buf = '';
    let settled = false;
    let stopReason = null;
    const timers = [];
    const parser = new StreamParser((e) => {
      if (e.type === 'result') timers.push(setTimeout(() => (log.warn('agent still running after its result; stopping it', { label: o.label }), child.kill('SIGTERM')), EXIT_AFTER_RESULT_MS));
      try {
        o.onEvent?.(e);
      } catch (err) {
        log.error('an agent event handler failed', { err, label: o.label, event: e.type });
      }
    });
    const onLine = (line) => {
      if (!line.trim()) return;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        log.warn('non-JSON line from the agent', { label: o.label, line: line.slice(0, 300) });
        return;
      }
      try {
        if (obj && typeof obj === 'object') parser.handle(obj);
      } catch (err) {
        log.error('could not read an agent event', { err, label: o.label, line: line.slice(0, 300) });
      }
    };
    const stop = (reason) => {
      if (stopReason || settled) return;
      stopReason = reason;
      log[reason === 'timeout' ? 'warn' : 'info'](reason === 'timeout' ? 'agent timed out; interrupting it' : 'agent stopped by the user', { label: o.label, pid: child.pid });
      child.kill('SIGINT');
      timers.push(setTimeout(() => (log.warn('agent ignored SIGINT; killing it', { label: o.label }), child.kill('SIGKILL')), KILL_GRACE_MS));
    };
    const onAbort = () => stop('aborted');
    o.signal?.addEventListener('abort', onAbort, { once: true });
    if (o.timeoutMs) timers.push(setTimeout(() => stop('timeout'), o.timeoutMs));

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        onLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL);
    });
    child.stdin.on('error', (err) => log.warn('could not write the prompt to the agent', { err, label: o.label }));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      live.delete(child);
      for (const t of timers) clearTimeout(t);
      cleanup();
      log.error('the agent could not be started', { err, bin, label: o.label });
      reject(new AgentRunError(err.code === 'ENOENT' ? 'Claude Code is not installed (the claude command was not found). Home shows how to install it.' : `could not start ${bin}: ${err.message}`, 'spawn'));
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      live.delete(child);
      if (buf) onLine(buf);
      for (const t of timers) clearTimeout(t);
      o.signal?.removeEventListener('abort', onAbort);
      cleanup();
      const ms = Math.round(performance.now() - t0);
      const result = parser.result;
      const detail = { label: o.label, exitCode: code, signal, stderrTail: stderr.slice(-1200) };
      if (result && (result.ok || !stopReason)) {
        log[result.ok ? 'info' : 'warn'](result.ok ? 'agent run finished' : 'agent run finished with an error', { label: o.label, ms, costUsd: result.costUsd, denials: result.denials, error: result.error, stderrTail: result.ok ? undefined : detail.stderrTail });
        if (!result.ok && isMissingSession(stderr)) result.error = `${result.error} (${stderr.trim().slice(-200)})`;
        return resolve(result);
      }
      if (stopReason) {
        log[stopReason === 'timeout' ? 'error' : 'info'](stopReason === 'timeout' ? 'agent run timed out' : 'agent run stopped', { ...detail, ms });
        return reject(new AgentRunError(stopReason === 'timeout' ? `the agent did not finish within ${Math.round((o.timeoutMs ?? 0) / 60000)} minutes` : 'stopped', stopReason, detail));
      }
      log.error('the agent exited without a result', { ...detail, ms });
      reject(new AgentRunError(`the agent exited (${signal ?? `code ${code}`}) without a result: ${stderr.trim().slice(-400) || 'no output'}`, 'no-result', detail));
    });
    child.stdin.end(o.prompt);
  });
}

/** Stops every running agent (SIGINT, then SIGKILL) and refuses new runs. */
export async function stopAllAgents(graceMs = 4000) {
  shuttingDown = true;
  if (!live.size) return;
  log.info('stopping running agents', { count: live.size });
  const exits = [...live].map((c) => new Promise((r) => (c.exitCode !== null || c.signalCode !== null ? r() : c.once('exit', r))));
  for (const c of live) c.kill('SIGINT');
  const timer = setTimeout(() => {
    for (const c of live) c.kill('SIGKILL');
  }, graceMs);
  await Promise.all(exits);
  clearTimeout(timer);
}

process.once('exit', () => {
  for (const c of live) c.kill('SIGKILL');
});
