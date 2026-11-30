// Render several stills of one composition with a single bundle, for reviewing key frames.
// Usage: node scripts/stills.mjs <compositionId> <frame>[,<frame>...] [outDir=out/stills]
//   Writes <outDir>/<compositionId>-<frame>.png. Honours VIDEO_PROJECT and CHANNEL_STYLE like render.mjs.
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {bundle} from '@remotion/bundler';
import {openBrowser, renderStill, selectComposition} from '@remotion/renderer';
import {resolveProjectDir, webpackOverride} from '../webpack-override.mjs';
import {resolveGl} from './chromium.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [compositionId, frameArg, outArg] = process.argv.slice(2);
const traceId = `stills-${Date.now().toString(36)}`;
const log = (level, message, extra = {}, error) => {
  const entry = {timestamp: new Date().toISOString(), level, context: 'stills', traceId, message, ...extra};
  if (error) Object.assign(entry, {error: error.message ?? String(error), stack: error.stack});
  (level === 'error' ? console.error : console.log)(JSON.stringify(entry));
};

if (!compositionId || !frameArg) {
  log('error', 'usage: node scripts/stills.mjs <compositionId> <frame>[,<frame>...] [outDir]');
  process.exit(2);
}
const frames = frameArg.split(',').map((s) => Number(s.trim()));
if (frames.some((n) => !Number.isInteger(n) || n < 0)) {
  log('error', 'frames must be non-negative integers', {frameArg});
  process.exit(2);
}
for (const k of ['VIDEO_PROJECT', 'CHANNEL_STYLE']) if (process.env[k]) process.env[k] = path.resolve(process.env[k]);
const outDir = path.resolve(outArg ?? path.join(root, 'out/stills'));

const t0 = performance.now();
let browser;
try {
  const project = resolveProjectDir();
  process.chdir(root);
  const serveUrl = await bundle({entryPoint: path.join(root, 'src/index.ts'), webpackOverride, ...(project ? {publicDir: path.join(project, 'public')} : {})});
  log('info', 'bundle complete', {ms: Math.round(performance.now() - t0)});
  const gl = resolveGl(log);
  browser = await openBrowser('chrome', {chromiumOptions: {gl}});
  log('info', 'browser opened', {gl});
  const composition = await selectComposition({serveUrl, id: compositionId, puppeteerInstance: browser});
  for (const frame of frames) {
    if (frame >= composition.durationInFrames) {
      log('warn', 'frame beyond composition end; skipped', {frame, durationInFrames: composition.durationInFrames});
      continue;
    }
    const output = path.join(outDir, `${compositionId}-${frame}.png`);
    const t1 = performance.now();
    await renderStill({
      composition,
      serveUrl,
      frame,
      output,
      imageFormat: 'png',
      puppeteerInstance: browser,
      onBrowserLog: ({type, text}) => {
        if (type === 'error' || type === 'warning' || process.env.STILLS_ALL_LOGS) log(type === 'error' ? 'error' : 'warn', 'browser', {frame, text});
      },
    });
    log('info', 'still written', {frame, output, ms: Math.round(performance.now() - t1)});
  }
  log('info', 'stills complete', {count: frames.length, ms: Math.round(performance.now() - t0)});
} catch (error) {
  log('error', 'stills failed', {compositionId, frames}, error);
  process.exitCode = 1;
} finally {
  await browser?.close({silent: true});
}
