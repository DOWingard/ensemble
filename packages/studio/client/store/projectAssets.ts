// The open project's own assets on the Assets tab: the characters, props and sets it made that the
// Channelverse does not hold yet (new, changed since, or unable to go there). Shorts and
// thumbnails are the promo slice's. The list is fetched when the tab is entered, again (debounced)
// when the project changes while the tab is shown, and replaced whenever the server announces it.
import {STACKS} from '../../shared/stacks';
import type {AssetCategoryView, AssetVerseState, ProjectAsset, ProjectAssetsView} from '../../shared/types';
import {request} from '../api';
import {clog} from '../log';
import {errMsg} from './helpers';
import {onServerEvent} from './events';
import type {Slice} from './types';

declare module './events' {
  interface HandledEvents {
    assets: true;
  }
}

export type ProjectAssetSel = {category: string; id: string};
/** idle: nothing asked yet for this project. loading: the first answer is awaited. failed: the
 * last load failed with nothing to show. */
export type ProjectAssetsState = 'idle' | 'loading' | 'ready' | 'failed';

export type ProjectAssetSlice = {
  projectAssets: ProjectAssetsView | null;
  projectAssetsState: ProjectAssetsState;
  /** The project asset shown in the viewer area instead of the Shorts and thumbnails viewer. */
  projectAssetSel: ProjectAssetSel | null;
  /** Fetches the open project's assets; called whenever the Assets tab is entered. */
  loadProjectAssets(): Promise<void>;
  selectProjectAsset(sel: ProjectAssetSel | null): void;
};

/** The categories every project shows, in this order, before the server has said otherwise. */
export const DEFAULT_ASSET_CATEGORIES: readonly {id: string; label: string}[] = [
  {id: 'characters', label: 'Characters'},
  {id: 'props', label: 'Props'},
  {id: 'sets', label: 'Sets'},
];

/** States the Assets tab lists: what is not in the Channelverse, or differs from it. */
const LISTED: ReadonlySet<AssetVerseState> = new Set<AssetVerseState>(['pending', 'ahead', 'blocked']);

/** A project change reloads the list once it has been quiet this long. */
export const RELOAD_DEBOUNCE_MS = 300;

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;

/**
 * The server's answer as the tab shows it: only the listed states, counts that match the items,
 * and malformed entries left out (each logged). Null when the answer is not a list at all.
 */
export function adaptProjectAssets(raw: unknown): ProjectAssetsView | null {
  if (!isObj(raw) || typeof raw.projectId !== 'string' || !Array.isArray(raw.categories)) {
    clog('error', 'assets', 'project assets answer has the wrong shape', {keys: isObj(raw) ? Object.keys(raw) : typeof raw});
    return null;
  }
  const categories: AssetCategoryView[] = [];
  let dropped = 0;
  let notListed = 0;
  for (const c of raw.categories as unknown[]) {
    if (!isObj(c) || typeof c.id !== 'string' || typeof c.label !== 'string' || !Array.isArray(c.items)) {
      dropped++;
      continue;
    }
    const items: ProjectAsset[] = [];
    for (const it of c.items as unknown[]) {
      if (!isObj(it) || typeof it.id !== 'string' || typeof it.state !== 'string') {
        dropped++;
        continue;
      }
      const a = it as unknown as ProjectAsset;
      if (!LISTED.has(a.state)) {
        notListed++;
        continue;
      }
      items.push({...a, category: c.id});
    }
    categories.push({id: c.id, label: c.label, source: 'project', count: items.length, items});
  }
  if (dropped) clog('warn', 'assets', 'project assets answer had malformed entries; left them out', {projectId: raw.projectId, dropped});
  clog('debug', 'assets', 'project assets adapted', {projectId: raw.projectId, categories: categories.length, items: categories.reduce((n, c) => n + c.count, 0), notListed});
  return {projectId: raw.projectId, categories};
}

/**
 * The sections the tab shows: the three default categories (the server's order when it names all
 * three), then any further category the server sends, in its order. A default the server leaves
 * out is shown empty, so the frame always has its sections.
 */
export function assetSections(view: ProjectAssetsView | null): AssetCategoryView[] {
  const got = view?.categories ?? [];
  const at = new Map(got.map((c, i) => [c.id, i]));
  const defaults = DEFAULT_ASSET_CATEGORIES.map((d) => got[at.get(d.id) ?? -1] ?? {id: d.id, label: d.label, source: 'project' as const, count: 0, items: []});
  if (DEFAULT_ASSET_CATEGORIES.every((d) => at.has(d.id))) defaults.sort((a, b) => (at.get(a.id) ?? 0) - (at.get(b.id) ?? 0));
  const known = new Set(DEFAULT_ASSET_CATEGORIES.map((d) => d.id));
  return [...defaults, ...got.filter((c) => !known.has(c.id))];
}

export const findProjectAsset = (view: ProjectAssetsView | null, sel: ProjectAssetSel | null): ProjectAsset | null =>
  (sel && view?.categories.find((c) => c.id === sel.category)?.items.find((a) => a.id === sel.id)) || null;

const STATE_MARK: Record<AssetVerseState, string> = {pending: 'New', ahead: 'Changed', blocked: 'Stays here', added: 'Saved'};

/** The short mark on a row: what the asset is to the Channelverse. */
export const assetStateMark = (state: AssetVerseState): string => STATE_MARK[state] ?? state;

/** The full sentence behind the mark. */
export function assetStateText(a: Pick<ProjectAsset, 'state' | 'behind' | 'reason'>): string {
  const base =
    a.state === 'pending'
      ? 'Goes to the Channelverse on Save'
      : a.state === 'ahead'
        ? 'Changed here; Save updates the Channelverse'
        : a.state === 'blocked'
          ? `Stays in this project: ${a.reason?.trim() || 'no reason was given'}`
          : 'In the Channelverse';
  return a.behind ? `${base} · newer version there` : base;
}

