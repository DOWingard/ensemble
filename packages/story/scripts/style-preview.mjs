// Sample stills of one style on the story stack: a fixed set of frames from the stack's preview
// compositions, small enough to show side by side. Used to look at the story look of a style
// before it is adopted. Same command line and same record as the math stack's script, so
// whatever runs one can run the other.
//
//   node scripts/style-preview.mjs --style <style.json> --out <folder> [--gl <backend>] [--scale 0.5]
//                                  [--browser <chrome-headless-shell>]
//
// --gl defaults to swangle (software rendering): the story stage draws with WebGL, and a preview
// must never be the reason a graphics driver is touched. REMOTION_GL, when set, is the default
// instead. --browser names the render browser to use; without it the renderer looks for its own
// and downloads one on first use.
// Writes <out>/<n>-<CompositionId>.jpg and <out>/preview.json ({style hash, frames}). The last
// line printed is that record as JSON. Exit status: 0 written, 1 the render failed, 2 bad usage.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {bundle} from '@remotion/bundler';
import {getCompositions, openBrowser, renderFrames} from '@remotion/renderer';
import {resolveGl} from '../../stack/scripts/chromium.mjs';
import {removeTempBundle} from '../../stack/scripts/temp-bundle.mjs';
import {root, stackRoot, webpackOverride} from './bundle-config.mjs';

const traceId = `story-preview-${Date.now().toString(36)}`;
const log = (level, message, extra = {}, error) => {
  const entry = {timestamp: new Date().toISOString(), level, context: 'story-style-preview', traceId, message, ...extra};
  if (error) Object.assign(entry, {error: error.message ?? String(error), stack: error.stack});
  (level === 'error' ? console.error : console.log)(JSON.stringify(entry));
};

/** What is shown, in order: a composition, where in it (fraction of its length), and a caption. */
export const PREVIEW_SET = [
  {id: 'story-showcase', at: 0.08, caption: 'A place'},
  {id: 'story-showcase', at: 0.425, caption: 'Two figures'},
  {id: 'story-showcase', at: 0.522, caption: 'Speaking'},
  {id: 'story-showcase', at: 0.79, caption: 'Close shot'},
  {id: 'story-cast', at: 0, caption: 'Poses'},
  {id: 'story-mouths', at: 0, caption: 'Mouth shapes'},
];

/** A stage is built before its first frame is drawn; software rendering makes that slow. */
const FRAME_TIMEOUT_MS = 300_000;

let values;
try {
  ({values} = parseArgs({options: {style: {type: 'string'}, out: {type: 'string'}, gl: {type: 'string'}, scale: {type: 'string'}, browser: {type: 'string'}}, strict: true, allowPositionals: false}));
} catch (e) {
  log('error', e.message, {usage: 'node scripts/style-preview.mjs --style <style.json> --out <folder> [--gl <backend>] [--scale 0.5]'});
  process.exit(2);
}
if (!values.style || !values.out) {
  log('error', '--style <style.json> and --out <folder> are both required');
  process.exit(2);
}
const styleFile = path.resolve(values.style);
const outDir = path.resolve(values.out);
const scale = Number(values.scale ?? 0.5);
if (!fs.existsSync(styleFile) || !(scale > 0 && scale <= 1)) {
  log('error', 'the style file must exist and --scale must be in (0, 1]', {style: styleFile, scale: values.scale});
  process.exit(2);
}
if (!fs.existsSync(path.join(stackRoot, 'webpack-override.mjs'))) {
  log('error', 'the math stack is not beside this package; the preview bundle needs its style and font aliases', {expected: stackRoot});
  process.exit(2);
}

