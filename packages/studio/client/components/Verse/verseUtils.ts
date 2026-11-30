// What the Channelverse tab's cards, its opened entry, its build strip and its menus all need to
// say about an entry or the build job. Pure: no store, no page.
import {VERSE_CATEGORIES, memberPageId, type CastKind, type KernelJobView, type ProjectView, type ReviewView, type VerseCard, type VerseCategory, type VersePage, type VerseView} from '../../../shared/types';

export const KIND_LABEL: Record<CastKind, string> = {figure: 'Figure', crowd: 'Crowd', prop: 'Prop', set: 'Set', object3d: '3D object'};
export const CAST_KIND_LIST: readonly CastKind[] = ['figure', 'crowd', 'prop', 'set', 'object3d'];
/** The most a description may hold (the server refuses more). */
export const DESCRIPTION_MAX = 300;

const categoriesOf = (view: VerseView | null): readonly VerseCategory[] => view?.categories ?? VERSE_CATEGORIES;

/** "Characters": the label of a category; the id itself for one this page does not know. */
export const categoryLabel = (view: VerseView | null, id: string): string => categoriesOf(view).find((c) => c.id === id)?.label ?? id;
/** "Character": the label of one entry of a category. */
export const categoryOne = (view: VerseView | null, id: string): string => categoriesOf(view).find((c) => c.id === id)?.one ?? id;

/** "Math": a stack's label as the server names it. */
export const stackLabel = (view: VerseView | null, id: string): string => view?.stacks.find((s) => s.id === id)?.label ?? id;
/** The lead stack of the profile's channel, when the server named one. */
export const leadStackOf = (view: VerseView | null): string | null => view?.stacks.find((s) => s.lead)?.id ?? null;
/** Stacks the entries use; the stack filter shows only when there is more than one. */
export const stacksInUse = (view: VerseView | null): string[] => [...new Set((view?.cards ?? []).map((c) => c.stack))].sort();

/** The small tags of a card: what it is, its stack when that is not the profile's own, its
 * variants when it has both, and whether it is retired. */
export const cardTags = (card: VerseCard, view: VerseView | null): string[] => {
  const tags = [categoryOne(view, card.category)];
  const lead = leadStackOf(view);
  if (lead && card.stack !== lead) tags.push(stackLabel(view, card.stack));
  if (card.variants.includes('2d') && card.variants.includes('3d')) tags.push('2D · 3D');
  if (card.status === 'retired') tags.push('retired');
  return tags;
};

/** "in 3 videos", "in 1 video", "not used yet". */
export const usesText = (c: Pick<VerseCard, 'uses'>): string => (c.uses.length ? `in ${c.uses.length} video${c.uses.length === 1 ? '' : 's'}` : 'not used yet');

/** Where an entry came from: "from the sheet", "made here", "from <video>". */
export const originText = (c: Pick<VerseCard, 'createdIn' | 'uses'>): string =>
  c.createdIn === 'kernel' ? 'from the sheet' : c.createdIn === 'verse' ? 'made here' : `from ${c.uses.find((u) => u.projectId === c.createdIn)?.name ?? c.createdIn}`;

/** The closing line of an entry's versions. */
export const originLine = (c: Pick<VerseCard, 'createdIn' | 'uses'>): string =>
  c.createdIn === 'kernel' ? 'Built from the sheet.' : c.createdIn === 'verse' ? 'Made here.' : `First made in ${c.uses.find((u) => u.projectId === c.createdIn)?.name ?? c.createdIn}.`;

/** What variant a page shows, as the switch names it. */
export const variantLabel = (variant: string): string => variant.toUpperCase();

/** The newest still of a page: the one just rendered if there is one, else the one on disk. */
export const stillOf = (page: VersePage, project: ProjectView | null): string | null => project?.runtime[page.sceneId]?.thumbUrl ?? page.stillUrl;

export const pageBusy = (page: VersePage, project: ProjectView | null): boolean => {
  const status = project?.runtime[page.sceneId]?.status;
  return status === 'queued' || status === 'rendering' || status === 'editing';
};

