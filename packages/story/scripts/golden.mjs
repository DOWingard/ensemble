// The golden frames of the story stack: a manual check that the stage still draws what it drew,
// and that a frame is a function of its number. It renders fixed frames of the preview
// compositions with the neutral style and compares their hashes with golden/manifest.json.
// It is run by a person, never by a gate.
//
//   node scripts/golden.mjs [--record] [--out <folder>] [--browser <chrome-headless-shell>] [--gl swangle]
//
// Software rendering only: the script refuses every graphics backend but swangle, so that running
// it can never touch a graphics driver. --out is where the PNGs go (default: a new folder under
// the system's temporary folder, printed at the end). --browser names the render browser; without
// it the one already installed for the application is used, else the renderer downloads its own.
//
// What it renders, at half the preview size (960×540):
//   story-probe    frames 0, 30, 32, 36 and 150 in one page, then 150 again in a fresh page
//   story-poses    frame 0
//   story-visemes  frame 0
// What it asserts before any comparison:
//   frame 30 = frame 32   (one exposure, resting camera: the same drawing)
//   frame 30 ≠ frame 36   (the next exposure: the parts of the rig have shifted)
//   frame 150 = frame 150 (asked for alone, in another page: random access)
// Without --record, every hash must equal the manifest's, and the manifest must have been
// recorded with the neutral style as it is now. With --record, the manifest is rewritten: do
// that only after looking at the PNGs of a run without it (a run against an empty manifest
// prints what to look for).
// It also measures how long the stage takes to mount, the first frame, and a frame in sequence.
// The last line printed is the result as JSON. Exit status: 0 passed or recorded, 1 a frame
// differs or the render failed, 2 bad usage.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {bundle} from '@remotion/bundler';
import {getCompositions, openBrowser, renderFrames} from '@remotion/renderer';
import {root, stackRoot, webpackOverride} from './bundle-config.mjs';

const manifestFile = path.join(root, 'golden', 'manifest.json');
const styleFile = path.join(stackRoot, 'style', 'neutral.style.json');
const GL = 'swangle';
const SCALE = 0.5;
/** A stage is built before its first frame is drawn; software rendering makes that slow. */
const TIMEOUT_MS = 300_000;
const PROBE_FRAMES = [0, 30, 32, 36, 150];
/** Frames rendered in sequence only to time them; the camera rests and the figure speaks. */
const STEADY_RANGE = [60, 84];

const LOOK_FOR = [
  'surface texture is visible on large pieces when the style has grain',
  'outlines have a darker rim when the style has one',
  'a piece lying on another casts a contact shadow along the shadow direction of the style',
  'the figure and the crate cast a sun shadow on the ground',
  'the far hills are fogged toward the fog colour',
  'the lettering on the crate is set in the label face of the style, not a fallback font',
  'story-visemes shows nine distinct mouth shapes',
  'story-poses shows the figure at rest and in two poses that differ',
];

const traceId = `story-golden-${Date.now().toString(36)}`;
const log = (level, message, extra = {}, error) => {
  const entry = {timestamp: new Date().toISOString(), level, context: 'story-golden', traceId, message, ...extra};
  if (error) Object.assign(entry, {error: error.message ?? String(error), stack: error.stack});
  (level === 'error' ? console.error : console.log)(JSON.stringify(entry));
};

const sha = (data) => createHash('sha256').update(data).digest('hex');
const median = (list) => {
  const s = [...list].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};

/** The render browser the application already has, so that none is downloaded for a check. */
const installedBrowser = () => {
  const roots = [root, path.resolve(root, '..', 'studio'), stackRoot, path.resolve(root, '..', '..')];
  for (const r of roots) {
    const base = path.join(r, 'node_modules', '.remotion', 'chrome-headless-shell');
    try {
      for (const platform of fs.readdirSync(base, {withFileTypes: true})) {
        if (!platform.isDirectory()) continue;
        for (const build of fs.readdirSync(path.join(base, platform.name))) {
          const bin = path.join(base, platform.name, build, 'chrome-headless-shell');
          if (fs.existsSync(bin)) return bin;
        }
      }
    } catch (e) {
      if (e.code !== 'ENOENT') log('debug', 'cannot look for a render browser here', {base, code: e.code});
    }
  }
  return null;
};

