// A maker at work: a body, a head that looks and blinks, a mouth that speaks, one arm that lifts.
import {P, S, defineRig, shade, type BaseParams} from '@story/art';
import {brow, eye, mouth} from '@story/kit/face';

export type MakerParams = BaseParams & {arm: number; lean: number};

const SKIN = P.swatches[1];
const APRON = P.swatches[4];
const BODY = S.rrect(-12, -70, 24, 70, 8);
const HEAD = S.circle(0, -88, 15);
const ARM = S.capsule(0, 0, 0, 30, 4, 3);

export const maker = defineRig<MakerParams>({
  id: 'maker',
  desc: 'A maker in an apron who faces right; the near arm lifts. The apron is a rust red, close to #b4532a.',
  w: 60,
  h: 120,
  params: {mouth: 'X', blink: 0, look: [0, 0], arm: 0, lean: 0},
  poses: {doubt: {arm: 20, lean: -4}, point: {arm: 80}},
  draw(g, p, tick) {
    g.part(0, 0, p.lean + g.sway('maker-body') * 0.6, () => {
      g.piece(BODY, APRON, {lift: 0.4});
      g.part(6, -62, -p.arm, () => g.piece(ARM, shade(SKIN, -0.08), {lift: 0.6}));
      g.part(0, -74, tick.hold % 2 ? 0.4 : -0.4, () => {
        g.piece(HEAD, SKIN, {lift: 0.5});
        eye(g, [6, -91], 6, p, {lid: shade(SKIN, -0.12)});
        brow(g, [6, -97], 8, {tilt: p.lean});
        mouth(g, [7, -80], 9, p.mouth);
      });
    });
  },
});
