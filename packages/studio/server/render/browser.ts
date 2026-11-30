// The headless browsers renders run in, and who may render when.
//
// Lanes. A lane is a browser process with a queue of its own: what runs in a lane has that browser
// to itself for as long as it runs. Lane 0 is the browser everything shares (the full render, the
// MP4 assembly, final stills, pages of the Channelverse, and the draft pages beside them); the
// other lanes exist only for clips, so that two clips render at once without sharing a browser.
//
// Pages. However the work is spread over lanes, only so many pages draw at once (a lane's render
// and every draft page count one each): each draws on a processor thread and holds its scene's
// textures in video memory.
import {AsyncLocalStorage} from 'node:async_hooks';
import {ensureBrowser, openBrowser} from '@remotion/renderer';
import type {HeadlessBrowser} from '@remotion/renderer';
import {CONFIG, SOFTWARE_GL, setGlFallback} from '../config';
import {log} from '../log';

/** The browser of each lane that has one open. */
const browsers = new Map<number, Promise<HeadlessBrowser>>();
// The lane everything inside a lane's run belongs to, however deep and however asynchronous.
const laneOf = new AsyncLocalStorage<number>();
/** The lane the caller runs in; what runs in no lane uses the shared browser of lane 0. */
const currentLane = (): number => laneOf.getStore() ?? 0;

// Evaluated in the browser as text: a function would be rewritten by the TypeScript loader with
// helpers that do not exist in the page.
const GL_PROBE = `(() => {
  const canvas = document.createElement('canvas');
  const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
  if (!gl) return {ok: false, renderer: null};
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  return {ok: true, renderer: info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : null};
})()`;

/**
 * Asks the browser for a WebGL context, which every 3D scene needs. Returns null when the question
 * itself could not be asked (then nothing is concluded about the backend).
 */
const probeGl = async (browser: HeadlessBrowser, gl: string): Promise<{ok: boolean; renderer: string | null} | null> => {
  const t0 = performance.now();
  let page: Awaited<ReturnType<HeadlessBrowser['newPage']>> | null = null;
  try {
    page = await browser.newPage({context: () => null, logLevel: 'error', indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => undefined});
    const result = (await page.evaluate(GL_PROBE)) as {ok: boolean; renderer: string | null};
    log('debug', 'render.browser', 'graphics backend probed', {gl, ...result, ms: Math.round(performance.now() - t0)});
    return result;
  } catch (e) {
    log('warn', 'render.browser', 'could not probe the graphics backend; keeping it as configured', {gl}, e);
    return null;
  } finally {
    try {
      await page?.close();
    } catch (e) {
      log('debug', 'render.browser', 'probe page close failed', {error: (e as Error).message});
    }
  }
};

const launch = async (lane: number): Promise<HeadlessBrowser> => {
  const t0 = performance.now();
  let lastPct = -1;
  // First use downloads Remotion's pinned headless shell into node_modules/.remotion.
  const status = await ensureBrowser({
    logLevel: 'error',
    onBrowserDownload: ({chromeMode}) => {
      log('info', 'render.browser', 'downloading headless browser (first use)', {chromeMode});
      return {
        version: null,
        onProgress: ({percent, downloadedBytes, totalSizeInBytes, alreadyAvailable}) => {
          const pct = Math.floor(percent * 10) * 10;
          if (pct !== lastPct) {
            lastPct = pct;
            log('info', 'render.browser', 'headless browser download progress', {pct, downloadedBytes, totalSizeInBytes, alreadyAvailable});
          }
        },
      };
    },
  });
  // Remotion installs SIGINT/SIGTERM/SIGHUP handlers that exit the process at once, which would cut
  // the studio's graceful shutdown short (agents killed mid-turn, transcripts not persisted). Its
  // 'exit' hook that kills Chrome is kept; the studio closes the browser itself during shutdown.
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  const before = new Map(signals.map((s) => [s, new Set(process.listeners(s))]));
  let gl = CONFIG.gl;
  let browser = await openBrowser('chrome', {logLevel: 'error', chromiumOptions: {gl}});
  let probe = await probeGl(browser, gl);
  if (probe && !probe.ok && gl !== SOFTWARE_GL) {
    // No GPU context with the configured backend (no driver, a virtual machine, a remote session):
    // renders would fail on the first 3D scene. Software rendering is slower but always works.
    log('warn', 'render.browser', 'the graphics backend cannot create a WebGL context; falling back to software rendering', {failed: gl, fallback: SOFTWARE_GL});
    try {
      await browser.close({silent: true});
    } catch (e) {
      log('debug', 'render.browser', 'closing the browser of the failed backend failed', {error: (e as Error).message});
    }
    setGlFallback(gl, SOFTWARE_GL);
    gl = SOFTWARE_GL;
    browser = await openBrowser('chrome', {logLevel: 'error', chromiumOptions: {gl}});
    probe = await probeGl(browser, gl);
    if (probe && !probe.ok) log('error', 'render.browser', 'software rendering cannot create a WebGL context either; 3D scenes will fail to render', {gl});
  } else if (probe && !probe.ok) {
    log('error', 'render.browser', 'the software graphics backend cannot create a WebGL context; 3D scenes will fail to render', {gl});
  }
  for (const s of signals) {
    for (const l of process.listeners(s)) {
      if (before.get(s)!.has(l)) continue;
      process.removeListener(s, l);
      log('debug', 'render.browser', 'removed a signal handler installed by the renderer', {signal: s});
    }
  }
  browser.on('closed', () => {
    log('warn', 'render.browser', 'headless browser closed; the next render opens a new one', {lane});
    // Only when the lane still points at this browser: a reset may have opened the next one already.
    void browsers.get(lane)?.then(
      (current) => {
        if (current === browser) browsers.delete(lane);
      },
      () => undefined,
    );
  });
  log('info', 'render.browser', 'headless browser ready', {lane, status: status.type, gl, configured: CONFIG.glState.configured, renderer: probe?.renderer ?? null, ms: Math.round(performance.now() - t0)});
  return browser;
};

