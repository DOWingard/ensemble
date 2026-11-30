// The style compiler without an agent: what the sheet states outright, the legibility checks, and
// the loop that applies an agent's changes and sends back what fails.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'stylecompile-test-'));
process.env.CHANNEL_STYLE = fs.realpathSync(new URL('../../stack/style/neutral.style.json', import.meta.url));
process.env.STUDIO_PROJECTS_DIR = path.join(sandbox, 'projects');
process.env.STUDIO_LOG_LEVEL ??= 'error';

const {carriedFonts} = await import('channel-stack/style/index.mjs');
const {exactTokens, statedChanges} = await import('../server/stylecompile/stated');
const {contrast, lookProblems, passingShade, repairLegibility} = await import('../server/stylecompile/contrast');
const {compileStyle, MAX_CORRECTIONS} = await import('../server/stylecompile/compile');
const {PreviewStoppedError, previewCommand, previewDir, previewSource, renderPreview} = await import('../server/stylecompile/preview');
const {stackOf} = await import('../server/stacks');
const {STACK_IDS, STACKS} = await import('../shared/stacks');
type RunOptions = import('../server/agent/claude').ClaudeRunOptions;

test.after(() => fs.rmSync(sandbox, {recursive: true, force: true}));

const base = JSON.parse(fs.readFileSync(process.env.CHANNEL_STYLE, 'utf8'));
const sheet = (answers: Record<string, string>) => [{title: 'Sheet', items: Object.entries(answers).map(([id, answer]) => ({id, label: id, answer}))}];
const result = (changes: [string, unknown][], ok = true) => ({type: 'result' as const, ok, sessionId: 's', text: '', durationMs: 1, costUsd: 0.1, structured: {summary: 'A look.', changes: changes.map(([p, v]) => ({path: p, json: JSON.stringify(v)}))}});

test('answers that name a value are copied; answers that describe one are left to the agent', () => {
  const changes = statedChanges(
    {channel_name: ' Tide Tables ', mood_words: 'calm, dry and exact', axis_energy: '3 (calm)', axis_dimension: 'flat', font_display: 'bebas neue', font_body: 'Comic Sans', background_color: 'warm paper #f4efe6', ink_primary: '#111111 or #222222', never: '- no glow\n2. no shake'},
    base,
    carriedFonts(),
  );
  const got = Object.fromEntries(changes.map((c) => [c.path, c.value]));
  assert.equal(got['meta.channel'], 'Tide Tables');
  assert.deepEqual(got['meta.mood'], ['calm', 'dry', 'exact']);
  assert.equal(got['axes.energy'], 3);
  assert.equal(got['axes.dimension'], 'flat');
  assert.equal(got['typography.roles.display.family'], 'BebasNeue');
  assert.equal(got['typography.roles.display.weight'], 400, 'the weight moves to one the family has');
  assert.equal(got['typography.roles.body.family'], undefined, 'a font the stack does not carry is not a stated value');
  assert.equal(got['color.neutrals.canvas'], '#F4EFE6');
  assert.equal(got['surface.canvas'], '#F4EFE6');
  assert.equal(got['color.neutrals.text'], undefined, 'two colours in one answer need judgement');
  assert.deepEqual(got['rules.never'], ['no glow', 'no shake']);
});

test('legibility: the base style passes; text too close to the canvas is named with its ratio', () => {
  assert.deepEqual(lookProblems(base), []);
  assert.ok(Math.abs(contrast('#000000', '#FFFFFF') - 21) < 1e-9);
  const faint = structuredClone(base);
  faint.color.neutrals.textSecondary = '#2A2D33';
  const problems = lookProblems(faint);
  assert.ok(problems.some((p) => p.path === 'color.neutrals.textSecondary' && /at least 4.5:1/.test(p.message)), JSON.stringify(problems));
});

