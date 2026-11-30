// The one right-click menu of the page, as data. Every part of the application that offers menu
// items registers a provider for a kind of thing (a scene, a folder, an audio clip …); a right
// click builds the menu from all providers of that kind, in a fixed order, so the parts interleave
// predictably without knowing each other. Pure apart from logging: nothing here touches the page.
import type {AssetKey, Ref, SceneId} from '../../shared/types';
import {clog} from '../log';
import type {StudioState} from '../store';

/**
 * What a right click can be on, and what the menu is told about it. Other parts of the
 * application add their kinds by declaration merging from their own module:
 *
 *   declare module '../menu/registry' { interface MenuTargets { 'audio-clip': {…} } }
 *
 * `time` is the timeline time in seconds under the pointer, where the thing has one.
 */
export interface MenuTargets {
  scene: {
    sceneId: SceneId;
    source: 'sidebar' | 'timeline' | 'viewer';
    /** The scenes-channel slot of a timeline clip. */
    slot?: number;
    /** A kernel page (cast sheet, look): never placed, never filed. */
    kernel: boolean;
    time?: number;
    /** The point of the picture that was right-clicked (source 'viewer'). */
    point?: Extract<Ref, {kind: 'point'}>;
  };
  'scene-folder': {folderId: string};
  'scene-list': Record<string, never>;
  'promo-asset': {key: AssetKey};
  'project-asset': {category: string; id: string};
}
export type MenuKind = keyof MenuTargets;
export type MenuAnchor = {x: number; y: number};
export type MenuCtx<K extends MenuKind> = {kind: K; target: MenuTargets[K]; anchor: MenuAnchor; state: StudioState};

export type MenuItem = {
  id: string;
  label: string;
  /** A key shown at the right edge (F2, Del); the menu does not bind it. */
  hint?: string;
  disabled?: boolean;
  /** Shown as the tooltip of a disabled item. */
  disabledReason?: string;
  danger?: boolean;
  /** Set (true or false) on items that are switched on or off; drawn as a tick. */
  checked?: boolean;
  /** When it is the only entry, it runs at once and no menu is shown. */
  direct?: boolean;
  run(): void | Promise<void>;
};
export type MenuSeparator = {kind: 'separator'};
export type MenuSubmenu = {kind: 'submenu'; id: string; label: string; disabled?: boolean; entries: (MenuItem | MenuSeparator)[]};
export type MenuEntry = MenuItem | MenuSeparator | MenuSubmenu;
export type MenuProvider<K extends MenuKind> = (ctx: MenuCtx<K>) => MenuEntry[];

/** Order bands, so the parts interleave the same way in every menu. */
export const MENU_ORDER = {comment: 100, agent: 200, navigate: 300, organise: 400, mix: 500, destructive: 900} as const;

type Registration = {id: string; order: number; provider: MenuProvider<MenuKind>};
const providers = new Map<MenuKind, Registration[]>();

const byOrder = (a: Registration, b: Registration) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Adds a provider of menu entries for one kind; the same id replaces an earlier one. */
export function registerMenu<K extends MenuKind>(kind: K, provider: MenuProvider<K>, opts: {id: string; order: number}): () => void {
  const before = providers.get(kind) ?? [];
  const list = before.filter((r) => r.id !== opts.id);
  if (list.length !== before.length) clog('debug', 'menu', 'menu provider replaced', {kind, provider: opts.id});
  const reg: Registration = {id: opts.id, order: opts.order, provider: provider as unknown as MenuProvider<MenuKind>};
  providers.set(kind, [...list, reg].sort(byOrder));
  return () => {
    const cur = providers.get(kind);
    if (cur) providers.set(kind, cur.filter((r) => r !== reg));
  };
}

export const isSeparator = (e: MenuEntry): e is MenuSeparator => 'kind' in e && e.kind === 'separator';
export const isSubmenu = (e: MenuEntry): e is MenuSubmenu => 'kind' in e && e.kind === 'submenu';
export const isItem = (e: MenuEntry): e is MenuItem => !isSeparator(e) && !isSubmenu(e);

/** Drops leading, trailing and doubled separators. */
const tidy = <E extends MenuEntry>(entries: readonly E[]): E[] => {
  const out: E[] = [];
  for (const e of entries) {
    if (isSeparator(e) && (out.length === 0 || isSeparator(out[out.length - 1]))) continue;
    out.push(e);
  }
  while (out.length && isSeparator(out[out.length - 1])) out.pop();
  return out;
};

/** A provider's entries, tidied; submenus with nothing in them are left out. */
const tidyEntries = (entries: readonly MenuEntry[], kind: MenuKind, provider: string): MenuEntry[] =>
  tidy(
    entries.flatMap((e): MenuEntry[] => {
      if (!isSubmenu(e)) return [e];
      const inner = tidy(e.entries);
      if (inner.length) return [{...e, entries: inner}];
      clog('debug', 'menu', 'empty submenu left out', {kind, provider, submenu: e.id});
      return [];
    }),
  );

/**
 * The menu for one right click: every provider of the kind by (order, id), each called once, its
 * empty result dropped, exactly one separator between two parts. A provider that throws is left
 * out and the rest still show.
 */
export function buildMenu<K extends MenuKind>(ctx: MenuCtx<K>): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const reg of providers.get(ctx.kind) ?? []) {
    let part: MenuEntry[];
    try {
      part = tidyEntries(reg.provider(ctx as unknown as MenuCtx<MenuKind>), ctx.kind, reg.id);
    } catch (err) {
      clog('error', 'menu', 'menu provider failed; leaving its items out', {kind: ctx.kind, provider: reg.id}, err);
      continue;
    }
    if (!part.length) continue;
    if (out.length) out.push({kind: 'separator'});
    out.push(...part);
  }
  return out;
}

/** The item to run without showing a menu: the only entry, when it says so. */
export const directItem = (entries: readonly MenuEntry[]): MenuItem | null => {
  const only = entries.length === 1 ? entries[0] : null;
  return only && isItem(only) && only.direct ? only : null;
};

/** An entry the keyboard can land on: an enabled item or submenu. */
export const isFocusable = (e: MenuEntry | undefined): boolean => !!e && !isSeparator(e) && !e.disabled;

/** The next focusable entry from `from` in direction `dir`, wrapping; -1 when there is none.
 * `from = -1` starts before the first entry (dir 1) or after the last (dir -1). */
export const stepIndex = (entries: readonly MenuEntry[], from: number, dir: 1 | -1): number => {
  const n = entries.length;
  if (!n) return -1;
  let i = from < 0 ? (dir === 1 ? -1 : n) : from;
  for (let k = 0; k < n; k++) {
    i = (((i + dir) % n) + n) % n;
    if (isFocusable(entries[i])) return i;
  }
  return -1;
};

/** The first or last focusable entry; -1 when there is none. */
export const edgeIndex = (entries: readonly MenuEntry[], edge: 'first' | 'last'): number => stepIndex(entries, -1, edge === 'first' ? 1 : -1);

/** Type-ahead: the first focusable entry whose label starts with `text`, ignoring case; -1 if none. */
export const typeAheadIndex = (entries: readonly MenuEntry[], text: string): number => {
  const t = text.toLowerCase();
  if (!t) return -1;
  return entries.findIndex((e) => isFocusable(e) && !isSeparator(e) && e.label.toLowerCase().startsWith(t));
};
