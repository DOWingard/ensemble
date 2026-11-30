// Where the cuts go after a voiceover was replaced: a beat whose audio only moved keeps its length
// and word frames (and with them its clip), a beat that was read again with the same words gets
// new frames, and a copy of the same audio at another level leaves every frame where it was.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {WhisperWord} from '../server/build/text';
import {beatSlots, gridFor, gridProblem, planProblem, projectionOf, sceneWords, stampGrid} from '../server/build/timing';
import {diffTranscripts} from '../server/revoice/diff';
import {localMap, measureShift, median, planRetime} from '../server/revoice/retime';
import {DIFF} from '../server/revoice/tokens';
import type {VoiceTimings} from '../shared/types';
import {NARRATIONS, TAKE, TAKE_SECONDS, alignedTimings, later, projectWith, reheard, say, scriptTimings, seeded, swap, whisperJson} from './fixtures/revoice/synth';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-retime-'));
test.after(() => fs.rmSync(root, {recursive: true, force: true}));

const built = (narrations: string[], take: WhisperWord[][], seconds: number, fps: number) => {
  const oldWhisper = whisperJson(...take);
  return {narrations, oldWhisper, oldTimings: gridFor(alignedTimings(narrations, oldWhisper, seconds).timings, fps), fps};
};
const three = (fps = 30) => built(NARRATIONS, TAKE(), TAKE_SECONDS, fps);

/** A replacement from end to end, without files: compare, write the narration of changed beats,
 * align it to the new transcript, plan the grid and stamp it. */
const replaced = (base: ReturnType<typeof built>, take: WhisperWord[][], seconds: number) => {
  const newWhisper = whisperJson(...take);
  const diff = diffTranscripts({...base, newWhisper});
  const left = base.narrations.map((_, b) => b).filter((b) => !diff.removed.includes(b));
  const narrations = left.map((b) => diff.narration[b] ?? base.narrations[b]);
  const aligned = alignedTimings(narrations, newWhisper, seconds);
  const plan = planRetime(base.oldTimings, aligned.timings, diff, base.fps, {oldBeat: left});
  assert.equal(planProblem(aligned.timings, plan.plan), null, 'the plan fits the new timings');
  const stamped = stampGrid(aligned.timings, base.fps, plan.plan);
  assert.equal(gridProblem(stamped.timings), null);
  assert.equal(stamped.kept, plan.verdicts.filter((v) => v === 'kept').length);
  return {diff, plan, next: stamped.timings, raw: aligned.timings, matchRate: aligned.matchRate, left};
};
const cutsOf = (t: VoiceTimings, fps: number) => {
  const slots = beatSlots(t, fps);
  return [...slots.map((s) => s.from), slots[slots.length - 1].from + slots[slots.length - 1].frames];
};

// ---------------------------------------------------------------- measuring a shift

test('a beat moved as a block when enough of its words agree on one shift', () => {
  assert.deepEqual(measureShift([], 5, 30), {pairs: 0, delta: null, rigid: false});
  assert.deepEqual(measureShift([0.6, 0.6, 0.6, 0.6, 0.6], 5, 30), {pairs: 5, delta: 0.6, rigid: true});
  // Two steps of wobble on every word still agree.
  assert.equal(measureShift([0.56, 0.64, 0.6, 0.58, 0.62, 0.64, 0.56], 7, 30).rigid, true);
  // Half the words 60 ms and more off the shift: read again.
  assert.equal(measureShift([0.5, 0.5, 0.6, 0.7, 0.7, 0.7], 6, 30).rigid, false);
  // One word in ten far off is an outlier; two in ten are not.
  assert.equal(measureShift([0, 0, 0, 0, 0, 0, 0, 0, 0, 0.3], 10, 30).rigid, true);
  assert.equal(measureShift([0, 0, 0, 0, 0, 0, 0, 0, 0.3, 0.3], 10, 30).rigid, false);
  // Too few words measured: at least three (or all, in a shorter beat) and six in ten.
  assert.equal(measureShift([0.6, 0.6], 5, 30).rigid, false);
  assert.equal(measureShift([0.6, 0.6], 2, 30).rigid, true);
  assert.equal(measureShift([0.6, 0.6, 0.6, 0.6, 0.6], 10, 30).rigid, false);
  assert.equal(measureShift([0.6, 0.6, 0.6, 0.6, 0.6, 0.6], 10, 30).rigid, true);
  // Where a frame is longer than the tolerance, a deviation below one frame does not count.
  assert.equal(measureShift([0, 0.14, 0, 0.14, 0.14, 0], 6, 30).rigid, false);
  assert.equal(measureShift([0, 0.14, 0, 0.14, 0.14, 0], 6, 10).rigid, true);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), 0);
});