test('a result that fails a check is sent back once and corrected; what the sheet states wins', async () => {
  const prompts: RunOptions[] = [];
  const run = async (opts: RunOptions) => {
    prompts.push(opts);
    return prompts.length === 1
      ? result([
          ['color.neutrals.canvas', '#000000'],
          ['color.neutrals.textSecondary', '#101010'],
          ['version', '9.0.0'],
          ['color.neutrals.nope', '#FFFFFF'],
          ['line.weights.base', 5],
        ])
      : result([['color.neutrals.textSecondary', '#C0C0C0']]);
  };
  const out = await compileStyle({sheet: sheet({background_color: '#101820', look_essence: 'Night chart'}), run});
  assert.equal(out.ok, true, JSON.stringify(out.problems));
  assert.equal(out.attempts, 2);
  assert.ok(Math.abs(out.costUsd - 0.2) < 1e-9);
  const style = out.style as typeof base;
  assert.equal(style.color.neutrals.canvas, '#101820', 'the stated canvas, not the agent\'s');
  assert.equal(style.color.neutrals.textSecondary, '#C0C0C0');
  assert.equal(style.line.weights.base, 5);
  assert.equal(style.version, base.version, 'a fixed token is not changed');
  assert.equal(style.meta.essence, 'Night chart');
  assert.ok(prompts[0].sessionId && prompts[1].resume === prompts[0].sessionId, 'the correction continues the same conversation');
  assert.doesNotMatch(prompts[1].prompt, /color\.neutrals\.textSecondary/, 'a faint colour the agent chose is repaired by code, not sent back');
  assert.match(prompts[1].prompt, /`version` is fixed/);
  assert.match(prompts[1].prompt, /color\.neutrals\.nope/);
  assert.deepEqual(out.changed.find((c) => c.path === 'color.neutrals.canvas'), {path: 'color.neutrals.canvas', from: 'sheet'});
  assert.deepEqual(out.changed.find((c) => c.path === 'line.weights.base'), {path: 'line.weights.base', from: 'derived'});
});

test('after the allowed corrections it stops and says which tokens still fail', async () => {
  let runs = 0;
  const out = await compileStyle({
    sheet: sheet({look_essence: 'x'}),
    run: async () => {
      runs++;
      return result([['motion.easing.enter', [0.2, 0]]]);
    },
  });
  assert.equal(runs, MAX_CORRECTIONS + 1);
  assert.equal(out.ok, false);
  assert.ok(out.problems.some((p) => p.path === 'motion.easing.enter'));
});

test('a failed agent run is an error, not a style', async () => {
  await assert.rejects(compileStyle({sheet: sheet({look_essence: 'x'}), run: async () => ({...result([], false), error: 'not signed in'})}), /not signed in/);
});

// ---------- the channel ----------

const CHANNEL_ANSWERS = {
  channel_type: 'storytelling',
  channel_stacks: 'math',
  channel_guidance: ' Story scenes in cut paper. Charts on the math stack. ',
  story_cast: 'A tired cartographer.',
  story_world: 'Maps are always wrong somewhere.',
  scene_medium: ' cut paper: every piece cut from coloured sheets, visible fibre ',
  scene_depth: 'a shallow diorama of three layers',
};

test('the channel is copied from the answers: kind, guidance and the story bible; the medium word for word', () => {
  const got = Object.fromEntries(statedChanges(CHANNEL_ANSWERS, base, carriedFonts()).map((c) => [c.path, c.value]));
  assert.equal(got['channel.type'], 'storytelling');
  assert.equal(got['channel.guidance'], 'Story scenes in cut paper. Charts on the math stack.');
  assert.equal(got['channel.bible.cast'], 'A tired cartographer.');
  assert.equal(got['channel.bible.world'], 'Maps are always wrong somewhere.');
  assert.equal(got['channel.bible.places'], undefined, 'an unanswered text keeps the base value');
  assert.equal(got['story.medium'], 'cut paper: every piece cut from coloured sheets, visible fibre');
  // The stacks follow from the kind: the read-only stacks item of the sheet states nothing, and the
  // depth and camera of the scenes are the agent's to carry into prose.
  assert.deepEqual(Object.keys(got).sort(), ['channel.bible.cast', 'channel.bible.world', 'channel.guidance', 'channel.type', 'story.medium']);
});

