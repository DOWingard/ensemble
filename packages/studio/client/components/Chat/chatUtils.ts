// Pure helpers for the chat panel: formatting, cheap structural equality for memoised rows, tool
// classification and a small line diff for Edit tool inputs.
import type {ChatMessage, ChatPart, Ref} from '../../../shared/types';

export const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(' ');

/** "just now", "12m", "2h", "3d" — compact age for the header pill. */
export const fmtAge = (fromIso: string | null | undefined, now: number): string | null => {
  if (!fromIso) return null;
  const t = Date.parse(fromIso);
  if (!Number.isFinite(t)) return null;
  const s = Math.max(0, (now - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
};

export const fmtClock = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const time = d.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
  return sameDay ? time : `${d.toLocaleDateString([], {month: 'short', day: 'numeric'})} ${time}`;
};

export const fmtDuration = (ms: number): string => {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 59.95) return `${s.toFixed(1)} s`;
  const whole = Math.round(s);
  const m = Math.floor(whole / 60);
  return `${m}m ${whole - m * 60}s`;
};

export const fmtCost = (usd: number): string => (usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`);

// ---------- memo equality ----------

const sameJson = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
};

export const samePart = (a: ChatPart, b: ChatPart): boolean => {
  if (a === b) return true;
  if (a.type !== b.type) return false;
  if (a.type === 'tool' && b.type === 'tool') {
    return a.id === b.id && a.status === b.status && a.summary === b.summary && a.result === b.result && a.name === b.name && sameJson(a.input, b.input);
  }
  return (a as {text: string}).text === (b as {text: string}).text;
};

const sameRefs = (a: Ref[] | undefined, b: Ref[] | undefined) => a === b || sameJson(a ?? [], b ?? []);

/** Structural equality used by the memoised message rows: the store may rebuild message objects
 * (history reloads, upserts), and only messages whose content actually changed should re-render. */
export const sameMessage = (a: ChatMessage, b: ChatMessage): boolean => {
  if (a === b) return true;
  if (a.id !== b.id || a.role !== b.role || a.status !== b.status || a.createdAt !== b.createdAt) return false;
  if (a.parts.length !== b.parts.length) return false;
  for (let i = 0; i < a.parts.length; i++) if (!samePart(a.parts[i], b.parts[i])) return false;
  if (!sameRefs(a.refs, b.refs)) return false;
  if ((a.captures ?? []).join('\n') !== (b.captures ?? []).join('\n')) return false;
  if ((a.images ?? []).join('\n') !== (b.images ?? []).join('\n')) return false;
  const am = a.meta ?? {};
  const bm = b.meta ?? {};
  return am.durationMs === bm.durationMs && am.costUsd === bm.costUsd && am.error === bm.error && (am.keywords ?? []).join(' ') === (bm.keywords ?? []).join(' ');
};

// ---------- tools ----------

export type ToolKind = 'read' | 'edit' | 'write' | 'bash' | 'search' | 'todo' | 'sound' | 'other';

/** Prefix of the studio's sound tools as the agent names them. */
export const SOUND_TOOL_PREFIX = 'mcp__ensemble__sfx_';

export const toolKind = (name: string): ToolKind => {
  const n = name.toLowerCase();
  if (n.startsWith(SOUND_TOOL_PREFIX)) return 'sound';
  if (n === 'read' || n === 'notebookread') return 'read';
  if (n === 'edit' || n === 'multiedit' || n === 'notebookedit') return 'edit';
  if (n === 'write') return 'write';
  if (n === 'bash' || n === 'bashoutput' || n === 'killshell' || n === 'killbash') return 'bash';
  if (n === 'grep' || n === 'glob' || n === 'ls' || n === 'websearch' || n === 'toolsearch') return 'search';
  if (n === 'todowrite') return 'todo';
  return 'other';
};

/** Narrow an unknown tool input to a plain record (tool inputs are JSON objects from the CLI). */
export const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

export const prettyJson = (v: unknown): string => {
  if (v === undefined) return '';
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
};

// ---------- line diff ----------

export type DiffLine = {op: ' ' | '-' | '+'; text: string} | {op: 'skip'; count: number};

const MAX_LCS_CELLS = 250_000;
const CONTEXT = 2;

/** Line diff of an Edit's old/new strings. Uses an LCS table for inputs up to ~500×500 lines and
 * falls back to "all removed, then all added" beyond that; long unchanged runs are folded. */
export const lineDiff = (oldText: string, newText: string): DiffLine[] => {
  const a = oldText.split('\n');
  const b = newText.split('\n');
  // Trim the common head/tail first: Edit strings usually differ in a few middle lines.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const am = a.slice(head, a.length - tail);
  const bm = b.slice(head, b.length - tail);

  const mid: {op: ' ' | '-' | '+'; text: string}[] = [];
  if (am.length * bm.length > MAX_LCS_CELLS) {
    am.forEach((text) => mid.push({op: '-', text}));
    bm.forEach((text) => mid.push({op: '+', text}));
  } else {
    const n = am.length;
    const m = bm.length;
    const w = m + 1;
    const dp = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] = am[i] === bm[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (am[i] === bm[j]) {
        mid.push({op: ' ', text: am[i]});
        i++;
        j++;
      } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
        mid.push({op: '-', text: am[i++]});
      } else {
        mid.push({op: '+', text: bm[j++]});
      }
    }
    while (i < n) mid.push({op: '-', text: am[i++]});
    while (j < m) mid.push({op: '+', text: bm[j++]});
  }

  const all: {op: ' ' | '-' | '+'; text: string}[] = [
    ...a.slice(0, head).map((text) => ({op: ' ' as const, text})),
    ...mid,
    ...a.slice(a.length - tail).map((text) => ({op: ' ' as const, text})),
  ];

  // Fold unchanged runs, keeping CONTEXT lines next to each change.
  const out: DiffLine[] = [];
  let k = 0;
  while (k < all.length) {
    if (all[k].op !== ' ') {
      out.push(all[k++]);
      continue;
    }
    let end = k;
    while (end < all.length && all[end].op === ' ') end++;
    const run = all.slice(k, end);
    const keepHead = k === 0 ? 0 : CONTEXT;
    const keepTail = end === all.length ? 0 : CONTEXT;
    if (run.length > keepHead + keepTail + 1) {
      out.push(...run.slice(0, keepHead));
      out.push({op: 'skip', count: run.length - keepHead - keepTail});
      out.push(...run.slice(run.length - keepTail));
    } else {
      out.push(...run);
    }
    k = end;
  }
  return out;
};

/** Text of the last `text` part, for previews. */
export const messageText = (m: ChatMessage): string =>
  m.parts
    .filter((p): p is {type: 'text'; text: string} => p.type === 'text')
    .map((p) => p.text)
    .join('\n\n');