// ---------------------------------------------------------------- the same audio

test('the same take at another level: nothing moves, at 30 and at 60 frames a second', () => {
  for (const fps of [30, 60]) {
    const base = three(fps);
    const before = cutsOf(base.oldTimings, fps);
    for (let seed = 1; seed <= 25; seed++) {
      const take = TAKE().map((run, k) => reheard(run, seed * 10 + k, 2));
      const r = replaced(base, take, TAKE_SECONDS);
      assert.equal(r.plan.identity, true, `seed ${seed} at ${fps} fps`);
      assert.deepEqual(r.plan.verdicts, ['kept', 'kept', 'kept']);
      assert.deepEqual(r.plan.shifts, [0, 0, 0]);
      assert.deepEqual(r.plan.plan.cuts, before);
      // Stamped anyway, every beat is what it was: length, text and every word frame.
      for (let b = 0; b < 3; b++) assert.deepEqual(projectionOf(r.next, fps, b), projectionOf(base.oldTimings, fps, b), `seed ${seed}: beat ${b}`);
    }
  }
});

test('the same take with a mishearing, a hesitation and a lost word is still the same take', () => {
  for (const fps of [30, 60]) {
    const base = three(fps);
    for (let seed = 1; seed <= 10; seed++) {
      const [a, b, c] = TAKE().map((run, k) => reheard(run, seed * 10 + k, 1));
      const r = replaced(base, [a, swap(b, 1, 'taught', 0.45), [{word: ' uh', start: 4.7, end: 4.8, probability: 0.4}], c], TAKE_SECONDS);
      assert.equal(r.diff.beats.some((x) => x.changed), false);
      assert.equal(r.plan.identity, true, `seed ${seed} at ${fps} fps`);
    }
  }
});

test('a kept word is never far from its sound', () => {
  const base = three(30);
  for (let seed = 1; seed <= 25; seed++) {
    const take = TAKE().map((run, k) => reheard(run, seed * 10 + k, 2));
    const r = replaced(base, take, TAKE_SECONDS);
    for (let b = 0; b < 3; b++) {
      const kept = sceneWords(r.next, 30, b);
      const sounds = sceneWords(r.raw, 30, b);
      // Two steps (40 ms) are just over one frame; rounding adds at most one more.
      kept.forEach((w, k) => assert.ok(Math.abs(w.frame - sounds[k].frame) <= 2, `seed ${seed}: ${w.word} is ${w.frame - sounds[k].frame} frames from its sound`));
    }
  }
});

// ---------------------------------------------------------------- audio that moved

test('the whole recording starts later: every beat after the first keeps its frames', () => {
  const base = three();
  const r = replaced(base, TAKE().map((run) => later(run, 0.6)), TAKE_SECONDS + 0.6);
  assert.deepEqual(r.plan.shifts, [18, 18, 18]);
  assert.deepEqual(r.plan.plan.cuts, [0, 97, 163, 246]);
  // The first beat got a longer lead-in, so it is not what it was.
  assert.deepEqual(r.plan.verdicts, ['retimed', 'kept', 'kept']);
  assert.equal(r.plan.identity, false);
  for (const b of [1, 2]) assert.deepEqual(projectionOf(r.next, 30, b), projectionOf(base.oldTimings, 30, b));
  assert.equal(projectionOf(r.next, 30, 0)?.frames, 97);
});

