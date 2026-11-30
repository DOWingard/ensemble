// Full-window viewer for the pictures of a message: the frame captures made for a comment, or the
// images the user attached. Esc / backdrop click closes; ←/→ step through the pictures of the
// same kind in the same message. Keys are captured so the editor's global
// shortcuts (space, arrows) do not act on the player behind it.
import {useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {clog} from '../../log';
import {IconChevron, IconCross, IconExternal} from './icons';

/** `what`: what the pictures are called in the viewer ('Frame capture' when left out). */
export type LightboxState = {urls: string[]; index: number; what?: string} | null;

export const Lightbox = ({state, onClose}: {state: NonNullable<LightboxState>; onClose: () => void}) => {
  const [index, setIndex] = useState(state.index);
  const [failed, setFailed] = useState<Record<string, boolean>>({});
  const closeRef = useRef<HTMLButtonElement>(null);
  const count = state.urls.length;
  const url = state.urls[Math.min(index, count - 1)];
  const what = state.what ?? 'Frame capture';

  useEffect(() => {
    setIndex(state.index);
  }, [state]);

  useEffect(() => {
    const prevFocus = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight' && count > 1) setIndex((i) => (i + 1) % count);
      else if (e.key === 'ArrowLeft' && count > 1) setIndex((i) => (i - 1 + count) % count);
      if (e.key === ' ' && !(e.target instanceof HTMLButtonElement)) e.preventDefault();
      // Only JS listeners are suppressed; browser defaults (Tab focus, Enter on buttons) still apply.
      e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      prevFocus?.focus?.();
    };
  }, [count, onClose]);

  return createPortal(
    <div className="chat-lightbox" role="dialog" aria-modal="true" aria-label={what} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="chat-lightbox-frame">
        {failed[url] ? (
          <div className="chat-lightbox-missing">This picture could not be loaded.</div>
        ) : (
          <img
            src={url}
            alt={`${what} ${index + 1} of ${count}`}
            onError={() => {
              clog('warn', 'chat.lightbox', 'picture failed to load', {url, what});
              setFailed((f) => ({...f, [url]: true}));
            }}
          />
        )}
        <div className="chat-lightbox-bar">
          {count > 1 && (
            <button type="button" className="en-btn en-btn-ghost en-btn-icon" aria-label="Previous picture" onClick={() => setIndex((i) => (i - 1 + count) % count)}>
              <IconChevron size={14} style={{transform: 'rotate(180deg)'}} />
            </button>
          )}
          <span className="chat-lightbox-count">{count > 1 ? `${index + 1} / ${count}` : what}</span>
          {count > 1 && (
            <button type="button" className="en-btn en-btn-ghost en-btn-icon" aria-label="Next picture" onClick={() => setIndex((i) => (i + 1) % count)}>
              <IconChevron size={14} />
            </button>
          )}
          <span className="chat-grow" />
          <a className="en-btn en-btn-ghost en-btn-icon" href={url} target="_blank" rel="noopener noreferrer" title="Open in a new tab" aria-label="Open in a new tab">
            <IconExternal size={13} />
          </a>
          <button ref={closeRef} type="button" className="en-btn en-btn-ghost en-btn-icon" aria-label="Close" title="Close (Esc)" onClick={onClose}>
            <IconCross size={13} />
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
};