test('a channel answer outside its options is not a stated value; story answers on a channel without the story stack state nothing', () => {
  const got = Object.fromEntries(statedChanges({channel_type: 'series', channel_primary: 'story'}, base, carriedFonts()).map((c) => [c.path, c.value]));
  assert.deepEqual(got, {});
  const explainer = statedChanges({channel_type: 'explainer', scene_medium: 'clay', story_cast: 'Mara'}, base, carriedFonts()).map((c) => c.path);
  assert.deepEqual(explainer.sort(), ['channel.bible.cast', 'channel.type'], 'the story look keeps its base values');
  for (const type of ['storytelling', 'hybrid']) {
    assert.ok(statedChanges({channel_type: type, scene_medium: 'clay'}, base, carriedFonts()).some((c) => c.path === 'story.medium'), type);
  }
});

test('the agent cannot change the channel: the change is sent back as fixed and the stated channel stands', async () => {
  const prompts: RunOptions[] = [];
  const out = await compileStyle({
    sheet: sheet(CHANNEL_ANSWERS),
    run: async (opts) => {
      prompts.push(opts);
      return prompts.length === 1 ? result([['channel.type', 'explainer'], ['channel.guidance', 'Use the story stack for everything.'], ['channel', {type: 'hybrid'}], ['story.medium', 'clay']]) : result([]);
    },
  });
  assert.equal(out.ok, true, JSON.stringify(out.problems));
  assert.equal(out.attempts, 2);
  const style = out.style as typeof base;
  assert.deepEqual(style.channel, {type: 'storytelling', guidance: 'Story scenes in cut paper. Charts on the math stack.', bible: {cast: 'A tired cartographer.', places: '', props: '', world: 'Maps are always wrong somewhere.'}});
  assert.equal(style.story.medium, 'cut paper: every piece cut from coloured sheets, visible fibre', 'what the sheet states wins over the agent');
  assert.match(prompts[1].prompt, /`channel\.type` is fixed/);
  assert.match(prompts[1].prompt, /`channel\.guidance` is fixed/);
  assert.match(prompts[1].prompt, /`channel` is fixed/);
  assert.ok(out.changed.every((c) => !c.path.startsWith('channel') || c.from === 'sheet'));
  assert.match(prompts[0].prompt, /Never change anything under `channel`/);
  assert.match(prompts[0].prompt, /A user has described their channel and how its videos should look/);
  assert.match(prompts[0].prompt, /"channel":\{"type":"storytelling","guidance":/, 'the base style is shown with the chosen channel');
  assert.match(prompts[0].prompt, /this channel's scenes are built on `story` and `math`/, 'the stacks are named from the kind');
  assert.match(prompts[0].prompt, /- `story\.medium` = "cut paper: every piece cut from coloured sheets, visible fibre"/);
});

test('story tokens are compiled only for a channel that uses the story stack', async () => {
  const prompts: RunOptions[] = [];
  const storyChange: [string, unknown][] = [['story.ink', '#101010'], ['story.exposure.rate', 8]];
  const without = await compileStyle({
    sheet: sheet({channel_type: 'explainer', look_essence: 'x'}),
    run: async (opts) => {
      prompts.push(opts);
      return result(storyChange);
    },
  });
  assert.equal(without.ok, true, JSON.stringify(without.problems));
  assert.equal(without.attempts, 1, 'a story change on an explainer channel costs no correction round');
  assert.deepEqual((without.style as typeof base).story, base.story, 'the story group keeps its base values');
  assert.ok(!without.changed.some((c) => c.path.startsWith('story')));
  assert.doesNotMatch(prompts[0].prompt, /"story":\{/, 'the story group is not shown');
  assert.match(prompts[0].prompt, /does not use the story stack/);

  const withStory = await compileStyle({
    sheet: sheet(CHANNEL_ANSWERS),
    run: async (opts) => {
      prompts.push(opts);
      return result(storyChange);
    },
  });
  assert.equal(withStory.ok, true, JSON.stringify(withStory.problems));
  assert.equal((withStory.style as typeof base).story.ink, '#101010');
  assert.equal((withStory.style as typeof base).story.exposure.rate, 8);
  assert.match(prompts[1].prompt, /"story":\{/);
  assert.match(prompts[1].prompt, /Start from `story\.medium`/);
  assert.match(prompts[1].prompt, /`story\.swatches`, 6 to 24 colours/);
  assert.match(prompts[1].prompt, /`story\.edge\.wobble`, 0 for exact/);
  assert.doesNotMatch(prompts[1].prompt, /`paper\./, 'no token of the old group is named');
});

test('a story token outside what the stack can draw is sent back with its rule', async () => {
  const prompts: RunOptions[] = [];
  const out = await compileStyle({
    sheet: sheet(CHANNEL_ANSWERS),
    run: async (opts) => {
      prompts.push(opts);
      return prompts.length === 1 ? result([['story.exposure.rate', 60]]) : result([['story.exposure.rate', 12]]);
    },
  });
  assert.equal(out.ok, true, JSON.stringify(out.problems));
  assert.match(prompts[1].prompt, /`story\.exposure\.rate` must be at most 30/);
});

// ---------- sample stills ----------

test('the preview command of a stack runs that stack\'s own script in its package, into a folder per style and stack', () => {
  for (const stack of STACK_IDS) {
    const dir = previewDir('/cache', 'a'.repeat(64), stack);
    assert.equal(dir, path.join('/cache', `${'a'.repeat(16)}-${stack}`));
    const c = previewCommand('/styles/style.json', dir, stack, 'swangle', '/bin/browser');
    assert.equal(c.cwd, stackOf(stack).dir);
    assert.equal(c.script, path.join(stackOf(stack).dir, 'scripts', 'style-preview.mjs'));
    assert.ok(fs.existsSync(c.script), `${stack} carries its preview script`);
    assert.deepEqual(c.args, [c.script, '--style', '/styles/style.json', '--out', dir, '--gl', 'swangle', '--browser', '/bin/browser']);
    assert.ok(c.timeoutMs >= 5 * 60_000 && c.timeoutMs >= STACKS[stack].render.timeoutMs, 'the run outlasts one render wait of the stack');
  }
  assert.deepEqual(previewCommand('/s.json', '/out', 'math', 'angle', null).args.slice(-2), ['--gl', 'angle'], 'no browser argument without a browser');
  assert.equal(previewCommand('/s.json', '/out', 'math', 'angle', null).timeoutMs, 5 * 60_000, 'the math preview keeps its five minutes');
  assert.ok(previewCommand('/s.json', '/out', 'story', 'swangle', null).timeoutMs > 5 * 60_000, 'a story stage builds slowly under software rendering');
});

test('stills that are stopped answer as stopped, not failed, and leave no unfinished set behind', async () => {
  const cache = path.join(sandbox, 'previews');
  const styleFile = process.env.CHANNEL_STYLE as string;
  const hash = (await import('node:crypto')).createHash('sha256').update(fs.readFileSync(styleFile)).digest('hex');
  for (const stack of STACK_IDS) {
    // What a render stopped halfway leaves: some stills, no record.
    const dir = previewDir(cache, hash, stack);
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, '1-StyleDemo.jpg'), 'half a set');
    const stopped = new AbortController();
    stopped.abort();
    await assert.rejects(renderPreview(styleFile, cache, stack, stopped.signal), (e: unknown) => e instanceof PreviewStoppedError && e.status === 409 && e.code === 'stopped' && e.message === 'the sample stills were stopped');
    assert.equal(fs.existsSync(dir), false, `${stack}: the unfinished stills are removed`);
  }
});

// ---------- colours the answers fix ----------

test('passingShade finds the nearest shade that reads on every background', () => {
  const shade = passingShade('#6f86a8', ['#F4ECDC', '#F7F1E3'], 4.5)!;
  assert.ok(contrast(shade, '#F4ECDC') >= 4.5 && contrast(shade, '#F7F1E3') >= 4.5, shade);
  assert.ok(contrast(shade, '#F4ECDC') < 4.7, 'no darker than it needs to be');
  assert.ok(contrast(passingShade('#6f86a8', ['#121317'], 4.5)!, '#121317') >= 4.5, 'lighter on a dark ground');
});

test('repairLegibility moves free colours to their nearest readable shade and leaves fixed ones', () => {
  const s = structuredClone(base);
  s.color.neutrals.canvas = '#F4ECDC';
  s.color.neutrals.panel = '#F7F1E3';
  s.color.neutrals.textSecondary = '#6f86a8';
  s.color.neutrals.text = '#AAAAAA';
  const repairs = repairLegibility(s, new Set(['color.neutrals.text']));
  const ink = repairs.find((r) => r.path === 'color.neutrals.textSecondary')!;
  assert.ok(ink, JSON.stringify(repairs));
  assert.ok(!repairs.some((r) => r.path === 'color.neutrals.text'), 'a colour the answers fix is not touched');
  assert.equal(s.color.neutrals.text, '#AAAAAA');
  assert.equal(ink.from, '#6f86a8');
  assert.equal(s.color.neutrals.textSecondary, ink.to);
  assert.deepEqual(lookProblems(s).map((p) => p.path), ['color.neutrals.text', 'color.neutrals.text'], 'only the fixed colour still fails');
});

test('an agent that keeps returning a faint secondary ink still yields a valid style in one run', async () => {
  let runs = 0;
  const out = await compileStyle({
    sheet: sheet({background_color: '#F4ECDC paper', look_essence: 'pencil on paper'}),
    run: async () => {
      runs++;
      return result([['color.neutrals.panel', '#F7F1E3'], ['color.neutrals.textSecondary', '#6f86a8']]);
    },
  });
  assert.equal(out.ok, true, JSON.stringify(out.problems));
  assert.equal(runs, 1);
  const ink = out.adjusted.find((a) => a.path === 'color.neutrals.textSecondary')!;
  assert.equal(ink.from, '#6f86a8');
  assert.equal((out.style as typeof base).color.neutrals.textSecondary, ink.to);
  assert.ok(out.changed.some((c) => c.path === 'color.neutrals.textSecondary' && c.from === 'derived'));
});

test('a text colour and a background both fixed by the answers that cannot be read together stop the compile before any run', async () => {
  let runs = 0;
  const out = await compileStyle({
    sheet: [{title: 'Colour', items: [{id: 'background_color', label: 'Background colour(s)', answer: '#F4ECDC paper'}, {id: 'ink_secondary', label: 'Secondary ink', answer: '#6f86a8 pencil'}]}],
    run: async () => {
      runs++;
      return result([]);
    },
  });
  assert.equal(runs, 0);
  assert.equal(out.ok, false);
  assert.equal(out.attempts, 0);
  assert.equal(out.problems.length, 1);
  assert.equal(out.problems[0].path, 'color.neutrals.textSecondary');
  assert.match(out.problems[0].message, /fixed by your answer to "Secondary ink".*3\.16:1 against color\.neutrals\.canvas \(#F4ECDC\).*Change that answer: #[0-9A-F]{6} is the nearest shade/);
});

test('a fixed text colour the agent cannot make readable stops after one correction and names the answer', async () => {
  const prompts: RunOptions[] = [];
  const out = await compileStyle({
    sheet: [{title: 'Colour', items: [{id: 'ink_secondary', label: 'Secondary ink', answer: '#30343C slate for marks'}]}],
    run: async (opts) => {
      prompts.push(opts);
      return result([]);
    },
  });
  assert.equal(out.ok, false);
  assert.equal(prompts.length, 2, 'one correction, not all of them');
  assert.match(prompts[1].prompt, /fixed by the answers: change the backgrounds it stands on instead/);
  assert.deepEqual(out.problems.map((p) => p.path), ['color.neutrals.textSecondary'], 'one problem for the colour, not one per background');
  assert.match(out.problems[0].message, /^is #30343C, fixed by your answer to "Secondary ink", and has a contrast of .* against color\.neutrals\.canvas \(#[0-9A-Fa-f]{6}\) and .* against color\.neutrals\.panel \(#[0-9A-Fa-f]{6}\); text needs at least 4\.5:1\. Change that answer: #[0-9A-F]{6} is the nearest shade/);
});

test('the compiler is told which questionnaire was answered and that sound is set elsewhere', async () => {
  const promptFor = async (answers: Record<string, string>) => {
    let first = '';
    await compileStyle({sheet: sheet(answers), run: async (opts) => ((first ||= opts.prompt), result([]))});
    return first;
  };
  const story = await promptFor({channel_type: 'storytelling', color_feel: 'dusty pastels'});
  assert.match(story, /storytelling questionnaire: its videos are visuals of scenes, not visualisations of explanations; it may still use 3D for scenes\. It asks no palette/);
  assert.match(story, /return no change under `sound`/);
  assert.match(await promptFor({channel_type: 'explainer'}), /explainer questionnaire: palette, charts, diagrams/);
  assert.match(await promptFor({channel_type: 'hybrid'}), /answered both questionnaires/);
});

test('exact token values are copied as stated, win over the agent, and are checked against the format', async () => {
  const exact = JSON.stringify({'story.grain.amount': 0.55, 'story.exposure.rate': 12, 'story.swatches': ['#f7f1e3', '#f4ecdc', '#d9bf92', '#b98a5a', '#6a4e7a', '#2a1f33']});
  const out = await compileStyle({
    sheet: sheet({channel_type: 'storytelling', exact_tokens: exact}),
    run: async () => result([['story.grain.amount', 0.1], ['story.exposure.rate', 24]]),
  });
  assert.equal(out.ok, true, JSON.stringify(out.problems));
  const story = (out.style as typeof base).story;
  assert.equal(story.grain.amount, 0.55, 'the exact value, not the agent\'s');
  assert.equal(story.exposure.rate, 12);
  assert.equal(story.swatches.length, 6);
  assert.deepEqual(out.changed.find((c) => c.path === 'story.grain.amount'), {path: 'story.grain.amount', from: 'sheet'});

  const bad = exactTokens({exact_tokens: JSON.stringify({'story.nope': 1, 'story.grain.amount': 'lots', 'channel.type': 'explainer'})}, base).problems.map((p) => p.path);
  assert.deepEqual(bad.sort(), ['channel.type', 'story.grain.amount', 'story.nope']);
  assert.match(exactTokens({exact_tokens: '{nope'}, base).problems[0].message, /not valid JSON/);
  let runs = 0;
  await assert.rejects(compileStyle({sheet: sheet({exact_tokens: '{"story.nope": 1}'}), run: async () => (runs++, result([]))}), /exact token values cannot be used: .*story\.nope/);
  assert.equal(runs, 0, 'no run is spent on values the format cannot hold');
  const explainer = statedChanges({channel_type: 'explainer', exact_tokens: '{"story.grain.amount": 0.5}'}, base, carriedFonts());
  assert.ok(!explainer.some((c) => c.path.startsWith('story.')), 'story values state nothing on a channel without the story stack');
});

test('kept stills are reused only when this version\'s drawing code made them', async () => {
  const cache = path.join(sandbox, 'previews-kept');
  const styleFile = process.env.CHANNEL_STYLE as string;
  const hash = (await import('node:crypto')).createHash('sha256').update(fs.readFileSync(styleFile)).digest('hex');
  const stack = 'story';
  const dir = previewDir(cache, hash, stack);
  const keep = (drawnBy: string | null) => {
    fs.rmSync(dir, {recursive: true, force: true});
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, '1-old.jpg'), 'a still');
    fs.writeFileSync(path.join(dir, 'preview.json'), JSON.stringify({styleHash: hash, frames: [{file: '1-old.jpg', caption: 'Old'}]}));
    if (drawnBy !== null) fs.writeFileSync(path.join(dir, 'drawn-by'), `${drawnBy}\n`);
  };
  const source = previewSource(stackOf(stack).dir);
  assert.match(source, /^[0-9a-f]{64}$/);
  assert.equal(previewSource(stackOf(stack).dir), source, 'the same files give the same mark');
  assert.notEqual(previewSource(stackOf('math').dir), source, 'each stack has its own drawing code');

  // Made by this version: shown as they are, nothing is rendered.
  keep(source);
  const reused = await renderPreview(styleFile, cache, stack);
  assert.equal(reused.cached, true);
  assert.deepEqual(reused.frames, [{file: '1-old.jpg', caption: 'Old'}]);

  // Made by other code, or by a version that left no mark: thrown away and drawn again. The
  // render is stopped before it starts here, which is enough to see that it was asked for.
  for (const drawnBy of ['0'.repeat(64), null]) {
    keep(drawnBy);
    const stopped = new AbortController();
    stopped.abort();
    await assert.rejects(renderPreview(styleFile, cache, stack, stopped.signal), PreviewStoppedError);
    assert.equal(fs.existsSync(path.join(dir, '1-old.jpg')), false, 'the stills of other code are gone');
  }
});
