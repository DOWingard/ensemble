// What counts as a changed beat when a voiceover is replaced: other words were said. The same
// audio moved in time, played at another level or transcribed with the usual wobble changes
// nothing; a reworded beat, words added at a beat boundary and a removed beat are found, and only
// in the beats they touch. Every recording here is a synthetic transcript: nothing is transcribed.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {WhisperWord} from '../server/build/text';
import {gridFor} from '../server/build/timing';
import {alignToReference, diffTranscripts, questionOf, referenceOf, type RevoiceDiff} from '../server/revoice/diff';
import {written} from '../server/revoice/narration';
import {DIFF, heardTokens, scriptTokens, type DiffConfig} from '../server/revoice/tokens';
import {NARRATIONS, TAKE, TAKE_SECONDS, alignedTimings, later, reheard, say, seeded, swap, whisperJson} from './fixtures/revoice/synth';

const FPS = 30;

/** A project as the comparison sees it: narrations, the transcript of the voiceover it was built
 * on, and the timings stored for it (with their frame grid). */
const built = (narrations: string[], take: WhisperWord[][], seconds: number, fps = FPS) => {
  const oldWhisper = whisperJson(...take);
  return {narrations, oldWhisper, oldTimings: gridFor(alignedTimings(narrations, oldWhisper, seconds).timings, fps), fps};
};
const three = (fps = FPS) => built(NARRATIONS, TAKE(), TAKE_SECONDS, fps);
const against = (base: ReturnType<typeof built>, take: WhisperWord[][], cfg: DiffConfig = DIFF): RevoiceDiff => diffTranscripts({...base, newWhisper: whisperJson(...take)}, cfg);

const changed = (d: RevoiceDiff) => d.beats.map((b) => b.changed);
const classes = (d: RevoiceDiff) => d.beats.flatMap((b) => b.edits.map((e) => e.cls));
const weights = (d: RevoiceDiff) => d.beats.map((b) => [b.hard, b.light]);
const none = [false, false, false];

/** One beat said once, then said again with other timing (so nothing about it is "the same audio"). */
const reread = (narration: string, heard: string, o: {p?: number} = {}) => {
  const base = built([narration], [say(narration, 0.5)], 12);
  return against(base, [say(heard, 0.7, {step: 0.37, len: 0.3, p: o.p})]);
};

// ---------------------------------------------------------------- nothing was said differently

test('the same transcript: no beat changed, nothing to ask', () => {
  const d = against(three(), TAKE());
  assert.deepEqual(changed(d), none);
  assert.equal(d.stats.parts, 0);
  assert.deepEqual(d.beats.map((b) => b.range), [[0, 6], [6, 11], [11, 16]]);
  assert.deepEqual(d.beats.map((b) => [b.nRef, b.pairs, b.rigid, b.delta]), [[6, 6, true, 0], [5, 5, true, 0], [5, 5, true, 0]]);
  assert.deepEqual(d.narration, [null, null, null]);
  assert.deepEqual(d.removed, []);
  assert.equal(d.structure, null);
  assert.equal(questionOf(d), null);
});

test('unchanged audio shifted in time: no beat changed, and each beat reports how far it moved', () => {
  const [a, b, c] = TAKE();
  // The whole recording starts later.
  const whole = against(three(), [later(a, 0.6), later(b, 0.6), later(c, 0.6)]);
  assert.deepEqual(changed(whole), none);
  assert.equal(whole.stats.parts, 0);
  assert.deepEqual(whole.beats.map((x) => [x.rigid, Math.round((x.delta as number) * 1000)]), [[true, 600], [true, 600], [true, 600]]);
  // A pause was lengthened, another shortened: beats move by different amounts.
  const pauses = against(three(), [a, later(b, 0.6), later(c, -0.3)]);
  assert.deepEqual(changed(pauses), none);
  assert.equal(pauses.stats.parts, 0);
  assert.deepEqual(pauses.beats.map((x) => [x.rigid, Math.round((x.delta as number) * 1000)]), [[true, 0], [true, 600], [true, -300]]);
  assert.deepEqual(pauses.narration, [null, null, null]);
  assert.equal(questionOf(pauses), null);
});

