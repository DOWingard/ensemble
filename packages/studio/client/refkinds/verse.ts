// The Channelverse's reference kinds: an entry as a whole, a point or a region of its page. A chip
// of one shows the entry's id; clicking it opens the entry on the Channelverse tab.
import type {VerseRef} from '../../shared/types';
import {clog} from '../log';
import type {StudioState} from '../store';
import {registerRefKind, type RefCtx} from './registry';

declare module './registry' {
  interface RefKindOwners {
    member: true;
    'member-point': true;
    'member-region': true;
  }
}

/** True while the entry is in the Channelverse with its files (and while that cannot be known
 * yet: the Channelverse is not loaded). */
const entryExists = (id: string, {state}: RefCtx): boolean => {
  if (!state.verse) return true;
  const card = state.verse.cards.find((c) => c.id === id);
  return !!card && !card.missing;
};

/** Opens the entry a reference names on the Channelverse tab, on the page the reference was made on. */
export const jumpToVerseRef = (ref: VerseRef, state: StudioState): void => {
  const id = ref.member;
  const card = state.verse?.cards.find((c) => c.id === id);
  if (state.verse && (!card || card.missing)) {
    clog('warn', 'chat.ref', 'reference names an entry the Channelverse no longer has', {kind: ref.kind, id});
    state.pushToast('warn', `${id} is no longer in the Channelverse.`);
    return;
  }
  state.setTab('verse');
  const variant = ref.kind === 'member' ? card?.pages[0]?.variant : ref.variant;
  if (variant && (!card || card.pages.some((p) => p.variant === variant))) state.selectVerse({id, variant});
  else if (card?.pages[0]) state.selectVerse({id, variant: card.pages[0].variant});
  clog('debug', 'chat.ref', 'jumped to a Channelverse entry', {kind: ref.kind, id, variant: variant ?? null});
};

const WHERE = 'Click to show it in the Channelverse tab';
const GONE = 'This entry is no longer in the Channelverse';
/** " (3D)" for a reference made on an entry's 3D page. */
const onVariant = (variant: string) => (variant === '3d' ? ' (3D)' : '');

registerRefKind({
  kind: 'member',
  name: 'Channelverse entry',
  chipClass: 'scene',
  icon: () => 'scene',
  key: (r) => `member:${r.member}`,
  label: (r) => `@${r.member}`,
  hits: () => [],
  exists: (r, ctx) => entryExists(r.member, ctx),
  where: WHERE,
  gone: GONE,
  placeholder: (r) => `What should change in ${r.member}?`,
  jump: jumpToVerseRef,
});

registerRefKind({
  kind: 'member-point',
  name: 'Channelverse spot',
  chipClass: 'point',
  icon: () => 'point',
  key: (r) => `member-point:${r.member}:${r.variant}:${r.frame}:${r.x},${r.y}`,
  label: (r) => `@${r.member}${onVariant(r.variant)} spot`,
  hits: (r) => r.hits,
  exists: (r, ctx) => entryExists(r.member, ctx),
  where: WHERE,
  gone: GONE,
  placeholder: () => 'What about this spot?',
  jump: jumpToVerseRef,
});

registerRefKind({
  kind: 'member-region',
  name: 'Channelverse region',
  chipClass: 'region',
  icon: () => 'region',
  key: (r) => `member-region:${r.member}:${r.variant}:${r.frame}:${r.bbox.x},${r.bbox.y},${r.bbox.w},${r.bbox.h}:${r.polygon.length}`,
  label: (r) => `@${r.member}${onVariant(r.variant)} region`,
  hits: (r) => r.hits,
  exists: (r, ctx) => entryExists(r.member, ctx),
  where: WHERE,
  gone: GONE,
  placeholder: () => 'What about this area?',
  jump: jumpToVerseRef,
});
