// The Assets tab's list: what a project made that the Channelverse does not hold. Characters,
// props and sets that get there with the next Save (pending), that the project changed since it
// took or gave them (ahead), or that cannot get there, with the reason (blocked). What the
// Channelverse already holds unchanged is not listed: it is shown in the Channelverse tab.
//
// The list is what a Save would do, asked without doing it: the same candidates and the same plan
// as the write-back, against the Channelverse as it is now. Nothing is written here.
import type express from 'express';
import {VERSE_CATEGORIES, VERSE_ID, type AssetVerseState, type ProjectAsset, type ProjectAssetsView, type SceneId} from '../../shared/types';
import {isKernelScene} from '../../shared/kernel';
import {closureOf, diskTree, type Tree} from '../build/closure';
import {listKernelSheets} from '../build/kernel';
import {CONFIG} from '../config';
import {broadcast, clientCount, openProjects} from '../hub';
import {log} from '../log';
import {projectDir} from '../projects/store';
import {listSceneIds} from '../render/sources';
import type {RouteKit} from '../routeKit';
import {adapterFor} from './adapters';
import {readRegistry, verseTree} from './registry';
import {planWriteBack, projectCandidates, readBase, type PlanItem, type Verdict} from './writeback';

/** Changes that arrive in a burst (an agent's edits, a build stage) are sent as one list. */
export const ASSETS_DEBOUNCE_MS = 300;

/** Collaborators of the event, replaceable in tests: no test opens a socket. */
export const assetDeps = {
  /** Whether a page of the project is open; the list is not computed for nobody. */
  watched: (projectId: string): boolean => clientCount(projectId) > 0,
  send: (projectId: string, assets: ProjectAssetsView): void => broadcast(projectId, {type: 'assets', assets}),
  /** The projects with a page open, the Channelverse aside. */
  open: (): string[] => openProjects().filter((id) => id !== VERSE_ID),
};

/** What a Save would do with an asset, as the tab names it; null for what is not listed. */
const STATE: Record<Verdict, AssetVerseState | null> = {add: 'pending', update: 'ahead', skipped: 'blocked', none: null};

/**
 * The files each scene of a project draws from, by scene id: its own file and every project file
 * it reaches through imports. Each file is parsed once, however many scenes import it. `ids`: the
 * scenes asked about (every scene of the project when left out).
 */
export const sceneReach = (dir: string, tree: Tree, ids: readonly SceneId[] = listSceneIds(dir)): Map<SceneId, ReadonlySet<string>> => {
  const direct = new Map<string, string[]>();
  const importsOf = (file: string): string[] => {
    let out = direct.get(file);
    if (!out) {
      const found: string[] = [];
      // The closure walk asks about every project file a file imports before following it:
      // answering no keeps the walk to that one file, and leaves the list of what it imports.
      closureOf(tree, [file], (_from, to) => (found.push(to), false));
      direct.set(file, (out = found));
    }
    return out;
  };
  const reach = new Map<SceneId, ReadonlySet<string>>();
  for (const id of ids) {
    const seen = new Set<string>();
    const stack = [`scenes/${id}.tsx`];
    while (stack.length) {
      const file = stack.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      stack.push(...importsOf(file));
    }
    reach.set(id, seen);
  }
  return reach;
};

/** The rendered pages of the project's cast sheet, in display order, as URLs. Empty when none is
 * rendered yet or they cannot be listed: an asset then shows no picture. */
const sheetUrls = (projectId: string, dir: string): {id: SceneId; url: string}[] => {
  try {
    return listKernelSheets(dir).map((s) => ({id: s.id, url: `/api/projects/${encodeURIComponent(projectId)}/kernel-sheets/${encodeURIComponent(s.id)}?v=${Math.round(s.mtimeMs)}`}));
  } catch (e) {
    log('warn', 'assets', 'the rendered pages of the cast sheet could not be listed; assets show no picture', {projectId}, e);
    return [];
  }
};

const assetOf = (item: PlanItem, state: AssetVerseState, origin: ProjectAsset['origin'], roots: string[], reach: Map<SceneId, ReadonlySet<string>>, sheets: {id: SceneId; url: string}[]): ProjectAsset => {
  const c = item.candidate;
  const uses = (id: SceneId) => {
    const files = reach.get(id);
    return !!files && roots.some((f) => files.has(f));
  };
  return {
    id: c.id,
    category: c.category,
    stack: c.stack,
    form: c.form,
    ...(c.kind ? {kind: c.kind} : {}),
    variants: c.variants,
    description: c.description,
    files: c.closure.files.map((f) => f.path),
    version: c.closure.version,
    origin,
    state,
    // A Save would replace a version the Channelverse got from elsewhere since this project took it.
    behind: item.replaced,
    reason: state === 'blocked' ? item.reason : null,
    // The project has no picture of one asset alone: the page of its cast sheet that shows it.
    stillUrl: sheets.find((s) => uses(s.id))?.url ?? null,
    scenes: [...reach.keys()].filter((id) => !isKernelScene(id) && uses(id)),
  };
};

