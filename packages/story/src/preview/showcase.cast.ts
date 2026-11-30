// The two figures of the showcase: a stout stallkeeper and a tall customer. They belong to no
// story; they are here to show what a character of the stack is built from: a silhouette in a few
// large pieces, a shade and a highlight piece on each form, trim, and pen marks on top, with both
// arms and the head jointed. Each stays inside the stack's budget of pieces for a rig: shading
// that needs no shadow of its own is a wash, not a piece.

import {alpha, mix, shade} from '../engine/color';
import {look} from '../engine/look';
import {S} from '../engine/shape';
import {defineRig, type BaseParams} from '../engine/types';
import type {Pen} from '../engine/pen';
import {brow, eye, mouth} from '../kit/face';
import {roles} from './palette';

/** Shoulder and elbow of an arm, degrees: 0 hangs down, positive swings forward (screen-right). */
type Arm = [shoulder: number, elbow: number];

const pen = (a: number) => alpha(look().ink, a);

/** A jointed arm hanging from the origin: sleeve, forearm and hand, each a part of its own. */
const arm = (g: Pen, [shoulder, elbow]: Arm, o: {upper: number; lower: number; r: number; sleeve: string; forearm: string; hand: string; cuff?: string}) => {
  g.part(0, 0, -shoulder, () => {
    g.piece(S.capsule(0, 0, 0, o.upper, o.r, o.r * 0.9), o.sleeve, {lift: 0.3});
    g.tint(S.capsule(-o.r * 0.45, 3, -o.r * 0.45, o.upper - 2, o.r * 0.35, o.r * 0.3), shade(o.sleeve, -0.14), {alpha: 0.9});
    g.part(0, o.upper, -elbow, () => {
      g.piece(S.capsule(0, 0, 0, o.lower, o.r * 0.85, o.r * 0.68), o.forearm, {lift: 0.25});
      if (o.cuff) g.piece(S.rrect(-o.r * 0.95, -3, o.r * 1.9, 6.5, 2.5), o.cuff, {lift: 0.3});
      g.piece(S.ellipse(0.5, o.lower + o.r * 0.55, o.r * 0.82, o.r * 0.95), o.hand, {lift: 0.3});
      g.piece(S.capsule(o.r * 0.5, o.lower + 1, o.r * 0.95, o.lower + o.r * 0.9, o.r * 0.3, o.r * 0.25), shade(o.hand, -0.07), {lift: 0.2});
    });
  });
};

// ---------------------------------------------------------------- the stallkeeper

export type KeeperParams = BaseParams & {
  /** The near arm. */
  armN: Arm;
  /** The far arm, behind the body. */
  armF: Arm;
  /** Degrees the body leans forward. */
  lean: number;
  /** Degrees the head tips forward. */
  nod: number;
};