test('one beat reworded and the rest pushed later: only that beat gets new frames', () => {
  const base = three();
  const [, b, c] = TAKE();
  const r = replaced(base, [say('We raised 30 million dollars in March.', 0.5), later(b, 0.6), later(c, 0.6)], TAKE_SECONDS + 0.6);
  assert.deepEqual(r.diff.beats.map((x) => x.changed), [true, false, false]);
  assert.equal(r.matchRate, 1, 'the new narration is found word for word');
  assert.deepEqual(r.plan.shifts, [null, 18, 18]);
  assert.deepEqual(r.plan.plan.cuts, [0, 97, 163, 246]);
  assert.deepEqual(r.plan.verdicts, ['changed', 'kept', 'kept']);
  assert.deepEqual(r.plan.plan.keep.map((k) => [k.beat, k.frames]), [[1, 66], [2, 83]]);
  for (const beat of [1, 2]) assert.deepEqual(projectionOf(r.next, 30, beat), projectionOf(base.oldTimings, 30, beat));
  assert.deepEqual(projectionOf(r.next, 30, 0)?.words.map((w) => w.word), ['we', 'raised', 'thirty', 'million', 'dollars', 'in', 'march']);
  // The seconds say where the kept beats now are in the audio.
  assert.deepEqual([r.next.beats[1].start, r.next.beats[1].from, r.next.beats[2].from], [3.6, 97, 163]);
});

test('a beat read again more slowly, same words: new frames for it, none for its neighbours', () => {
  const base = three();
  const [a, , c] = TAKE();
  const r = replaced(base, [a, say('Nobody um thought it would work.', 3.0, {step: 0.4}), later(c, 0.8)], TAKE_SECONDS + 0.8);
  assert.deepEqual(r.diff.beats.map((x) => x.changed), [false, false, false]);
  assert.deepEqual(r.diff.beats.map((x) => x.rigid), [true, false, true]);
  assert.deepEqual(r.plan.shifts, [0, null, 24]);
  assert.deepEqual(r.plan.plan.cuts, [0, 79, 169, 252]);
  assert.deepEqual(r.plan.verdicts, ['kept', 'retimed', 'kept']);
  for (const beat of [0, 2]) assert.deepEqual(projectionOf(r.next, 30, beat), projectionOf(base.oldTimings, 30, beat));
  assert.deepEqual(sceneWords(base.oldTimings, 30, 1).map((w) => w.frame), [11, 20, 29, 38, 47]);
  assert.deepEqual(sceneWords(r.next, 30, 1).map((w) => w.frame), [11, 35, 47, 59, 71]);

  // Something placed on a word of the old scene is found on the same word of the new one.
  const map = localMap(base.oldTimings, r.next, 30, 1, 'retimed');
  assert.deepEqual([0, 11, 20, 29, 38, 47, 66].map(map), [0, 11, 35, 47, 59, 71, 90]);
  assert.equal(map(24.5), 41);
  assert.equal(map(-3), 0);
  assert.equal(map(500), 90);
  for (let f = 1; f <= 66; f++) assert.ok(map(f) >= map(f - 1), `frame ${f} does not go backwards`);
  // A kept scene maps onto itself; a changed one keeps the frame while the new scene lasts.
  assert.deepEqual([0, 30, 65].map(localMap(base.oldTimings, r.next, 30, 0, 'kept')), [0, 30, 65]);
  assert.deepEqual([0, 30, 89, 90, 400].map(localMap(base.oldTimings, r.next, 30, 1, 'changed')), [0, 30, 89, 89, 89]);
});

test('a word added before a beat moves that beat as a block; the pause before it belongs to the beat before', () => {
  const base = three();
  const [a, b, c] = TAKE();
  const r = replaced(base, [a, b, say('And', 5.2), later(c, 0.3)], TAKE_SECONDS + 0.3);
  assert.deepEqual(r.diff.beats.map((x) => [x.changed, x.light]), [[false, 0], [false, 0], [false, 0.25]]);
  assert.deepEqual(r.plan.shifts, [0, 0, 9]);
  assert.deepEqual(r.plan.plan.cuts, [0, 79, 154, 237]);
  assert.deepEqual(r.plan.verdicts, ['kept', 'retimed', 'kept']);
  for (const beat of [0, 2]) assert.deepEqual(projectionOf(r.next, 30, beat), projectionOf(base.oldTimings, 30, beat));
  // The beat before only got a longer tail: its words are on the frames they were on.
  assert.deepEqual(sceneWords(r.next, 30, 1), sceneWords(base.oldTimings, 30, 1));
  assert.equal(projectionOf(r.next, 30, 1)?.frames, 75);
});

