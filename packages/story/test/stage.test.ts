// The stage against a fake world: direction, word cues, lip sync, blinks, cameras, the error
// messages scene authors see, and frame purity of renderFrame.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {blinkTimes} from '../src/clock';
import {LEAD, cuesFor, mouthAt} from '../src/lipsync';
import {Stage, defineSet, type SceneWord, type StageClock} from '../src/engine/stage';
import {defineArt, defineRig, type BaseParams} from '../src/engine/types';
import {FakeWorld, quiet, useNeutralLook} from './helpers';

useNeutralLook();

const FPS = 60;
const WORDS: SceneWord[] = [
  ['I', 6, 12],
  ['will', 12, 24],
  ['pay', 24, 42],
  ['you', 42, 54],
  ['tomorrow', 66, 102],
  ['tomorrow', 130, 160],
  ['never', 170, 190],
  ['comes', 192, 220],
].map(([text, frame, endFrame]) => ({text: text as string, word: (text as string).toLowerCase(), frame: frame as number, endFrame: endFrame as number}));

const norm = (s: string) => s.toLowerCase().split(/\s+/).filter(Boolean);

/** A clock like the one the host builds, with the narration's own cue lookup. */
const clockOf = (o: Partial<StageClock> = {}): StageClock => ({
  id: 's07',
  fps: FPS,
  frames: 300,
  beatFrames: 270,
  phase: 0,
  rate: 12,
  words: WORDS,
  cue(phrase, opts = {}) {
    const want = norm(phrase);
    let seen = 0;
    for (let i = 0; i + want.length <= WORDS.length; i++) {
      if (want.every((w, k) => WORDS[i + k].word === w) && seen++ === (opts.nth ?? 0)) {
        const f = opts.end ? WORDS[i + want.length - 1].endFrame : WORDS[i].frame;
        return f + Math.round((opts.offset ?? 0) * FPS);
      }
    }
    throw new Error(`cue "${phrase}" not found in beat 6`);
  },
  ...o,
});

type Params = BaseParams & {talk: number; arm: number};
const figure = defineRig<Params>({
  id: 'figure',
  desc: 'a test figure',
  w: 40,
  h: 120,
  params: {mouth: 'X', blink: 0, look: [0, 0], talk: 0, arm: 0},
  poses: {doubt: {blink: 0.4, arm: 30}},
  draw() {},
});
const crate = defineArt({id: 'crate', desc: 'a crate', w: 50, h: 40, draw() {}});
const yard = defineSet({
  id: 'yard',
  desc: 'an empty yard',
  build() {},
  marks: {left: [-1, 0, 0], right: [1.5, 0, -0.5]},
  cams: {
    wide: {pos: [0, 1.5, 8], look: [0, 1, 0], fov: 35},
    close: {pos: [0, 1.4, 4], look: [0, 1.2, 0], fov: 30},
  },
});

const stageOf = (o: Partial<StageClock> = {}) => {
  const world = new FakeWorld();
  return {world, s: new Stage(world, yard, clockOf(o))};
};

test('durations, frames and cue times in local seconds', () => {
  const {s} = stageOf();
  assert.equal(s.dur, 5);
  assert.equal(s.beatDur, 4.5);
  assert.equal(s.frames(), 300);
  assert.equal(s.cue('pay you'), 24 / FPS);
  assert.equal(s.cue('pay you', {end: true}), 54 / FPS);
  assert.equal(s.cue('tomorrow', {nth: 1}), 130 / FPS);
  assert.equal(s.cue('pay', {offset: 0.5}), 54 / FPS);
});

test('a missing cue phrase throws the narration error unchanged', () => {
  const {s} = stageOf();
  quiet(() => assert.throws(() => s.cue('nothing like this'), {message: 'cue "nothing like this" not found in beat 6'}));
});

test('actors and props stand at marks or positions', () => {
  const {s, world} = stageOf();
  const a = s.actor('lead', figure, 'left', {face: -1, scale: 1.2});
  const p = s.prop('box', crate, [0.5, 0, 1], {shadow: 'receive'});
  assert.equal(world.cards.length, 2);
  assert.deepEqual(world.cards[0].placed, {x: -1, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0, scale: 1.2});
  assert.equal(world.cards[1].opts.shadow, 'receive');
  a.apply(0, 0);
  p.apply(0, 0);
  assert.equal(world.cards[0].flip, true);
  assert.deepEqual(world.cards[1].placed.x, 0.5);
  a.walk('right', 1, 1);
  assert.equal(a.placeAt(2).x, 1.5);
  assert.equal(a.placeAt(2).z, -0.5);
  assert.equal(a.facingAt(1), 1);
  a.pose('doubt', 0.5, 0);
  assert.equal(a.paramsAt(0.6).arm, 30);
  a.rest(3, 0);
  assert.equal(a.paramsAt(3).arm, 0);
});