const K_LEG_F = S.capsule(-10, -62, -11, -7, 9.5, 7.5);
const K_LEG_N = S.capsule(9, -62, 10, -7, 10.5, 8);
const K_SHOE_F = S.rrect(-21, -9, 27, 9, [5, 6, 2, 2]);
const K_SHOE_N = S.rrect(-1, -9, 30, 9, [5, 7, 2, 2]);
const K_TORSO = S.smooth([
  [-24, -118],
  [-10, -127],
  [12, -127],
  [26, -117],
  [32, -95],
  [30, -70],
  [19, -55],
  [-17, -55],
  [-28, -70],
  [-30, -95],
]);
const K_TORSO_SHADE = S.smooth([
  [-29, -100],
  [-22, -96],
  [-20, -72],
  [-12, -58],
  [-18, -55],
  [-28, -70],
]);
const K_APRON = S.smooth([
  [-5, -113],
  [21, -113],
  [31, -93],
  [30, -62],
  [25, -37],
  [-13, -37],
  [-19, -62],
  [-16, -93],
]);
const K_APRON_SHADE = S.smooth([
  [-16, -93],
  [-11, -90],
  [-13, -62],
  [-7, -39],
  [-13, -37],
  [-19, -62],
]);
const K_POCKET = S.rrect(1, -74, 19, 15, [2, 2, 6, 6]);
const K_STRAP = S.ribbon(
  [
    [-4, -113],
    [-1, -121],
    [5, -127],
  ],
  3.4,
);
const K_COLLAR = S.smooth([
  [-6, -128],
  [4, -131],
  [16, -127],
  [9, -121],
  [0, -122],
]);
const K_NECK = S.rrect(-6, -134, 16, 12, 4);
const K_HEAD = S.ellipse(4, -147, 22, 21);
const K_JOWL = S.smooth([
  [-12, -143],
  [-6, -131],
  [8, -127],
  [20, -131],
  [10, -134],
  [-4, -137],
]);
const K_EAR = S.ellipse(-11, -146, 5.5, 7.5, -10);
const K_EAR_IN = S.ellipse(-11, -146, 2.6, 4.4, -10);
const K_HAIR = S.smooth([
  [-18, -150],
  [-17, -160],
  [-9, -158],
  [-6, -150],
  [-9, -142],
  [-16, -141],
]);
const K_CAP = S.smooth([
  [-17, -159],
  [-10, -170],
  [6, -173],
  [20, -168],
  [25, -160],
  [10, -158],
  [-6, -157],
]);
const K_CAP_PEAK = S.smooth([
  [12, -161],
  [25, -162],
  [37, -157],
  [36, -154],
  [22, -155],
]);
const K_CAP_BAND = S.ribbon(
  [
    [-16, -159],
    [-2, -158],
    [14, -160],
    [25, -161],
  ],
  2.6,
);
const K_NOSE = S.ellipse(25, -144, 7.5, 6.5);
const K_TACHE = S.smooth([
  [11, -138],
  [20, -141],
  [31, -139],
  [36, -133],
  [27, -134],
  [20, -132],
  [12, -131],
  [7, -134],
]);

