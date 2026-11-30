// The preview sample: one of everything the story stack draws, in the colours of whatever style
// is loaded. The golden frames and the style preview show it, so it is deliberately plain and
// belongs to no story: a figure, a crate, and a yard with a ground and three layers of depth.
//
// Colours are taken by position in the style's swatches (0 = its first, 1 = its last),
// never by index, so the sample draws with any number of swatches. They are read from the look while
// drawing, so this module loads without a style and the sample can be staged in a test.

import {shade} from '../engine/color';
import {look} from '../engine/look';
import {S} from '../engine/shape';
import {defineSet, type SceneWord} from '../engine/stage';
import {defineArt, defineRig, type BaseParams} from '../engine/types';
import type {Direct, SceneClock} from '../host/mount';
import {brow, eye, mouth} from '../kit/face';

/** The canvas and length the sample is shown at. */
export const PROBE = {width: 1920, height: 1080, fps: 60, frames: 300, sheetFrames: 60} as const;

const sheet = (u: number): string => {
  const sheets = look().swatches;
  return sheets[Math.round(Math.max(0, Math.min(1, u)) * (sheets.length - 1))];
};

// ---------------------------------------------------------------- a piece of art

const CRATE_BODY = S.rrect(-32, -46, 64, 46, 2);
const CRATE_LID = S.rrect(-35, -52, 70, 9, 2);
const CRATE_SLATS = [-18, 0, 18].map((x) => S.rect(x - 1.2, -43, 2.4, 40));

export const probeCrate = defineArt({
  id: 'probeCrate',
  desc: 'A wooden crate with a lid and a stencilled label.',
  w: 80,
  h: 60,
  draw(g) {
    const wood = sheet(0.3);
    g.piece(CRATE_BODY, wood, {lift: 0});
    g.hatch(CRATE_BODY, shade(wood, -0.25), {angle: 4, spacing: 3.2, width: 0.25, alpha: 0.5, seed: 'crate'});
    for (const slat of CRATE_SLATS) g.piece(slat, shade(wood, -0.18), {lift: 0.25});
    g.piece(CRATE_LID, shade(wood, 0.12), {lift: 0.5});
    g.text('STORY', 0, -22, {size: 7, align: 'center', baseline: 'middle', lift: 0.2, color: sheet(0.95)});
  },
});

// ---------------------------------------------------------------- a rig

export type FigureParams = BaseParams & {
  /** The near arm: shoulder and elbow, degrees. 0 hangs down; positive lifts forward. */
  arm: [number, number];
  /** Degrees the whole figure leans forward. */
  lean: number;
};

const LEG_FAR = S.capsule(-7, -78, -9, -3, 7, 5.5);
const LEG_NEAR = S.capsule(8, -78, 10, -3, 7.5, 6);
const SHOE_FAR = S.rrect(-15, -7, 20, 7, 3);
const SHOE_NEAR = S.rrect(3, -7, 22, 7, 3);
const TORSO = S.rrect(-19, -142, 38, 70, 13);
const HEM = S.rrect(-19, -84, 38, 12, 5);
const NECK = S.rect(-5, -150, 10, 12);
const UPPER_ARM = S.capsule(0, 0, 0, 30, 6.5, 5.5);
const FOREARM = S.capsule(0, 0, 0, 27, 5.5, 4.5);
const HAND = S.circle(0, 30, 5.5);
const HEAD = S.ellipse(2, -168, 18, 20);
const HAIR = S.smooth([
  [-17, -170],
  [-15, -186],
  [0, -192],
  [16, -187],
  [20, -174],
  [10, -180],
  [-4, -179],
]);
const NOSE = S.smooth([
  [18, -168],
  [24, -163],
  [18, -160],
]);

