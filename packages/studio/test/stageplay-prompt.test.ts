// What the director and the designers are told of a project's stage play: the play laid on the
// recording (the transcript wins; directions keep their place between their neighbouring lines),
// the director's whole play with the Channelverse ids of its characters, each act designer's part
// of it, and, for a project without a stage play, prompts exactly as they were.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {ClaudeRunOptions} from '../server/agent/claude';
import type {ChannelBrief, Treatment, VerseEntry, VerseRegistry, VoiceTimings} from '../shared/types';
import type {StagePlay} from '../shared/stageplay';
import {makeProject, verseSandbox} from './fixtures/verse';

const box = verseSandbox('stageplay-prompt-test');
const prompts = await import('../server/prompts');
const {runDirector} = await import('../server/build/direct');
const {designScene, designStageplay} = await import('../server/build/design');
const {validateTreatment} = await import('../server/build/story');
const {formatTranscript, heardTokens, narrationTokens} = await import('../server/build/text');
const {DIRECTOR_BLOCK_MAX, characterIds, designerStageplayBlock, directorStageplayBlock, heardOf, retimePlay} = await import('../server/build/stageplayPrompt');
const {inventoryBlock} = await import('../server/verse/inventory');
const {styleFileOf} = await import('../server/style');

test.after(() => box.cleanup());

const PLAY = JSON.parse(fs.readFileSync(new URL('./fixtures/stageplay/last-pivot.json', import.meta.url), 'utf8')) as StagePlay;
const EXPLAINER: ChannelBrief = {type: 'explainer', stacks: ['math']};

type Line = {text: string; start: number; end: number};
/** The play's lines in order, as the voices were generated. */
const lines = (play: StagePlay): Line[] =>
  play.scenes.flatMap((s) => s.events.flatMap((e) => (e.kind === 'speech' ? e.parts.filter((p) => p.kind === 'line').map((p) => ({text: p.text, start: p.start, end: p.end})) : [])));
/** A Whisper transcript of the play as if recorded on another clock: `at` maps the generated
 * seconds to the recording's. `extra`: words the speaker added after the line of that index. */
const recording = (at: (g: number) => number, extra: Record<number, string> = {}) => {
  const words: {word: string; start: number; end: number}[] = [];
  lines(PLAY).forEach((l, i) => {
    const ws = l.text.split(/\s+/).filter(Boolean);
    const step = (l.end - l.start) / ws.length;
    ws.forEach((w, k) => words.push({word: ` ${w}`, start: at(l.start + k * step), end: at(l.start + (k + 1) * step)}));
    if (extra[i]) {
      const e = at(l.end);
      extra[i].split(' ').forEach((w, k) => words.push({word: ` ${w}`, start: e + 0.01 * (k + 1), end: e + 0.01 * (k + 2)}));
    }
  });
  return {segments: [{start: 0, end: words.at(-1)!.end, text: words.map((w) => w.word).join(''), words}]};
};
const shifted = (g: number) => 5 + 1.1 * g;
const entry = (id: string, stack: 'math' | 'story', extra: Partial<VerseEntry> = {}): VerseEntry => ({id, category: 'characters', stack, form: stack === 'math' ? 'member' : 'rig', ...(stack === 'math' ? {kind: 'figure' as const} : {}), variants: ['2d'], description: id, version: 'v', files: [], status: 'active', createdIn: 'verse', createdAt: 'T', updatedAt: 'T', history: [], ...extra});

// ---------------------------------------------------------------- the play on the recording

