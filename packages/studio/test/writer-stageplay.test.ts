// What a scene writer is told of a project's stage play: the play's moments in its scene laid on
// the voice timings, at frames of the scene as its words table counts them (the play scene with its
// setting, who says each line and how, directions, the cues the picture can show, pauses and
// transitions), the play's characters as the scene's cast components, and a rule on what that
// obliges; the same scene owns a moment for the writer as for the sound designer; a scene stands
// only for the part of the play it was written from. A project without a play, or with one that
// cannot be read, is told exactly what it was told before. The writer is a stand-in; no agent runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {ClaudeRunOptions} from '../server/agent/claude';
import type {SceneJobContext} from '../server/build/scenes';
import type {ChannelBrief, Project, Treatment, VoiceTimings} from '../shared/types';
import type {StagePlay} from '../shared/stageplay';
import {fakeRun, makeProject, verseSandbox, writeFile} from './fixtures/verse';

// Some tests read the info and warn lines.
process.env.STUDIO_LOG_LEVEL = 'info';
const box = verseSandbox('writer-stageplay-test');
const prompts = await import('../server/prompts');
const {buildSettled, launchJob} = await import('../server/build/pipeline');
const {readMemo} = await import('../server/build/scaffold');
const {sceneStands, writeScene} = await import('../server/build/scenes');
const {treatmentToPlan, validateTreatment} = await import('../server/build/story');
const {narrationTokens} = await import('../server/build/text');
const {WRITER_BLOCK_MAX, retimePlay, soundStageplayBlock, writerStageplayBlock} = await import('../server/build/stageplayPrompt');

test.after(() => box.cleanup());

const PLAY = JSON.parse(fs.readFileSync(new URL('./fixtures/stageplay/last-pivot.json', import.meta.url), 'utf8')) as StagePlay;
const EXPLAINER: ChannelBrief = {type: 'explainer', stacks: ['math']};

type LogLine = Record<string, unknown>;
/** Runs `fn` with the studio's log lines kept instead of printed; anything else written passes. */
const captureLogs = async <T>(fn: () => T | Promise<T>): Promise<{out: T; lines: LogLine[]}> => {
  const lines: LogLine[] = [];
  const saved = {out: process.stdout.write, err: process.stderr.write};
  const grab = (stream: NodeJS.WriteStream, write: typeof process.stdout.write) =>
    ((chunk: unknown, ...rest: unknown[]) => {
      if (typeof chunk === 'string') {
        const parsed = chunk
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            try {
              const o = JSON.parse(l) as LogLine;
              return o && typeof o === 'object' && 'context' in o && 'level' in o ? o : null;
            } catch {
              return null;
            }
          });
        if (parsed.length && parsed.every(Boolean)) {
          lines.push(...(parsed as LogLine[]));
          return true;
        }
      }
      return (write as (...a: unknown[]) => boolean).call(stream, chunk, ...rest);
    }) as typeof process.stdout.write;
  process.stdout.write = grab(process.stdout, saved.out);
  process.stderr.write = grab(process.stderr, saved.err);
  try {
    return {out: await fn(), lines};
  } finally {
    process.stdout.write = saved.out;
    process.stderr.write = saved.err;
  }
};

const rowsOf = (text: string) => text.split('\n').filter((l) => l.startsWith('- '));
const WINDOWS = [
  {from: 0, to: 12, last: false},
  {from: 12, to: 30, last: false},
  {from: 30, to: 48, last: false},
  {from: 48, to: 56, last: true},
];
const framed = (w: (typeof WINDOWS)[number]) => ({...w, fps: 30, frames: Math.round((w.to - w.from) * 30)});

// ---------------------------------------------------------------- one scene's view