test('a level-only change: the same words with wobbling boundaries and probabilities change nothing', () => {
  for (const fps of [30, 60]) {
    for (let seed = 1; seed <= 25; seed++) {
      const take = TAKE().map((run, k) => reheard(run, seed * 10 + k, 2));
      const d = against(three(fps), take);
      assert.deepEqual(changed(d), none, `seed ${seed} at ${fps} fps`);
      assert.equal(d.stats.parts, 0);
      assert.ok(d.beats.every((b) => b.rigid && Math.abs(b.delta as number) < 0.041), `seed ${seed}: every beat is where it was`);
    }
  }
});

test('a level-only change with the mistakes transcription makes by itself still changes nothing', () => {
  for (let seed = 1; seed <= 25; seed++) {
    const [a, b, c] = TAKE().map((run, k) => reheard(run, seed * 10 + k, 1));
    // "taught" for "thought", unsure; a hesitation heard in the pause; a word made up in the noise
    // after the last one; "numbers" heard as "number"; a quiet "in" lost.
    const noisy = [
      a.slice(0, 4).concat(a.slice(5)),
      swap(b, 1, 'taught', 0.45),
      [{word: ' uh', start: 4.7, end: 4.8, probability: 0.4}],
      swap(c, 2, 'number', 0.6),
      [{word: ' you', start: 6.9, end: 7.0, probability: 0.2}],
    ];
    const base = three();
    // The old transcription was not sure of that "in" either.
    base.oldWhisper.segments![0].words![4].probability = 0.5;
    const d = against(base, noisy);
    assert.deepEqual(changed(d), none, `seed ${seed}`);
    assert.deepEqual(weights(d), [[0, 0], [0, 0], [0, 0]], `seed ${seed}: nothing weighs anything`);
    assert.deepEqual(classes(d), ['vetoed', 'vetoed', 'vetoed', 'edge'], `seed ${seed}`);
    assert.deepEqual(d.narration, [null, null, null]);
    assert.equal(questionOf(d), null);
  }
});

// ---------------------------------------------------------------- something was said differently

test('one beat reworded: that beat changed, the others did not, and its narration is what was said', () => {
  const [, b, c] = TAKE();
  const d = against(three(), [say('We raised 30 million dollars in March.', 0.5), later(b, 0.3), later(c, 0.3)]);
  assert.deepEqual(changed(d), [true, false, false]);
  assert.deepEqual(weights(d), [[2, 0], [0, 0], [0, 0]]);
  assert.deepEqual(d.beats[0].edits, [
    {cls: 'hard', old: '20', new: '30', weight: 1, unsure: false},
    {cls: 'hard', old: '', new: 'dollars', weight: 1, unsure: false},
  ]);
  assert.deepEqual(d.narration, ['We raised thirty million dollars in March.', null, null]);
  assert.deepEqual(d.beats.map((x) => x.range), [[0, 7], [7, 12], [12, 17]]);
  assert.deepEqual(d.beats.slice(1).map((x) => [x.rigid, Math.round((x.delta as number) * 1000)]), [[true, 300], [true, 300]]);
  assert.equal(d.structure, null);
  assert.deepEqual(questionOf(d), {kind: 'confirm'});
});

test('a reworded middle beat does not leak into its neighbours', () => {
  const [a, , c] = TAKE();
  const d = against(three(), [a, say('Everybody knew it would fail.', 3.0), c]);
  assert.deepEqual(changed(d), [false, true, false]);
  assert.deepEqual(weights(d), [[0, 0], [3, 0], [0, 0]]);
  assert.deepEqual(d.narration, [null, 'Everybody knew it would fail.', null]);
});

