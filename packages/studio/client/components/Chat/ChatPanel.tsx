// Embedded agent chat: a Claude-Code-like transcript of the project's persistent Claude session
// (text, thinking, tool calls, streaming), comment references that jump the player, frame captures,
// and a composer that queues messages while the agent works.
import {useCallback, useRef, useState} from 'react';
import {clog} from '../../log';
import {isReviewing} from '../../review';
import {chatProjectOf, useStudio} from '../../store';
import './Chat.css';
import {ChatHeader} from './ChatHeader';
import {Composer, type ComposerApi} from './Composer';
import {Lightbox, type LightboxState} from './Lightbox';
import {MessageList} from './MessageList';

/** During the treatment review the agent is the director: it edits the plan, never scene code. */
const ReviewBanner = () => {
  const reviewing = useStudio((s) => isReviewing(chatProjectOf(s)?.project));
  if (!reviewing) return null;
  return (
    <div className="chat-review-banner" role="note">
      <span className="en-mark" aria-hidden>
        i
      </span>
      <span>
        <strong>Reviewing the treatment:</strong> the agent edits the plan, not scenes.
      </span>
    </div>
  );
};

export const ChatPanel = () => {
  const composer = useRef<ComposerApi | null>(null);
  const [lightbox, setLightbox] = useState<LightboxState>(null);

  const onSuggestion = useCallback((text: string) => {
    clog('debug', 'chat.panel', 'suggestion picked', {text});
    composer.current?.fill(text);
  }, []);

  const onOpenCapture = useCallback((urls: string[], index: number, what?: string) => {
    if (!urls.length) return;
    setLightbox({urls, index: Math.max(0, Math.min(index, urls.length - 1)), what});
  }, []);

  const closeLightbox = useCallback(() => setLightbox(null), []);

  return (
    <section className="panel area-chat chat" aria-label="Agent chat">
      <ChatHeader />
      <ReviewBanner />
      <MessageList onSuggestion={onSuggestion} onOpenCapture={onOpenCapture} />
      <Composer apiRef={composer} />
      {lightbox && <Lightbox state={lightbox} onClose={closeLightbox} />}
    </section>
  );
};
