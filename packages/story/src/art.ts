// What a story asset file imports: the two asset definitions, the pen's types, the shape builders,
// colour and seeded-random helpers, and the colours of the channel's style. Art code draws with
// these and nothing else, which is what keeps every card in the channel's look.
//
// Loading this module registers the style as the look, so colour helpers work in an asset file
// whichever module is loaded first.

import './style';

export {defineArt, defineRig, type Art, type BaseParams, type Rig, type Tick, type Viseme} from './engine/types';
export type {LineOpts, PieceOpts, Pen, TextOpts} from './engine/pen';
export {S, Shape, type Box, type Pt} from './engine/shape';
export {alpha, hex, hsl, mix, rgb, shade} from './engine/color';
export {fbm2, hash, noise1, noise2, rand, randRange, rng} from './engine/rand';
export {EASE, Track} from './engine/anim';
export {C, F, P} from './style';
