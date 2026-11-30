// What the sound designer is told: the film and television practice brief as its system prompt,
// the same for every scene and followed by how code for every engine must look, and one message
// per scene naming its time, register, bed, voice level, engines, budget and window. Both are
// complete: no placeholder is left.
import assert from 'node:assert/strict';
import test from 'node:test';
import type {SoundScene} from '../server/build/sound';

process.env.STUDIO_LOG_LEVEL ??= 'error';
const {soundDesignerPrompt, sceneMessage} = await import('../server/build/sound');
const {ENGINE_CONTRACTS} = await import('../server/sfx/engines/index');
const {SFX_ENGINES} = await import('../shared/sound');

const scene = (over: Partial<SoundScene> = {}): SoundScene => ({
  id: 's03',
  beat: 2,
  title: 'The "old" mill',
  from: 12,
  to: 19.5,
  frames: 225,
  narration: 'The wheel turns once and stops.',
  place: 'mill',
  story: false,
  placed: true,
  basis: null,
  lines: ['Point: the wheel stops', 'Timed events (on the words in quotes): "stops": wheel halts'],
  ...over,
});
const base = {fps: 30, voiceLufs: -17.84, engines: ['python', 'tone'], budget: 3, window: {from: 11.75, to: 21}};

test('the system prompt is the practice brief, then every engine\'s contract, the same for every scene', () => {
  const p = soundDesignerPrompt();
  assert.equal(soundDesignerPrompt(), p);
  assert.match(p, /^# Sound designer\n\nYou add sound effects to one scene of a narrated, animated video\. You work the way a film and television\nsound editor does/);
  for (const h of ['## The ten rules', '## Procedure', '## What gets which sound', '## When silence is right', '## Levels', '## Density', '## Shape of every sound', '## Recipes that work', '## Do not imitate', '## Report', '## Engines']) assert.ok(p.includes(`\n${h}`), h);
  assert.ok(p.indexOf('## Engines') < p.indexOf('### python'), 'the contracts follow the Engines heading');
  for (const id of SFX_ENGINES) assert.ok(p.includes(ENGINE_CONTRACTS[id].trim()), `${id} contract`);
  assert.match(p, /First line exactly `SOUND: <n> cues` or\n`SOUND: none — <reason>`/);
  assert.doesNotMatch(p, /\{\{[A-Z_]+\}\}/);
});

test('a scene\'s message: its time, register, voice level, engines, budget, window and how to begin', () => {
  const m = sceneMessage({scene: scene(), bed: {plan: 'none'}, ...base});
  assert.equal(
    m,
    [
      'Scene s03 "The \'old\' mill": project 12.00–19.50 s (7.50 s) at 30 fps. Register: explanatory.',
      'Narration: "The wheel turns once and stops."',
      'Point: the wheel stops',
      'Timed events (on the words in quotes): "stops": wheel halts',
      'Bed: this scene is in no place. Do not add a bed.',
      'Voice level L_vo: −17.8 LUFS.',
      'Engines installed now: python, tone.',
      'Budget: at most 3 spot cues. Hard limits of this turn: 8 clips, 12 renders.',
      'You may place sounds that start between 11.75 and 21.00 s.',
      'No cartoon accents.',
      'Begin with sfx_context {"scene": "s03"}.',
      '',
    ].join('\n'),
  );
});

test('the bed line for a new bed, a reused one and a covered scene; a story scene allows cartoon accents', () => {
  const lay = sceneMessage({scene: scene({story: true}), bed: {plan: 'lay', place: 'mill', window: {from: 11.5, to: 40}, reuse: null}, ...base});
  assert.match(lay, /\nBed: this scene opens a stretch in the place "mill"\. Lay one bed for the whole stretch: a clip from 11\.50 to 40\.00 s \(render 28\.50 s\), channel "auto"\.\n/);
  assert.match(lay, /Register: story\./);
  assert.match(lay, /\nCartoon accents are allowed on comic beats\.\n/);
  const reuse = sceneMessage({scene: scene(), bed: {plan: 'lay', place: 'mill', window: {from: 11.5, to: 40}, reuse: {fromScene: 's01'}}, ...base});
  assert.match(reuse, /channel "auto"\. The place already has a bed from scene s01: find it with sfx_list and place that same sample, trimmed to 28\.50 s; if it is too short, render its code again with the same seed and the longer duration\.\n/);
  const covered = sceneMessage({scene: scene(), bed: {plan: 'covered', place: 'mill', by: 's02'}, ...base});
  assert.match(covered, /\nBed: the place "mill" already gets its bed from scene s02's turn\. Do not add a bed\.\n/);
});

test('without a voice level the assumed one is named; a scene not on the timeline yet is read by its time range', () => {
  const m = sceneMessage({scene: scene({placed: false}), bed: {plan: 'none'}, ...base, voiceLufs: null, engines: []});
  assert.match(m, /\nVoice level L_vo: unknown \(−18 LUFS is assumed\)\.\n/);
  assert.match(m, /\nEngines installed now: none\.\n/);
  assert.match(m, /\nBegin with sfx_context \{"from": 12\.00, "to": 19\.50\}\.\n$/);
  assert.doesNotMatch(m, /\{\{/);
});
