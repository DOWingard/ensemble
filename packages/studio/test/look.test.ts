// What the prompts say about the look comes from the style file: full styles, a style without a
// channel name, styles with fields missing, and style files that cannot be read.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

process.env.STUDIO_LOG_LEVEL ??= 'error';

const {
  NOTHING_STATED,
  at,
  canvasTone,
  channelBlock,
  channelClause,
  colourName,
  colourUsageLines,
  detailLines,
  familyLines,
  fillLook,
  fillLookFrom,
  fillStyleRefs,
  graphicLines,
  lookLines,
  lookVars,
  mathematicalLines,
  motionLines,
  readStyleFile,
  ruleGroups,
  semanticClause,
  storyBible,
  styleChannel,
  textLines,
  threeDLines,
  typeLines,
  usesLook,
  videoKind,
} = await import('../server/prompts/look');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'look-test-'));
test.after(() => fs.rmSync(sandbox, {recursive: true, force: true}));

// A style unlike any real one, so nothing in the assertions can come from a template: the key
// `orange` holds a blue, the faces are invented, and every sentence is its own.
const FULL = {
  meta: {channel: 'Tide Tables', essence: 'A pocket almanac printed on blue paper.', mood: ['patient', 'dry'], antiReferences: ['stock footage', 'neon'], signature: 'Thin ruled lines.'},
  canvas: {formats: {landscape: {width: 1920, height: 1080, fps: 50}}, focalLimit: {primary: 1, supporting: 2}},
  surface: {canvas: '#F4F1E8', canvasTexture: 'paper grain', glow: 'never', vignette: null},
  color: {
    neutrals: {canvas: '#F4F1E8', text: '#101820'},
    families: {
      purple: {role: 'the tide', primary: '#8E44AD', deep: '#4A235A', tint: '#D2B4DE'},
      orange: {role: 'the moon; what pulls', primary: '#1E88E5', deep: '#0D47A1', tint: '#90CAF9'},
      green: {primary: '#2E7D32', deep: '#1B5E20', tint: '#A5D6A7'},
    },
    usage: {tints: 'footnotes', deepShades: 'backgrounds of tables', rule: 'table rules'},
    semantic: {positive: {color: '#2E7D32', glyph: '+'}, negative: {color: '#8E44AD', glyph: '−'}, highlight: '#1E88E5'},
    rules: ['Two families at most.', 'Blue is for the moon'],
  },
  typography: {
    roles: {
      display: {family: 'Almanac Serif', weight: 700, case: 'upper'},
      body: {family: 'Almanac Serif', weight: 400, emphasisWeight: 600, case: 'sentence'},
      label: {family: 'Ledger Sans', weight: 500, case: 'sentence', numerals: 'tabular-lining'},
      annotation: {family: 'Quill', weight: 400, case: 'as written', usage: 'corrections in the margin only.'},
    },
    scale: {minimum: 30, steps: {label: 30}},
    numbers: {unitRequired: true, heroNumbers: 'display role'},
    emphasis: 'Underline, never colour.',
    textPolicy: 'Tables may carry sentences.',
  },
  line: {character: 'ruled', shape: {language: 'rectilinear'}, fill: {style: 'hatched'}, depth: 'one soft shadow', arrowhead: {style: 'filled triangle', use: 'anywhere'}},
  illustration: {style: 'engraving', people: 'small engraved figures with faces', realMedia: 'scanned charts allowed'},
  dataviz: {legends: 'boxed legend top right', axes: {ticks: 'dense', gridlines: 'always'}, axisLabels: {required: false, position: 'at the end', units: 'optional'}},
  math: {style: 'handwritten throughout', transform: {description: 'Rewrite the whole line in place.'}},
  diagrams: {nodes: {shape: 'square', fill: 'hatched'}, connectors: {path: 'right angles'}, layout: 'top to bottom'},
  emphasis: {pointers: true, callouts: 'an arrow and a caption'},
  threeD: {renderLook: 'paper cut-outs', materials: 'card', lighting: {key: 'hard, from the right', fill: 'none', specular: 'none', shadows: 'long'}, environment: 'a table top'},
  motion: {
    personality: 'jerky, like a flip book',
    springs: true,
    ambient: 'paper flutter',
    durations: {short: 0.4},
    holds: {minAfterReveal: 1.5, note: 'narration wins'},
    entrances: {text: 'typed letter by letter', lines: 'drawn with a ruler'},
    exits: 'torn away',
  },
  transitions: {scene: {fadeIn: 0.3, fadeOut: 0.7}},
  registers: {
    mathematical: {essence: 'Tables and tide curves.', camera: 'locked', ambient: 'none'},
    graphic: {
      essence: 'Engraved harbour scenes.',
      overrides: {'rules.never': 'Camera moves are fine here.', 'motion.ambient': 'Water may ripple.'},
      camera: {allowed: true, moves: ['pan', 'tilt'], minMoveDuration: 2, minZoom: 0.8, maxZoom: 2, effects: false},
      ambient: {appliesTo: 'water and flags'},
      look: 'lit',
      looks: {silhouette: {description: 'Pale figures on ink.'}, lit: {description: 'Ink figures on pale paper.'}},
    },
  },
  rules: {always: ['Dates are written out.'], never: ['No camera moves', 'No photographs of people'], accessibility: ['Nothing blinks.']},
};