let values;
try {
  ({values} = parseArgs({options: {record: {type: 'boolean'}, out: {type: 'string'}, browser: {type: 'string'}, gl: {type: 'string'}}, strict: true, allowPositionals: false}));
} catch (e) {
  log('error', e.message, {usage: 'node scripts/golden.mjs [--record] [--out <folder>] [--browser <chrome-headless-shell>] [--gl swangle]'});
  process.exit(2);
}
// Every way a backend could be asked for must name the software one.
const asked = {'--gl': values.gl, REMOTION_GL: process.env.REMOTION_GL, STUDIO_GL: process.env.STUDIO_GL};
for (const [from, gl] of Object.entries(asked)) {
  if (gl !== undefined && gl !== '' && gl !== GL) {
    log('error', `the golden frames are rendered with ${GL} only; ${from} asks for another backend`, {from, gl});
    process.exit(2);
  }
}
for (const [what, file] of [['the math stack beside this package', path.join(stackRoot, 'webpack-override.mjs')], ['the neutral style', styleFile], ['the manifest', manifestFile]]) {
  if (!fs.existsSync(file)) {
    log('error', `${what} is missing`, {file});
    process.exit(2);
  }
}

let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  if (typeof manifest !== 'object' || manifest === null || typeof manifest.frames !== 'object' || manifest.frames === null) throw new Error('it must be {"style": "<sha256>", "frames": {…}}');
} catch (e) {
  log('error', 'the manifest cannot be read', {file: manifestFile}, e);
  process.exit(2);
}

const outDir = values.out ? path.resolve(values.out) : fs.mkdtempSync(path.join(os.tmpdir(), 'story-golden-'));
const t0 = performance.now();
const hashes = {};
const timings = {mountMs: null, firstFrameMs: null, steadyFrameMs: null};
const problems = [];
let browser;

