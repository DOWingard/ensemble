// Studio server entry: one process serving the REST API, the WebSocket hub and (through Vite in
// middleware mode) the React client plus live scene modules with hot reload.
import http from 'node:http';
import path from 'node:path';
import {setLogger} from '@ensemble/fx';
import {lockServer} from '@ensemble/lock';
import express from 'express';
import {createServer as createViteServer, type ViteDevServer} from 'vite';
import viteConfig from '../vite.config';
import type {Health} from '../shared/types';
import {agentState, stopAgent} from './agent/chat';
import {terminateAllClaude} from './agent/claude';
import {recoverInterruptedBuilds} from './build/pipeline';
import {recoverInterruptedSound} from './build/sound';
import {CONFIG, checkConfig, studioUrl} from './config';
import {allowedHosts, attachHub, closeHub} from './hub';
import {log} from './log';
import {closeAllLaunches, sweepStale} from './mcp/launch';
import {mcpRouter} from './mcp/server';
import {modulePath} from './modules';
import {unwatchKeywords, watchKeywords} from './keywords';
import {listProjects, loadVoiceTimeline} from './projects/store';
import {unwatchAll} from './projects/watch';
import {initRenderQueue} from './render/queue';
import {stopAllGenerations} from './promo/generate';
import {initPromo} from './promo/view';
import {recoverRevoices} from './revoice/job';
import {apiRouter, cleanupStaleUploads} from './routes';
import {terminateAllChildren} from './children';
import {closeBrowsers} from './render/browser';
import {stopEngines} from './sfx/engines';
import {kernelStartup} from './verse/kernel-build';
import {ensureVerse} from './verse/project';
import {drainOutboxes} from './verse/writeback';

const SHUTDOWN_GRACE_MS = 10_000;

let server: http.Server | null = null;
let vite: ViteDevServer | null = null;
let shuttingDown = false;

process.on('unhandledRejection', (reason) => {
  log('error', 'server', 'unhandled promise rejection', {}, reason);
});
// A local single-user tool should survive a bug in one subsystem (a running build or chat turn is
// worth more than a clean crash); the failure is logged with its stack.
process.on('uncaughtException', (e) => {
  log('error', 'server', 'uncaught exception', {}, e);
});

const stopBusyAgents = async () => {
  let ids: string[] = [];
  try {
    ids = (await listProjects()).map((p) => p.id);
  } catch (e) {
    log('error', 'server', 'could not list projects while stopping agents', {}, e);
  }
  const busy = ids.filter((id) => {
    try {
      return agentState(id).busy;
    } catch {
      return false;
    }
  });
  if (!busy.length) return;
  log('info', 'server', 'stopping busy agents', {projects: busy});
  await Promise.allSettled(
    busy.map((id) =>
      stopAgent(id).catch((e) => {
        log('error', 'server', 'could not stop an agent during shutdown', {id}, e);
      }),
    ),
  );
};