const writeStyle = (name: string, content: string) => {
  const file = path.join(sandbox, name);
  fs.writeFileSync(file, content);
  return file;
};

test('at reads dotted paths and array indexes, and gives undefined for anything missing', () => {
  assert.equal(at(FULL, 'color.families.orange.role'), 'the moon; what pulls');
  assert.equal(at(FULL, 'meta.mood.1'), 'dry');
  assert.equal(at(FULL, 'meta.nothing.here'), undefined);
  assert.equal(at(null, 'meta.channel'), undefined);
  assert.equal(at('a string', 'length'), undefined);
});

test('colours are named from their hex, whatever the family key says', () => {
  assert.equal(colourName('#1E88E5'), 'blue');
  assert.equal(colourName('#8E44AD'), 'purple');
  assert.equal(colourName('#2E7D32'), 'green');
  assert.equal(colourName('#E53935'), 'red');
  assert.equal(colourName('#D2B4DE'), 'light purple');
  assert.equal(colourName('#101820'), 'almost black');
  assert.equal(colourName('#FFFFFF'), 'almost white');
  assert.equal(colourName('not a colour'), '');
  assert.equal(canvasTone('#F4F1E8'), 'light');
  assert.equal(canvasTone('#101820'), 'dark');
  assert.equal(canvasTone('#808080'), 'mid-tone');
  assert.equal(canvasTone(''), '');
});

test('a full style: the look in a few lines', () => {
  assert.deepEqual(lookLines(FULL), [
    'Essence: A pocket almanac printed on blue paper',
    'Mood: patient, dry',
    'Signature: Thin ruled lines',
    'Must never look like: stock footage; neon',
    'Canvas: `C.canvas` #F4F1E8 (light); texture: paper grain; glow: never; no vignette',
    'Line and shape: ruled; shapes: rectilinear; fills: hatched; depth: one soft shadow',
    'Illustration: engraving',
    'People: small engraved figures with faces',
    'Real media: scanned charts allowed',
    'Motion: jerky, like a flip book',
  ]);
});

test('a full style: colour families with their roles, by token and by palette name', () => {
  assert.deepEqual(familyLines(FULL, 'token'), [
    '`F.purple` (primary #8E44AD, purple): the tide',
    '`F.orange` (primary #1E88E5, blue): the moon; what pulls',
    '`F.green` (primary #2E7D32, green): the style states no role for it',
  ]);
  assert.deepEqual(familyLines(FULL, 'palette'), [
    '`purple.primary` (#8E44AD, purple): the tide',
    '`orange.primary` (#1E88E5, blue): the moon; what pulls',
    '`green.primary` (#2E7D32, green): the style states no role for it',
  ]);
  assert.deepEqual(colourUsageLines(FULL), ['Tints (`.tint`): footnotes', 'Deep shades (`.deep`): backgrounds of tables', 'Rule colour (`C.rule`): table rules']);
  assert.equal(semanticClause(FULL), ' (positive `+` in #2E7D32, green; negative `−` in #8E44AD, purple)');
});

