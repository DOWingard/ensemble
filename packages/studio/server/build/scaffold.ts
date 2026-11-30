// Project files the build relies on: folders, the generated tsconfig, brief.md, the
// agent documents (CLAUDE.md + STACK.md), scene header parsing and the build's private state in
// .studio/build/ (per-scene agent sessions, feedback for a re-plan). Everything here is idempotent.
import fs from 'node:fs';
import path from 'node:path';
import {parseSceneHeader as parseHeader, type SceneHeader} from '../../shared/sceneHeader';
import {DEFAULT_STACK, isStackId, type StackId} from '../../shared/types';
import {log} from '../log';
import {writeAgentDocs} from '../prompts';
import {projectTsconfig as projectTsconfigObject} from '../projects/scaffold';

export const BUILD_STATE_DIR = '.studio/build';

/** tsconfig.json of a project as written to disk (the one generated tsconfig, projects/scaffold.ts). */
export const projectTsconfig = (): string => JSON.stringify(projectTsconfigObject(), null, 2) + '\n';

/** Creates missing folders and generated files; refreshes CLAUDE.md/STACK.md. Never overwrites
 * tsconfig.json or brief.md once they exist. */
export const ensureProjectScaffold = (dir: string, project: {id: string; name: string; brief: string}): void => {
  for (const d of ['scenes', 'shared', 'voice', 'assets', BUILD_STATE_DIR, 'CONTEXT/tmp', 'CONTEXT/PLANS/IMPLIMENTED']) fs.mkdirSync(path.join(dir, d), {recursive: true});
  const writeOnce = (rel: string, content: string) => {
    const file = path.join(dir, rel);
    if (fs.existsSync(file)) return;
    fs.writeFileSync(file, content);
    log('info', 'build:scaffold', 'project file created', {projectId: project.id, file: rel});
  };
  writeOnce('tsconfig.json', projectTsconfig());
  writeOnce('brief.md', project.brief.trim() ? `${project.brief.trim()}\n` : '');
  writeAgentDocs(dir, project);
};

// ---------- scene files ----------

export type {SceneHeader};

/** The header of a scene file's source (shared/sceneHeader.ts); null when it is missing or invalid. */
export const parseSceneHeader = (src: string): SceneHeader | null => {
  const h = parseHeader(src);
  return h.ok ? h.header : null;
};

/** The stack the scene's design (design/<id>.json) is made for: the default stack for a design
 * that names none, null without a readable design. */
const designedStack = (dir: string, sceneId: string): StackId | null => {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(dir, 'design', `${sceneId}.json`), 'utf8');
  } catch {
    return null;
  }
  try {
    const d = JSON.parse(raw) as {stack?: unknown} | null;
    return d && isStackId(d.stack) ? d.stack : DEFAULT_STACK;
  } catch (e) {
    log('warn', 'build:scaffold', 'design unreadable; the scene file is judged without its stack', {dir, sceneId}, e);
    return null;
  }
};

/** A finished-looking scene file for `beat`: valid header with that beat, on the stack its design
 * is made for (when it has one), and a named default export. */
export const sceneFileValid = (dir: string, sceneId: string, beat: number): boolean => {
  const file = path.join(dir, 'scenes', `${sceneId}.tsx`);
  try {
    if (!fs.existsSync(file)) return false;
    const src = fs.readFileSync(file, 'utf8');
    const h = parseSceneHeader(src);
    if (!h || h.beat !== beat || !/export\s+default\s+function\s+[A-Z]\w*\s*\(/.test(src)) return false;
    const designed = designedStack(dir, sceneId);
    if (designed !== null && designed !== h.stack) {
      log('warn', 'build:scaffold', 'scene file is written on another stack than its design', {dir, sceneId, header: h.stack, design: designed});
      return false;
    }
    return true;
  } catch (e) {
    log('warn', 'build:scaffold', 'scene file unreadable', {dir, sceneId}, e);
    return false;
  }
};

/** Project-relative paths of every scene and shared source file (for agent-turn-end). */
export const sourceFiles = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (rel: string) => {
    const abs = path.join(dir, rel);
    if (!fs.existsSync(abs)) return;
    for (const e of fs.readdirSync(abs, {withFileTypes: true})) {
      const r = path.posix.join(rel, e.name);
      if (e.isDirectory()) walk(r);
      else if (/\.(tsx?|jsx?|json)$/.test(e.name)) out.push(r);
    }
  };
  walk('scenes');
  walk('shared');
  return out.sort();
};

// ---------- private build state ----------

/** One scene writer's session. `play`: the key of the stage play section its scene was written
 * from (writerStageplayBlock), absent when it was given none. */
export type SceneSession = {sessionId: string; done: boolean; attempts: number; updatedAt: string; error?: string; play?: string};
/** One writer session of the cast stage: its part of the cast, its sheet pages and its state. A
 * retry re-runs only shards that are not done. */
export type CastShardState = {
  id: string;
  pass: 'single' | 'a' | 'b';
  members: string[];
  places: string[];
  units: number;
  pages: {id: string; title: string; members: string[]; note?: string}[];
  sessionId: string;
  done: boolean;
  updatedAt: string;
  error?: string;
  costUsd?: number;
};

/** What the sound stage did for one scene. `key`: hash of everything the sounds were designed
 * from, so a scene whose inputs did not change is not designed again. `clips` and `samples`: what
 * it placed and stored. `silent`: it left the scene without sounds on purpose. */
export type SoundSceneMemo = {state: 'done' | 'failed'; key: string; clips: string[]; samples: string[]; silent: boolean; note: string; costUsd: number; at: string; error?: string};

/** designSessions: designer session per act (`act:<id>`), resumed for the act's next scene and on a
 * retry. cast: the cast writer's run. */
export type BuildMemo = {
  sessions: Record<string, SceneSession>;
  planFeedback?: string;
  designSessions?: Record<string, string>;
  /** shards: one per writer session, as planned at the start of the cast stage (absent when the
   * treatment has no cast and no places, so nothing was written). done: every shard is done. */
  cast?: {sessionId: string; done: boolean; updatedAt: string; error?: string; shards?: CastShardState[]};
  /** When the critic last looked at the cut; it is skipped on a retry that wrote no scene. */
  criticDoneAt?: string;
  /** When the continuity audit last ran; like the critic, it is skipped on a retry that wrote no scene. */
  auditDoneAt?: string;
  /** The sound stage's result per scene id. */
  sound?: Record<string, SoundSceneMemo>;
};

const memoFile = (dir: string) => path.join(dir, BUILD_STATE_DIR, 'state.json');

export const readMemo = (dir: string): BuildMemo => {
  const file = memoFile(dir);
  if (!fs.existsSync(file)) return {sessions: {}};
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8')) as BuildMemo;
    return {...m, sessions: m.sessions ?? {}};
  } catch (e) {
    log('warn', 'build:scaffold', 'build state unreadable; starting fresh', {file}, e);
    return {sessions: {}};
  }
};

/** Serialised read-modify-write of the build memo (several scene writers finish concurrently). */
let memoChain: Promise<unknown> = Promise.resolve();
export const updateMemo = (dir: string, fn: (m: BuildMemo) => void): Promise<BuildMemo> => {
  const next = memoChain.then(() => {
    const m = readMemo(dir);
    fn(m);
    fs.mkdirSync(path.dirname(memoFile(dir)), {recursive: true});
    const tmp = `${memoFile(dir)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(m, null, 2) + '\n');
    fs.renameSync(tmp, memoFile(dir));
    return m;
  });
  memoChain = next.catch((e) => log('error', 'build:scaffold', 'build state write failed', {dir}, e));
  return next;
};
