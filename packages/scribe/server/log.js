// Structured JSON logger. One line per event on stdout (debug/info) or stderr (warn/error).
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[process.env.SCRIBE_LOG_LEVEL || 'info'] ?? LEVELS.info;

function emit(level, context, message, extra = {}) {
  if (LEVELS[level] < threshold) return;
  const entry = { timestamp: new Date().toISOString(), level, context, message };
  for (const [k, v] of Object.entries(extra)) {
    if (v instanceof Error) {
      entry.error = v.message;
      entry.stack = v.stack;
    } else {
      entry[k] = v;
    }
  }
  const line = JSON.stringify(entry);
  (LEVELS[level] >= LEVELS.warn ? process.stderr : process.stdout).write(line + '\n');
}

export function logger(context) {
  return {
    debug: (msg, extra) => emit('debug', context, msg, extra),
    info: (msg, extra) => emit('info', context, msg, extra),
    warn: (msg, extra) => emit('warn', context, msg, extra),
    error: (msg, extra) => emit('error', context, msg, extra),
  };
}
