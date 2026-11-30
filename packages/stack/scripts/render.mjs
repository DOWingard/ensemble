// Programmatic render with structured JSON logs.
// Usage: node scripts/render.mjs [compositionId=StyleDemo] [outFile]
//   With VIDEO_PROJECT set, the project's compositions are available, its public/ is served, and
//   the default output is <project>/out/<id>.mp4 (otherwise out/<id>.mp4 in the stack).
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {bundle} from '@remotion/bundler';
import {resolveProjectDir, webpackOverride} from '../webpack-override.mjs';
import {renderMedia, selectComposition} from '@remotion/renderer';
import {resolveGl} from './chromium.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const compositionId = process.argv[2] ?? 'StyleDemo';
// Pin relative env paths to the caller's cwd before chdir, so bundling sees the same files.
for (const k of ['VIDEO_PROJECT', 'CHANNEL_STYLE']) if (process.env[k]) process.env[k] = path.resolve(process.env[k]);
const project = resolveProjectDir();
const outputLocation = process.argv[3] ? path.resolve(process.argv[3]) : path.join(project ?? root, 'out', `${compositionId}.mp4`);
const traceId = `render-${Date.now().toString(36)}`;

const log = (level, message, extra = {}, error) => {
  const entry = {timestamp: new Date().toISOString(), level, context: 'render', traceId, message, ...extra};
  if (error) Object.assign(entry, {error: error.message ?? String(error), stack: error.stack});
  (level === 'error' ? console.error : console.log)(JSON.stringify(entry));
};

const t0 = performance.now();
try {
  log('info', 'render started', {compositionId, outputLocation, project, gl: resolveGl()});

  process.chdir(root);
  const serveUrl = await bundle({entryPoint: path.join(root, 'src/index.ts'), webpackOverride, ...(project ? {publicDir: path.join(project, 'public')} : {})});
  log('info', 'bundle complete', {ms: Math.round(performance.now() - t0)});

  const chromiumOptions = {gl: resolveGl(log)};
  const composition = await selectComposition({serveUrl, id: compositionId, chromiumOptions});
  log('info', 'composition resolved', {
    id: composition.id,
    frames: composition.durationInFrames,
    fps: composition.fps,
    size: `${composition.width}x${composition.height}`,
  });

  let lastBucket = -1;
  await renderMedia({
    composition,
    serveUrl,
    codec: 'h264',
    crf: 16,
    pixelFormat: 'yuv420p',
    outputLocation,
    chromiumOptions,
    onBrowserLog: ({type, text}) => log(type === 'error' ? 'error' : type === 'warning' ? 'warn' : 'debug', 'browser', {text}),
    onProgress: ({progress, renderedFrames, encodedFrames}) => {
      const bucket = Math.floor(progress * 10);
      if (bucket !== lastBucket) {
        lastBucket = bucket;
        log('info', 'progress', {pct: bucket * 10, renderedFrames, encodedFrames});
      }
    },
  });

  log('info', 'render complete', {outputLocation, ms: Math.round(performance.now() - t0)});
} catch (error) {
  log('error', 'render failed', {compositionId, ms: Math.round(performance.now() - t0)}, error);
  process.exit(1);
}
