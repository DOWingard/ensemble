// The page's one key layer. A single capture listener on window decides every key press: controls
// that use navigation keys themselves claim them first, Ctrl+S saves from anywhere, and the rest
// goes through the key gate (keyGate.ts): the browser keeps text fields, dialogs and menus, Tab
// toggles Studio and Mastering, other parts of the page register bindings, and each tab's player
// supplies its transport actions, so keyboard and on-screen controls share one implementation.
import {keyGate, isSpace, type GateBinding, type KeyInput} from './keyGate';
import {clog} from './log';
import {isRevoicing, REVOICE_SAVE_BLOCKED} from './review';
import {useStudio, type StudioState} from './store';
import {tabGate, type StudioTab} from './tabs';

export type KeyActions = {
  togglePlay(): void;
  /** Move the playhead by n frames (negative = back). */
  stepFrames(n: number): void;
  /** Move the playhead by n seconds. */
  stepSeconds(n: number): void;
  prevScene(): void;
  nextScene(): void;
  /** Esc: cancel the innermost transient state (lasso stroke, comment overlay, lasso tool). */
  cancel(): void;
};

/** A key another part of the page handles. Bindings are checked newest first, after the Tab
 * toggle and before the transport keys; a binding never fires while a text field, dialog or menu
 * has the key, nor with Ctrl, Alt or Meta held. */
export type KeyBinding = {
  id: string;
  /** KeyboardEvent.key; a single letter matches either case. */
  key: string;
  shift?: boolean;
  scopes: StudioTab[] | 'all';
  when?(s: StudioState): boolean;
  run(e: KeyboardEvent, s: StudioState): void;
  /** Listed by shortcuts() when given. */
  label?: {keys: string; action: string};
};

/** True when keyboard input belongs to a text field rather than the editor. */
export const isTypingTarget = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  if (!el || typeof el.closest !== 'function') return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (el as HTMLInputElement).type;
    return !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'color', 'file'].includes(type);
  }
  return !!el.closest('[contenteditable=""],[contenteditable="true"]');
};

// ---------------------------------------------------------------- built-in keys

const ALL_TABS: readonly StudioTab[] = ['studio', 'assets', 'mastering', 'verse'];

/** Keys the layer handles itself; a registered binding may not take them. `shift: null` = with or
 * without Shift. */
const BUILT_IN: {key: string; shift: boolean | null; scopes: readonly StudioTab[]}[] = [
  {key: 'Tab', shift: false, scopes: ['studio', 'mastering']},
  {key: ' ', shift: null, scopes: ALL_TABS},
  {key: 'ArrowLeft', shift: null, scopes: ALL_TABS},
  {key: 'ArrowRight', shift: null, scopes: ALL_TABS},
  {key: 'ArrowUp', shift: null, scopes: ALL_TABS},
  {key: 'ArrowDown', shift: null, scopes: ALL_TABS},
  {key: 'Escape', shift: null, scopes: ALL_TABS},
  {key: 'v', shift: false, scopes: ['studio', 'assets', 'verse']},
  {key: 'l', shift: false, scopes: ['studio', 'assets', 'verse']},
];

const BUILT_IN_SHORTCUTS: {keys: string; action: string}[] = [
  {keys: 'Space', action: 'Play / pause'},
  {keys: '← / →', action: 'Back / forward 1 frame'},
  {keys: 'Shift + ← / →', action: 'Back / forward 1 second'},
  {keys: '↑ / ↓', action: 'Previous / next scene'},
  {keys: 'V', action: 'Pointer tool'},
  {keys: 'L', action: 'Video selection (lasso) tool'},
  {keys: 'Esc', action: 'Cancel selection / close comment'},
  {keys: 'Tab', action: 'Studio ↔ Mastering'},
];

const sameKey = (a: string, b: string): boolean => (a.length === 1 && b.length === 1 ? a.toLowerCase() === b.toLowerCase() : a === b);
const scopesOf = (s: readonly StudioTab[] | 'all'): readonly StudioTab[] => (s === 'all' ? ALL_TABS : s);
const overlap = (a: readonly StudioTab[] | 'all', b: readonly StudioTab[] | 'all'): boolean => scopesOf(a).some((t) => scopesOf(b).includes(t));

// ---------------------------------------------------------------- registries

const actions: Partial<Record<StudioTab, KeyActions>> = {};
/** Newest first. */
let bindings: KeyBinding[] = [];
const tabGuards = new Set<() => boolean>();
const missingLogged = new Set<StudioTab>();

/** The transport actions of one tab's player; null when it goes away. */
export function setKeyActions(scope: StudioTab, a: KeyActions | null): void {
  if (a) actions[scope] = a;
  else delete actions[scope];
  missingLogged.delete(scope);
}

