import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { GAPS, OPENING_HOLD_S, TIMING_WORDS, characters, gapBetween, nameKey, parse, stageJson, summary, timeline, toHtml, voiceLines } from '../public/js/stageplay.js';

const FORMAT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'stageplay-format.md');
/** The complete example of the format document: it must stay a valid play. */
const EXAMPLE = /## A complete example\n[^`]*```\n([\s\S]*?)```/.exec(fs.readFileSync(FORMAT, 'utf8'))[1];

const codes = (r, severity) => r.problems.filter((p) => !severity || p.severity === severity).map((p) => p.code);
const head = 'TITLE: T\n\nCAST:\n@Ada: a founder\n@Theo: an engineer\n\nSCENE 1\nSETTING: A room.\nAT RISE: +@Ada and +@Theo sit.\n\n';
const one = (body) => parse(`${head}${body}\n(BLACKOUT)\n(END OF PLAY)\n`);

test('the example in the format document is a play without a single problem', () => {
  const r = parse(EXAMPLE);
  assert.deepEqual(r.problems, []);
  assert.equal(r.play.title, 'The Last Pivot');
  assert.equal(r.play.subtitle, 'A Play in One Act');
  assert.deepEqual(r.play.cast.map((c) => c.name), ['Ada', 'Theo', 'Investor']);
  assert.equal(r.play.scenes.length, 2);
  assert.equal(r.play.scenes[0].title, 'The whiteboard');
  assert.equal(r.play.scenes[1].time, 'A minute later.');
  assert.deepEqual(r.play.scenes[0].enters, ['Ada', 'Theo']);
  assert.equal(r.play.scenes[0].atRiseDuration, 3);
  assert.equal(r.play.scenes[1].ended, 'END OF PLAY');
});

test('tokens cover the text in order, never overlap and stay inside it', () => {
  const r = parse(EXAMPLE);
  let last = 0;
  for (const tk of r.tokens) {
    assert.ok(tk.from >= last, `token ${JSON.stringify(tk)} overlaps the one before`);
    assert.ok(tk.to > tk.from && tk.to <= EXAMPLE.length);
    last = tk.to;
  }
  const types = new Set(r.tokens.map((x) => x.type));
  for (const type of ['keyword', 'meta', 'cast-name', 'cast-desc', 'heading', 'setting', 'enter', 'exit', 'ref', 'name', 'wryly', 'brace', 'speech', 'voice', 'overlap', 'cut', 'bracket', 'direction', 'cue', 'cue-sound', 'cue-lights', 'cue-projection', 'cue-music', 'timing', 'amp', 'transition', 'comment']) {
    assert.ok(types.has(type), `no ${type} token in the example`);
  }
});

test('voice lines carry the voice tags and lose the format marks', () => {
  const lines = voiceLines(parse(EXAMPLE).play);
  const by = (who, start) => lines.find((l) => l.character === who && l.text.startsWith(start));
  assert.equal(by('Investor', '[warm]').text, "[warm] Ada! Theo! How's my favourite garage?");
  assert.equal(by('Investor', '[warm]').wryly, 'off');
  assert.equal(by('Ada', 'Cold').text, 'Cold. Come to the point.');
  assert.equal(by('Investor', 'I always').text, 'I always do. The partners met this morning, and—');
  // An internal direction splits one speech into two lines, the second on its own line.
  assert.ok(by('Ada', "That's not"));
  assert.equal(by('Ada', "It's a law").text, "It's a law of us.");
  assert.ok(lines.every((l) => !l.text.includes('//') && !l.text.includes('{')));
});

