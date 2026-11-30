// The stack registry (shared/stacks.ts) resolved against the studio's configuration: where each
// stack's package lives, which stack a project file belongs to, which stacks a project may use, and
// everything derived per stack (import aliases, module folders, tsconfig paths, dependency labels,
// watched folders, folders agents may read, agent documents, import rules, lints and the options of
// every Remotion call). Code that
// once named the one stack (`@stack`, CONFIG.stackDir) asks this module instead, so registering
// another stack does not touch those sites again.
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import {parseSceneHeader} from '../shared/sceneHeader';
import {DEFAULT_STACK, STACKS, STACK_IDS, type SceneId, type StackId, type StackSpec} from '../shared/types';
import {PROJECT_STACK_DOCS, leadStack} from '../shared/stacks';
import {profileChannel, projectChannel} from './channel';
import {CONFIG} from './config';
import {lint3d} from './lint3d';
import {STORY_ASSET_DIRS, STORY_ASSET_KINDS, lintStory, storyAssetFacts, storyAssetOf, type StoryAssetFacts, type StoryAssetKind} from './lintStory';
import {log} from './log';
import {exclusiveRender, inExclusiveRender} from './render/browser';

export {parseStackAttr} from '../shared/stacks';

/** A registry entry with its package directory resolved. */
export type Stack = StackSpec & {dir: string; srcDir: string};
export type LintFinding = {rule: string; line: number; col: number; message: string};
/** The stack-specific lint of one parsed project file. Pure. */
export type StackLint = (sf: ts.SourceFile, ctx: {kind: 'scene' | 'shared'; file: string}) => LintFinding[];

// The directories are fixed at start-up (CONFIG), so the resolved entries are built once; the
// dependency scan asks for them for every file it labels.
let resolved: Map<StackId, Stack> | null = null;
const resolve = (): Map<StackId, Stack> =>
  (resolved ??= new Map(STACK_IDS.map((id) => [id, {...STACKS[id], dir: CONFIG.stackDirs[id], srcDir: path.join(CONFIG.stackDirs[id], 'src')}])));

/** Every stack, in registry order. */
export const stacks = (): Stack[] => [...resolve().values()];

export const stackOf = (id: StackId): Stack => {
  const s = resolve().get(id);
  if (!s) {
    log('error', 'stacks', 'unknown stack asked for', {stack: id, known: STACK_IDS});
    throw new Error(`unknown stack "${String(id)}" (known: ${STACK_IDS.join(', ')})`);
  }
  return s;
};

// ---------- which stack ----------

/** The stack a project file belongs to. A scene file is on the stack its header names (absent:
 * DEFAULT_STACK); a shared file under a stack's own prefix (shared/story/…) is on that stack;
 * every other file is on the stack that claims the rest of shared/. */
export const stackOfFile = (rel: string, header?: {stack: StackId} | null): StackId => {
  const norm = rel.split(path.sep).join('/');
  if (/^scenes\/[^/]+\.tsx$/.test(norm)) return header?.stack ?? DEFAULT_STACK;
  const owner = STACK_IDS.find((id) => STACKS[id].sharedPrefix && norm.startsWith(STACKS[id].sharedPrefix));
  if (owner) return owner;
  return STACK_IDS.find((id) => STACKS[id].sharedPrefix === '') ?? DEFAULT_STACK;
};

/** The stack of a scene on disk: what its header names; DEFAULT_STACK when the file is missing or
 * its header is invalid (the contract check reports that header). */
export const stackOfScene = (dir: string, sceneId: SceneId): StackId => {
  const file = path.join(dir, 'scenes', `${sceneId}.tsx`);
  let src: string;
  try {
    src = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'stacks', 'scene file unreadable; taking the default stack', {dir, sceneId, stack: DEFAULT_STACK}, e);
    return DEFAULT_STACK;
  }
  const h = parseSceneHeader(src);
  if (!h.ok) {
    log('debug', 'stacks', 'scene header invalid; taking the default stack', {dir, sceneId, error: h.error, stack: DEFAULT_STACK});
    return DEFAULT_STACK;
  }
  return h.header.stack;
};

