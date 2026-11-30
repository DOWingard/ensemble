// Scrollable transcript. Sticks to the bottom while new content streams in as long as the user is
// at the bottom; once they scroll up it stays put and offers "Jump to latest". Very long
// transcripts mount the most recent messages first and reveal older ones on demand.
import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {useShallow} from 'zustand/react/shallow';
import {isReviewing} from '../../review';
import {chatOf, chatProjectOf, chatTarget, useStudio} from '../../store';
import {cx} from './chatUtils';
import {IconArrowDown, IconSpark, Spinner} from './icons';
import {MessageRow, type OpenCapture} from './Message';

const PAGE = 120;
const BOTTOM_SLACK_PX = 48;

const REVIEW_SUGGESTIONS = [
  'Run the design check and fix what it finds',
  'Make the set pieces bolder',
  'Tighten the handovers between scenes in each act',
];

const EmptyState = ({onSuggestion}: {onSuggestion: (text: string) => void}) => {
  const reviewing = useStudio((s) => isReviewing(chatProjectOf(s)?.project));
  if (reviewing)
    return (
      <div className="chat-empty">
        <div className="chat-empty-mark" aria-hidden="true">
          <IconSpark size={18} />
        </div>
        <p className="chat-empty-title">Direct the treatment</p>
        <p className="chat-empty-text">
          Ask for changes to the treatment or any scene's design; the director edits treatment.json and design/ and the cards update live. Right-click a scene to
          comment on its design.
        </p>
        <div className="chat-suggestions">
          {REVIEW_SUGGESTIONS.map((s) => (
            <button key={s} type="button" className="chat-suggestion" onClick={() => onSuggestion(s)}>
              {s}
            </button>
          ))}
        </div>
      </div>
    );
  return <EditEmptyState onSuggestion={onSuggestion} />;
};

/** The empty conversation of the current tab's chat, in that chat's own words. */
const EditEmptyState = ({onSuggestion}: {onSuggestion: (text: string) => void}) => {
  const labels = useStudio((s) => chatTarget(s).labels);
  return (
    <div className="chat-empty">
      <div className="chat-empty-mark" aria-hidden="true">
        <IconSpark size={18} />
      </div>
      <p className="chat-empty-title">{labels.emptyTitle}</p>
      <p className="chat-empty-text">{labels.emptyText}</p>
      <div className="chat-suggestions">
        {labels.suggestions.map((s) => (
          <button key={s} type="button" className="chat-suggestion" onClick={() => onSuggestion(s)}>
            {s}
          </button>
        ))}
      </div>
    </div>
  );
};

export const MessageList = ({onSuggestion, onOpenCapture}: {onSuggestion: (text: string) => void; onOpenCapture: OpenCapture}) => {
  const {messages, loaded, hasProject, notLoaded, sessionId} = useStudio(
    useShallow((s) => ({
      messages: chatOf(s).messages,
      loaded: chatOf(s).loaded,
      hasProject: chatProjectOf(s) !== null,
      notLoaded: chatTarget(s).labels.notLoaded,
      sessionId: chatOf(s).sessionId,
    })),
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [limit, setLimit] = useState(PAGE);
  const prependFrom = useRef<number | null>(null);
  // True while a smooth "jump to latest" animates; its intermediate scroll events must not count as
  // the user scrolling away from the bottom.
  const jumping = useRef(false);

  const scrollToBottom = (smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    stick.current = true;
    jumping.current = smooth;
    setAtBottom(true);
    el.scrollTo({top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto'});
  };

  // Content growth (streaming deltas, expanded rows, images loading) and panel resizes keep the
  // view pinned to the bottom only while the user is there.
  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(content);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // The user's own new message always brings the transcript to the bottom.
  let lastUserId: string | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      lastUserId = messages[i].id;
      break;
    }
  }
  const seenUserId = useRef(lastUserId);
  useEffect(() => {
    if (lastUserId && lastUserId !== seenUserId.current) scrollToBottom();
    seenUserId.current = lastUserId;
  }, [lastUserId]);

  // A cleared session starts a fresh, short transcript.
  useEffect(() => {
    setLimit(PAGE);
    stick.current = true;
    setAtBottom(true);
  }, [sessionId]);

  // Keep the visible content in place when older messages are revealed above it.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || prependFrom.current === null) return;
    el.scrollTop += el.scrollHeight - prependFrom.current;
    prependFrom.current = null;
  }, [limit]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_SLACK_PX;
    if (jumping.current) {
      if (!bottom) return;
      jumping.current = false;
    }
    stick.current = bottom;
    if (bottom !== atBottom) setAtBottom(bottom);
  };

  const hidden = Math.max(0, messages.length - limit);
  const visible = hidden ? messages.slice(hidden) : messages;
  const last = messages[messages.length - 1];
  const streaming = last?.role === 'assistant' && last.status === 'streaming';

  return (
    <div className="chat-list-wrap">
      <div
        ref={scrollRef}
        className="chat-list"
        onScroll={onScroll}
        // Any direct user scroll gesture cancels an in-flight smooth jump.
        onWheel={() => (jumping.current = false)}
        onTouchStart={() => (jumping.current = false)}
        aria-live="off"
      >
        <div ref={contentRef} className="chat-list-content">
          {!hasProject ? (
            <div className="chat-loading">{notLoaded}</div>
          ) : !loaded ? (
            <div className="chat-loading">
              <Spinner size={12} /> Loading conversation…
            </div>
          ) : messages.length === 0 ? (
            <EmptyState onSuggestion={onSuggestion} />
          ) : (
            <>
              {hidden > 0 && (
                <button
                  type="button"
                  className="chat-earlier"
                  onClick={() => {
                    prependFrom.current = scrollRef.current?.scrollHeight ?? null;
                    setLimit((l) => l + PAGE);
                  }}
                >
                  Show {Math.min(hidden, PAGE)} earlier message{Math.min(hidden, PAGE) === 1 ? '' : 's'}
                </button>
              )}
              {visible.map((m) => (
                <MessageRow key={m.id} message={m} onOpenCapture={onOpenCapture} />
              ))}
            </>
          )}
        </div>
      </div>
      {!atBottom && messages.length > 0 && (
        <button type="button" className={cx('chat-jump', streaming && 'is-live')} onClick={() => scrollToBottom(true)}>
          <IconArrowDown size={12} />
          Jump to latest
        </button>
      )}
    </div>
  );
};