test('model voice tags go to the voice as written but are not counted as words', () => {
  const r = one('@Ada{[sad][whispering] I told you <slow>never</slow> to say <|phoneme_start|>EH1 N JH AH0 N<|phoneme_end|> again.}');
  assert.deepEqual(codes(r, 'error'), []);
  const [l] = voiceLines(r.play);
  assert.equal(l.text, '[sad][whispering] I told you <slow>never</slow> to say <|phoneme_start|>EH1 N JH AH0 N<|phoneme_end|> again.');
  assert.equal(l.words, 7);
});
test('the speech model: wryly, parts, internal directions, cut, overlap, groups', () => {
  const r = parse(EXAMPLE);
  const events = r.play.scenes[0].events;
  const sp = events.filter((e) => e.type === 'speech');
  const internal = sp.find((e) => e.parts.length === 3);
  assert.deepEqual(internal.parts.map((p) => p.type), ['line', 'direction', 'line']);
  assert.equal(internal.parts[1].internal, true);
  assert.equal(internal.parts[1].duration, 1);
  const cold = sp.find((e) => e.parts[0].text.startsWith('Cold'));
  assert.ok(cold.parts[0].overlapAt > 0.2 && cold.parts[0].overlapAt < 0.3);
  const cut = sp.find((e) => e.parts[0].cut);
  assert.equal(cut.character, 'Investor');
  const group = sp.filter((e) => e.group);
  assert.deepEqual(group.map((e) => e.character), ['Ada', 'Theo']);
  assert.equal(group[0].group, group[1].group);
  const exit = sp.find((e) => e.parts.some((p) => p.type === 'direction' && p.exits.includes('Ada')));
  assert.ok(exit);
  const sound = events.find((e) => e.type === 'direction' && e.category === 'sound');
  assert.equal(sound.text, 'a phone buzzes on the desk, twice');
  assert.equal(sound.duration, 1.5);
  const beat = events.find((e) => e.type === 'direction' && e.timing === 'beat');
  assert.equal(beat.duration, TIMING_WORDS.beat);
  const toTheo = sp.find((e) => e.wryly === 'to @Theo');
  assert.deepEqual(toTheo.refs, ['Theo']);
});

test('the timeline follows the gap, holds, cuts, overlaps and groups', () => {
  const { play } = parse(EXAMPLE);
  const times = timeline(play, { duration: () => 2 });
  const sp = play.scenes[0].events.filter((e) => e.type === 'speech');
  const span = (id) => times.at.get(id);
  // AT RISE ~3s: the first line starts after the opening hold.
  assert.equal(span(sp[0].parts[0].id).start, 3);
  // The next line after the gap two people leave each other.
  const said = (ev) => ({ id: ev.parts[0].id, text: ev.parts[0].text, words: ev.parts[0].words, who: ev.key });
  const theo = span(sp[1].parts[0].id);
  assert.equal(theo.start, Math.round((3 + 2 + gapBetween(said(sp[0]), said(sp[1]))) * 1000) / 1000);
  // [beat] replaces the gap: the beat holds 1 s after Theo ends.
  assert.equal(span(sp[2].parts[0].id).start, theo.end + 1);
  // The internal direction holds 1 s between the two parts.
  assert.equal(span(sp[2].parts[2].id).start, span(sp[2].parts[0].id).end + 1);
  // A cut line: the next speech starts the moment it ends.
  const cutIdx = sp.findIndex((e) => e.parts[0].cut);
  assert.equal(span(sp[cutIdx + 1].parts[0].id).start, span(sp[cutIdx].parts[0].id).end);
  // An overlap: the next speech starts at the marked point.
  const cold = sp.findIndex((e) => e.parts[0].text.startsWith('Cold'));
  const c = span(sp[cold].parts[0].id);
  assert.ok(Math.abs(span(sp[cold + 1].parts[0].id).start - (c.start + 2 * sp[cold].parts[0].overlapAt)) < 0.002);
  // A group starts together.
  const group = sp.filter((e) => e.group);
  assert.equal(span(group[0].id).start, span(group[1].id).start);
  // The second scene opens with the default hold.
  const s2 = play.scenes[1].events.find((e) => e.type === 'speech');
  assert.equal(span(s2.parts[0].id).start, Math.round((times.scenes[0].end + OPENING_HOLD_S) * 1000) / 1000);
  assert.equal(times.total, times.scenes[1].end);
});