const t0 = performance.now();
let browser;
/** The folder the bundler made for this run, removed before the script ends. */
let bundleDir = null;
// Asked to stop (the stills were cancelled, or the application is closing): the render browser
// goes with the script, so none is left drawing frames nobody will read.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    log('info', 'stopped on request; closing the render browser', {signal, ms: Math.round(performance.now() - t0)});
    Promise.resolve(browser?.close({silent: true}))
      .catch((e) => log('warn', 'the render browser did not close cleanly after a stop', {signal}, e))
      .finally(() => {
        removeTempBundle(bundleDir, log);
        process.exit(130);
      });
  });
}
try {
  process.env.REMOTION_GL = values.gl ?? process.env.REMOTION_GL ?? 'swangle';
  const gl = resolveGl(log);
  if (gl !== 'swangle' && gl !== 'swiftshader') log('warn', 'the story preview is rendering on a hardware graphics backend', {gl});
  process.env.CHANNEL_STYLE = styleFile;
  delete process.env.VIDEO_PROJECT;
  // As the math stack's own scripts run: whatever is looked up beside the working directory is its.
  process.chdir(stackRoot);
  fs.mkdirSync(outDir, {recursive: true});
  // The bundler keeps its cache under node_modules. An installed copy of the application cannot
  // be written to, so there the bundle is made without the cache.
  let enableCaching = true;
  try {
    fs.accessSync(root, fs.constants.W_OK);
  } catch (e) {
    enableCaching = false;
    log('warn', 'the story folder is read-only; bundling without the webpack cache', {root, code: e.code});
  }
  const serveUrl = await bundle({entryPoint: path.join(root, 'src/preview/index.ts'), webpackOverride, enableCaching});
  bundleDir = serveUrl;
  log('info', 'bundle complete', {ms: Math.round(performance.now() - t0), gl});
  const browserExecutable = values.browser ? path.resolve(values.browser) : null;
  browser = await openBrowser('chrome', {browserExecutable, chromiumOptions: {gl}});
  const compositions = await getCompositions(serveUrl, {puppeteerInstance: browser, chromiumOptions: {gl}});
  // Building a stage costs far more than drawing a frame of it, so the stills of one composition
  // are taken from one page: the stage is built once however many moments of it are shown.
  const frames = PREVIEW_SET.map((item, i) => {
    const composition = compositions.find((c) => c.id === item.id);
    if (!composition) throw new Error(`composition ${item.id} is not in the story preview`);
    return {file: `${i + 1}-${item.id}.jpg`, caption: item.caption, id: item.id, frame: Math.round(item.at * (composition.durationInFrames - 1))};
  });
  for (const id of new Set(frames.map((f) => f.id))) {
    const wanted = frames.filter((f) => f.id === id);
    const written = new Set();
    const t1 = performance.now();
    await renderFrames({
      composition: compositions.find((c) => c.id === id),
      serveUrl,
      inputProps: {},
      outputDir: null,
      imageFormat: 'jpeg',
      jpegQuality: 86,
      frames: [...new Set(wanted.map((f) => f.frame))],
      concurrency: 1,
      scale,
      puppeteerInstance: browser,
      chromiumOptions: {gl},
      timeoutInMilliseconds: FRAME_TIMEOUT_MS,
      onStart: () => undefined,
      onFrameUpdate: () => undefined,
      onFrameBuffer: (buffer, frame) => {
        for (const f of wanted.filter((w) => w.frame === frame)) {
          fs.writeFileSync(path.join(outDir, f.file), buffer);
          written.add(f.file);
          log('debug', 'still rendered', {file: f.file, frame, ms: Math.round(performance.now() - t1)});
        }
      },
      onBrowserLog: ({type, text}) => {
        if (type === 'error') log('error', 'browser', {id, text: text.slice(0, 2000)});
      },
    });
    const missing = wanted.filter((f) => !written.has(f.file)).map((f) => f.file);
    if (missing.length) throw new Error(`the renderer returned no picture for ${missing.join(', ')}`);
  }
  const record = {styleHash: createHash('sha256').update(fs.readFileSync(styleFile)).digest('hex'), gl, scale, frames};
  fs.writeFileSync(path.join(outDir, 'preview.json'), `${JSON.stringify(record, null, 1)}\n`);
  log('info', 'story style preview written', {out: outDir, frames: frames.length, ms: Math.round(performance.now() - t0)});
  console.log(JSON.stringify(record));
} catch (error) {
  log('error', 'story style preview failed', {style: styleFile, out: outDir}, error);
  process.exitCode = 1;
} finally {
  try {
    await browser?.close({silent: true});
  } catch (e) {
    log('warn', 'the render browser did not close cleanly', {}, e);
  }
  removeTempBundle(bundleDir, log);
}