/** Why a page has no still, when its last render failed. */
export const pageError = (page: VersePage, project: ProjectView | null): string | null => {
  const rt = project?.runtime[page.sceneId];
  return rt?.status === 'error' ? (rt.error ?? 'The page could not be rendered.') : null;
};

/** A spot or a region can be commented on where the page is the entry alone, drawn as itself
 * (a cast member's page); a place's page is commented on as a whole. */
export const pointable = (card: Pick<VerseCard, 'id'>, page: VersePage | undefined): boolean => !!page && page.sceneId === memberPageId(card.id, page.variant);

/** Whether the open project holds the entry: at its last save, or in the treatment of its build. */
export const inProject = (c: Pick<VerseCard, 'id' | 'uses'>, view: ProjectView | null, review: ReviewView | null): boolean => {
  if (!view) return false;
  if (c.uses.some((u) => u.projectId === view.project.id)) return true;
  const t = review?.projectId === view.project.id ? review.treatment : null;
  if (!t) return false;
  return t.cast.some((m) => m.from?.id === c.id) || (t.world.places ?? []).some((p) => p.from?.id === c.id);
};

export const shortVersion = (v: string) => v.slice(0, 8);

export const fmtWhen = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, {year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'});
};

// ---------------------------------------------------------------- episodes, in words

/** "0:38", "12:05", "1:02:09": the length of a video. */
export const fmtDuration = (seconds: number): string => {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
};

/** "640 KB", "11.2 MB", "1.4 GB": the size of a file. */
export const fmtBytes = (bytes: number): string => {
  const mb = bytes / (1024 * 1024);
  if (mb < 1) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (mb < 1024) return `${mb < 100 ? mb.toFixed(1) : Math.round(mb)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
};

/** "3 Channelverse entries", "1 Channelverse entry", "no Channelverse entries": how many a video uses. */
export const linksText = (n: number): string => (n === 0 ? 'no Channelverse entries' : `${n} Channelverse ${n === 1 ? 'entry' : 'entries'}`);

// ---------------------------------------------------------------- the build job, in words

/** stop: the job works. resume: it stopped before the end. retry: it ended with failed entries.
 * again: it failed as a whole. */
export type BuildAction = 'stop' | 'resume' | 'retry' | 'again';
export const BUILD_ACTION_LABEL: Record<BuildAction, string> = {stop: 'Stop', resume: 'Resume', retry: 'Retry failed', again: 'Try again'};

/** Which entry a running job is at, counting from one. */
const position = (job: KernelJobView): number => {
  const i = job.current ? job.entries.findIndex((e) => e.id === job.current) : -1;
  return Math.min(job.total, i >= 0 ? i + 1 : job.done + job.failed + 1);
};

/** The build strip's line and its one action, as the Channelverse tab shows them. */
export const buildText = (job: KernelJobView): {text: string; action: BuildAction | null} => {
  const {done: d, total: t, failed: f} = job;
  switch (job.state) {
    case 'planning':
      return {text: 'Reading the sheet…', action: 'stop'};
    case 'running':
      return {text: `Building ${job.current ?? 'the next entry'} (${position(job)} of ${t})…`, action: 'stop'};
    case 'done': {
      if (t === 0) return {text: 'The sheet names nothing to build. Name recurring characters, props or places in the sheet, or ask the agent on the right.', action: null};
      if (f === 0) return {text: `${t} built from the sheet.`, action: null};
      const ids = job.entries.filter((e) => e.state === 'failed').map((e) => e.id);
      return {text: `${d} of ${t} built; ${f} failed (${ids.join(', ')}).`, action: 'retry'};
    }
    case 'cancelled':
      return {text: `Build stopped: ${d} of ${t} built.`, action: 'resume'};
    case 'interrupted':
      return {text: `Build interrupted: ${d} of ${t} built.`, action: 'resume'};
    case 'failed':
      return {text: `Build failed: ${job.error ?? 'no reason was given'}`, action: 'again'};
  }
};