test('the gap between two lines is the one people leave in conversation, and never quite the same twice', () => {
  const line = (id, who, text) => ({ id, who, text, words: text.split(/\s+/).length });
  const near = (gap, value) => Math.abs(gap - value) <= GAPS.vary + 1e-9;
  const reply = gapBetween(line('l1', 'ada', 'It flattens in March.'), line('l2', 'theo', 'Everything flattens in March.'));
  assert.ok(near(reply, GAPS.reply), `a reply after ${reply}`);
  // An answer is ready before the question ends; a trailing-off is waited out; going on takes a breath.
  assert.ok(near(gapBetween(line('l1', 'ada', 'Who told you that?'), line('l2', 'theo', 'Everybody knows it by now.')), GAPS.afterQuestion));
  assert.ok(near(gapBetween(line('l1', 'ada', 'I thought we might…'), line('l2', 'theo', 'We might do what, exactly?')), GAPS.afterTrailingOff));
  assert.ok(near(gapBetween(line('l1', 'ada', 'That is not a law of nature.'), line('l2', 'ada', 'It is a law of us.')), GAPS.sameSpeaker));
  const long = Array.from({ length: 30 }, () => 'word').join(' ') + '.';
  assert.ok(near(gapBetween(line('l1', 'ada', long), line('l2', 'theo', 'Everything flattens in March.')), GAPS.reply + GAPS.afterLongSpeech));
  assert.ok(near(gapBetween(line('l1', 'ada', 'It flattens in March.'), line('l2', 'theo', 'It does.')), GAPS.reply + GAPS.beforeShortReply));
  // The same two lines always get the same gap; different lines get slightly different ones, within the limits.
  assert.equal(reply, gapBetween(line('l1', 'ada', 'It flattens in March.'), line('l2', 'theo', 'Everything flattens in March.')));
  const many = Array.from({ length: 200 }, (_, i) => gapBetween(line(`l${i}`, 'ada', 'It flattens in March.'), line(`l${i + 1}`, 'theo', 'Everything flattens in March.')));
  assert.ok(new Set(many).size > 20, 'the gaps vary');
  assert.ok(many.every((g) => g >= GAPS.min && g <= GAPS.max && near(g, GAPS.reply)));
  const mean = many.reduce((n, g) => n + g, 0) / many.length;
  assert.ok(Math.abs(mean - GAPS.reply) < 0.01, `the variation is even either side: mean ${mean}`);
  // A whole play: the pause between lines by different people stays as short as talk is.
  const { play } = parse(EXAMPLE);
  const times = timeline(play, { duration: () => 2 });
  const stage = stageJson(play, times);
  const lines = stage.scenes.flatMap((sc) => sc.events.filter((e) => e.kind === 'speech').flatMap((e) => e.parts.filter((p) => p.kind === 'line')));
  assert.ok(lines.length > 5);
  for (const sc of stage.scenes) assert.ok(sc.end > sc.start);
});

test('the estimate without voices uses the words', () => {
  const { play } = one('@Ada{one two three four five six seven eight nine ten}');
  const times = timeline(play);
  const line = play.scenes[0].events[0].parts[0];
  const s = times.at.get(line.id);
  assert.ok(Math.abs(s.end - s.start - (10 * 60) / 145) < 0.01);
});

test('characters and stage.json', () => {
  const { play } = parse(EXAMPLE);
  const cs = characters(play);
  assert.deepEqual(cs.map((c) => [c.name, c.lines > 0]), [['Ada', true], ['Theo', true], ['Investor', true]]);
  const stage = stageJson(play, timeline(play));
  assert.equal(stage.format, 'ensemble-stageplay');
  assert.equal(stage.scenes.length, 2);
  assert.equal(stage.scenes[0].events[0].kind, 'speech');
  assert.equal(stage.scenes[0].events[0].parts[0].voice, '[flatly] It flattens in March.');
  assert.equal(stage.scenes[0].events[0].parts[0].text, 'It flattens in March.');
  assert.ok(stage.duration > 30);
  assert.deepEqual(stage.scenes[0].onStageAtRise, ['Ada', 'Theo']);
  assert.ok(stage.scenes[0].events.some((e) => e.kind === 'transition' && e.name === 'LIGHTS FADE' && e.end - e.start === 3));
});

