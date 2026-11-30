// Message composer: autosizing textarea, attached ref chips, images pasted or dropped in, `/`
// keyword autocomplete, Enter to send (IME-safe), Shift+Enter for a newline. Sending while the
// agent is busy is allowed — the server queues the message.
// The unsent draft is kept per project in localStorage as a convenience; attached images are not.
import {useCallback, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type RefObject} from 'react';
import {useShallow} from 'zustand/react/shallow';
import type {Ref} from '../../../shared/types';
import {dragHasFiles, imagesOfDrop, imagesOfPaste, releaseImages} from '../../chatImages';
import {clog} from '../../log';
import {chatOf, chatProjectOf, chatTarget, useStudio} from '../../store';
import {KeywordMenu} from '../KeywordMenu';
import {cx} from './chatUtils';
import {IconArrowUp} from './icons';
import {ImageStrip} from './ImageStrip';
import {RefChip} from './RefChip';

export type ComposerApi = {fill(text: string): void; focus(): void};

const MAX_LINES = 8;
const draftKey = (projectId: string) => `studio.chat.draft.${projectId}`;

const loadDraft = (projectId: string | null): string => {
  if (!projectId) return '';
  try {
    return window.localStorage.getItem(draftKey(projectId)) ?? '';
  } catch (err) {
    clog('debug', 'chat.composer', 'draft storage unavailable', {projectId, error: String(err)});
    return '';
  }
};

const saveDraft = (projectId: string | null, text: string) => {
  if (!projectId) return;
  try {
    if (text) window.localStorage.setItem(draftKey(projectId), text);
    else window.localStorage.removeItem(draftKey(projectId));
  } catch (err) {
    clog('debug', 'chat.composer', 'draft not saved (storage unavailable)', {projectId, error: String(err)});
  }
};

const isEditable = (el: EventTarget | null) => {
  if (!(el instanceof HTMLElement)) return false;
  return el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT';
};