const unknownStacks = new Set<string>();
/** A stack's name from the stack registry; the id itself for a stack this page does not know. */
export function assetStackName(id: string): string {
  const spec = (STACKS as Partial<Record<string, {label: string}>>)[id];
  if (spec) return spec.label;
  if (!unknownStacks.has(id)) {
    unknownStacks.add(id);
    clog('warn', 'assets', 'project asset names a stack this page does not know; showing its id', {stack: id});
  }
  return id;
}

/** What an empty category says: true whether nothing was made or all of it is saved already. */
export const emptyCategoryText = (label: string): string => `No new or changed ${label.toLowerCase()}. Saved ones are on the Channelverse tab.`;

export const createProjectAssetSlice: Slice<ProjectAssetSlice> = (set, get, api) => {
  /** Bumped by every load and every announced list, so an older answer never wins. */
  let loadSeq = 0;
  let reloadTimer: ReturnType<typeof setTimeout> | null = null;
  const cancelReload = () => {
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = null;
  };

  /** Puts a new list in place, keeping the selection only while its asset is still listed. */
  const apply = (view: ProjectAssetsView, why: string) => {
    const sel = get().projectAssetSel;
    const keep = sel && findProjectAsset(view, sel) ? sel : null;
    if (sel && !keep) clog('debug', 'assets', 'selected project asset is gone; clearing the selection', {asset: sel.id, category: sel.category, why});
    set({projectAssets: view, projectAssetsState: 'ready', projectAssetSel: keep});
  };

  onServerEvent(
    'assets',
    (e, meta) => {
      if (meta.socket !== 'project') return;
      const id = get().view?.project.id;
      if (!id || e.assets.projectId !== id) {
        clog('debug', 'assets', 'assets event for another project ignored', {eventProject: e.assets.projectId, open: id ?? null});
        return;
      }
      const view = adaptProjectAssets(e.assets);
      if (!view) return;
      loadSeq++;
      cancelReload();
      apply(view, 'event');
    },
    'projectAssets',
  );

  api.subscribe((s, prev) => {
    const id = s.view?.project.id;
    if (id !== prev.view?.project.id) {
      // Another project (or none): its list, its selection and any pending reload go.
      loadSeq++;
      cancelReload();
      if (s.projectAssets || s.projectAssetSel || s.projectAssetsState !== 'idle') set({projectAssets: null, projectAssetsState: 'idle', projectAssetSel: null});
      return;
    }
    // Showing a Short or a thumbnail puts the project asset away (every new promo selection
    // counts up `n`; a list update that keeps the shown one leaves it as it is).
    if (s.projectAssetSel && s.assetSel && s.assetSel !== prev.assetSel && s.assetSel.n !== prev.assetSel?.n) {
      clog('debug', 'assets', 'a Short or thumbnail was selected; project asset put away', {asset: s.projectAssetSel.id});
      set({projectAssetSel: null});
    }
    if (s.view !== prev.view && s.tab === 'assets' && id) {
      cancelReload();
      reloadTimer = setTimeout(() => {
        reloadTimer = null;
        if (get().tab === 'assets' && get().view?.project.id === id) void get().loadProjectAssets();
      }, RELOAD_DEBOUNCE_MS);
    }
  });

  return {
    projectAssets: null,
    projectAssetsState: 'idle',
    projectAssetSel: null,

    loadProjectAssets: async () => {
      const id = get().view?.project.id;
      if (!id) {
        clog('debug', 'assets', 'project assets not loaded: no project open');
        return;
      }
      const seq = ++loadSeq;
      cancelReload();
      const shown = get().projectAssets?.projectId === id;
      if (!shown) set({projectAssetsState: 'loading'});
      const t0 = performance.now();
      try {
        const raw = await request<unknown>('GET', `/api/projects/${encodeURIComponent(id)}/assets`);
        if (seq !== loadSeq || get().view?.project.id !== id) {
          clog('debug', 'assets', 'project assets answer dropped: a newer list or another project came first', {projectId: id});
          return;
        }
        const view = adaptProjectAssets(raw);
        if (!view) throw new Error('the answer is not a list of assets');
        apply(view, 'load');
        clog('info', 'assets', 'project assets loaded', {projectId: id, categories: view.categories.length, items: view.categories.reduce((n, c) => n + c.count, 0), ms: Math.round(performance.now() - t0)});
      } catch (err) {
        if (seq !== loadSeq || get().view?.project.id !== id) {
          clog('debug', 'assets', 'project assets failure dropped: a newer list or another project came first', {projectId: id, error: errMsg(err)});
          return;
        }
        if (shown) {
          clog('warn', 'assets', 'reloading the project assets failed; keeping the last list', {projectId: id, ms: Math.round(performance.now() - t0)}, err);
          return;
        }
        clog('error', 'assets', 'loading the project assets failed', {projectId: id, ms: Math.round(performance.now() - t0)}, err);
        set({projectAssetsState: 'failed'});
      }
    },

    selectProjectAsset: (sel) => {
      if (sel && !findProjectAsset(get().projectAssets, sel)) {
        clog('warn', 'assets', 'asked to show a project asset that is not listed', {asset: sel.id, category: sel.category});
        return;
      }
      set(sel ? {projectAssetSel: {category: sel.category, id: sel.id}, comment: null} : {projectAssetSel: null});
      clog('debug', 'assets', sel ? 'project asset selected' : 'project asset deselected', sel ? {asset: sel.id, category: sel.category} : {});
    },
  };
};
