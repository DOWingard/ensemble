// The one right-click menu of the page: mounted once by the application shell, it shows the menu
// state.ts holds. Focus moves into the menu while it is open and every key is handled here (the
// page's key layer stands aside while a menu is open); a click outside, a window blur, a resize, a
// wheel outside or a tab switch closes it. One level of submenus.
import {useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type JSX, type KeyboardEvent} from 'react';
import {createPortal} from 'react-dom';
import {placeMenu, placeSubmenu} from './position';
import {edgeIndex, isFocusable, isSeparator, isSubmenu, stepIndex, typeAheadIndex, type MenuEntry, type MenuItem, type MenuSubmenu} from './registry';
import {closeMenu, currentMenu, runMenuItem, subscribeMenu, type OpenMenu} from './state';
import './ContextMenu.css';

const SUB_OPEN_MS = 150;
const SUB_CLOSE_MS = 300;
const TYPE_AHEAD_MS = 500;

const useFullscreenElement = () => {
  const [el, setEl] = useState<Element | null>(() => document.fullscreenElement);
  useEffect(() => {
    const on = () => setEl(document.fullscreenElement);
    document.addEventListener('fullscreenchange', on);
    return () => document.removeEventListener('fullscreenchange', on);
  }, []);
  return el;
};

export function ContextMenuHost(): JSX.Element | null {
  const menu = useSyncExternalStore(subscribeMenu, currentMenu, currentMenu);
  const fsEl = useFullscreenElement();
  if (!menu) return null;
  return createPortal(<Menu key={menu.seq} menu={menu} />, fsEl ?? document.body);
}

type Level = 'root' | 'sub';
type SubState = {index: number; pos: {x: number; y: number} | null; focusFirst: boolean};

const viewport = () => ({w: window.innerWidth, h: window.innerHeight});