test('words inserted at a beat boundary go to the beat they were said with', () => {
  const [a, b, c] = TAKE();
  // Said right before the second beat, after the pause: they open that beat.
  const before = against(three(), [a, say('Frankly speaking,', 3.0), later(b, 0.6), later(c, 0.6)]);
  assert.deepEqual(changed(before), [false, true, false]);
  assert.deepEqual(before.beats.map((x) => x.range), [[0, 6], [6, 13], [13, 18]]);
  assert.deepEqual(before.narration, [null, 'Frankly speaking, Nobody thought it would work.', null]);
  assert.deepEqual(before.beats[1].edits, [{cls: 'hard', old: '', new: 'Frankly speaking,', weight: 2, unsure: false}]);
  // Said right after the first beat, before the pause: they close that beat.
  const after = against(three(), [a, say('last year.', 2.3), later(b, 0.6), later(c, 0.6)]);
  assert.deepEqual(changed(after), [true, false, false]);
  assert.deepEqual(after.beats.map((x) => x.range), [[0, 8], [8, 13], [13, 18]]);
  assert.deepEqual(after.narration, ['We raised 20 million in March. last year.', null, null]);
  // One run with a pause in it is split at the pause.
  const both = against(three(), [a, say('last year.', 2.3), say('Frankly speaking,', 3.6), later(b, 1.2), later(c, 1.2)]);
  assert.deepEqual(changed(both), [true, true, false]);
  assert.deepEqual(both.beats.map((x) => x.range), [[0, 8], [8, 15], [15, 20]]);
});

test('between two equally long pauses, an inserted word continues the beat before it', () => {
  const [a, b, c] = TAKE();
  // 0.40 s before the word, 0.42 s after it: the same pause, as far as a transcript can tell.
  const tie = against(three(), [a, [{word: ' Seriously.', start: 2.65, end: 2.9, probability: 0.95}], later(b, 0.32), later(c, 0.32)]);
  assert.deepEqual(changed(tie), [true, false, false]);
  // 0.40 s before, 0.30 s after: it belongs to what follows.
  const next = against(three(), [a, [{word: ' Seriously,', start: 2.65, end: 2.9, probability: 0.95}], later(b, 0.2), later(c, 0.2)]);
  assert.deepEqual(changed(next), [false, true, false]);
});

test('a new passage is reported with the scene it attached to and how it begins', () => {
  const [a, b, c] = TAKE();
  const passage = 'What nobody tells you is that the first cheque took eleven months and four rejections to arrive.';
  const added = say(passage, 3.0);
  const dt = added[added.length - 1].end + 0.3 - 3.0;
  const d = against(three(), [a, added, later(b, dt), later(c, dt)]);
  assert.deepEqual(changed(d), [false, true, false]);
  assert.deepEqual(d.structure, {kind: 'inserted', beat: 1, passage: 'What nobody tells you is that the first'});
  assert.deepEqual(questionOf(d), {kind: 'inserted', scene: 2, passage: 'What nobody tells you is that the first'});
  assert.equal(d.narration[1], `${passage} Nobody thought it would work.`);
  // Eleven words are a rewording, not a passage.
  const short = say('What nobody tells you is that it took eleven months.', 3.0);
  const few = against(three(), [a, short, later(b, 4), later(c, 4)]);
  assert.equal(few.structure, null);
  assert.deepEqual(questionOf(few), {kind: 'confirm'});
});

test('a beat removed: it is reported as gone, and the beats around it did not change', () => {
  const [a, , c] = TAKE();
  const d = against(three(), [a, later(c, -2.2)]);
  assert.deepEqual(d.removed, [1]);
  assert.deepEqual(changed(d), [false, true, false]);
  assert.deepEqual(d.beats.map((x) => x.range), [[0, 6], [6, 6], [6, 11]]);
  assert.deepEqual(d.structure, {kind: 'empty', beat: 1});
  assert.deepEqual(questionOf(d), {kind: 'structure', reason: 'empty', scene: 2});
  assert.deepEqual(d.narration, [null, '', null]);
  assert.deepEqual([d.beats[2].rigid, Math.round((d.beats[2].delta as number) * 1000)], [true, -2200]);
  // Only a hesitation where the beat was: still gone.
  const hum = against(three(), [a, [{word: ' um', start: 3.0, end: 3.2, probability: 0.8}], later(c, -2.2)]);
  assert.deepEqual(hum.removed, [1]);
  // The first and the last beat can go as well.
  assert.deepEqual(against(three(), TAKE().slice(1)).removed, [0]);
  assert.deepEqual(against(three(), TAKE().slice(0, 2)).removed, [2]);
  // Nothing was said at all: every beat is gone.
  const silent = diffTranscripts({...three(), newWhisper: {segments: []}});
  assert.deepEqual(silent.removed, [0, 1, 2]);
  assert.deepEqual(silent.structure, {kind: 'empty', beat: 0});
});

