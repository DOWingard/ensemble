// One agent tool call as a compact row (icon, summary, status) that expands to its input and
// result. Edits render as a folded line diff, Bash as a command line, TodoWrite as a checklist, a
// sound render as its code and the table of its checks.
import {memo, useMemo, useState, type ReactNode} from 'react';
import type {ToolPart} from '../../../shared/types';
import '../../sound/sound.css';
import {asRecord, cx, lineDiff, prettyJson, samePart, str, toolKind, type DiffLine, type ToolKind} from './chatUtils';
import {IconCheck, IconChevron, IconFile, IconFilePlus, IconList, IconPencil, IconSearch, IconTerminal, IconTool} from './icons';

/** A speaker with one sound wave, drawn like the other chat icons. */
const IconSound = ({size = 14}: {size?: number}) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path d="M2.5 6.25h2.5L8.5 3.5v9L5 9.75H2.5z" />
    <path d="M11 5.75a3.25 3.25 0 0 1 0 4.5" />
    <path d="M12.75 4a5.75 5.75 0 0 1 0 8" />
  </svg>
);

const KIND_ICON: Record<ToolKind, (p: {size?: number}) => ReactNode> = {
  read: IconFile,
  edit: IconPencil,
  write: IconFilePlus,
  bash: IconTerminal,
  search: IconSearch,
  todo: IconList,
  sound: IconSound,
  other: IconTool,
};

// ---------------------------------------------------------------- sound tools

/** The result of a sound tool call as an object; null while it runs, for an error, or for text
 * that is not JSON. */
const soundResult = (part: ToolPart): Record<string, unknown> | null => {
  if (part.status !== 'done' || !part.result) return null;
  try {
    const v: unknown = JSON.parse(part.result);
    const r = asRecord(v);
    return r.error === undefined ? r : null;
  } catch {
    return null;
  }
};
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const clockShort = (seconds: number) => {
  const t = Math.max(0, seconds);
  const m = Math.floor(t / 60);
  return `${m}:${(t - m * 60).toFixed(2).padStart(5, '0')}`;
};

/** The row title of a sound tool call: the server's summary of what was asked, with the names,
 * channel and time the result settled on once it is there. */
const soundTitle = (part: ToolPart, fallback: string): string => {
  const r = soundResult(part);
  if (!r) return fallback;
  // mcp__ensemble__sfx_render → sfx_render
  const tool = part.name.slice(part.name.lastIndexOf('__') + 2);
  const input = asRecord(part.input);
  switch (tool) {
    case 'sfx_render': {
      const engine = str(asRecord(r.engine).id) ?? str(input.engine);
      const dur = num(r.durationSec) ?? num(input.durationSec);
      return ['Rendered a sound', str(input.name), engine, dur !== null ? `${dur} s` : null].filter(Boolean).join(' · ');
    }
    case 'sfx_keep': {
      const name = str(asRecord(r.sample).name);
      return name ? `Saved a sound to the Audio list · ${name}` : fallback;
    }
    case 'sfx_place': {
      const clip = asRecord(r.clip);
      const start = num(clip.start);
      const name = str(asRecord(r.sample).name) ?? str(input.name);
      const channel = str(clip.channel);
      return channel && start !== null ? ['Placed a sound', name, `${channel} @ ${clockShort(start)}`].filter(Boolean).join(' · ') : fallback;
    }
    case 'sfx_change': {
      const id = str(asRecord(r.clip).id);
      return id ? `Changed a sound · ${id}` : fallback;
    }
    case 'sfx_remove': {
      const removed = asRecord(r.removed);
      const id = str(removed.clip) ?? str(removed.sample);
      return id ? `Removed a sound · ${id}` : fallback;
    }
    default:
      return fallback;
  }
};

type Check = {id: string; pass: boolean; blocking: boolean; value?: number | string; limit?: string; hint?: string};
const asChecks = (v: unknown): Check[] =>
  Array.isArray(v) ? v.map(asRecord).filter((c): c is Record<string, unknown> & Check => typeof c.id === 'string' && typeof c.pass === 'boolean').map((c) => c as Check) : [];

