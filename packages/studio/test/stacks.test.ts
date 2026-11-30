// The stack registry and everything derived from it. The math entry keeps every value the
// studio used before the registry existed, so explainer projects bundle, hash, type-check and lint
// exactly as they did. The story entry is a second stack beside it: its own alias, its own import
// rule and lint, one render at a time, and scenes keyed by their exposure phase.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const studioDir = path.resolve(here, '..');
// CONFIG reads its environment at import time, so the sandbox is set up before the modules load.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-stacks-'));
process.env.STUDIO_PROJECTS_DIR = path.join(root, 'projects');
process.env.CHANNEL_STYLE = fs.realpathSync(path.join(studioDir, '..', 'stack', 'style', 'neutral.style.json'));

const {DEFAULT_STACK, NARRATOR, STACKS, STACK_IDS, STACK_STAGING, isStackId, sceneFramed, stackViteAliases} = await import('../shared/stacks');
const {CONFIG} = await import('../server/config');
const stacksMod = await import('../server/stacks');
const {lint3d} = await import('../server/lint3d');
const {lintStory} = await import('../server/lintStory');
const {projectTsconfig} = await import('../server/projects/scaffold');
const buildScaffold = await import('../server/build/scaffold');
const {PROMPTS_DIR, renderTemplate, stackGuide, stackReference, writeAgentDocs} = await import('../server/prompts');
const {checkDir, importViolations} = await import('../server/check');
const {channelOfStyle, profileChannel, projectChannel} = await import('../server/channel');
const {exclusiveRender, inExclusiveRender} = await import('../server/render/browser');
const {sceneTier, tierOfSources, timingKey} = await import('../server/render/projection');
const {exposurePhase} = await import('../../story/src/clock');

const stackDir = CONFIG.stackDir;
const storyDir = CONFIG.stackDirs.story;
const fixture = (name: string) => fs.readFileSync(path.join(here, 'fixtures', 'lintStory', name), 'utf8');

test('registry: ids, aliases and hash labels are unique and every entry is keyed by its id', () => {
  assert.deepEqual([...STACK_IDS], ['math', 'story']);
  assert.equal(DEFAULT_STACK, 'math');
  assert.ok(STACK_IDS.includes(DEFAULT_STACK));
  for (const key of ['alias', 'hashLabel', 'packageDir', 'envDir'] as const) {
    assert.equal(new Set(STACK_IDS.map((id) => STACKS[id][key])).size, STACK_IDS.length, `${key} is unique`);
  }
  for (const id of STACK_IDS) {
    assert.equal(STACKS[id].id, id);
    assert.doesNotThrow(() => new RegExp(STACKS[id].imports), `${id} imports compile`);
  }
  assert.deepEqual(Object.keys(STACKS).sort(), [...STACK_IDS].sort());
  assert.equal(isStackId('math'), true);
  assert.equal(isStackId('story'), true);
  assert.equal(isStackId('watercolour'), false);
  assert.equal(isStackId(undefined), false);
});

test('the math entry keeps what the studio always did', () => {
  const e = STACKS.math;
  // The import rule the contract check used before the registry.
  assert.equal(e.imports, /^(react(\/jsx-runtime|\/jsx-dev-runtime)?|remotion|@remotion\/[a-z0-9-]+(\/.*)?|@stack\/.+|@studio\/.+|channel-style)$/.source);
  assert.deepEqual(e.render, {concurrency: null, timeoutMs: 30_000, exclusive: false});
  assert.equal(e.frame, 'frame');
  assert.deepEqual(e.docs, {stack: null, guide: null, project: {stack: 'STACK.md', guide: null}});
  assert.equal(sceneFramed('math', false), true);
  assert.equal(sceneFramed('math', true), false);
});

test('the story entry: its own package and alias, never framed, one render at a time', () => {
  const p = STACKS.story;
  assert.deepEqual(
    {label: p.label, packageDir: p.packageDir, packageName: p.packageName, envDir: p.envDir, alias: p.alias, hashLabel: p.hashLabel},
    {label: 'Story', packageDir: 'story', packageName: 'channel-story', envDir: 'STORY_DIR', alias: '@story', hashLabel: 'story'},
  );
  assert.equal(p.summary, 'Scenes with cast, sets and a camera in a lit 3D world of cards, their look set by the style');
  assert.equal(p.frame, 'none');
  assert.equal(sceneFramed('story', false), false);
  assert.equal(sceneFramed('story', true), false);
  assert.deepEqual(p.render, {concurrency: 1, timeoutMs: 300_000, exclusive: true});
  assert.deepEqual(p.ambient, []);
  assert.deepEqual(p.required, ['src/scene.ts', 'src/art.ts', 'docs/STACK.md', 'docs/art-guide.md']);
  assert.deepEqual(p.docs, {stack: 'docs/STACK.md', guide: 'docs/art-guide.md', project: {stack: 'STORY.md', guide: 'STORY-ART.md'}});
  assert.deepEqual(p.assetDirs, ['shared/story/art', 'shared/story/cast', 'shared/story/sets']);
  assert.equal(p.sharedPrefix, 'shared/story/');
  assert.deepEqual(p.preview, {entry: 'src/preview/index.ts', ids: ['story-showcase', 'story-cast', 'story-mouths']});
  assert.ok(fs.existsSync(path.join(storyDir, p.preview!.entry)), 'the preview entry exists');
  // The entry registers the compositions the registry names, first and in that order, and the
  // stills of a style preview are taken from them. What it registers after them is the plain
  // probe the stack's own golden frames are taken from, which no style preview shows.
  const idsIn = (file: string, re: RegExp) => [...fs.readFileSync(path.join(storyDir, file), 'utf8').matchAll(re)].map((m) => m[1]);
  const registered = idsIn('src/preview/Root.tsx', /<Composition id="([^"]+)"/g);
  assert.deepEqual(registered.slice(0, p.preview!.ids.length), [...p.preview!.ids]);
  assert.deepEqual(registered.slice(p.preview!.ids.length), ['story-probe', 'story-poses', 'story-visemes']);
  const shown = idsIn('scripts/style-preview.mjs', /\{id: '([^']+)', at:/g);
  assert.ok(shown.length >= 3);
  assert.deepEqual([...new Set(shown)], [...p.preview!.ids]);
  const golden = fs.readFileSync(path.join(storyDir, 'scripts', 'golden.mjs'), 'utf8');
  for (const id of registered.slice(p.preview!.ids.length)) assert.ok(golden.includes(`'${id}'`), `the golden frames include ${id}`);
  // A story scene is always a graphic scene in a 3D world; a math scene chooses.
  assert.deepEqual(STACK_STAGING, {math: {registers: ['graphic', 'mathematical'], dimensions: ['2d', '3d']}, story: {registers: ['graphic'], dimensions: ['3d']}});
  assert.equal(NARRATOR, 'narrator');
});