test('a beat whose only word was misheard over unchanged audio is not gone', () => {
  const narrations = ['We raised 20 million in March.', 'Yes.', 'Then the numbers came in.'];
  const take = [say(narrations[0], 0.5), say('Yes.', 3.0), say(narrations[2], 4.0)];
  const base = built(narrations, take, 6);
  const d = against(base, [take[0], swap(take[1], 0, 'Yeah.', 0.5), take[2]]);
  assert.deepEqual([changed(d), classes(d), d.removed, d.structure], [none, ['vetoed'], [], null]);
  // Really gone: nothing is said where it was, and what follows comes sooner.
  assert.deepEqual(against(base, [take[0], later(take[2], -0.8)]).removed, [1]);
});

test('a beat that grew far beyond its length took in a passage, even in pieces', () => {
  const [a, b, c] = TAKE();
  // Nine new words before, eight inside, nine after the old ones: no run of twelve, 31 words where 5 were.
  const grown = [
    ...say('Looking back at those long first few years honestly', 3.0),
    b[0],
    b[1],
    ...say('even for one second during all of that', 6.0),
    b[2],
    b[3],
    b[4],
  ].map((w, k) => ({...w, start: 3 + k * 0.3, end: 3.25 + k * 0.3}));
  const d = against(three(), [a, grown, say('and neither did anyone we asked for money then', 9.6), later(c, 10)]);
  assert.ok(d.beats[1].edits.every((e) => e.new.split(' ').length < DIFF.INSERT_TOKENS));
  assert.deepEqual(d.beats[1].range, [6, 37]);
  assert.equal(d.structure?.kind, 'inserted');
  assert.equal(d.structure?.beat, 1);
  assert.equal(d.structure?.passage, 'Looking back at those long first few years');
});

test('more than half of the beats changed: the question says so', () => {
  const [, , c] = TAKE();
  const d = against(three(), [say('We lost 20 million in March.', 0.5), say('Everybody thought it would work.', 3.0), c]);
  assert.deepEqual(changed(d), [true, true, false]);
  assert.deepEqual(questionOf(d), {kind: 'many'});
});

// ---------------------------------------------------------------- what a re-read may vary for free

test('hesitations, repeats and words written as one or as two are free', () => {
  const um = reread('Nobody thought it would work.', 'Nobody um thought it uh would work.');
  assert.deepEqual([um.beats[0].changed, um.stats.parts], [false, 0]);
  assert.deepEqual(um.drop, [false, true, false, false, true, false, false]);

  const word = reread('Nobody thought it would work.', 'Nobody thought it it would work.');
  assert.deepEqual([word.beats[0].changed, classes(word), weights(word)], [false, ['stutter'], [[0, 0]]]);
  const phrase = reread('Nobody thought it would work.', 'Nobody thought it would it would work.');
  assert.deepEqual([phrase.beats[0].changed, classes(phrase)], [false, ['stutter']]);

  for (const [narration, heard] of [
    ['The startup grew fast.', 'The start up grew fast.'],
    ['The start up grew fast.', 'The startup grew fast.'],
    ['It is a break through moment.', 'It is a breakthrough moment.'],
  ]) {
    const d = reread(narration, heard);
    assert.deepEqual([d.beats[0].changed, classes(d), weights(d)], [false, ['join'], [[0, 0]]], heard);
  }
});

test('the same number written another way is free, another number is not', () => {
  for (const [narration, heard] of [
    ['In twenty twenty four we grew.', 'In 2024 we grew.'],
    ['In 2024 we grew.', 'In twenty twenty four we grew.'],
    ['It cost fifteen hundred dollars.', 'It cost $1500.'],
    ['We hired one thousand people.', 'We hired 1,000 people.'],
  ]) {
    const d = reread(narration, heard);
    assert.deepEqual([d.beats[0].changed, classes(d), weights(d)], [false, ['numeral'], [[0, 0]]], heard);
  }
  // Written with signs or in words: the same tokens, no difference at all.
  for (const [narration, heard] of [
    ['We raised $20 from 70% of them.', 'We raised twenty dollars from seventy percent of them.'],
    ['We raised two million dollars.', 'We raised $2 million.'],
    ['About twenty-five people came.', 'About 25 people came.'],
  ]) {
    const d = reread(narration, heard);
    assert.deepEqual([d.beats[0].changed, d.stats.parts], [false, 0], heard);
  }
  const other = reread('In twenty twenty four we grew.', 'In 2025 we grew.');
  assert.equal(other.beats[0].changed, true);
  assert.deepEqual(classes(other), ['hard']);
});