export const probeFigure = defineRig<FigureParams>({
  id: 'probeFigure',
  desc: 'A plain figure in a smock who faces right; the near arm lifts and the body leans.',
  w: 120,
  h: 200,
  params: {mouth: 'X', blink: 0, look: [0, 0], arm: [6, 8], lean: 0},
  poses: {wave: {arm: [150, 35]}, lean: {lean: 9, arm: [40, 70]}},
  draw(g, p) {
    const skin = sheet(0.15);
    const smock = sheet(0.55);
    const dark = sheet(0.85);
    g.piece(LEG_FAR, shade(dark, 0.1), {lift: 0.2});
    g.piece(SHOE_FAR, sheet(1), {lift: 0.3});
    g.piece(LEG_NEAR, dark, {lift: 0.3});
    g.piece(SHOE_NEAR, sheet(1), {lift: 0.4});
    // Everything above the hips leans about the hips and breathes a little.
    g.part(0, -80, p.lean + g.sway('probe-figure', 4) * 0.5, () => {
      g.part(0, 80, 0, () => {
        g.piece(NECK, shade(skin, -0.12), {lift: 0.2});
        g.piece(TORSO, smock, {lift: 0.5});
        g.piece(HEM, shade(smock, -0.2), {lift: 0.2});
        g.part(2, -160, p.lean * -0.4, () => {
          g.part(-2, 160, 0, () => {
            g.piece(HEAD, skin, {lift: 0.6});
            g.piece(HAIR, dark, {lift: 0.4});
            g.piece(NOSE, shade(skin, -0.08), {lift: 0.3});
            eye(g, [10, -171], 7.5, p, {lid: shade(skin, -0.14)});
            brow(g, [10, -178.5], 9, {tilt: -p.lean * 0.6});
            mouth(g, [11, -157], 11, p.mouth);
          }, {still: true});
        });
        // The near arm hangs from the shoulder, in front of the body.
        g.part(4, -132, -p.arm[0], () => {
          g.group(0.7, () => {
            g.piece(UPPER_ARM, shade(smock, 0.1), {lift: 0.2});
            g.part(0, 29, -p.arm[1], () => {
              g.piece(FOREARM, shade(smock, 0.1), {lift: 0.2});
              g.piece(HAND, skin, {lift: 0.3});
            });
          });
        });
      }, {still: true});
    });
  },
});

// ---------------------------------------------------------------- a set

const ground = defineArt({
  id: 'probeGround',
  desc: 'The ground of the yard.',
  w: 600,
  h: 600,
  anchor: [0.5, 0.5],
  draw(g) {
    const earth = sheet(0.4);
    const patch = S.rect(-300, -300, 600, 600);
    g.piece(patch, earth, {lift: 0, edge: false, wobble: 0});
    g.dots(patch, shade(earth, -0.2), {spacing: 14, r: 0.7, seed: 'ground', vary: 0.8, alpha: 0.6});
  },
});

const hills = defineArt({
  id: 'probeHills',
  desc: 'Two rows of far hills.',
  w: 600,
  h: 220,
  draw(g) {
    const far = S.smooth([
      [-300, 0],
      [-300, -90],
      [-190, -150],
      [-60, -100],
      [70, -185],
      [200, -120],
      [300, -160],
      [300, 0],
    ]);
    const near = S.smooth([
      [-300, 0],
      [-300, -50],
      [-150, -95],
      [-10, -55],
      [140, -105],
      [300, -60],
      [300, 0],
    ]);
    g.piece(far, sheet(0.45), {lift: 0});
    g.piece(near, sheet(0.6), {lift: 0.6});
  },
});

const wall = defineArt({
  id: 'probeWall',
  desc: 'A low wall across the back of the yard, with a gap on the right.',
  w: 600,
  h: 150,
  draw(g) {
    const stone = sheet(0.25);
    for (const [x, w] of [
      [-300, 380],
      [150, 150],
    ]) {
      const run = S.rect(x, -120, w, 120);
      g.piece(run, stone, {lift: 0});
      g.hatch(run, shade(stone, -0.3), {angle: 0, spacing: 24, width: 0.4, alpha: 0.45, seed: `wall${x}`});
      g.piece(S.rect(x - 4, -130, w + 8, 14), shade(stone, 0.15), {lift: 0.5});
      g.piece(S.rect(x, -16, w, 16), shade(stone, -0.22), {lift: 0.3});
    }
  },
});