test('a project file belongs to one stack: a scene by its header, a shared file by its folder', () => {
  assert.equal(stacksMod.stackOfFile('scenes/s01.tsx', null), 'math');
  assert.equal(stacksMod.stackOfFile('scenes/s01.tsx', {stack: 'story'}), 'story');
  assert.equal(stacksMod.stackOfFile('shared/story/cast/maker.ts'), 'story');
  assert.equal(stacksMod.stackOfFile('shared/story/lib/trees.ts'), 'story');
  assert.equal(stacksMod.stackOfFile('shared/cast/maker.tsx'), 'math');
  assert.equal(stacksMod.stackOfFile('shared/storywork.ts'), 'math');
  assert.equal(stacksMod.stackOfFile('shared/ui.tsx'), 'math');
});

test('each stack directory holds its required files', () => {
  assert.equal(CONFIG.stackDirs.math, stackDir);
  assert.equal(storyDir, path.resolve(studioDir, '..', 'story'));
  for (const id of STACK_IDS) for (const f of STACKS[id].required) assert.ok(fs.existsSync(path.join(CONFIG.stackDirs[id], f)), `${id}: ${f}`);
});

test('derived values: aliases, module folders, tsconfig paths, hash roots, watch and display folders', () => {
  assert.deepEqual(stacksMod.stackAliases(), {'@stack': path.join(stackDir, 'src'), '@story': path.join(storyDir, 'src')});
  assert.deepEqual(stacksMod.stackModuleDirs(), [path.join(stackDir, 'node_modules'), path.join(storyDir, 'node_modules')]);
  assert.deepEqual(stacksMod.stackTsPaths(), {'@stack/*': [`${stackDir}/src/*`], '@story/*': [`${storyDir}/src/*`]});
  assert.deepEqual(stacksMod.stackTsInclude(), [`${stackDir}/src/channel-style.d.ts`], 'the story stack adds no ambient declarations');
  assert.deepEqual(stacksMod.stackHashRoots(), [['stack', stackDir], ['story', storyDir]]);
  assert.deepEqual(stacksMod.stackWatchDirs(), [path.join(stackDir, 'src'), path.join(storyDir, 'src')]);
  assert.deepEqual(stacksMod.stackDisplayRoots(), [[stackDir, 'stack'], [storyDir, 'story']]);
  assert.deepEqual(stacksMod.stackTemplateVars(), {STACK_DIR: stackDir, STORY_DIR: storyDir});
  assert.deepEqual(
    stacksMod.stacks().map((s) => [s.id, s.dir, s.srcDir]),
    [
      ['math', stackDir, path.join(stackDir, 'src')],
      ['story', storyDir, path.join(storyDir, 'src')],
    ],
  );
  assert.throws(() => stacksMod.stackOf('nosuch' as never), /unknown stack "nosuch"/);
});

test('stack aliases resolve like the bundler resolves them', () => {
  assert.equal(stacksMod.resolveStackSpec('@stack/style'), path.join(stackDir, 'src', 'style'));
  assert.equal(stacksMod.resolveStackSpec('@stack/three/look3d'), path.join(stackDir, 'src', 'three', 'look3d'));
  assert.equal(stacksMod.resolveStackSpec('@stack'), path.join(stackDir, 'src'));
  assert.equal(stacksMod.resolveStackSpec('@stacked/x'), null);
  assert.equal(stacksMod.resolveStackSpec('@studio/scene'), null);
  assert.equal(stacksMod.resolveStackSpec('react'), null);
  assert.equal(stacksMod.resolveStackSpec('@story/scene'), path.join(storyDir, 'src', 'scene'));
  assert.equal(stacksMod.resolveStackSpec('@story/kit/face'), path.join(storyDir, 'src', 'kit', 'face'));
  assert.equal(stacksMod.resolveStackSpec('@paperback/x'), null);
  const vite = stackViteAliases({math: '/s', story: '/p'});
  assert.equal(vite.length, 2);
  assert.equal('@stack/style/Frame'.replace(vite[0].find, vite[0].replacement), '/s/src/style/Frame');
  assert.ok(!vite[0].find.test('@stackx/a'));
  assert.equal('@story/kit/face'.replace(vite[1].find, vite[1].replacement), '/p/src/kit/face');
  assert.ok(!vite[1].find.test('@stack/style') && !vite[0].find.test('@story/scene'), 'each alias matches its own stack only');
});

test("every registry alias is in the studio's own tsconfig with the same target", () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(studioDir, 'tsconfig.json'), 'utf8')) as {compilerOptions: {paths: Record<string, string[]>}};
  for (const id of STACK_IDS) {
    const target = cfg.compilerOptions.paths[`${STACKS[id].alias}/*`];
    assert.ok(target, `${STACKS[id].alias}/* is in tsconfig.json`);
    assert.equal(path.resolve(studioDir, target[0]), path.join(path.resolve(studioDir, '..', STACKS[id].packageDir), 'src', '*'));
  }
});

test('import rules: the explainer accepts exactly what scenes could always import', () => {
  for (const spec of ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'remotion', '@remotion/three', '@remotion/google-fonts/Inter', '@stack/style', '@stack/three/look3d', '@studio/scene', 'channel-style']) {
    assert.ok(stacksMod.importAllowed('math', spec), spec);
  }
  for (const spec of ['three', '@story/scene', 'react-dom', 'react/other', 'lodash', '@stackx/y', '@studio', 'remotionx']) {
    assert.ok(!stacksMod.importAllowed('math', spec), spec);
  }
  assert.equal(stacksMod.importHint('math'), 'react, remotion, @remotion/*, @stack/*, @studio/*, channel-style');
});