/**
 * Registers a key. A key the layer handles itself (Tab on Studio and Mastering, Space, the arrows,
 * Esc, V and L) cannot be taken: that throws. A later binding of a key another binding already
 * has wins, and the clash is logged; the same id replaces the earlier binding. Returns the
 * unregister function.
 */
export function registerKey(b: KeyBinding): () => void {
  const builtIn = BUILT_IN.find((k) => sameKey(k.key, b.key) && (k.shift === null || k.shift === !!b.shift) && overlap(k.scopes, b.scopes));
  if (builtIn) {
    const err = new Error(`the key "${b.key}"${b.shift ? ' with Shift' : ''} is a built-in shortcut`);
    clog('error', 'keys', 'key binding collides with a built-in key', {id: b.id, key: b.key, shift: !!b.shift}, err);
    throw err;
  }
  const clash = bindings.find((o) => o.id !== b.id && sameKey(o.key, b.key) && !!o.shift === !!b.shift && overlap(o.scopes, b.scopes));
  if (clash) clog('error', 'keys', 'key binding replaces another binding of the same key', {id: b.id, key: b.key, shift: !!b.shift, replaced: clash.id});
  bindings = [b, ...bindings.filter((o) => o.id !== b.id)];
  return () => {
    bindings = bindings.filter((o) => o !== b);
  };
}

/**
 * Holds the Tab toggle back while `blocked()` is true, for instance during a drag that a layout
 * change would break. Returns the unregister function.
 */
export function registerTabToggleGuard(blocked: () => boolean): () => void {
  tabGuards.add(blocked);
  return () => {
    tabGuards.delete(blocked);
  };
}

/** True while any registered guard holds the Tab toggle back. A guard that throws holds nothing. */
export const tabToggleHeld = (): boolean => {
  for (const g of tabGuards) {
    try {
      if (g()) return true;
    } catch (e) {
      clog('error', 'keys', 'tab toggle guard failed; ignoring it', {}, e);
    }
  }
  return false;
};

/** Keys and what they do, for tooltips and help: the built-in keys, then labelled bindings. */
export const shortcuts = (): {keys: string; action: string}[] => [...BUILT_IN_SHORTCUTS, ...bindings.flatMap((b) => (b.label ? [b.label] : []))];

/** The bindings as the gate sees them, newest first. */
const gateBindings = (s: StudioState): GateBinding[] => bindings.map((b) => ({id: b.id, key: b.key, shift: b.shift, scopes: b.scopes, when: b.when ? () => b.when!(s) : undefined}));

// ---------------------------------------------------------------- listener

// Controls that use navigation keys themselves (the menubar, the splitters, the timeline zoom
// slider) claim them before anything else sees them.
const MENU_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Escape', ' ', 'Enter']);
const NAV_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);
// The scene list is a list box whose rows take the transport keys, so list boxes are not popups.
const POPUP = '.comment-overlay,[role="dialog"],[role="alertdialog"],[role="menu"],[role="menubar"]';

/** True when a control took the key. */
const claimedByControl = (e: KeyboardEvent): boolean => {
  const t = e.target as HTMLElement | null;
  if (!t || typeof t.closest !== 'function') return false;
  if (MENU_KEYS.has(e.key) && t.closest('.menubar')) {
    // preventDefault marks the key as handled; menu items then need their keyboard activation done
    // by hand, since the native button click is cancelled with it.
    e.preventDefault();
    if ((e.key === 'Enter' || e.key === ' ') && !e.repeat && t.classList.contains('menu-item')) t.click();
    return true;
  }
  if (NAV_KEYS.has(e.key) && t.closest('.splitter')) {
    e.preventDefault();
    return true;
  }
  if (NAV_KEYS.has(e.key) && t.classList.contains('tl-zoom-slider')) {
    // Keep the slider's native arrow behaviour but hide the key from everything else.
    e.stopImmediatePropagation();
    return true;
  }
  return false;
};

/** Ctrl+S / Ctrl+Shift+S save the open project from anywhere (also while typing in the chat),
 * instead of the browser's "save page" dialog. Ignored while a dialog is open. True when taken. */
const saveKey = (e: KeyboardEvent): boolean => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== 's') return false;
  e.preventDefault();
  if (e.repeat) return true;
  const s = useStudio.getState();
  if (!s.view || s.overlay) {
    clog('debug', 'keys', 'save shortcut ignored', {open: !!s.view, overlay: s.overlay});
    return true;
  }
  if (e.shiftKey) {
    if (!s.view.project.draft && s.view.project.build.state === 'running') s.pushToast('warn', 'Save as is unavailable while the build is running.');
    else s.setOverlay('saveAs');
  } else if (isRevoicing(s.view.project.build)) {
    clog('debug', 'keys', 'save shortcut refused while the voiceover is replaced', {projectId: s.view.project.id});
    s.pushToast('warn', REVOICE_SAVE_BLOCKED);
  } else void s.saveProject();
  return true;
};

