// What a build's planning agents are told about the Channelverse. The director (and the planner of
// a video that draws every scene itself) has no tools to look things up, so the entries it may use
// are written into its prompt as one block: one line per entry, in the words the lookup tools use,
// limited to what the video's stacks and visuals can draw, best matches for the script first, and
// the ids a new thing must not take.
import {VERSE_CATEGORIES, type PlaceExtent2D, type PlaceRect3D, type ProjectVisuals, type StackId, type VerseEntry} from '../../shared/types';
import {log} from '../log';
import type {PinnedVerse} from './pin';
import type {VerseTree} from './registry';
import {searchVerse} from './search';

/** The block never grows past this many characters through its entry lines; what does not fit is
 * counted on one line instead. */
export const INVENTORY_MAX_CHARS = 24000;

const HEADING = '## The Channelverse';
const DIRECTOR_INTRO =
  'These already exist for every video of this profile. Use one whenever the script calls for it: give the cast or place entry its id and "reuse": true, and nothing else about its look. Its ids are taken: a new thing needs another id. Make new only what is not listed.';
const PLANNER_INTRO =
  'These exist for every video of this profile. This video draws every scene itself and takes nothing from here; where the script shows one of them, describe it as listed so it looks the same.';
const EMPTY = `${HEADING}\n\nThe Channelverse is empty: everything this video needs is made new.`;
const NOTHING_FITS = "(nothing here fits this video's stacks)";
/** Variants that are a dimension: a video uses the ones its visuals draw. Any other variant (a
 * story asset's) is drawn whatever the visuals. */
const DIMENSIONS = ['2d', '3d'];

const isPinned = (v: VerseTree | PinnedVerse): v is PinnedVerse => 'taken' in v && v.taken instanceof Set;

/** The variants of an entry a video with these visuals can draw, in the entry's order. */
const usableVariants = (e: VerseEntry, visuals: ProjectVisuals | null): string[] => {
  const drawn = visuals === '2d' ? ['2d'] : visuals === '3d' ? ['3d'] : DIMENSIONS;
  return e.variants.filter((v) => !DIMENSIONS.includes(v) || drawn.includes(v));
};

const categoryRank = (id: string): number => {
  const i = VERSE_CATEGORIES.findIndex((c) => c.id === id);
  return i < 0 ? VERSE_CATEGORIES.length : i;
};

const extentText = (e: VerseEntry): string => {
  const p = e.place!;
  if (p.dimension === '3d') {
    const r = p.extent as PlaceRect3D;
    return `3d ${r.w}×${r.d} m`;
  }
  const r = p.extent as PlaceExtent2D;
  return `2d ${r.x1 - r.x0}×${r.groundY} px`;
};

/** One entry as the agent reads it, with only the variants this video can draw. */
const line = (e: VerseEntry, variants: string[]): string => {
  const one = VERSE_CATEGORIES.find((c) => c.id === e.category)?.one ?? e.category;
  const parts = [e.id, one, e.stack, variants.join(','), e.description || '(no description)'];
  if (e.place) parts.push(`anchors: ${e.place.anchors.map((a) => a.name).join(', ') || 'none'}`, extentText(e));
  if (e.marks?.length) parts.push(`marks: ${e.marks.join(', ')}`);
  if (e.cams?.length) parts.push(`cams: ${e.cams.join(', ')}`);
  return `- ${parts.join(' | ')}`;
};

const cutLine = (n: number) => `(+${n} more entries not listed)`;

/**
 * The Channelverse block of a planning prompt. `verse`: the build's pin (or any Channelverse to
 * read from); null when there is none, which gives ''. `allowed`: the stacks the video may use.
 * `visuals`: what the video draws (null: either dimension). `script`: ranks entries the script
 * mentions first. `role`: the director, who reuses entries by id; or the planner of a video that
 * draws everything itself, who only keeps their look.
 */
export const inventoryBlock = (
  verse: VerseTree | PinnedVerse | null,
  o: {allowed: readonly StackId[]; visuals: ProjectVisuals | null; script: string; role?: 'director' | 'planner'},
): string => {
  if (!verse) return '';
  const role = o.role ?? 'director';
  const entries = verse.registry.entries;
  const taken = [...new Set([...(isPinned(verse) ? verse.taken : []), ...entries.map((e) => e.id)])].sort();
  if (!entries.length && !taken.length) {
    log('debug', 'verse', 'inventory written', {role, entries: 0, listed: 0, chars: EMPTY.length});
    return EMPTY;
  }

  let inactive = 0;
  let byStack = 0;
  let byVisuals = 0;
  const fit: {e: VerseEntry; variants: string[]}[] = [];
  for (const e of entries) {
    // Only what a build may reuse; a retired entry or one whose files are gone keeps its id taken.
    if (e.status !== 'active' || e.missing) {
      inactive++;
      continue;
    }
    if (!o.allowed.includes(e.stack)) {
      byStack++;
      continue;
    }
    const variants = usableVariants(e, o.visuals);
    if (!variants.length) {
      byVisuals++;
      continue;
    }
    fit.push({e, variants});
  }

  const score = new Map(searchVerse(verse.registry, o.script).map((h) => [h.id, h.matched]));
  fit.sort((a, b) => categoryRank(a.e.category) - categoryRank(b.e.category) || (score.get(b.e.id) ?? 0) - (score.get(a.e.id) ?? 0) || (a.e.id < b.e.id ? -1 : a.e.id > b.e.id ? 1 : 0));
  const lines = fit.map((f) => line(f.e, f.variants));

  const head = `${HEADING}\n\n${role === 'planner' ? PLANNER_INTRO : DIRECTOR_INTRO}\n\n`;
  const tail = role === 'director' && taken.length ? `\n\nTaken ids (never use one for something new): ${taken.join(', ')}` : '';
  const total = (shown: string[]) => head.length + shown.join('\n').length + tail.length;

  let shown = lines;
  let cut = 0;
  if (lines.length && total(lines) > INVENTORY_MAX_CHARS) {
    // Lines go in order while the block, with the line that counts the rest, stays within budget.
    const room = INVENTORY_MAX_CHARS - head.length - tail.length - (cutLine(lines.length).length + 1);
    let used = 0;
    let n = 0;
    for (const l of lines) {
      const add = (n ? 1 : 0) + l.length;
      if (used + add > room) break;
      used += add;
      n++;
    }
    cut = lines.length - n;
    shown = [...lines.slice(0, n), cutLine(cut)];
    log('warn', 'verse', 'the Channelverse inventory is over its budget; entries past it are not listed', {role, notListed: cut, listed: n, max: INVENTORY_MAX_CHARS});
  }

  const body = shown.length ? shown.join('\n') : NOTHING_FITS;
  const block = `${head}${body}${tail}`;
  log('debug', 'verse', 'inventory written', {role, entries: entries.length, listed: lines.length - cut, inactive, filteredByStack: byStack, filteredByVisuals: byVisuals, notListed: cut, taken: taken.length, chars: block.length});
  return block;
};