test('import rules: a story file reaches the story stack through its public modules and nothing behind them', () => {
  for (const spec of ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', '@studio/scene', '@story/scene', '@story/art', '@story/kit/face', '@story/kit/hands-2']) {
    assert.ok(stacksMod.importAllowed('story', spec), spec);
  }
  for (const spec of [
    'remotion', '@remotion/three', 'three', 'channel-style', '@stack/style', '@stack/three/Stage3D', '@studio/composition', '@studio', 'react-dom', 'react/other',
    '@paper', '@story/', '@story/scene/x', '@story/art/x', '@story/kit', '@story/kit/', '@story/kit/face/x', '@story/kit/Face',
    '@story/engine/world', '@story/engine/stage', '@story/host/StoryScene', '@story/host/mount', '@story/style', '@story/fonts', '@story/clock', '@story/preview/probe', '@paperx/scene', 'lodash',
  ]) {
    assert.ok(!stacksMod.importAllowed('story', spec), spec);
  }
  assert.equal(stacksMod.importHint('story'), 'react, @studio/scene, @story/scene, @story/art, @story/kit/*');
  // Everything the rule allows of the story package is a file of the package.
  for (const f of ['scene.ts', 'art.ts', 'kit/face.ts']) assert.ok(fs.existsSync(path.join(storyDir, 'src', f)), f);
});

test('the import check holds each project file to its stack', async () => {
  const dir = path.join(root, 'projects', 'imports');
  fs.mkdirSync(path.join(dir, 'scenes'), {recursive: true});
  fs.mkdirSync(path.join(dir, 'shared'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'scenes', 's01.tsx'), "// @scene beat=0 title=\"One\"\nimport {C} from '@stack/style';\nimport * as T from 'three';\nexport default function One() {\n  return null;\n}\n");
  fs.writeFileSync(path.join(dir, 'shared', 'util.ts'), "import lodash from 'lodash';\nexport const k = 1;\n");
  const out = await importViolations(dir, ['s01']);
  assert.deepEqual(out, [
    'scenes/s01.tsx: "three" is not available to scenes: import only from react, remotion, @remotion/*, @stack/*, @studio/*, channel-style or ./ and ../shared/ files',
    'shared/util.ts: "lodash" is not available to scenes: import only from react, remotion, @remotion/*, @stack/*, @studio/*, channel-style or ./ and ../shared/ files',
  ]);

  // A story scene beside it: held to the story rule, and neither stack may import the other's files.
  fs.mkdirSync(path.join(dir, 'shared', 'story', 'art'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'shared', 'story', 'art', 'lamp.ts'), "import {defineArt} from '@story/art';\nimport {C} from '@stack/style';\nimport {k} from '../../util';\nexport const lamp = defineArt({id: 'lamp', desc: 'A lamp.', w: 1, h: 1, draw() {}});\nvoid [C, k];\n");
  fs.writeFileSync(
    path.join(dir, 'scenes', 's02.tsx'),
    "// @scene beat=1 title=\"Two\" stack=story\nimport {AbsoluteFill} from 'remotion';\nimport {World} from '@story/engine/world';\nimport {lamp} from '../shared/story/art/lamp';\nimport {k} from '../shared/util';\nexport default function Two() {\n  return null;\n}\n",
  );
  fs.writeFileSync(path.join(dir, 'scenes', 's03.tsx'), "// @scene beat=2 title=\"Three\"\nimport {lamp} from '../shared/story/art/lamp';\nimport {StoryScene} from '@story/scene';\nexport default function Three() {\n  return null;\n}\n");
  const storyRule = 'import only from react, @studio/scene, @story/scene, @story/art, @story/kit/* or ./ and ../shared/ files';
  assert.deepEqual((await importViolations(dir, ['s02', 's03'])).sort(), [
    `scenes/s02.tsx: "remotion" is not available to scenes: ${storyRule}`,
    `scenes/s02.tsx: "@story/engine/world" is not available to scenes: ${storyRule}`,
    'scenes/s02.tsx: "../shared/util" is a file of the Math stack; a Story file cannot import it',
    'scenes/s03.tsx: "../shared/story/art/lamp" is a file of the Story stack; a Math file cannot import it',
    'scenes/s03.tsx: "@story/scene" is not available to scenes: import only from react, remotion, @remotion/*, @stack/*, @studio/*, channel-style or ./ and ../shared/ files',
    `shared/story/art/lamp.ts: "@stack/style" is not available to scenes: ${storyRule}`,
    'shared/story/art/lamp.ts: "../../util" is a file of the Math stack; a Story file cannot import it',
    'shared/util.ts: "lodash" is not available to scenes: import only from react, remotion, @remotion/*, @stack/*, @studio/*, channel-style or ./ and ../shared/ files',
  ].sort());
});

test("the explainer's lint is the closed-look rules for 3D code", () => {
  const dir = path.join(here, 'fixtures', 'lint3d');
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    assert.deepEqual(stacksMod.stackLint('math')(sf, {kind: 'scene', file: `scenes/${name}`}), lint3d(sf), name);
  }
});

