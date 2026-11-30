// What the sound designer is told of a project's stage play: for each scene, the play's moments
// laid on the recording, at seconds on the project timeline and in the play's order (the sounds the
// play asks for marked, who speaks when, directions, pauses, settings, transitions), cut to size,
// and keyed by their seconds from the scene's start so a scene that only moves keeps its sounds; a
// section of its system prompt on what they oblige; a scene designed again when its part of the
// play changes. A project without a play, or with one that cannot be read or laid on the
// recording, is told and keyed exactly as before. The designer is a stand-in; no agent runs.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {ClaudeResult, ClaudeRunOptions} from '../server/agent/claude';
import type {StagePlay} from '../shared/stageplay';

// Some tests read the stage's info and warn lines.
process.env.STUDIO_LOG_LEVEL = 'info';
const {sfxSandbox} = await import('./helpers/sfx-sandbox');
const box = await sfxSandbox('splay');
const stage = await import('../server/build/sound');
const {readMemo} = await import('../server/build/scaffold');
const {PROMPTS_DIR} = await import('../server/prompts');
const {ENGINE_CONTRACTS} = await import('../server/sfx/engines/index');
const {SFX_ENGINES} = await import('../shared/sound');
const {SOUND_BLOCK_MAX, designerStageplayBlock, directorStageplayBlock, heardOf, retimePlay, soundStageplayBlock} = await import('../server/build/stageplayPrompt');

test.after(() => box.cleanup());

const PLAY = JSON.parse(fs.readFileSync(new URL('./fixtures/stageplay/last-pivot.json', import.meta.url), 'utf8')) as StagePlay;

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

/** The play with every time moved by `d` seconds. */
const shiftPlay = (play: StagePlay, d: number): StagePlay =>
  JSON.parse(JSON.stringify(play), (k, v) => ((k === 'start' || k === 'end') && typeof v === 'number' ? v + d : v)) as StagePlay;

/** The play's spoken words as a recording on another clock would time them. */
const recordingOf = (play: StagePlay, at: (g: number) => number) =>
  heardOf(
    play.scenes.flatMap((s) =>
      s.events.flatMap((e) =>
        e.kind !== 'speech'
          ? []
          : e.parts.flatMap((p) => {
              if (p.kind !== 'line') return [];
              const ws = p.text.split(/\s+/).filter(Boolean);
              const step = (p.end - p.start) / ws.length;
              return ws.map((text, k) => ({text, start: at(p.start + k * step), end: at(p.start + (k + 1) * step)}));
            }),
      ),
    ),
  );

const rowsOf = (text: string) => text.split('\n').filter((l) => l.startsWith('- '));

// ---------------------------------------------------------------- one scene's view