test('the play is laid on the recording: lines take the words they were matched to, the rest keeps its place between them', () => {
  const t = retimePlay(PLAY, heardTokens(recording(shifted, {1: 'um so'})));
  assert.equal(t.aligned, true);
  assert.deepEqual([t.stats.lines, t.stats.placed, t.stats.matched === t.stats.words], [19, 19, true]);
  const item = (text: string) => t.items.find((i) => i.text.includes(text))!;
  const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} ≠ ${b}`);
  const first = item('It flattens in March.');
  close(first.start, shifted(3));
  close(first.end, shifted(4.655));
  // (beat) sat between the second and third lines; (She caps the marker.) inside Ada's speech.
  close(item('(beat)').start, shifted(6.71));
  close(item('(beat)').end, shifted(7.71));
  close(item('(She caps the marker.)').start, shifted(10.607));
  close(item('(She caps the marker.)').end, shifted(11.607));
  close(t.scenes[1].start, shifted(PLAY.scenes[1].start));
  assert.equal(first.text, 'Ada: It flattens in March.');
  assert.equal(item('without turning').text, 'Theo (without turning): Everything flattens in March.');
  assert.equal(item('phone buzzes').text, 'SOUND: a phone buzzes on the desk, twice');
  assert.equal(item('LIGHTS FADE').text, '(LIGHTS FADE)');
  assert.equal(item('exits to the street').text, '(Ada exits to the street. The door bangs behind her.)', 'the markup is read as names');

  const asVoiced = retimePlay(PLAY, []);
  assert.equal(asVoiced.aligned, false, 'no recording words: the generated times');
  assert.equal(asVoiced.items.find((i) => i.text.includes('It flattens'))!.start, 3);
  const unrelated = retimePlay(PLAY, heardOf([{text: 'Completely different words entirely', start: 0, end: 1}]));
  assert.equal(unrelated.aligned, false, 'nothing matched');
});

test('the director sees the whole play on the recording and which Channelverse entries its characters are', () => {
  const registry: VerseRegistry = {version: 1, entries: [entry('ada', 'math'), entry('theo', 'story'), entry('character-1', 'math'), entry('old', 'math', {status: 'retired'})]};
  const ids = characterIds(PLAY, registry, ['math'], {investor: 'character-1'});
  assert.deepEqual(ids, [{name: 'Ada', key: 'ada', id: 'ada'}, {name: 'Theo', key: 'theo', id: null}, {name: 'Investor', key: 'investor', id: 'character-1'}], 'a story rig is no character of a math-only channel');
  assert.deepEqual(characterIds(PLAY, registry, ['math', 'story']).map((x) => x.id), ['ada', 'theo', null]);

  const block = directorStageplayBlock(retimePlay(PLAY, heardTokens(recording(shifted))), ids);
  assert.ok(block.startsWith('## The stage play\n'));
  assert.match(block, /\nThe play's characters in the Channelverse \(reuse these; do not invent replacements\):\n- Ada: ada\n- Investor: character-1\nNot in the Channelverse: Theo\.\n/);
  assert.match(block, /\n"The Last Pivot": A Play in One Act \(by Ensemble\)\nPlace: A converted garage in an unnamed city\.\nTime: The present, three weeks before the money runs out\.\nCast:\n- Ada: Founder, early thirties\./);
  assert.match(block, /\nScene 1: The whiteboard \(5\.3–57\.7 s\)\nSETTING: A narrow garage turned office\./, 'what comes before the first line keeps its distance from it');
  assert.match(block, /\nAT RISE: Ada stands at the whiteboard, marker in hand/);
  assert.match(block, /\n8\.3–10\.1 Ada: It flattens in March\.\n/);
  assert.match(block, /\n12\.4–13\.5 \(beat\)\n/);
  assert.match(block, /\nScene 2: The street \(57\.7–66\.9 s\)\nTIME: A minute later\.\n/);
  assert.doesNotMatch(block, /@/);
  assert.doesNotMatch(block, /as the voices were generated/);
  assert.match(directorStageplayBlock(retimePlay(PLAY, []), ids), /Times are seconds on the recording \(as the voices were generated; the recording may drift from them\)\./);

  const long: StagePlay = {...PLAY, scenes: [{...PLAY.scenes[0], events: Array.from({length: 3000}, (_, i) => ({kind: 'direction', id: `d${i}`, category: null, text: `Something happens, number ${i}.`, timing: null, duration: 1, enters: [], exits: [], refs: [], start: i, end: i + 1}))}] as StagePlay['scenes']};
  const cut = directorStageplayBlock(retimePlay(long, []), ids);
  assert.ok(cut.length <= DIRECTOR_BLOCK_MAX, String(cut.length));
  assert.match(cut, /\n… \(the play goes on; \d+ more lines are left out here\)$/);
});

test('an act designer sees what the play shows during its act, by scene and seconds from the scene\'s start', () => {
  const t = retimePlay(PLAY, []);
  const s2 = PLAY.scenes[1].start;
  const treatment = {cast: [{id: 'ada', kind: 'figure', description: '', meaning: ''}, {id: 'caller', kind: 'figure', description: '', meaning: '', from: {id: 'character-1', version: 'v'}}]} as unknown as Treatment;
  const block = designerStageplayBlock(t, [{scene: 4, start: s2 - 1, end: s2 + 3}, {scene: 5, start: s2 + 3, end: 70}], treatment, {investor: 'character-1'})!;
  assert.ok(block.startsWith('## The stage play in this act\n'));
  assert.match(block, /\nThe play's characters in the treatment's cast: Ada is `ada`; Investor is `caller`\.\n/);
  assert.match(block, /\n- scene 4, 1\.0 s: scene 2 of the play\. "The street" SETTING: The pavement outside the garage\. .* AT RISE: Ada stands in the cone of light, phone to her ear, breathing hard\.\n/);
  assert.match(block, /\n- scene 4, \d\.\d–\d\.\d s: Ada \(into phone\): Theo\. Don't build it yet\.\n/);
  assert.match(block, /\n- scene 5, \d\.\d–\d\.\d s: \(Ada lowers the phone and looks up at the streetlight\.\)\n/);
  assert.match(block, /\n- scene 4, 0\.0 s: scene 1 of the play, under way\. "The whiteboard"/);
  assert.match(block, /\n- scene 4, 0\.0–1\.0 s: \(LIGHTS FADE\)\n/, 'the end of the scene before, as far as it reaches into the act');
  assert.doesNotMatch(block, /It flattens in March/, 'nothing from before the act');
  assert.equal(designerStageplayBlock(t, [{scene: 9, start: 100, end: 110}], treatment), undefined, 'nothing of the play in the act');
});

// ---------------------------------------------------------------- the prompts

test('the stage play is a section added to the director and designer prompts, and nothing at all without one', () => {
  const scene = {scene: 1, sceneId: 's01', stack: 'math' as const, sceneCount: 2, frames: 120, fps: 60, row: '{}', edgeIn: 'fade', edgeOut: 'cut', words: [], staging: ''};
  const S = '## The stage play\n\nA line.';
  for (const verse of ['', '## The Channelverse\n\nX']) {
    const base = {transcript: '[00:00.0–00:02.0] Hello', brief: 'notes', durationSec: 2, visuals: '2d' as const, verse};
    const without = prompts.directorPrompt(base);
    assert.equal(prompts.directorPrompt({...base, stageplay: undefined}), without);
    assert.equal(prompts.directorPrompt({...base, stageplay: '  '}), without);
    const withPlay = prompts.directorPrompt({...base, stageplay: S});
    assert.equal(withPlay.replace(`\n${S}\n`, ''), without, 'the section is all that is added');
    assert.ok(withPlay.indexOf(S) < withPlay.indexOf('## How to think'), 'before the director is told how to think');
  }
  for (const earlier of [undefined, '[{"scene":1}]']) {
    const base = {actId: 'a1', actScenes: '1–2', treatmentJson: '{}', actLine: 'ACT', earlier, scene};
    const without = prompts.designerPrompt(base);
    assert.equal(prompts.designerPrompt({...base, stageplay: undefined}), without);
    const withPlay = prompts.designerPrompt({...base, stageplay: S});
    assert.equal(withPlay.replace(`\n${S}\n`, ''), without);
    assert.ok(withPlay.indexOf(S) < withPlay.indexOf('## This turn'));
  }
});

const whisper = recording(shifted);
/** Runs the director far enough to see its prompt: the stand-in agent answers with a failure. */
const directorPromptOf = async (projectId: string, dir: string): Promise<string> => {
  const seen: ClaudeRunOptions[] = [];
  await assert.rejects(runDirector({projectId, dir, whisper, brief: 'notes', durationSec: 70, visuals: '2d', channel: EXPLAINER, run: async (o) => (seen.push(o), {type: 'result', ok: false, text: '', sessionId: 's', durationMs: 1, error: 'stand-in'})}), /the director failed/);
  return seen[0].prompt;
};

test('without stageplay.json the director is asked exactly what it was asked before; with one, the play is all that is added', async () => {
  const plain = makeProject(box.projects, 'plain', {}, {mode: 'auto'});
  const transcript = formatTranscript(whisper);
  const today = prompts.directorPrompt({transcript, brief: 'notes', durationSec: 70, visuals: '2d', feedback: undefined, verse: inventoryBlock(null, {allowed: ['math'], visuals: '2d', script: `notes\n${transcript}`, role: 'director'}), styleFile: styleFileOf(plain)});
  assert.equal(await directorPromptOf('plain', plain), today);

  const voiced = makeProject(box.projects, 'voiced', {'stageplay.json': JSON.stringify(PLAY)}, {mode: 'auto'});
  const prompt = await directorPromptOf('voiced', voiced);
  const block = directorStageplayBlock(retimePlay(PLAY, heardTokens(whisper)), characterIds(PLAY, null, ['math']));
  assert.ok(prompt.includes(block));
  assert.equal(prompt.replace(`\n${block}\n`, ''), today.replace(styleFileOf(plain), styleFileOf(voiced)));
});

test('without stageplay.json an act designer is asked exactly what it was asked before; with one, its part of the play is all that is added', async () => {
  // Two scenes, one per scene of the play, on a clock of their own.
  let t = 0;
  const words: VoiceTimings['words'] = [];
  const beats = PLAY.scenes.map((s, index) => {
    const start = t;
    const text = lines({...PLAY, scenes: [s]}).map((l) => l.text).join(' ');
    for (const w of narrationTokens(text)) {
      words.push({text: w, word: w, beat: index, start: t, end: t + 0.3, matched: true});
      t += 0.35;
    }
    return {index, start, end: t, text};
  });
  const timings: VoiceTimings = {audio: {file: 'voice/voiceover.wav', duration: t}, beats, words};
  const raw = {
    title: 'The Last Pivot',
    thesis: 'A pivot is a confession',
    palette: [],
    world: {setting: 'A garage', metaphor: 'A curve', rules: [], places: []},
    cast: [{id: 'ada', kind: 'figure', description: 'a founder', meaning: 'the doubt'}],
    acts: [{id: 'a1', title: 'One', purpose: 'p', register: 'graphic', scenes: [1, 2]}],
    setPieces: [{scene: 1, idea: 'i', why: 'w'}, {scene: 2, idea: 'i', why: 'w'}],
    scenes: beats.map((b, i) => ({title: `Scene ${i + 1}`, narration: b.text, point: 'a point', idea: 'an idea', register: 'graphic', registerWhy: 'people', transitionIn: i ? 'cut' : 'fade', dimension: '2d'})),
  };
  const v = validateTreatment(raw, null, undefined, '2d', {channel: EXPLAINER});
  assert.deepEqual(v.fatal, []);
  const treatment = v.treatment!;
  const dir = makeProject(box.projects, 'designed', {'stageplay.json': JSON.stringify(PLAY)}, {mode: 'auto'});
  const promptOf = async (stageplay: ReturnType<typeof designStageplay>) => {
    const seen: ClaudeRunOptions[] = [];
    const ctx = {projectId: 'designed', dir, treatment, timings, fps: 30, run: async (o: ClaudeRunOptions) => (seen.push(o), {type: 'result' as const, ok: false, text: '', sessionId: 's', durationMs: 1, error: 'stand-in'}), ...(stageplay ? {stageplay} : {})};
    await designScene(ctx, treatment.acts[0], 2, {note: 'Again.', designs: new Map()});
    return seen[0].prompt;
  };
  const without = await promptOf(undefined);
  assert.doesNotMatch(without, /stage play/i);
  const sp = designStageplay('designed', dir, timings);
  assert.ok(sp?.timed.aligned, 'the play is laid on the voice timings');
  const withPlay = await promptOf(sp);
  const start = withPlay.indexOf('\n## The stage play in this act\n');
  assert.ok(start > 0);
  const block = withPlay.slice(start + 1, withPlay.indexOf('\n\n## This turn', start) + 1).trimEnd();
  assert.match(block, /\n- scene 2, 0\.0 s: scene 2 of the play\. "The street"/);
  assert.match(block, /\n- scene 1, [\d.–]+ s: Ada: It flattens in March\./);
  assert.match(block, /\n- scene 2, [\d.–]+ s: Ada \(into phone\): Theo\. Don't build it yet\./);
  assert.equal(withPlay.replace(`\n${block}\n`, ''), without);
  assert.equal(designStageplay('plain', path.join(box.projects, 'plain'), timings), undefined, 'a project without a stage play has none');
});
