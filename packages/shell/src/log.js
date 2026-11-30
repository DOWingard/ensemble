// JSON-line logging for the main process, in the same shape as the two servers' logs
// (timestamp, level, context, message, error, stack). Lines go to the log folder and to the
// terminal the application was started from.
import fs from 'node:fs';
import path from 'node:path';

const LEVELS = {debug: 10, info: 20, warn: 30, error: 40};
const MAX_BYTES = 5 * 1024 * 1024;
const KEEP = 3;

/** Renames `file` to `file.1` (shifting older ones up) when it has grown past the limit. */
export const rotate = (/** @type {string} */ file) => {
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    return;
  }
  if (size < MAX_BYTES) return;
  for (let i = KEEP - 1; i >= 1; i--) {
    try {
      fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`);
    } catch {
      // no older file in this slot
    }
  }
  fs.renameSync(file, `${file}.1`);
};

/** @typedef {(level: 'debug' | 'info' | 'warn' | 'error', context: string, message: string, extra?: Record<string, unknown>, error?: unknown) => void} Log */

/**
 * @param {{dir: string, level?: string}} opts
 * @returns {{log: Log, file: string, close: () => void}}
 */
export const createLogger = (opts) => {
  const threshold = LEVELS[/** @type {keyof typeof LEVELS} */ (opts.level ?? 'info')] ?? LEVELS.info;
  const file = path.join(opts.dir, 'shell.log');
  /** @type {fs.WriteStream | null} */
  let stream = null;
  let fileError = null;
  try {
    fs.mkdirSync(opts.dir, {recursive: true});
    rotate(file);
    stream = fs.createWriteStream(file, {flags: 'a'});
    stream.on('error', (e) => {
      // Logging must never take the application down; the terminal copy still works.
      process.stderr.write(JSON.stringify({timestamp: new Date().toISOString(), level: 'error', context: 'log', message: 'log file write failed', file, error: e.message}) + '\n');
      stream = null;
    });
  } catch (e) {
    fileError = /** @type {Error} */ (e);
  }
  /** @type {Log} */
  const log = (level, context, message, extra = {}, error) => {
    if (LEVELS[level] < threshold) return;
    /** @type {Record<string, unknown>} */
    const entry = {timestamp: new Date().toISOString(), level, context, message, ...extra};
    if (error !== undefined && error !== null) {
      entry.error = error instanceof Error ? error.message : String(error);
      if (error instanceof Error && error.stack) entry.stack = error.stack;
    }
    const line = JSON.stringify(entry) + '\n';
    (LEVELS[level] >= LEVELS.warn ? process.stderr : process.stdout).write(line);
    stream?.write(line);
  };
  if (fileError) log('error', 'log', 'log folder unavailable; logging to the terminal only', {dir: opts.dir}, fileError);
  return {log, file, close: () => stream?.end()};
};
