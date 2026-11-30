import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '../public/js/stageplay.js';
import { CRAFT_FILE, readCraftDoc } from '../server/stageplay-context.js';
import { ALARMS, measuresBlock, playMeasures } from '../server/stageplay-measures.js';

const head = (cast) => `TITLE: T\n\nCAST:\n${cast.map((n) => `@${n}: someone`).join('\n')}\n\n`;
const scene = (n, cast, body) => `SCENE ${n}: Part ${n}\nSETTING: A room.\nAT RISE: ${cast.map((c) => `+@${c}`).join(' and ')} stand. ~1s\n\n${body}\n(END OF SCENE)\n\n`;
const play = (text) => {
  const r = parse(text);
  assert.deepEqual(r.problems.filter((p) => p.severity === 'error'), [], 'the test play is valid');
  return r.play;
};
const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 0.005, `${label}: ${actual} is not ${expected}`);

test('a small play measures exactly: speeches, words, sentences, questions, reply words, tags, the run between two', () => {
  const m = playMeasures(play(head(['Ann', 'Bob']) + scene(1, ['Ann', 'Bob'], [
    '@Ann{Did you take the key from the hook this morning?}',
    '@Bob{No. I never touch the hook.}',
    '@Ann{[angry] Then who did?}',
    '@Bob{Well, the hook was empty when I came in, and I came in before anyone else did today.}',
    '[pause]',
    '@Ann{Key.}',
  ].join('\n'))));
  assert.equal(m.speeches, 5);
  assert.equal(m.words, 38);
  assert.equal(m.pairRun, 5);
  assert.equal(m.oneWordSpeeches, 1);
  near(m.questionShare, 2 / 5, 'questions');
  near(m.replyShare, 3 / 5, 'reply words, with a voice tag in front of one');
  near(m.taggedShare, 1 / 5, 'tagged');
  near(m.shortSentenceShare, 4 / 6, 'short sentences');
  near(m.longSentenceShare, 1 / 6, 'long sentences');
  near(m.longSpeechWordShare, 0, 'no speech reaches 25 words');
  assert.deepEqual(m.voices.map((v) => [v.name, v.words, v.speeches]), [['Bob', 24, 2], ['Ann', 14, 3]]);
  assert.deepEqual(m.scenes.map((s) => [s.number, s.title, s.words, s.voices, s.speeches, s.pairRun]), [[1, 'Part 1', 38, 2, 5, 5]]);
  // 38 words at 145 a minute is 15.7 s of speech in a play of about 21 s.
  assert.ok(m.seconds > 18 && m.seconds < 24, `runs ${m.seconds}s`);
  assert.ok(m.silentShare > 0.15 && m.silentShare < 0.35, `silent ${m.silentShare}`);
});

test('a speech broken by a direction is one speech, and a play in which nobody speaks has no measures', () => {
  const m = playMeasures(play(head(['Ann', 'Bob']) + scene(1, ['Ann', 'Bob'], '@Ann{One two.}[She sits. ~1s]{Three four.}\n@Bob{Why?}')));
  assert.equal(m.speeches, 2);
  assert.deepEqual(m.voices.map((v) => [v.name, v.words]), [['Ann', 4], ['Bob', 1]]);
  assert.equal(playMeasures(parse('').play), null);
  assert.equal(measuresBlock(parse(head(['Ann']) + 'SCENE 1\nSETTING: A room.\nAT RISE: +@Ann stands.\n\n[She waits. ~2s]\n(END OF PLAY)\n').play), null);
});

test('lines handed round a room in fragments trip the alarms, each naming its number', () => {
  const cast = ['Ann', 'Bob', 'Cy', 'Di'];
  const round = Array.from({ length: 72 }, (_, i) => `@${cast[i % 4]}{We should go now.}`).join('\n');
  const text = head(cast) + scene(1, cast, round) + scene(2, cast, round) + scene(3, cast, round) + scene(4, cast, round);
  const m = playMeasures(play(text));
  assert.ok(m.seconds >= ALARMS.pairRunMinSeconds, `long enough for the run alarm: ${m.seconds}s`);
  assert.equal(m.pairRun, 2);
  near(m.largestSceneShare, 0.25, 'four equal scenes');
  const flags = m.flags.join('\n');
  assert.match(flags, /longest run between two speakers is 2 speeches, in scene 1/);
  assert.match(flags, /largest scene \(1\) holds 25% of the talk/);
  assert.match(flags, /100% of sentences are five words or fewer/);
  assert.match(flags, /0% of sentences reach twelve words/);
  assert.match(flags, /0% of the words are in speeches of 25 or more/);
  assert.match(flags, /0% of speeches end on a question/);
  assert.match(flags, /0% of speeches open on a reply word/);
  // Nobody in 288 speeches is told how to say anything.
  assert.match(flags, /0% of speeches carry a voice tag: each speech is recorded alone/);
  assert.doesNotMatch(flags, /carries the voice tag|speaking voices|nobody speaks/);
  const block = measuresBlock(play(text));
  assert.equal(block.flags, m.flags.length);
  assert.match(block.text, /^The play as it stands, measured[^\n]*\n<measures>\nRuns \d+:\d\d\. 4 scenes, 4 speaking voices, 288 speeches, 1152 spoken words/);
  assert.match(block.text, /\n1 "Part 1": \d:\d\d, 288 words, 4 voices, run of 2\n/);
  assert.match(block.text, /Outside what produced scripts do:\n- /);
  assert.match(block.text, /<\/measures>\nThese are alarms, not targets\./);
});