export const showcaseKeeper = defineRig<KeeperParams>({
  id: 'showcaseKeeper',
  desc: 'A stout stallkeeper in an apron and a flat cap who faces right; both arms lift, the body leans and the head nods.',
  w: 170,
  h: 200,
  params: {mouth: 'X', blink: 0, look: [0, 0], armN: [8, 14], armF: [-6, 10], lean: 0, nod: 0},
  poses: {
    offer: {armN: [62, 48], armF: [18, 30], lean: 5, nod: 3},
    shrug: {armN: [34, 96], armF: [30, 92], lean: -3, nod: -4},
    count: {armN: [78, 104], armF: [-4, 12], nod: 6},
  },
  draw(g, p) {
    const R = roles();
    const skin = R.skin;
    const shirt = R.paper;
    const apron = R.near(250);
    const trousers = mix(R.dark, R.wood, 0.25);
    const cap = R.near(145);
    const nose = mix(skin, R.near(30), 0.3);
    const armOf = {upper: 27, lower: 23, r: 8, sleeve: shirt, forearm: skin, hand: skin, cuff: shade(shirt, -0.12)};

    g.piece(K_LEG_F, shade(trousers, -0.12), {lift: 0.2});
    g.piece(K_SHOE_F, shade(R.dark, 0.06), {lift: 0.3});
    g.piece(K_LEG_N, trousers, {lift: 0.3});
    g.line(S.line([[11, -58], [12, -12]]), pen(0.3), 0.35);
    g.piece(K_SHOE_N, R.dark, {lift: 0.4});
    g.piece(S.rrect(1, -4.2, 28, 3, 1.2), shade(R.wood, -0.25), {lift: 0, edge: false});

    g.part(0, -58, p.lean + g.sway('keeper-body', 4.2) * 0.5, () => {
      g.part(0, 58, 0, () => {
        // The far arm goes down first: the body covers its shoulder.
        g.part(-13, -113, 0, () => g.group(0.3, () => arm(g, p.armF, {...armOf, sleeve: shade(shirt, -0.1), forearm: shade(skin, -0.08), hand: shade(skin, -0.08)})));
        g.piece(K_NECK, shade(skin, -0.14), {lift: 0.1});
        g.piece(K_TORSO, shirt, {lift: 0.5});
        g.tint(K_TORSO_SHADE, shade(shirt, -0.13), {alpha: 0.9});
        g.piece(K_COLLAR, shade(shirt, 0.3), {lift: 0.3});
        g.piece(K_STRAP, shade(apron, -0.12), {lift: 0.25});
        g.piece(K_APRON, apron, {lift: 0.45});
        g.tint(K_APRON_SHADE, shade(apron, -0.16), {alpha: 0.9});
        g.hatch(K_APRON, shade(apron, 0.16), {angle: 90, spacing: 6.5, width: 0.5, alpha: 0.35, seed: 'apron'});
        g.piece(K_POCKET, shade(apron, -0.1), {lift: 0.3});
        g.line(S.line([[3, -71], [18, -71]]), pen(0.4), 0.35, {dash: [1.6, 1.4]});
        g.piece(S.rrect(6, -80, 3.2, 10, 1.2), R.near(95), {lift: 0.2});
        g.line(S.curve([[-14, -86], [-2, -82], [14, -84]]), pen(0.22), 0.35);

        g.part(3, -130, p.nod, () => {
          g.part(-3, 130, 0, () => {
            g.group(0.6, () => {
              g.piece(K_EAR, shade(skin, -0.06), {lift: 0});
              g.tint(K_EAR_IN, shade(skin, -0.2), {alpha: 0.9});
              g.piece(K_HEAD, skin, {lift: 0.2});
              g.tint(K_JOWL, shade(skin, -0.09), {alpha: 0.9});
              g.piece(K_HAIR, mix(R.dark, R.stone, 0.45), {lift: 0.2});
              g.tint(S.ellipse(9, -139, 6.5, 4.2), look().face.blush, {alpha: 0.5});
            });
            eye(g, [24.5, -152], 6, p, {lid: shade(skin, -0.12)});
            eye(g, [13, -151], 8.2, p, {lid: shade(skin, -0.12)});
            brow(g, [13, -158.5], 11, {tilt: -4 - p.nod * 0.8});
            brow(g, [26, -158], 7, {tilt: 6 + p.nod * 0.8});
            mouth(g, [20, -128.5], 12, p.mouth);
            g.piece(K_TACHE, mix(R.dark, R.wood, 0.35), {lift: 0.5});
            g.line(S.curve([[13, -136], [22, -137], [33, -135]]), pen(0.3), 0.3);
            g.piece(K_NOSE, nose, {lift: 0.6});
            g.tint(S.ellipse(27, -146, 2.6, 1.8), shade(nose, 0.5), {alpha: 0.6});
            g.group(0.5, () => {
              g.piece(K_CAP, cap, {lift: 0.2});
              g.hatch(K_CAP, shade(cap, -0.22), {angle: 62, spacing: 4.2, width: 0.4, alpha: 0.5, seed: 'cap'});
              g.piece(K_CAP_BAND, shade(cap, -0.22), {lift: 0.15});
              g.piece(K_CAP_PEAK, shade(cap, -0.12), {lift: 0.3});
              g.piece(S.circle(4, -172, 2.2), shade(cap, 0.2), {lift: 0.3});
            });
          }, {still: true});
        });

        g.part(9, -115, 0, () => g.group(0.8, () => arm(g, p.armN, armOf)));
      }, {still: true});
    });
  },
});

// ---------------------------------------------------------------- the customer

export type VisitorParams = BaseParams & {
  armN: Arm;
  armF: Arm;
  lean: number;
  nod: number;
};