test('words the transcription makes up before the first and after the last word are free when it doubts them', () => {
  const base = built(['Nobody thought it would work.'], [say('Nobody thought it would work.', 0.5)], 6);
  const take = say('Nobody thought it would work.', 0.9, {step: 0.37});
  const doubted = against(base, [[{word: ' Thanks', start: 0.1, end: 0.4, probability: 0.2}], take, [{word: ' you.', start: 3.4, end: 3.6, probability: 0.3}]]);
  assert.deepEqual([doubted.beats[0].changed, classes(doubted)], [false, ['edge', 'edge']]);
  assert.deepEqual(doubted.drop, [true, false, false, false, false, false, true]);
  // The same words, clearly heard, were said.
  const sure = against(base, [[{word: ' Thanks', start: 0.1, end: 0.4, probability: 0.9}], take]);
  assert.deepEqual([sure.beats[0].changed, classes(sure)], [true, ['hard']]);
  // A doubted word in the middle is not an invention at an edge.
  const middle = against(base, [take.slice(0, 2), [{word: ' maybe', start: 1.55, end: 1.62, probability: 0.2}], take.slice(2)]);
  assert.deepEqual([middle.beats[0].changed, classes(middle)], [true, ['hard']]);
  assert.equal(middle.beats[0].edits[0].unsure, true);
});

test('function words weigh a quarter each and change a beat only in numbers', () => {
  const one = reread('Nobody thought it would work.', 'Nobody thought that it would work.');
  assert.deepEqual([one.beats[0].changed, classes(one), weights(one)], [false, ['function'], [[0, 0.25]]]);

  const narration = 'We built the tool and the team and the plan and the brand.';
  const five = reread(narration, 'We built tool and team and plan brand.');
  assert.deepEqual([five.beats[0].changed, weights(five)], [false, [[0, 1.25]]]);
  const six = reread(narration, 'We built tool team and plan brand.');
  assert.deepEqual([six.beats[0].changed, weights(six)], [true, [[0, 1.5]]]);
  assert.equal(six.narration[0], 'We built tool team and plan brand.');

  // A long beat tolerates more: 6 % of its words.
  const long = Array.from({length: 10}, (_, k) => `the item${k} and the thing${k}`).join(' ');
  const drop = (count: number) => {
    let left = count;
    return long
      .split(' ')
      .filter((w) => !(w === 'the' && left-- > 0))
      .join(' ');
  };
  assert.equal(long.split(' ').length, 50);
  assert.deepEqual([reread(long, drop(8)).beats[0].changed, reread(long, drop(8)).beats[0].light], [false, 2]);
  assert.deepEqual([reread(long, drop(13)).beats[0].changed, reread(long, drop(13)).beats[0].light], [true, 3.25]);
});

test('homophones and other forms of a word weigh a half each', () => {
  const their = reread('Their numbers came in.', 'There numbers came in.');
  assert.deepEqual([their.beats[0].changed, classes(their), weights(their)], [false, ['variant'], [[0, 0.5]]]);
  const two = reread('We raise funds and ship products.', 'We raised funds and shipped products.');
  assert.deepEqual([two.beats[0].changed, weights(two)], [false, [[0, 1]]]);
  const flips = reread('We raise funds and ship products.', 'We raised fund and shipped products.');
  assert.deepEqual([flips.beats[0].changed, weights(flips)], [true, [[0, 1.5]]]);
});

test('a negation, a pronoun, a name or a number that changed always changes the beat', () => {
  for (const [narration, heard] of [
    ['Nobody thought it would work.', 'Nobody thought it would not work.'],
    ['He said it would work.', 'She said it would work.'],
    ['Our plan was simple.', 'Their plan was simple.'],
    ['We raised 20 million in March.', 'We raised 20 million in April.'],
    ['We raised 20 million in March.', 'We raised 30 million in March.'],
    ['It can work.', "It can't work."],
    ['Nobody thought it would work.', 'Nobody thought it would.'],
  ]) {
    const d = reread(narration, heard);
    assert.equal(d.beats[0].changed, true, heard);
    assert.ok(d.beats[0].hard >= 1, heard);
  }
});