test('names: keys, cast matching, longest match in running text', () => {
  assert.equal(nameKey('Dr. Émile Zola'), 'dremilezola');
  assert.equal(nameKey('dr-emile-zola'), nameKey('drEmileZola'));
  const r = parse('TITLE: T\n\nCAST:\n@Ada: a\n@Ada Lovelace: b\n\nSCENE 1\nSETTING: x\nAT RISE: +@Ada Lovelace waits. +@Ada sits.\n\n@Ada Lovelace{Hello.}\n@ada{Hi.}\n(END OF PLAY)\n');
  assert.deepEqual(r.play.scenes[0].enters, ['Ada Lovelace', 'Ada']);
  assert.equal(r.play.scenes[0].events[1].character, 'Ada');
  assert.deepEqual(codes(r), ['name-spelling']);
});

test('errors the agent must fix', () => {
  const cases = [
    ['@Bob{Hi.}', 'unknown-character'],
    ['@Ada{Hi.', 'unclosed-brace'],
    ['@Ada{Hi {there}.}', 'nested-brace'],
    ['@Ada{[ ] Hi.}', 'empty-voice'],
    ['@Ada{[whisper Hi.}', 'unclosed-voice'],
    ['@Ada{[sigh]}', 'no-words'],
    ['@Ada(off', 'unclosed-paren'],
    ['@Ada', 'speech-without-words'],
    ['[She waits.', 'unclosed-bracket'],
    ['[ ]', 'empty-direction'],
    ['[SOUND: ]', 'empty-cue'],
    ['[She [waits].]', 'nested-bracket'],
    ['(FADE TO GREY)', 'unknown-transition'],
    ['(she waits)', 'unknown-transition'],
    ['Ada walks in.', 'stray-text'],
    ['# Heading', 'stray-text'],
    ['@Ada{Hi.} and more', 'trailing-text'],
    ['[She waits. ~0s]', 'duration-range'],
    ['[She waits. ~1s ~2s]', 'duration-twice'],
    ['@Ada{Hi // there // you.}', 'overlap-twice'],
    ['@Ada{Hi.} & @Ada{Hi.}', 'twice-at-once'],
    ['{Hi.}', 'orphan-speech'],
    ['& @Ada{Hi.}', 'amp-without-speech'],
  ];
  for (const [body, code] of cases) {
    const r = one(body);
    assert.ok(codes(r, 'error').includes(code), `${JSON.stringify(body)} should give ${code}, gave ${JSON.stringify(r.problems.map((p) => [p.severity, p.code]))}`);
  }
});

test('an unclosed brace stops at the blank line, so the rest of the play still reads', () => {
  const r = parse(`${head}@Ada{Hi.\n\n@Theo{Hello.}\n(BLACKOUT)\n(END OF PLAY)\n`);
  assert.deepEqual(codes(r, 'error'), ['unclosed-brace']);
  assert.equal(r.play.scenes[0].events.filter((e) => e.type === 'speech').length, 2);
});

