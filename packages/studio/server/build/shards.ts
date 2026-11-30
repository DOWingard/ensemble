// How the cast stage splits its work. A unit is one component to build: a cast member in one
// dimension, or a place. One writer builds everything up to SHARD_ABOVE units (it finishes well
// inside its session timeout there). Above that, pass A builds the figures and crowds (whose
// proportions fix the look), then pass B builds the rest in parallel shards of at most
// SHARD_MAX_UNITS, each matching what pass A built. Every member is copied into other videos on its
// own, so no file is shared between members. The work is partitioned, never repeated; each shard
// owns its own sheet page so no two writers edit one file.
//
// What the treatment takes from the Channelverse is on disk before any writer runs and is nobody's
// work: a reused place is left out, and a reused member counts only the variants it came without.
// The sheet pages still show the whole cast, so the video's cast can be judged together.
import {castPageId, castPages, CAST_PAGE_SIZE, KERNEL_PLACES_ID} from '../../shared/kernel';
import type {Dimension, Treatment} from '../../shared/types';
import {placesOf} from './places';

export const SHARD_ABOVE = 16;
export const SHARD_MAX_UNITS = 10;

export type SheetPage = {id: string; title: string; members: string[]; note?: string};
/** single: the one writer of a small cast. a: pass A (runs first). b: a pass B shard (parallel). */
export type ShardPass = 'single' | 'a' | 'b';
export type CastShardPlan = {id: string; pass: ShardPass; members: string[]; places: string[]; units: number; pages: SheetPage[]};

const REUSED_NOTE = 'taken from the Channelverse as they are: draw each with its component from shared/cast, which is already there';
const PLACES_NOTE = 'each place from two views side by side: its full extent, and at eye level with a figure standing in it for scale';

export const placesPage = (ids: string[]): SheetPage | null => (ids.length ? {id: KERNEL_PLACES_ID, title: 'Places', members: ids, note: PLACES_NOTE} : null);

/** What the build copied from the Channelverse: each reused member with the variants it came
 * with, and the reused places. */
export type Reused = {members: ReadonlyMap<string, ReadonlySet<Dimension>>; places: ReadonlySet<string>};

/** The variants of a member a writer has to build: all it needs, less what it came with. */
export const variantsToBuild = (id: string, variants: Map<string, Set<Dimension>>, reused?: Reused): Dimension[] => {
  const need = [...(variants.get(id) ?? ['2d' as const])];
  const have = reused?.members.get(id);
  return have ? need.filter((dim) => !have.has(dim)) : need;
};

/** Units of each cast member: one per variant (2D, 3D) to build; at least one for a member built
 * new, none for a reused member that came with all it needs. */
const memberUnits = (t: Treatment, variants: Map<string, Set<Dimension>>, reused?: Reused) =>
  new Map(t.cast.map((c) => [c.id, reused?.members.has(c.id) ? variantsToBuild(c.id, variants, reused).length : Math.max(1, variants.get(c.id)?.size ?? 1)]));

const placesToBuild = (t: Treatment, reused?: Reused) => placesOf(t).filter((p) => !reused?.places.has(p.id)).map((p) => p.id);

export const castUnits = (t: Treatment, variants: Map<string, Set<Dimension>>, reused?: Reused): number =>
  [...memberUnits(t, variants, reused).values()].reduce((a, b) => a + b, 0) + placesToBuild(t, reused).length;

/** The pages of one writer building everything: the cast CAST_PAGE_SIZE to a page, then the
 * places page. */
export const singlePages = (t: Treatment): SheetPage[] => {
  const ids = t.cast.map((c) => c.id);
  const pages = ids.length ? castPages(ids) : [];
  const out: SheetPage[] = pages.map((p, i) => ({...p, title: pages.length === 1 ? 'Cast sheet' : `Cast sheet ${i + 1}/${pages.length}`}));
  const pp = placesPage(placesOf(t).map((p) => p.id));
  return pp ? [...out, pp] : out;
};