export const Composer = ({apiRef}: {apiRef: RefObject<ComposerApi | null>}) => {
  // The chat of the current tab; without a project to talk to the composer is disabled.
  const {projectId, refs, images, busy, labels, sendChat, detachRef, attachImages, detachImage} = useStudio(
    useShallow((s) => ({
      projectId: chatProjectOf(s)?.project.id ?? null,
      refs: s.composerRefs,
      images: s.composerImages,
      busy: chatOf(s).busy,
      labels: chatTarget(s).labels,
      sendChat: s.sendChat,
      detachRef: s.detachRef,
      attachImages: s.attachImages,
      detachImage: s.detachImage,
    })),
  );
  // While the build waits for the treatment review, messages go to the director.
  const kwScope = useStudio((s) => (chatProjectOf(s)?.project.build.state === 'review' ? 'director' : 'chat'));
  const [text, setText] = useState(() => loadDraft(projectId));
  const [focused, setFocused] = useState(false);
  const [dropping, setDropping] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const composing = useRef(false);

  // Swap drafts when another project opens.
  const loadedFor = useRef(projectId);
  useEffect(() => {
    if (loadedFor.current === projectId) return;
    loadedFor.current = projectId;
    setText(loadDraft(projectId));
  }, [projectId]);

  useEffect(() => {
    const t = window.setTimeout(() => saveDraft(projectId, text), 300);
    return () => window.clearTimeout(t);
  }, [projectId, text]);

  // Grow with the content up to MAX_LINES, then scroll inside the textarea.
  useLayoutEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    const cs = window.getComputedStyle(ta);
    const line = parseFloat(cs.lineHeight) || 19;
    const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
    const max = line * MAX_LINES + pad;
    ta.style.height = 'auto';
    const h = Math.min(ta.scrollHeight, max);
    ta.style.height = `${h}px`;
    ta.style.overflowY = ta.scrollHeight > max ? 'auto' : 'hidden';
  }, [text]);

  const focus = useCallback(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.focus();
    const end = ta.value.length;
    ta.setSelectionRange(end, end);
  }, []);

  useEffect(() => {
    apiRef.current = {
      fill: (t: string) => {
        setText(t);
        requestAnimationFrame(focus);
      },
      focus,
    };
    return () => {
      apiRef.current = null;
    };
  }, [apiRef, focus]);

  // Text typed in a comment card before "Attach to chat" continues here.
  const insert = useStudio((s) => s.composerInsert);
  useEffect(() => {
    if (!insert) return;
    setText((t) => (t.trim() ? `${t.replace(/\s+$/, '')}\n${insert.text}` : insert.text));
    useStudio.setState({composerInsert: null});
    clog('debug', 'chat.composer', 'comment text moved into the composer', {chars: insert.text.length});
  }, [insert]);

  // A ref attached from a comment overlay ("Attach to chat") means the user is about to type.
  const prevRefCount = useRef(refs.length);
  useEffect(() => {
    if (refs.length > prevRefCount.current) focus();
    prevRefCount.current = refs.length;
  }, [refs.length, focus]);

  // "/" focuses the composer when the user is not typing somewhere else.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
      if (isEditable(e.target) || document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [focus]);

  // An image is a message on its own; references alone are sent from their comment card.
  const canSend = !!projectId && (text.trim().length > 0 || images.length > 0);

  const send = async () => {
    const body = text.trim();
    if ((!body && !images.length) || !projectId) return;
    const sentRefs: Ref[] = refs;
    const sentImages = images;
    setText('');
    saveDraft(projectId, '');
    // The images leave the composer with the text, so a second Enter cannot send them twice.
    useStudio.setState((s) => ({composerImages: s.composerImages.filter((i) => !sentImages.includes(i))}));
    clog('info', 'chat.composer', 'sending message', {projectId, chars: body.length, refs: sentRefs.length, images: sentImages.length, queued: busy});
    try {
      await sendChat(body, sentRefs, {source: 'chat', images: sentImages});
      // Drop exactly the refs that went out; refs attached while the request was in flight stay.
      useStudio.setState((s) => ({composerRefs: s.composerRefs.filter((r) => !sentRefs.includes(r))}));
      releaseImages(sentImages);
    } catch (err) {
      clog('error', 'chat.composer', 'send failed; restoring draft', {projectId, chars: body.length, refs: sentRefs.length, images: sentImages.length}, err);
      setText((cur) => (cur.trim() ? cur : body));
      useStudio.getState().restoreImages(sentImages);
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = imagesOfPaste(e.clipboardData);
    if (!files.length) return;
    // The picture is attached; the textarea has nothing of it to insert.
    e.preventDefault();
    attachImages(files);
  };

  // Files can be dropped anywhere on the composer. Claiming the drag here also keeps the
  // application from treating it as a file dropped outside a drop zone.
  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!projectId || !dragHasFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setDropping(true);
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!projectId || !dragHasFiles(e.dataTransfer)) return;
    e.preventDefault();
    setDropping(false);
    const {files, others} = imagesOfDrop(e.dataTransfer);
    if (files.length) attachImages(files);
    if (others) {
      clog('warn', 'chat.composer', 'dropped files that are not images were left out', {images: files.length, others});
      useStudio.getState().pushToast('warn', others === 1 ? 'Only images can be attached to a message; one file was left out.' : `Only images can be attached to a message; ${others} files were left out.`);
    }
    focus();
  };

  const hint = !projectId ? (labels.disabledHint ?? labels.notLoaded) : dropping ? 'Drop the image to attach it' : busy ? 'Will run after the current turn' : 'Enter to send · Shift+Enter for a new line';

  return (
    <div
      className={cx('chat-composer', focused && 'is-focused', !projectId && 'is-disabled', dropping && 'is-dropping')}
      onDragOver={onDragOver}
      onDragLeave={(e) => {
        if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setDropping(false);
      }}
      onDrop={onDrop}
    >
      <ImageStrip images={images} onRemove={detachImage} />
      {refs.length > 0 && (
        <div className="chat-chips chat-composer-chips">
          {refs.map((r, i) => (
            <RefChip key={i} value={r} onRemove={() => detachRef(i)} />
          ))}
        </div>
      )}
      <div className="chat-composer-box" ref={boxRef}>
        <textarea
          ref={taRef}
          className="chat-input"
          rows={1}
          value={text}
          disabled={!projectId}
          placeholder={refs.length ? 'What should change here?' : labels.placeholder}
          aria-label="Message the agent"
          onChange={(e) => setText(e.target.value)}
          onPaste={onPaste}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onCompositionStart={() => (composing.current = true)}
          onCompositionEnd={() => (composing.current = false)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              // keyCode 229 / isComposing: Enter that confirms an IME candidate must not send.
              if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              void send();
            } else if (e.key === 'Escape') {
              e.currentTarget.blur();
            }
          }}
        />
        <KeywordMenu textareaRef={taRef} anchorRef={boxRef} value={text} onChange={setText} scope={kwScope} placement="above" context="chat.composer" />
        <button type="button" className={cx('chat-send', canSend && 'is-ready', busy && 'is-queue')} disabled={!canSend} onClick={() => void send()} title={busy ? 'Send (queued after the current turn)' : 'Send (Enter)'} aria-label="Send">
          <IconArrowUp size={14} />
        </button>
      </div>
      <div className={cx('chat-hint', busy && 'is-busy')}>
        <span>{hint}</span>
        {projectId && (
          <span className="chat-hint-key">
            <kbd>/</kbd> {focused ? 'for keywords' : 'to focus'}
          </span>
        )}
      </div>
    </div>
  );
};
