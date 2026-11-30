// Floating comment card for a reference (a scene, a point in the video, a drawn region). The text
// goes to the agent with the reference attached, or the reference is attached to the chat
// composer for a longer message. Images pasted into the card go with it either way. Opened by the sidebar, the scenes channel and the viewer through
// store.openComment; positioned next to its anchor and kept on screen.
import React, {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {refTag, type Hit, type Ref} from '../../shared/types';
import {chatOf, chatProjectOf, useStudio, type CommentDraft} from '../store';
import {admitImages, imagesOfPaste, releaseImages, type PendingImage} from '../chatImages';
import {refCanSendEmpty, refHits, refIcon, refKey, refLabel, refPlaceholder} from '../refs';
import {refKind} from '../refkinds/registry';
import {clog} from '../log';
import {designFile} from '../review';
import {IconPencil} from './Chat/icons';
import {ImageStrip} from './Chat/ImageStrip';
import {KeywordMenu, keywordMenuOpenFor} from './KeywordMenu';
import './CommentOverlay.css';

const GAP = 14;
const MARGIN = 8;

/** Unsent text per reference, so dismissing by accident and reopening the same target keeps it. */
const drafts = new Map<string, string>();
const keepDraft = (key: string, text: string) => {
  if (text.trim()) drafts.set(key, text);
  else drafts.delete(key);
  if (drafts.size > 30) drafts.delete(drafts.keys().next().value as string);
};

const hitLabel = (h: Hit) => {
  const name = h.components[0] ?? h.tag;
  return h.text ? `${name} “${h.text.length > 28 ? `${h.text.slice(0, 27)}…` : h.text}”` : name;
};

const useFullscreenElement = () => {
  const [el, setEl] = useState<Element | null>(() => document.fullscreenElement);
  useEffect(() => {
    const on = () => setEl(document.fullscreenElement);
    document.addEventListener('fullscreenchange', on);
    return () => document.removeEventListener('fullscreenchange', on);
  }, []);
  return el;
};

const CommentCard: React.FC<{draft: CommentDraft}> = ({draft}) => {
  const {ref, anchor, design} = draft;
  // Scene ids (s01…) repeat across projects, so drafts are per project. The comment goes to the
  // chat of the current tab, so that chat's project and agent state are the ones shown here.
  const key = `${chatProjectOf(useStudio.getState())?.project.id ?? ''}|${design ? 'design:' : ''}${refKey(ref)}`;
  // Some requests have a meaning of their own without text (a sound that fits the scene).
  const canSendEmpty = !design && refCanSendEmpty(ref);
  const view = useStudio((s) => s.view);
  const busy = useStudio((s) => chatOf(s).busy);
  const queue = useStudio((s) => chatOf(s).queue);
  const kwScope = useStudio((s) => (chatProjectOf(s)?.project.build.state === 'review' ? 'director' : 'comment'));
  const [text, setText] = useState(() => drafts.get(key) ?? '');
  const [pos, setPos] = useState<{left: number; top: number} | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const textRef = useRef(text);
  textRef.current = text;
  const sentRef = useRef(false);
  // Images pasted into the card. Unlike the text they are not kept when the card is dismissed.
  const [images, setImages] = useState<PendingImage[]>([]);
  const imagesRef = useRef(images);
  imagesRef.current = images;
  /** The images went out with the comment or into the composer: their previews are no longer the card's to give back. */
  const imagesHanded = useRef(false);
  useEffect(
    () => () => {
      if (!imagesHanded.current) releaseImages(imagesRef.current);
    },
    [],
  );

  // Place the card beside the anchor; flip to the other side when it would leave the viewport,
  // then clamp. Re-run when the card grows (textarea autosize) or the window resizes.
  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    const place = () => {
      const w = card.offsetWidth;
      const h = card.offsetHeight;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      let left = anchor.x + GAP;
      let top = anchor.y + GAP;
      if (left + w > vw - MARGIN) left = anchor.x - GAP - w;
      if (top + h > vh - MARGIN) top = anchor.y - GAP - h;
      left = Math.min(Math.max(MARGIN, left), Math.max(MARGIN, vw - w - MARGIN));
      top = Math.min(Math.max(MARGIN, top), Math.max(MARGIN, vh - h - MARGIN));
      setPos((p) => (p && p.left === left && p.top === top ? p : {left, top}));
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(card);
    window.addEventListener('resize', place);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [anchor.x, anchor.y]);

  // Autosize the textarea up to a limit.
  useLayoutEffect(() => {
    const ta = areaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 220)}px`;
  }, [text]);

  // Focus once the card has its final position (an unplaced card is transparent, and focusing it
  // earlier could scroll or be dropped).
  const placed = pos !== null;
  useEffect(() => {
    const ta = areaRef.current;
    if (!ta || !placed) return;
    ta.focus({preventScroll: true});
    ta.setSelectionRange(ta.value.length, ta.value.length);
    if (document.activeElement !== ta) clog('warn', 'comment', 'could not focus the comment textarea', {kind: ref.kind});
  }, [placed]); // eslint-disable-line react-hooks/exhaustive-deps

  // Written through on every change: a fullscreen toggle moves the card to another container and
  // remounts it without close(), and the new card renders before the old one unmounts.
  useEffect(() => {
    if (!sentRef.current) keepDraft(key, text);
  }, [key, text]);

  const close = (reason: string) => {
    if (!sentRef.current) keepDraft(key, textRef.current);
    clog('debug', 'comment', 'overlay closed', {reason, kind: ref.kind, target: refTag(ref), keptDraft: !sentRef.current && !!textRef.current.trim()});
    useStudio.getState().closeComment();
  };

  // Esc anywhere and clicks outside the card close it (the draft is kept for this target).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      // Esc in an open keyword list closes only the list (the list normally takes the key first).
      if (keywordMenuOpenFor(document.activeElement)) return;
      e.preventDefault();
      e.stopPropagation();
      close('escape');
    };
    const onDown = (e: PointerEvent) => {
      const card = cardRef.current;
      if (card && e.target instanceof Node && card.contains(e.target)) return;
      // The keyword list is portalled outside the card; picking from it is not a click outside.
      if (e.target instanceof Element && e.target.closest('.kw-menu')) return;
      close('click outside');
    };
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onDown, true);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const send = () => {
    const body = text.trim();
    if (!body && !images.length && !canSendEmpty) return;
    sentRef.current = true;
    imagesHanded.current = true;
    drafts.delete(key);
    const sent = images;
    const s = useStudio.getState();
    clog('info', 'comment', 'sending comment to agent', {kind: ref.kind, target: refTag(ref), chars: body.length, images: sent.length, hits: refHits(ref).length, agentBusy: chatOf(s).busy});
    s.closeComment();
    // During the review the server resolves a scene ref to the scene's design file for the director.
    const out = s.sendChat(body, [ref], {source: 'comment', images: sent});
    if (design) clog('info', 'comment', 'design comment sent to the director', {sceneId: design.sceneId, chars: body.length});
    out.then(
      () => releaseImages(sent),
      (err: unknown) => {
        // Keep the text so the user can retry from the same target; the images wait in the composer.
        keepDraft(key, body);
        if (sent.length) useStudio.getState().restoreImages(sent);
        clog('error', 'comment', 'sending comment failed; draft kept for retry', {kind: ref.kind, target: refTag(ref), imagesMovedToComposer: sent.length}, err);
      },
    );
  };

  const attach = () => {
    // The typed text travels with the reference into the composer, so it is no longer a draft here.
    sentRef.current = true;
    imagesHanded.current = true;
    drafts.delete(key);
    const s = useStudio.getState();
    s.attachRef(ref, text);
    if (images.length) s.restoreImages(images);
    clog('info', 'comment', 'reference attached to chat composer', {kind: ref.kind, target: refTag(ref), movedChars: text.trim().length, movedImages: images.length});
    close('attached');
  };

  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = imagesOfPaste(e.clipboardData);
    if (!files.length) return;
    // The picture is attached; the textarea has nothing of it to insert.
    e.preventDefault();
    const {images: added, refused} = admitImages(files, images.length);
    if (added.length) setImages((cur) => [...cur, ...added]);
    if (refused.length) useStudio.getState().pushToast('warn', refused.join(' '));
  };

  const removeImage = (id: string) => {
    releaseImages(images.filter((i) => i.id === id));
    setImages((cur) => cur.filter((i) => i.id !== id));
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close('escape');
    }
  };

  const hits = refHits(ref);
  const promo = useStudio((st) => st.promo);
  const empty = !text.trim() && !images.length;
  const placeholder = design ? "What should change in this scene's design?" : refPlaceholder(ref);

  return (
    <div
      ref={cardRef}
      className="comment-overlay"
      role="dialog"
      aria-label={design ? 'Comment for the director' : 'Comment for the agent'}
      style={pos ? {left: pos.left, top: pos.top} : {left: anchor.x, top: anchor.y, opacity: 0, pointerEvents: 'none'}}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="co-head">
        {design ? (
          <span className="co-chip co-scene" title={designFile(design.sceneId)}>
            <span className="co-icon">
              <IconPencil size={12} />
            </span>
            <span className="co-label">
              Design · {design.sceneId} · {design.title}
            </span>
          </span>
        ) : (
          <span className={`co-chip co-${refKind(ref.kind).chipClass}`} title={refLabel(ref, view, promo)}>
            <span className={`co-icon ref-ic ref-ic-${refIcon(ref)}`} />
            <span className="co-label">{refLabel(ref, view, promo)}</span>
          </span>
        )}
        <button type="button" className="co-close" aria-label="Close" title="Close (Esc)" onClick={() => close('close button')}>
          ×
        </button>
      </div>
      {hits.length ? (
        <div className="co-hits" title={hits.map((h) => h.components.join(' ‹ ')).join('\n')}>
          <span className="co-hits-label">Targets</span>
          {hits.slice(0, 3).map((h, i) => (
            <span key={i} className="co-hit">
              {hitLabel(h)}
            </span>
          ))}
          {hits.length > 3 ? <span className="co-hit co-more">+{hits.length - 3}</span> : null}
        </div>
      ) : null}
      <textarea
        ref={areaRef}
        className="co-text"
        rows={2}
        value={text}
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        aria-label="Comment"
      />
      <ImageStrip images={images} onRemove={removeImage} />
      <KeywordMenu textareaRef={areaRef} value={text} onChange={setText} scope={kwScope} placement="below" context="comment" />
      <div className="co-foot">
        <span className="co-hint">{busy ? <span className="co-busy en-agent">{design ? 'Director' : 'Agent'} busy — will queue{queue > 0 ? ` (${queue} waiting)` : ''}</span> : 'Enter to send · Shift+Enter for a new line'}</span>
        <button type="button" className="en-btn co-btn" onClick={attach} title="Add this reference to the chat composer">
          Attach to chat
        </button>
        <button type="button" className="en-btn en-btn-primary co-btn" onClick={send} disabled={empty && !canSendEmpty} title={design ? 'Send to the director (Enter)' : 'Send to the agent (Enter)'}>
          Send
        </button>
      </div>
    </div>
  );
};

/** Renders the open comment (store.comment), or nothing. Portals into the fullscreen element
 * when one is active so a comment opened from a fullscreen viewer stays visible. */
export const CommentOverlay = () => {
  const comment = useStudio((s) => s.comment);
  const fsEl = useFullscreenElement();
  if (!comment) return null;
  const card = <CommentCard key={`${refKey(comment.ref)}@${comment.anchor.x},${comment.anchor.y}`} draft={comment} />;
  return fsEl ? createPortal(card, fsEl) : card;
};
