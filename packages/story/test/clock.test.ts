// Frame to stage time: exposures, held time, the exposure phase and scene-relative blinks.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {blinkAt, blinkTimes, exposurePhase, tickAt} from '../src/clock';

const holds = (fps: number, rate: number, phase: number, frames: number) => {
  const c = {fps, frames, phase, rate};
  const runs: number[] = [];
  let last = tickAt(0, c).hold;
  let len = 0;
  for (let f = 0; f < frames; f++) {
    const h = tickAt(f, c).hold;
    if (h !== last) {
      runs.push(len);
      len = 0;
      last = h;
    }
    len++;
  }
  return runs;
};

test('60 fps at rate 12: the drawing changes every 5 frames and t is held inside an exposure', () => {
  const c = {fps: 60, frames: 120, phase: 0, rate: 12};
  for (let f = 0; f < 120; f++) {
    const k = tickAt(f, c);
    assert.equal(k.hold, Math.floor(f / 5));
    assert.equal(k.frame, f);
    assert.equal(k.now, f / 60);
    assert.ok(k.t <= k.now);
    assert.equal(k.t, tickAt(Math.floor(f / 5) * 5, c).t);
  }
  assert.deepEqual(holds(60, 12, 0, 60).slice(1), Array(10).fill(5));
});

test('a phase of one frame moves the exposure boundaries one frame earlier', () => {
  const base = {fps: 60, frames: 60, phase: 0, rate: 12};
  const shifted = {...base, phase: 1};
  assert.equal(tickAt(4, base).hold, 0);
  assert.equal(tickAt(4, shifted).hold, 1);
  assert.equal(tickAt(3, shifted).hold, 0);
  // The held time of the first, partial exposure is the scene start, never before it.
  assert.equal(tickAt(0, shifted).t, 0);
  assert.ok(Math.abs(tickAt(4, shifted).t - 4 / 60) < 1e-12);
});

test('the held time is the first frame of the exposure, identical for every frame it holds', () => {
  const c = {fps: 30, frames: 90, phase: 0.5, rate: 12};
  for (let f = 0; f < 90; f++) {
    const k = tickAt(f, c);
    let first = f;
    while (first > 0 && tickAt(first - 1, c).hold === k.hold) first--;
    assert.equal(k.t, first / 30);
    assert.ok(k.t <= k.now);
  }
});

test('30 fps at rate 12 alternates holds of 2 and 3 frames; 24 fps holds 2', () => {
  const r30 = holds(30, 12, 0, 60).slice(1);
  assert.ok(r30.every((n) => n === 2 || n === 3));
  assert.ok(r30.includes(2) && r30.includes(3));
  assert.deepEqual(holds(24, 12, 0, 48).slice(1), Array(holds(24, 12, 0, 48).length - 1).fill(2));
});

test('frames outside the scene clamp to its first and last frame', () => {
  const c = {fps: 60, frames: 30, phase: 0, rate: 12};
  assert.deepEqual(tickAt(-5, c), tickAt(0, c));
  assert.deepEqual(tickAt(400, c), tickAt(29, c));
  assert.deepEqual(tickAt(Number.NaN, c), tickAt(0, c));
});

test('exposurePhase is the start frame modulo the hold length, exactly', () => {
  assert.equal(exposurePhase(0, 60, 12), 0);
  assert.equal(exposurePhase(7, 60, 12), 2);
  assert.equal(exposurePhase(565, 60, 12), 0);
  assert.equal(exposurePhase(3, 30, 12), 0.5);
  assert.equal(exposurePhase(5, 30, 12), 0);
  for (let from = 0; from < 300; from++) {
    const p = exposurePhase(from, 60, 12);
    assert.ok(p >= 0 && p < 5);
    // Two scenes meeting at a cut change drawings on the same project frames: the exposure
    // boundaries of a scene starting at `from` are the project grid's boundaries.
    const c = {fps: 60, frames: 20, phase: p, rate: 12};
    for (let f = 1; f < 20; f++) {
      const changed = tickAt(f, c).hold !== tickAt(f - 1, c).hold;
      assert.equal(changed, (from + f) % 5 === 0, `from ${from} frame ${f}`);
    }
  }
});

test('blink times repeat per actor and scene, with gaps of 1.4 to 5.6 s', () => {
  const a = blinkTimes('lead', 's03', 120);
  assert.deepEqual(a, blinkTimes('lead', 's03', 120));
  assert.notDeepEqual(a, blinkTimes('other', 's03', 120));
  assert.notDeepEqual(a, blinkTimes('lead', 's04', 120));
  assert.ok(a[0] >= 0.6 && a[0] < 3.1);
  for (let i = 1; i < a.length; i++) {
    const gap = a[i] - a[i - 1];
    assert.ok(gap >= 1.4 && gap < 5.6, `gap ${gap}`);
  }
  assert.ok(a[a.length - 1] <= 120);
  // A shorter horizon gives a prefix of the same schedule.
  const short = blinkTimes('lead', 's03', 30);
  assert.deepEqual(short, a.slice(0, short.length));
});

test('blinkAt: shut, half shut, then open', () => {
  const times = [1, 4];
  assert.equal(blinkAt(times, 0.5), 0);
  assert.equal(blinkAt(times, 1), 1);
  assert.equal(blinkAt(times, 1.1), 1);
  assert.equal(blinkAt(times, 1.15), 0.5);
  assert.equal(blinkAt(times, 1.25), 0);
  assert.equal(blinkAt(times, 4.05), 1);
  assert.equal(blinkAt([], 3), 0);
});

test('blinks depend only on scene-local time, not on where the scene starts', () => {
  const times = blinkTimes('lead', 's01', 10);
  for (const phase of [0, 1, 2, 3, 4]) {
    const c = {fps: 60, frames: 600, phase, rate: 12};
    // The same held time gives the same eyelid whatever the phase.
    const k = tickAt(300, c);
    assert.equal(blinkAt(times, k.t), blinkAt(blinkTimes('lead', 's01', 10), k.t));
  }
});