const V_LEG_F = S.capsule(-5, -94, -6, -8, 6, 4.6);
const V_LEG_N = S.capsule(6, -94, 7, -8, 6.5, 5);
const V_BOOT_F = S.smooth([[-11, 0], [-11, -22], [-1, -22], [0, -9], [11, -6], [12, 0]]);
const V_BOOT_N = S.smooth([[1, 0], [1, -24], [12, -24], [13, -10], [25, -7], [26, 0]]);
const V_COAT = S.smooth(
  [
    [-13, -157],
    [-4, -165],
    [9, -165],
    [17, -157],
    [20, -120],
    [24, -74],
    [27, -40],
    [-21, -40],
    [-19, -74],
    [-16, -120],
  ],
  0.35,
);
const V_COAT_SHADE = S.smooth([
  [-16, -128],
  [-10, -124],
  [-12, -76],
  [-13, -42],
  [-21, -40],
  [-19, -74],
]);
const V_LAPEL = S.poly([
  [2, -164],
  [12, -160],
  [8, -138],
  [3, -146],
]);
const V_HEM = S.rrect(-21, -47, 48, 7, 2);
const V_FLAP = S.rrect(-12, -92, 15, 6, 2);
const V_HEAD = S.ellipse(5, -185, 13, 15.5);
const V_CHIN_SHADE = S.smooth([[-5, -178], [2, -171], [12, -172], [6, -175], [-1, -177]]);
const V_NOSE = S.smooth([
  [15, -188],
  [28, -181],
  [16, -177],
]);
const V_BUN = S.ellipse(-10, -182, 7, 8);
const V_HAIR = S.smooth([
  [-8, -194],
  [2, -200],
  [14, -197],
  [8, -193],
  [-2, -190],
  [-7, -180],
  [-10, -186],
]);
const V_BRIM = S.ellipse(4, -197.5, 25, 4.6, -4);
const V_CROWN = S.rrect(-9, -216, 25, 19, [8, 8, 2, 2]).rot(-4, 4, -197);
const V_HATBAND = S.rect(-9, -203.5, 25, 4.5).rot(-4, 4, -197);
const V_FEATHER = S.smooth([[14, -203], [22, -221], [27, -226], [26, -214], [18, -202]]);
const V_SCARF = S.rrect(-10, -170, 25, 11, 5);
const V_BAG = S.rrect(7, -104, 22, 19, [3, 3, 5, 5]);
const V_BAG_FLAP = S.rrect(7, -104, 22, 9, [3, 3, 6, 6]);
const V_STRAP = S.ribbon(
  [
    [-9, -161],
    [2, -138],
    [15, -104],
  ],
  2.6,
);

