// Where a menu goes: beside the pointer when it fits, flipped to the other side when it does not,
// and always inside the window with a small margin. Pure: sizes in, coordinates out.

/** Space kept between a menu and the window edge, px. */
export const MENU_MARGIN = 8;

type Size = {w: number; h: number};

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Top-left corner and the height limit of a menu opened at `anchor` (the list scrolls inside). */
export function placeMenu(anchor: {x: number; y: number}, size: Size, viewport: Size): {x: number; y: number; maxHeight: number} {
  const m = MENU_MARGIN;
  const fx = anchor.x + size.w + m <= viewport.w ? anchor.x : Math.max(m, anchor.x - size.w);
  const fy = anchor.y + size.h + m <= viewport.h ? anchor.y : Math.max(m, anchor.y - size.h);
  return {
    x: clamp(fx, m, Math.max(m, viewport.w - size.w - m)),
    y: clamp(fy, m, Math.max(m, viewport.h - size.h - m)),
    maxHeight: Math.max(0, viewport.h - 2 * m),
  };
}

/** Top-left corner of a submenu opened from the item with rectangle `item`: to its right when it
 * fits, else to its left, its first item level with the opener. */
export function placeSubmenu(item: {left: number; right: number; top: number}, size: Size, viewport: Size): {x: number; y: number} {
  const m = MENU_MARGIN;
  const x = item.right - 2 + size.w + m <= viewport.w ? item.right - 2 : Math.max(m, item.left + 2 - size.w);
  const y = clamp(item.top - 4, m, Math.max(m, viewport.h - size.h - m));
  return {x, y};
}
