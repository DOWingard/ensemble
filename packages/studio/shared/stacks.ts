// The stack registry: every toolkit a scene can be written against, as plain data. It has no Node
// imports, so the server, the client and vite.config.ts all load it. Adding a stack means adding
// one entry here (and its package); server/stacks.ts resolves the entries against the studio's
// configuration, and every site that once named the one stack reads them from there.
//
// The scene runtime must not import this module as a value: the render root's import closure is
// part of every clip's hash, so an edit here would re-render every clip of every project. Entry
// builders resolve what the runtime needs (sceneFramed) and pass it on.

import type {Dimension, Register} from './types';

export const STACK_IDS = ['math', 'story'] as const;
export type StackId = (typeof STACK_IDS)[number];
/** Stack of a scene whose header has no `stack=` attribute. Never depends on the channel. */
export const DEFAULT_STACK: StackId = 'math';

/** What kind of channel a style is for. */
export type ChannelType = 'explainer' | 'storytelling' | 'hybrid';

/**
 * The stacks each kind of channel may use, lead stack first: the style format's own table
 * (channel-stack's style/channel.mjs), mirrored here so the client needs no import of the format;
 * a test holds the two together. The lead stack is where a scene goes when nothing (the channel's
 * guidance, the scene's own needs) says otherwise.
 */
export const STACKS_BY_TYPE: Readonly<Record<ChannelType, readonly StackId[]>> = {
  explainer: ['math'],
  storytelling: ['story', 'math'],
  hybrid: ['math', 'story'],
};

/** The stacks of a kind of channel, lead first, as a fresh array; an unknown kind reads as explainer. */
export const stacksOf = (type: unknown): StackId[] => [...(STACKS_BY_TYPE[type as ChannelType] ?? STACKS_BY_TYPE.explainer)];

/** The lead stack of a kind of channel. */
export const leadStack = (type: unknown): StackId => stacksOf(type)[0];

export type StackSpec = {
  id: StackId;
  /** UI label. */
  label: string;
  /** One line for tooltips and prompts. */
  summary: string;
  /** Directory under packages/. */
  packageDir: string;
  /** Workspace name. */
  packageName: string;
  /** Environment variable that overrides the directory. */
  envDir: string;
  /** Import alias; resolves to <dir>/src and is never re-pointed. */
  alias: `@${string}`;
  /** Prefix of this package's files in clip-hash dependency labels. */
  hashLabel: string;
  /** Source of the regular expression of module specifiers a file of this stack may import. */
  imports: string;
  /** 'frame': the runtime wraps a scene in the math stack's Frame unless frameless=true. 'none': never. */
  frame: 'frame' | 'none';
  /** Options for every Remotion call whose bundle contains a scene of this stack. */
  render: {concurrency: number | null; timeoutMs: number; exclusive: boolean};
  /** Files (relative to the package directory) a project's tsconfig includes for ambient types. */
  ambient: string[];
  /** Files (relative to the package directory) that must exist at startup. */
  required: string[];
  /** Agent documentation, relative to the package directory unless stated. */
  docs: {
    /** Stack document template. null: built by the math stack's own code path. */
    stack: string | null;
    /** Art guide, with its style placeholders filled from the project style. */
    guide: string | null;
    /** File names written into a project folder. */
    project: {stack: string; guide: string | null};
  };
  /** Project-relative directories that hold this stack's shared assets. */
  assetDirs: string[];
  /** Project-relative path prefix that marks a shared file as belonging to this stack ('' = the rest). */
  sharedPrefix: string;
  /** Preview set: Remotion entry (relative to the package directory) and composition ids. */
  preview: {entry: string; ids: string[]} | null;
};

