// Golden frames: fixed frames of the stack's demo compositions, rendered with one style file and
// kept as the reference for "this change did not alter the look".
//
//   node scripts/golden.mjs --style <style.json> --dir <folder> --update   write the reference set
//   node scripts/golden.mjs --style <style.json> --dir <folder> [--check]  render again and compare
//   options: --only <CompositionId>[,…]   --gl <backend>   --keep <folder for the new renders>
//
// The set belongs to the style it was rendered with (its hash is recorded in manifest.json), so a
// folder holds the frames of one style. Frames are rendered by the software backend by default:
// it gives the same pixels on every machine, so the comparison is exact. With a hardware backend
// (--gl vulkan) frames differ slightly between runs and a tolerance applies: at most 0.1 % of
// pixels changed and a mean absolute difference of at most 1/255.
//
// The manifest alone is enough to check against: it holds the hash of each frame's pixels, so a
// set can be recorded without keeping its images. With the images beside it, a failing frame is
// also measured (how many pixels changed, and by how much).
//
// Exit status: 0 the set matches (or was written), 1 a frame differs or is missing, 2 bad usage or
// the run could not start.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {bundle} from '@remotion/bundler';
import {getCompositions, openBrowser, renderStill} from '@remotion/renderer';
import sharp from 'sharp';
import {webpackOverride} from '../webpack-override.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const traceId = `golden-${Date.now().toString(36)}`;
const log = (level, message, extra = {}, error) => {
  const entry = {timestamp: new Date().toISOString(), level, context: 'golden', traceId, message, ...extra};
  if (error) Object.assign(entry, {error: error.message ?? String(error), stack: error.stack});
  (level === 'error' ? console.error : console.log)(JSON.stringify(entry));
};
const refuse = (message, extra = {}) => {
  log('error', message, extra);
  process.exit(2);
};

/** The demo compositions and where in each one a frame is taken (fractions of its length). */
export const GOLDEN_SET = {
  StyleDemo: [0.1, 0.3, 0.5, 0.7, 0.9],
  FigureLab: [0.2, 0.5, 0.8],
  PropsDemo: [0.2, 0.5, 0.8],
  GlobeDemo: [0.2, 0.5, 0.8],
  GraphicShowcase: [0.15, 0.4, 0.65, 0.9],
  GraphicShowcaseLit: [0.4, 0.9],
  FightDemo: [0.3, 0.7],
  ThreeShowcase: [0.15, 0.4, 0.65, 0.9],
  ThreeCastSheet: [0.5],
};
const SOFTWARE_GL = 'swangle';
const HARDWARE_TOLERANCE = {changedFraction: 0.001, meanAbs: 1 / 255};

/** The folder of an installed package, wherever the workspace hoisted it. */
const modulePath = (name) => path.dirname(createRequire(import.meta.url).resolve(`${name}/package.json`));
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const frameOf = (fraction, durationInFrames) => Math.min(durationInFrames - 1, Math.max(0, Math.round(fraction * (durationInFrames - 1))));
const fileOf = (id, frame) => `${id}-${String(frame).padStart(5, '0')}.png`;
/** Hash of a PNG's decoded pixels: the same picture gives the same hash however it was encoded. */
const pixelHash = async (file) => {
  const {data, info} = await sharp(file).ensureAlpha().raw().toBuffer({resolveWithObject: true});
  return sha256(Buffer.concat([Buffer.from(`${info.width}x${info.height}:`), data]));
};