test('a doubted word in a beat that was said again still counts, and is marked as possibly misheard', () => {
  const take = swap(say('Nobody thought it would work.', 0.7, {step: 0.37}), 1, 'taught', 0.3);
  const d = against(built(['Nobody thought it would work.'], [say('Nobody thought it would work.', 0.5)], 6), [take]);
  assert.equal(d.beats[0].changed, true);
  assert.deepEqual(d.beats[0].edits, [{cls: 'hard', old: 'thought', new: 'taught', weight: 1, unsure: true}]);
});

// ---------------------------------------------------------------- the same audio

test('a small difference inside audio that did not move is the transcription’s, not the speaker’s', () => {
  const [a, b, c] = TAKE();
  const base = three();
  // Words around it within 40 ms of where they were.
  const near = against(base, [a, swap(reheard(b, 7, 1), 1, 'taught', 0.6), c]);
  assert.deepEqual([changed(near), classes(near)], [none, ['vetoed']]);
  // The same words, displaced by 100 ms and more around the difference: the beat was said again.
  const moved = b.map((w, k) => ({...w, start: w.start + (k % 2 ? 0.12 : -0.1), end: w.end + (k % 2 ? 0.12 : -0.1)}));
  const far = against(base, [a, swap(moved, 1, 'taught', 0.6), c]);
  assert.deepEqual([changed(far), classes(far)], [[false, true, false], ['hard']]);
  // The stretch across the difference got longer: something was added, even if the rest is in place.
  const longer = against(base, [a, [b[0], {word: ' ever', start: 3.27, end: 3.4, probability: 0.6}, ...later(b.slice(1), 0.15)], later(c, 0.15)]);
  assert.deepEqual([changed(longer), classes(longer)], [[false, true, false], ['hard']]);
});

test('three words in a row are never explained away', () => {
  const [a, b, c] = TAKE();
  const three_ = against(three(), [a, swap(swap(swap(b, 1, 'bought', 0.4), 2, 'eat', 0.4), 3, 'wood', 0.4), c]);
  assert.deepEqual([changed(three_), classes(three_), weights(three_)[1]], [[false, true, false], ['hard'], [3, 0]]);
  const two = against(three(), [a, swap(swap(b, 1, 'bought', 0.4), 2, 'eat', 0.4), c]);
  assert.deepEqual([changed(two), classes(two)], [none, ['vetoed']]);
});

test('a word replaced in place counts when the transcription is sure of both and they do not sound alike', () => {
  const [a, b, c] = TAKE();
  // "20" patched to "30" without moving anything else.
  const patched = against(three(), [swap(a, 2, '30'), b, c]);
  assert.deepEqual([changed(patched), classes(patched)], [[true, false, false], ['hard']]);
  assert.equal(patched.narration[0], 'We raised thirty million in March.');
  // The same difference with a doubtful transcription is a mishearing.
  const doubted = against(three(), [swap(a, 2, '30', 0.5), b, c]);
  assert.deepEqual([changed(doubted), classes(doubted)], [none, ['vetoed']]);
  // Sure of both, but they sound alike: a mishearing as well.
  const alike = against(three(), [a, swap(b, 1, 'taught'), c]);
  assert.deepEqual([changed(alike), classes(alike)], [none, ['vetoed']]);
});

test('the first and the last word of a recording have neighbours on one side only, and that is enough', () => {
  const [a, b, c] = TAKE();
  const first = against(three(), [swap(a, 0, 'Wee', 0.4), b, c]);
  assert.deepEqual([changed(first), classes(first)], [none, ['vetoed']]);
  const last = against(three(), [a, b, swap(c, 4, 'inn.', 0.4)]);
  assert.deepEqual([changed(last), classes(last)], [none, ['vetoed']]);
  // Two words into a recording, with one neighbour before: the four after it decide.
  const second = against(three(), [swap(a, 1, 'razed', 0.4), b, c]);
  assert.deepEqual([changed(second), classes(second)], [none, ['vetoed']]);
});

// ---------------------------------------------------------------- narration and transcript as two witnesses

