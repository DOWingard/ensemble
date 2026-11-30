// Transcript rows: user bubbles (text with keyword chips, ref chips, attached images, frame captures), assistant turns (markdown,
// thinking, tool rows, streaming state) and centred system notes. Rows are memoised structurally
// so a long transcript re-renders only the message that is streaming.
import {memo, useEffect, useState, type ReactNode} from 'react';
import type {ChatMessage} from '../../../shared/types';
import {fileUrl} from '../../api';
import {clog} from '../../log';
import {chatProjectOf, useStudio} from '../../store';
import {cx, fmtClock, fmtCost, fmtDuration, sameMessage} from './chatUtils';
import {IconChevron, IconClock, IconSpark, IconStop, Spinner} from './icons';
import {Markdown} from './Markdown';
import {RefChip} from './RefChip';
import {ToolRow} from './ToolRow';

/** Opens pictures of one message in the viewer; `what` names them there ('Frame capture' when left out). */
export type OpenCapture = (urls: string[], index: number, what?: string) => void;

const Dots = () => (
  <span className="chat-dots" aria-hidden="true">
    <i />
    <i />
    <i />
  </span>
);

/** Time, duration and cost, revealed on hover over the row. */
const MetaTip = ({m}: {m: ChatMessage}) => {
  const bits = [fmtClock(m.createdAt)];
  if (m.meta?.durationMs !== undefined) bits.push(fmtDuration(m.meta.durationMs));
  if (m.meta?.costUsd !== undefined) bits.push(fmtCost(m.meta.costUsd));
  const text = bits.filter(Boolean).join(' · ');
  // Always rendered (even empty) so every row reserves the same space under it.
  return (
    <span className="chat-meta" role="note">
      {text}
    </span>
  );
};

const Thinking = memo(function Thinking({text, active}: {text: string; active: boolean}) {
  const [open, setOpen] = useState(false);
  return (
    <div className={cx('chat-think', open && 'is-open', active && 'is-active')}>
      <button type="button" className={cx('chat-think-head', active && 'en-agent')} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <IconChevron size={10} className="chat-think-chev" />
        <IconSpark size={11} />
        <span>Thinking</span>
        {active && <Dots />}
      </button>
      {open && <div className="chat-think-body">{text.trim() || '…'}</div>}
    </div>
  );
});

/** A picture of a user message as a thumbnail: a frame capture, or (`attached`) an image the user sent along. */
const Capture = ({url, index, onOpen, attached = false}: {url: string; index: number; onOpen: (i: number) => void; attached?: boolean}) => {
  const [failed, setFailed] = useState(false);
  return (
    <button type="button" className={cx('chat-capture', attached && 'is-attached', failed && 'is-failed')} onClick={() => onOpen(index)} title={attached ? 'Open attached image' : 'Open frame capture'}>
      {failed ? (
        <span className="chat-capture-missing">{attached ? 'image unavailable' : 'capture unavailable'}</span>
      ) : (
        <img
          src={url}
          alt={attached ? `Attached image ${index + 1}` : `Frame capture ${index + 1}`}
          loading="lazy"
          decoding="async"
          onError={() => {
            clog('warn', 'chat.capture', attached ? 'attached image thumbnail failed to load' : 'capture thumbnail failed to load', {url});
            setFailed(true);
          }}
        />
      )}
    </button>
  );
};