test('a sound scene sees the play\'s moments that start in it, in the play\'s order, at seconds on the project timeline', async () => {
  const {out: t} = await captureLogs(() => retimePlay(PLAY, []));
  const first = soundStageplayBlock(t, {from: 0, to: 12, last: false})!;
  assert.ok(first.text.startsWith('## The stage play in this scene\n\nThe voice-over was recorded from a stage play. '));
  assert.match(first.text, /\(the clock of this message and of sfx_context\):\nWhere and when the whole play is set: A converted garage in an unnamed city\. The present, three weeks before the money runs out\.\n- /);
  assert.deepEqual(rowsOf(first.text), [
    '- 0.00 PLAY SCENE 1 "The whiteboard" begins. SETTING: A narrow garage turned office. Upstage, a whiteboard covered edge to edge in a growth curve that rises, flattens, then falls. Down left, two folding desks pushed together under a single hanging bulb. Down right, a door to the street. Cold light; the bulb buzzes. AT RISE: Ada stands at the whiteboard, marker in hand, staring at the curve. Theo sits at the desks with his back to her, typing.',
    '- 3.00–4.66 LINE Ada: It flattens in March.',
    '- 5.05–6.71 LINE Theo (without turning): Everything flattens in March.',
    '- 6.71–7.71 PAUSE (beat): nobody speaks',
    '- 7.71–10.61 LINE Ada: That\'s not a law of nature, Theo.',
    '- 10.61–11.61 DIRECTION: She caps the marker.',
    '- 11.61–13.68 LINE Ada: It\'s a law of us.',
  ]);
  assert.deepEqual([first.rows, first.asks], [7, 0]);

  // The next scene: the play scene and the line that began before it are under way; the sound cue
  // starts here, so it is this scene's to make.
  const second = soundStageplayBlock(t, {from: 12, to: 30, last: false})!;
  const rows = rowsOf(second.text);
  assert.match(rows[0], /^- UNDER WAY since 0\.00: PLAY SCENE 1 "The whiteboard"\. SETTING: A narrow garage turned office\. .* the bulb buzzes\.$/);
  assert.doesNotMatch(rows[0], /AT RISE/, 'what was on stage at rise is over');
  assert.equal(rows[1], '- UNDER WAY since 11.61 (until 13.68): LINE Ada: It\'s a law of us.');
  assert.equal(rows[2], '- 13.68–15.18 SOUND CUE, make it: a phone buzzes on the desk, twice');
  assert.ok(rows.includes('- 18.06–20.06 DIRECTION: Theo taps the phone and slides it to the middle of the desk.'));
  assert.ok(rows.includes('- 20.06–22.54 LINE Investor (off): Ada! Theo! How\'s my favourite garage?'));
  assert.equal(second.asks, 1);
  assert.doesNotMatch(second.text, /@/, 'the markup is read as names');

  const third = soundStageplayBlock(t, {from: 30, to: 48, last: false})!;
  const r3 = rowsOf(third.text);
  assert.equal(r3[1], '- 29.98–31.22 LINE Ada (to Theo): Let him finish.', 'a moment a hair before a scene start counts as in it');
  for (const row of [
    '- 31.22–35.22 PAUSE (long pause): nobody speaks',
    '- 39.84 LIGHTS CUE: the bulb flickers once and steadies',
    '- 39.84–41.84 PROJECTION CUE: the curve on the whiteboard redraws itself, rising this time',
    '- 43.09–44.09 DIRECTION: Ada exits to the street. The door bangs behind her.',
    '- 44.91 MUSIC CUE, make it: a single low synth note, held',
    '- 44.91–47.91 TRANSITION: LIGHTS FADE',
  ])
    assert.ok(r3.includes(row), row);
  assert.ok(r3.indexOf('- 39.84 LIGHTS CUE: the bulb flickers once and steadies') < r3.indexOf('- 44.91 MUSIC CUE, make it: a single low synth note, held'), "in the play's order");
  assert.equal(third.asks, 1, 'sound and music ask for a sound; lights and projections do not');
  assert.doesNotMatch(third.text, /phone buzzes/, 'nothing that starts before the scene and is over');

  // The video's last scene takes what comes after it starts, up to the end of the play.
  const last = soundStageplayBlock(t, {from: 48, to: 56, last: true})!;
  const r4 = rowsOf(last.text);
  assert.equal(r4[0], '- 47.91 TRANSITION: END OF SCENE');
  assert.match(r4[1], /^- 47\.91 PLAY SCENE 2 "The street" begins\. TIME: A minute later\. SETTING: The pavement outside the garage\. .* AT RISE: Ada stands in the cone of light, phone to her ear, breathing hard\.$/);
  assert.equal(r4.at(-2), '- 55.11–56.61 TRANSITION: BLACKOUT');
  assert.equal(r4.at(-1), '- 56.61 TRANSITION: END OF PLAY');
  assert.equal(soundStageplayBlock(t, {from: 48, to: 56, last: false})!.text.includes('END OF PLAY'), false, 'a scene that is not the last ends where it ends');

  assert.equal(soundStageplayBlock(t, {from: 100, to: 110, last: false}), undefined, 'nothing of the play in the scene');
});

test('the times are those of the recording: the play is laid on the words heard', async () => {
  const at = (g: number) => 5 + 1.1 * g;
  const {out: t} = await captureLogs(() => retimePlay(PLAY, recordingOf(PLAY, at)));
  assert.equal(t.aligned, true);
  const block = soundStageplayBlock(t, {from: 18, to: 34, last: false})!;
  assert.ok(rowsOf(block.text).includes(`- ${at(13.676).toFixed(2)}–${at(15.176).toFixed(2)} SOUND CUE, make it: a phone buzzes on the desk, twice`), block.text);
});

