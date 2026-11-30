// Chat header: session age, agent state (idle / working / queued), Stop while a turn runs, and
// "New session" behind an inline confirmation (never a browser dialog).
import {useEffect, useRef, useState, type RefObject} from 'react';
import {useShallow} from 'zustand/react/shallow';
import {clog} from '../../log';
import {chatOf, chatProjectOf, chatTarget, useStudio} from '../../store';
import {cx, fmtAge} from './chatUtils';
import {IconPlus, IconStop, Spinner} from './icons';

const useNow = (intervalMs: number) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(t);
  }, [intervalMs]);
  return now;
};

const ConfirmNewSession = ({anchor, onConfirm, onCancel}: {anchor: RefObject<HTMLDivElement | null>; onConfirm: () => void; onCancel: () => void}) => {
  const confirmRef = useRef<HTMLButtonElement>(null);
  // Latest callback in a ref so re-renders of the header (agent state changes) neither re-bind the
  // listener nor steal focus back to the Confirm button.
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  useEffect(() => {
    confirmRef.current?.focus();
    // Clicks on the toggle button are inside the anchor, so the toggle itself closes the popover.
    const onDown = (e: PointerEvent) => {
      if (anchor.current && !anchor.current.contains(e.target as Node)) cancelRef.current();
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [anchor]);
  return (
    <div
      className="chat-pop"
      role="alertdialog"
      aria-label="Start a fresh session"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <p>Start a fresh session? The agent forgets this conversation.</p>
      <div className="chat-pop-actions">
        <button type="button" className="en-btn en-btn-sm" onClick={onCancel}>
          Cancel
        </button>
        <button ref={confirmRef} type="button" className="en-btn en-btn-sm en-btn-primary" onClick={onConfirm}>
          Confirm
        </button>
      </div>
    </div>
  );
};

export const ChatHeader = () => {
  // The chat of the current tab: the open project's, or the one a tab brings with it.
  const {busy, queue, sessionId, hasMessages, startedAt, hasProject, labels, stopAgent, clearSession} = useStudio(
    useShallow((s) => ({
      busy: chatOf(s).busy,
      queue: chatOf(s).queue,
      sessionId: chatOf(s).sessionId ?? chatProjectOf(s)?.project.agent.sessionId ?? null,
      hasMessages: chatOf(s).messages.length > 0,
      startedAt: chatProjectOf(s)?.project.agent.sessionStartedAt ?? null,
      hasProject: chatProjectOf(s) !== null,
      labels: chatTarget(s).labels,
      stopAgent: s.stopAgent,
      clearSession: s.clearSession,
    })),
  );
  const now = useNow(30_000);
  const [confirming, setConfirming] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [clearing, setClearing] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!busy) setStopping(false);
  }, [busy]);

  const age = sessionId ? fmtAge(startedAt, now) : null;
  const sessionLabel = !sessionId ? 'new session' : age ? (age === 'just now' ? 'session just started' : `session ${age}`) : 'session';

  // The server interrupts with SIGINT and escalates to SIGKILL after 5 s; if the agent still
  // reports busy after that, re-enable Stop so the user can try again.
  const stopTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(stopTimer.current), []);
  const onStop = async () => {
    setStopping(true);
    clog('info', 'chat.header', 'stop requested', {queue});
    try {
      await stopAgent();
    } catch (err) {
      clog('error', 'chat.header', 'stop failed', {}, err);
      setStopping(false);
      return;
    }
    window.clearTimeout(stopTimer.current);
    stopTimer.current = window.setTimeout(() => {
      if (chatOf(useStudio.getState()).busy) clog('warn', 'chat.header', 'agent still busy 8 s after stop; re-enabling Stop', {});
      setStopping(false);
    }, 8000);
  };

  const onConfirmClear = async () => {
    setConfirming(false);
    setClearing(true);
    clog('info', 'chat.header', 'new session requested', {sessionId, busy, queue});
    try {
      await clearSession();
    } catch (err) {
      clog('error', 'chat.header', 'clear session failed', {sessionId}, err);
    } finally {
      setClearing(false);
    }
  };

  const pill = busy ? (queue > 0 ? `working… · ${queue} queued` : 'working…') : queue > 0 ? `${queue} queued` : 'idle';

  return (
    <header className={cx('chat-head', busy && 'is-busy')}>
      <div className="chat-head-title">
        <span className="chat-head-name">{labels.agentName}</span>
        <span className="chat-head-session" title={startedAt && sessionId ? `Started ${new Date(startedAt).toLocaleString()}` : 'The next message starts a new Claude session'}>
          {sessionLabel}
        </span>
      </div>
      <span className={cx('chat-pill', 'en-tag', 'en-num', busy && 'is-busy en-tag-accent en-agent', !busy && queue > 0 && 'is-queued')} role="status" aria-live="polite">
        <span className="chat-pill-text">{pill}</span>
      </span>
      <span className="chat-grow" />
      {busy && (
        <button type="button" className="en-btn en-btn-sm en-btn-danger chat-btn is-stop" aria-label="Stop the agent" onClick={onStop} disabled={stopping} title="Interrupt the agent (queued messages are dropped)">
          {stopping ? <Spinner size={10} /> : <IconStop size={11} />}
          <span className="chat-btn-label">{stopping ? 'Stopping' : 'Stop'}</span>
        </button>
      )}
      <div className="chat-pop-anchor" ref={anchorRef}>
        <button
          type="button"
          className={cx('en-btn', 'en-btn-sm', 'chat-btn', 'chat-btn-new', confirming && 'is-active')}
          aria-label="New session"
          onClick={() => setConfirming((c) => !c)}
          disabled={!hasProject || clearing || (!sessionId && !hasMessages)}
          aria-haspopup="dialog"
          aria-expanded={confirming}
          title={labels.clearTitle}
        >
          {clearing ? <Spinner size={10} /> : <IconPlus size={11} />}
          <span className="chat-btn-label">New session</span>
        </button>
        {confirming && <ConfirmNewSession anchor={anchorRef} onConfirm={onConfirmClear} onCancel={() => setConfirming(false)} />}
      </div>
    </header>
  );
};
