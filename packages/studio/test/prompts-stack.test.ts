// Prompts by stack: the regions of a template that hold for one stack, the texts each stack ships
// for the common prompts, the blocks built from the channel, and the prompts as agents of an
// explainer, a hybrid and a storytelling channel receive them. An explainer-only channel is
// told nothing about another stack.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import type {ChannelBrief, Project, StackId} from '../shared/types';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-prompts-stack-'));
const neutralFile = fs.realpathSync(path.join(here, '..', '..', 'stack', 'style', 'neutral.style.json'));
// CONFIG reads its environment at import time, so the sandbox is set up before the modules load.
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
process.env.CHANNEL_STYLE = neutralFile;
process.env.STUDIO_LOG_LEVEL ??= 'error';
after(() => fs.rmSync(root, {recursive: true, force: true}));

const {hasStackRegions, stackDesignBlock, stackFragment, stackParts, stackRegions, stacksDirectorBlock, visualsDirectorBlock} = await import('../server/prompts/byStack');
const prompts = await import('../server/prompts');
const {refreshProjectDocs} = await import('../server/projects/scaffold');
const {chatSystemPrompt} = await import('../server/agent/system-prompt');
const {formatStudioState} = await import('../server/agent/chat');

type Channel = {type: ChannelBrief['type']; stacks: StackId[]; guidance?: string; bible?: Record<string, string>};
const EXPLAINER: Channel = {type: 'explainer', stacks: ['math']};
const HYBRID: Channel = {
  type: 'hybrid',
  stacks: ['math', 'story'],
  guidance: 'Story scenes with the two makers on paper.\nNumbers and charts on the math stack.',
  bible: {cast: 'The old maker: bent, patient.', places: 'The workshop: one room.', props: '', world: 'It is always late afternoon.'},
};
const STORY: Channel = {type: 'storytelling', stacks: ['story', 'math'], bible: {cast: 'The old maker: bent, patient.', places: '', props: '', world: ''}};

/** A style file with the neutral look and the given channel. */
const styleOf = (name: string, channel: Channel): string => {
  const style = JSON.parse(fs.readFileSync(neutralFile, 'utf8')) as {channel: Record<string, unknown>};
  style.channel = {...style.channel, guidance: '', bible: {cast: '', places: '', props: '', world: ''}, ...channel};
  const file = path.join(root, `${name}.style.json`);
  fs.writeFileSync(file, JSON.stringify(style));
  return file;
};
const STYLES = {math: styleOf('math', EXPLAINER), hybrid: styleOf('hybrid', HYBRID), story: styleOf('story', STORY)};
const brief = (c: Channel): ChannelBrief => ({type: c.type, stacks: c.stacks});

// ---------------------------------------------------------------- regions

const TEXT = ['top', '', '<!-- stack:math -->', 'only math', '<!-- /stack:math -->', '', '  <!-- stack:story -->', 'only story', '  <!-- /stack:story -->', '', '<!-- stack:!math -->', 'without math', '<!-- /stack:!math -->', 'end'].join('\n');

test('a region stays for a channel that allows its stack and goes otherwise; the markers always go', () => {
  assert.equal(stackRegions(TEXT, ['math']), 'top\n\nonly math\n\nend');
  assert.equal(stackRegions(TEXT, ['math', 'story']), 'top\n\nonly math\n\nonly story\n\nend');
  assert.equal(stackRegions(TEXT, ['story']), 'top\n\nonly story\n\nwithout math\nend');
  assert.equal(hasStackRegions(TEXT), true);
  const plain = 'no regions here <!-- a comment -->';
  assert.equal(hasStackRegions(plain), false);
  assert.equal(stackRegions(plain, ['story']), plain);
});

test('a region that vanishes between two blank lines takes one of them along', () => {
  assert.equal(stackRegions('a\n\n<!-- stack:story -->\nx\n<!-- /stack:story -->\n\nb', ['math']), 'a\n\nb');
  assert.equal(stackRegions('a\n<!-- stack:story -->\nx\n<!-- /stack:story -->\nb', ['math']), 'a\nb');
  assert.equal(stackRegions('a\n\n<!-- stack:story -->\nx\n<!-- /stack:story -->\n\nb', ['story']), 'a\n\nx\n\nb');
});

