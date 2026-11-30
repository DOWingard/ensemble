// Extension points of the top bar: menubar items, busy badges on the tabs and status chips, so
// other parts of the page add to the bar without editing it. Registrations live outside React
// state; the bar reads them through useSyncExternalStore and re-renders when they change.
import {useSyncExternalStore, type ComponentType} from 'react';
import {clog} from './log';
import type {StudioState, StudioTab} from './store';

export type BarMenuId = 'file' | 'edit' | 'tools';
export type BarMenuItem =
  | {kind: 'item'; id: string; label: string; onSelect: () => void; disabled?: boolean; shortcut?: string; checked?: boolean; title?: string}
  | {kind: 'sep'; id: string};
export type BarMenuProvider = (s: StudioState) => BarMenuItem[];

type Ordered = {id: string; order: number};
type MenuReg = Ordered & {menu: BarMenuId; provider: BarMenuProvider};
type BadgeReg = {tab: StudioTab; Badge: ComponentType; seq: number};
type ChipReg = Ordered & {Chip: ComponentType};

let menuRegs: MenuReg[] = [];
let badgeRegs: BadgeReg[] = [];
let chipRegs: ChipReg[] = [];
let badgeSeq = 0;
// Bumped on every change: the snapshot useSyncExternalStore compares.
let version = 0;
const subs = new Set<() => void>();
const changed = () => {
  version++;
  subs.forEach((fn) => fn());
};
const subscribe = (fn: () => void) => {
  subs.add(fn);
  return () => {
    subs.delete(fn);
  };
};
const byOrder = (a: Ordered, b: Ordered) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Adds items to a menubar menu, after its built-in items; registrations are ordered by (order, id)
 * and a separator stands between the built-in items and each registration's items. The same id
 * replaces an earlier registration. Returns the unregister function.
 */
export function registerMenubarItems(menu: BarMenuId, provider: BarMenuProvider, opts: Ordered): () => void {
  const reg: MenuReg = {...opts, menu, provider};
  menuRegs = [...menuRegs.filter((r) => r.id !== opts.id), reg].sort(byOrder);
  changed();
  return () => {
    menuRegs = menuRegs.filter((r) => r !== reg);
    changed();
  };
}

/** Adds a busy badge to a tab button. The component renders null or `<span className="tab-badge">`.
 * Returns the unregister function. */
export function registerTabBadge(tab: StudioTab, Badge: ComponentType): () => void {
  const reg: BadgeReg = {tab, Badge, seq: badgeSeq++};
  badgeRegs = [...badgeRegs, reg];
  changed();
  return () => {
    badgeRegs = badgeRegs.filter((r) => r !== reg);
    changed();
  };
}

/** Adds a status chip on the right of the bar, before the approve control, ordered by (order, id).
 * The same id replaces an earlier registration. Returns the unregister function. */
export function registerStatusChip(Chip: ComponentType, opts: Ordered): () => void {
  const reg: ChipReg = {...opts, Chip};
  chipRegs = [...chipRegs.filter((r) => r.id !== opts.id), reg].sort(byOrder);
  changed();
  return () => {
    chipRegs = chipRegs.filter((r) => r !== reg);
    changed();
  };
}

/**
 * The registered items of a menu for a state, separators included. A provider that throws is
 * skipped (and logged); the other registrations still show.
 */
export function menubarItems(menu: BarMenuId, s: StudioState): BarMenuItem[] {
  const out: BarMenuItem[] = [];
  for (const r of menuRegs) {
    if (r.menu !== menu) continue;
    let items: BarMenuItem[];
    try {
      items = r.provider(s);
    } catch (e) {
      clog('error', 'topbar', 'menubar provider failed', {menu, provider: r.id}, e);
      continue;
    }
    if (!items.length) continue;
    out.push({kind: 'sep', id: `sep:${r.id}`}, ...items.map((i) => ({...i, id: `${r.id}:${i.id}`})));
  }
  return out;
}

export const tabBadges = (tab: StudioTab): ComponentType[] => badgeRegs.filter((r) => r.tab === tab).map((r) => r.Badge);
export const statusChips = (): {id: string; Chip: ComponentType}[] => chipRegs.map(({id, Chip}) => ({id, Chip}));

/** Re-renders the caller whenever a registration changes; returns a counter that changes with them. */
export const useTopbarRegistry = (): number => useSyncExternalStore(subscribe, () => version, () => version);
