// Logging for the effects package. The host application injects its own sink once
// (`setLogger`), so effect failures land in that application's log with its format;
// until then, and in tests, each entry is one JSON line on the console.
//
// The sink is looked up when an entry is written, not when a module asks for a
// logger, so modules may be imported before the host installs its sink.

const LEVELS = ['debug', 'info', 'warn', 'error'];

/** One JSON line per entry: {timestamp, level, context, message, ...data, error, stack}. */
function defaultSink(level, context, message, data, error) {
  const entry = { timestamp: new Date().toISOString(), level, context, message, ...(data || {}) };
  if (error !== undefined) {
    entry.error = error instanceof Error ? error.message : String(error);
    if (error instanceof Error && error.stack) entry.stack = error.stack;
  }
  let line;
  try {
    line = JSON.stringify(entry);
  } catch (err) {
    // Circular or otherwise unserialisable data must not lose the entry itself.
    line = JSON.stringify({ timestamp: entry.timestamp, level, context, message, error: entry.error ?? `log data could not be serialised: ${err?.message}`, stack: entry.stack });
  }
  (console[level] || console.log)(line);
}

let sink = defaultSink;

/** Install the host's sink; `null` restores the console default. */
export function setLogger(next) {
  sink = typeof next === 'function' ? next : defaultSink;
}

/**
 * Split call-site data into plain data and the error it carries: the first Error
 * value (call sites pass `{ err, ...}`) is lifted out so sinks receive it apart.
 */
function split(data) {
  if (data === undefined || data === null) return { data: undefined, error: undefined };
  if (data instanceof Error) return { data: undefined, error: data };
  if (typeof data !== 'object' || Array.isArray(data)) return { data: { data }, error: undefined };
  let error;
  let rest;
  for (const [k, v] of Object.entries(data)) {
    if (error === undefined && v instanceof Error) {
      error = v;
      rest ??= { ...data };
      delete rest[k];
    }
  }
  return { data: rest ?? data, error };
}

function write(level, context, message, data) {
  const parts = split(data);
  try {
    sink(level, context, String(message), parts.data, parts.error);
  } catch {
    // A broken sink must never break audio code; there is nowhere left to report it.
  }
}

/** A logger bound to one context, e.g. `logger('fx.chain').warn('...', { type })`. */
export function logger(context) {
  const out = {};
  for (const level of LEVELS) out[level] = (message, data) => write(level, context, message, data);
  return out;
}