test('a full style: type roles with family and weight', () => {
  assert.deepEqual(typeLines(FULL), [
    'display (`FONT.display`): Almanac Serif 700; upper case',
    'body (`FONT.body`): Almanac Serif 400; emphasis weight 600; sentence case',
    'label (`FONT.label`): Ledger Sans 500; sentence case; numerals tabular-lining',
    'annotation (`FONT.annotation`): Quill 400; case as written; corrections in the margin only',
  ]);
  assert.deepEqual(textLines(FULL), ['Text policy: Tables may carry sentences', 'Emphasis in text: Underline, never colour', 'Numbers: every number carries its unit; hero numbers: display role']);
});

test('a full style: rules, with a register exception listed beside the rule it changes', () => {
  assert.deepEqual(ruleGroups(FULL), [
    {title: 'Always', rules: ['Dates are written out.']},
    {title: 'Never', rules: ['No camera moves', 'No photographs of people', '(graphic register) Camera moves are fine here']},
    {title: 'Accessibility', rules: ['Nothing blinks.']},
    {title: 'Colour', rules: ['Two families at most.', 'Blue is for the moon']},
  ]);
});

test('a full style: registers, 3D, motion and details', () => {
  assert.deepEqual(mathematicalLines(FULL), ['Essence: Tables and tide curves', 'Camera: locked', 'Ambient motion: none']);
  assert.deepEqual(graphicLines(FULL), [
    'Essence: Engraved harbour scenes',
    'Figure look: `lit` — Ink figures on pale paper.',
    'Other looks the style defines (only when asked for): `silhouette` — Pale figures on ink.',
    'Instead of the common `rules.never`: Camera moves are fine here',
    'Instead of the common `motion.ambient`: Water may ripple',
    'Camera: moves allowed (pan, tilt); no camera effects',
    'Idle motion: water and flags',
  ]);
  assert.deepEqual(threeDLines(FULL), ['Render look: paper cut-outs', 'Materials: card', 'Lighting: key hard, from the right; fill none; specular none; shadows long', 'Environment: a table top']);
  assert.deepEqual(motionLines(FULL), [
    'Personality: jerky, like a flip book',
    'Springs: allowed',
    'Ambient motion: paper flutter',
    'Entrance of text: typed letter by letter',
    'Entrance of lines: drawn with a ruler',
    'Exits: torn away',
    'Holds: narration wins',
  ]);
  assert.deepEqual(detailLines(FULL), [
    'Chart legends: boxed legend top right',
    'Chart axes: ticks dense; gridlines always',
    'Axis titles: optional; at the end; units optional',
    'Maths: handwritten throughout',
    'Derivations: Rewrite the whole line in place',
    'Diagram nodes: square; fill hatched',
    'Diagram connectors: right angles',
    'Diagram layout: top to bottom',
    'Arrowheads: filled triangle; anywhere',
    'Callouts: an arrow and a caption',
    'Pointers: allowed',
  ]);
});

test('the channel clause reads naturally with a channel, with an essence only and with neither', () => {
  assert.equal(channelClause(FULL), ' for the channel "Tide Tables" (A pocket almanac printed on blue paper)');
  assert.equal(channelClause({meta: {channel: 'Tide Tables'}}), ' for the channel "Tide Tables"');
  assert.equal(channelClause({meta: {channel: '', essence: 'A calm explanatory video'}}), ' (the look: A calm explanatory video)');
  assert.equal(channelClause({meta: {channel: '   '}}), '');
  assert.equal(channelClause({}), '');
  const sentence = (style: unknown) => fillLookFrom('A creator recorded an explainer video{{FOR_CHANNEL}}. You plan it.', style);
  assert.equal(sentence({meta: {channel: ''}}), 'A creator recorded an explainer video. You plan it.');
  assert.equal(sentence(null), 'A creator recorded an explainer video. You plan it.');
  assert.ok(!/the\s+channel\b/.test(sentence({meta: {channel: '', essence: 'Plain'}})), 'no channel is mentioned when the style names none');
});

