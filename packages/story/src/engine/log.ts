// Structured JSON logging for the page side of the story stack. One JSON object per console line,
// in the same line format as the math stack's logger; during a render the browser console is
// forwarded, so error lines reach the server log. Every context is prefixed `story:` so the lines
// of this package are easy to pick out of a mixed render log.

export type Level = 'debug' | 'info' | 'warn' | 'error';

const PREFIX = 'story:';
/** Keys `warnOnce` remembers; past this the set is cleared so a long session cannot grow it without bound. */
const ONCE_CAP = 500;
const seen = new Set<string>();

const ctxName = (context: string) => (context.startsWith(PREFIX) ? context : PREFIX + context);

export function log(level: Level, context: string, message: string, extra: Record<string, unknown> = {}, error?: unknown): void {
  const entry: Record<string, unknown> = {timestamp: new Date().toISOString(), level, context: ctxName(context), message, ...extra};
  if (error instanceof Error) {
    entry.error = error.message;
    entry.stack = error.stack;
  } else if (error !== undefined) {
    entry.error = String(error);
  }
  const line = JSON.stringify(entry);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

/** Log a recoverable problem once per key, so per-frame code cannot flood the output. */
export function warnOnce(key: string, context: string, message: string, extra: Record<string, unknown> = {}): void {
  if (seen.has(key)) return;
  if (seen.size >= ONCE_CAP) seen.clear();
  seen.add(key);
  log('warn', context, message, extra);
}

/** Time a block and log its duration at debug level; rethrows after logging on failure. */
export function timed<T>(context: string, message: string, fn: () => T, extra: Record<string, unknown> = {}): T {
  const t0 = performance.now();
  try {
    const out = fn();
    log('debug', context, message, {...extra, ms: Math.round(performance.now() - t0)});
    return out;
  } catch (e) {
    log('error', context, `${message} failed`, {...extra, ms: Math.round(performance.now() - t0)}, e);
    throw e;
  }
}