export const STACKS: Record<StackId, StackSpec> = {
  math: {
    id: 'math',
    label: 'Math',
    summary: 'Charts, diagrams, notation and visualisations in 2D and 3D',
    packageDir: 'stack',
    packageName: 'channel-stack',
    envDir: 'STACK_DIR',
    alias: '@stack',
    hashLabel: 'stack',
    imports: '^(react(\\/jsx-runtime|\\/jsx-dev-runtime)?|remotion|@remotion\\/[a-z0-9-]+(\\/.*)?|@stack\\/.+|@studio\\/.+|channel-style)$',
    frame: 'frame',
    // Remotion's own default timeout; every math render has always run with it.
    render: {concurrency: null, timeoutMs: 30_000, exclusive: false},
    ambient: ['src/channel-style.d.ts'],
    required: ['src/lib/voice.ts', 'scripts/voice-timings.mjs'],
    docs: {stack: null, guide: null, project: {stack: 'STACK.md', guide: null}},
    assetDirs: [],
    sharedPrefix: '',
    preview: null,
  },
  story: {
    id: 'story',
    label: 'Story',
    summary: 'Scenes with cast, sets and a camera in a lit 3D world of cards, their look set by the style',
    packageDir: 'story',
    packageName: 'channel-story',
    envDir: 'STORY_DIR',
    alias: '@story',
    hashLabel: 'story',
    // A story file reaches the stack through its three public modules only: the engine behind
    // them, React's hooks, Remotion and the math stack's primitives are all out of reach.
    imports: '^(react(\\/jsx-runtime|\\/jsx-dev-runtime)?|@studio\\/scene|@story\\/scene|@story\\/art|@story\\/kit\\/[a-z0-9-]+)$',
    frame: 'none',
    // One stage draws with one WebGL context and gigabytes of card textures, and its first frames
    // draw the cards they see: one tab, a long wait, and no other render beside it in the browser.
    render: {concurrency: 1, timeoutMs: 300_000, exclusive: true},
    ambient: [],
    required: ['src/scene.ts', 'src/art.ts', 'docs/STACK.md', 'docs/art-guide.md'],
    docs: {stack: 'docs/STACK.md', guide: 'docs/art-guide.md', project: {stack: 'STORY.md', guide: 'STORY-ART.md'}},
    assetDirs: ['shared/story/art', 'shared/story/cast', 'shared/story/sets'],
    sharedPrefix: 'shared/story/',
    preview: {entry: 'src/preview/index.ts', ids: ['story-showcase', 'story-cast', 'story-mouths']},
  },
};

/** The stack documents Studio writes into a project (STACK.md, STORY.md, STORY-ART.md): generated,
 * so they are kept out of the history and out of reach of agents that do not write scenes. */
export const PROJECT_STACK_DOCS: readonly string[] = [...new Set(STACK_IDS.flatMap((id) => [STACKS[id].docs.project.stack, STACKS[id].docs.project.guide ?? []].flat()))];

/** One spoken stretch of a beat. `who` is a cast id of the treatment, or 'narrator' (no mouth moves). */
export type StoryLine = {who: string; text: string};
/** The `who` of a line nobody on screen speaks. */
export const NARRATOR = 'narrator';

/** What a scene of a stack can be staged as. A single value is fixed, not chosen. */
export const STACK_STAGING: Record<StackId, {registers: readonly Register[]; dimensions: readonly Dimension[]}> = {
  math: {registers: ['graphic', 'mathematical'], dimensions: ['2d', '3d']},
  story: {registers: ['graphic'], dimensions: ['3d']},
};

export const isStackId = (v: unknown): v is StackId => typeof v === 'string' && (STACK_IDS as readonly string[]).includes(v);

/** The value of a scene header's `stack=` attribute: absent means DEFAULT_STACK. The error text is
 * the one every header reader reports. */
export const parseStackAttr = (raw: string | undefined): {ok: true; stack: StackId} | {ok: false; error: string} => {
  if (raw === undefined) return {ok: true, stack: DEFAULT_STACK};
  if (isStackId(raw)) return {ok: true, stack: raw};
  return {ok: false, error: `@scene stack must be one of ${STACK_IDS.join(', ')}, got "${raw}"`};
};

/** Label of a stack for the UI. */
export const stackLabel = (id: StackId): string => STACKS[id].label;

/** True when the runtime wraps a scene of `stack` in the math stack's Frame. */
export const sceneFramed = (stack: StackId, frameless: boolean): boolean => !frameless && STACKS[stack].frame === 'frame';

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Vite aliases of every stack ({find: /^@stack\/(.*)$/, replacement: '<dir>/src/$1'}, …), from the
 * stack directories the caller resolved, so vite.config.ts need not load the server configuration. */
export const stackViteAliases = (dirs: Record<StackId, string>): {find: RegExp; replacement: string}[] =>
  STACK_IDS.map((id) => ({find: new RegExp(`^${escapeRe(STACKS[id].alias)}\\/(.*)$`), replacement: `${dirs[id]}/src/$1`}));
