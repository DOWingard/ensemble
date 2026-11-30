// Sample stills of one style: a fixed set of frames from the stack's demo compositions, small
// enough to show side by side. Used to look at a style before it is adopted.
//
//   node scripts/style-preview.mjs --style <style.json> --out <folder> [--gl <backend>] [--scale 0.5]
//                                  [--browser <chrome-headless-shell>]
//
// --browser names the render browser to use; without it the renderer uses the one under this
// package's node_modules, downloading it there on first use.
// Writes <out>/<n>-<CompositionId>.jpg and <out>/preview.json ({style hash, frames}). The last
// line printed is that record as JSON. Exit status: 0 written, 1 the render failed, 2 bad usage.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {bundle} from '@remotion/bundler';
import {getCompositions, openBrowser, renderStill} from '@remotion/renderer';
import {webpackOverride} from '../webpack-override.mjs';
import {resolveGl} from './chromium.mjs';
import {removeTempBundle} from './temp-bundle.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const traceId = `style-preview-${Date.now().toString(36)}`;
const log = (level, message, extra = {}, error) => {
  const entry = {timestamp: new Date().toISOString(), level, context: 'style-preview', traceId, message, ...extra};
  if (error) Object.assign(entry, {error: error.message ?? String(error), stack: error.stack});
  (level === 'error' ? console.error : console.log)(JSON.stringify(entry));
};

/** What is shown, in order: a composition, where in it (fraction of its length), and a caption. */
export const PREVIEW_SET = [
  {id: 'StyleDemo', at: 0.1, caption: 'Diagram'},
  {id: 'StyleDemo', at: 0.7, caption: 'Chart'},
  {id: 'StyleDemo', at: 0.9, caption: 'Surface plot'},
  {id: 'GraphicShowcase', at: 0.4, caption: 'Graphic scene'},
  {id: 'PropsDemo', at: 0.5, caption: 'Props'},
  {id: 'ThreeShowcase', at: 0.4, caption: '3D scene'},
];

const modulePath = (name) => path.dirname(createRequire(import.meta.url).resolve(`${name}/package.json`));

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
  if (values.gl) process.env.REMOTION_GL = values.gl;
  const gl = resolveGl(log);
  process.env.CHANNEL_STYLE = styleFile;
  delete process.env.VIDEO_PROJECT;
  process.chdir(root);
  fs.mkdirSync(outDir, {recursive: true});
  // The bundler keeps its cache under this package's node_modules. An installed copy of the
  // application cannot be written to, so there the bundle is made without the cache.
  let enableCaching = true;
  try {
    fs.accessSync(root, fs.constants.W_OK);
  } catch (e) {
    enableCaching = false;
    log('warn', 'the stack folder is read-only; bundling without the webpack cache', {root, code: e.code});
  }
  const serveUrl = await bundle({entryPoint: path.join(root, 'src/index.ts'), webpackOverride, enableCaching});
  bundleDir = serveUrl;
  // The equation renderer goes beside the page so the equation frame needs no network.
  for (const [name, target] of [['mathjax', modulePath('mathjax')], ['mathjax-fonts', path.dirname(modulePath('@mathjax/mathjax-newcm-font'))]]) {
    try {
      fs.symlinkSync(fs.realpathSync(target), path.join(serveUrl, name), 'dir');
    } catch (e) {
      log('warn', 'the equation renderer could not be placed beside the page; equations load from the network', {name, target}, e);
    }
  }
  log('info', 'bundle complete', {ms: Math.round(performance.now() - t0), gl});
  const browserExecutable = values.browser ? path.resolve(values.browser) : null;
  browser = await openBrowser('chrome', {browserExecutable, chromiumOptions: {gl}});
  const compositions = await getCompositions(serveUrl, {puppeteerInstance: browser, chromiumOptions: {gl}});
  const frames = [];
  for (const [i, item] of PREVIEW_SET.entries()) {
    const composition = compositions.find((c) => c.id === item.id);
    if (!composition) throw new Error(`composition ${item.id} is not in the stack`);
    const frame = Math.round(item.at * (composition.durationInFrames - 1));
    const file = `${i + 1}-${item.id}.jpg`;
    const t1 = performance.now();
    await renderStill({
      composition,
      serveUrl,
      frame,
      output: path.join(outDir, file),
      imageFormat: 'jpeg',
      jpegQuality: 86,
      scale,
      overwrite: true,
      puppeteerInstance: browser,
      chromiumOptions: {gl},
      onBrowserLog: ({type, text}) => {
        if (type === 'error') log('error', 'browser', {id: item.id, frame, text});
      },
    });
    frames.push({file, caption: item.caption, id: item.id, frame});
    log('debug', 'still rendered', {file, ms: Math.round(performance.now() - t1)});
  }
  const record = {styleHash: createHash('sha256').update(fs.readFileSync(styleFile)).digest('hex'), gl, scale, frames};
  fs.writeFileSync(path.join(outDir, 'preview.json'), `${JSON.stringify(record, null, 1)}\n`);
  log('info', 'style preview written', {out: outDir, frames: frames.length, ms: Math.round(performance.now() - t0)});
  console.log(JSON.stringify(record));
} catch (error) {
  log('error', 'style preview failed', {style: styleFile, out: outDir}, error);
  process.exitCode = 1;
} finally {
  try {
    await browser?.close({silent: true});
  } catch (e) {
    log('warn', 'the render browser did not close cleanly', {}, e);
  }
  removeTempBundle(bundleDir, log);
}
