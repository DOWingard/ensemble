// Where a right-click menu or comment card opens: at the pointer, or, when the menu was opened
// from the keyboard (Menu key, Shift+F10: the event has no pointer position), beside the element.
import type {MenuAnchor} from './registry';

export const contextAnchor = (e: {clientX: number; clientY: number; currentTarget: Element}): MenuAnchor => {
  if (e.clientX === 0 && e.clientY === 0) {
    const r = e.currentTarget.getBoundingClientRect();
    return {x: Math.round(r.left + Math.min(r.width - 8, 48)), y: Math.round(r.top + r.height / 2)};
  }
  return {x: e.clientX, y: e.clientY};
};
