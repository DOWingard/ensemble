// Client logger: structured console output; warn/error are also forwarded to the
// server log so failures in the UI are visible alongside capture/export logs.
function emit(level, context, message, extra = {}) {
  const entry = { timestamp: new Date().toISOString(), level, context, message };
  for (const [k, v] of Object.entries(extra)) {
    if (v instanceof Error) {
      entry.error = v.message;
      entry.stack = v.stack;
    } else entry.data = { ...(entry.data || {}), [k]: v };
  }
  (console[level] || console.log)(JSON.stringify(entry));
  if ((level === 'warn' || level === 'error') && typeof fetch === 'function' && typeof window !== 'undefined') {
    fetch('/api/log', { method: 'POST', body: JSON.stringify(entry) }).catch(() => {});
  }
}

export function logger(context) {
  return {
    debug: (m, x) => emit('debug', context, m, x),
    info: (m, x) => emit('info', context, m, x),
    warn: (m, x) => emit('warn', context, m, x),
    error: (m, x) => emit('error', context, m, x),
  };
}

const log = logger('window');
// Guarded so modules importing the logger can also be unit-tested under Node.
if (typeof window !== 'undefined') {
  window.addEventListener('error', (e) => {
    // Browsers report this when a ResizeObserver callback changes layout; it is benign if it does not repeat.
    if (/ResizeObserver loop/.test(e.message)) return log.debug('resize observer loop notice', { message: e.message });
    log.error('uncaught error', { err: e.error || new Error(e.message) });
  });
  window.addEventListener('unhandledrejection', (e) =>
    log.error('unhandled promise rejection', { err: e.reason instanceof Error ? e.reason : new Error(String(e.reason)) }),
  );
}