/** The checks of a rendered sound: what failed first, each with its value, limit and hint. */
const SoundChecks = ({result}: {result: Record<string, unknown>}) => {
  const checks = asChecks(result.checks).sort((a, b) => Number(a.pass) - Number(b.pass));
  if (!checks.length) return <div className="chat-tool-sub">No checks reported</div>;
  return (
    <table className="snd-checks">
      <tbody>
        {checks.map((c) => (
          <tr key={c.id} className={cx(!c.pass && (c.blocking ? 'is-fail' : 'is-warn'))}>
            <td className="snd-check-mark">{c.pass ? '✓' : c.blocking ? '✗' : '!'}</td>
            <td className="snd-check-id">{c.id}</td>
            <td className="snd-check-value">
              {c.value !== undefined ? String(c.value) : ''}
              {c.limit ? ` (${c.limit})` : ''}
            </td>
            <td className="snd-check-hint">{c.pass ? '' : (c.hint ?? '')}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
};

/** Input of a sound tool call: the code of a render in a code block, the rest as JSON. */
const SoundInput = ({part}: {part: ToolPart}) => {
  const input = asRecord(part.input);
  const code = str(input.code);
  if (code === undefined) {
    const json = prettyJson(part.input);
    return json && json !== '{}' ? <Clipped text={json} maxLines={14} /> : <div className="chat-tool-sub">No input</div>;
  }
  const rest = Object.fromEntries(Object.entries(input).filter(([k]) => k !== 'code'));
  return (
    <>
      <Clipped text={prettyJson(rest)} maxLines={10} />
      <Clipped text={code} maxLines={18} className="chat-clip-write" />
    </>
  );
};

/** Monospace text clipped to a few lines with a "show more" toggle. */
export const Clipped = ({text, maxLines = 12, maxChars = 2400, className}: {text: string; maxLines?: number; maxChars?: number; className?: string}) => {
  const [open, setOpen] = useState(false);
  const {clipped, hidden} = useMemo(() => {
    const lines = text.split('\n');
    let cut = lines.length > maxLines ? lines.slice(0, maxLines).join('\n') : text;
    if (cut.length > maxChars) cut = cut.slice(0, maxChars);
    return {clipped: cut, hidden: lines.length - cut.split('\n').length};
  }, [text, maxLines, maxChars]);
  const isClipped = clipped.length < text.length;
  return (
    <div className={cx('chat-clip', className)}>
      <pre>{open || !isClipped ? text : clipped}</pre>
      {isClipped && (
        <button type="button" className="en-link chat-link-btn" onClick={() => setOpen((o) => !o)}>
          {open ? 'Show less' : hidden > 0 ? `Show more (${hidden} more line${hidden === 1 ? '' : 's'})` : 'Show more'}
        </button>
      )}
    </div>
  );
};

const DIFF_PREVIEW_LINES = 80;

const Diff = ({oldText, newText}: {oldText: string; newText: string}) => {
  const [open, setOpen] = useState(false);
  const lines = useMemo<DiffLine[]>(() => lineDiff(oldText, newText), [oldText, newText]);
  const shown = open ? lines : lines.slice(0, DIFF_PREVIEW_LINES);
  const added = lines.reduce((n, l) => n + (l.op === '+' ? 1 : 0), 0);
  const removed = lines.reduce((n, l) => n + (l.op === '-' ? 1 : 0), 0);
  return (
    <div className="chat-diff">
      <div className="chat-diff-stat">
        <span className="is-add">+{added}</span> <span className="is-del">−{removed}</span>
      </div>
      <div className="chat-diff-body" role="table" aria-label="Line changes">
        {shown.map((l, i) =>
          l.op === 'skip' ? (
            <div key={i} className="chat-diff-line is-skip">
              ⋯ {l.count} unchanged line{l.count === 1 ? '' : 's'}
            </div>
          ) : (
            <div key={i} className={cx('chat-diff-line', l.op === '+' && 'is-add', l.op === '-' && 'is-del')}>
              <span className="chat-diff-op">{l.op === ' ' ? '' : l.op === '-' ? '−' : '+'}</span>
              <span className="chat-diff-text">{l.text || ' '}</span>
            </div>
          ),
        )}
      </div>
      {lines.length > DIFF_PREVIEW_LINES && (
        <button type="button" className="en-link chat-link-btn" onClick={() => setOpen((o) => !o)}>
          {open ? 'Show less' : `Show ${lines.length - DIFF_PREVIEW_LINES} more diff lines`}
        </button>
      )}
    </div>
  );
};

const Field = ({label, children}: {label: string; children: ReactNode}) => (
  <div className="chat-tool-field">
    <span className="chat-tool-field-k">{label}</span>
    <span className="chat-tool-field-v">{children}</span>
  </div>
);

type Todo = {content?: string; activeForm?: string; status?: string};

const ToolInput = ({part, kind}: {part: ToolPart; kind: ToolKind}) => {
  if (kind === 'sound') return <SoundInput part={part} />;
  const input = asRecord(part.input);
  const name = part.name.toLowerCase();
  const file = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path);

  if (name === 'edit' && typeof input.old_string === 'string' && typeof input.new_string === 'string') {
    return (
      <>
        {file && <Field label="file">{file}</Field>}
        {input.replace_all === true && <Field label="mode">replace all occurrences</Field>}
        <Diff oldText={input.old_string} newText={input.new_string} />
      </>
    );
  }
  if (name === 'multiedit' && Array.isArray(input.edits)) {
    const edits = input.edits.map(asRecord);
    return (
      <>
        {file && <Field label="file">{file}</Field>}
        {edits.map((e, i) => (
          <div key={i} className="chat-tool-multi">
            <div className="chat-tool-sub">
              Edit {i + 1} of {edits.length}
              {e.replace_all === true ? ' · replace all' : ''}
            </div>
            <Diff oldText={str(e.old_string) ?? ''} newText={str(e.new_string) ?? ''} />
          </div>
        ))}
      </>
    );
  }
  if (name === 'write' && typeof input.content === 'string') {
    return (
      <>
        {file && <Field label="file">{file}</Field>}
        <Clipped text={input.content} maxLines={14} className="chat-clip-write" />
      </>
    );
  }
  if (kind === 'bash' && typeof input.command === 'string') {
    return (
      <>
        {typeof input.description === 'string' && <div className="chat-tool-sub">{input.description}</div>}
        <Clipped text={`$ ${input.command}`} maxLines={8} className="chat-clip-cmd" />
      </>
    );
  }
  if (name === 'read' && file) {
    const range = [input.offset !== undefined ? `from line ${String(input.offset)}` : '', input.limit !== undefined ? `${String(input.limit)} lines` : ''].filter(Boolean).join(', ');
    return (
      <>
        <Field label="file">{file}</Field>
        {range && <Field label="range">{range}</Field>}
      </>
    );
  }
  if (kind === 'todo' && Array.isArray(input.todos)) {
    const todos = input.todos as Todo[];
    return (
      <ul className="chat-todos">
        {todos.map((t, i) => (
          <li key={i} className={cx('chat-todo', t.status === 'completed' && 'is-done', t.status === 'in_progress' && 'is-active')}>
            <span className="chat-todo-box" aria-hidden="true">
              {t.status === 'completed' ? <IconCheck size={10} /> : null}
            </span>
            <span>{t.status === 'in_progress' ? (t.activeForm ?? t.content) : t.content}</span>
          </li>
        ))}
      </ul>
    );
  }
  const json = prettyJson(part.input);
  return json && json !== '{}' ? <Clipped text={json} maxLines={14} /> : <div className="chat-tool-sub">No input</div>;
};

const StatusIcon = ({status}: {status: ToolPart['status']}) =>
  status === 'running' ? (
    <span className="chat-tool-status is-running en-agent" title="Running" />
  ) : status === 'done' ? (
    <span className="chat-tool-status is-done" title="Done">
      <IconCheck size={12} />
    </span>
  ) : (
    <span className="chat-tool-status is-error en-error-mark" title="Failed" />
  );

// Structural memo: streamed upserts replace every part object of the message, not only the changed one.
export const ToolRow = memo(function ToolRow({part}: {part: ToolPart}) {
  const [open, setOpen] = useState(false);
  const kind = toolKind(part.name);
  const Icon = KIND_ICON[kind];
  const summary = kind === 'sound' ? soundTitle(part, part.summary || part.name) : part.summary || part.name;
  const rendered = kind === 'sound' && part.name.endsWith('sfx_render') ? soundResult(part) : null;
  return (
    <div className={cx('chat-tool', `is-${part.status}`, open && 'is-open')}>
      <button type="button" className="chat-tool-head" aria-expanded={open} onClick={() => setOpen((o) => !o)} title={`${part.name}: ${summary}`}>
        <IconChevron size={10} className="chat-tool-chev" />
        <span className={cx('chat-tool-icon', `k-${kind}`)}>
          <Icon size={13} />
        </span>
        <span className="chat-tool-summary">{summary}</span>
        <StatusIcon status={part.status} />
      </button>
      {open && (
        <div className="chat-tool-body">
          <div className="chat-tool-section">
            <div className="chat-tool-label">{part.name}</div>
            <ToolInput part={part} kind={kind} />
          </div>
          <div className="chat-tool-section">
            <div className="chat-tool-label">{part.status === 'error' ? 'Error' : 'Result'}</div>
            {rendered ? (
              <SoundChecks result={rendered} />
            ) : part.result !== undefined && part.result !== '' ? (
              <Clipped text={part.result} className={part.status === 'error' ? 'is-error' : undefined} />
            ) : (
              <div className="chat-tool-sub">{part.status === 'running' ? 'Running…' : 'No output'}</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}, (a, b) => samePart(a.part, b.part));