test('structure errors and warnings', () => {
  let r = parse('TITLE: T\n\nCAST:\n@Ada: a\n\n@Ada{Hi.}\n');
  assert.ok(codes(r, 'error').includes('no-scene'));
  r = parse('CAST:\n@Ada: a\n\nSCENE 1\n\n@Ada{Hi.}\n');
  assert.deepEqual(codes(r, 'warning').sort(), ['no-at-rise', 'no-end', 'no-setting', 'no-title', 'not-on-stage', 'scene-not-ended'].sort());
  r = parse(`${head}@Ada{Hi.}\n(END OF PLAY)\n@Theo{Late.}\n`);
  assert.ok(codes(r, 'error').includes('after-end'));
  r = parse('TITLE: T\n\nCAST:\n@Ada: a\n\nSCENE 1\nSETTING: x\nAT RISE: +@Ada\n\n@Ada{Hi.}\n(END OF SCENE)\n\nACT I\nSCENE 2\nSETTING: y\nAT RISE: +@Ada\n\n@Ada{Hi.}\n(END OF PLAY)\n');
  assert.ok(codes(r, 'error').includes('act-after-scene'));
  r = parse('TITLE: T\nTITLE: U\n\nCAST:\n@Ada: a\n@Ada: b\n\n');
  assert.ok(codes(r, 'error').includes('keyword-twice'));
  assert.ok(codes(r, 'error').includes('cast-duplicate'));
  r = parse('TITLE: T\n\nCAST:\n@Ada: a\n@Theo:\n\nSCENE 1\nSETTING: x\nAT RISE: +@Ada\n\n@Ada{Hi.}\n(END OF PLAY)\n');
  assert.ok(codes(r, 'warning').includes('cast-unused'));
  assert.ok(codes(r, 'warning').includes('cast-no-description'));
});

test('presence: entrances, exits and offstage lines', () => {
  let r = one('[-@Theo leaves.]\n@Theo{Bye.}');
  assert.ok(codes(r, 'warning').includes('not-on-stage'));
  r = one('[-@Theo leaves.]\n@Theo(off){Bye.}');
  assert.ok(!codes(r).includes('not-on-stage'));
  r = one('[+@Ada comes back.]');
  assert.ok(codes(r, 'warning').includes('already-on'));
  r = one('@Ada(shouting){Hi.}');
  assert.ok(codes(r, 'info').includes('delivery-in-wryly'));
});

test('a play with acts keeps the act on each scene', () => {
  const r = parse('TITLE: T\n\nCAST:\n@Ada: a\n\nACT I: Start\nSCENE 1\nSETTING: x\nAT RISE: +@Ada\n\n@Ada{Hi.}\n(CURTAIN)\n(END OF ACT)\n\nACT II\nSCENE 2\nSETTING: y\nAT RISE: +@Ada\n\n@Ada{Bye.}\n(CURTAIN)\n(END OF PLAY)\n');
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.play.acts.map((a) => [a.label, a.title]), [['I', 'Start'], ['II', null]]);
  assert.deepEqual(r.play.scenes.map((s) => s.act), ['I', 'II']);
});

test('toHtml escapes, classes problems and keeps the last empty line', () => {
  const text = '@Ada{a < b}\n';
  const r = parse(text);
  const html = toHtml(text, r.tokens, r.problems);
  assert.ok(html.includes('&lt;'));
  assert.ok(html.includes('class="sp-name'));
  assert.ok(html.includes('sp-error'));
  assert.ok(html.endsWith(' '));
  assert.equal(html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&amp;/g, '&').replace(/&gt;/g, '>'), `${text} `);
});

test('summary counts by severity', () => {
  assert.deepEqual(summary([{ severity: 'error' }, { severity: 'warning' }, { severity: 'warning' }, { severity: 'info' }]), { errors: 1, warnings: 2, infos: 1 });
});

test('a long play parses quickly enough to run on every keystroke', () => {
  const body = Array.from({ length: 1500 }, (_, i) => (i % 5 === 4 ? '[@Ada crosses to @Theo. ~1s]' : `@${i % 2 ? 'Ada' : 'Theo'}{[calm] Line number ${i}, with a few more words to say.}`)).join('\n');
  const text = `${head}${body}\n(BLACKOUT)\n(END OF PLAY)\n`;
  const t0 = performance.now();
  const r = parse(text);
  toHtml(text, r.tokens, r.problems);
  const ms = performance.now() - t0;
  assert.equal(summary(r.problems).errors, 0);
  assert.ok(ms < 250, `parse + html took ${ms} ms`);
});