test('missing fields produce no line, never "undefined" and never an empty label', () => {
  const sparse = {meta: {mood: [], antiReferences: ['', 'clutter']}, color: {families: {orange: {}}}, typography: {roles: {display: {}, body: {family: 'Plain'}}}, rules: {always: [], never: ['No noise']}, motion: {springs: false}};
  assert.deepEqual(lookLines(sparse), ['Must never look like: clutter']);
  assert.deepEqual(familyLines(sparse, 'token'), ['`F.orange`: the style states no role for it']);
  assert.deepEqual(typeLines(sparse), ['body (`FONT.body`): Plain']);
  assert.deepEqual(ruleGroups(sparse), [{title: 'Never', rules: ['No noise']}]);
  assert.deepEqual(motionLines(sparse), ['Springs: none (no overshoot, no bounce)']);
  assert.deepEqual(graphicLines(sparse), []);
  assert.deepEqual(threeDLines(sparse), []);
  assert.deepEqual(detailLines(sparse), []);
  assert.equal(semanticClause(sparse), '');
  for (const style of [sparse, {}, null, undefined, [], 'text', 7]) {
    const vars = lookVars(style);
    for (const [name, value] of Object.entries(vars)) {
      assert.ok(!/undefined|null|\[object/.test(value), `${name} is clean for ${JSON.stringify(style)}`);
      assert.ok(!/^\s*- .*: *$/m.test(value), `${name} has no bullet with an empty label`);
    }
  }
});

test('a style that says nothing gives blocks that assert nothing about the look', () => {
  const vars = lookVars(null);
  assert.equal(vars.FOR_CHANNEL, '');
  assert.equal(vars.SEMANTIC_GLYPHS, '');
  for (const name of ['LOOK', 'LOOK_RULES', 'LOOK_DETAILS', 'LOOK_MOTION', 'LOOK_3D', 'REGISTER_GRAPHIC', 'REGISTER_MATHEMATICAL', 'COLOR_FAMILIES', 'PALETTE_ROLES', 'TYPE_ROLES', 'TEXT_RULES']) {
    assert.equal(vars[name], NOTHING_STATED, name);
  }
  assert.deepEqual(Object.keys(lookVars(FULL)).sort(), Object.keys(vars).sort());
  assert.deepEqual(
    Object.keys(vars).sort(),
    ['CHANNEL', 'COLOR_FAMILIES', 'FOR_CHANNEL', 'LOOK', 'LOOK_3D', 'LOOK_DETAILS', 'LOOK_MOTION', 'LOOK_RULES', 'PALETTE_ROLES', 'REGISTER_GRAPHIC', 'REGISTER_MATHEMATICAL', 'SEMANTIC_GLYPHS', 'STORY_BIBLE', 'TEXT_RULES', 'TYPE_ROLES', 'VIDEO_KIND'],
  );
  // Without a channel the project is built as an explainer-only one, and the prompts say only that.
  assert.equal(vars.VIDEO_KIND, 'animated video');
  assert.equal(vars.CHANNEL, "Kind of channel: not stated by this project's style. Its scenes are built on the `math` stack.");
  assert.equal(vars.STORY_BIBLE, '');
});

// ---------------------------------------------------------------- the channel

const channelStyle = (channel: Record<string, unknown>) => ({channel: {guidance: '', bible: {cast: '', places: '', props: '', world: ''}, ...channel}});

test('the kind of video follows the kind of channel, and reads after "an" and after "one"', () => {
  assert.equal(videoKind(channelStyle({type: 'explainer'})), 'explainer video');
  assert.equal(videoKind(channelStyle({type: 'storytelling'})), 'animated story');
  assert.equal(videoKind(channelStyle({type: 'hybrid'})), 'animated video');
  for (const style of [null, {}, {channel: {type: 'puppet show'}}, {channel: {type: 'series'}}]) {
    assert.equal(videoKind(style), 'animated video');
    assert.equal(styleChannel(style), null);
  }
  for (const kind of [videoKind(null), videoKind(channelStyle({type: 'explainer'})), videoKind(channelStyle({type: 'storytelling'}))]) {
    assert.match(kind, /^[aeiou]/, 'reads after "an"');
  }
});

test('the channel block: kind and the stacks that follow from it, the lead one first; guidance where there is a choice or the creator gave some', () => {
  assert.equal(channelBlock(channelStyle({type: 'explainer'})), 'Kind of channel: Explainer.\nStacks: `math`.');
  assert.equal(
    channelBlock(channelStyle({type: 'storytelling'})),
    'Kind of channel: Storytelling.\nStacks: `story` (lead), `math`.\nGuidance from the creator on which stack suits which scene:\n(none given: use the lead stack unless a scene clearly needs another)',
  );
  const guided = channelBlock(channelStyle({type: 'hybrid', guidance: '  Story in cut paper.\r\nCharts on the math stack. {{BRIEF}}  '}));
  assert.equal(guided, 'Kind of channel: Hybrid.\nStacks: `math` (lead), `story`.\nGuidance from the creator on which stack suits which scene:\nStory in cut paper.\nCharts on the math stack. { {BRIEF}}');
  assert.equal(channelBlock(channelStyle({type: 'explainer', guidance: 'Slow and quiet.'})), 'Kind of channel: Explainer.\nStacks: `math`.\nGuidance from the creator:\nSlow and quiet.');
  // A stacks list written into a style decides nothing: the kind does.
  assert.match(channelBlock(channelStyle({type: 'storytelling', stacks: ['math']})), /Stacks: `story` \(lead\), `math`\./);
});

test('the story bible: the stated parts word for word, for channels that tell stories; nothing otherwise', () => {
  const bible = {cast: 'Mara, the old maker.\n\nIvo, the apprentice.', places: '', props: 'A brass lamp', world: 'It is always late afternoon. {{LOOK}}'};
  const text = storyBible(channelStyle({type: 'storytelling', bible}));
  assert.ok(text.startsWith('\n## The story bible\n\n'));
  assert.ok(text.endsWith('\n'));
  assert.match(text, /### Cast\n\nMara, the old maker\.\n\nIvo, the apprentice\.\n\n### Recurring props\n\nA brass lamp\n\n### Tone and world rules\n\nIt is always late afternoon\. \{ \{LOOK\}\}\n$/);
  assert.doesNotMatch(text, /Recurring places/);
  assert.notEqual(storyBible(channelStyle({type: 'hybrid', bible})), '', 'a hybrid channel tells stories too');
  assert.equal(storyBible(channelStyle({type: 'explainer', bible})), '', 'an explainer channel has no story bible');
  assert.equal(storyBible(channelStyle({type: 'hybrid'})), '', 'nothing stated');
  assert.equal(fillLookFrom('A{{STORY_BIBLE}}B', channelStyle({type: 'storytelling', bible})).includes('{{LOOK}}'), false, 'style text never forms a placeholder');
});

test('style values and frame counts are filled by path; a missing value names its token', () => {
  const text = 'min {{S.typography.scale.minimum}} px, fade {{S.transitions.scene.fadeIn}} s = {{F.transitions.scene.fadeIn}} f, moves {{S.registers.graphic.camera.moves}}, springs {{S.motion.springs}}';
  assert.equal(fillStyleRefs(text, FULL), 'min 30 px, fade 0.3 s = 15 f, moves pan, tilt, springs true');
  assert.equal(fillStyleRefs('{{S.line.dashes.dotted}}', {line: {dashes: {dotted: [2, 7]}}}), '[2,7]');
  assert.equal(fillStyleRefs('under {{S.typography.scale.minimum}} px for {{F.motion.durations.short}} f', {}), 'under S.typography.scale.minimum px for f(S.motion.durations.short) f');
  assert.equal(fillStyleRefs('{{F.motion.durations.short}}', {motion: {durations: {short: 0.4}}}), 'f(S.motion.durations.short)', 'no frame count without a frame rate');
  assert.equal(fillStyleRefs('{{S.meta}} {{S.registers.graphic.looks}}', FULL), 'S.meta S.registers.graphic.looks', 'objects are not values');
  assert.equal(fillStyleRefs("style={{position: 'absolute'}} {{SCENE_ID}}", FULL), "style={{position: 'absolute'}} {{SCENE_ID}}", 'JSX and other placeholders are left alone');
});

test('look placeholders are filled, blocks take the indent of their line, others stay', () => {
  const out = fillLookFrom('Families:\n  {{PALETTE_ROLES}}\nRules:\n{{LOOK_RULES}}\nscene {{SCENE_ID}}{{SEMANTIC_GLYPHS}}', FULL);
  assert.equal(
    out,
    [
      'Families:',
      '  - `purple.primary` (#8E44AD, purple): the tide',
      '  - `orange.primary` (#1E88E5, blue): the moon; what pulls',
      '  - `green.primary` (#2E7D32, green): the style states no role for it',
      'Rules:',
      'Always:',
      '- Dates are written out',
      'Never:',
      '- No camera moves',
      '- No photographs of people',
      '- (graphic register) Camera moves are fine here',
      'Accessibility:',
      '- Nothing blinks',
      'Colour:',
      '- Two families at most',
      '- Blue is for the moon',
      'scene {{SCENE_ID}} (positive `+` in #2E7D32, green; negative `−` in #8E44AD, purple)',
    ].join('\n'),
  );
  assert.ok(usesLook('{{LOOK}}') && usesLook('{{S.meta.channel}}') && usesLook('{{F.motion.stagger}}'));
  assert.ok(!usesLook('{{SCENE_ID}} style={{a: 1}} {{LOOKS}}'));
});

test('text from a style can never form a placeholder', () => {
  const style = {meta: {essence: 'Looks like {{TRANSCRIPT}}\nand   {{LOOK}}'}};
  const out = fillLookFrom('{{LOOK}}', style);
  assert.equal(out, '- Essence: Looks like { {TRANSCRIPT}} and { {LOOK}}');
  assert.ok(!/\{\{[A-Z_]+\}\}/.test(out));
});

test('a different style gives different statements from the same template', () => {
  const template = 'Colours:\n{{COLOR_FAMILIES}}\nFaces:\n{{TYPE_ROLES}}\n{{LOOK}}';
  const other = structuredClone(FULL) as typeof FULL;
  other.color.families.orange.role = 'the shore';
  other.typography.roles.display.family = 'Chart Gothic';
  other.meta.essence = 'A sea chart';
  const a = fillLookFrom(template, FULL);
  const b = fillLookFrom(template, other);
  assert.ok(a.includes('the moon; what pulls') && a.includes('Almanac Serif 700') && a.includes('A pocket almanac'));
  assert.ok(b.includes('the shore') && b.includes('Chart Gothic 700') && b.includes('A sea chart'));
  assert.ok(!b.includes('the moon; what pulls') && !b.includes('A pocket almanac'));
});

test('a style file is read from disk; one that cannot be read gives null and never throws', () => {
  assert.deepEqual(readStyleFile(writeStyle('ok.json', JSON.stringify(FULL))), FULL);
  assert.equal(readStyleFile(path.join(sandbox, 'missing.json')), null);
  assert.equal(readStyleFile(writeStyle('broken.json', '{"meta": ')), null);
  assert.equal(readStyleFile(writeStyle('array.json', '[1, 2]')), null);
  assert.equal(readStyleFile(writeStyle('text.json', '"a style"')), null);
  assert.equal(readStyleFile(sandbox), null, 'a directory is not a style file');
});

test('filling from an unreadable style file asserts nothing and leaves no placeholder', () => {
  const template = 'A video{{FOR_CHANNEL}}.\nLook:\n{{LOOK}}\nFamilies:\n{{COLOR_FAMILIES}}\nNothing under {{S.typography.scale.minimum}} px.';
  for (const file of [path.join(sandbox, 'missing.json'), writeStyle('bad.json', 'not json')]) {
    const out = fillLook(template, file);
    assert.equal(out, `A video.\nLook:\n${NOTHING_STATED}\nFamilies:\n${NOTHING_STATED}\nNothing under S.typography.scale.minimum px.`);
  }
  assert.equal(fillLook(template, writeStyle('full.json', JSON.stringify(FULL))).split('\n')[0], 'A video for the channel "Tide Tables" (A pocket almanac printed on blue paper).');
});

test('a text without look placeholders is returned as it is, without reading the style', () => {
  const text = 'Scene {{SCENE_ID}}: style={{left: 0}}';
  assert.equal(fillLook(text, path.join(sandbox, 'never-read.json')), text);
});

// The templates and keyword files as they are on disk: every look placeholder they use is one the
// module fills, and every style value they name exists in the neutral base style.
const here = path.dirname(fileURLToPath(import.meta.url));
const promptsDir = path.join(here, '..', 'server', 'prompts');
const stacksDir = path.join(promptsDir, 'stacks');
const templateFiles = [
  ...fs.readdirSync(promptsDir).filter((n) => n.endsWith('.md')).map((n) => path.join(promptsDir, n)),
  // The texts each stack ships for the common prompts.
  ...fs.readdirSync(stacksDir).flatMap((id) => fs.readdirSync(path.join(stacksDir, id)).filter((n) => n.endsWith('.md')).map((n) => path.join(stacksDir, id, n))),
  ...fs.readdirSync(path.join(promptsDir, 'promo')).map((n) => path.join(promptsDir, 'promo', n)),
  ...fs.readdirSync(path.join(here, '..', 'keywords')).filter((n) => n.endsWith('.md')).map((n) => path.join(here, '..', 'keywords', n)),
];
const neutralFile = path.join(here, '..', '..', 'stack', 'style', 'neutral.style.json');

test('the templates name only style values that exist', {skip: !fs.existsSync(neutralFile) && 'the neutral base style is not in this checkout'}, () => {
  const neutral = readStyleFile(neutralFile);
  assert.ok(neutral, 'the neutral style is readable');
  let refs = 0;
  for (const file of templateFiles) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/\{\{([SF])\.([A-Za-z0-9_.]+)\}\}/g)) {
      refs++;
      const v = at(neutral, m[2]);
      assert.ok(v !== undefined && v !== null && typeof v !== 'object' ? true : Array.isArray(v), `${path.basename(file)} names ${m[1]}.${m[2]}, which the neutral style does not have as a value`);
      if (m[1] === 'F') assert.equal(typeof v, 'number', `${path.basename(file)}: F.${m[2]} must be a time in seconds`);
    }
    const filled = fillLookFrom(text, neutral, path.basename(file));
    assert.ok(!/\{\{[SF]\.[A-Za-z0-9_.]+\}\}/.test(filled), `${path.basename(file)} keeps no style reference`);
    for (const name of Object.keys(lookVars(null))) assert.ok(!filled.includes(`{{${name}}}`), `${path.basename(file)} keeps no {{${name}}}`);
  }
  assert.ok(refs > 20, 'the templates take their values from the style');
});

test('documents an agent reads straight from disk carry no placeholder', () => {
  // The promo guides are given to agents without the look being filled in, so they may only point
  // at the style, never quote it. (The project instructions are rendered for the project's style.)
  for (const name of ['promo/SHORTS.md', 'promo/THUMBNAILS.md']) {
    assert.ok(!usesLook(fs.readFileSync(path.join(promptsDir, name), 'utf8')), `${name} uses no look placeholder`);
  }
});