/** The shards of this cast: one writer for a small cast, two passes of writers for a large one. */
export const planCastShards = (t: Treatment, variants: Map<string, Set<Dimension>>, reused?: Reused): CastShardPlan[] => {
  const units = memberUnits(t, variants, reused);
  const u = (id: string) => units.get(id) ?? 1;
  // The members with something to build, and the reused ones that only appear on a sheet page.
  const work = t.cast.filter((c) => u(c.id) > 0);
  const shown = t.cast.filter((c) => u(c.id) === 0).map((c) => c.id);
  const places = placesToBuild(t, reused);
  const total = castUnits(t, variants, reused);
  if (total <= SHARD_ABOVE || !work.length) return [{id: 'cast', pass: 'single', members: work.map((c) => c.id), places, units: total, pages: singlePages(t)}];

  const fits = (bin: {members: string[]; units: number}, id: string, cap: number) => bin.units + u(id) <= cap && bin.members.length < CAST_PAGE_SIZE;

  // Pass A: the living things, which set the proportions everything else is drawn against.
  const a = {members: [] as string[], units: 0};
  for (const c of work) if ((c.kind === 'figure' || c.kind === 'crowd') && fits(a, c.id, SHARD_MAX_UNITS)) (a.members.push(c.id), (a.units += u(c.id)));
  if (!a.members.length) (a.members.push(work[0].id), (a.units += u(work[0].id)));

  // Pass B: everything else in cast order, in k balanced bins.
  const rest = work.map((c) => c.id).filter((id) => !a.members.includes(id));
  const restUnits = rest.reduce((s, id) => s + u(id), 0);
  const k = Math.max(Math.ceil(restUnits / SHARD_MAX_UNITS), Math.ceil(rest.length / CAST_PAGE_SIZE));
  const target = k ? Math.ceil(restUnits / k) : 0;
  const bins: {members: string[]; places: string[]; units: number}[] = [];
  for (const id of rest) {
    let bin = bins[bins.length - 1];
    // Fill a bin until it reaches the target (never past the cap), so k bins usually suffice.
    if (!bin || bin.units >= target || !fits(bin, id, SHARD_MAX_UNITS)) bins.push((bin = {members: [], places: [], units: 0}));
    bin.members.push(id);
    bin.units += u(id);
  }
  if (places.length) {
    // One bin holds every place: the places page has a single owner.
    // The emptiest bin with room; on a tie the later one, so the places page stays last.
    const room = bins.filter((b) => b.units + places.length <= SHARD_MAX_UNITS).reduce<(typeof bins)[number] | undefined>((best, b) => (!best || b.units <= best.units ? b : best), undefined);
    const bin = room ?? (bins.push({members: [], places: [], units: 0}), bins[bins.length - 1]);
    bin.places.push(...places);
    bin.units += places.length;
  }

  // The members taken whole from the Channelverse get pages of their own, drawn by pass A: their
  // files are there before it starts.
  const shownPages = castPages(shown);
  const castPageCount = 1 + shownPages.length + bins.filter((b) => b.members.length).length;
  let page = 0;
  const castPage = (members: string[], note?: string): SheetPage[] => {
    if (!members.length) return [];
    const i = page++;
    return [{id: castPageId(i), title: castPageCount === 1 ? 'Cast sheet' : `Cast sheet ${i + 1}/${castPageCount}`, members, ...(note ? {note} : {})}];
  };
  const aPages = [...castPage(a.members), ...shownPages.flatMap((p) => castPage(p.members, REUSED_NOTE))];
  const out: CastShardPlan[] = [{id: 'a', pass: 'a', members: a.members, places: [], units: a.units, pages: aPages}];
  bins.forEach((b, i) => {
    // The places page shows every place, the reused ones with the ones this shard builds.
    const pp = b.places.length ? placesPage(placesOf(t).map((p) => p.id)) : null;
    out.push({id: `b${i + 1}`, pass: 'b', members: b.members, places: b.places, units: b.units, pages: [...castPage(b.members), ...(pp ? [pp] : [])]});
  });
  // Every place is reused: nobody builds one, and the last shard draws their page.
  if (!places.length && placesOf(t).length) out[out.length - 1].pages.push(placesPage(placesOf(t).map((p) => p.id))!);
  return out;
};

/** Same partition (ids, members, places, pages), so finished shards of an earlier run can be kept. */
export const samePartition = (x: CastShardPlan[], y: CastShardPlan[]): boolean =>
  x.length === y.length &&
  x.every((s, i) => s.id === y[i].id && s.pass === y[i].pass && s.members.join() === y[i].members.join() && s.places.join() === y[i].places.join() && s.pages.map((p) => p.id).join() === y[i].pages.map((p) => p.id).join());