function Menu({menu}: {menu: OpenMenu}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const subRef = useRef<HTMLDivElement>(null);
  const buttons = useRef<{root: (HTMLButtonElement | null)[]; sub: (HTMLButtonElement | null)[]}>({root: [], sub: []});
  const [pos, setPos] = useState<{x: number; y: number; maxHeight: number} | null>(null);
  const [sub, setSub] = useState<SubState | null>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typed = useRef({text: '', at: 0});

  const subMenu: MenuSubmenu | null = sub && isSubmenuAt(menu.entries, sub.index) ? (menu.entries[sub.index] as MenuSubmenu) : null;
  const entriesOf = (level: Level): readonly MenuEntry[] => (level === 'root' ? menu.entries : (subMenu?.entries ?? []));

  const clearTimer = (t: typeof openTimer) => {
    if (t.current) clearTimeout(t.current);
    t.current = null;
  };
  useEffect(
    () => () => {
      clearTimer(openTimer);
      clearTimer(closeTimer);
    },
    [],
  );

  // First paint is hidden: measure, then place inside the window.
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos(placeMenu(menu.anchor, {w: r.width, h: r.height}, viewport()));
  }, [menu]);

  useLayoutEffect(() => {
    if (!pos) return;
    const first = edgeIndex(menu.entries, 'first');
    if (first >= 0) buttons.current.root[first]?.focus({preventScroll: true});
    else rootRef.current?.focus({preventScroll: true});
  }, [pos !== null]);

  // Place the submenu once it is measured, then focus its first item when the keyboard opened it.
  useLayoutEffect(() => {
    if (!sub || sub.pos) return;
    const el = subRef.current;
    const opener = buttons.current.root[sub.index];
    if (!el || !opener) return;
    const r = el.getBoundingClientRect();
    setSub({...sub, pos: placeSubmenu(opener.getBoundingClientRect(), {w: r.width, h: r.height}, viewport())});
  }, [sub]);
  useLayoutEffect(() => {
    if (!sub?.pos || !sub.focusFirst || !subMenu) return;
    const first = edgeIndex(subMenu.entries, 'first');
    if (first >= 0) buttons.current.sub[first]?.focus({preventScroll: true});
  }, [sub?.pos, sub?.focusFirst, subMenu]);

  // Anything outside the menu closes it.
  useEffect(() => {
    const inside = (t: EventTarget | null) => t instanceof Node && (!!rootRef.current?.contains(t) || !!subRef.current?.contains(t));
    const onDown = (e: PointerEvent) => {
      if (!inside(e.target)) closeMenu('outside');
    };
    const onWheel = (e: WheelEvent) => {
      if (!inside(e.target)) closeMenu('scroll');
    };
    const onBlur = () => closeMenu('blur');
    const onResize = () => closeMenu('resize');
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('wheel', onWheel, {capture: true, passive: true});
    window.addEventListener('blur', onBlur);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('wheel', onWheel, true);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('resize', onResize);
    };
  }, []);

  const focusAt = (level: Level, i: number) => {
    if (i < 0) return;
    buttons.current[level][i]?.focus({preventScroll: true});
    if (level === 'root' && sub && sub.index !== i) setSub(null);
  };
  const focusedIndex = (level: Level): number => buttons.current[level].findIndex((b) => !!b && b === document.activeElement);

  const openSub = (index: number, focusFirst: boolean) => {
    clearTimer(openTimer);
    clearTimer(closeTimer);
    const e = menu.entries[index];
    if (!e || !isSubmenu(e) || e.disabled) return;
    if (sub?.index === index) {
      if (focusFirst) setSub({...sub, focusFirst: true});
      return;
    }
    buttons.current.sub = [];
    setSub({index, pos: null, focusFirst});
  };
  const closeSub = (refocus: boolean) => {
    clearTimer(openTimer);
    clearTimer(closeTimer);
    if (!sub) return;
    const opener = sub.index;
    setSub(null);
    if (refocus) buttons.current.root[opener]?.focus({preventScroll: true});
  };

  const activate = (level: Level, i: number) => {
    const e = entriesOf(level)[i];
    if (!e || !isFocusable(e)) return;
    if (isSubmenu(e)) openSub(i, true);
    else if (!isSeparator(e)) runMenuItem(menu.kind, e);
  };

  const onKeyDown = (level: Level) => (e: KeyboardEvent<HTMLDivElement>) => {
    const entries = entriesOf(level);
    const cur = focusedIndex(level);
    switch (e.key) {
      case 'ArrowDown':
        focusAt(level, stepIndex(entries, cur, 1));
        break;
      case 'ArrowUp':
        focusAt(level, stepIndex(entries, cur, -1));
        break;
      case 'Home':
        focusAt(level, edgeIndex(entries, 'first'));
        break;
      case 'End':
        focusAt(level, edgeIndex(entries, 'last'));
        break;
      case 'Enter':
      case ' ':
        if (!e.repeat) activate(level, cur);
        break;
      case 'ArrowRight':
        if (level === 'root' && cur >= 0 && isSubmenuAt(entries, cur)) openSub(cur, true);
        break;
      case 'ArrowLeft':
        if (level === 'sub') closeSub(true);
        break;
      case 'Escape':
        if (level === 'sub') closeSub(true);
        else closeMenu('escape');
        break;
      case 'Tab':
        closeMenu('tab');
        break;
      default: {
        if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return;
        const now = performance.now();
        const t = typed.current;
        t.text = now - t.at > TYPE_AHEAD_MS ? e.key : t.text + e.key;
        t.at = now;
        focusAt(level, typeAheadIndex(entries, t.text));
      }
    }
    e.preventDefault();
    e.stopPropagation();
  };

  // The submenu stays open while the pointer is over its opener or over it.
  const pointerIn = () => clearTimer(closeTimer);
  const pointerOut = () => {
    if (!sub) return;
    clearTimer(closeTimer);
    closeTimer.current = setTimeout(() => closeSub(false), SUB_CLOSE_MS);
  };

  const renderEntries = (level: Level, entries: readonly MenuEntry[]) => {
    const checks = entries.some((e) => !isSeparator(e) && !isSubmenu(e) && e.checked !== undefined);
    return entries.map((e, i) => {
      if (isSeparator(e)) return <div key={`sep-${i}`} className="en-menu-sep" role="separator" />;
      const isSub = isSubmenu(e);
      const item = isSub ? null : (e as MenuItem);
      const expanded = isSub && sub?.index === i;
      return (
        <button
          key={`${e.id}-${i}`}
          ref={(b) => {
            buttons.current[level][i] = b;
          }}
          type="button"
          tabIndex={-1}
          className={`cm-item en-menu-item${item?.danger ? ' is-danger' : ''}${e.disabled ? ' is-disabled' : ''}${expanded ? ' is-open' : ''}`}
          role={item?.checked !== undefined ? 'menuitemcheckbox' : 'menuitem'}
          aria-checked={item?.checked !== undefined ? item.checked : undefined}
          aria-disabled={e.disabled || undefined}
          aria-haspopup={isSub ? 'menu' : undefined}
          aria-expanded={isSub ? expanded : undefined}
          title={e.disabled ? (item?.disabledReason ?? undefined) : undefined}
          data-id={e.id}
          onClick={() => activate(level, i)}
          onPointerEnter={() => {
            if (!isFocusable(e)) return;
            buttons.current[level][i]?.focus({preventScroll: true});
            if (level !== 'root') return;
            clearTimer(openTimer);
            if (isSub) {
              pointerIn();
              if (sub?.index !== i) openTimer.current = setTimeout(() => openSub(i, false), SUB_OPEN_MS);
            }
          }}
          onPointerLeave={() => {
            clearTimer(openTimer);
            if (isSub) pointerOut();
          }}
        >
          {checks && <span className="cm-check" aria-hidden />}
          <span className="cm-label">{e.label}</span>
          {item?.hint && <span className="cm-hint">{item.hint}</span>}
          {isSub && (
            <span className="cm-arrow" aria-hidden>
              ▸
            </span>
          )}
        </button>
      );
    });
  };

  return (
    <>
      <div
        id="context-menu"
        ref={rootRef}
        className="cm en-menu"
        role="menu"
        tabIndex={-1}
        aria-label="Context menu"
        style={pos ? {left: pos.x, top: pos.y, maxHeight: pos.maxHeight} : {left: 0, top: 0, visibility: 'hidden'}}
        onKeyDown={onKeyDown('root')}
        onContextMenu={(e) => e.preventDefault()}
      >
        {renderEntries('root', menu.entries)}
      </div>
      {subMenu && (
        <div
          ref={subRef}
          className="cm cm-sub en-menu"
          role="menu"
          aria-label={subMenu.label}
          style={sub?.pos ? {left: sub.pos.x, top: sub.pos.y, maxHeight: viewport().h - 16} : {left: 0, top: 0, visibility: 'hidden'}}
          onKeyDown={onKeyDown('sub')}
          onContextMenu={(e) => e.preventDefault()}
          onPointerEnter={pointerIn}
          onPointerLeave={pointerOut}
        >
          {renderEntries('sub', subMenu.entries)}
        </div>
      )}
    </>
  );
}

const isSubmenuAt = (entries: readonly MenuEntry[], i: number): boolean => {
  const e = entries[i];
  return !!e && isSubmenu(e);
};