test('say puts the words on the actor: the mouth follows the cues inside the span only', () => {
  const {s} = stageOf();
  const a = s.actor('lead', figure, 'left');
  a.to({mouth: 'E'}, 0, 0);
  const span = s.say(a, 'pay you');
  assert.deepEqual(span, {start: 24 / FPS, end: 54 / FPS});
  const cues = cuesFor(
    [
      {word: 'pay', a: 24 / FPS, b: 42 / FPS},
      {word: 'you', a: 42 / FPS, b: 54 / FPS},
    ],
    12,
  );
  for (let t = span.start - LEAD; t < span.end; t += 0.01) {
    const p = a.paramsAt(t);
    assert.equal(p.mouth, mouthAt(cues, t), `t=${t}`);
    assert.equal(p.talk, p.mouth === 'X' ? 0.25 : 1);
  }
  // Outside the span the keyed mouth applies and talk keeps its rest value.
  assert.equal(a.paramsAt(span.start - LEAD - 0.01).mouth, 'E');
  assert.equal(a.paramsAt(span.end + 0.01).mouth, 'E');
  assert.equal(a.paramsAt(span.end + 0.01).talk, 0);
});

test('say finds the nth occurrence and refuses a phrase this beat does not speak', () => {
  const {s} = stageOf();
  const a = s.actor('lead', figure, 'left');
  assert.deepEqual(s.say(a, 'tomorrow', {nth: 1}), {start: 130 / FPS, end: 160 / FPS});
  quiet(() => {
    assert.throws(() => s.say(a, 'pay me'), {message: 'Story scene s07: say("pay me") is not spoken in this beat.'});
    assert.throws(() => s.say(a, 'tomorrow', {nth: 2}), {message: 'Story scene s07: say("tomorrow") is not spoken in this beat.'});
  });
});

test('blink is the larger of the keyed value and the automatic schedule', () => {
  const {s} = stageOf();
  const a = s.actor('lead', figure, 'left');
  a.pose('doubt', 0, 0);
  const times = blinkTimes('lead', 's07', s.dur + 1);
  const b = times[0];
  assert.equal(a.paramsAt(b + 0.05).blink, 1);
  assert.equal(a.paramsAt(b + 0.15).blink, 0.5);
  assert.equal(a.paramsAt(b + 0.5).blink, 0.4);
  a.blinks(false);
  assert.equal(a.paramsAt(b + 0.05).blink, 0.4);
});

test('blinks are seeded by actor and scene, not by where the scene starts', () => {
  const one = stageOf({phase: 0}).s.actor('lead', figure, 'left');
  const two = stageOf({phase: 3}).s.actor('lead', figure, 'left');
  const other = stageOf({id: 's08'}).s.actor('lead', figure, 'left');
  const sample = (x: typeof one) => Array.from({length: 300}, (_, i) => x.paramsAt(i / 60).blink);
  assert.deepEqual(sample(one), sample(two));
  assert.notDeepEqual(sample(one), sample(other));
});

test('unknown marks and cameras, duplicate actors and camera-less sets throw the exact messages', () => {
  const {s} = stageOf();
  quiet(() => {
    assert.throws(() => s.mark('stage'), {message: 'Story scene s07: unknown mark "stage" in set "yard" (marks: left, right).'});
    assert.throws(() => s.actor('x', figure, 'nowhere'), {message: 'Story scene s07: unknown mark "nowhere" in set "yard" (marks: left, right).'});
    assert.throws(() => s.cam('top', 1), {message: 'Story scene s07: unknown camera "top" in set "yard" (cameras: wide, close).'});
    s.actor('lead', figure, 'left');
    assert.throws(() => s.actor('lead', figure, 'right'), {message: 'Story scene s07: actor "lead" is defined twice.'});
    const bare = defineSet({id: 'void', desc: 'nothing', build() {}, marks: {}, cams: {}});
    assert.throws(() => new Stage(new FakeWorld(), bare, clockOf()), {message: 'Story scene s07: set "void" has no camera. A set needs at least one entry in cams.'});
  });
});