/**
 * What the project made that the Channelverse does not hold, by category (every category is
 * there, empty or not). Reads the project and the Channelverse; writes nothing. Throws when
 * either cannot be read (an unusable registry, a file that cannot be opened).
 */
export const projectAssets = async (projectId: string): Promise<ProjectAssetsView> => {
  const categories = () => VERSE_CATEGORIES.map((c) => ({id: c.id, label: c.label, source: 'project' as const, count: 0, items: [] as ProjectAsset[]}));
  // The Channelverse is not a video: what it holds is its entries, not assets on their way to it.
  if (projectId === VERSE_ID) return {projectId, categories: categories()};
  const t0 = performance.now();
  const dir = projectDir(projectId);
  const tree = diskTree(dir);
  const candidates = projectCandidates(dir);
  const base = readBase(dir);
  const items = planWriteBack(candidates, verseTree(CONFIG.verseDir, readRegistry(CONFIG.verseDir)), base);
  const listed = items.filter((it) => STATE[it.verdict] !== null);
  // Which scenes use what is only asked when something is listed: most saved projects list nothing.
  const reach = listed.length ? sceneReach(dir, tree) : new Map<SceneId, ReadonlySet<string>>();
  const sheets = listed.length ? sheetUrls(projectId, dir) : [];
  const reused = new Set(base.reused);
  const out = categories();
  for (const it of listed) {
    const c = it.candidate;
    const a = adapterFor(c.stack);
    const cat = out.find((x) => x.id === c.category);
    if (!a || !cat) {
      log('warn', 'assets', 'an asset of a stack or category the Channelverse does not know is left out of the list', {projectId, id: c.id, stack: c.stack, category: c.category});
      continue;
    }
    cat.items.push(assetOf(it, STATE[it.verdict]!, reused.has(c.id) ? 'verse' : 'project', a.filesOf(c), reach, sheets));
    cat.count = cat.items.length;
  }
  log('debug', 'assets', 'view computed', {projectId, candidates: candidates.length, counts: Object.fromEntries(out.map((c) => [c.id, c.count])), states: listed.map((it) => `${it.candidate.id}:${STATE[it.verdict]}`), ms: Math.round(performance.now() - t0)});
  return {projectId, categories: out};
};

const timers = new Map<string, NodeJS.Timeout>();
const sending = new Map<string, Promise<void>>();

const sendNow = async (projectId: string): Promise<void> => {
  if (!assetDeps.watched(projectId)) return;
  try {
    assetDeps.send(projectId, await projectAssets(projectId));
  } catch (e) {
    // The open pages keep the list they have; the next change, or opening the tab, asks again.
    log('error', 'assets', 'view failed; the open pages keep the list they have', {projectId}, e);
  }
};

/**
 * Tells the project's open pages that its assets may have changed: the list is computed again
 * and sent, once for a burst of calls. Never throws.
 */
export const assetsChanged = (projectId: string): void => {
  if (projectId === VERSE_ID) return;
  const had = timers.get(projectId);
  if (had) clearTimeout(had);
  const timer = setTimeout(() => {
    timers.delete(projectId);
    const run = sendNow(projectId).finally(() => {
      if (sending.get(projectId) === run) sending.delete(projectId);
    });
    sending.set(projectId, run);
  }, ASSETS_DEBOUNCE_MS);
  // A list that is still to be sent never keeps the process alive.
  timer.unref();
  timers.set(projectId, timer);
};

/** The Channelverse changed: what each open project still has to give may have, too. */
export const verseChanged = (): void => {
  try {
    for (const projectId of assetDeps.open()) assetsChanged(projectId);
  } catch (e) {
    log('error', 'assets', 'the open projects could not be told that the Channelverse changed', {}, e);
  }
};

/** Resolves when every list that was due has been sent (tests, shutdown). */
export const assetsSettled = async (): Promise<void> => {
  while (timers.size || sending.size) {
    await Promise.all(sending.values());
    if (timers.size) await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

export function mountAssetRoutes(r: express.Router, kit: RouteKit): void {
  r.get(
    '/projects/:id/assets',
    kit.h('GET /projects/:id/assets', async (req) => {
      const {id} = await kit.existing(req);
      return projectAssets(id);
    }),
  );
}