test('a word only the narration or only the old transcript has may be missing again at no cost', () => {
  // The old transcription missed "really"; it also heard a "so" the narration left out.
  const narration = 'We really raised 20 million in March.';
  const old = [say('So we', 0.2), say('raised 20 million in March.', 0.8)];
  const base = built([narration], old, 4);
  const reference = referenceOf(scriptTokens([narration]), heardTokens(base.oldWhisper), [0, 120], FPS);
  assert.deepEqual(reference.map((r) => [r.accept.join('|'), r.kind, r.optional]), [
    ['so', 'heard', true],
    ['we', 'pair', false],
    ['really', 'script', true],
    ['raised', 'pair', false],
    ['twenty', 'pair', false],
    ['million', 'pair', false],
    ['in', 'pair', false],
    ['march', 'pair', false],
  ]);
  for (const heard of ['So we raised 20 million in March.', 'We raised 20 million in March.', 'We really raised 20 million in March.', 'So we really raised 20 million in March.']) {
    const d = against(base, [say(heard, 0.3, {step: 0.4})]);
    assert.deepEqual([d.beats[0].changed, d.stats.parts], [false, 0], heard);
  }
});

test('where the old transcript misheard a word, both the written and the misheard form are the same word', () => {
  const base = built(['Nobody thought it would work.'], [say('Nobody taught it would work.', 0.5)], 4);
  for (const heard of ['Nobody thought it would work.', 'Nobody taught it would work.']) {
    const d = against(base, [say(heard, 0.3, {step: 0.4})]);
    assert.deepEqual([d.beats[0].changed, d.stats.parts], [false, 0], heard);
  }
  assert.equal(against(base, [say('Nobody bought it would work.', 0.3, {step: 0.4})]).beats[0].changed, true);
});

test('the alignment prefers pairing a word over dropping it, and reports free steps as such', () => {
  const reference = referenceOf(scriptTokens(['Nobody thought it would work.']), heardTokens(whisperJson(say('Nobody thought it would work.', 0.5))), [0, 150], FPS);
  const ops = alignToReference(reference, heardTokens(whisperJson(say('Nobody um bought it work.', 0.5))));
  assert.deepEqual(
    ops.map((o) => [o.i, o.j, o.match, o.neutral]),
    [
      [0, 0, true, false],
      [-1, 1, false, true],
      [1, 2, false, false],
      [2, 3, true, false],
      [3, -1, false, false],
      [4, 4, true, false],
    ],
  );
});

// ---------------------------------------------------------------- narration of a changed beat

test('the new narration keeps the written form of words that were found again and spells out new numbers', () => {
  const kept = reread('We raised $20 from 70% of them.', 'We raised twenty dollars from 80% of them, honestly.');
  assert.equal(kept.beats[0].changed, true);
  assert.equal(kept.narration[0], 'We raised $20 from eighty percent of them, honestly.');

  const money = reread('We raised 20 million in March.', 'We raised $30 million. In March.');
  assert.equal(money.narration[0], 'We raised thirty million dollars. in March.');

  const tidy = reread('Nobody thought it would work.', 'Nobody um thought it it would never work, ever.');
  assert.equal(tidy.narration[0], 'Nobody thought it would never work, ever.');

  assert.equal(written(' $30,'), 'thirty dollars,');
  assert.equal(written('25'), 'twenty five');
  assert.equal(written('70%.'), 'seventy percent.');
  assert.equal(written(' Nobody,'), 'Nobody,');
  assert.equal(written('2024'), '2024');
  assert.equal(written('3.5'), '3.5');
});

test('in a changed beat, a word the transcription got wrong over unchanged audio stays as it was written', () => {
  const narration = 'Nobody thought it would work, and nobody thought we would last the year.';
  const take = say(narration, 0.5);
  // "taught" over the same audio near the start; the end of the beat was said differently.
  const next = [...swap(take.slice(0, 9), 1, 'taught', 0.5), ...say('would survive the winter.', take[9].start + 0.2, {step: 0.4})];
  const d = against(built([narration], [take], 6), [next]);
  assert.equal(d.beats[0].changed, true);
  assert.deepEqual(classes(d), ['vetoed', 'hard', 'hard']);
  assert.equal(d.narration[0], 'Nobody thought it would work, and nobody thought we would survive the winter.');
});

// ---------------------------------------------------------------- properties