/** The stack writers are told to use when nothing else decides: the lead stack of the channel's
 * type, of the project when one is given, else of the profile. Never used to read a header. */
export const defaultStackId = (projectDir?: string): StackId => leadStack((projectDir ? projectChannel(projectDir) : profileChannel()).type);

/** The stacks the channel's type allows, lead first: of the project's pinned style when a project
 * is given, else of the profile's style. */
export const allowedStackIds = (projectDir?: string): StackId[] => (projectDir ? projectChannel(projectDir) : profileChannel()).stacks;

/** `ids` plus the default stack, in registry order: the studio runtime and promo assets (Shorts,
 * thumbnails) are written against the default stack whatever the channel allows. */
const withDefault = (ids: readonly StackId[]): StackId[] => STACK_IDS.filter((id) => id === DEFAULT_STACK || ids.includes(id));

// ---------- bundling, type checking and hashing ----------

/** Webpack aliases: {'@stack': '<dir>/src', …}. */
export const stackAliases = (): Record<string, string> => Object.fromEntries(stacks().map((s) => [s.alias, s.srcDir]));

/** '@stack/x' -> '<dir>/src/x'; null when the specifier is no stack alias. */
export const resolveStackSpec = (spec: string): string | null => {
  for (const s of stacks()) if (spec === s.alias || spec.startsWith(`${s.alias}/`)) return path.join(s.srcDir, spec.slice(s.alias.length));
  return null;
};

/** [label, dir] of every stack package, for dependency labels that do not depend on where the
 * workspace lives ('stack:src/style/index.ts'). */
export const stackHashRoots = (): [label: string, dir: string][] => stacks().map((s) => [s.hashLabel, s.dir]);

/** <dir>/node_modules of every stack: packages a stack's sources import resolve there as well. */
export const stackModuleDirs = (): string[] => stacks().map((s) => path.join(s.dir, 'node_modules'));

/** tsconfig paths of every stack alias: {'@stack/*': ['<dir>/src/*'], …}. */
export const stackTsPaths = (): Record<string, string[]> => Object.fromEntries(stacks().map((s) => [`${s.alias}/*`, [`${s.dir}/src/*`]]));

/** Absolute ambient declaration files a project's tsconfig includes. */
export const stackTsInclude = (): string[] => stacks().flatMap((s) => s.ambient.map((f) => `${s.dir}/${f}`));

/** <dir>/src of every stack: a change there can change any clip. */
export const stackWatchDirs = (): string[] => stacks().map((s) => s.srcDir);

/** Package directories agents may read: those of `ids`, and always the default stack's. */
export const stackReadDirs = (ids: readonly StackId[] = STACK_IDS): string[] => withDefault(ids).map((id) => stackOf(id).dir);

/** [dir, label] of every stack package, for showing files outside the project by a short name. */
export const stackDisplayRoots = (): [dir: string, label: string][] => stacks().map((s) => [s.dir, s.hashLabel]);

/** `{{<envDir>}}` template variables: the package directory of every stack ({{STACK_DIR}}, …). */
export const stackTemplateVars = (): Record<string, string> => Object.fromEntries(stacks().map((s) => [s.envDir, s.dir]));

// ---------- agent documents ----------

/** Absolute source files of a stack's agent documents (null: none, or built by the math stack's own
 * code path), and the names they take in a project. */
export const stackDocFiles = (id: StackId): {stack: string | null; guide: string | null; project: {stack: string; guide: string | null}} => {
  const s = stackOf(id);
  return {stack: s.docs.stack && path.join(s.dir, s.docs.stack), guide: s.docs.guide && path.join(s.dir, s.docs.guide), project: s.docs.project};
};

/** The stacks whose documents a project carries: the allowed ones and the default stack. */
export const projectDocStacks = (projectDir: string): StackId[] => withDefault(allowedStackIds(projectDir));

/** Every file name a stack document can take in a project (generated; agents never edit them). */
export const stackProjectDocNames = (): string[] => [...PROJECT_STACK_DOCS];

// ---------- imports and lints ----------