/** The browser of `lane` (default: the lane the caller runs in), opened on first use. */
export const getBrowser = async (lane: number = currentLane()): Promise<HeadlessBrowser> => {
  let p = browsers.get(lane);
  if (!p) {
    p = launch(lane);
    browsers.set(lane, p);
  }
  try {
    return await p;
  } catch (e) {
    log('error', 'render.browser', 'could not start the headless browser', {lane}, e);
    if (browsers.get(lane) === p) browsers.delete(lane);
    throw e;
  }
};

/** Closes the browser of `lane` (default: the caller's) after a crash-like failure; the next use opens a new one. */
export const resetBrowser = async (reason: string, lane: number = currentLane()): Promise<void> => {
  const p = browsers.get(lane);
  browsers.delete(lane);
  if (!p) return;
  log('warn', 'render.browser', 'resetting headless browser', {reason, lane});
  try {
    await (await p).close({silent: true});
  } catch (e) {
    log('debug', 'render.browser', 'browser close failed (already gone?)', {reason, lane, error: (e as Error).message});
  }
};

/** Closes every lane's browser (at shutdown). */
export const closeBrowsers = async (reason: string): Promise<void> => {
  await Promise.all([...browsers.keys()].map((lane) => resetBrowser(reason, lane)));
};

/**
 * Closes a browser only when it is still `instance`. Several pages render at once: when the
 * browser dies they all fail, and only the first of them may close it. A later one would close
 * the browser the retries have just opened.
 */
export const resetBrowserIf = async (instance: unknown, reason: string): Promise<void> => {
  for (const [lane, p] of browsers) {
    let current: HeadlessBrowser;
    try {
      current = await p;
    } catch {
      continue; // the launch failed; getBrowser has already cleared it
    }
    if (current === instance && browsers.get(lane) === p) {
      await resetBrowser(reason, lane);
      return;
    }
  }
  log('debug', 'render.browser', 'browser already replaced; not resetting it again', {reason});
};

/** Errors that mean the browser or its connection died, not that the scene is broken. */
export const isBrowserFailure = (e: unknown) =>
  /Target closed|Browser closed|Session closed|Protocol error|Connection closed|ECONNRESET|socket hang up|browser has disconnected|Navigation failed because browser/i.test(
    String((e as Error)?.message ?? e),
  );

// ---------- pages ----------

let pagesBusy = 0;
const pageWaiters: (() => void)[] = [];

/**
 * Runs `fn` as one of the pages that may draw at once (first come, first served). What already
 * runs in a lane holds its page, so a call from inside a lane runs directly: waiting there for a
 * page could wait for the caller's own.
 */
export const withRenderPage = async <T>(fn: () => Promise<T>): Promise<T> => {
  if (laneOf.getStore() !== undefined) return fn();
  return takePage(fn);
};

const takePage = async <T>(fn: () => Promise<T>): Promise<T> => {
  if (pagesBusy >= CONFIG.renderPages) {
    const t0 = performance.now();
    await new Promise<void>((resolve) => pageWaiters.push(resolve));
    log('debug', 'render.browser', 'render waited for a free page', {ms: Math.round(performance.now() - t0), pages: CONFIG.renderPages});
  } else pagesBusy++;
  try {
    return await fn();
  } finally {
    // The page goes straight to the next waiter, so the count stays as it is.
    const next = pageWaiters.shift();
    if (next) next();
    else pagesBusy--;
  }
};

// ---------- lanes ----------

/** The end of each lane's queue. */
const laneQueues: Promise<unknown>[] = [];

/** True when the caller runs inside a lane. Whoever would wait for lane 0 from there could wait
 * for itself, so such a caller runs its work directly instead. */
export const inExclusiveRender = (): boolean => laneOf.getStore() !== undefined;

/**
 * Runs `fn` when nothing else runs in `lane` and a page is free (first come, first served per
 * lane). Inside, `getBrowser()` and `resetBrowser()` mean this lane's browser.
 */
export const renderLane = <T>(lane: number, fn: () => Promise<T>): Promise<T> => {
  // The page is taken once the lane is free, so a render waiting for its lane holds none.
  const inside = () => laneOf.run(lane, () => takePage(fn));
  const run = (laneQueues[lane] ?? Promise.resolve()).then(inside, inside);
  laneQueues[lane] = run.catch(() => undefined);
  return run;
};

/** Runs `fn` when no other render runs in the shared browser (lane 0). */
export const exclusiveRender = <T>(fn: () => Promise<T>): Promise<T> => renderLane(0, fn);
