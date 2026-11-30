// Sample stills of a style, rendered by the preview script of one stack. A set is kept per style
// content and stack, so asking again for a style already rendered costs nothing.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DEFAULT_STACK, STACKS, type StackId} from '../../shared/types';
import {ProcAbortedError, runProcess} from '../build/proc';
import {CONFIG} from '../config';
import {log} from '../log';
import {StudioError} from '../projects/errors';
import {stackOf, withStackExclusive} from '../stacks';

export type Preview = {dir: string; styleHash: string; stack: StackId; frames: {file: string; caption: string}[]; cached: boolean; ms: number};
/** How one stack's stills are rendered: the script, where it runs and what it is given. */
export type PreviewCommand = {script: string; cwd: string; args: string[]; timeoutMs: number};

/** Every stack package carries its preview script under this name, with one command line:
 * `--style <file> --out <folder> --gl <backend> [--browser <binary>]`, writing `preview.json`. */
const PREVIEW_SCRIPT = path.join('scripts', 'style-preview.mjs');
const MIN_TIMEOUT_MS = 5 * 60_000;
/** A preview draws a handful of frames from a few compositions, each of which may wait as long as
 * one render call of its stack is allowed to: a stack with slow first frames gets a longer run. */
const RENDER_WAITS = 4;

/** The folder a style's stills on one stack are kept in. */
export const previewDir = (cacheDir: string, styleHash: string, stack: StackId): string => path.join(cacheDir, `${styleHash.slice(0, 16)}-${stack}`);

/**
 * The command that renders the stills of `styleFile` on `stack` into `dir`. Pure: the script is
 * found in the stack's own package, so a stack brings its preview with it.
 */
export const previewCommand = (styleFile: string, dir: string, stack: StackId, gl: string, browser: string | null): PreviewCommand => {
  const cwd = stackOf(stack).dir;
  const script = path.join(cwd, PREVIEW_SCRIPT);
  return {
    script,
    cwd,
    args: [script, '--style', styleFile, '--out', dir, '--gl', gl, ...(browser ? ['--browser', browser] : [])],
    timeoutMs: Math.max(MIN_TIMEOUT_MS, RENDER_WAITS * STACKS[stack].render.timeoutMs),
  };
};

/** The render browser Studio's own renders use (installed beside Studio), so the stack's script
 * does not look for, or download, one of its own: an installed application cannot be written to. */
const renderBrowser = (): string | null => {
  const root = path.join(CONFIG.studioDir, 'node_modules', '.remotion', 'chrome-headless-shell');
  try {
    for (const platform of fs.readdirSync(root, {withFileTypes: true})) {
      if (!platform.isDirectory()) continue;
      for (const build of fs.readdirSync(path.join(root, platform.name))) {
        const bin = path.join(root, platform.name, build, 'chrome-headless-shell');
        if (fs.existsSync(bin)) return bin;
      }
    }
  } catch (e) {
    log('debug', 'style-preview', 'no render browser beside Studio; the stack uses its own', {root, error: (e as Error).message});
  }
  return null;
};

/** The file beside a set of stills that says which drawing code made them. */
const DRAWN_BY = 'drawn-by';

const filesUnder = (dir: string): string[] =>
  fs.readdirSync(dir, {withFileTypes: true}).flatMap((d) => (d.isDirectory() ? filesUnder(path.join(dir, d.name)) : [path.join(dir, d.name)])).sort();

/**
 * What identifies the drawing code of a stack's preview: a hash of its preview script and of
 * everything under its `src/`. Stills are kept per style, and the same style drawn by other code
 * (a new version of the application) gives other pictures, so a kept set is only reused when
 * this still matches.
 */
export const previewSource = (stackDir: string): string => {
  const h = createHash('sha256');
  for (const file of [path.join(stackDir, PREVIEW_SCRIPT), ...filesUnder(path.join(stackDir, 'src'))]) {
    h.update(path.relative(stackDir, file));
    h.update(fs.readFileSync(file));
  }
  return h.digest('hex');
};

/** Read once per stack: the application's files do not change while it runs. */
const sources = new Map<StackId, string>();
const sourceOf = (stack: StackId): string => {
  let source = sources.get(stack);
  if (source === undefined) {
    const t0 = performance.now();
    source = previewSource(stackOf(stack).dir);
    sources.set(stack, source);
    log('debug', 'style-preview', 'preview drawing code identified', {stack, source: source.slice(0, 12), ms: Math.round(performance.now() - t0)});
  }
  return source;
};

