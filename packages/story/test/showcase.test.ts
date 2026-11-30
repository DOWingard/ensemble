// The showcase a style preview shows: its colours are chosen by role from whatever swatches a style
// carries, and its figures and its square are valid, repeatable drawings that stage like a scene.
import assert from 'node:assert/strict';
import test from 'node:test';
import {setLook, type Look} from '../src/engine/look';
import {VISEMES} from '../src/kit/face';
import type {World} from '../src/engine/world';
import {mountStage, type MountEnv, type Mounted} from '../src/host/mount';
import {measure, roles, rolesOf} from '../src/preview/palette';
import {PROBE} from '../src/preview/probe';
import {showcaseClock, showcaseDirect, showcaseSquare} from '../src/preview/showcase';
import {showcaseKeeper, showcaseVisitor} from '../src/preview/showcase.cast';
import {FakeWorld, NEUTRAL_LOOK, quiet, useNeutralLook} from './helpers';

useNeutralLook();

/** A paper-craft palette in no particular order: loud colours first, neutrals scattered. */
const MIXED = ['#f0a24a', '#d0573f', '#f7f1e3', '#4c7fb0', '#2a1f33', '#d8c4a0', '#6aa36f', '#b98a5a', '#e9c9a2', '#6a4e7a', '#f4ecdc', '#5aa89a'];
const HAZE = '#cfc6dc';

test('roles are found by what a swatch is like, wherever it sits in the list', () => {
  const r = rolesOf(MIXED, HAZE);
  assert.equal(r.paper, '#f7f1e3', 'the palest sheet');
  assert.equal(r.dark, '#2a1f33', 'the darkest');
  assert.equal(r.ground, '#d8c4a0', 'the ground is a quiet light earth, never a loud colour');
  assert.equal(r.wood, '#b98a5a');
  assert.equal(r.skin, '#e9c9a2');
  assert.equal(r.near(30), '#d0573f', 'red');
  assert.equal(r.near(145), '#6aa36f', 'green');
  assert.equal(r.near(250), '#4c7fb0', 'blue');
  assert.equal(r.near(310), '#6a4e7a', 'purple');
  // The same swatches in another order fill the roles the same way.
  const again = rolesOf([...MIXED].reverse(), HAZE);
  for (const k of ['paper', 'dark', 'ground', 'wood', 'skin', 'stone'] as const) assert.equal(again[k], r[k], k);
  assert.deepEqual([...again.accents].sort(), [...r.accents].sort());
  // No role is a strong colour by accident, and no two large roles share a swatch.
  assert.ok(measure(r.ground).c < 0.09);
  assert.equal(new Set([r.paper, r.dark, r.ground, r.wood, r.skin, r.stone]).size, 6);
  assert.ok(measure(r.far(r.near(30), 0.6)).c < measure(r.near(30)).c, 'far away a colour is closer to the haze');
});