test('a writer sees the play\'s moments in its scene at frames of the scene, with the play\'s characters as its cast', async () => {
  const {out: t} = await captureLogs(() => retimePlay(PLAY, []));
  const block = writerStageplayBlock(t, framed(WINDOWS[1]), [{name: 'Ada', id: 'ada'}, {name: 'Investor', id: 'caller'}])!;
  assert.ok(block.text.startsWith('## The stage play in this scene\n\nThe voice-over was recorded from a stage play. '));
  assert.match(block.text, /at frames of this scene \(frame 0 is the cut into it, as in the words table; the times are those the voices were generated with, and the recording may drift from them\):\nThe play's characters in this scene's cast: Ada is `ada`; Investor is `caller`\.\nWhere and when the whole play is set: /);
  const rows = rowsOf(block.text);
  assert.match(rows[0], /^- UNDER WAY: PLAY SCENE 1 "The whiteboard"\. SETTING: A narrow garage turned office\. .* the bulb buzzes\.$/);
  // Frames from the scene's start, as the words table rounds them.
  const f = (s: number) => Math.round((s - 12) * 30);
  assert.deepEqual(rows.slice(1, 6), [
    `- UNDER WAY since before frame 0 (until frame ${f(13.676)}): LINE Ada: It's a law of us.`,
    `- frames ${f(13.676)}–${f(15.176)} SOUND CUE (heard; show what makes it if it is on stage): a phone buzzes on the desk, twice`,
    `- frames ${f(15.176)}–${f(16.003)} LINE Theo: It's him.`,
    `- frames ${f(16.403)}–${f(18.059)} LINE Ada: Put him on speaker.`,
    `- frames ${f(18.059)}–${f(20.059)} DIRECTION: Theo taps the phone and slides it to the middle of the desk.`,
  ]);
  assert.ok(rows.includes(`- frames ${f(20.059)}–${f(22.541)} LINE Investor (off): Ada! Theo! How's my favourite garage?`), 'the parenthetical stays with its line');

  const third = rowsOf(writerStageplayBlock(t, framed(WINDOWS[2]))!.text);
  const g = (s: number) => Math.round((s - 30) * 30);
  assert.equal(third[1], `- frames 0–${g(31.22)} LINE Ada (to Theo): Let him finish.`, 'a moment a hair before the cut starts at frame 0');
  for (const row of [
    `- frames ${g(31.22)}–${g(35.22)} PAUSE (long pause): nobody speaks`,
    `- frame ${g(39.844)} LIGHTS CUE: the bulb flickers once and steadies`,
    `- frames ${g(39.844)}–${g(41.844)} PROJECTION CUE: the curve on the whiteboard redraws itself, rising this time`,
    `- frames ${g(43.086)}–${g(44.086)} DIRECTION: Ada exits to the street. The door bangs behind her.`,
    `- frames ${g(44.913)}–${g(47.913)} TRANSITION: LIGHTS FADE`,
  ])
    assert.ok(third.includes(row), row);
  assert.ok(!third.some((r) => r.includes('synth note')), 'music is not drawn: its cue is left out');
  assert.doesNotMatch(writerStageplayBlock(t, framed(WINDOWS[2]))!.text, /scene's cast/, 'no cast line without cast components');

  // The last scene holds what comes after the recording's last frame.
  const last = rowsOf(writerStageplayBlock(t, framed(WINDOWS[3]))!.text);
  assert.match(last[1], /^- frame 0 PLAY SCENE 2 "The street" begins\. TIME: A minute later\. SETTING: .* AT RISE: Ada stands in the cone of light, phone to her ear, breathing hard\.$/);
  assert.equal(last.at(-2), "- frames 213–239 (and on past this scene's end) TRANSITION: BLACKOUT");
  assert.equal(last.at(-1), '- after frame 239 TRANSITION: END OF PLAY');
  assert.equal(writerStageplayBlock(t, {from: 100, to: 110, last: false, fps: 30, frames: 300}), undefined);
});

test('the writer and the sound designer agree on which scene owns each moment', async () => {
  const {out: t} = await captureLogs(() => retimePlay(PLAY, []));
  // Each moment's own words, as both views write them, for the moments a scene owns.
  const owned = (rows: string[]) =>
    rows
      .filter((r) => !r.startsWith('- UNDER WAY'))
      .map((r) =>
        r
          .slice(2)
          .replace(/^(?:after frame \d+|frames? \d+(?:–\d+)?(?: \(and on past this scene's end\))?|\d+\.\d\d(?:–\d+\.\d\d)?) /, '')
          .replace(/^([A-Z]+ CUE)[^:]*:/, '$1:'),
      );
  for (const w of WINDOWS) {
    const sound = owned(rowsOf(soundStageplayBlock(t, w)!.text)).filter((r) => !r.startsWith('MUSIC CUE:'));
    const writer = owned(rowsOf(writerStageplayBlock(t, framed(w))!.text));
    assert.deepEqual(writer, sound, `${w.from}–${w.to}`);
  }
});

test('a writer\'s key follows its part of the play in scene frames, and its view is cut under the cap with a logged warning', async () => {
  const {out: [t, moved]} = await captureLogs(() => [retimePlay(PLAY, []), retimePlay(JSON.parse(JSON.stringify(PLAY), (k, v) => ((k === 'start' || k === 'end') && typeof v === 'number' ? v + 10 : v)) as StagePlay, [])]);
  const a = writerStageplayBlock(t, framed(WINDOWS[1]))!;
  assert.match(a.key, /^[0-9a-f]{64}$/);
  assert.equal(writerStageplayBlock(moved, {...framed(WINDOWS[1]), from: 22, to: 40})!.key, a.key, 'a scene that only moves keeps its key');
  const edited = JSON.parse(JSON.stringify(PLAY).replace('Theo taps the phone and slides it to the middle of the desk.', 'Theo throws the phone onto the desk.')) as StagePlay;
  const {out: te} = await captureLogs(() => retimePlay(edited, []));
  assert.notEqual(writerStageplayBlock(te, framed(WINDOWS[1]))!.key, a.key);
  assert.equal(writerStageplayBlock(te, framed(WINDOWS[0]))!.key, writerStageplayBlock(t, framed(WINDOWS[0]))!.key);
  assert.notEqual(writerStageplayBlock(t, framed(WINDOWS[1]), [{name: 'Ada', id: 'ada'}])!.key, a.key, 'the cast line is part of it');

  const long: StagePlay = {...PLAY, scenes: [{...PLAY.scenes[0], events: Array.from({length: 400}, (_, i) => ({kind: 'direction', id: `d${i}`, category: null, text: `Something happens on stage, number ${i}.`, timing: null, duration: 0.05, enters: [], exits: [], refs: [], start: i * 0.05, end: (i + 1) * 0.05}))}] as StagePlay['scenes']};
  const {out: block, lines} = await captureLogs(() => writerStageplayBlock(retimePlay(long, []), {from: 0, to: 20, last: true, fps: 30, frames: 600}, [], {projectId: 'p1', scene: 's01'})!);
  assert.ok(block.text.length <= WRITER_BLOCK_MAX, String(block.text.length));
  assert.match(block.text, /\n… \(the play goes on; \d+ more lines are left out here\)$/);
  const warn = lines.find((l) => l.level === 'warn' && l.message === 'the stage play is cut short in the scene writer prompt');
  assert.ok(warn);
  assert.deepEqual([warn.projectId, warn.scene], ['p1', 's01']);
});

// ---------------------------------------------------------------- the prompts

test('the play\'s section and its rule are all that is added to either writer prompt, and nothing at all without a play', () => {
  const S = '## The stage play in this scene\n\nA moment.';
  const words = [{frame: 0, word: 'hello', text: 'Hello'}];
  const auto = {sceneId: 's02', sceneFile: 'scenes/s02.tsx', component: 'Two', beat: 1, sceneCount: 3, header: '// @scene beat=1 title="Two"', frames: 120, fps: 30, videoTitle: 'T', narration: 'Hello', register: 'graphic', dimension: '2d' as const, edgeIn: 'cut', edgeOut: 'fade', design: '{}', words, world: 'W', outline: 'O', neighbours: 'N', palette: 'P', cast: 'C', kernelPages: []};
  const without = prompts.sceneWriterAutoPrompt(auto);
  assert.equal(prompts.sceneWriterAutoPrompt({...auto, stageplay: undefined}), without);
  assert.equal(prompts.sceneWriterAutoPrompt({...auto, stageplay: '  '}), without);
  assert.doesNotMatch(without, /stage play/i);
  const withPlay = prompts.sceneWriterAutoPrompt({...auto, stageplay: S});
  const rule = /\n- The stage play \(its section above\) is what happens on stage while this scene plays\. The design\n  stays the authority for layout, camera and continuity\.[\s\S]*?say so in your final reply\./.exec(withPlay)![0];
  assert.equal(withPlay.replace(`\n${S}\n`, '').replace(rule, ''), without);
  assert.ok(withPlay.indexOf(S) > withPlay.indexOf('```\nhello') && withPlay.indexOf(S) < withPlay.indexOf('## The video around it'), 'after the words table');
  assert.ok(withPlay.indexOf(rule) > withPlay.indexOf('## How to implement the design'));

  const quant = {sceneId: 's01', sceneFile: 'scenes/s01.tsx', component: 'One', beat: 0, sceneCount: 2, header: '// @scene beat=0 title="One"', frames: 90, fps: 30, videoTitle: 'T', narration: 'Hello', intent: 'I', visual: 'V', cues: [], words, outline: 'O', neighbours: 'N', palette: 'P'};
  const qWithout = prompts.sceneWriterPrompt(quant);
  assert.equal(prompts.sceneWriterPrompt({...quant, stageplay: undefined}), qWithout);
  const qWith = prompts.sceneWriterPrompt({...quant, stageplay: S});
  const qRule = /\n- The stage play \(its section above\) is what happens on stage while this scene plays\. The planned\n  visual and cues stay the authority[\s\S]*?invent nothing against it\./.exec(qWith)![0];
  assert.equal(qWith.replace(`\n${S}\n`, '').replace(qRule, ''), qWithout);
  assert.ok(qWith.indexOf(S) < qWith.indexOf('## Continuity with the rest of the video'));
});

// ---------------------------------------------------------------- the build

/** A two-scene project voiced from the play's two scenes on a clock of its own (0.35 s a word),
 * with its treatment (Ada in the cast), plan and timings; `play`: what stageplay.json holds. */
const voicedProject = (id: string, o: {mode: 'auto' | 'quantitative'; play?: StagePlay | string; created?: Record<string, string>}) => {
  let t = 0;
  const words: VoiceTimings['words'] = [];
  const beats = PLAY.scenes.map((s, index) => {
    const start = t;
    const text = s.events.flatMap((e) => (e.kind === 'speech' ? e.parts.flatMap((p) => (p.kind === 'line' ? [p.text] : [])) : [])).join(' ');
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
  const treatment = v.treatment as Treatment;
  const files: Record<string, string> = {'plan.json': JSON.stringify(treatmentToPlan(treatment)), 'voice/timings.json': JSON.stringify(timings)};
  if (o.mode === 'auto') files['treatment.json'] = JSON.stringify(treatment);
  if (o.play !== undefined) files['stageplay.json'] = typeof o.play === 'string' ? o.play : JSON.stringify(o.play);
  const extra: Partial<Project> = {mode: o.mode, ...(o.created ? {build: {state: 'done', stageplay: {created: o.created, failed: [], voiced: [], done: true}}} : {})};
  return {dir: makeProject(box.projects, id, files, extra), timings};
};

/** The scene context a build's writers get, through the build's own machinery. */
const contextOf = async (id: string): Promise<SceneJobContext> => {
  let got: SceneJobContext | null = null;
  let failed: unknown = null;
  assert.ok(launchJob(id, 'writer-stageplay-test', async (h) => {
    try {
      got = await h.sceneContext();
    } catch (e) {
      failed = e;
    }
  }));
  await buildSettled(id);
  if (failed) throw failed;
  return got!;
};

/** Writes both scenes with a stand-in writer: each scene's prompt, and the log. */
const writeBoth = async (dir: string, sc: SceneJobContext) => {
  const seen = new Map<string, string>();
  const run = fakeRun((o: ClaudeRunOptions) => {
    const sceneId = o.label.split(':').pop()!;
    seen.set(sceneId, o.prompt);
    const header = /\/\/ @scene beat=\d+ title="[^"]*"(?: stack=\w+)?/.exec(o.prompt)![0];
    writeFile(dir, `scenes/${sceneId}.tsx`, `${header}\nexport default function S${sceneId.slice(1)}() {\n  return null;\n}\n`);
  });
  const {lines} = await captureLogs(async () => {
    for (const beat of [0, 1]) {
      const r = await writeScene({...sc, run: run.run}, beat, {resumeExisting: false});
      assert.equal(r.ok, true, r.error);
    }
  });
  return {prompts: seen, lines};
};

test('a build\'s writers get their scene\'s part of the play; a scene stands only for the part it was written from', async () => {
  const id = 'voiced-auto';
  const {dir} = voicedProject(id, {mode: 'auto', play: PLAY, created: {investor: 'character-1'}});
  const {out: sc, lines: ctxLines} = await captureLogs(() => contextOf(id));
  const {prompts: seen, lines} = await writeBoth(dir, sc);
  const s01 = seen.get('s01')!;
  const s02 = seen.get('s02')!;
  assert.match(s01, /\n## The stage play in this scene\n\nThe voice-over was recorded from a stage play\. .* at frames of this scene \(frame 0 is the cut into it, as in the words table\):\nThe play's characters in this scene's cast: Ada is `ada`\.\n/);
  assert.match(s01, /\n- frame 0 PLAY SCENE 1 "The whiteboard" begins\. SETTING: A narrow garage turned office\./);
  assert.match(s01, /\n- frames \d+–\d+ LINE Theo \(without turning\): Everything flattens in March\.\n/);
  assert.match(s01, /\n- frames \d+–\d+ SOUND CUE \(heard; show what makes it if it is on stage\): a phone buzzes on the desk, twice\n/);
  assert.match(s01, /\n- The stage play \(its section above\) is what happens on stage while this scene plays\. The design\n/);
  assert.match(s02, /\n- frame 0 PLAY SCENE 2 "The street" begins\. TIME: A minute later\./);
  assert.match(s02, /\n- frames \d+–\d+ LINE Ada \(into phone\): Theo\. Don't build it yet\.\n/);
  assert.doesNotMatch(s02, /It flattens in March/);
  // The words table and the play count the same frames: Ada's first line starts on its first word.
  const firstWord = /\n\s+(\d+)\s+it\n/.exec(s01)![1];
  assert.match(s01, new RegExp(`\\n- frames ${firstWord}–\\d+ LINE Ada: It flattens in March\\.\\n`));

  const used = [...ctxLines, ...lines].find((l) => l.message === 'the scene writers are given the stage play');
  assert.ok(used, 'logged once the writers use the play');
  assert.equal(used.level, 'info');
  assert.deepEqual([used.projectId, used.aligned], [id, true]);
  assert.deepEqual(Object.keys(used.rows as object), ['s01', 's02']);
  const started = lines.filter((l) => l.message === 'scene writer started');
  assert.ok(started.every((l) => typeof l.stageplayRows === 'number' && (l.stageplayRows as number) > 0));
  for (const l of [...ctxLines, ...lines].filter((x) => x.level !== 'debug')) assert.doesNotMatch(JSON.stringify(l), /flattens in March|build it yet/, `no speech in ${l.message}`);

  // Each scene was written from its part of the play; it stands while that part is unchanged.
  const memo = readMemo(dir).sessions;
  const play = sc.stageplay!()!;
  assert.equal(memo.s01.play, play[0]!.key);
  assert.equal(memo.s02.play, play[1]!.key);
  assert.equal(sceneStands(dir, 0, memo.s01, play[0]), true);
  assert.equal(sceneStands(dir, 1, memo.s02, play[1]), true);

  // An edit of the play in the second scene: only that scene must be written again.
  fs.writeFileSync(path.join(dir, 'stageplay.json'), JSON.stringify(PLAY).replace('Ada lowers the phone and looks up at the streetlight.', 'Ada drops the phone.'));
  const {out: sc2} = await captureLogs(() => contextOf(id));
  const play2 = await captureLogs(() => sc2.stageplay!()!);
  assert.equal(sceneStands(dir, 0, memo.s01, play2.out[0]), true);
  assert.equal(sceneStands(dir, 1, memo.s02, play2.out[1]), false);
  // And without the play at all, a scene written from one is written again.
  fs.rmSync(path.join(dir, 'stageplay.json'));
  const {out: sc3} = await captureLogs(() => contextOf(id));
  assert.equal(sc3.stageplay!(), null);
  assert.equal(sceneStands(dir, 0, memo.s01, undefined), false);
});

test('without stageplay.json every writer prompt is what it was, and scenes stand as they did', async () => {
  for (const mode of ['auto', 'quantitative'] as const) {
    const id = `plain-${mode}`;
    const {dir} = voicedProject(id, {mode});
    const {out: sc} = await captureLogs(() => contextOf(id));
    assert.equal(sc.stageplay!(), null);
    const {prompts: seen} = await writeBoth(dir, sc);
    // The same as a writer given no stage play machinery at all.
    const bare: SceneJobContext = {...sc};
    delete bare.stageplay;
    const {prompts: before} = await writeBoth(dir, bare);
    for (const sceneId of ['s01', 's02']) {
      assert.equal(seen.get(sceneId), before.get(sceneId), `${mode} ${sceneId}`);
      assert.doesNotMatch(seen.get(sceneId)!, /stage play/i);
    }
    const memo = readMemo(dir).sessions;
    assert.equal('play' in memo.s01, false, 'the record of a scene is what it was');
    assert.equal(sceneStands(dir, 0, memo.s01, undefined), true);
    assert.equal(sceneStands(dir, 0, {...memo.s01, done: false}, undefined), false, 'an unfinished scene does not stand');
  }
});

test('a quantitative writer gets the play with the plan as its authority and no cast line', async () => {
  const id = 'voiced-quant';
  const {dir} = voicedProject(id, {mode: 'quantitative', play: PLAY, created: {investor: 'character-1'}});
  const {out: sc} = await captureLogs(() => contextOf(id));
  const {prompts: seen} = await writeBoth(dir, sc);
  const s01 = seen.get('s01')!;
  assert.match(s01, /\n## The stage play in this scene\n/);
  assert.doesNotMatch(s01, /scene's cast/);
  assert.match(s01, /\n- The stage play \(its section above\) is what happens on stage while this scene plays\. The planned\n  visual and cues stay the authority/);
  assert.equal(readMemo(dir).sessions.s01.play, sc.stageplay!()![0]!.key);
});

test('a play that cannot be read is left out with a warning; one that cannot be laid on the recording keeps the times it was voiced with', async () => {
  const broken = voicedProject('broken-play', {mode: 'auto', play: '{"format": "ensemble-stageplay", '});
  const {out: bsc} = await captureLogs(() => contextOf('broken-play'));
  const none = await captureLogs(() => bsc.stageplay!());
  assert.equal(none.out, null);
  assert.ok(none.lines.some((l) => l.level === 'warn' && l.context === 'stageplay' && /not JSON/.test(String(l.message))), 'the unreadable play is logged');
  const {prompts: bp} = await writeBoth(broken.dir, bsc);
  assert.doesNotMatch(bp.get('s01')!, /stage play/i);

  // Lines nobody said: nothing matches, so the play keeps its generated times and says so, as the
  // designers of the same build get it.
  const other = JSON.parse(JSON.stringify(PLAY).replace(/"text":"([^"]*)","voice"/g, '"text":"Quixotic zebras vanish","voice"')) as StagePlay;
  const o = voicedProject('unaligned-play', {mode: 'auto', play: other});
  const {out: osc} = await captureLogs(() => contextOf('unaligned-play'));
  const {out: blocks, lines} = await captureLogs(() => osc.stageplay!());
  assert.ok(blocks?.[0]);
  assert.match(blocks[0].text, /the times are those the voices were generated with, and the recording may drift from them/);
  assert.ok(lines.some((l) => l.level === 'warn' && l.message === 'the stage play could not be laid on the recording; the scene writers get it with the times it was voiced with'), JSON.stringify(lines.filter((l) => l.level === 'warn')));
  const {prompts: op} = await writeBoth(o.dir, osc);
  assert.match(op.get('s01')!, /\n## The stage play in this scene\n/);
});
