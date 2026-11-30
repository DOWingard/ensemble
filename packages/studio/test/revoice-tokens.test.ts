// Words as the comparison of two voiceovers reads them: what is written or transcribed differently
// but said the same becomes the same tokens, and the lexicons separate words that carry grammar
// from words that carry meaning.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {heardTokens as alignerHeard, narrationTokens} from '../server/build/text';
import {DIFF, FILLERS, FUNCTION, NEGATION, diffTokens, heardTokens, homophones, inflections, isScale, numberReadings, scriptTokens, scripted, soundAlike, spoken} from '../server/revoice/tokens';
import WORDS from './fixtures/revoice/words.json';

test('every word of the shared list becomes the tokens the list names', () => {
  for (const [raw, tokens] of Object.entries(WORDS as Record<string, string[]>)) assert.deepEqual(diffTokens(raw), tokens, raw);
});

test('what is said the same is the same tokens, however it is written', () => {
  const same = [
    ['$20', 'twenty dollars'],
    ['70%', 'seventy percent'],
    ['25', 'twenty-five'],
    ['twenty-five', 'twenty five'],
    ['3.5', 'three point five'],
    ['R&D', 'R and D'],
    ["we're gonna", 'were going to'],
    ['OK', 'okay'],
    ['Nobody,', 'nobody'],
    ['well—then', 'well then'],
  ];
  for (const [a, b] of same) assert.deepEqual(diffTokens(a), diffTokens(b), `${a} / ${b}`);
  // Other words stay other words.
  assert.notDeepEqual(diffTokens('20'), diffTokens('30'));
  assert.notDeepEqual(diffTokens('can'), diffTokens("can't"));
});

test('the transcript side reads a word exactly as the aligner hears it, the narration side as it reads it', () => {
  const raws = ['We', ' Nobody,', '$20', '$5.', '70%', '50%,', '25', '7', '105', '999', '1,000', '2024', '3.5', '$3.5', 'U.S.', "it's", 'state-of-the-art', '...', 'v2.0', 'café'];
  for (const raw of raws) {
    const heard = alignerHeard({segments: [{start: 0, end: 1, text: raw, words: [{word: raw, start: 0, end: 1}]}]}).map((t) => t.norm);
    assert.deepEqual(spoken(raw), heard, `heard ${raw}`);
    assert.deepEqual(scripted(raw.trim()), narrationTokens(raw), `read ${raw}`);
  }
});

test('a transcribed word that becomes several tokens divides its time among them and keeps its probability', () => {
  const tokens = heardTokens({
    segments: [
      {start: 0, end: 2, text: '', words: [{word: ' $20', start: 1, end: 1.4, probability: 0.6}, {word: ' um', start: 1.5, end: 1.6}]},
      {start: 2, end: 3, text: '', words: [{word: ' state-of-the-art.', start: 2, end: 2.8, probability: 0.9}]},
    ],
  });
  assert.deepEqual(
    tokens.map((t) => [t.norm, t.raw, t.wi, Math.round(t.start * 1000), Math.round(t.end * 1000), t.p]),
    [
      ['twenty', '$20', 0, 1000, 1200, 0.6],
      ['dollars', '$20', 0, 1200, 1400, 0.6],
      ['um', 'um', 1, 1500, 1600, 1],
      ['state', 'state-of-the-art.', 2, 2000, 2200, 0.9],
      ['of', 'state-of-the-art.', 2, 2200, 2400, 0.9],
      ['the', 'state-of-the-art.', 2, 2400, 2600, 0.9],
      ['art', 'state-of-the-art.', 2, 2600, 2800, 0.9],
    ],
  );
  assert.deepEqual(heardTokens({}), []);
});

test('narration tokens know their beat and the written word they came from', () => {
  const tokens = scriptTokens(['We raised twenty-five — really.', 'It worked.']);
  assert.deepEqual(
    tokens.map((t) => [t.norm, t.text, t.beat, t.sw]),
    [
      ['we', 'We', 0, 0],
      ['raised', 'raised', 0, 1],
      ['twenty', 'twenty-five', 0, 2],
      ['five', '', 0, 2],
      ['really', 'really.', 0, 3],
      ['it', 'It', 1, 4],
      ['worked', 'worked.', 1, 5],
    ],
  );
});

test('a money sign is said after the magnitude: "$2 million" is "two million dollars" on both sides', () => {
  const norms = (text: string) => scriptTokens([text]).map((t) => t.norm);
  assert.deepEqual(norms('$2 million'), norms('two million dollars'));
  assert.deepEqual(norms('$3.5 billion in debt'), ['three', 'point', 'five', 'billion', 'dollars', 'in', 'debt']);
  assert.deepEqual(norms('$20 more'), ['twenty', 'dollars', 'more']);
  const heard = heardTokens({segments: [{start: 0, end: 2, text: '', words: [{word: ' $2', start: 1, end: 1.4}, {word: ' million', start: 1.5, end: 1.9}]}]});
  assert.deepEqual(heard.map((t) => t.norm), ['two', 'million', 'dollars']);
  // Only the words change places: times and word indexes stay in order.
  assert.deepEqual(heard.map((t) => t.wi), [0, 0, 1]);
  assert.ok(heard.every((t, k) => k === 0 || t.start >= heard[k - 1].start));
  // The unit of one beat never moves into the next beat.
  assert.deepEqual(scriptTokens(['It cost $2', 'million reasons']).map((t) => t.norm), ['it', 'cost', 'two', 'dollars', 'million', 'reasons']);
  assert.equal(isScale('million'), true);
  assert.equal(isScale('dollars'), false);
});