export const showcaseVisitor = defineRig<VisitorParams>({
  id: 'showcaseVisitor',
  desc: 'A tall customer in a long coat, a scarf and a feathered hat who faces right; both arms lift, the body leans and the head nods.',
  w: 170,
  h: 240,
  params: {mouth: 'X', blink: 0, look: [0, 0], armN: [5, 10], armF: [-5, 8], lean: 0, nod: 0},
  poses: {
    point: {armN: [84, 12], lean: 4},
    doubt: {armN: [44, 118], armF: [20, 50], lean: -4, nod: -6},
    peer: {armN: [20, 30], lean: 10, nod: 9},
  },
  draw(g, p) {
    const R = roles();
    const skin = mix(R.skin, R.near(310), 0.16);
    const coat = R.near(310);
    const scarf = R.near(70);
    const hat = mix(R.dark, R.near(250), 0.35);
    const leather = R.wood;
    const armOf = {upper: 31, lower: 27, r: 5.6, sleeve: coat, forearm: coat, hand: skin, cuff: shade(coat, -0.2)};
    const tail = g.sway('visitor-scarf', 3.1) * 3;

    g.piece(V_LEG_F, shade(R.dark, 0.14), {lift: 0.2});
    g.piece(V_BOOT_F, shade(leather, -0.4), {lift: 0.3});
    g.piece(V_LEG_N, shade(R.dark, 0.04), {lift: 0.3});
    g.piece(V_BOOT_N, shade(leather, -0.3), {lift: 0.4});
    g.line(S.line([[3, -15], [12, -15]]), pen(0.4), 0.35);

    g.part(0, -92, p.lean + g.sway('visitor-body', 4.8) * 0.4, () => {
      g.part(0, 92, 0, () => {
        g.part(-8, -155, 0, () => g.group(0.3, () => arm(g, p.armF, {...armOf, sleeve: shade(coat, -0.14), forearm: shade(coat, -0.14), hand: shade(skin, -0.1)})));
        // The end of the scarf hangs down the back and stirs.
        g.piece(S.ribbon([[-7, -164], [-14, -146], [-15 + tail, -124]], (u) => 8 - u * 2), shade(scarf, -0.12), {lift: 0.2});
        g.piece(V_COAT, coat, {lift: 0.5});
        g.tint(V_COAT_SHADE, shade(coat, -0.17), {alpha: 0.9});
        g.piece(V_HEM, shade(coat, -0.2), {lift: 0.15});
        g.line(S.curve([[7, -160], [9, -110], [12, -42]]), pen(0.45), 0.4);
        g.piece(V_LAPEL, shade(coat, 0.14), {lift: 0.3});
        for (const y of [-128, -112, -96]) g.piece(S.circle(13, y, 1.9), R.near(95), {lift: 0.25});
        g.piece(V_FLAP, shade(coat, -0.1), {lift: 0.25});
        g.line(S.curve([[-12, -70], [-4, -60], [-9, -46]]), pen(0.22), 0.35);
        g.line(S.curve([[17, -72], [21, -58], [19, -46]]), pen(0.22), 0.35);
        g.piece(V_STRAP, shade(leather, -0.15), {lift: 0.25});
        g.group(0.5, () => {
          g.piece(V_BAG, leather, {lift: 0.1});
          g.piece(V_BAG_FLAP, shade(leather, -0.16), {lift: 0.25});
          g.piece(S.rrect(16, -97, 4.5, 5, 1), R.near(95), {lift: 0.2});
        });

        g.part(4, -168, p.nod, () => {
          g.part(-4, 168, 0, () => {
            g.group(0.6, () => {
              g.piece(V_BUN, shade(R.dark, 0.1), {lift: 0});
              g.piece(V_HEAD, skin, {lift: 0.2});
              g.tint(V_CHIN_SHADE, shade(skin, -0.1), {alpha: 0.9});
              g.piece(V_HAIR, shade(R.dark, 0.1), {lift: 0.2});
              g.tint(S.ellipse(7, -179, 4.2, 2.8), look().face.blush, {alpha: 0.45});
            });
            eye(g, [10, -187], 6.8, p, {lid: shade(skin, -0.12)});
            brow(g, [10, -193], 8.5, {tilt: 5 - p.nod * 0.7});
            mouth(g, [11, -174.5], 8.5, p.mouth);
            g.piece(V_NOSE, shade(skin, -0.06), {lift: 0.5});
            g.group(0.6, () => {
              g.piece(V_FEATHER, R.near(30), {lift: 0.1});
              g.line(S.curve([[15, -203], [22, -217], [26, -224]]), pen(0.35), 0.3);
              g.piece(V_CROWN, hat, {lift: 0.2});
              g.piece(V_HATBAND, scarf, {lift: 0.15});
              g.piece(V_BRIM, shade(hat, -0.12), {lift: 0.4});
            });
          }, {still: true});
        });

        g.group(0.5, () => {
          g.piece(V_SCARF, scarf, {lift: 0.2});
          g.clip(V_SCARF, () => g.hatch(V_SCARF, shade(scarf, -0.3), {angle: 78, spacing: 4.4, width: 1.1, alpha: 0.6, seed: 'scarf'}));
        });
        g.part(9, -154, 0, () => g.group(0.8, () => arm(g, p.armN, armOf)));
      }, {still: true});
    });
  },
});