const importRes = new Map<StackId, RegExp>();
/** True when a file of `stack` may import the package specifier `spec`. */
export const importAllowed = (stack: StackId, spec: string): boolean => {
  let re = importRes.get(stack);
  if (!re) {
    re = new RegExp(STACKS[stack].imports);
    importRes.set(stack, re);
  }
  return re.test(spec);
};

/** Splits a regular expression source at its top-level `|`. */
const alternatives = (src: string): string[] => {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') i++;
    else if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (c === '|' && depth === 0) {
      out.push(src.slice(start, i));
      start = i + 1;
    }
  }
  out.push(src.slice(start));
  return out;
};

/** The modules a file of `stack` may import, for people: read off the stack's import rule
 * ('react, remotion, @remotion/*, @stack/*, …'). */
export const importHint = (stack: StackId): string => {
  const body = STACKS[stack].imports.replace(/^\^\((.*)\)\$$/, '$1').replace(/^\^|\$$/g, '');
  return alternatives(body)
    .map((alt) => {
      let a = alt;
      // Optional suffixes (`(\/jsx-runtime|…)?`) are left out; open-ended parts read as `*`.
      for (let prev = ''; prev !== a; ) {
        prev = a;
        a = a.replace(/\((?:[^()\\]|\\.)*\)\?/g, '');
      }
      return a
        .replace(/\[[^\]]*\][+*]|\.[+*]/g, '*')
        .replace(/\\(.)/g, '$1');
    })
    .join(', ');
};

const LINTS: Record<StackId, StackLint> = {
  math: (sf) => lint3d(sf),
  story: lintStory,
};

/** The lint of a stack's files (math: the closed-look rules for 3D code; story: the rules that
 * keep a frame a pure function of its number and an asset findable by its file name). */
export const stackLint = (id: StackId): StackLint => LINTS[id];

// ---------- what a writer is told about the project ----------

const STORY_HEADINGS: Record<StoryAssetKind, string> = {sets: 'Sets', cast: 'Cast (rigs)', art: 'Art (props and pieces)'};

/** The assets of one folder of shared/story/, by id, as their files describe them. A file that
 * cannot be read or defines no asset is left out (the contract check reports its shape). */
const storyAssetsOf = (projectDir: string, kind: StoryAssetKind): StoryAssetFacts[] => {
  const dir = path.join(projectDir, STORY_ASSET_DIRS[kind]);
  let names: string[];
  try {
    names = fs.readdirSync(dir).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'stacks', 'story asset folder unreadable; writers are told it is empty', {dir}, e);
    return [];
  }
  const out: StoryAssetFacts[] = [];
  for (const name of names) {
    const rel = `${STORY_ASSET_DIRS[kind]}/${name}`;
    const own = storyAssetOf(rel);
    if (!own || own.part !== null) continue;
    try {
      const file = path.join(projectDir, rel);
      const facts = storyAssetFacts(ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS), kind);
      if (facts) out.push({...facts, id: own.id});
      else log('debug', 'stacks', 'story asset file defines no asset; left out of the writer context', {projectDir, file: rel});
    } catch (e) {
      log('warn', 'stacks', 'story asset file unreadable; left out of the writer context', {projectDir, file: rel}, e);
    }
  }
  return out;
};

const storyWriterContext = (projectDir: string): string => {
  const lines: string[] = [];
  let count = 0;
  // Sets first: a scene starts from its place.
  for (const kind of [...STORY_ASSET_KINDS].reverse()) {
    const assets = storyAssetsOf(projectDir, kind);
    count += assets.length;
    lines.push(`${STORY_HEADINGS[kind]}, in ${STORY_ASSET_DIRS[kind]}/<id>.ts:`);
    if (!assets.length) lines.push('- none yet');
    for (const a of assets) {
      const facts = [
        a.marks.length ? `marks: ${a.marks.join(', ')}` : '',
        a.cams.length ? `cams: ${a.cams.join(', ')}` : '',
        a.poses.length ? `poses: ${a.poses.join(', ')}` : '',
        a.params.length ? `params: ${a.params.join(', ')}` : '',
      ].filter(Boolean);
      lines.push(`- ${a.id}: ${a.desc || '(no description)'}${facts.length ? ` | ${facts.join(' | ')}` : ''}`);
    }
  }
  log('debug', 'stacks', 'story writer context built', {projectDir, assets: count});
  return `Story assets of this project. Each file exports one constant with the name of the file: import {<id>} from '../shared/story/<folder>/<id>'.\n${lines.join('\n')}\n`;
};

