// Client logging: structured JSON to the console; warnings and errors are also forwarded to the
// server log (POST /api/log) so failures in the browser show up next to server events.
import type {ClientLogBody} from '../shared/types';

export const clog = (level: ClientLogBody['level'], context: string, message: string, extra: Record<string, unknown> = {}, error?: unknown) => {
  const e = error as {message?: string; stack?: string} | undefined;
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    context,
    message,
    ...extra,
    ...(error !== undefined ? {error: e?.message ?? String(error), stack: e?.stack} : {}),
  };
  (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(JSON.stringify(entry));
  if (level === 'warn' || level === 'error') {
    const body: ClientLogBody = {level, context, message, extra: {...extra, ...(error !== undefined ? {error: entry.error, stack: entry.stack} : {})}};
    fetch('/api/log', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)}).catch(() => undefined);
  }
};