test('a plain silence is a pause for the sound designer and nothing for the director and the designers', async () => {
  const hold = {kind: 'direction', id: 'd99', category: null, text: '', timing: 'hold', duration: 3, enters: [], exits: [], refs: [], start: 53.11, end: 56.11};
  const held: StagePlay = {...PLAY, scenes: [PLAY.scenes[0], {...PLAY.scenes[1], events: [...PLAY.scenes[1].events, hold as StagePlay['scenes'][number]['events'][number]]}]};
  const {out: [t, t0]} = await captureLogs(() => [retimePlay(held, []), retimePlay(PLAY, [])]);
  assert.ok(rowsOf(soundStageplayBlock(t, {from: 48, to: 60, last: true})!.text).includes('- 53.11–56.11 PAUSE: nobody speaks'));
  assert.equal(directorStageplayBlock(t, []), directorStageplayBlock(t0, []));
  const treatment = {cast: []} as never;
  assert.equal(designerStageplayBlock(t, [{scene: 1, start: 48, end: 60}], treatment), designerStageplayBlock(t0, [{scene: 1, start: 48, end: 60}], treatment));
});

test('a scene that only moves keeps its key; an edit of the play inside it changes the key', async () => {
  const {out: [t, moved]} = await captureLogs(() => [retimePlay(PLAY, []), retimePlay(shiftPlay(PLAY, 10), [])]);
  const a = soundStageplayBlock(t, {from: 12, to: 30, last: false})!;
  const b = soundStageplayBlock(moved, {from: 22, to: 40, last: false})!;
  assert.notEqual(a.text, b.text, 'the message names the new seconds');
  assert.equal(a.key, b.key);
  const edited = JSON.parse(JSON.stringify(PLAY).replace('a phone buzzes on the desk, twice', 'a phone rings once')) as StagePlay;
  const {out: te} = await captureLogs(() => retimePlay(edited, []));
  assert.notEqual(soundStageplayBlock(te, {from: 12, to: 30, last: false})!.key, a.key);
  assert.equal(soundStageplayBlock(te, {from: 0, to: 12, last: false})!.key, soundStageplayBlock(t, {from: 0, to: 12, last: false})!.key, 'a scene the edit does not reach keeps its key');
});

test('a scene\'s view is cut at a whole line under its cap, saying how much is left out, and the cut is logged', async () => {
  const long: StagePlay = {...PLAY, scenes: [{...PLAY.scenes[0], events: Array.from({length: 400}, (_, i) => ({kind: 'direction', id: `d${i}`, category: 'sound', text: `Something is heard, number ${i}.`, timing: null, duration: 0.05, enters: [], exits: [], refs: [], start: i * 0.05, end: (i + 1) * 0.05}))}] as StagePlay['scenes']};
  const {out: block, lines} = await captureLogs(() => soundStageplayBlock(retimePlay(long, []), {from: 0, to: 20, last: true}, {projectId: 'p1', scene: 's01'})!);
  assert.ok(block.text.length <= SOUND_BLOCK_MAX, String(block.text.length));
  assert.match(block.text, /\n… \(the play goes on; \d+ more lines are left out here\)$/);
  assert.equal(block.rows, 401, 'the key and the counts hold every moment');
  const warn = lines.find((l) => l.level === 'warn' && l.message === 'the stage play is cut short in the sound designer prompt');
  assert.ok(warn, JSON.stringify(lines));
  assert.equal(warn.projectId, 'p1');
  assert.equal(warn.scene, 's01');
});

// ---------------------------------------------------------------- the stage

stage.soundDeps.broadcast = () => undefined;
stage.soundDeps.postNote = async () => undefined;
stage.soundDeps.isBuilding = async () => false;
stage.soundDeps.revoiceActive = () => false;
// Fixed, so the messages can be written out in full.
stage.soundDeps.engines = async () => [{id: 'python', available: true}];
stage.soundDeps.voiceLevel = async () => ({loudnessLufs: -20, speechBandDb: null});

/**
 * A one-scene play voiced as the test project's words, on a clock 0.3 s behind the recording: a
 * bell cue inside the first speech, a beat, the second speech, a rain cue, a light cue and a
 * blackout. `rain`: more sound cues after the rain.
 */
