import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checksBlock, describeWhere, imagesBlock, MAX_CHECKS, promptParts, systemPrompt, turnPrompt } from '../server/prompt.js';

const text = '# Title\n\nFirst line here.\nSecond line.';

test('describeWhere: a selection names its lines and carries its text', () => {
  const start = text.indexOf('First');
  const w = describeWhere(text, { start, end: start + 'First line'.length });
  assert.equal(w.kind, 'selection');
  assert.equal(w.label, 'Selection on line 3');
  assert.equal(w.excerpt, 'First line');
  assert.match(w.block, /<selection>\nFirst line\n<\/selection>/);
  assert.match(w.block, /line 3, column 1 to line 3, column 11/);
});

test('describeWhere: a cursor marks its place', () => {
  const at = text.indexOf('Second');
  const w = describeWhere(text, { start: at, end: at });
  assert.equal(w.kind, 'cursor');
  assert.equal(w.label, 'Cursor at line 4, column 1');
  assert.match(w.block, /here\.\n‸Second line\./);
});

test('describeWhere refuses what does not fit the text', () => {
  for (const where of [null, {}, { start: -1, end: 0 }, { start: 3, end: 2 }, { start: 0, end: text.length + 1 }, { start: 0.5, end: 1 }]) {
    assert.equal(describeWhere(text, where), null, JSON.stringify(where));
  }
});

