// Autocomplete for `/name` keywords in a textarea whose text goes to an agent. Typing `/` at the
// start of a word lists the keywords available for the input's scope, filtered by what follows the
// slash. The list is portalled (to the fullscreen element when there is one) with fixed
// positioning, so overflow-clipping ancestors and transformed cards cannot cut it off.
//
// Keyboard precedence: while the list is open and its textarea has focus, ↑/↓/Enter/Tab/Esc belong
// to the list. They are taken in a window capture-phase listener, which runs before React's
// handlers on the host (Enter to send, Esc to blur) and, because this component's effect runs before
// its parent's, before window capture listeners the parent registers (the comment card's Esc).
import {useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject} from 'react';
import {createPortal} from 'react-dom';
import type {Keyword, KeywordScope} from '../../shared/types';
import {clog} from '../log';
import {useStudio} from '../store';
import './KeywordMenu.css';

/** The `/token` around the caret: `start` is the slash, `end` the end of the name characters. */
export type KeywordToken = {start: number; end: number; prefix: string};

const NAME_CHAR = /[A-Za-z0-9-]/;
// A keyword starts the text or follows whitespace or an opening bracket (same rule as the server).
const BEFORE_SLASH = /[\s([{]/;
const MAX_NAME = 32;
const GAP = 6;
const MARGIN = 8;
const MIN_WIDTH = 260;
const MAX_WIDTH = 440;
/** About eight rows; the list scrolls beyond that. */
const MAX_HEIGHT = 8 * 30 + 8;

export const findKeywordToken = (text: string, caret: number): KeywordToken | null => {
  let i = caret;
  while (i > 0 && NAME_CHAR.test(text[i - 1])) i--;
  if (i === 0 || text[i - 1] !== '/') return null;
  const slash = i - 1;
  if (slash > 0 && !BEFORE_SLASH.test(text[slash - 1])) return null;
  const prefix = text.slice(i, caret);
  if (prefix.length > MAX_NAME || (prefix && !/^[A-Za-z0-9]/.test(prefix))) return null;
  let end = caret;
  while (end < text.length && NAME_CHAR.test(text[end])) end++;
  return {start: slash, end, prefix: prefix.toLowerCase()};
};

const sameToken = (a: KeywordToken | null, b: KeywordToken | null) => a === b || (!!a && !!b && a.start === b.start && a.end === b.end && a.prefix === b.prefix);

// Textareas whose keyword list is open, so other window-level key handlers can defer to it.
const openFor = new Set<Element>();
/** True when `el` is a textarea with an open keyword list (its keys belong to the list). */
export const keywordMenuOpenFor = (el: Element | null): boolean => !!el && openFor.has(el);

const useFullscreenElement = () => {
  const [el, setEl] = useState<Element | null>(() => document.fullscreenElement);
  useEffect(() => {
    const on = () => setEl(document.fullscreenElement);
    document.addEventListener('fullscreenchange', on);
    return () => document.removeEventListener('fullscreenchange', on);
  }, []);
  return el;
};

type Pos = {left: number; width: number; top?: number; bottom?: number; maxHeight: number};

type Props = {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** The textarea's controlled value (the menu re-reads the caret when it changes). */
  value: string;
  /** Used only when the browser cannot insert through the editing pipeline (keeps undo otherwise). */
  onChange(next: string): void;
  scope: KeywordScope;
  /** Preferred side; flips when there is no room. */
  placement?: 'above' | 'below';
  /** Element to align the list with (defaults to the textarea), e.g. a box drawn around it. */
  anchorRef?: RefObject<HTMLElement | null>;
  /** Log context naming the host input. */
  context: string;
};

export function KeywordMenu({textareaRef, value, onChange, scope, placement = 'below', anchorRef, context}: Props) {
  const keywords = useStudio((s) => s.keywords);
  const [token, setToken] = useState<KeywordToken | null>(null);
  const [focused, setFocused] = useState(false);
  // Slash position the user dismissed with Esc; the list stays closed for it until they type.
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<Pos | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pendingCaret = useRef<number | null>(null);
  const fsEl = useFullscreenElement();
  const listId = useId();
  const optionId = (i: number) => `${listId}-opt-${i}`;

  const matches = useMemo<Keyword[]>(() => {
    if (!token || !keywords) return [];
    return keywords.filter((k) => k.scope.includes(scope) && k.name.toLowerCase().startsWith(token.prefix));
  }, [keywords, scope, token]);

  const wanted = focused && token !== null && token.start !== dismissed;
  const open = wanted && matches.length > 0;
  const idx = Math.min(active, Math.max(0, matches.length - 1));

  /** Re-reads the token at the caret from the DOM. */
  const sync = () => {
    const ta = textareaRef.current;
    let next: KeywordToken | null = null;
    if (ta && document.activeElement === ta && ta.selectionStart === ta.selectionEnd) next = findKeywordToken(ta.value, ta.selectionStart);
    setToken((cur) => (sameToken(cur, next) ? cur : next));
  };
  const syncRef = useRef(sync);
  syncRef.current = sync;

  const insert = (k: Keyword) => {
    const ta = textareaRef.current;
    if (!ta) return;
    const t = ta.selectionStart === ta.selectionEnd ? findKeywordToken(ta.value, ta.selectionStart) : null;
    if (!t) {
      clog('warn', 'keywords', 'insert skipped: the caret is no longer in a keyword', {context, keyword: k.name});
      sync();
      return;
    }
    const after = ta.value.slice(t.end);
    // The keyword's own spelling (/audioFX); the server reads any letter case.
    const text = `/${k.label ?? k.name}${after.startsWith(' ') ? '' : ' '}`;
    const caret = t.start + text.length + (after.startsWith(' ') ? 1 : 0);
    let viaEditing = false;
    try {
      // Inserting through the editing pipeline keeps native undo and fires the host's onChange.
      ta.setSelectionRange(t.start, t.end);
      viaEditing = document.execCommand('insertText', false, text);
    } catch (e) {
      clog('debug', 'keywords', 'insertText unavailable; setting the value directly', {context}, e);
    }
    if (viaEditing && ta.value.slice(t.start, t.start + text.length) === text) {
      ta.setSelectionRange(caret, caret);
    } else {
      if (viaEditing) clog('warn', 'keywords', 'insertText produced unexpected text; setting the value directly', {context, keyword: k.name});
      pendingCaret.current = caret;
      onChange(ta.value.slice(0, t.start) + text + after);
    }
    clog('debug', 'keywords', 'keyword inserted', {context, scope, keyword: k.name, typed: t.prefix, viaEditing});
    setDismissed(null);
    sync();
  };

  // Everything the window key handler needs, refreshed every render (the handler is installed once).
  const live = useRef({open, idx, matches, insert, setActive, setDismissed, token});
  live.current = {open, idx, matches, insert, setActive, setDismissed, token};

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const st = live.current;
      if (!st.open || e.isComposing || e.keyCode === 229) return;
      const ta = textareaRef.current;
      if (!ta || document.activeElement !== ta || e.ctrlKey || e.metaKey || e.altKey) return;
      const n = st.matches.length;
      if (e.key === 'ArrowDown') st.setActive((st.idx + 1) % n);
      else if (e.key === 'ArrowUp') st.setActive((st.idx - 1 + n) % n);
      else if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) st.insert(st.matches[st.idx]);
      else if (e.key === 'Escape') {
        clog('debug', 'keywords', 'menu dismissed', {context});
        st.setDismissed(st.token?.start ?? null);
      } else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Caret tracking on the host textarea.
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) {
      clog('warn', 'keywords', 'keyword menu mounted without a textarea', {context});
      return;
    }
    const resync = () => syncRef.current();
    const onInput = () => {
      setDismissed(null);
      resync();
    };
    const onFocus = () => {
      setFocused(true);
      // Prefetch so the list is ready by the time a slash is typed (throttled in the store).
      void useStudio.getState().loadKeywords();
      resync();
    };
    const onBlur = () => setFocused(false);
    ta.setAttribute('aria-autocomplete', 'list');
    ta.addEventListener('input', onInput);
    ta.addEventListener('keyup', resync);
    ta.addEventListener('click', resync);
    ta.addEventListener('select', resync);
    ta.addEventListener('focus', onFocus);
    ta.addEventListener('blur', onBlur);
    if (document.activeElement === ta) onFocus();
    return () => {
      ta.removeAttribute('aria-autocomplete');
      ta.removeEventListener('input', onInput);
      ta.removeEventListener('keyup', resync);
      ta.removeEventListener('click', resync);
      ta.removeEventListener('select', resync);
      ta.removeEventListener('focus', onFocus);
      ta.removeEventListener('blur', onBlur);
    };
  }, [textareaRef, context]);

  // Value changes without an input event (a draft swapped in, text appended by another component),
  // and the caret of a direct-value insertion, which React resets when it writes the value.
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    const c = pendingCaret.current;
    if (ta && c !== null) {
      pendingCaret.current = null;
      const at = Math.min(c, ta.value.length);
      ta.setSelectionRange(at, at);
    }
    syncRef.current();
  }, [value, textareaRef]);

  // A new token or filter starts at the top of the list.
  useEffect(() => setActive(0), [token?.start, token?.prefix]);

  // Keywords hot-reload on the server: refetch (throttled) whenever the list is about to open.
  useEffect(() => {
    if (wanted) void useStudio.getState().loadKeywords();
  }, [wanted]);

  useEffect(() => {
    if (!open) return;
    clog('debug', 'keywords', 'menu opened', {context, scope, prefix: live.current.token?.prefix ?? '', matches: live.current.matches.length});
  }, [open, context, scope]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta || !open) return;
    openFor.add(ta);
    ta.setAttribute('aria-controls', listId);
    return () => {
      openFor.delete(ta);
      ta.removeAttribute('aria-controls');
      ta.removeAttribute('aria-activedescendant');
    };
  }, [open, listId, textareaRef]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (ta && open) ta.setAttribute('aria-activedescendant', optionId(idx));
  }); // eslint-disable-line react-hooks/exhaustive-deps

  // Fixed position next to the anchor; flips to the side with more room when the list does not fit.
  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const place = () => {
      const anchor = anchorRef?.current ?? textareaRef.current;
      const menu = menuRef.current;
      if (!anchor) return;
      const r = anchor.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const width = Math.max(120, Math.min(Math.max(r.width, MIN_WIDTH), MAX_WIDTH, vw - 2 * MARGIN));
      const left = Math.min(Math.max(MARGIN, r.left), Math.max(MARGIN, vw - width - MARGIN));
      const h = Math.min(menu?.scrollHeight ?? 0, MAX_HEIGHT);
      const roomAbove = r.top - GAP - MARGIN;
      const roomBelow = vh - r.bottom - GAP - MARGIN;
      let side = placement;
      if (side === 'above' && h > roomAbove && roomBelow > roomAbove) side = 'below';
      else if (side === 'below' && h > roomBelow && roomAbove > roomBelow) side = 'above';
      const maxHeight = Math.max(60, Math.min(MAX_HEIGHT, side === 'above' ? roomAbove : roomBelow));
      const next: Pos = side === 'above' ? {left, width, bottom: vh - r.top + GAP, maxHeight} : {left, width, top: r.bottom + GAP, maxHeight};
      setPos((p) => (p && p.left === next.left && p.width === next.width && p.top === next.top && p.bottom === next.bottom && p.maxHeight === next.maxHeight ? p : next));
    };
    place();
    const ro = new ResizeObserver(place);
    const anchor = anchorRef?.current ?? textareaRef.current;
    if (anchor) ro.observe(anchor);
    if (menuRef.current) ro.observe(menuRef.current);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, matches.length, value, placement, anchorRef, textareaRef, fsEl]);

  // Keep the highlighted row visible (scrolls only the list, never the page).
  useLayoutEffect(() => {
    const list = menuRef.current;
    const row = list?.querySelector<HTMLElement>(`[data-kw-index="${idx}"]`);
    if (!list || !row) return;
    if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop - 4;
    else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight + 4;
  }, [idx, open, pos]);

  if (!open) return null;

  const style: CSSProperties = pos
    ? {left: pos.left, width: pos.width, top: pos.top, bottom: pos.bottom, maxHeight: pos.maxHeight}
    : {left: 0, top: 0, visibility: 'hidden'};

  return createPortal(
    <div
      ref={menuRef}
      id={listId}
      className="kw-menu"
      role="listbox"
      aria-label="Keywords"
      style={style}
      // Keeps focus (and the caret) in the textarea while a row is clicked.
      onMouseDown={(e) => e.preventDefault()}
    >
      {matches.map((k, i) => (
        <div
          key={k.name}
          id={optionId(i)}
          data-kw-index={i}
          role="option"
          aria-selected={i === idx}
          className={`kw-row${i === idx ? ' is-active' : ''}`}
          title={k.description}
          onMouseMove={() => {
            if (i !== idx) setActive(i);
          }}
          onClick={() => insert(k)}
        >
          <span className="kw-name">
            <span className="kw-slash">/</span>
            {k.label ?? k.name}
          </span>
          <span className="kw-desc">{k.description}</span>
        </div>
      ))}
    </div>,
    fsEl ?? document.body,
  );
}
