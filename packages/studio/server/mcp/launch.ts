// Agent launches that carry tools. A launch exists from just before its agent process is spawned
// until the `finally` after it exits: it holds the run's token, the tools it may call, its scope
// (scene, time window, what it may change) and a ledger of what its calls did. Nothing of it is
// written to disk except the agent's MCP configuration file, which holds placeholders instead of
// the token and is removed by the agent runner when the run ends.
//
// The MCP server instance lives here; server.ts mounts it and registers the tools.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {MCP_SERVER_NAME, type SfxEngineId} from '../../shared/sound';
import type {SceneId} from '../../shared/types';
import {MCP_CONFIG_PREFIX, type McpServerConfig} from '../agent/claude';
import {CONFIG, studioUrl} from '../config';
import {log} from '../log';
import {createMcpServer, type McpLaunch as CoreLaunch} from './registry';

/** What a launch may do beyond calling its tools. */
export type McpScope = {
  /** Scene the launch works for; context reads default to it. */
  sceneId?: SceneId;
  /** Clips may only start inside this window (seconds on the timeline). */
  window?: {from: number; to: number};
  /** May change or remove only clips it placed itself or that `ownClips` names. */
  ownOnly: boolean;
  /** Clips an earlier run placed for this launch's scene (from the stage's record), which an
   * `ownOnly` launch may change and remove. Ownership is per clip: a sample may be shared. */
  ownClips?: string[];
  /** The plan for this scene's ambience bed, handed to the agent with the context. */
  bed?: {plan: 'lay' | 'covered' | 'none'; place?: string; window?: {from: number; to: number}; by?: SceneId; reuse?: {fromScene: SceneId} | null};
  limits: {renders: number; clips: number};
};

/** One thing a call did, in order; read by the run that opened the launch when it ends. */
export type SfxOp =
  | {op: 'render'; draft: string; engine: SfxEngineId; ms: number; ok: boolean}
  | {op: 'keep'; sample: string}
  | {op: 'place'; clip: string; sample: string; channel: string; start: number; createdChannel: boolean}
  | {op: 'change'; clip: string}
  | {op: 'remove'; clip?: string; sample?: string};

export type LaunchRole = 'chat' | 'soundDesigner';

/** The application's part of a launch. */
export type SoundLaunchContext = {
  projectId: string;
  role: LaunchRole;
  scope: McpScope;
  ledger: SfxOp[];
  /** Render budget given back when a render's caller left before seeing its result. */
  rendersUsed: number;
};
export type McpLaunch = CoreLaunch<SoundLaunchContext>;

export type McpLaunchHandle = {
  launch: McpLaunch;
  /** For runClaude's mcpServers: values hold ${VAR} placeholders the CLI fills from `env`. */
  mcpServers: Record<string, McpServerConfig>;
  /** Merged into the agent's environment: the launch token, and the server token when one is set. */
  env: Record<string, string>;
  /** "mcp__ensemble__<tool>" for each tool, for --allowedTools. */
  allowedTools: string[];
  /** Revokes the token and drops what the launch held. Idempotent. */
  close: () => void;
};

/** Per-server tool timeout of the agent CLI. Longer than the slowest call the server allows (a
 * render that waits its full turn in the engine queue and then runs to its wall clock limit), so
 * the CLI never gives up on a call the server is still finishing. */
export const MCP_TOOL_TIMEOUT_MS = 240_000;
/** A launch still open after this is closed by the sweep. */
export const LAUNCH_MAX_AGE_MS = 45 * 60_000;
/** An agent's configuration file older than this belongs to no running agent: no launch lives
 * this long. */
const STALE_CONFIG_MS = LAUNCH_MAX_AGE_MS + 5 * 60_000;
const SWEEP_EVERY_MS = 10 * 60_000;

const STUDIO_VERSION = (() => {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(CONFIG.studioDir, 'package.json'), 'utf8')).version ?? '0');
  } catch (e) {
    log('warn', 'mcp', 'could not read the Studio version for the tool server; reporting 0', {}, e);
    return '0';
  }
})();

export const mcp = createMcpServer<SoundLaunchContext>({
  name: MCP_SERVER_NAME,
  version: STUDIO_VERSION,
  log,
  internalMessage: 'the tool failed; see the Studio log',
});

const closeHooks: ((launch: McpLaunch, reason: string) => void)[] = [];
/** Runs `fn` whenever any launch closes (to drop what a module holds for it). */
export const onLaunchClose = (fn: (launch: McpLaunch, reason: string) => void) => {
  closeHooks.push(fn);
};