const post = defineArt({
  id: 'probePost',
  desc: 'A post with a lantern, close to the viewer.',
  w: 70,
  h: 260,
  draw(g) {
    const iron = sheet(0.9);
    g.piece(S.rect(-4, -230, 8, 230), iron, {lift: 0});
    g.piece(S.rrect(-12, -12, 24, 12, 3), shade(iron, 0.1), {lift: 0.4});
    g.piece(S.ribbon([[0, -228], [14, -240], [24, -232]], 3), iron, {lift: 0.3});
    g.piece(S.rrect(14, -232, 20, 28, 4), sheet(0.05), {lift: 0.6});
    g.piece(S.rect(13, -236, 22, 5), iron, {lift: 0.8});
    g.piece(S.rect(13, -205, 22, 4), iron, {lift: 0.8});
  },
});

export const probeYard = defineSet({
  id: 'probeYard',
  desc: 'A yard: open ground, a low wall behind it, hills far off and a lantern post in front.',
  build(w) {
    w.add(ground, {x: 0, z: -1, pitch: -90, scale: 3, name: 'ground', shadow: 'receive'});
    w.add(hills, {x: 0, z: -14, scale: 5, name: 'hills', shadow: 'none'});
    w.add(wall, {x: 0, z: -3, scale: 1.4, name: 'wall'});
    w.add(post, {x: -2.9, z: 1.8, name: 'post'});
  },
  marks: {left: [-1.1, 0, 0], right: [1.3, 0, -0.5]},
  cams: {
    wide: {pos: [0, 1.5, 8], look: [0, 1.05, 0], fov: 35},
    close: {pos: [-0.5, 1.55, 4.4], look: [-0.9, 1.4, 0], fov: 27},
  },
});

// ---------------------------------------------------------------- a scene

const WORD_FRAMES: [text: string, frame: number, endFrame: number][] = [
  ['This', 60, 76],
  ['is', 78, 88],
  ['how', 90, 108],
  ['story', 114, 144],
  ['speaks.', 148, 186],
];

const norm = (s: string): string[] =>
  s
    .toLowerCase()
    .replace(/[’']/g, '')
    .split(/[\s-]+/)
    .map((w) => w.replace(/[^a-z0-9]/g, ''))
    .filter(Boolean);

/** The words of a made-up beat, from what is said and the frames each word starts and ends on. */
export const wordsOf = (spoken: [text: string, frame: number, endFrame: number][]): SceneWord[] => spoken.map(([text, frame, endFrame]) => ({text, word: norm(text)[0], frame, endFrame}));

const WORDS: SceneWord[] = wordsOf(WORD_FRAMES);

/** A scene clock as the studio runtime would hand it over, made up: one sentence, five words. */
export const clockOf = (id: string, frames: number, words: SceneWord[]): SceneClock => ({
  id,
  fps: PROBE.fps,
  frames,
  start: 0,
  words,
  cue(phrase, opts = {}) {
    const want = norm(phrase);
    let seen = 0;
    for (let i = 0; want.length && i + want.length <= words.length; i++) {
      if (!want.every((w, k) => words[i + k].word === w) || seen++ !== (opts.nth ?? 0)) continue;
      return (opts.end ? words[i + want.length - 1].endFrame : words[i].frame) + Math.round((opts.offset ?? 0) * PROBE.fps);
    }
    throw new Error(`cue "${phrase}" not found in beat 0`);
  },
});

export const probeClock = clockOf('story-probe', PROBE.frames, WORDS);
/** The clock of the two sheets: nothing is spoken on a sheet. */
export const sheetClock = clockOf('story-sheet', PROBE.sheetFrames, []);

/**
 * The direction of the sample: the figure says its sentence and waves on "story", then rests; the
 * camera holds the wide shot for the first three seconds and then travels to the close one.
 */
export const probeDirect: Direct = (s) => {
  const figure = s.actor('figure', probeFigure, 'left');
  s.prop('crate', probeCrate, 'right');
  const {end} = s.say(figure, 'this is how story speaks');
  figure.lookAt('right', 0.4, 0.3);
  figure.lookAt([0, 1.5, 8], s.cue('this') - 0.2, 0.3);
  figure.pose('wave', s.cue('story'), 0.4);
  figure.rest(end + 0.3, 0.5);
  s.cam('wide', 0);
  s.cam('close', 3.2, 1.2, 'inOut');
};