const shopPlay = (o: {words?: [string, string, string]; rain?: string[]} = {}): StagePlay => {
  const [w1, w2, w3] = o.words ?? ['The shop door closes', 'and then', 'rain starts'];
  const line = (id: string, text: string, start: number, end: number) => ({kind: 'line' as const, id, text, voice: text, cut: false, overlapAt: null, start, end});
  const cue = (id: string, category: 'sound' | 'lights' | null, text: string, start: number, end: number, timing: string | null = null) => ({kind: 'direction' as const, id, category, text, timing, duration: end - start || null, enters: [], exits: [], refs: [], start, end});
  const rain = o.rain ?? ['rain on the window, rising'];
  const step = 1.6 / rain.length;
  return {
    format: 'ensemble-stageplay',
    version: 1,
    title: 'Closing time',
    subtitle: null,
    by: null,
    place: 'A corner shop.',
    time: 'Dusk.',
    cast: [{name: 'Narrator', key: 'narrator', description: 'The shopkeeper.', lines: 2}],
    acts: [],
    duration: 7.7,
    scenes: [
      {
        id: 's1',
        act: null,
        label: '1',
        title: 'The shop',
        setting: 'A corner shop at dusk; a bell hangs over the door.',
        atRise: '+@Narrator stands at the counter.',
        time: null,
        onStageAtRise: ['Narrator'],
        start: 0,
        end: 7.7,
        events: [
          {kind: 'speech', id: 'sp1', character: 'Narrator', key: 'narrator', wryly: null, refs: [], group: null, start: 0.2, end: 3.2, parts: [line('l1', w1, 0.2, 1.5), cue('d1', 'sound', 'the bell over the door jingles', 1.5, 2.3), line('l2', w2, 2.7, 3.2)]},
          cue('d2', null, 'beat', 3.3, 3.6, 'beat'),
          {kind: 'speech', id: 'sp2', character: 'Narrator', key: 'narrator', wryly: null, refs: [], group: null, start: 4.1, end: 5.1, parts: [line('l3', w3, 4.1, 5.1)]},
          ...rain.map((text, k) => cue(`r${k}`, 'sound', text, 5.1 + k * step, 5.1 + (k + 1) * step)),
          cue('d3', 'lights', 'the shop lights dim', 6.7, 6.7),
          {kind: 'transition', id: 't1', name: 'BLACKOUT', duration: 1, start: 6.7, end: 7.7},
          {kind: 'transition', id: 't2', name: 'END OF PLAY', duration: 0, start: 7.7, end: 7.7},
        ],
      },
    ],
  };
};
const writePlay = (dir: string, play: StagePlay | string) => fs.writeFileSync(path.join(dir, 'stageplay.json'), typeof play === 'string' ? play : JSON.stringify(play));

type Turn = {prompt: string; system: string};
/** Runs the stage with a designer that leaves every scene silent: the turns by scene, and the log. */
const runStage = async (id: string) => {
  const turns: Record<string, Turn> = {};
  const run = async (opts: ClaudeRunOptions): Promise<ClaudeResult> => {
    turns[opts.label.replace('build:sound:', '')] = {prompt: opts.prompt, system: opts.appendSystemPrompt ?? ''};
    return {type: 'result', ok: true, sessionId: '', text: 'SOUND: none — a test', durationMs: 1, costUsd: 0};
  };
  const {out, lines} = await captureLogs(async () => {
    const started = await stage.startSound(id, {origin: 'manual', run});
    await stage.soundSettled(id);
    return started;
  });
  return {total: out.total, turns, lines};
};

