// Structured JSON logging: one object per line with timestamp, level, context, message and,
// for failures, error + stack. Errors go to stderr, everything else to stdout.
import {randomUUID} from 'node:crypto';

export type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = {debug: 10, info: 20, warn: 30, error: 40};
const threshold = ORDER[(process.env.STUDIO_LOG_LEVEL as Level) ?? 'info'] ?? ORDER.info;

export const log = (level: Level, context: string, message: string, extra: Record<string, unknown> = {}, error?: unknown) => {
  if (ORDER[level] < threshold) return;
  const entry: Record<string, unknown> = {timestamp: new Date().toISOString(), level, context, message, ...extra};
  if (error !== undefined) {
    const e = error as {message?: string; stack?: string};
    entry.error = e?.message ?? String(error);
    if (e?.stack) entry.stack = e.stack;
  }
  const line = JSON.stringify(entry);
  if (level === 'error' || level === 'warn') process.stderr.write(line + '\n');
  else process.stdout.write(line + '\n');
};

export const traceId = (prefix = 't') => `${prefix}-${randomUUID().slice(0, 8)}`;

/** Logs start/finish/failure and duration of an async operation. */
export const timed = async <T>(context: string, message: string, extra: Record<string, unknown>, fn: () => Promise<T>): Promise<T> => {
  const t0 = performance.now();
  log('debug', context, `${message}: started`, extra);
  try {
    const out = await fn();
    log('info', context, `${message}: done`, {...extra, ms: Math.round(performance.now() - t0)});
    return out;
  } catch (e) {
    log('error', context, `${message}: failed`, {...extra, ms: Math.round(performance.now() - t0)}, e);
    throw e;
  }
};