test("the story stack's lint is the story rules, and each stack's files see only their own lint", () => {
  assert.equal(stacksMod.stackLint('story'), lintStory);
  const parse = (name: string) => ts.createSourceFile(name, fixture(name), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const trips = parse('scene.trips.tsx');
  assert.ok(stacksMod.stackLint('story')(trips, {kind: 'scene', file: 'scenes/s02.tsx'}).length > 5);
  assert.deepEqual(stacksMod.stackLint('math')(trips, {kind: 'scene', file: 'scenes/s02.tsx'}), [], 'the 3D rules have nothing to say about a story scene');
  const lit = path.join(here, 'fixtures', 'lint3d', 'light.trips.tsx');
  const raw = ts.createSourceFile(lit, fs.readFileSync(lit, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  assert.ok(stacksMod.stackLint('math')(raw, {kind: 'scene', file: 'scenes/s01.tsx'}).length > 0);
});

test('the project tsconfig is the one it always was, with the alias of the story stack added', async () => {
  const studio = CONFIG.studioDir;
  const roots = (await import('../server/modules')).moduleRoots;
  const before = {
    extends: `${stackDir}/tsconfig.json`,
    compilerOptions: {
      baseUrl: '.',
      types: [],
      paths: {
        '@stack/*': [`${stackDir}/src/*`],
        '@story/*': [`${storyDir}/src/*`],
        '@studio/*': [`${studio}/runtime/*`],
        '*': roots.flatMap((r) => [`${r}/@types/*`, `${r}/*`]),
      },
    },
    include: ['scenes', 'shared', `${stackDir}/src/channel-style.d.ts`],
  };
  assert.deepEqual(projectTsconfig(), before);
  // Key order matters to the file on disk: a refresh must not rewrite an unchanged tsconfig.
  assert.equal(JSON.stringify(projectTsconfig()), JSON.stringify(before));
  assert.equal(buildScaffold.projectTsconfig(), JSON.stringify(before, null, 2) + '\n');
});

test('agents read the stacks the channel allows, and always the default one', () => {
  assert.deepEqual(stacksMod.stackReadDirs([]), [stackDir]);
  assert.deepEqual(stacksMod.stackReadDirs(['math']), [stackDir]);
  assert.deepEqual(stacksMod.stackReadDirs(['story']), [stackDir, storyDir], 'the default stack is always readable');
  assert.deepEqual(stacksMod.stackReadDirs(['story', 'math']), [stackDir, storyDir], 'in registry order');
  assert.deepEqual(stacksMod.stackReadDirs(), [stackDir, storyDir]);
  assert.deepEqual(stacksMod.stackDocFiles('math'), {stack: null, guide: null, project: {stack: 'STACK.md', guide: null}});
  assert.deepEqual(stacksMod.stackDocFiles('story'), {
    stack: path.join(storyDir, 'docs', 'STACK.md'),
    guide: path.join(storyDir, 'docs', 'art-guide.md'),
    project: {stack: 'STORY.md', guide: 'STORY-ART.md'},
  });
  assert.deepEqual(stacksMod.stackProjectDocNames(), ['STACK.md', 'STORY.md', 'STORY-ART.md']);
  const dir = path.join(root, 'projects', 'docs');
  fs.mkdirSync(dir, {recursive: true});
  assert.deepEqual(stacksMod.projectDocStacks(dir), ['math']);
});

test('the channel reader: every style describes an explainer channel for now', () => {
  const want = {type: 'explainer', stacks: ['math'], guidance: '', bible: {cast: '', places: '', props: '', world: ''}};
  assert.deepEqual(channelOfStyle(CONFIG.styleFile), want);
  assert.deepEqual(profileChannel(), want);
  assert.deepEqual(projectChannel(path.join(root, 'projects', 'any')), want);
  assert.equal(stacksMod.defaultStackId(), 'math');
  assert.equal(stacksMod.defaultStackId(path.join(root, 'projects', 'any')), 'math');
  assert.deepEqual(stacksMod.allowedStackIds(), ['math']);
  assert.deepEqual(stacksMod.allowedStackIds(path.join(root, 'projects', 'any')), ['math']);
});

test('the math stack document renders completely', () => {
  const doc = stackReference(CONFIG.styleFile, 'math');
  assert.ok(doc.length > 1000);
  // Code samples hold JSX `{{…}}`; placeholders are upper-case names.
  assert.doesNotMatch(doc, /\{\{[A-Z0-9_]+\}\}/, 'no placeholder is left');
  assert.equal(stackReference(CONFIG.styleFile), doc, "the explainer's is the default document");
});

/** Runs `fn` with the server's log lines captured instead of printed. */
const captured = <T,>(fn: () => T): {result: T; lines: Record<string, unknown>[]} => {
  const lines: Record<string, unknown>[] = [];
  const saved = {out: process.stdout.write, err: process.stderr.write};
  const take = (chunk: unknown) => {
    for (const l of String(chunk).split('\n').filter(Boolean)) {
      try {
        lines.push(JSON.parse(l));
      } catch {
        lines.push({raw: l});
      }
    }
    return true;
  };
  process.stdout.write = take as typeof process.stdout.write;
  process.stderr.write = take as typeof process.stderr.write;
  try {
    return {result: fn(), lines};
  } finally {
    process.stdout.write = saved.out;
    process.stderr.write = saved.err;
  }
};

type AnyStyle = Record<string, any>;
const neutralStyle = (): AnyStyle => JSON.parse(fs.readFileSync(CONFIG.styleFile, 'utf8')) as AnyStyle;
let styleCount = 0;
const writeStyle = (style: AnyStyle): string => {
  const file = path.join(root, `style-${styleCount++}.json`);
  fs.writeFileSync(file, JSON.stringify(style));
  return file;
};

test('the story stack document renders completely against a style', () => {
  const doc = stackReference(CONFIG.styleFile, 'story');
  const style = neutralStyle();
  assert.ok(doc.length > 5000);
  assert.doesNotMatch(doc, /\{\{[A-Za-z0-9_.]+\}\}/, 'no placeholder is left');
  assert.doesNotMatch(doc, /\bS\.(story|canvas)\./, 'every value it states is in the style');
  assert.ok(doc.includes(`> ${style.story.medium}`), 'it quotes the medium');
  assert.notEqual(doc, stackReference(CONFIG.styleFile, 'math'));
  assert.ok(doc.includes(`${storyDir}/src`), 'it says where the story package is');
  const fps = style.canvas.formats.landscape.fps as number;
  const rate = style.story.exposure.rate as number;
  assert.ok(doc.includes(`The video runs at ${fps} frames a second, and the world is drawn ${rate} times a second:`));
  assert.ok(doc.includes(`each drawing is held for ${fps} ÷ ${rate} frames`));
  (style.story.swatches as string[]).forEach((swatch, i) => assert.match(doc, new RegExp(`^- \`P\\.swatches\\[${i}\\]\` ${swatch} \\([a-z ]+\\)$`, 'm'), `it lists swatch ${i}`));
  assert.ok(doc.includes(`(${style.story.ink})`), 'and the ink');
  for (const budget of ['600 × 600 cm', 'at most 40 pieces per drawing (`g.piece` calls', 'at most 160 cards and at most 12 named cameras', 'at most 6 actors']) assert.ok(doc.includes(budget), budget);
  // Every rule of the story lint and every message a story scene can stop with is explained.
  for (const rule of ['story/host', 'story/no-hooks', 'story/frameless', 'story/no-nondeterminism', 'story/no-dom', 'story/no-raw-color', 'story/asset-shape', 'story/say-in-beat', 'story/lines']) {
    assert.ok(doc.includes(`\`${rule}\``), rule);
  }
  assert.ok(doc.includes('did not finish within 300 s'));
  // The example of the document is the scene the story rules accept.
  const example = /```tsx\n([\s\S]*?)```/.exec(doc)![1];
  assert.equal(example, fixture('scene.clean.tsx'));
});

test('the story stack document follows the style of the project it is written for', () => {
  const other = neutralStyle();
  other.story.exposure.rate = 8;
  other.story.swatches = ['#102030', '#405060', '#708090', '#a0b0c0', '#d0e0f0', '#ffffff'];
  other.canvas.formats.landscape.fps = 30;
  const doc = stackReference(writeStyle(other), 'story');
  assert.ok(doc.includes('The video runs at 30 frames a second, and the world is drawn 8 times a second:'));
  assert.match(doc, /^- `P\.swatches\[5\]` #ffffff \(/m);
  assert.doesNotMatch(doc, /P\.swatches\[6\]/);

  // A style whose channel has no story group: the document renders, names the tokens instead of
  // values, says that nothing can be drawn, and the gap is logged once.
  const none = neutralStyle();
  delete none.story;
  const {result, lines} = captured(() => stackReference(writeStyle(none), 'story'));
  assert.doesNotMatch(result, /\{\{[A-Z0-9_.]+\}\}/);
  assert.ok(result.includes('the world is drawn S.story.exposure.rate times a second'));
  assert.ok(result.includes("this project's style lists no swatches"));
  const warned = lines.filter((l) => l.message === 'the style lacks values the story stack document states; the document names the tokens instead');
  assert.equal(warned.length, 1);
  assert.equal(warned[0].level, 'warn');
  assert.deepEqual(warned[0].missing, ['story.swatches', 'story.exposure.rate']);

  // A style that cannot be read at all asserts nothing and still gives a document.
  const {result: blind} = captured(() => stackReference(path.join(root, 'no-such-style.json'), 'story'));
  assert.doesNotMatch(blind, /\{\{[A-Z0-9_.]+\}\}/);
  assert.ok(blind.includes('S.canvas.formats.landscape.fps'));
});

test('the story guide is the stack\'s text with the style\'s medium filled in; the math stack has none', async () => {
  const styleFile = path.join(root, 'guide.style.json');
  const style = neutralStyle();
  style.story.medium = 'cut paper: every piece cut from coloured sheets';
  fs.writeFileSync(styleFile, JSON.stringify(style));
  const guide = stackGuide('story', styleFile);
  const raw = fs.readFileSync(path.join(storyDir, 'docs', 'art-guide.md'), 'utf8');
  assert.ok(raw.includes('{{S.story.medium}}'), 'the guide quotes the medium');
  assert.equal(guide, raw.replaceAll('{{S.story.medium}}', 'cut paper: every piece cut from coloured sheets'));
  assert.doesNotMatch(guide!, /\{\{[A-Za-z0-9_.]+\}\}/, 'no placeholder is left');
  assert.equal(stackGuide('math', styleFile), null);
  // Its two examples are assets the story rules accept, each as the file it says it is.
  const samples = [...guide!.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]);
  assert.equal(samples.length, 2);
  const lint = (file: string, src: string) => lintStory(ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS), {kind: 'shared', file});
  assert.deepEqual(lint('shared/story/cast/maker.ts', samples[0]), []);
  assert.deepEqual(lint('shared/story/sets/yard.ts', samples[1]), []);
  // And they are written against the package as it is: both type-check in a project.
  const dir = path.join(root, 'projects', 'story-guide');
  for (const [rel, src] of [['shared/story/cast/maker.ts', samples[0]], ['shared/story/sets/yard.ts', samples[1]], ['tsconfig.json', buildScaffold.projectTsconfig()]]) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), {recursive: true});
    fs.writeFileSync(path.join(dir, rel), src);
  }
  fs.mkdirSync(path.join(dir, 'scenes'));
  assert.deepEqual((await checkDir(dir, {beats: null})).diagnostics, []);
});

