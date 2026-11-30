// Process, hashing and download helpers of the dependency checker. Nothing here knows about any
// particular dependency.
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** @typedef {(level: 'debug' | 'info' | 'warn' | 'error', context: string, message: string, data?: Record<string, unknown>, error?: unknown) => void} Log */

/** A failure the user is shown word for word. `code`: network | http | checksum | failed | unsupported. */
export class DepError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'DepError';
    this.code = code;
  }
}

/** @param {string} file @returns {Promise<string>} */
export const sha256File = (file) =>
  new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });

/**
 * Runs a program to its end. Resolves with the exit code and output; rejects only when the
 * program cannot be started. `onLine` receives every output line as it is printed.
 * @param {string} bin @param {string[]} args
 * @param {{cwd?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number, onLine?: (line: string) => void, input?: string}} [o]
 * @returns {Promise<{code: number, stdout: string, stderr: string, timedOut: boolean}>}
 */
export const run = (bin, args, o = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(bin, args, {cwd: o.cwd, env: o.env ?? process.env, stdio: [o.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']});
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let tail = '';
    const lines = (/** @type {Buffer} */ d) => {
      if (!o.onLine) return;
      // Progress bars redraw with a carriage return; each redraw counts as a line.
      const parts = (tail + d.toString()).split(/[\r\n]+/);
      tail = parts.pop() ?? '';
      for (const line of parts) if (line.trim()) o.onLine(line);
    };
    child.stdout.on('data', (d) => {
      stdout += d;
      lines(d);
    });
    child.stderr.on('data', (d) => {
      stderr += d;
      lines(d);
    });
    if (o.input !== undefined) child.stdin?.end(o.input);
    const timer = o.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, o.timeoutMs)
      : null;
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      if (tail.trim()) o.onLine?.(tail);
      resolve({code: code ?? (signal ? 128 : 1), stdout, stderr, timedOut});
    });
  });

/** The first of `names` found in the PATH of `env`, as an absolute path, or null. */
export const onPath = (/** @type {string} */ name, /** @type {NodeJS.ProcessEnv} */ env = process.env) => {
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not in this directory
    }
  }
  return null;
};

/** No data for this long means the download has stalled. */
const IDLE_MS = 45_000;

/**
 * Downloads `url` to `dest`. The bytes go to `<dest>.part` and are hashed on the way; the file
 * takes its name only when the checksum matches, so a file at `dest` is always a verified one.
 * @param {string} url @param {string} dest
 * @param {{sha256?: string, onProgress?: (done: number, total: number | null) => void, log?: Log}} [o]
 */
export const download = async (url, dest, o = {}) => {
  const t0 = performance.now();
  const part = `${dest}.part`;
  fs.mkdirSync(path.dirname(dest), {recursive: true});
  const abort = new AbortController();
  let idle = setTimeout(() => abort.abort(), IDLE_MS);
  let res;
  try {
    res = await fetch(url, {signal: abort.signal, redirect: 'follow'});
  } catch (e) {
    clearTimeout(idle);
    const cause = /** @type {any} */ (e)?.cause?.code ?? /** @type {Error} */ (e).message;
    o.log?.('error', 'deps', 'download could not start', {url, cause}, e);
    throw new DepError('network', `Could not reach ${new URL(url).host} (${cause}). Check the network connection and try again.`);
  }
  if (!res.ok || !res.body) {
    clearTimeout(idle);
    o.log?.('error', 'deps', 'download refused by the server', {url, status: res.status});
    throw new DepError('http', `${new URL(url).host} answered ${res.status} for ${path.basename(dest)}.`);
  }
  const total = Number(res.headers.get('content-length')) || null;
  const hash = createHash('sha256');
  const out = fs.createWriteStream(part);
  let done = 0;
  let told = 0;
  try {
    for await (const chunk of res.body) {
      clearTimeout(idle);
      idle = setTimeout(() => abort.abort(), IDLE_MS);
      hash.update(chunk);
      done += chunk.length;
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      // Chunks arrive hundreds of times a second; a listener hears about it a few times a second.
      if (performance.now() - told > 250) {
        told = performance.now();
        o.onProgress?.(done, total);
      }
    }
    o.onProgress?.(done, total);
    await new Promise((resolve, reject) => out.end((/** @type {any} */ e) => (e ? reject(e) : resolve(null))));
  } catch (e) {
    out.destroy();
    fs.rmSync(part, {force: true});
    const stalled = abort.signal.aborted;
    o.log?.('error', 'deps', stalled ? 'download stalled' : 'download interrupted', {url, done, total}, e);
    throw new DepError('network', stalled ? `The download of ${path.basename(dest)} stalled after ${Math.round(done / 1e6)} MB. Try again.` : `The download of ${path.basename(dest)} was interrupted (${/** @type {Error} */ (e).message}). Try again.`);
  } finally {
    clearTimeout(idle);
  }
  const got = hash.digest('hex');
  if (o.sha256 && got !== o.sha256) {
    fs.rmSync(part, {force: true});
    o.log?.('error', 'deps', 'downloaded file failed its checksum; it was discarded', {url, expected: o.sha256, got, bytes: done});
    throw new DepError('checksum', `${path.basename(dest)} did not match its checksum (expected ${o.sha256.slice(0, 12)}…, got ${got.slice(0, 12)}…). The file was discarded; try again.`);
  }
  fs.renameSync(part, dest);
  o.log?.('info', 'deps', 'downloaded and verified', {file: dest, bytes: done, ms: Math.round(performance.now() - t0)});
  return {bytes: done, sha256: got};
};

/** Compares dotted version numbers: negative, zero or positive, like a sort comparator. */
export const compareVersions = (/** @type {string} */ a, /** @type {string} */ b) => {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
};

/** Removes terminal colour and hyperlink sequences from a program's output. */
export const stripAnsi = (/** @type {string} */ s) =>
  s
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\]8;[^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');

/** Quotes a path for a POSIX shell script. */
export const shQuote = (/** @type {string} */ s) => `'${s.replace(/'/g, `'\\''`)}'`;