const inputOf = (e: KeyboardEvent, s: StudioState): KeyInput => {
  const target = e.target instanceof Element ? e.target : null;
  return {
    key: e.key,
    code: e.code,
    shift: e.shiftKey,
    ctrl: e.ctrlKey,
    alt: e.altKey,
    meta: e.metaKey,
    repeat: e.repeat,
    composing: e.isComposing,
    defaultPrevented: e.defaultPrevented,
    typing: isTypingTarget(e.target),
    inPopup: !!target?.closest(POPUP),
    modal: !!document.querySelector('[aria-modal="true"]'),
    menuOpen: !!document.querySelector('#context-menu, .menubar .menu-pop'),
    slider: !!target?.closest('[role="slider"],input[type="range"]'),
    commentOpen: s.comment !== null,
    overlay: s.overlay !== null,
    tabHeld: e.key === 'Tab' && tabToggleHeld(),
    hasProject: s.view !== null,
    tab: s.tab,
    gate: tabGate(s),
    actionScopes: Object.keys(actions) as StudioTab[],
  };
};

/** Runs a transport key with a player's actions. False when the key turned out not to be one. */
const runTransport = (e: KeyboardEvent, a: KeyActions, s: StudioState): boolean => {
  const key = e.key;
  if (isSpace(e)) {
    if (e.repeat) return true;
    a.togglePlay();
    swallowSpaceUp = true;
  } else if (key === 'ArrowLeft') {
    if (e.shiftKey) a.stepSeconds(-1);
    else a.stepFrames(-1);
  } else if (key === 'ArrowRight') {
    if (e.shiftKey) a.stepSeconds(1);
    else a.stepFrames(1);
  } else if (key === 'ArrowUp') {
    if (!e.repeat) a.prevScene();
  } else if (key === 'ArrowDown') {
    if (!e.repeat) a.nextScene();
  } else if (key === 'v' || key === 'V') {
    if (s.tool !== 'pointer') s.setTool('pointer');
  } else if (key === 'l' || key === 'L') {
    if (s.tool !== 'lasso') s.setTool('lasso');
  } else if (key === 'Escape') {
    a.cancel();
  } else return false;
  return true;
};

// Space on a focused button would also "click" it on keyup; that keyup is swallowed when the
// keydown was ours, so a focused control is not toggled alongside play/pause.
let swallowSpaceUp = false;

const onKeyDown = (e: KeyboardEvent) => {
  if (claimedByControl(e) || saveKey(e)) return;
  const s = useStudio.getState();
  const verdict = keyGate(inputOf(e, s), gateBindings(s));
  switch (verdict.kind) {
    case 'pass':
      if (verdict.noActions && !missingLogged.has(verdict.noActions)) {
        missingLogged.add(verdict.noActions);
        clog('debug', 'keys', 'no key actions for scope', {scope: verdict.noActions, key: e.key});
      }
      return;
    case 'swallow':
      e.preventDefault();
      return;
    case 'tab':
      e.preventDefault();
      clog('debug', 'keys', 'tab key', {from: s.tab, to: verdict.to});
      s.setTab(verdict.to);
      return;
    case 'binding': {
      const b = bindings.find((x) => x.id === verdict.id);
      if (!b) return;
      e.preventDefault();
      try {
        b.run(e, s);
        clog('debug', 'keys', 'binding', {id: b.id, key: e.key});
      } catch (err) {
        clog('error', 'keys', 'key binding failed', {id: b.id, key: e.key}, err);
      }
      return;
    }
    case 'transport': {
      const a = actions[verdict.scope];
      if (!a) return;
      let handled = false;
      try {
        handled = runTransport(e, a, s);
      } catch (err) {
        handled = true;
        clog('error', 'keys', 'shortcut handler failed', {key: e.key, shift: e.shiftKey, scope: verdict.scope}, err);
      }
      if (handled) {
        e.preventDefault();
        clog('debug', 'keys', 'shortcut', {key: e.key, shift: e.shiftKey, scope: verdict.scope});
      }
    }
  }
};

const onKeyUp = (e: KeyboardEvent) => {
  if (isSpace(e) && swallowSpaceUp) {
    swallowSpaceUp = false;
    e.preventDefault();
  }
};

const LAYER_FLAG = '__studioKeyLayer';

/** Installs the key layer on window, once per page; later calls do nothing. */
export function installKeyLayer(): void {
  if (typeof window === 'undefined') return;
  const w = window as unknown as Record<string, unknown>;
  if (w[LAYER_FLAG]) return;
  w[LAYER_FLAG] = true;
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  clog('debug', 'keys', 'key layer installed');
}