/** The test project's messages as the stage has always written them. */
const PLAIN = {
  s01: [
    'Scene s01 "The shop": project 0.00–4.00 s (4.00 s) at 30 fps. Register: explanatory.',
    'Narration: "The shop door closes and then"',
    'Intent: the shop closes for the night',
    'Visual: a shop front at dusk',
    'Timed events (on the words in quotes): "door closes": the door swings shut',
    'Bed: this scene is in no place. Do not add a bed.',
    'Voice level L_vo: −20.0 LUFS.',
    'Engines installed now: python.',
    'Budget: at most 2 spot cues. Hard limits of this turn: 8 clips, 12 renders.',
    'You may place sounds that start between 0.00 and 5.50 s.',
    'No cartoon accents.',
    'Begin with sfx_context {"scene": "s01"}.',
    '',
  ].join('\n'),
  s02: [
    'Scene s02 "Rain": project 4.00–8.00 s (4.00 s) at 30 fps. Register: explanatory.',
    'Narration: "rain starts"',
    'Intent: weather turns',
    'Visual: rain on the window',
    'Timed events (on the words in quotes): "rain": first drops hit the glass',
    'Bed: this scene is in no place. Do not add a bed.',
    'Voice level L_vo: −20.0 LUFS.',
    'Engines installed now: python.',
    'Budget: at most 2 spot cues. Hard limits of this turn: 8 clips, 12 renders.',
    'You may place sounds that start between 3.75 and 8.00 s.',
    'No cartoon accents.',
    'Begin with sfx_context {"scene": "s02"}.',
    '',
  ].join('\n'),
};
/** The system prompt as the stage has always written it: the brief, then the engines' contracts. */
const PLAIN_SYSTEM = `${fs.readFileSync(path.join(PROMPTS_DIR, 'sound-designer.md'), 'utf8').trimEnd()}\n\n${SFX_ENGINES.map((e) => ENGINE_CONTRACTS[e].trim()).join('\n\n')}\n`;
const PLAY_SECTION = fs.readFileSync(path.join(PROMPTS_DIR, 'sound-stageplay.md'), 'utf8').trim();
/** A scene's reuse key as the stage has always made it. */
const plainKey = (s: {id: string; frames: number; narration: string; basis: unknown}, bed: unknown) =>
  crypto.createHash('sha256').update(JSON.stringify({v: 1, scene: s.id, frames: s.frames, narration: s.narration, basis: s.basis, bed})).digest('hex');

/** Asserts that the run's turns are those of a project without a play. */
const assertPlain = (turns: Record<string, Turn>) => {
  assert.deepEqual(Object.keys(turns).sort(), ['s01', 's02']);
  for (const id of ['s01', 's02'] as const) {
    assert.equal(turns[id].prompt, PLAIN[id], id);
    assert.equal(turns[id].system, PLAIN_SYSTEM);
  }
};

test('without stageplay.json every scene message, the system prompt and every reuse key are exactly what they were', async () => {
  const {id, dir} = box.makeProject();
  const {total, turns} = await runStage(id);
  assert.equal(total, 2);
  assertPlain(turns);
  assert.equal(stage.soundDesignerPrompt(), PLAIN_SYSTEM);
  assert.equal(stage.soundDesignerPrompt({stageplay: false}), PLAIN_SYSTEM);
  const {out: scenes} = await captureLogs(() => stage.soundScenes(id, 'manual'));
  const beds = stage.planBeds(scenes.scenes, scenes.duration);
  const memo = readMemo(dir).sound!;
  scenes.scenes.forEach((s, i) => {
    assert.equal(memo[s.id].key, plainKey(s, beds.plans[i]), s.id);
    assert.equal(stage.sceneKey(s, beds.plans[i]), plainKey(s, beds.plans[i]));
  });
});

