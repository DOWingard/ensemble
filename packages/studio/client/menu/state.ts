// The open right-click menu: at most one at a time. A right click builds the menu from the
// registry; a menu whose only entry runs directly (the comment card) is never shown, and a menu
// with no entries does not open. The menu closes before an item runs, on a tab switch, and when
// the project changes, so it never acts on something that is no longer on screen.
import {clog} from '../log';
import {useStudio} from '../store';
import {contextAnchor} from './anchor';
import {buildMenu, directItem, type MenuAnchor, type MenuEntry, type MenuItem, type MenuKind, type MenuTargets} from './registry';

export type OpenMenu = {
  /** Changes with every menu opened, so the host starts each one fresh. */
  seq: number;
  kind: MenuKind;
  anchor: MenuAnchor;
  entries: MenuEntry[];
  /** The element focused before the menu opened; focus returns there when it closes by key. */
  restore: HTMLElement | null;
};

export type CloseReason = 'run' | 'escape' | 'outside' | 'tab' | 'blur' | 'resize' | 'scroll' | 'switch';

let current: OpenMenu | null = null;
let seq = 0;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((fn) => fn());

export const menuOpen = (): boolean => current !== null;
export const currentMenu = (): OpenMenu | null => current;
export const subscribeMenu = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

const activeElement = (): HTMLElement | null => {
  const el = typeof document === 'undefined' ? null : document.activeElement;
  return el && typeof (el as HTMLElement).focus === 'function' ? (el as HTMLElement) : null;
};

/** Closing by key or by choosing an item hands focus back; a click elsewhere keeps its own focus. */
const RESTORES: ReadonlySet<CloseReason> = new Set(['run', 'escape', 'tab']);

export function closeMenu(reason: CloseReason): void {
  if (!current) return;
  const was = current;
  current = null;
  clog('debug', 'menu', 'menu closed', {kind: was.kind, reason});
  notify();
  if (RESTORES.has(reason) && was.restore?.isConnected !== false) {
    try {
      was.restore?.focus({preventScroll: true});
    } catch (err) {
      clog('warn', 'menu', 'focus could not return to where the menu was opened', {kind: was.kind}, err);
    }
  }
}

const failed = (kind: MenuKind, item: MenuItem, err: unknown) => {
  clog('error', 'menu', 'menu item failed', {kind, item: item.id}, err);
  const message = err instanceof Error ? err.message : String(err);
  useStudio.getState().pushToast('error', `That did not work: ${message}`);
};

/** Runs a menu item: the menu closes first, then the item; a failure is logged and shown. */
export function runMenuItem(kind: MenuKind, item: MenuItem): void {
  if (item.disabled) {
    clog('debug', 'menu', 'disabled menu item not run', {kind, item: item.id, reason: item.disabledReason});
    return;
  }
  closeMenu('run');
  clog('info', 'menu', 'menu item chosen', {kind, item: item.id});
  try {
    const out = item.run();
    if (out && typeof (out as Promise<void>).then === 'function') (out as Promise<void>).catch((err: unknown) => failed(kind, item, err));
  } catch (err) {
    failed(kind, item, err);
  }
}

type ContextEvent = {preventDefault(): void; stopPropagation(): void; clientX: number; clientY: number; currentTarget: Element};

/** Opens the menu of `kind` for `target` at the pointer (or beside the element for the Menu key).
 * An open menu and the comment card close first. */
export function openContextMenu<K extends MenuKind>(e: ContextEvent, kind: K, target: MenuTargets[K]): void {
  e.preventDefault();
  e.stopPropagation();
  const restore = current?.restore ?? activeElement();
  const anchor = contextAnchor(e);
  if (current) {
    current = null;
    notify();
  }
  const s = useStudio.getState();
  if (s.comment) s.closeComment();
  const entries = buildMenu({kind, target, anchor, state: s});
  if (!entries.length) {
    clog('debug', 'menu', 'right click with nothing to offer', {kind});
    return;
  }
  const direct = directItem(entries);
  if (direct) {
    runMenuItem(kind, direct);
    return;
  }
  current = {seq: ++seq, kind, anchor, entries, restore};
  clog('debug', 'menu', 'menu opened', {kind, entries: entries.length});
  notify();
}

// A switch of tab or project takes away what the menu was opened on.
useStudio.subscribe((s, prev) => {
  if (!current) return;
  if (s.tab !== prev.tab || s.view?.project.id !== prev.view?.project.id) closeMenu('switch');
});
