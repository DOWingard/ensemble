// Client state (zustand). The server is the source of truth for the project; this store mirrors
// the latest ProjectView and holds UI state (selection, tool, open overlays, chat).
//
// The state is cut into slices, one file each in this folder; this module composes them into the
// one store and is what the rest of the client imports. Every part of the application that keeps
// state has its slice file here, and all of them are composed below, so a slice changes in its own
// file without touching this one.
import {create} from 'zustand';
import {createChannelSlice} from './channel';
import {createChatSlice} from './chat';
import {createDialogSlice} from './dialogs';
import {createEditSlice} from './edits';
import {createEpisodesSlice} from './episodes';
import {createFoldersSlice} from './folders';
import {createMasteringSlice} from './mastering';
import {createProjectSlice} from './project';
import {createProjectAssetSlice} from './projectAssets';
import {createPromoSlice} from './promo';
import {createReviewSlice} from './review';
import {createRevoiceSlice} from './revoice';
import {createSelectionSlice} from './selection';
import {createSoundSlice} from './sound';
import {createTabSlice} from './tabs';
import {createToastSlice} from './toasts';
import type {StudioState} from './types';
import {createVerseSlice} from './verse';

export * from './types';
export * from './helpers';
export {chatOf, chatProjectOf, chatTarget, registerChatScope} from './chat';
export type {ChatLabels, ChatScope} from './chat';

/** The keys each slice contributed, by slice name, recorded while the store is composed: two
 * slices that define the same key would silently overwrite each other. */
export const sliceKeys: Record<string, string[]> = {};
const keyed = <T extends object>(name: string, slice: T): T => {
  sliceKeys[name] = Object.keys(slice);
  return slice;
};

// One spread per slice, in the order of the StudioState type.
export const useStudio = create<StudioState>()((...a) => ({
  ...keyed('project', createProjectSlice(...a)),
  ...keyed('dialogs', createDialogSlice(...a)),
  ...keyed('review', createReviewSlice(...a)),
  ...keyed('tabs', createTabSlice(...a)),
  ...keyed('selection', createSelectionSlice(...a)),
  ...keyed('promo', createPromoSlice(...a)),
  ...keyed('projectAssets', createProjectAssetSlice(...a)),
  ...keyed('chat', createChatSlice(...a)),
  ...keyed('edits', createEditSlice(...a)),
  ...keyed('toasts', createToastSlice(...a)),
  ...keyed('verse', createVerseSlice(...a)),
  ...keyed('episodes', createEpisodesSlice(...a)),
  ...keyed('mastering', createMasteringSlice(...a)),
  ...keyed('sound', createSoundSlice(...a)),
  ...keyed('revoice', createRevoiceSlice(...a)),
  ...keyed('channel', createChannelSlice(...a)),
  ...keyed('folders', createFoldersSlice(...a)),
}));
