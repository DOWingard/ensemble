// Menu items more than one part of the application offers.
import {useStudio, type CommentDraft} from '../store';
import type {Ref} from '../../shared/types';
import type {MenuAnchor, MenuItem} from './registry';

/** "Comment…": opens the comment card on `ref` where the menu was opened. It is `direct`, so a
 * menu with nothing else in it skips straight to the card, as a right click always did. */
export function commentItem(ref: Ref, anchor: MenuAnchor, design?: CommentDraft['design']): MenuItem {
  return {
    id: 'comment',
    label: 'Comment…',
    direct: true,
    run: () => useStudio.getState().openComment(ref, anchor, design),
  };
}