/** The stills were stopped on request; nothing of the unfinished set is kept. */
export class PreviewStoppedError extends StudioError {
  readonly code = 'stopped';
  constructor() {
    super(409, 'the sample stills were stopped');
    this.name = 'PreviewStoppedError';
  }
}

/** `signal` stops the render: the script is terminated and the stills it had drawn are removed. */
export const renderPreview = async (styleFile: string, cacheDir: string, stack: StackId = DEFAULT_STACK, signal?: AbortSignal): Promise<Preview> => {
  const t0 = performance.now();
  const styleHash = createHash('sha256').update(fs.readFileSync(styleFile)).digest('hex');
  const dir = previewDir(cacheDir, styleHash, stack);
  const recordFile = path.join(dir, 'preview.json');
  const drawnByFile = path.join(dir, DRAWN_BY);
  const gl = CONFIG.glState.inUse;
  const command = previewCommand(styleFile, dir, stack, gl, renderBrowser());
  if (!fs.existsSync(command.script)) {
    log('error', 'style-preview', 'the stack has no preview script', {stack, script: command.script});
    throw new Error(`the sample stills could not be rendered: the ${STACKS[stack].label} stack has no preview script (${command.script})`);
  }
  const source = sourceOf(stack);
  try {
    const record = JSON.parse(fs.readFileSync(recordFile, 'utf8')) as {styleHash: string; frames: {file: string; caption: string}[]};
    if (record.styleHash === styleHash && record.frames.every((f) => fs.existsSync(path.join(dir, f.file)))) {
      let drawnBy = '';
      try {
        drawnBy = fs.readFileSync(drawnByFile, 'utf8').trim();
      } catch {
        // a set kept by a version that did not say what drew it
      }
      if (drawnBy === source) {
        log('debug', 'style-preview', 'preview reused', {dir, stack});
        return {dir, styleHash, stack, frames: record.frames, cached: true, ms: Math.round(performance.now() - t0)};
      }
      log('info', 'style-preview', 'the kept stills were drawn by other code than this version has; drawing them again', {dir, stack, drawnBy: drawnBy.slice(0, 12) || null, source: source.slice(0, 12)});
      fs.rmSync(dir, {recursive: true, force: true});
    }
  } catch {
    // not rendered yet
  }
  // A stack whose renders must not run beside another waits for the render slot, and holds it.
  // A stop asked for while it waits is seen by the run itself, which then never starts.
  let result;
  try {
    result = await withStackExclusive(STACKS[stack].render, () => runProcess(process.execPath, command.args, {label: `style-preview:${stack}`, cwd: command.cwd, timeoutMs: command.timeoutMs, signal}));
  } catch (e) {
    if (!(e instanceof ProcAbortedError)) throw e;
    // Without its record an unfinished set is never reused; its files are removed all the same.
    try {
      fs.rmSync(dir, {recursive: true, force: true});
    } catch (rmError) {
      log('warn', 'style-preview', 'the stills of a stopped preview could not be removed; they are drawn over next time', {dir, stack}, rmError);
    }
    log('info', 'style-preview', 'preview stopped on request', {dir, stack, ms: Math.round(performance.now() - t0)});
    throw new PreviewStoppedError();
  }
  if (result.code !== 0) {
    const last = result.stderr.trim().split('\n').at(-1) ?? '';
    log('error', 'style-preview', 'the preview render failed', {styleFile, stack, gl, code: result.code, signal: result.signal, last, ms: result.ms});
    let reason = last;
    try {
      reason = (JSON.parse(last) as {error?: string; message?: string}).error ?? reason;
    } catch {
      // not a log line
    }
    throw new Error(`the sample stills could not be rendered: ${reason || `exit ${result.code}`}`);
  }
  let record: {frames: {file: string; caption: string}[]};
  try {
    record = JSON.parse(fs.readFileSync(recordFile, 'utf8')) as {frames: {file: string; caption: string}[]};
  } catch (e) {
    log('error', 'style-preview', 'the preview script finished without a readable record', {stack, recordFile}, e);
    throw new Error(`the sample stills could not be rendered: the ${STACKS[stack].label} stack's preview left no record (${(e as Error).message})`);
  }
  try {
    fs.writeFileSync(drawnByFile, `${source}\n`);
  } catch (e) {
    // The stills are shown all the same; without the mark they are drawn again next time.
    log('warn', 'style-preview', 'the stills could not be marked with what drew them; they are drawn again next time', {dir, stack}, e);
  }
  log('info', 'style-preview', 'preview rendered', {dir, stack, frames: record.frames.length, gl, ms: Math.round(performance.now() - t0)});
  return {dir, styleHash, stack, frames: record.frames, cached: false, ms: Math.round(performance.now() - t0)};
};
