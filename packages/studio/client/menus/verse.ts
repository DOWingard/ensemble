// Menu items of the Channelverse: on a card of its tab, on the page of an opened entry, and on a
// row of the Assets tab's project assets, whose items depend on how that asset stands to the
// Channelverse.
import type {Ref, VerseCard} from '../../shared/types';
import {pageBusy} from '../components/Verse/verseUtils';
import {MENU_ORDER, registerMenu, type MenuEntry, type MenuItem} from '../menu/registry';
import {useStudio, type StudioState} from '../store';
import {findProjectAsset} from '../store/projectAssets';
import {jobActive} from '../store/verse';

declare module '../menu/registry' {
  interface MenuTargets {
    /** A card of the Channelverse tab. */
    'verse-card': {id: string};
    /** The page of an opened entry; `point` is the spot under the pointer when the page is one
     * a spot can be commented on. */
    'verse-stage': {id: string; point?: Extract<Ref, {kind: 'member-point'}>};
  }
}

const cardOf = (s: StudioState, id: string): VerseCard | undefined => s.verse?.cards.find((c) => c.id === id);
const member = (id: string): Ref => ({kind: 'member', member: id});

/** Attaches the entry to the conversation of the Channelverse tab (the composer's references
 * belong to the chat of the tab they were attached on). */
const attachItem = (id: string, label: string): MenuItem => ({
  id: 'attach',
  label,
  run: () => {
    if (useStudio.getState().tab !== 'verse') useStudio.getState().setTab('verse');
    useStudio.getState().attachRef(member(id));
  },
});

registerMenu(
  'verse-card',
  ({target, state}) => {
    const card = cardOf(state, target.id);
    if (!card) return [];
    const page = card.pages[0];
    const busy = !!page && card.pages.some((p) => pageBusy(p, state.verseProject));
    const building = jobActive(state.verseBuild);
    const entries: MenuEntry[] = [
      {id: 'open', label: 'Open', disabled: !page, disabledReason: 'It has no page: its files are gone', run: () => page && state.selectVerse({id: card.id, variant: page.variant})},
      attachItem(card.id, 'Attach to chat'),
      {
        id: 'still',
        label: 'Render still again',
        disabled: !page || busy,
        disabledReason: !page ? 'It has no page: its files are gone' : 'Its page is being rendered or edited',
        run: () => page && state.renderVerseStill(page.sceneId),
      },
    ];
    const view = state.view;
    entries.push({kind: 'separator'}, {
      id: 'use',
      label: view ? `Copy into ${view.project.name}` : 'Copy into the open project',
      disabled: !view || card.status !== 'active' || !!card.missing || building,
      disabledReason: !view ? 'Open a project to copy it into' : card.missing ? 'Its files are gone' : building ? 'The Channelverse is being built' : 'A retired entry is not copied into videos',
      run: () => state.useVerseEntry(card.id),
    });
    entries.push({kind: 'separator'}, {
      id: 'status',
      label: card.status === 'retired' ? 'Make active' : 'Retire',
      disabled: building,
      disabledReason: 'The Channelverse is being built',
      run: () => void state.patchVerse(card.id, {status: card.status === 'retired' ? 'active' : 'retired'}),
    });
    return entries;
  },
  {id: 'verse.card', order: MENU_ORDER.navigate},
);

registerMenu(
  'verse-stage',
  ({target, anchor, state}) => {
    const items: MenuItem[] = [];
    const {point} = target;
    if (point) items.push({id: 'spot', label: 'Comment on this spot', run: () => state.openComment(point, anchor)});
    items.push({id: 'whole', label: `Comment on ${target.id}`, run: () => state.openComment(member(target.id), anchor)}, attachItem(target.id, `Attach ${target.id} to the chat`));
    return items;
  },
  {id: 'verse.stage', order: MENU_ORDER.comment},
);

registerMenu(
  'project-asset',
  ({target, state}) => {
    const asset = findProjectAsset(state.projectAssets, target);
    if (!asset) return [];
    const there = cardOf(state, asset.id);
    const items: MenuItem[] = [];
    // What the Channelverse holds under this id, when it holds it (a changed or blocked copy of one
    // of its entries, or one this project took).
    if (there || asset.origin === 'verse') {
      items.push({
        id: 'show',
        label: 'Show in the Channelverse',
        run: () => {
          state.setTab('verse');
          const page = there?.pages[0];
          if (page) state.selectVerse({id: asset.id, variant: page.variant});
        },
      });
    }
    if (asset.state === 'blocked') {
      items.push({id: 'save', label: 'Add to the Channelverse', disabled: true, disabledReason: `It stays in this project: ${asset.reason?.trim() || 'no reason was given'}`, run: () => undefined});
    } else if (asset.state === 'pending' || asset.state === 'ahead') {
      const building = state.view?.project.build.state === 'running';
      items.push({
        id: 'save',
        label: asset.state === 'pending' ? 'Save to add it to the Channelverse' : 'Save to update the Channelverse',
        disabled: !state.view || building,
        disabledReason: building ? 'The build is still running; its assets go to the Channelverse once it has finished' : 'No project open',
        run: () => state.saveProject(),
      });
    }
    return items;
  },
  {id: 'verse.project-asset', order: MENU_ORDER.navigate},
);
