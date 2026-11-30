// Who gets a key press: the browser (focus, text editing, dialogs, menus), the Tab toggle between
// Studio and Mastering, a binding another part of the page registered, or the transport shortcuts
// of the tab's player. Pure: the key listener in keys.ts reads the page into a KeyInput, and this
// decides.
import {tabBlocked, tabOnTabKey, type StudioTab, type TabGate} from './tabs';

export type KeyInput = {
  key: string;
  /** KeyboardEvent.code: Space is matched by code as well, whatever the layout prints. */
  code: string;
  shift: boolean;
  ctrl: boolean;
  alt: boolean;
  meta: boolean;
  repeat: boolean;
  composing: boolean;
  defaultPrevented: boolean;
  /** The target takes text (input, textarea, select, contenteditable). */
  typing: boolean;
  /** The target is inside the comment card, a dialog, a menu or the menubar. */
  inPopup: boolean;
  /** A modal element is open somewhere on the page. */
  modal: boolean;
  /** The context menu or a menubar menu is open. */
  menuOpen: boolean;
  /** The target is a slider (a fader, a range input): it moves with the arrow keys itself. */
  slider: boolean;
  commentOpen: boolean;
  /** A dialog of the store covers the editor. */
  overlay: boolean;
  /** A registered guard holds the Tab toggle back (a drag in progress). */
  tabHeld: boolean;
  hasProject: boolean;
  tab: StudioTab;
  gate: TabGate;
  /** The tabs that have transport actions set right now. */
  actionScopes: readonly StudioTab[];
};

/** What a registered binding needs for the decision; keys.ts keeps the rest. */
export type GateBinding = {id: string; key: string; shift?: boolean; scopes: readonly StudioTab[] | 'all'; when?(): boolean};

export type KeyVerdict =
  | {kind: 'pass'; noActions?: StudioTab}
  | {kind: 'tab'; to: StudioTab}
  | {kind: 'swallow'}
  | {kind: 'binding'; id: string}
  | {kind: 'transport'; scope: StudioTab};

const ARROWS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);
const SLIDER_KEYS = new Set([...ARROWS, 'Home', 'End', 'PageUp', 'PageDown']);

export const isSpace = (k: Pick<KeyInput, 'key' | 'code'>): boolean => k.key === ' ' || k.code === 'Space';

/** V and L pick the picture tools; they mean nothing where no picture is shown. */
const isToolKey = (k: KeyInput): boolean => !k.shift && (k.key === 'v' || k.key === 'V' || k.key === 'l' || k.key === 'L');

const isTransportKey = (k: KeyInput): boolean => isSpace(k) || ARROWS.has(k.key) || k.key === 'Escape' || isToolKey(k);

/** Bindings are matched case-insensitively on single letters, exactly otherwise. */
const sameKey = (a: string, b: string): boolean => (a.length === 1 && b.length === 1 ? a.toLowerCase() === b.toLowerCase() : a === b);

/**
 * Decides one key press. First match wins:
 * 1. the browser keeps keys of text fields, dialogs, menus and composition;
 * 2. modified keys stay with the browser and the system;
 * 3. Tab toggles Studio and Mastering, unless shifted, a comment card is open, a guard holds it,
 *    or the other tab cannot be shown; a held-down Tab only stops focus from walking;
 * 4. a slider keeps its arrow keys;
 * 5. without a project only the Channelverse has shortcuts;
 * 6. a registered binding, newest first;
 * 7. the transport keys of the tab's player (Mastering uses the Studio player's while it has none).
 *
 * `bindings` are given newest first.
 */
export const keyGate = (k: KeyInput, bindings: readonly GateBinding[] = []): KeyVerdict => {
  if (k.defaultPrevented || k.composing || k.typing || k.modal || k.inPopup || k.menuOpen || k.overlay) return {kind: 'pass'};
  if (k.ctrl || k.alt || k.meta) return {kind: 'pass'};
  if (k.key === 'Tab') {
    if (k.shift || k.commentOpen || k.tabHeld) return {kind: 'pass'};
    const to = tabOnTabKey(k.tab);
    if (to === null || !k.hasProject || tabBlocked(to, k.gate)) return {kind: 'pass'};
    return k.repeat ? {kind: 'swallow'} : {kind: 'tab', to};
  }
  if (k.slider && SLIDER_KEYS.has(k.key)) return {kind: 'pass'};
  if (!k.hasProject && k.tab !== 'verse') return {kind: 'pass'};
  for (const b of bindings) {
    if (!sameKey(b.key, k.key) || !!b.shift !== k.shift) continue;
    if (b.scopes !== 'all' && !b.scopes.includes(k.tab)) continue;
    if (b.when && !b.when()) continue;
    return {kind: 'binding', id: b.id};
  }
  if (!isTransportKey(k)) return {kind: 'pass'};
  if (k.tab === 'mastering' && isToolKey(k)) return {kind: 'pass'};
  const scope = k.actionScopes.includes(k.tab) ? k.tab : k.tab === 'mastering' && k.actionScopes.includes('studio') ? 'studio' : null;
  return scope ? {kind: 'transport', scope} : {kind: 'pass', noActions: k.tab};
};
