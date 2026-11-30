// Structured JSON logger usable in both the browser bundle and Node scripts.
// During `remotion render`, browser console output is forwarded to the terminal,
// so scene-level warnings surface in render logs.
type Level = 'debug' | 'info' | 'warn' | 'error';

export const log = (
  level: Level,
  context: string,
  message: string,
  extra: Record<string, unknown> = {},
  error?: unknown,
) => {
  const entry: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    context,
    message,
    ...extra,
  };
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
};