const shutdown = async (signal: string) => {
  if (shuttingDown) {
    log('warn', 'server', 'second shutdown signal; exiting immediately', {signal});
    process.exit(1);
  }
  shuttingDown = true;
  log('info', 'server', 'shutting down', {signal});
  const force = setTimeout(() => {
    log('error', 'server', 'graceful shutdown timed out; forcing exit', {graceMs: SHUTDOWN_GRACE_MS});
    process.exit(1);
  }, SHUTDOWN_GRACE_MS);
  force.unref();
  const step = async (name: string, fn: () => Promise<unknown> | unknown) => {
    try {
      await fn();
    } catch (e) {
      log('error', 'server', `shutdown step failed: ${name}`, {}, e);
    }
  };
  await step('stop agents', stopBusyAgents);
  await step('stop promo generations', async () => stopAllGenerations());
  // An agent that is being stopped must not get one more tool call through.
  await step('close the agent tool launches', () => closeAllLaunches());
  // Build agents are not chat turns; this also catches anything stopBusyAgents missed.
  await step('terminate agent processes', () => terminateAllClaude());
  await step('terminate tool processes', () => terminateAllChildren());
  await step('stop the sound engines', () => stopEngines());
  await step('close headless browsers', () => closeBrowsers('shutdown'));
  await step('unwatch projects', unwatchAll);
  await step('unwatch keywords', unwatchKeywords);
  await step('close websocket hub', closeHub);
  await step('close vite', () => vite?.close());
  await step('close http server', () => {
    if (!server) return;
    const s = server;
    const closed = new Promise<void>((resolve) => s.close(() => resolve()));
    s.closeAllConnections();
    return closed;
  });
  log('info', 'server', 'shutdown complete');
  process.exit(0);
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

const main = async () => {
  const t0 = performance.now();
  // The effects package logs through the studio's logger, in the studio's format.
  setLogger(log);
  let health: Health;
  try {
    health = checkConfig();
    await loadVoiceTimeline();
  } catch (e) {
    log('error', 'server', 'startup configuration invalid; exiting', {}, e);
    process.exit(1);
  }

  const app = express();
  app.disable('x-powered-by');
  const httpServer = http.createServer(app);
  server = httpServer;
  // Before any handler is attached: the lock runs ahead of the API, Vite's file serving and both
  // WebSocket upgrade paths.
  lockServer(httpServer, {hosts: allowedHosts(), token: CONFIG.token, log: (level, message, extra) => log(level, 'lock', message, extra)});
  // Large audio uploads over a slow disk should not be cut off; responses (exports) may also be long.
  httpServer.requestTimeout = 30 * 60_000;

  // The tool server agents call; it has its own request format and is not part of the API.
  app.use('/mcp', mcpRouter());
  app.use('/api', apiRouter({health: () => health}));
  // MathJax and its fonts for the preview, from the installed packages (renders get the same
  // folders linked into their bundle), so typeset maths needs no network.
  app.use('/mathjax', express.static(modulePath('mathjax'), {fallthrough: false, maxAge: '1d'}));
  app.use('/mathjax-fonts', express.static(modulePath('@mathjax/mathjax-newcm-font/..'), {fallthrough: false, maxAge: '1d'}));

  // The configuration is imported, not loaded from its file: loading it from the file makes Vite
  // write a compiled copy beside the application's modules, which an installed copy cannot do.
  vite = await createViteServer({
    ...viteConfig,
    configFile: false,
    server: {...viteConfig.server, middlewareMode: true, hmr: {server: httpServer}},
    logLevel: 'info',
  });
  app.use(vite.middlewares);
  log('info', 'server', 'vite middleware ready', {root: vite.config.root, cacheDir: vite.config.cacheDir});

  attachHub(httpServer);

  try {
    initPromo();
    log('info', 'server', 'promo assets initialised');
  } catch (e) {
    log('error', 'server', 'promo assets failed to initialise; the Assets tab will not update live', {}, e);
  }
  try {
    initRenderQueue();
    log('info', 'server', 'render queue initialised');
  } catch (e) {
    log('error', 'server', 'render queue failed to initialise; clips will not render', {}, e);
  }
  try {
    watchKeywords();
  } catch (e) {
    log('error', 'server', 'keyword registry failed to start; / keywords are unavailable', {}, e);
  }
  await cleanupStaleUploads().catch((e) => log('warn', 'server', 'stale upload cleanup failed', {}, e));
  // First: a voiceover replacement the last run left unfinished also left its project "building",
  // and it is put back in order as a replacement, not marked as an interrupted build.
  try {
    await recoverRevoices();
  } catch (e) {
    log('error', 'server', 'could not recover interrupted voiceover replacements', {}, e);
  }
  try {
    await recoverInterruptedBuilds();
    log('info', 'server', 'interrupted builds recovered');
  } catch (e) {
    log('error', 'server', 'could not recover interrupted builds', {}, e);
  }
  void sweepStale().catch((e) => log('warn', 'server', 'leftovers of earlier agent tool launches could not be removed', {}, e));
  void recoverInterruptedSound().catch((e) => log('error', 'server', 'could not recover interrupted sound stages', {}, e));

  httpServer.on('error', (e: NodeJS.ErrnoException) => {
    log('error', 'server', e.code === 'EADDRINUSE' ? 'port already in use (set STUDIO_PORT)' : 'http server error', {host: CONFIG.host, port: CONFIG.port}, e);
    if (!httpServer.listening) process.exit(1);
  });
  await new Promise<void>((resolve) => httpServer.listen(CONFIG.port, CONFIG.host, resolve));
  log('info', 'server', 'studio ready', {url: studioUrl(), ms: Math.round(performance.now() - t0), projectsDir: CONFIG.projectsDir});

  // The Channelverse, once the studio answers: none of this holds up the start, and a failure
  // leaves the studio working without it.
  void (async () => {
    const step = async (name: string, fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        log('error', 'server', `Channelverse start-up step failed: ${name}`, {}, e);
      }
    };
    await step('open the Channelverse', ensureVerse);
    await step('pick up an unfinished Channelverse job', kernelStartup);
    await step('apply write-backs that were put aside', drainOutboxes);
  })();
};

main().catch((e) => {
  log('error', 'server', 'startup failed', {}, e);
  process.exit(1);
});
