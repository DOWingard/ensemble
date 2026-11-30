// The bridge from the channel's style file to the story engine. This is the only module of the
// package that imports the style; everything else reads the look through `look()`.

import style from 'channel-style';
import {look, lookFrom, setLookSource} from './engine/look';

// The look is registered here and built on first use. A style without a valid `story` group then
// fails where a scene first draws (inside React render, on the scene's own error path) instead of
// while a bundle's modules load, which would take down every scene of that bundle. Only the story
// group is handed over: the look depends on nothing else of the style.
setLookSource(() => lookFrom({story: style.story}));

/**
 * The colours a channel draws its art from: the swatches, the default ink and the face colours.
 * Values are read from the validated look when they are used, so reading one at the top of an
 * asset file fails with the style's own message when the style has no usable `story` group.
 */
export const P = {
  get swatches(): readonly string[] {
    return look().swatches;
  },
  get ink(): string {
    return look().ink;
  },
  get face(): Readonly<{ink: string; white: string; mouth: string; teeth: string; tongue: string; blush: string}> {
    return look().face;
  },
};

/** The style's neutral colours (canvas, text, rules). */
export const C = style.color.neutrals;
/** The style's colour families, each with its primary, tint and deep tone. */
export const F = style.color.families;