test('two beats that moved by nearly the same amount move together', () => {
  const base = three();
  const [a, b, c] = TAKE();
  // 0.60 s and 0.63 s: the same shift, as far as a transcript can tell.
  const r = replaced(base, [a, later(b, 0.6), later(c, 0.63)], TAKE_SECONDS + 0.63);
  assert.deepEqual(r.plan.shifts, [0, 18, 18]);
  assert.deepEqual(r.plan.verdicts, ['retimed', 'kept', 'kept']);
  // 0.6 s and 0.8 s are two shifts: the pause between the two beats grew, and the earlier beat takes it.
  const apart = replaced(base, [a, later(b, 0.6), later(c, 0.8)], TAKE_SECONDS + 0.8);
  assert.deepEqual(apart.plan.shifts, [0, 18, 24]);
  assert.deepEqual(apart.plan.plan.cuts, [0, 97, 169, 252]);
  assert.deepEqual(apart.plan.verdicts, ['retimed', 'retimed', 'kept']);
});

test('a beat removed: the beats that are left keep their frames under their new numbers', () => {
  const base = three();
  const [a, , c] = TAKE();
  const r = replaced(base, [a, later(c, -2.2)], TAKE_SECONDS - 2.2);
  assert.deepEqual(r.left, [0, 2]);
  assert.deepEqual(r.plan.shifts, [0, -66]);
  assert.deepEqual(r.plan.plan.cuts, [0, 79, 162]);
  assert.deepEqual(r.plan.verdicts, ['kept', 'kept']);
  assert.equal(r.plan.identity, false);
  assert.deepEqual(projectionOf(r.next, 30, 0), projectionOf(base.oldTimings, 30, 0));
  assert.deepEqual(projectionOf(r.next, 30, 1), projectionOf(base.oldTimings, 30, 2));
});

test('the video never ends before the audio, nor long after it', () => {
  const base = three();
  // The same words, but the recording now runs three seconds longer than the old video.
  const long = replaced(base, TAKE(), 11);
  assert.deepEqual(long.plan.plan.cuts, [0, 79, 145, 348]);
  assert.deepEqual(long.plan.verdicts, ['kept', 'kept', 'retimed']);
  assert.equal(long.plan.identity, false);
});

test('timings that were never given a grid, or one for another frame rate, are compared by their seconds', () => {
  const base = three(30);
  const bare = alignedTimings(NARRATIONS, base.oldWhisper, TAKE_SECONDS).timings;
  const [, b, c] = TAKE();
  for (const old of [bare, gridFor(bare, 60)]) {
    const newWhisper = whisperJson(say('We raised 30 million dollars in March.', 0.5), later(b, 0.6), later(c, 0.6));
    const diff = diffTranscripts({narrations: NARRATIONS, oldWhisper: base.oldWhisper, newWhisper, oldTimings: old, fps: 30});
    const raw = alignedTimings([diff.narration[0] as string, NARRATIONS[1], NARRATIONS[2]], newWhisper, TAKE_SECONDS + 0.6).timings;
    const plan = planRetime(old, raw, diff, 30);
    assert.deepEqual(plan.plan.cuts, [0, 97, 163, 246]);
    assert.deepEqual(plan.verdicts, ['changed', 'kept', 'kept']);
    const next = gridFor(raw, 30, plan.plan);
    for (const beat of [1, 2]) assert.deepEqual(projectionOf(next, 30, beat), projectionOf(old, 30, beat));
  }
});