test('a project voiced from a stage play: each turn gets the play\'s moments in its scene on the recording\'s clock, and the system prompt says what they oblige', async () => {
  const {id, dir} = box.makeProject();
  writePlay(dir, shopPlay());
  const {total, turns, lines} = await runStage(id);
  assert.equal(total, 2);
  const s01 = [
    '## The stage play in this scene',
    '',
    "The voice-over was recorded from a stage play. The play's moments in this scene, in the play's order, at seconds on the project timeline (the clock of this message and of sfx_context):",
    'Where and when the whole play is set: A corner shop. Dusk.',
    '- 0.30 PLAY SCENE 1 "The shop" begins. SETTING: A corner shop at dusk; a bell hangs over the door. AT RISE: Narrator stands at the counter.',
    '- 0.50–1.80 LINE Narrator: The shop door closes',
    '- 1.80–2.60 SOUND CUE, make it: the bell over the door jingles',
    '- 3.00–3.50 LINE Narrator: and then',
    '- 3.60–3.90 PAUSE (beat): nobody speaks',
  ].join('\n');
  const s02 = [
    '## The stage play in this scene',
    '',
    "The voice-over was recorded from a stage play. The play's moments in this scene, in the play's order, at seconds on the project timeline (the clock of this message and of sfx_context):",
    'Where and when the whole play is set: A corner shop. Dusk.',
    '- UNDER WAY since 0.30: PLAY SCENE 1 "The shop". SETTING: A corner shop at dusk; a bell hangs over the door.',
    '- 4.40–5.40 LINE Narrator: rain starts',
    '- 5.40–7.00 SOUND CUE, make it: rain on the window, rising',
    '- 7.00 LIGHTS CUE: the shop lights dim',
    '- 7.00–8.00 TRANSITION: BLACKOUT',
    '- 8.00 TRANSITION: END OF PLAY',
  ].join('\n');
  // The play's section is all that is added, after what the scene shows and before its bed.
  for (const [scene, block] of [['s01', s01], ['s02', s02]] as const) {
    const {prompt, system} = turns[scene];
    assert.equal(prompt, PLAIN[scene].replace('\nBed: ', `\n\n${block}\n\nBed: `), prompt);
    assert.equal(system, `${PLAIN_SYSTEM}\n${PLAY_SECTION}\n`);
    assert.equal(system, stage.soundDesignerPrompt({stageplay: true}));
  }
  assert.match(PLAY_SECTION, /^## The stage play\n/);
  assert.match(PLAY_SECTION, /A cue marked "make it" is a sound the play asks for: make it\./);

  const used = lines.find((l) => l.context === 'build:sound' && l.message === 'the sound designer is given the stage play');
  assert.ok(used, 'logged when the play is used');
  assert.equal(used.level, 'info');
  assert.equal(used.projectId, id);
  assert.deepEqual(used.rows, {s01: 5, s02: 6});
  assert.deepEqual(used.asks, {s01: 1, s02: 1});
  const spoken = /door closes|and then|rain starts/i;
  for (const l of lines.filter((x) => x.level !== 'debug' && (x.context === 'build:sound' || x.context === 'stageplay'))) assert.doesNotMatch(JSON.stringify(l), spoken, `no speech in ${l.message}`);
});

test('editing the play designs again only the scenes whose part of it changed; more sounds asked for than the budget raise it', async () => {
  const {id, dir} = box.makeProject();
  writePlay(dir, shopPlay());
  assert.equal((await runStage(id)).total, 2);
  assert.equal((await runStage(id)).total, 0, 'nothing changed: nothing is designed again');
  const keys = Object.fromEntries(Object.entries(readMemo(dir).sound!).map(([k, m]) => [k, m.key]));

  writePlay(dir, shopPlay({rain: ['rain on the window', 'a far thunder roll', 'a gutter overflows']}));
  const again = await runStage(id);
  assert.equal(again.total, 1);
  assert.deepEqual(Object.keys(again.turns), ['s02']);
  assert.match(again.turns.s02.prompt, /\n- 5\.40–5\.93 SOUND CUE, make it: rain on the window\n- 5\.93–6\.47 SOUND CUE, make it: a far thunder roll\n- 6\.47–7\.00 SOUND CUE, make it: a gutter overflows\n/);
  assert.match(again.turns.s02.prompt, /\nBudget: at most 3 spot cues\. /, 'the budget holds every sound the play asks for');
  const after = readMemo(dir).sound!;
  assert.equal(after.s01.key, keys.s01);
  assert.notEqual(after.s02.key, keys.s02);

  // Without the play the scenes are keyed as any other project's again.
  fs.rmSync(path.join(dir, 'stageplay.json'));
  const plain = await runStage(id);
  assert.equal(plain.total, 2);
  assertPlain(plain.turns);
});

test('a play that cannot be read or laid on the recording is left out with a warning; the stage goes on as without one', async () => {
  const broken = box.makeProject();
  writePlay(broken.dir, '{"format": "ensemble-stageplay", ');
  const b = await runStage(broken.id);
  assert.equal(b.total, 2);
  assertPlain(b.turns);
  assert.ok(b.lines.some((l) => l.level === 'warn' && l.context === 'stageplay' && /not JSON/.test(String(l.message))), 'the unreadable play is logged');

  const other = box.makeProject();
  writePlay(other.dir, shopPlay({words: ['Completely unrelated words', 'nobody said', 'here at all']}));
  const o = await runStage(other.id);
  assert.equal(o.total, 2);
  assertPlain(o.turns);
  const warn = o.lines.find((l) => l.level === 'warn' && l.context === 'build:sound' && l.message === 'the stage play could not be laid on the recording; the sounds are designed without it');
  assert.ok(warn, JSON.stringify(o.lines.filter((l) => l.level === 'warn')));
  assert.equal(warn.projectId, other.id);
  const memo = readMemo(other.dir).sound!;
  assert.equal(memo.s01.state, 'done');
});