try {
  process.env.REMOTION_GL = GL;
  process.env.CHANNEL_STYLE = styleFile;
  delete process.env.VIDEO_PROJECT;
  // As the math stack's own scripts run: whatever is looked up beside the working directory is its.
  process.chdir(stackRoot);
  fs.mkdirSync(outDir, {recursive: true});
  log('info', 'started', {record: !!values.record, out: outDir, gl: GL, scale: SCALE, style: styleFile});

  const serveUrl = await bundle({entryPoint: path.join(root, 'src/preview/index.ts'), webpackOverride});
  log('info', 'bundle complete', {ms: Math.round(performance.now() - t0)});

  const browserExecutable = values.browser ? path.resolve(values.browser) : installedBrowser();
  if (!browserExecutable) log('warn', 'no render browser is installed beside the application; the renderer downloads one');
  browser = await openBrowser('chrome', {browserExecutable, chromiumOptions: {gl: GL}});
  const compositions = await getCompositions(serveUrl, {puppeteerInstance: browser, chromiumOptions: {gl: GL}});
  const compositionOf = (id) => {
    const c = compositions.find((x) => x.id === id);
    if (!c) throw new Error(`composition ${id} is not in the story preview`);
    return c;
  };

  // The page logs one JSON line per event; errors are passed on, and the stage says how long it took to mount.
  const mounts = [];
  const onBrowserLog = ({type, text}) => {
    let line = null;
    try {
      line = text.startsWith('{') ? JSON.parse(text) : null;
    } catch {
      // not one of the page's own lines
    }
    if (line?.context === 'story:host' && line.message === 'stage mounted' && typeof line.ms === 'number') mounts.push(line.ms);
    if (type === 'error') log('error', 'browser', {text: text.slice(0, 2000)});
    else if (line?.level === 'warn') log('warn', 'page', {text: text.slice(0, 2000)});
  };

  /**
   * Draws `frames` of one composition in a page of its own, in order, and returns each picture by
   * frame number. Every call opens a new page, so nothing a page drew before can leak into it.
   */
  const drawIn = async (id, frames) => {
    const t1 = performance.now();
    const pictures = new Map();
    await renderFrames({
      composition: compositionOf(id),
      serveUrl,
      inputProps: {},
      outputDir: null,
      imageFormat: 'png',
      frames,
      concurrency: 1,
      scale: SCALE,
      puppeteerInstance: browser,
      chromiumOptions: {gl: GL},
      timeoutInMilliseconds: TIMEOUT_MS,
      onStart: () => undefined,
      onFrameUpdate: () => undefined,
      onFrameBuffer: (buffer, frame) => void pictures.set(frame, {buffer, ms: Math.round(performance.now() - t1)}),
      onBrowserLog,
    });
    for (const frame of frames) if (!pictures.has(frame)) throw new Error(`the renderer returned no picture for ${id}@${frame}`);
    return pictures;
  };
  const keep = (key, file, {buffer, ms}) => {
    const hash = sha(buffer);
    fs.writeFileSync(path.join(outDir, file), buffer);
    log('info', 'frame rendered', {id: key, file, ms, hash});
    return hash;
  };

  // 1. The probe's frames in one page, in order.
  const inOrder = await drawIn('story-probe', PROBE_FRAMES);
  for (const frame of PROBE_FRAMES) hashes[`story-probe@${frame}`] = keep(`story-probe@${frame}`, `story-probe-${frame}.png`, inOrder.get(frame));
  timings.firstFrameMs = inOrder.get(PROBE_FRAMES[0]).ms;
  timings.mountMs = mounts.length ? Math.round(mounts[0]) : null;

  // 2. Frame 150 alone, in a page that has drawn nothing before it.
  const alone = keep('story-probe@150 (alone)', 'story-probe-150-alone.png', (await drawIn('story-probe', [150])).get(150));

  // 3. The two sheets.
  for (const id of ['story-poses', 'story-visemes']) hashes[`${id}@0`] = keep(`${id}@0`, `${id}-0.png`, (await drawIn(id, [0])).get(0));

  // 4. A run of frames in sequence, only to time a frame once the stage stands.
  const perFrame = [];
  await renderFrames({
    composition: compositionOf('story-probe'),
    serveUrl,
    inputProps: {},
    outputDir: null,
    imageFormat: 'png',
    frameRange: STEADY_RANGE,
    concurrency: 1,
    scale: SCALE,
    puppeteerInstance: browser,
    chromiumOptions: {gl: GL},
    timeoutInMilliseconds: TIMEOUT_MS,
    onStart: () => undefined,
    onFrameUpdate: (_rendered, _frame, ms) => void perFrame.push(ms),
    onFrameBuffer: () => undefined,
    onBrowserLog,
  });
  // The first frames of the run include the mount; the median does not.
  timings.steadyFrameMs = perFrame.length ? Math.round(median(perFrame)) : null;

  // What must hold whatever the manifest says.
  const h = (frame) => hashes[`story-probe@${frame}`];
  if (h(30) !== h(32)) problems.push({id: 'story-probe@32', problem: 'differs from frame 30, which is the same exposure with a resting camera', expected: h(30), got: h(32)});
  if (h(30) === h(36)) problems.push({id: 'story-probe@36', problem: 'equals frame 30, although it is the next exposure', expected: 'another picture', got: h(36)});
  if (h(150) !== alone) problems.push({id: 'story-probe@150', problem: 'differs when it is the only frame a page draws', expected: h(150), got: alone});

  const style = sha(fs.readFileSync(styleFile));
  if (values.record) {
    if (problems.length) {
      for (const p of problems) log('error', 'mismatch', p);
      log('error', 'nothing was recorded: the frames contradict each other');
    } else {
      const next = {style, frames: Object.fromEntries(Object.keys(hashes).sort().map((k) => [k, hashes[k]]))};
      fs.writeFileSync(manifestFile, `${JSON.stringify(next, null, 2)}\n`);
      log('info', 'manifest recorded', {file: manifestFile, frames: Object.keys(next.frames).length, lookFor: LOOK_FOR});
    }
  } else {
    const recorded = Object.keys(manifest.frames);
    if (!recorded.length) problems.push({id: 'manifest', problem: `no golden frames are recorded yet; look at the PNGs in ${outDir} and run again with --record`, lookFor: LOOK_FOR});
    else if (manifest.style !== style) problems.push({id: 'manifest', problem: 'the neutral style changed since the frames were recorded; look at the PNGs and record again', expected: manifest.style, got: style});
    else {
      for (const id of new Set([...recorded, ...Object.keys(hashes)])) {
        if (manifest.frames[id] !== hashes[id]) problems.push({id, problem: 'differs from the recorded frame', expected: manifest.frames[id] ?? null, got: hashes[id] ?? null});
      }
    }
    for (const p of problems) log('error', 'mismatch', p);
  }

  const result = {ok: problems.length === 0, recorded: !!values.record && problems.length === 0, out: outDir, frames: hashes, timings, problems};
  log(problems.length ? 'error' : 'info', 'finished', {frames: Object.keys(hashes).length, ms: Math.round(performance.now() - t0), ...timings, problems: problems.length});
  console.log(JSON.stringify(result));
  if (problems.length) process.exitCode = 1;
} catch (error) {
  log('error', 'the golden frames could not be rendered', {out: outDir}, error);
  process.exitCode = 1;
} finally {
  try {
    await browser?.close({silent: true});
  } catch (e) {
    log('warn', 'the render browser did not close cleanly', {}, e);
  }
}