/** A long narration whose words are all different, in beats of twelve words. */
const longProject = (beats: number) => {
  const narrations = Array.from({length: beats}, (_, b) => Array.from({length: 12}, (_, k) => `w${b}x${k}`).join(' '));
  const take = narrations.map((n, b) => say(n, 1 + b * 5));
  return {narrations, take, base: built(narrations, take, 2 + beats * 5)};
};

test('every token belongs to exactly one beat, in order, whatever was done to the recording', () => {
  const {take, base} = longProject(8);
  const rnd = seeded(42);
  for (let round = 0; round < 40; round++) {
    const next = take.map((run) => {
      const r = rnd();
      if (r < 0.15) return [];
      if (r < 0.35) return run.filter(() => rnd() > 0.3);
      if (r < 0.55) return run.flatMap((w) => (rnd() < 0.2 ? [w, {...w, word: ` new${Math.floor(rnd() * 1000)}`}] : [w]));
      if (r < 0.7) return run.map((w) => (rnd() < 0.3 ? {...w, word: ` other${Math.floor(rnd() * 1000)}`} : w));
      return run;
    });
    const d = against(base, next);
    let at = 0;
    for (const b of d.beats) {
      assert.equal(b.range[0], at, `round ${round}: beat ${b.beat} starts where the one before ends`);
      assert.ok(b.range[1] >= b.range[0]);
      at = b.range[1];
    }
    assert.equal(at, d.tokens.length, `round ${round}: the ranges cover every token`);
    // A beat that was left alone is never changed; one that lost words or got other words is.
    next.forEach((run, b) => {
      if (run === take[b]) assert.equal(d.beats[b].changed, false, `round ${round}: beat ${b} was not touched`);
    });
  }
});

test('transcripts too long for one table are pinned at shared phrases and compare the same', () => {
  const {take, base} = longProject(30);
  const next = take.map((run, b) => {
    if (b === 4) return swap(run, 5, 'different', 0.9).map((w) => ({...w, start: w.start + 0.4, end: w.end + 0.4}));
    if (b === 11) return [];
    if (b === 20) return [...run, ...say('and three more words', run[run.length - 1].end + 0.05)];
    return run;
  });
  const full = against(base, next);
  const pinned = against(base, next, {...DIFF, MAX_CELLS: 2000});
  assert.equal(full.stats.anchored, 0);
  assert.ok(pinned.stats.anchored > 0, 'the small table forced pinning');
  assert.ok(pinned.stats.cells < full.stats.cells);
  const view = (d: RevoiceDiff) => d.beats.map((b) => [b.changed, b.hard, b.light, b.range, b.rigid]);
  assert.deepEqual(view(pinned), view(full));
  assert.deepEqual(pinned.removed, [11]);
  assert.deepEqual(pinned.beats.filter((b) => b.changed).map((b) => b.beat), [4, 11, 20]);
  assert.deepEqual(pinned.narration, full.narration);
  // The reference itself is built the same way.
  const script = scriptTokens(base.narrations);
  const heard = heardTokens(base.oldWhisper);
  const cuts = [0, 1e9];
  assert.deepEqual(referenceOf(script, heard, cuts, FPS, {...DIFF, MAX_CELLS: 500}), referenceOf(script, heard, cuts, FPS));
});

test('text with nothing in common is given up as unrelated instead of filling a table too large', () => {
  const {base} = longProject(10);
  const d = against(base, [say(Array.from({length: 150}, (_, k) => `z${k}`).join(' '), 1)], {...DIFF, MAX_CELLS: 2000});
  assert.ok(d.stats.unaligned > 0);
  assert.ok(d.beats.every((b) => b.changed));
});

test('the comparison is deterministic and leaves its inputs alone', () => {
  const [a, b, c] = TAKE();
  const base = three();
  const frozen = JSON.stringify(base);
  const take = [a, say('Frankly, nobody um thought it it would work.', 3.0), later(c, 0.9)];
  const one = against(base, take);
  const two = against(base, take);
  assert.deepEqual(one, two);
  assert.equal(JSON.stringify(base), frozen);
});

test('narrations and timings that do not belong together are refused', () => {
  const base = three();
  assert.throws(() => diffTranscripts({...base, narrations: NARRATIONS.slice(0, 2), newWhisper: base.oldWhisper}), /2 narrations and timings for 3 beats/);
});