const WRITER_CONTEXT: Partial<Record<StackId, (projectDir: string) => string>> = {story: storyWriterContext};

/** What a writer of `stack` scenes is told about the project beyond its documents: for the story
 * stack the assets under shared/story/ with what each is and what it offers (a set's marks and
 * cameras, a rig's poses and parameters). '' for a stack that has nothing to add. */
export const stackWriterContext = (projectDir: string, stack: StackId): string => WRITER_CONTEXT[stack]?.(projectDir) ?? '';

// ---------- render options ----------

export type RenderOpts = {concurrency?: number; timeoutInMilliseconds: number; exclusive: boolean};

/** Options for every Remotion call on a bundle that holds `sceneIds`: the strictest of their
 * stacks (lowest concurrency limit, longest timeout, exclusive when any is). A scene whose file is
 * missing or whose header is invalid counts as the default stack, and so does a bundle with no
 * scenes. `concurrency` is absent when no stack limits it (Remotion's own default applies). */
export const renderOptsFor = (dir: string, sceneIds: readonly SceneId[]): RenderOpts => {
  const ids = [...new Set(sceneIds.map((id) => stackOfScene(dir, id)))];
  const specs = (ids.length ? ids : [DEFAULT_STACK]).map((id) => STACKS[id].render);
  const limits = specs.map((r) => r.concurrency).filter((c): c is number => c !== null);
  const opts: RenderOpts = {timeoutInMilliseconds: Math.max(...specs.map((r) => r.timeoutMs)), exclusive: specs.some((r) => r.exclusive)};
  if (limits.length) opts.concurrency = Math.min(...limits);
  return opts;
};

/** Runs `fn` in the process-wide render slot when `opts.exclusive` (a stack whose renders must not
 * share the browser with another), directly otherwise or when the caller already holds the slot
 * (a clip render that takes a still of its own scene): the slot is a plain promise chain, so
 * entering it again from inside would wait for itself forever. */
export const withStackExclusive = <T>(opts: {exclusive: boolean}, fn: () => Promise<T>): Promise<T> => {
  if (!opts.exclusive) return fn();
  if (inExclusiveRender()) {
    log('debug', 'stacks', 'already inside the render slot; running the exclusive call directly');
    return fn();
  }
  log('debug', 'stacks', 'exclusive render call waiting for the render slot');
  return exclusiveRender(fn);
};

// What a render timeout means for a stack's scene, for people. A stack without an entry shows
// Remotion's own message.
const TIMEOUT_EXPLANATIONS: Partial<Record<StackId, (sceneId: SceneId, seconds: number) => string>> = {
  // A story render waits on one thing only: the stage drawing the cards of its set.
  story: (sceneId, seconds) => `The story stage of scene ${sceneId} did not finish within ${seconds} s. Its set has too many or too large pieces; simplify the set or split it.`,
};
const REMOTION_TIMEOUT_RE = /Timeout \(\d+ms\) exceeded/;

/** The message a failed render of `sceneId` shows: Remotion's, unless the scene's stack explains
 * what a timeout means for it. */
export const explainRenderError = (dir: string, sceneId: SceneId, err: unknown): string => {
  const message = String((err as Error)?.message ?? err);
  if (!REMOTION_TIMEOUT_RE.test(message)) return message;
  const stack = stackOfScene(dir, sceneId);
  const explain = TIMEOUT_EXPLANATIONS[stack];
  if (!explain) return message;
  log('debug', 'stacks', 'render timeout explained for its stack', {dir, sceneId, stack, error: message.slice(0, 500)});
  return explain(sceneId, Math.round(STACKS[stack].render.timeoutMs / 1000));
};
