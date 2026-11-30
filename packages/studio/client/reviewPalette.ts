// The palette a treatment may name, with the display swatch of each colour. Kept apart from
// review.ts because the swatches come from the style the page was started with, which only exists
// in the page: everything else in review.ts stays importable without it.
import style from 'channel-style';
import type {PaletteColorName} from '../shared/types';

/** The palette names a treatment may use. */
const PALETTE_ORDER: PaletteColorName[] = ['orange.primary', 'orange.tint', 'purple.primary', 'purple.tint', 'green.primary', 'green.tint', 'text'];
type StyleColours = {color: {neutrals: {text: string}; families: Record<string, Record<string, string>>}};
/** Their display swatches, taken from the style the page was started with. */
export const PALETTE_SWATCH = Object.fromEntries(
  PALETTE_ORDER.map((name) => {
    const {neutrals, families} = (style as StyleColours).color;
    const [family, shade] = name.split('.');
    return [name, name === 'text' ? neutrals.text : (families[family]?.[shade] ?? 'transparent')];
  }),
) as Record<PaletteColorName, string>;
export const PALETTE_NAMES = PALETTE_ORDER;