test('turnPrompt and systemPrompt', () => {
  assert.equal(turnPrompt('hi', null), 'hi');
  const w = describeWhere(text, { start: 0, end: 7 });
  assert.match(turnPrompt('shorter', w), /<\/selection>\n\nMessage:\nshorter$/);
  const bare = systemPrompt({ instructions: '  ', profileName: 'P' });
  assert.doesNotMatch(bare, /Standing instructions|<skill/);
  const full = systemPrompt({
    instructions: 'Use /incredible-writing-skill.',
    profileName: 'StartupTheory',
    skills: [
      { name: 'incredible-writing-skill', text: 'Write for the ear.', dir: '/s/incredible-writing-skill', truncated: false, scope: 'always' },
      { name: 'big', text: 'Start of it.', dir: '/s/big', truncated: true, scope: 'message' },
    ],
  });
  assert.match(full, /# Standing instructions \(profile “StartupTheory”\)[\s\S]*<instructions>\nUse \/incredible-writing-skill.\n<\/instructions>/);
  assert.match(full, /# Skill \/incredible-writing-skill \(named in the standing instructions: apply it in every turn\)[\s\S]*in \/s\/incredible-writing-skill; you can read them[\s\S]*<skill name="incredible-writing-skill">\nWrite for the ear.\n<\/skill>/);
  assert.match(full, /# Skill \/big \(named in this message[\s\S]*cut short here[\s\S]*<skill name="big">\nStart of it.\n<\/skill>/);
  assert.doesNotMatch(full, /personal:|Skill tool/);
});

test('stage play mode: the job says stage play, then format, craft, style, Channelverse and the rule, in that order, before the instructions', () => {
  const sp = {
    format: '# The stage play format\nRULES OF THE FORMAT',
    craft: '# Writing the play\nHOW A SCENE TURNS\n',
    style: { spec: 'Cut paper, warm light.', specSource: 'DESIGN-SPEC.md', rules: 'Never neon.', truncated: false },
    verse: { available: true, characters: [{ id: 'dr-okafor', name: 'Dr Okafor', description: 'A  tired\ndoctor.' }] },
    voiceModel: 'drama-3',
  };
  const out = systemPrompt({ instructions: 'Be brief.', profileName: 'Etsa', stageplay: sp });
  assert.match(out, /The user writes a stage play and talks to you/);
  assert.doesNotMatch(out, /video script in Markdown|Markdown formatting included/);
  const order = ['RULES OF THE FORMAT', '</format>', '# Writing the play', 'a skill or a message sets a show\'s own rules, those win', '<craft>\n# Writing the play\nHOW A SCENE TURNS\n</craft>', '# The voice model', 'made with the Fish Audio model `drama-3`', '# The channel\'s style (profile “Etsa”)', '<style source="DESIGN-SPEC.md">\nCut paper, warm light.\n</style>', '<rules>\nNever neon.\n</rules>', '# The Channelverse characters', '@Dr Okafor — dr-okafor — A tired doctor.', '# This script is a stage play', 'must stay valid', 'the floor, not the aim', '# Standing instructions'];
  let at = -1;
  for (const piece of order) {
    const i = out.indexOf(piece, at + 1);
    assert.ok(i > at, `“${piece}” is missing or out of order`);
    at = i;
  }
  const bare = systemPrompt({ instructions: '', profileName: 'P', stageplay: { format: null, style: null, verse: { available: false, reason: 'Studio is not running.' } } });
  assert.match(bare, /format document could not be read/);
  // Without the guide the turn still runs, told what is missing and what standard holds anyway.
  assert.match(bare, /# Writing the play\n\nThe guide to writing the play could not be read this turn\. Hold the play to a professional standard all the same/);
  assert.doesNotMatch(bare, /<craft>/);
  for (const craft of [null, undefined, '', '  \n']) assert.doesNotMatch(systemPrompt({ instructions: '', profileName: 'P', stageplay: { format: 'F', craft, style: null, verse: { available: true, characters: [] } } }), /<craft>/, `an unreadable guide (${JSON.stringify(craft)}) leaves no empty block`);
  assert.match(bare, /voice model could not be read[\s\S]*square-bracket voice tags only/);
  assert.match(bare, /The channel has no style yet/);
  assert.match(bare, /Channelverse unavailable \(Studio is not running\.\)/);
  const empty = systemPrompt({ instructions: '', profileName: 'P', stageplay: { format: 'F', style: { spec: 'key: value', specSource: 'answers.json', rules: null, truncated: true }, verse: { available: true, characters: [] } } });
  assert.match(empty, /<style source="answers.json">\nkey: value\n<\/style>[\s\S]*cut short/);
  assert.match(empty, /no characters yet/);
  assert.doesNotMatch(systemPrompt({ instructions: '', profileName: 'P' }), /stage play/, 'Markdown mode is unchanged');
});

test('checksBlock lists errors first, at most 30, with line:column; turnPrompt appends it', () => {
  const t = 'a\nbb\nccc';
  const problems = [
    { severity: 'warning', from: 2, message: 'W one' },
    { severity: 'info', from: 0, message: 'I never shown' },
    { severity: 'error', from: 6, message: 'E one' },
  ];
  const block = checksBlock(t, problems);
  assert.equal(block, "The script's checks report 1 error and 1 warning (line:column):\n<checks>\n3:2 error: E one\n2:1 warning: W one\n</checks>\nFix these when your change touches them.");
  assert.equal(checksBlock(t, [{ severity: 'info', from: 0, message: 'x' }]), null);
  const many = Array.from({ length: 35 }, (_, i) => ({ severity: 'error', from: 0, message: `e${i}` }));
  const cut = checksBlock(t, many);
  assert.equal(cut.split('\n').filter((l) => / error: /.test(l)).length, MAX_CHECKS);
  assert.match(cut, /…and 5 more\./);
  assert.equal(turnPrompt('hi', null, { checks: block }), `hi\n\n${block}`);
  assert.equal(turnPrompt('hi', null, { checks: null }), 'hi');
  // The play's measures come last: what is broken, then what is thin.
  assert.equal(turnPrompt('hi', null, { checks: block, measures: 'MEASURES' }), `hi\n\n${block}\n\nMEASURES`);
  assert.equal(turnPrompt('hi', null, { measures: 'MEASURES' }), 'hi\n\nMEASURES');
  // Attached images go before the message, with where the user is; the checks and measures still close the prompt.
  assert.equal(turnPrompt('hi', null, { images: ['/tmp/a.png'], checks: block, measures: 'MEASURES' }), `${imagesBlock(['/tmp/a.png'])}\n\nMessage:\nhi\n\n${block}\n\nMEASURES`);
  assert.match(turnPrompt('', null, { images: ['/tmp/a.png', '/tmp/b.png'] }), /^Images: the user attached 2 images[\s\S]*\n\nMessage:\n\(No text: the attached images are the message\./);
});

test('promptParts reports what the system prompt holds as names and sizes, never the text', () => {
  const o = {
    instructions: '  Every play ends on a line by Pip. Use /language-filter.  ',
    profileName: 'Lighthouse',
    skills: [{ name: 'language-filter', text: 'Strike the tells.', dir: '/skills/language-filter', truncated: false, scope: 'always' }],
    stageplay: {
      format: 'RULES OF THE FORMAT\n',
      craft: '\nHOW A SCENE TURNS\n',
      style: { spec: 'Cut paper at night.', specSource: 'DESIGN-SPEC.md', rules: 'Never neon.', truncated: false },
      verse: { available: true, characters: [{ id: 'mara', name: 'Mara', description: 'A lighthouse keeper.' }, { id: 'pip', name: 'Pip', description: '' }] },
    },
  };
  const parts = promptParts(systemPrompt(o), o);
  assert.deepEqual(parts, {
    systemChars: systemPrompt(o).length,
    instructionsChars: o.instructions.trim().length,
    skills: [{ name: 'language-filter', scope: 'always', chars: 'Strike the tells.'.length, truncated: false }],
    stageplay: {
      formatChars: 'RULES OF THE FORMAT'.length,
      craftChars: 'HOW A SCENE TURNS'.length,
      voiceModel: null,
      style: { source: 'DESIGN-SPEC.md', specChars: 'Cut paper at night.'.length, rulesChars: 'Never neon.'.length, truncated: false },
      verse: { available: true, characters: ['mara', 'pip'] },
    },
  });
  const said = JSON.stringify(parts);
  for (const secret of ['ends on a line', 'Strike the tells', 'RULES OF', 'SCENE TURNS', 'Cut paper', 'Never neon', 'lighthouse keeper']) assert.ok(!said.includes(secret), `the report repeats “${secret}”`);

  // A part the prompt does not hold counts as nothing, whatever the turn meant to give.
  const other = systemPrompt({ instructions: '', profileName: 'P' });
  const missing = promptParts(other, o);
  assert.equal(missing.instructionsChars, 0);
  assert.equal(missing.skills[0].chars, 0);
  assert.equal(missing.stageplay.formatChars, 0);
  assert.equal(missing.stageplay.craftChars, 0);
  assert.deepEqual(missing.stageplay.style, { source: 'DESIGN-SPEC.md', specChars: 0, rulesChars: 0, truncated: false });
  assert.deepEqual(missing.stageplay.verse, { available: true, characters: [] });

  const plain = { instructions: '', profileName: 'P' };
  assert.deepEqual(promptParts(systemPrompt(plain), plain), { systemChars: systemPrompt(plain).length, instructionsChars: 0, skills: [], stageplay: null });
  const down = { instructions: '', profileName: 'P', stageplay: { format: null, style: null, verse: { available: false, reason: 'Studio is not running.' } } };
  assert.deepEqual(promptParts(systemPrompt(down), down).stageplay, { formatChars: 0, craftChars: 0, voiceModel: null, style: null, verse: { available: false, reason: 'Studio is not running.' } });
  assert.equal(promptParts(systemPrompt({ ...down, stageplay: { ...down.stageplay, voiceModel: 's2-pro' } }), { ...down, stageplay: { ...down.stageplay, voiceModel: 's2-pro' } }).stageplay.voiceModel, 's2-pro');
});