test('a project carries the documents of the stacks its channel allows', () => {
  const docs = (dir: string) => fs.readdirSync(dir).filter((n) => n.endsWith('.md')).sort();
  const make = (id: string, channel: AnyStyle | null) => {
    const dir = path.join(root, 'projects', id);
    fs.mkdirSync(dir, {recursive: true});
    if (channel) {
      const style = neutralStyle();
      style.channel = {...style.channel, ...channel};
      fs.writeFileSync(path.join(dir, 'style.json'), JSON.stringify(style));
    }
    return dir;
  };
  // The profile's channel is explainer-only: the math document, nothing of the story stack.
  const plain = make('docs-plain', null);
  const {result: first} = captured(() => writeAgentDocs(plain, {id: 'docs-plain', name: 'Plain'}));
  assert.ok(first.includes('STACK.md') && !first.includes('STORY.md'));
  assert.ok(!docs(plain).includes('STORY.md') && !docs(plain).includes('STORY-ART.md'));

  // A storytelling channel: both stacks' documents, the story one for this style.
  const storytelling = make('docs-storytelling', {type: 'storytelling', stacks: ['story', 'math']});
  const {result: changed} = captured(() => writeAgentDocs(storytelling, {id: 'docs-storytelling', name: 'Story'}));
  for (const name of ['STACK.md', 'STORY.md', 'STORY-ART.md']) assert.ok(changed.includes(name), name);
  assert.equal(fs.readFileSync(path.join(storytelling, 'STORY.md'), 'utf8'), stackReference(path.join(storytelling, 'style.json'), 'story'));
  assert.equal(fs.readFileSync(path.join(storytelling, 'STORY-ART.md'), 'utf8'), stackGuide('story', path.join(storytelling, 'style.json')));
  assert.deepEqual(captured(() => writeAgentDocs(storytelling, {id: 'docs-storytelling', name: 'Story'})).result, [], 'a second pass changes nothing');

  // The channel stops allowing the story stack: its documents leave the project.
  const style = neutralStyle();
  fs.writeFileSync(path.join(storytelling, 'style.json'), JSON.stringify(style));
  const {result: removed} = captured(() => writeAgentDocs(storytelling, {id: 'docs-storytelling', name: 'Story'}));
  assert.ok(removed.includes('STORY.md') && removed.includes('STORY-ART.md'));
  assert.ok(!docs(storytelling).includes('STORY.md') && !docs(storytelling).includes('STORY-ART.md'));
  assert.ok(docs(storytelling).includes('STACK.md'));
});