test('an unbalanced, nested, unknown or inline marker makes the template unusable', () => {
  const bad: [string, string][] = [
    ['<!-- stack:story -->\nnever closed', 'story'],
    ['closed only\n<!-- /stack:story -->', 'story'],
    ['<!-- stack:story -->\n<!-- stack:math -->\nx\n<!-- /stack:math -->\n<!-- /stack:story -->', 'math'],
    ['<!-- stack:story -->\nx\n<!-- /stack:math -->', 'math'],
    ['<!-- stack:clay -->\nx\n<!-- /stack:clay -->', 'clay'],
    ['text <!-- stack:story --> inline\nx\n<!-- /stack:story -->', 'story'],
    ['<!-- stack:!story -->\nx\n<!-- /stack:story -->', 'story'],
  ];
  for (const [text, id] of bad) assert.throws(() => stackRegions(text, ['math', 'story'], 'demo.md'), new RegExp(`template demo\\.md: stack region "!?${id}" is not balanced`), text);
});

const promptsDir = path.join(here, '..', 'server', 'prompts');
const REGION_TEMPLATES = ['director.md', 'designer.md', 'project-CLAUDE.md', 'critic.md', 'auditor.md', 'STACK.md'];

test('every template resolves for every kind of channel and keeps no marker', () => {
  const all = fs.readdirSync(promptsDir).filter((n) => n.endsWith('.md'));
  for (const name of all) {
    const text = fs.readFileSync(path.join(promptsDir, name), 'utf8');
    for (const stacks of [['math'], ['story'], ['math', 'story']] as StackId[][]) {
      const out = stackRegions(text, stacks, name);
      assert.doesNotMatch(out, /<!--\s*\/?stack:/, `${name} for ${stacks.join('+')}`);
    }
  }
  for (const name of REGION_TEMPLATES) assert.ok(hasStackRegions(fs.readFileSync(path.join(promptsDir, name), 'utf8')), `${name} has regions`);
});

test('for an explainer-only channel a template says nothing of another stack', () => {
  for (const name of REGION_TEMPLATES) {
    const out = stackRegions(fs.readFileSync(path.join(promptsDir, name), 'utf8'), ['math'], name);
    assert.doesNotMatch(out, /paper|STORY\.md|STORY-ART|shared\/story|stack=|`stack`/, name);
  }
});

// ---------------------------------------------------------------- fragments and parts

test('a stack ships its texts for the common prompts; one that is not there is null, one with a placeholder left throws', () => {
  assert.match(stackFragment('story', 'brief', STYLES.story) ?? '', /^\*\*Story\*\* \(`stack: story`\): characters, props and sets as flat cards in a lit 3D world, made of\nthe medium the style states: plain flat cards/);
  assert.match(stackFragment('math', 'brief', STYLES.math) ?? '', /^\*\*Math\*\* \(`stack: math`\)/);
  assert.equal(stackFragment('math', 'design', STYLES.math), null);
  // The asset writer's text is a template of its own (the builder fills it), not a fragment.
  assert.throws(() => stackFragment('story', 'asset-writer', STYLES.story), /prompt fragment stacks\/story\/asset-writer\.md: no value for [A-Z_]+/);
  assert.throws(() => stackFragment('story', '../director', STYLES.story), /not valid/);
});

test('what each stack contributes to the prompts', () => {
  const e = stackParts('math');
  assert.equal(e.reference, 'STACK.md');
  assert.equal(e.stagingLine, null);
  assert.equal(e.design(STYLES.math), '');
  assert.equal(e.writerRules(STYLES.math), null);
  assert.equal(e.kindLine({register: 'graphic', dimension: '3d'}), "- Register: **graphic** (follow that register's rules in STACK.md §8 and §11), staged in **3D**.");
  const p = stackParts('story');
  assert.equal(p.reference, 'STORY.md');
  assert.match(p.stagingLine ?? '', /^\*\*Story\*\* \(stack "story"\): rigs on the marks of one set, under `camera3d` keys in metres, in the medium the style states/);
  assert.match(p.design(STYLES.story), /^\*\*Story scenes\*\*/);
  assert.match(p.writerRules(STYLES.story) ?? '', /^- Story stack: this scene is written against STORY\.md/);
  assert.match(p.kindLine({register: 'graphic', dimension: '3d'}), /^- Stack: \*\*story\*\*/);
});