test('a style of neutrals, or of two swatches, still fills every role', () => {
  for (const swatches of [NEUTRAL_LOOK.swatches, ['#ffffff', '#101010'], ['#808080']]) {
    const r = rolesOf(swatches, HAZE);
    for (const k of ['paper', 'dark', 'ground', 'wood', 'skin', 'stone'] as const) assert.match(r[k], /^#[0-9a-f]{6}$/, k);
    assert.ok(r.accents.length >= 1);
    for (const hue of [30, 95, 145, 250, 310]) assert.match(r.near(hue), /^#[0-9a-f]{6}$/);
  }
});

test('the roles follow the style that is loaded', () => {
  const before = roles();
  setLook({...NEUTRAL_LOOK, swatches: MIXED} as Look);
  try {
    assert.equal(roles().ground, '#d8c4a0');
    assert.notEqual(roles().ground, before.ground);
  } finally {
    useNeutralLook();
  }
  assert.equal(roles().ground, before.ground);
});

/** A pen that records what it is asked to draw, enough to compare two drawings. */
const tracingPen = () => {
  const calls: string[] = [];
  const g: any = new Proxy(
    {},
    {
      get: (_t, name: string) => {
        if (name === 't') return 1.25;
        if (name === 'flipped') return false;
        if (name === 'sway') return () => 0.25;
        return (...args: unknown[]) => {
          calls.push(`${name}(${JSON.stringify(args.filter((a) => typeof a !== 'function'))})`);
          for (const a of args) if (typeof a === 'function') (a as () => void)();
          return g;
        };
      },
    },
  );
  return {g, calls};
};
const TICK = {t: 1.25, now: 1.25, frame: 75, hold: 15, fps: 60};

test('each figure of the showcase speaks, poses and looks, and draws the same way twice', () => {
  for (const rig of [showcaseKeeper, showcaseVisitor]) {
    assert.match(rig.id, /^[a-z][a-zA-Z0-9]{0,31}$/);
    assert.ok(rig.desc.trim().length > 20, rig.id);
    const drawing = (params: object) => {
      const pen = tracingPen();
      (rig.draw as (g: unknown, p: unknown, t: unknown) => void)(pen.g, {...rig.params, ...params}, TICK);
      return pen.calls;
    };
    const rest = drawing({});
    assert.deepEqual(drawing({}), rest, `${rig.id}: the same parameters and tick give the same drawing`);
    assert.equal(new Set(VISEMES.map((m) => drawing({mouth: m}).join('\n'))).size, 9, `${rig.id}: nine mouth shapes`);
    assert.ok(Object.keys(rig.poses ?? {}).length >= 3, `${rig.id}: poses`);
    for (const [name, pose] of Object.entries(rig.poses ?? {})) assert.notDeepEqual(drawing(pose), rest, `${rig.id}: ${name}`);
    assert.notDeepEqual(drawing({blink: 1}), rest);
    assert.notDeepEqual(drawing({look: [1, 0]}), rest);
    // Detail comes from layers: a figure of the showcase has about twice the pieces of the plain
    // probe's, and still stays within the budget the stack gives a rig.
    const pieces = rest.filter((c) => c.startsWith('piece(')).length;
    assert.ok(pieces >= 30 && pieces <= 40, `${rig.id}: ${pieces} pieces`);
  }
});

const envOf = (): MountEnv => ({
  fontsReady: async () => undefined,
  createCanvas: () => ({style: {}, remove() {}}) as unknown as HTMLCanvasElement,
  createWorld: () => new FakeWorld() as unknown as World,
});

test('the square stages like a scene: depth in layers, lettering, two speakers and four cameras', async () => {
  assert.deepEqual(Object.keys(showcaseSquare.marks), ['keeper', 'customer', 'street']);
  assert.deepEqual(Object.keys(showcaseSquare.cams), ['wide', 'two', 'keeper', 'customer']);
  for (const [name, cam] of Object.entries(showcaseSquare.cams)) {
    assert.ok(cam.fov >= 18 && cam.fov <= 50, name);
    const [dx, dy, dz] = cam.look.map((v, i) => v - cam.pos[i]);
    assert.ok(dz < 0 && (Math.acos(-dz / Math.hypot(dx, dy, dz)) * 180) / Math.PI < 30, `${name} looks within 30 degrees of straight ahead`);
  }
  const m: Mounted = await quiet(() => mountStage({set: showcaseSquare, direct: showcaseDirect, scene: showcaseClock, width: PROBE.width, height: PROBE.height, fps: PROBE.fps, frames: PROBE.frames, quality: 'final'}, envOf()));
  const cards = (m.world as unknown as FakeWorld).cards;
  const names = cards.map((c) => c.name);
  assert.equal(new Set(names).size, names.length, 'every card has a name of its own');
  for (const name of ['ground', 'skyline', 'houseTall', 'stallBack', 'stallCounter', 'awning', 'front', 'keeper', 'customer']) assert.ok(names.includes(name), name);
  const z = (name: string) => cards.find((c) => c.name === name)!.opts.z;
  assert.ok(z('ridge') < z('skyline') && z('skyline') < z('houseShop') && z('houseShop') < z('stallBack') && z('stallBack') < z('keeper') && z('keeper') < z('stallCounter') && z('stallCounter') < z('customer') && z('customer') < z('front'), 'the horizon, the town, the houses, the stall, the two figures either side of the counter, and something to look past');
  // The art of the set draws with the pen only, the same way twice, and carries lettering.
  let lettering = 0;
  for (const card of cards) {
    if (card.source.kind !== 'art') continue;
    const once = tracingPen();
    card.source.draw(once.g);
    const twice = tracingPen();
    card.source.draw(twice.g);
    assert.deepEqual(twice.calls, once.calls, card.source.id);
    assert.ok(once.calls.some((c) => c.startsWith('piece(')), card.source.id);
    lettering += once.calls.filter((c) => c.startsWith('text(')).length;
  }
  assert.ok(lettering >= 12, `signs, labels and posters are part of the picture (${lettering})`);
  for (const card of cards) assert.ok(card.source.w <= 600 && card.source.h <= 600, `${card.source.id} fits one sheet (${card.source.w} × ${card.source.h})`);
  assert.equal(showcaseClock.cue('hand', {end: true}), 168);
  assert.equal(showcaseClock.cue('and it shows'), 204);
});