/** Pixel difference of two PNG files of the same size: fraction of pixels changed and mean absolute channel difference (0–1). */
export const compare = async (a, b) => {
  const [x, y] = await Promise.all([a, b].map((f) => sharp(f).ensureAlpha().raw().toBuffer({resolveWithObject: true})));
  if (x.info.width !== y.info.width || x.info.height !== y.info.height) return {sameSize: false, changedFraction: 1, meanAbs: 1};
  let changed = 0;
  let sum = 0;
  for (let i = 0; i < x.data.length; i += 4) {
    const d = Math.abs(x.data[i] - y.data[i]) + Math.abs(x.data[i + 1] - y.data[i + 1]) + Math.abs(x.data[i + 2] - y.data[i + 2]) + Math.abs(x.data[i + 3] - y.data[i + 3]);
    if (d) changed++;
    sum += d;
  }
  const pixels = x.info.width * x.info.height;
  return {sameSize: true, changedFraction: changed / pixels, meanAbs: sum / (pixels * 4 * 255)};
};

const main = async () => {
  let values;
  try {
    ({values} = parseArgs({options: {style: {type: 'string'}, dir: {type: 'string'}, update: {type: 'boolean'}, check: {type: 'boolean'}, only: {type: 'string'}, gl: {type: 'string'}, keep: {type: 'string'}}, strict: true, allowPositionals: false}));
  } catch (e) {
    refuse(e.message, {usage: 'node scripts/golden.mjs --style <style.json> --dir <folder> [--update | --check] [--only <ids>] [--gl <backend>] [--keep <folder>]'});
  }
  if (!values.style || !values.dir) refuse('--style <style.json> and --dir <folder> are both required: a golden set belongs to one style file');
  if (values.update && values.check) refuse('--update and --check exclude each other');
  const styleFile = path.resolve(values.style);
  if (!fs.existsSync(styleFile)) refuse('the style file does not exist', {style: styleFile});
  const dir = path.resolve(values.dir);
  const gl = values.gl ?? SOFTWARE_GL;
  const exact = gl === SOFTWARE_GL || gl === 'swiftshader';
  const ids = values.only ? values.only.split(',').map((s) => s.trim()) : Object.keys(GOLDEN_SET);
  const unknown = ids.filter((id) => !GOLDEN_SET[id]);
  if (unknown.length) refuse('not in the golden set', {unknown, set: Object.keys(GOLDEN_SET)});
  const styleHash = sha256(fs.readFileSync(styleFile));
  const manifestFile = path.join(dir, 'manifest.json');

  let manifest = null;
  if (!values.update) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    } catch (e) {
      refuse('no golden set to compare with in that folder; write one with --update', {dir, error: e.message});
    }
    if (manifest.gl !== gl) log('warn', 'the golden set was rendered with another backend; differences are expected', {golden: manifest.gl, now: gl});
  }

  process.env.CHANNEL_STYLE = styleFile;
  process.env.VIDEO_PROJECT = '';
  delete process.env.VIDEO_PROJECT;
  process.chdir(root);
  const t0 = performance.now();
  const outDir = values.update ? dir : values.keep ? path.resolve(values.keep) : fs.mkdtempSync(path.join(os.tmpdir(), 'golden-'));
  fs.mkdirSync(outDir, {recursive: true});
  let browser;
  /** @type {{id: string, frame: number, file: string, sha256: string, pixels: string}[]} */
  const frames = [];
  try {
    const serveUrl = await bundle({entryPoint: path.join(root, 'src/index.ts'), webpackOverride});
    // The equation renderer and its fonts go beside the page, so a frame with an equation does
    // not depend on the network. The render server follows a linked folder but not a linked file.
    for (const [name, target] of [['mathjax', modulePath('mathjax')], ['mathjax-fonts', path.dirname(modulePath('@mathjax/mathjax-newcm-font'))]]) {
      try {
        fs.symlinkSync(fs.realpathSync(target), path.join(serveUrl, name), 'dir');
      } catch (e) {
        log('warn', 'the equation renderer could not be placed beside the page; equations load from the network', {name, target}, e);
      }
    }
    log('info', 'bundle complete', {ms: Math.round(performance.now() - t0), style: styleFile, styleHash: styleHash.slice(0, 12)});
    browser = await openBrowser('chrome', {chromiumOptions: {gl}});
    const compositions = await getCompositions(serveUrl, {puppeteerInstance: browser, chromiumOptions: {gl}});
    for (const id of ids) {
      const composition = compositions.find((c) => c.id === id);
      if (!composition) throw new Error(`composition ${id} is in the golden set but not in the stack`);
      for (const fraction of GOLDEN_SET[id]) {
        const frame = frameOf(fraction, composition.durationInFrames);
        const file = fileOf(id, frame);
        const t1 = performance.now();
        await renderStill({
          composition,
          serveUrl,
          frame,
          output: path.join(outDir, file),
          imageFormat: 'png',
          overwrite: true,
          puppeteerInstance: browser,
          chromiumOptions: {gl},
          onBrowserLog: ({type, text}) => {
            if (type === 'error') log('error', 'browser', {id, frame, text});
          },
        });
        frames.push({id, frame, file, sha256: sha256(fs.readFileSync(path.join(outDir, file))), pixels: await pixelHash(path.join(outDir, file))});
        log('info', 'frame rendered', {id, frame, ms: Math.round(performance.now() - t1)});
      }
    }
  } catch (error) {
    log('error', 'golden render failed', {gl}, error);
    process.exitCode = 2;
    return;
  } finally {
    await browser?.close({silent: true});
  }

  if (values.update) {
    // A partial update (--only) keeps the other compositions' entries.
    let previous = [];
    try {
      previous = JSON.parse(fs.readFileSync(manifestFile, 'utf8')).frames.filter((f) => !ids.includes(f.id));
    } catch {
      // no earlier set
    }
    const all = [...previous, ...frames].sort((a, b) => a.file.localeCompare(b.file));
    for (const name of fs.readdirSync(dir)) if (name.endsWith('.png') && !all.some((f) => f.file === name)) fs.rmSync(path.join(dir, name));
    fs.writeFileSync(manifestFile, `${JSON.stringify({styleHash, gl, frames: all}, null, 1)}\n`);
    log('info', 'golden set written', {dir, frames: all.length, rendered: frames.length, ms: Math.round(performance.now() - t0)});
    return;
  }

  if (manifest.styleHash !== styleHash) log('warn', 'the style file differs from the one the golden set was rendered with', {golden: manifest.styleHash.slice(0, 12), now: styleHash.slice(0, 12)});
  const failures = [];
  for (const f of frames) {
    const golden = manifest.frames.find((g) => g.file === f.file);
    if (!golden) {
      failures.push({file: f.file, reason: 'not in the golden set'});
      continue;
    }
    if (golden.sha256 === f.sha256 || (golden.pixels && golden.pixels === f.pixels)) continue;
    if (!fs.existsSync(path.join(dir, f.file))) {
      // Only the manifest was kept: the frame differs, by an amount that cannot be measured here.
      failures.push({file: f.file, reason: 'pixels differ (the golden image is not kept here, so the difference is not measured)'});
      continue;
    }
    const d = await compare(path.join(dir, f.file), path.join(outDir, f.file));
    const within = !exact && d.sameSize && d.changedFraction <= HARDWARE_TOLERANCE.changedFraction && d.meanAbs <= HARDWARE_TOLERANCE.meanAbs;
    // Identical pixels in a differently encoded file are not a difference.
    if (d.sameSize && d.changedFraction === 0) continue;
    if (!within) failures.push({file: f.file, reason: d.sameSize ? 'pixels differ' : 'size differs', changedPercent: Number((d.changedFraction * 100).toFixed(4)), meanAbs255: Number((d.meanAbs * 255).toFixed(4))});
  }
  for (const failure of failures) log('error', 'frame differs from the golden set', failure);
  log(failures.length ? 'error' : 'info', failures.length ? 'golden check failed' : 'golden check passed', {dir, compared: frames.length, failed: failures.length, exact, newRenders: values.keep || failures.length ? outDir : undefined, ms: Math.round(performance.now() - t0)});
  if (!failures.length && !values.keep) fs.rmSync(outDir, {recursive: true, force: true});
  process.exitCode = failures.length ? 1 : 0;
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