// ---------------------------------------------------------------- blocks

test('the director is told about stacks only where there is something to tell', () => {
  assert.equal(stacksDirectorBlock(EXPLAINER, STYLES.math), '');
  const one = stacksDirectorBlock({type: 'storytelling', stacks: ['story']}, STYLES.story);
  assert.match(one, /^## Stacks\n\n.*Every scene of this video is built on the `story` stack: set `stack` to "story"/);
  assert.match(one, /\*\*Story\*\* \(`stack: story`\)/);
  assert.doesNotMatch(one, /Rules for choosing/);
  const two = stacksDirectorBlock(HYBRID, STYLES.hybrid);
  assert.match(two, /This channel has 2 stacks/);
  assert.ok(two.indexOf('### `math` (lead)') < two.indexOf('### `story`'), 'the lead stack comes first');
  // In a hybrid channel the creator's guidance decides; the lead stack is only the fallback.
  assert.match(two, /- The creator's guidance \(under "The channel"\) decides which stack a scene is built on\. Where it says nothing about a scene, use `math`\./);
  assert.doesNotMatch(two, /The lead stack is/);
  assert.match(two, /- A scene may change stack inside an act \(a chart cut into a story, and back\)\. Such a change is always a plain `cut`/);
  assert.match(two, /- `register`, `registerWhy` and `dimension` are chosen for `math` scenes only; leave them out of `story` scenes\./);
  const storyFirst = stacksDirectorBlock(STORY, STYLES.story);
  assert.ok(storyFirst.indexOf('### `story` (lead)') < storyFirst.indexOf('### `math`'));
  assert.match(storyFirst, /- The lead stack is `story`\. Choose another stack only where the creator's guidance/);
});

test('the staging section is about math scenes: its heading says so in a hybrid, and it is absent without that stack', () => {
  const plain = visualsDirectorBlock('mixed', EXPLAINER);
  assert.ok(plain.startsWith('## Staging: 2D or 3D\n\nThe creator chose **mixed**'));
  assert.equal(visualsDirectorBlock('mixed'), plain, 'no channel given: the default stack alone');
  const both = visualsDirectorBlock('2d', HYBRID);
  assert.ok(both.startsWith('## Staging of math scenes: 2D or 3D\n\nThis section is about scenes of the `math` stack only'));
  assert.ok(visualsDirectorBlock('3d', STORY).startsWith('## Staging of math scenes: 2D or 3D'), 'a storytelling channel can cut to the math stack');
  assert.equal(visualsDirectorBlock('3d', {type: 'storytelling', stacks: ['story']}), '');
});

test('the designer is told how scenes of another stack are designed, and nothing for the default stack alone', () => {
  assert.equal(stackDesignBlock(EXPLAINER, STYLES.math), '');
  const hybrid = stackDesignBlock(HYBRID, STYLES.hybrid);
  assert.match(hybrid, /^## Stacks\n\nEach scene is built on one stack/);
  assert.match(hybrid, /\*\*Story scenes\*\*/);
  assert.match(stackDesignBlock(STORY, STYLES.story), /^## Stacks\n\nEach scene is built on one stack/);
  assert.match(stackDesignBlock({type: 'storytelling', stacks: ['story']}, STYLES.story), /^## Stacks\n\nEvery scene of this video is built on one stack\./);
});

// ---------------------------------------------------------------- the prompts as agents get them

const words = [{frame: 0, word: 'hello', text: 'Hello'}, {frame: 30, word: 'world', text: 'world'}];
const director = (kind: keyof typeof STYLES, channel: Channel) =>
  prompts.directorPrompt({transcript: '[00:00.0–00:02.0] Hello world', brief: 'notes', durationSec: 2, visuals: 'mixed', styleFile: STYLES[kind], channel: brief(channel)});
const sceneBlock = (stack: StackId) => ({scene: 1, sceneId: 's01', stack, sceneCount: 3, frames: 120, fps: 60, row: '{"title":"One"}', edgeIn: 'fade in', edgeOut: 'cut', words, staging: 'STAGING'});
const designer = (kind: keyof typeof STYLES, channel: Channel) =>
  prompts.designerPrompt({actId: 'a1', actScenes: '1–2', treatmentJson: '{}', actLine: 'ACT', scene: sceneBlock(channel.stacks[0]), styleFile: STYLES[kind]});
const writer = (kind: keyof typeof STYLES, stack: StackId) =>
  prompts.sceneWriterAutoPrompt({
    sceneId: 's02', sceneFile: 'scenes/s02.tsx', component: 'Two', beat: 1, sceneCount: 3, header: '// @scene beat=1 title="Two"', frames: 120, fps: 60, videoTitle: 'T', narration: 'Hello world',
    stack, register: 'graphic', dimension: stack === 'story' ? '3d' : '2d', shared: 'STORY ASSETS LIST', edgeIn: 'cut', edgeOut: 'fade', design: '{}', words, world: 'W', outline: 'O', neighbours: 'N', palette: 'P', cast: 'C', kernelPages: [], styleFile: STYLES[kind],
  });
const clean = (text: string, what: string) => {
  assert.doesNotMatch(text, /\{\{[A-Z0-9_]+\}\}/, `${what} keeps no placeholder`);
  assert.doesNotMatch(text, /<!--\s*\/?stack:/, `${what} keeps no region marker`);
};

test('the director of an explainer-only channel gets the prompt it always got, plus the channel', () => {
  const p = director('math', EXPLAINER);
  clean(p, 'director');
  assert.match(p, /the voiceover of an\nexplainer video/);
  assert.match(p, /## The channel\n\nKind of channel: Explainer\.\nStacks: `math`\.\n/);
  assert.doesNotMatch(p, /## Stacks|## The story bible|paper|`stack`/);
  assert.match(p, /2\. \*\*Spans: storytelling or analytical\.\*\*/);
  assert.match(p, /## Staging: 2D or 3D\n\nThe creator chose \*\*mixed\*\*/);
  assert.match(p, /## The look \(both registers\)/);
  assert.match(p, /`scenes` \[\{title, narration, point, register, registerWhy, idea, transitionIn, dimension\}\] in spoken\norder\.\n$/);
});

test('the director of a hybrid channel is told the guidance, both stacks and what each asks of the treatment', () => {
  const p = director('hybrid', HYBRID);
  clean(p, 'director');
  assert.match(p, /the voiceover of an\nanimated video/);
  assert.match(p, /Guidance from the creator on which stack suits which scene:\nStory scenes with the two makers on paper\.\nNumbers and charts on the math stack\./);
  assert.match(p, /## The story bible\n[\s\S]*### Cast\n\nThe old maker: bent, patient\./);
  assert.match(p, /## Stacks\n[\s\S]*### `math` \(lead\)[\s\S]*### `story`/);
  assert.match(p, /The creator's guidance \(under "The channel"\) decides which stack a scene is built on/);
  assert.match(p, /2\. \*\*Spans: storytelling or analytical\.\*\*/);
  assert.match(p, /\*\*Story places\.\*\*/);
  assert.match(p, /\*\*Story cast\.\*\*/);
  assert.match(p, /## Staging of math scenes: 2D or 3D/);
  assert.match(p, /`stack` goes on every scene, cast member and place\./);
});

test('the director of a storytelling channel leads with the story stack and may cut to the math stack', () => {
  const p = director('story', STORY);
  clean(p, 'director');
  assert.match(p, /the voiceover of an\nanimated story/);
  assert.match(p, /Kind of channel: Storytelling\.\nStacks: `story` \(lead\), `math`\./);
  assert.match(p, /## Stacks\n[\s\S]*### `story` \(lead\)[\s\S]*### `math`/);
  assert.match(p, /- The lead stack is `story`\./);
  assert.match(p, /\*\*Story\*\* \(`stack: story`\)[^\n]*\nthe medium the style states: plain flat cards/);
  assert.match(p, /## The story bible\n[\s\S]*### Cast\n\nThe old maker: bent, patient\./);
  assert.match(p, /## Staging of math scenes: 2D or 3D/);
});

test('a template read for the story stack alone says nothing of registers, 2D or the palette', () => {
  // No kind of channel has the story stack alone today; the regions still render that case whole.
  const p = stackRegions(fs.readFileSync(path.join(promptsDir, 'director.md'), 'utf8'), ['story'], 'director.md');
  assert.match(p, /2\. \*\*Spans: who acts, who speaks\.\*\*/);
  assert.match(p, /## Palette\n\nReturn `palette` as an empty list\./);
  assert.doesNotMatch(p, /mathematical\*\* register|registerWhy\*\*|\{x0, x1, groundY\}|City3D|The graphic register in this style/);
  // Every step of "How to think" is still there, in order.
  assert.deepEqual([...p.matchAll(/^(\d+)\. \*\*/gm)].map((m) => Number(m[1])), [1, 2, 3, 4, 5, 6, 7]);
});

test('the designer: the explainer text as it was, the story design rules where the channel has the story stack', () => {
  const plain = designer('math', EXPLAINER);
  clean(plain, 'designer');
  assert.doesNotMatch(plain, /paper|STORY|## Stacks/);
  assert.match(plain, /## Register rules \(from STACK\.md §11, summarised\)/);
  assert.match(plain, /## The channel\n\nKind of channel: Explainer\./);
  const hybrid = designer('hybrid', HYBRID);
  clean(hybrid, 'designer');
  assert.match(hybrid, /## Stacks\n\nEach scene is built on one stack/);
  assert.match(hybrid, /## Register rules/);
  assert.match(hybrid, /The design of a story scene also has `stack` "story"/);
  const story = designer('story', STORY);
  clean(story, 'designer');
  assert.match(story, /## Stacks\n\nEach scene is built on one stack/);
  assert.match(story, /\*\*Story scenes\*\*/);
  assert.match(story, /The design of a story scene also has `stack` "story"/);
  assert.equal(prompts.designerSystem(STYLES.math).includes('animated explainers'), true);
  assert.equal(prompts.designerSystem(STYLES.story).includes('animated stories'), true);
  assert.equal(prompts.designerSystem(STYLES.hybrid).includes('animated videos'), true);
});

test('a scene writer gets the rules of its scene\'s stack', () => {
  const explainer = writer('hybrid', 'math');
  clean(explainer, 'scene writer');
  assert.match(explainer, /- Register: \*\*graphic\*\* \(follow that register's rules in STACK\.md §8 and §11\), staged in \*\*2D\*\*\./);
  assert.match(explainer, /`\.\.\/shared\/ui` provides `M`, `CANVAS`/);
  assert.match(explainer, /- Graphic register, 2D: build the world inside one `<Svg>`/);
  assert.doesNotMatch(explainer, /STORY\.md|STORY ASSETS LIST/);
  assert.equal(writer('math', 'math'), explainer.replaceAll(STYLES.hybrid, STYLES.math), 'the math writer prompt does not depend on the channel');
  const storyWriter = writer('hybrid', 'story');
  clean(storyWriter, 'scene writer');
  assert.match(storyWriter, /- Stack: \*\*story\*\*\. STORY\.md \(in the project folder\) is this scene's contract/);
  assert.match(storyWriter, /- Story stack: this scene is written against STORY\.md, not STACK\.md\./);
  assert.match(storyWriter, /\nSTORY ASSETS LIST\n/);
  assert.doesNotMatch(storyWriter, /- Register: \*\*|`\.\.\/shared\/ui` provides|Graphic register, 2D: build/);
  // Its contract, colours and style rules are the story stack's, not the explainer's.
  assert.match(storyWriter, /CLAUDE\.md and STORY\.md \(in your context\) define/);
  assert.match(storyWriter, /Colours of this video \(one colour per entity or quantity/);
  assert.doesNotMatch(storyWriter, /Colours of this video \(`\.\.\/shared\/palette`|STACK\.md §11|CLAUDE\.md and STACK\.md/);
  assert.match(explainer, /CLAUDE\.md and STACK\.md \(in your context\) define[\s\S]*\(`\.\.\/shared\/palette`; one colour per entity[\s\S]*\(STACK\.md §11\), error cards/);
});

test('the auditor and the critic are told about story scenes only where the channel has them', () => {
  const row = {sceneId: 's01', frames: 120, transition: 'fade', declared: false, register: 'graphic', dimension: '2d' as const, seamPct: null, cues: ['hello'], design: {}};
  const audit = (kind: keyof typeof STYLES, stack?: StackId) =>
    prompts.auditorPrompt({videoTitle: 'T', act: 'act a1', scenes: [{...row, stack}, {...row, stack, sceneId: 's02', transition: 'cut', seamPct: 1.2}], references: [], code: [{sceneId: 's01', code: 'x'}], hasRules: false, styleFile: STYLES[kind]});
  const plain = audit('math');
  clean(plain, 'auditor');
  assert.match(plain, /\| changed at the cut \| register \|\n/);
  assert.match(plain, /\| s02 \| 120 \(last 119\) \| cut \| 1\.2 % \| graphic, 2D \|/);
  assert.doesNotMatch(plain, /paper/);
  const storyAct = audit('hybrid', 'story');
  assert.match(storyAct, /\| changed at the cut \| stack \|\n/);
  assert.match(storyAct, /\| s02 \| 120 \(last 119\) \| cut \| 1\.2 % \| story \|/);
  assert.match(storyAct, /In story scenes \(header ` stack=story`\) the objects are the actors and props/);
  assert.match(audit('hybrid', 'math'), /\| changed at the cut \| register \|\n/);
  // An act with a chart cut into a story: every row says its stack.
  const insert = prompts.auditorPrompt({videoTitle: 'T', act: 'act a1', scenes: [{...row, stack: 'story'}, {...row, sceneId: 's02', transition: 'cut', declared: true, seamPct: 96}], references: [], code: [], hasRules: false, styleFile: STYLES.hybrid});
  assert.match(insert, /\| s01 \| 120 \(last 119\) \| fade \| — \| story \|\n\| s02 \| 120 \(last 119\) \| cut \(declared change\) \| 96 % \| math \(graphic, 2D\) \|/);

  const critic = (kind: keyof typeof STYLES) => prompts.criticPrompt({videoTitle: 'T', sheets: ['a.png'], seams: [], kernel: ['k.png'], maxFixes: 3, styleFile: STYLES[kind]});
  assert.doesNotMatch(critic('math'), /paper|STORY/);
  assert.match(critic('math'), /- Kernel pages: the video's cast sheet and its look/);
  assert.match(critic('hybrid'), /- Kernel pages:[\s\S]*- Story scenes \(header ` stack=story`\)/);
  assert.match(critic('story'), /- Kernel pages:[\s\S]*- Story scenes \(header ` stack=story`\)/, 'a storytelling channel may cut to math scenes');
});

// ---------------------------------------------------------------- project documents

test('the project instructions name the channel, and the story stack only where the channel has it', async () => {
  const make = async (id: string, kind: keyof typeof STYLES) => {
    const dir = path.join(root, 'projects', id);
    fs.mkdirSync(dir, {recursive: true});
    fs.copyFileSync(STYLES[kind], path.join(dir, 'style.json'));
    await refreshProjectDocs(dir, {id, name: `Demo ${kind}`});
    return {dir, claude: fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8')};
  };
  const plain = await make('doc-explainer', 'math');
  clean(plain.claude, 'CLAUDE.md');
  assert.match(plain.claude, /This folder is one explainer video, built as code\./);
  assert.match(plain.claude, /## Channel\n\nKind of channel: Explainer\.\nStacks: `math`\.\n/);
  assert.doesNotMatch(plain.claude, /paper|STORY|stack=/);
  assert.ok(plain.claude.trimEnd().endsWith('@STACK.md'));
  assert.equal(plain.claude, prompts.renderProjectClaudeMd({id: 'doc-explainer', name: 'Demo math'}), 'both writers of the instructions agree');
  assert.doesNotMatch(fs.readFileSync(path.join(plain.dir, 'STACK.md'), 'utf8'), /stack=story|STORY\.md/);

  const hybrid = await make('doc-hybrid', 'hybrid');
  clean(hybrid.claude, 'CLAUDE.md');
  assert.match(hybrid.claude, /This folder is one animated video, built as code\./);
  assert.match(hybrid.claude, /A scene is built on one \*\*stack\*\*/);
  assert.match(hybrid.claude, /\| `shared\/story\/cast\/<id>\.ts`/);
  assert.match(hybrid.claude, /- A story scene ends its header with ` stack=story`/);
  assert.ok(hybrid.claude.trimEnd().endsWith('@STACK.md\n@STORY.md'));
  assert.ok(fs.existsSync(path.join(hybrid.dir, 'STORY.md')));
  assert.match(fs.readFileSync(path.join(hybrid.dir, 'STACK.md'), 'utf8'), /This is the reference of the \*\*math\*\* stack\. This project's channel also has the story stack/);

  const story = await make('doc-story', 'story');
  clean(story.claude, 'CLAUDE.md');
  assert.match(story.claude, /This folder is one animated story, built as code\./);
  assert.match(story.claude, /A scene is built on one \*\*stack\*\*/);
  assert.doesNotMatch(story.claude, /built on the story stack alone/, 'a storytelling channel can cut to the math stack');
  assert.match(story.claude, /## The story bible\n[\s\S]*### Cast/);
  assert.ok(story.claude.trimEnd().endsWith('@STACK.md\n@STORY.md'));
});

// ---------------------------------------------------------------- chat

test('the chat agent is told the header attribute and each scene\'s stack only where the channel has several stacks', () => {
  const plain = chatSystemPrompt();
  assert.equal(chatSystemPrompt(['math']), plain);
  assert.match(plain, /Follow CLAUDE\.md and STACK\.md in this project/);
  assert.match(plain, /header on\n  line 1, one default-exported named function/);
  assert.match(plain, /no scene fades, everything visual from @stack\/style and stack primitives\./);
  assert.doesNotMatch(plain, /stack=<id>|STORY\.md/);
  const hybrid = chatSystemPrompt(['math', 'story']);
  assert.match(hybrid, /Follow CLAUDE\.md and the stack documents it names \(STACK\.md, STORY\.md\)/);
  assert.match(hybrid, /ending in ` stack=<id>` for a scene of another stack than math/);
  assert.match(plain, /\(style\.json; STACK\.md states its look and rules\)/);
  assert.match(hybrid, /\(style\.json; STACK\.md and STORY\.md state its look and rules for the scenes of each stack\)/);
  const rest = (p: string) => p.replace(/- Follow[\s\S]*?\n- Keep edits/, '').replace(/\(style\.json; [^)]*\)/, '');
  assert.equal(rest(hybrid), rest(plain), 'nothing else differs');

  const project = {
    name: 'Demo', fps: 60, width: 1920, height: 1080, mode: 'auto', visuals: '2d',
    build: {state: 'idle'},
    scenes: [
      {id: 's01', title: 'One', beat: 0, file: 'scenes/s01.tsx'},
      {id: 's02', title: 'Two', beat: 1, file: 'scenes/s02.tsx', stack: 'story'},
      {id: 's02-b', title: 'Two again', beat: 1, file: 'scenes/s02-b.tsx', stack: 'story'},
    ],
    timeline: {slots: [{beat: 0, sceneId: 's01'}, {beat: 1, sceneId: 's02'}]},
  } as unknown as Project;
  const state = (channel?: ChannelBrief) => formatStudioState(project, null, null, [], {selectedSceneId: 's02'}, channel);
  const one = state(brief(EXPLAINER));
  assert.equal(state(), one, 'no channel known: the default stack alone');
  assert.doesNotMatch(one, /^channel:| stack$/m);
  assert.match(one, /visuals: 2d/);
  const two = state(brief(HYBRID));
  assert.match(two, /\nchannel: hybrid · stacks: math, story \(the first is the lead one; each scene is built on one\)\n/);
  assert.match(two, /slot 0 · beat 0 · s01 "One" · math stack\n/);
  assert.match(two, /slot 1 · beat 1 · s02 "Two" · story stack\n/);
  assert.match(two, /- s02-b "Two again" · beat 1 · scenes\/s02-b\.tsx · story stack\n/);
  assert.match(two, /in focus: s02 "Two" · scenes\/s02\.tsx · beat 1 · story stack/);
  assert.match(two, /visuals: 2d/);
  const story = state(brief(STORY));
  assert.match(story, /channel: storytelling · stacks: story, math /);
  assert.match(story, /visuals: 2d/, 'a storytelling channel may cut to math scenes');
  assert.doesNotMatch(state({type: 'storytelling', stacks: ['story']}), /visuals:/, 'the visuals choose the dimension of math scenes only');
});