test('whatever the new timings look like, the plan can be stamped', () => {
  const base = three();
  const diff = diffTranscripts({...base, newWhisper: base.oldWhisper});
  const rnd = seeded(7);
  for (let round = 0; round < 200; round++) {
    const raw = alignedTimings(NARRATIONS, base.oldWhisper, TAKE_SECONDS).timings;
    // Beats that overlap, run backwards or have no length, and a recording of any length.
    raw.beats = raw.beats.map((b) => {
      const start = Math.round(rnd() * 8000) / 1000;
      return {...b, start, end: Math.round((start + (rnd() - 0.3) * 3) * 1000) / 1000};
    });
    raw.audio = {...raw.audio, duration: Math.round(rnd() * 9000) / 1000};
    const plan = planRetime(base.oldTimings, raw, diff, 30);
    assert.equal(planProblem(raw, plan.plan), null, `round ${round}`);
    assert.equal(gridProblem(gridFor(raw, 30, plan.plan)), null, `round ${round}`);
    assert.equal(plan.plan.keep.length, plan.verdicts.filter((v) => v === 'kept').length);
  }
});

test('a plan needs the comparison and the timings it was made for', () => {
  const base = three();
  const diff = diffTranscripts({...base, newWhisper: base.oldWhisper});
  const raw = alignedTimings(NARRATIONS, base.oldWhisper, TAKE_SECONDS).timings;
  const two = alignedTimings(NARRATIONS.slice(0, 2), whisperJson(...TAKE().slice(0, 2)), 5).timings;
  assert.throws(() => planRetime(two, raw, diff, 30), /the comparison has 3 beats, the old timings 2/);
  assert.throws(() => planRetime(base.oldTimings, raw, diff, 30, {oldBeat: [0, 1]}), /2 old beats were named for 3 new beats/);
  assert.throws(() => planRetime(base.oldTimings, raw, diff, 30, {oldBeat: [0, 2, 1]}), /new beat 2 cannot continue old beat 1/);
  assert.throws(() => planRetime(base.oldTimings, raw, diff, 30, {oldBeat: [0, 1, 3]}), /new beat 2 cannot continue old beat 3/);
  assert.equal(DIFF.SHIFT_NOISE_S, 0.05);
});

// ---------------------------------------------------------------- with the aligner itself

test('the timings used in these tests are the ones the aligner writes', () => {
  const cases: [string[], WhisperWord[][], number][] = [
    [NARRATIONS, TAKE(), TAKE_SECONDS],
    // A word the recording does not have, numbers written with signs, a hyphenated word.
    [['We really raised $20 from 70% of them.', 'A state-of-the-art result, twenty-five times over.'], [say('We raised $20 from 70% of them.', 0.4), say('A state of the art result 25 times over.', 3.5)], 8],
  ];
  cases.forEach(([narrations, take, seconds], k) => {
    const whisper = whisperJson(...take);
    const dir = projectWith(path.join(root, `parity-${k}`), narrations, whisper, seconds);
    assert.deepEqual(scriptTimings(dir), alignedTimings(narrations, whisper, seconds).timings, `case ${k}`);
  });
});

test('through the aligner: the narration written for a changed beat is found word for word, and kept beats keep their frames', () => {
  const [, b, c] = TAKE();
  const oldWhisper = whisperJson(...TAKE());
  const old = gridFor(scriptTimings(projectWith(path.join(root, 'old'), NARRATIONS, oldWhisper, TAKE_SECONDS)), 30);
  assert.deepEqual(cutsOf(old, 30), [0, 79, 145, 228]);

  const newWhisper = whisperJson(say('We raised $30 million, in March.', 0.5), later(b, 0.6), later(c, 0.6));
  const diff = diffTranscripts({narrations: NARRATIONS, oldWhisper, newWhisper, oldTimings: old, fps: 30});
  assert.deepEqual(diff.narration, ['We raised thirty million dollars, in March.', null, null]);
  const narrations = NARRATIONS.map((n, k) => diff.narration[k] ?? n);
  const raw = scriptTimings(projectWith(path.join(root, 'new'), narrations, newWhisper, TAKE_SECONDS + 0.6));
  // The aligner hears "$30 million" as thirty, dollars, million: two words out of place, none missing.
  assert.deepEqual(raw.words.filter((w) => !w.matched).map((w) => w.word), ['million', 'dollars']);
  const plan = planRetime(old, raw, diff, 30);
  assert.deepEqual(plan.verdicts, ['changed', 'kept', 'kept']);
  const next = gridFor(raw, 30, plan.plan);
  assert.equal(gridProblem(next), null);
  for (const beat of [1, 2]) assert.deepEqual(projectionOf(next, 30, beat), projectionOf(old, 30, beat));
});