test('the same number written two ways reads as the same number', () => {
  const reads = (text: string) => numberReadings(text.split(' '));
  assert.deepEqual(reads('twenty twenty four'), ['2024']);
  assert.deepEqual(reads('2024'), ['2024']);
  assert.deepEqual(reads('two thousand twenty four'), ['2024']);
  assert.deepEqual(reads('nineteen oh five'), ['1905']);
  assert.deepEqual(reads('one hundred and five'), ['105']);
  assert.deepEqual(reads('fifteen hundred'), ['1500']);
  assert.deepEqual(reads('one thousand'), reads('1000'));
  assert.deepEqual(reads('a hundred'), ['100']);
  assert.deepEqual(reads('three point five'), ['3.5']);
  assert.deepEqual(reads('two million'), ['2000000']);
  // Not numbers, or not one number.
  assert.deepEqual(reads('and'), []);
  assert.deepEqual(reads('the five'), []);
  assert.deepEqual(reads('five twenty'), []);
  assert.deepEqual(reads(''), []);
  // Different numbers stay different.
  assert.notDeepEqual(reads('twenty twenty four'), reads('twenty twenty five'));
});

test('words that decide who or what a scene shows are never light', () => {
  for (const w of 'i you he she we they me him her us them my your his our their'.split(' ')) assert.equal(FUNCTION.has(w), false, `${w} is not a function word`);
  for (const w of NEGATION) assert.equal(FUNCTION.has(w), false, `${w} is not a function word`);
  for (const w of FILLERS) assert.equal(FUNCTION.has(w), false, `${w} is free, not light`);
  for (const w of ['a', 'the', 'and', 'of', 'to', 'is', 'that', 'then']) assert.equal(FUNCTION.has(w), true, w);
  for (const w of ['not', 'never', 'dont', 'without', 'nobody']) assert.equal(NEGATION.has(w), true, w);
  for (const w of ['um', 'uh', 'erm', 'hmm']) assert.equal(FILLERS.has(w), true, w);
});

test('homophones and inflections are recognised, other pairs are not', () => {
  assert.equal(homophones('their', 'there'), true);
  assert.equal(homophones('to', 'two'), true);
  assert.equal(homophones('their', 'their'), false);
  assert.equal(homophones('their', 'then'), false);
  for (const [a, b] of [['raise', 'raised'], ['company', 'companies'], ['stop', 'stopped'], ['make', 'making'], ['number', 'numbers'], ['box', 'boxes'], ['numbers', 'number']]) assert.equal(inflections(a, b), true, `${a}/${b}`);
  for (const [a, b] of [['thought', 'taught'], ['work', 'worker'], ['a', 'as'], ['he', 'she'], ['raise', 'raise'], ['twenty', 'thirty']]) assert.equal(inflections(a, b), false, `${a}/${b}`);
});

test('two words sound alike when most of the longer one survives', () => {
  assert.equal(soundAlike('thought', 'taught'), true);
  assert.equal(soundAlike('fifteen', 'fifty'), true);
  assert.equal(soundAlike('twenty', 'thirty'), false);
  assert.equal(soundAlike('march', 'april'), false);
  assert.equal(soundAlike('', ''), false);
});

test('the thresholds are fixed values, in the units the comparison uses', () => {
  assert.equal(Object.isFrozen(DIFF), true);
  for (const [key, value] of Object.entries(DIFF)) assert.ok(typeof value === 'number' && Number.isFinite(value) && value > 0, key);
  // Tolerances are whole or half transcription steps (20 ms).
  for (const key of ['FLANK_TOL_S', 'RIGID_MEDIAN_S', 'RIGID_P90_S', 'SHIFT_NOISE_S', 'BOUNDARY_TIE_S'] as const) assert.ok(Math.abs((DIFF[key] / 0.01) % 1) < 1e-9, key);
  // What is the same audio is judged more strictly than what moved as a block is measured.
  assert.ok(DIFF.SHIFT_NOISE_S <= DIFF.RIGID_MEDIAN_S && DIFF.RIGID_MEDIAN_S < DIFF.RIGID_P90_S);
  assert.ok(DIFF.FLANK_MIN * 2 <= DIFF.FLANK_K);
  assert.ok(DIFF.W_FUNCTION < DIFF.W_VARIANT && DIFF.W_VARIANT < DIFF.HARD_MIN);
});