test('camAt interpolates a move and switches on a cut', () => {
  const {s} = stageOf();
  assert.deepEqual(s.camAt(0).pos, [0, 1.5, 8]);
  s.cam('close', 1, 1, 'linear');
  s.cam('wide', 3);
  const mid = s.camAt(1.5);
  assert.ok(Math.abs(mid.pos[2] - 6) < 1e-9);
  assert.ok(Math.abs(mid.fov - 32.5) < 1e-9);
  assert.deepEqual(s.camAt(2.999).pos, [0, 1.4, 4]);
  assert.deepEqual(s.camAt(3).pos, [0, 1.5, 8]);
  s.cam({...yard.cams.close, fov: 24}, 4);
  assert.equal(s.camAt(4).fov, 24);
  // A shake moves the camera only while it lasts.
  s.camShake(4.2, 0.3, 0.05);
  assert.notDeepEqual(s.camAt(4.3).pos, s.camAt(4.1).pos);
  assert.deepEqual(s.camAt(4.6).pos, s.camAt(4.1).pos);
});

test('prepare hands the world cameras at every key, every 0.25 s and both ends', () => {
  const {s, world} = stageOf();
  s.cam('close', 1.1, 0.7);
  s.prepare();
  // 0, 5, the two key times and 19 steps of 0.25 s strictly inside (0, 5).
  assert.equal(world.prepared.length, 23);
  assert.deepEqual(world.prepared[0].pos, [0, 1.5, 8]);
  assert.deepEqual(world.prepared[world.prepared.length - 1].pos, [0, 1.4, 4]);
});

test('a resting camera draws once per exposure; a moving camera every frame', () => {
  const resting = stageOf();
  resting.s.actor('lead', figure, 'left');
  for (let f = 0; f < 10; f++) assert.equal(resting.s.renderFrame(f, Infinity), true);
  assert.equal(resting.world.renders.length, 2);

  const moving = stageOf();
  moving.s.actor('lead', figure, 'left');
  moving.s.cam('close', 0, 3, 'linear');
  for (let f = 0; f < 10; f++) moving.s.renderFrame(f, Infinity);
  assert.equal(moving.world.renders.length, 10);
});

test('renderFrame returns false while the world has cards left to draw', () => {
  const {s, world} = stageOf();
  s.prop('box', crate, 'right');
  world.pendingEnsures = 3;
  assert.equal(s.renderFrame(0, 24), false);
  assert.equal(s.renderFrame(0, 24), false);
  assert.equal(world.renders.length, 0);
  assert.equal(s.renderFrame(0, 24), true);
  assert.equal(world.renders.length, 1);
});

/** A direction with speech, poses, a fading blended prop, a smooth prop, a cut and a move. */
const direct = (s: Stage) => {
  const a = s.actor('lead', figure, 'left');
  const b = s.actor('other', figure, 'right', {face: -1});
  const ghost = s.prop('ghost', crate, [0, 1, -2], {blend: true, opacity: 0});
  const leaf = s.prop('leaf', crate, [0.3, 2, 0.5], {smooth: true});
  s.say(a, 'I will pay you');
  s.say(b, 'tomorrow never comes');
  b.pose('doubt', s.cue('tomorrow', {nth: 1}), 0.3);
  a.lookAt(b, 0.2);
  ghost.fade(1, 0.5, 1);
  leaf.move({y: 0}, 0, 4, 'linear');
  s.cam('close', 2);
  s.cam('wide', 3, 1.5);
  s.camShake(4.6, 0.3, 0.04);
};

test('frames are pure: drawing in reverse order gives the same picture for every frame', () => {
  const forward = stageOf({phase: 2});
  const backward = stageOf({phase: 2});
  direct(forward.s);
  direct(backward.s);
  const N = 300;
  const shown: (string | null)[] = [];
  for (let f = 0; f < N; f++) {
    forward.s.renderFrame(f, Infinity);
    shown[f] = forward.world.shown;
  }
  for (let f = N - 1; f >= 0; f--) {
    backward.s.renderFrame(f, Infinity);
    assert.equal(backward.world.shown, shown[f], `frame ${f}`);
  }
  // Random access agrees too.
  const random = stageOf({phase: 2});
  direct(random.s);
  for (const f of [150, 3, 299, 77, 78, 0, 150]) {
    random.s.renderFrame(f, Infinity);
    assert.equal(random.world.shown, shown[f], `frame ${f}`);
  }
  // The smooth prop and the fade are drawn on every frame, so frames inside one exposure differ.
  assert.notEqual(shown[1], shown[2]);
});

test('the drawing tick is fixed for the whole exposure', () => {
  const {s, world} = stageOf({phase: 1});
  s.actor('lead', figure, 'left');
  for (let f = 0; f < 20; f++) s.renderFrame(f, Infinity);
  for (const r of world.renders) {
    assert.equal(r.tick.now, r.tick.t);
    assert.equal(r.tick.frame, Math.round(r.tick.t * FPS));
  }
  assert.deepEqual(
    world.renders.map((r) => r.tick.frame),
    [0, 4, 9, 14, 19],
  );
});