test('too much silence, one tag repeated on a character and a crowd are each flagged', () => {
  const cast = ['Ann', 'Bob', 'Cy', 'Di', 'Ed', 'Flo', 'Gus'];
  const line = 'I did not expect to find the whole street standing outside my door this morning.';
  const body = cast.slice(1).map((c, i) => `@Ann{[Sad] ${line}}\n[long pause]\n@${c}{[${['calm', 'a little hurried', 'low voice'][i % 3]}] ${line}}\n[long pause]`).join('\n');
  const m = playMeasures(play(head(cast) + scene(1, cast, body)));
  const flags = m.flags.join('\n');
  assert.match(flags, /nobody speaks for \d\d% of the running time/);
  assert.deepEqual(m.repeatedTag, { who: 'Ann', tag: 'sad', count: 6, of: 6 });
  assert.match(flags, /Ann carries the voice tag \[sad\] on 6 of 6 speeches/);
  assert.match(flags, /7 speaking voices/);
  // Every speech is directed, each of the others in its own way: neither tag alarm sounds for them.
  near(m.taggedShare, 1, 'tagged');
  assert.equal(flags.match(/voice tag/g).length, 1);
});

test('a hesitation is not a way of saying a line, and a tag used twice is not yet a habit', () => {
  const cast = ['Ann', 'Bob'];
  const body = Array.from({ length: 12 }, (_, i) => `@Ann{I [break] did not expect ${i} of them.}\n@Bob{${i < 2 ? '[tired] ' : ''}No, and neither did the other ${i}.}`).join('\n');
  const m = playMeasures(play(head(cast) + scene(1, cast, body)));
  near(m.taggedShare, 2 / 24, 'only the two tired lines are directed');
  assert.deepEqual(m.repeatedTag, { who: 'Bob', tag: 'tired', count: 2, of: 12 });
  assert.doesNotMatch(m.flags.join('\n'), /carries the voice tag/);
  assert.match(m.flags.join('\n'), /8% of speeches carry a voice tag/);
});

test('a piece told by one voice is not held to the measures of an exchange', () => {
  const telling = Array.from({ length: 30 }, () => '@Teller{The river rose in the night and took the lower road with it, and by morning the town had one way out and it was the wrong one.}').join('\n');
  const m = playMeasures(play(head(['Teller', 'Ann']) + scene(1, ['Teller', 'Ann'], `${telling}\n@Ann{We stayed.}`)));
  assert.ok(m.voices[0].wordShare > ALARMS.narratedShare);
  assert.deepEqual(m.flags, [], m.flags.join('\n'));
});

test('a long play lists its largest scenes and says how many it left out', () => {
  const cast = ['Ann', 'Bob'];
  const body = (n) => Array.from({ length: n }, (_, i) => `@${cast[i % 2]}{No, the ledger was never in the drawer where you said that you had left it.}`).join('\n');
  const text = head(cast) + Array.from({ length: 15 }, (_, i) => scene(i + 1, cast, body(i + 2))).join('');
  const block = measuresBlock(play(text)).text;
  assert.equal(block.match(/^\d+ "Part \d+": /gm).length, 12);
  assert.match(block, /…and 3 shorter scenes\./);
  assert.doesNotMatch(block, /^1 "Part 1": /m, 'the shortest scenes are the ones left out');
  assert.match(block, /^15 "Part 15": /m);
});

test('the worked example in the craft guide trips no alarm: the guide shows what it asks for', () => {
  const guide = readCraftDoc(CRAFT_FILE);
  const whole = [...guide.matchAll(/```play\n([\s\S]*?)```/g)].map((m) => m[1]).filter((body) => /^TITLE:/m.test(body));
  assert.ok(whole.length >= 1, 'the guide holds a whole play as its worked example');
  for (const body of whole) {
    const m = playMeasures(play(body));
    assert.deepEqual(m.flags, [], `the guide's own example is flagged:\n${m.flags.join('\n')}`);
  }
});