test('the story prompt parts: three fragments whose only placeholders are style values, and the asset writer prompt', () => {
  const dir = path.join(PROMPTS_DIR, 'stacks', 'story');
  const read = (name: string) => fs.readFileSync(path.join(dir, name), 'utf8');
  // The story stack document is the package's own; no second copy lives among the prompts.
  assert.deepEqual(fs.readdirSync(dir).sort(), ['asset-writer.md', 'brief.md', 'design.md', 'writer.md']);
  for (const name of ['brief.md', 'design.md', 'writer.md']) {
    const text = read(name);
    assert.ok(text.trim().length > 400, name);
    assert.doesNotMatch(text, /\{\{(?!S\.story\.medium\}\})/, `${name} is plain text but for the medium the style states`);
    assert.doesNotMatch(text, /^#/m, `${name} brings no heading of its own`);
  }
  assert.ok(read('brief.md').trim().split('\n').length <= 15, 'the brief is short: it stands in the director prompt');
  // The writer's part is a list of rules, like the staging rules of the other stack.
  for (const line of read('writer.md').trimEnd().split('\n')) assert.match(line, /^(- |  )\S/, line);
  for (const must of ['STORY.md', 'scene={useScene()}', "s.say(actor, '<text>')", 'shared/story/']) assert.ok(read('writer.md').includes(must), must);
  for (const must of ['`lines`', '`narrator`', '`places`', '`camera3d`']) assert.ok(read('design.md').includes(must), must);

  // The asset writer prompt takes exactly these values, and renders with nothing left over.
  const prompt = read('asset-writer.md');
  const names = [...new Set([...prompt.matchAll(/\{\{([A-Za-z0-9_.]+)\}\}/g)].map((m) => m[1]))].sort();
  assert.deepEqual(names, ['ASSETS', 'CHECK_ARGS', 'EXISTING', 'LOOK', 'LOOK_RULES', 'RESUME_NOTE', 'ROLE', 'RULES', 'S.story.exposure.rate', 'S.story.medium', 'SCOPE', 'SHEET_FILES', 'SHEET_PAGES', 'STUDIO_CLI', 'THESIS', 'USAGE', 'VIDEO_TITLE', 'WORLD']);
});

test("render options: an explainer bundle renders with Remotion's defaults", () => {
  const dir = path.join(root, 'projects', 'render');
  fs.mkdirSync(path.join(dir, 'scenes'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'scenes', 's01.tsx'), '// @scene beat=0 title="One"\n');
  fs.writeFileSync(path.join(dir, 'scenes', 's02.tsx'), '// @scene beat=1 title="Two" stack=math\n');
  fs.writeFileSync(path.join(dir, 'scenes', 's03.tsx'), '// @scene beat=2\n');
  const want = {timeoutInMilliseconds: 30_000, exclusive: false};
  assert.deepEqual(stacksMod.renderOptsFor(dir, ['s01']), want);
  assert.deepEqual(stacksMod.renderOptsFor(dir, ['s01', 's02']), want);
  assert.deepEqual(stacksMod.renderOptsFor(dir, ['s03']), want, 'an invalid header counts as the default stack');
  assert.deepEqual(stacksMod.renderOptsFor(dir, ['s99']), want, 'a missing scene counts as the default stack');
  assert.deepEqual(stacksMod.renderOptsFor(dir, []), want, 'a bundle without scenes takes the default stack');
  assert.ok(!('concurrency' in stacksMod.renderOptsFor(dir, ['s01'])), 'no concurrency limit is passed');
});

test('render options: a bundle with a story scene renders one frame at a time, waits long and alone', () => {
  const dir = path.join(root, 'projects', 'render');
  fs.writeFileSync(path.join(dir, 'scenes', 's04.tsx'), '// @scene beat=3 title="Four" stack=story\n');
  const want = {concurrency: 1, timeoutInMilliseconds: 300_000, exclusive: true};
  assert.deepEqual(stacksMod.renderOptsFor(dir, ['s04']), want);
  assert.deepEqual(stacksMod.renderOptsFor(dir, ['s01', 's04', 's02']), want, 'the strictest stack of a bundle decides');
  assert.deepEqual(stacksMod.renderOptsFor(dir, ['s04', 's99']), want);
  assert.equal(stacksMod.stackOfScene(dir, 's04'), 'story');
  assert.equal(stacksMod.stackOfScene(dir, 's01'), 'math');
});

test('exclusive render calls: run directly unless a stack asks for the render slot, and never wait for themselves', async () => {
  const order: string[] = [];
  assert.equal(await stacksMod.withStackExclusive({exclusive: false}, async () => (order.push('direct'), 1)), 1);
  const nested = await stacksMod.withStackExclusive({exclusive: true}, () =>
    stacksMod.withStackExclusive({exclusive: true}, async () => (order.push('nested'), 2)),
  );
  assert.equal(nested, 2);
  assert.deepEqual(order, ['direct', 'nested']);
  await assert.rejects(stacksMod.withStackExclusive({exclusive: true}, async () => {
    throw new Error('boom');
  }), /boom/);
  assert.equal(await stacksMod.withStackExclusive({exclusive: true}, async () => 3), 3, 'a failure frees the slot');
});

test('a call already inside the render slot is known as such, however it got there', async () => {
  const tick = () => new Promise((res) => setTimeout(res, 1));
  const within = <T,>(p: Promise<T>): Promise<T> => Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error('waited for itself')), 2000))]);
  assert.equal(inExclusiveRender(), false);
  // A clip render holds the slot and takes a still of its own scene: the still must not queue behind it.
  const seen: boolean[] = [];
  const still = await within(
    exclusiveRender(async () => {
      seen.push(inExclusiveRender());
      await tick();
      seen.push(inExclusiveRender());
      return stacksMod.withStackExclusive({exclusive: true}, async () => (seen.push(inExclusiveRender()), 'still'));
    }),
  );
  assert.equal(still, 'still');
  assert.deepEqual(seen, [true, true, true], 'the mark survives awaits');
  assert.equal(inExclusiveRender(), false, 'and ends with the slot');
  // And the other way round: an exclusive still holds the slot while a queued render waits its turn.
  const order: string[] = [];
  const first = stacksMod.withStackExclusive({exclusive: true}, async () => {
    order.push('still starts');
    await tick();
    await tick();
    order.push('still ends');
  });
  const second = exclusiveRender(async () => void order.push('render'));
  const outside = inExclusiveRender();
  await within(Promise.all([first, second]));
  assert.deepEqual(order, ['still starts', 'still ends', 'render']);
  assert.equal(outside, false, 'a caller that only queued is not inside');
  // A failure inside leaves nothing marked.
  await assert.rejects(exclusiveRender(async () => {
    throw new Error('render failed');
  }), /render failed/);
  assert.equal(inExclusiveRender(), false);
  assert.equal(await within(exclusiveRender(async () => inExclusiveRender())), true);
});