/** Opens a launch for one agent run. The caller passes the handle's parts to runClaude and calls
 * close() in the `finally` after the run. */
export const openMcpLaunch = (o: {projectId: string; role: LaunchRole; tools: readonly string[]; scope: McpScope; trace: string}): McpLaunchHandle => {
  const {launch, token} = mcp.openLaunch({
    role: o.role,
    tools: o.tools,
    trace: o.trace,
    context: {projectId: o.projectId, role: o.role, scope: o.scope, ledger: [], rendersUsed: 0},
    logFields: {projectId: o.projectId},
    onClose: (l, reason) => {
      for (const fn of closeHooks) {
        try {
          fn(l, reason);
        } catch (e) {
          log('error', 'mcp', 'a launch close hook threw', {trace: l.trace, projectId: l.projectId, reason}, e);
        }
      }
    },
  });
  ensureSweeping();
  const headers: Record<string, string> = {Authorization: 'Bearer ${ENSEMBLE_MCP_TOKEN}'};
  const env: Record<string, string> = {ENSEMBLE_MCP_TOKEN: token};
  if (CONFIG.token) {
    headers['x-ensemble-token'] = '${STUDIO_TOKEN}';
    env.STUDIO_TOKEN = CONFIG.token;
  }
  return {
    launch,
    mcpServers: {[MCP_SERVER_NAME]: {type: 'http', url: `${studioUrl()}/mcp`, headers, alwaysLoad: true, timeout: MCP_TOOL_TIMEOUT_MS}},
    env,
    allowedTools: o.tools.map((t) => `mcp__${MCP_SERVER_NAME}__${t}`),
    close: () => mcp.closeLaunch(launch, 'run ended'),
  };
};

export const launchOf = (token: string): McpLaunch | undefined => mcp.launchOf(token);

let sweepTimer: NodeJS.Timeout | null = null;
const ensureSweeping = () => {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    void sweepStale().catch((e) => log('warn', 'mcp', 'the periodic sweep failed', {}, e));
  }, SWEEP_EVERY_MS);
  sweepTimer.unref();
};

/** Shutdown: closes every open launch, so no agent keeps a way to call tools. */
export const closeAllLaunches = (): void => {
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
  const n = mcp.closeAll('shutdown');
  if (n) log('info', 'mcp', 'launches closed at shutdown', {count: n});
};

type Sweeper = {what: string; prefix: string; dir: () => string; maxAgeMs: number};
const sweepers: Sweeper[] = [{what: 'agent tool configuration', prefix: MCP_CONFIG_PREFIX, dir: () => os.tmpdir(), maxAgeMs: STALE_CONFIG_MS}];
/** Adds a kind of temporary entry (files or folders named `prefix…` in `dir()`) the sweep removes
 * once it is older than `maxAgeMs`, which must exceed the longest job that could still use it. */
export const sweepTemporaries = (s: Sweeper) => {
  if (!sweepers.some((x) => x.prefix === s.prefix)) sweepers.push(s);
};

/** Removes what agent runs and engine jobs of an earlier process left in the temporary folders,
 * and closes launches that outlived their run. Runs at start-up and then every few minutes. */
export const sweepStale = async (now = Date.now()): Promise<{removed: number; expired: number}> => {
  let removed = 0;
  for (const s of sweepers) {
    let names: string[];
    const dir = s.dir();
    try {
      names = (await fs.promises.readdir(dir)).filter((n) => n.startsWith(s.prefix));
    } catch (e) {
      log('warn', 'mcp', 'could not list a temporary folder for leftovers', {dir, what: s.what}, e);
      continue;
    }
    for (const name of names) {
      const p = path.join(dir, name);
      try {
        const st = await fs.promises.lstat(p);
        // Another user's entries in a shared temporary folder are theirs to clean up.
        if (typeof process.getuid === 'function' && st.uid !== process.getuid()) continue;
        if (now - st.mtimeMs < s.maxAgeMs) continue;
        await fs.promises.rm(p, {recursive: true, force: true});
        removed++;
      } catch (e) {
        log('warn', 'mcp', 'could not remove a leftover temporary entry', {path: p, what: s.what}, e);
      }
    }
  }
  const expired = mcp.sweepAged(LAUNCH_MAX_AGE_MS, now);
  if (removed) log('info', 'mcp', 'leftovers of earlier agent runs removed', {removed});
  else log('debug', 'mcp', 'sweep found nothing stale', {expired});
  return {removed, expired};
};
