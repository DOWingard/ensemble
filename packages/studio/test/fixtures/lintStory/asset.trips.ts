// One of everything an asset file must not do. Linted as shared/story/art/lamp.ts.
import {S, defineArt, defineRig} from '@story/art';

const GLASS = 'hsl(48, 90%, 70%)';
const flicker = () => Math['random']() * crypto.getRandomValues(new Uint8Array(1))[0];

export const Lamp = defineRig({
  id: 'lantern',
  desc: '',
  w: 20,
  h: 60,
  params: {glow: 0},
  draw(g) {
    const img = new Image();
    g.piece(S.rect(-6, -60, 12, 60), '#333');
    g.piece(S.circle(0, -50, 8), GLASS);
    void [img, flicker, fetch, localStorage];
  },
});

export const shade = defineArt({id: 'shade', desc: 'a lamp shade', w: 20, h: 12, draw() {}});

export const HEIGHT = 60;

export function lampAt(x: number) {
  return x;
}

export default Lamp;