test("render errors of math scenes keep Remotion's message", () => {
  const dir = path.join(root, 'projects', 'render');
  assert.equal(stacksMod.explainRenderError(dir, 's01', new Error('Timeout (30000ms) exceeded rendering the component')), 'Timeout (30000ms) exceeded rendering the component');
  assert.equal(stacksMod.explainRenderError(dir, 's01', new Error('ReferenceError: x is not defined')), 'ReferenceError: x is not defined');
  assert.equal(stacksMod.explainRenderError(dir, 's01', 'plain'), 'plain');
});

test('a story render that times out says what a timeout means for a story scene', () => {
  const dir = path.join(root, 'projects', 'render');
  const said = 'The story stage of scene s04 did not finish within 300 s. Its set has too many or too large pieces; simplify the set or split it.';
  assert.equal(stacksMod.explainRenderError(dir, 's04', new Error('Timeout (300000ms) exceeded rendering the component at frame 12')), said);
  assert.equal(stacksMod.explainRenderError(dir, 's04', 'A delayRender() "story stage s04" was called but not cleared after 298000ms. Timeout (300000ms) exceeded'), said);
  // Any other failure of a story scene is its own message: it already names the scene and the cause.
  const own = 'Story scene s04: unknown camera "nowhere" in set "workshop" (cameras: wide, two).';
  assert.equal(stacksMod.explainRenderError(dir, 's04', new Error(own)), own);
  assert.equal(stacksMod.explainRenderError(dir, 's04', new Error('Story scene s04: the fonts were not ready after 10 s.')), 'Story scene s04: the fonts were not ready after 10 s.');
});

// ---------------------------------------------------------------- a story project

const SET = `import {P, S, defineArt} from '@story/art';
import {defineSet} from '@story/scene';

const wall = defineArt({
  id: 'workshopWall',
  desc: 'The back wall.',
  w: 600,
  h: 300,
  draw(g) {
    g.piece(S.rect(-300, -300, 600, 300), P.swatches[2], {lift: 0});
  },
});
const floor = defineArt({
  id: 'workshopFloor',
  desc: 'The floor.',
  w: 600,
  h: 400,
  anchor: [0.5, 0.5],
  draw(g) {
    g.piece(S.rect(-300, -200, 600, 400), P.swatches[3], {lift: 0});
  },
});

export const workshop = defineSet({
  id: 'workshop',
  desc: 'A small workshop: a back wall, a floor, a bench on the left and a door on the right.',
  build(w) {
    w.add(wall, {x: 0, z: -3, name: 'wall', shadow: 'receive'});
    w.add(floor, {x: 0, z: 0, pitch: -90, name: 'floor', shadow: 'receive'});
  },
  marks: {bench: [-1, 0, 0], door: [1.4, 0, -0.5]},
  cams: {
    wide: {pos: [0, 1.5, 8], look: [0, 1, 0], fov: 35},
    two: {pos: [0.2, 1.4, 5], look: [0.2, 1.2, 0], fov: 28},
  },
});
`;
const VISITOR = fixture('asset.clean.ts').replaceAll('maker', 'visitor').replaceAll('Maker', 'Visitor').replace('A visitor in an apron', 'A visitor in a coat');

/** A project with one story scene written to the contract, its set and its two rigs. */
const storyProject = (id: string, scenes: Record<string, string> = {s04: fixture('scene.clean.tsx')}): string => {
  const dir = path.join(root, 'projects', id);
  const write = (rel: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), {recursive: true});
    fs.writeFileSync(path.join(dir, rel), content);
  };
  write('tsconfig.json', buildScaffold.projectTsconfig());
  for (const [scene, src] of Object.entries(scenes)) write(`scenes/${scene}.tsx`, src);
  write('shared/story/sets/workshop.ts', SET);
  write('shared/story/cast/maker.ts', fixture('asset.clean.ts'));
  write('shared/story/cast/visitor.ts', VISITOR);
  fs.mkdirSync(path.join(dir, 'shared', 'story', 'art'), {recursive: true});
  return dir;
};

test('a story scene written to the contract type-checks against the story package and passes the contract check', async () => {
  const dir = storyProject('story-check');
  const r = await checkDir(dir, {beats: null});
  assert.deepEqual(r.diagnostics, []);
  assert.equal(r.ok, true);
  // The same project with one thing wrong per file: the type check and the story rules both speak.
  fs.writeFileSync(path.join(dir, 'scenes', 's05.tsx'), fixture('scene.clean.tsx').replace("s.cam('wide', 0);", "s.cam('wide', 0);\n  s.shout(a, 'loud');").replace('beat=3', 'beat=4'));
  fs.writeFileSync(path.join(dir, 'shared', 'story', 'art', 'lamp.ts'), "import {S, defineArt} from '@story/art';\nexport const lamp = defineArt({id: 'lamp', desc: 'A lamp.', w: 20, h: 60, draw(g) {\n  g.piece(S.rect(-5, -60, 10, 60), '#ffcc00');\n}});\n");
  const bad = await checkDir(dir, {beats: null});
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.diagnostics.map((d) => [d.file, d.rule ?? 'tsc', d.line]).sort(), [
    ['scenes/s05.tsx', 'tsc', 14],
    ['shared/story/art/lamp.ts', 'story/no-raw-color', 3],
  ]);
  assert.match(bad.diagnostics.find((d) => d.file === 'scenes/s05.tsx')!.message, /Property 'shout' does not exist/);
});