// Same token rule the server resolves keywords with: a slash at the start or after whitespace or
// an opening bracket, then a name in any letter case.
const KEYWORD_RE = /(^|[\s([{])\/([a-z0-9][a-z0-9-]{0,31})(?![a-z0-9-])/gi;

/** `name` is lower case; the chip shows the keyword's own spelling when it has one. */
const KeywordChip = memo(function KeywordChip({name}: {name: string}) {
  const description = useStudio((s) => s.keywords?.find((k) => k.name === name)?.description ?? null);
  const label = useStudio((s) => s.keywords?.find((k) => k.name === name)?.label ?? null);
  const loaded = useStudio((s) => s.keywords !== null);
  useEffect(() => {
    if (!loaded) void useStudio.getState().loadKeywords();
  }, [loaded]);
  return (
    <span className="chat-kw" title={description ?? `Keyword /${name}`}>
      <span className="chat-kw-slash">/</span>
      {label ?? name}
    </span>
  );
});

/** The text with every resolved `/name` keyword as a chip; everything else stays verbatim. */
const withKeywordChips = (text: string, keywords: string[] | undefined): ReactNode => {
  if (!keywords?.length) return text;
  const known = new Set(keywords.map((k) => k.toLowerCase()));
  const out: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(KEYWORD_RE)) {
    const name = match[2].toLowerCase();
    if (!known.has(name)) continue;
    const at = (match.index ?? 0) + match[1].length;
    if (at > last) out.push(text.slice(last, at));
    out.push(<KeywordChip key={`${at}-${name}`} name={name} />);
    last = at + 1 + name.length;
  }
  if (last === 0) return text;
  if (last < text.length) out.push(text.slice(last));
  return out;
};

const UserMessage = ({m, onOpenCapture}: {m: ChatMessage; onOpenCapture: OpenCapture}) => {
  const text = m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
  const captures = m.captures ?? [];
  // Attached images are files of the project this chat belongs to.
  const projectId = useStudio((s) => chatProjectOf(s)?.project.id ?? null);
  const images = projectId ? (m.images ?? []).map((rel) => fileUrl(projectId, rel)) : [];
  return (
    <div className={cx('chat-row', 'chat-row-user', `is-${m.status}`)}>
      <div className="chat-user">
        {m.refs && m.refs.length > 0 && (
          <div className="chat-chips">
            {m.refs.map((r, i) => (
              <RefChip key={i} value={r} />
            ))}
          </div>
        )}
        {images.length > 0 && (
          <div className="chat-captures">
            {images.map((u, i) => (
              <Capture key={u} url={u} index={i} attached onOpen={(k) => onOpenCapture(images, k, 'Attached image')} />
            ))}
          </div>
        )}
        {text && <div className="chat-user-text">{withKeywordChips(text, m.meta?.keywords)}</div>}
        {captures.length > 0 && (
          <div className="chat-captures">
            {captures.map((u, i) => (
              <Capture key={u} url={u} index={i} onOpen={(k) => onOpenCapture(captures, k)} />
            ))}
          </div>
        )}
      </div>
      {m.status === 'queued' && (
        <div className="chat-user-status">
          <IconClock size={11} /> Queued · runs after the current turn
        </div>
      )}
      {m.status === 'sending' && (
        <div className="chat-user-status">
          <Spinner size={10} /> Sending…
        </div>
      )}
      {m.status === 'error' && (
        <div className="chat-user-status is-error en-error-mark">
          Not delivered{m.meta?.error ? `: ${m.meta.error}` : ''}
        </div>
      )}
      {m.status === 'stopped' && (
        <div className="chat-user-status">
          <IconStop size={10} /> Cancelled
        </div>
      )}
      <MetaTip m={m} />
    </div>
  );
};

const AssistantMessage = ({m}: {m: ChatMessage}) => {
  const live = m.status === 'streaming' || m.status === 'sending' || m.status === 'queued';
  const last = m.parts[m.parts.length - 1];
  // While live, the trailing part already shows activity (caret, thinking dots, tool spinner);
  // otherwise a standalone indicator shows the agent is still working.
  const needsIndicator = live && (!last || (last.type === 'tool' && last.status !== 'running') || (last.type === 'text' && !last.text));
  return (
    <div className={cx('chat-row', 'chat-row-assistant', `is-${m.status}`)}>
      {m.parts.map((p, i) => {
        const isLast = i === m.parts.length - 1;
        if (p.type === 'text') {
          if (!p.text) return null;
          return (
            <div key={i} className={cx('md', live && isLast && 'md-streaming')}>
              <Markdown text={p.text} />
            </div>
          );
        }
        if (p.type === 'thinking') return <Thinking key={i} text={p.text} active={live && isLast} />;
        return <ToolRow key={p.id || i} part={p} />;
      })}
      {needsIndicator && (
        <div className="chat-working en-agent">
          <span>Working</span> <Dots />
        </div>
      )}
      {m.status === 'done' && !m.parts.some((p) => p.type !== 'text' || p.text.trim()) && <div className="chat-note">No response</div>}
      {m.status === 'error' && (
        <div className="chat-note is-error en-error-mark">
          {m.meta?.error ? `Turn failed: ${m.meta.error}` : 'Turn failed'}
        </div>
      )}
      {m.status === 'stopped' && (
        <div className="chat-note">
          <IconStop size={10} /> Stopped
        </div>
      )}
      <MetaTip m={m} />
    </div>
  );
};

const SystemMessage = ({m}: {m: ChatMessage}) => {
  const text = m.parts.map((p) => (p.type === 'tool' ? p.summary : p.text)).join('\n');
  return (
    <div className={cx('chat-row', 'chat-row-system', m.status === 'error' && 'is-error')}>
      <div className="chat-system">{text || m.meta?.error || ''}</div>
      <MetaTip m={m} />
    </div>
  );
};

type RowProps = {message: ChatMessage; onOpenCapture: OpenCapture};

export const MessageRow = memo(
  function MessageRow({message, onOpenCapture}: RowProps) {
    if (message.role === 'user') return <UserMessage m={message} onOpenCapture={onOpenCapture} />;
    if (message.role === 'assistant') return <AssistantMessage m={message} />;
    return <SystemMessage m={message} />;
  },
  (a, b) => a.onOpenCapture === b.onOpenCapture && sameMessage(a.message, b.message),
);