test('the place rules of the math stack do not read a story scene', async () => {
  // The design sets the scene in a place the explainer would hold to its place file.
  const dir = storyProject('story-places');
  fs.mkdirSync(path.join(dir, 'design'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'design', 's04.json'), JSON.stringify({places: ['workshop']}));
  const r = await checkDir(dir, {beats: null});
  assert.deepEqual(r.diagnostics.filter((d) => d.rule === 'place-identity'), []);
  assert.deepEqual(r.diagnostics, []);
});

test('writers of story scenes are told which assets the project has and what each offers', () => {
  const dir = storyProject('story-context');
  fs.writeFileSync(path.join(dir, 'shared', 'story', 'art', 'lamp.ts'), "import {defineArt} from '@story/art';\nexport const lamp = defineArt({id: 'lamp', desc: 'A desk lamp,\\n  switched on.', w: 20, h: 60, draw() {}});\n");
  // Not assets: a helper of one, what the folder shares, a file that defines nothing, a stray name.
  fs.writeFileSync(path.join(dir, 'shared', 'story', 'art', 'lamp.bulb.ts'), 'export const BULB = 4;\n');
  fs.writeFileSync(path.join(dir, 'shared', 'story', 'art', 'util.ts'), 'export const u = 1;\n');
  fs.writeFileSync(path.join(dir, 'shared', 'story', 'art', 'empty.ts'), 'export const empty = 1;\n');
  fs.writeFileSync(path.join(dir, 'shared', 'story', 'art', 'Not-An-Id.ts'), "export const x = defineArt({id: 'x', desc: 'X.'});\n");
  assert.equal(
    stacksMod.stackWriterContext(dir, 'story'),
    [
      "Story assets of this project. Each file exports one constant with the name of the file: import {<id>} from '../shared/story/<folder>/<id>'.",
      'Sets, in shared/story/sets/<id>.ts:',
      '- workshop: A small workshop: a back wall, a floor, a bench on the left and a door on the right. | marks: bench, door | cams: wide, two',
      'Cast (rigs), in shared/story/cast/<id>.ts:',
      '- maker: A maker in an apron who faces right; the near arm lifts. The apron is a rust red, close to #b4532a. | poses: doubt, point | params: mouth, blink, look, arm, lean',
      '- visitor: A visitor in a coat who faces right; the near arm lifts. The apron is a rust red, close to #b4532a. | poses: doubt, point | params: mouth, blink, look, arm, lean',
      'Art (props and pieces), in shared/story/art/<id>.ts:',
      '- lamp: A desk lamp, switched on.',
      '',
    ].join('\n'),
  );
  assert.equal(stacksMod.stackWriterContext(dir, 'math'), '', 'the math stack has nothing to add');
  // A project without any story asset says so for every folder instead of saying nothing.
  const bare = path.join(root, 'projects', 'story-bare');
  fs.mkdirSync(bare, {recursive: true});
  assert.deepEqual(stacksMod.stackWriterContext(bare, 'story').split('\n').filter((l) => l.startsWith('- ')), ['- none yet', '- none yet', '- none yet']);
});

test('a story scene is keyed by its beat and its exposure phase, never by where it starts', () => {
  const clean = fixture('scene.clean.tsx');
  assert.equal(tierOfSources([clean], true), 'exposure');
  const dir = storyProject('story-tier', {
    s04: clean,
    // Keeping the scene object gives the scene its absolute start.
    s05: clean.replace('return <StoryScene set={workshop} direct={direct} scene={useScene()} />;', 'const scene = useScene();\n  return <StoryScene set={workshop} direct={direct} scene={scene} />;'),
    // An arrow before the scene attribute hides the host form from the reader of tiers.
    s06: clean.replace('direct={direct} scene={useScene()}', 'direct={() => {}} scene={useScene()}'),
    s07: clean.replace('set={workshop} direct={direct} scene={useScene()}', 'scene={useScene()} set={workshop} direct={() => {}}'),
  });
  // The whole story package is in the closure of the scene; none of its files asks where the scene is.
  assert.equal(sceneTier(dir, 's04'), 'exposure');
  assert.equal(sceneTier(dir, 's05'), 'absolute');
  assert.equal(sceneTier(dir, 's06'), 'absolute');
  assert.equal(sceneTier(dir, 's07'), 'exposure', 'with the scene attribute first, an empty direction written in place keeps the tier');

  // Timings on a 30 fps grid: beat 3 starts on frame 97.
  const beats = [30, 31, 36, 40].map((frames, index, all) => ({index, start: index, end: index + 0.9, text: `beat ${index}`, from: all.slice(0, index).reduce((a, b) => a + b, 0), frames}));
  const timings = {
    audio: {file: 'voice/voiceover.wav', duration: 5},
    grid: {fps: 30, total: 137},
    beats,
    words: beats.map((b) => ({text: 'word', word: 'word', beat: b.index, start: b.start, end: b.start + 0.3, matched: true, frame: 2, endFrame: 9})),
  };
  fs.mkdirSync(path.join(dir, 'voice'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'voice', 'timings.json'), JSON.stringify(timings));
  const rate = (JSON.parse(fs.readFileSync(CONFIG.styleFile, 'utf8')) as {story: {exposure: {rate: number}}}).story.exposure.rate;
  const key = timingKey(dir, 's04', 3, 30);
  assert.match(key, /^[0-9a-f]+\|phase:[0-9.]+$/);
  assert.equal(key.split('|phase:')[1], String(exposurePhase(97, 30, rate)), 'the phase is the one the stage clock takes');
  assert.match(timingKey(dir, 's05', 3, 30), /\|abs:97$/);
});

test.after(() => fs.rmSync(root, {recursive: true, force: true}));
