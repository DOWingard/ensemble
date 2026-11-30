// What the Channelverse tests share: a sandbox (a profile with a style, an empty projects folder
// and a Channelverse folder, all in a temporary directory), sources of entry files, a project on
// disk, and a stand-in for the agent program.
//
// The server reads its configuration when its modules load, so a test file calls verseSandbox()
// first and imports the server modules afterwards. This module therefore imports none of them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {ClaudeResult, ClaudeRunOptions} from '../../server/agent/claude';
import type {Project} from '../../shared/types';

export type VerseSandbox = {
  root: string;
  /** The projects folder and the Channelverse folder of the profile. */
  projects: string;
  verse: string;
  style: string;
  /** Writes a file of the Channelverse folder. */
  write: (rel: string, src: string) => void;
  read: (rel: string) => string;
  exists: (rel: string) => boolean;
  remove: (rel: string) => void;
  cleanup: () => void;
};

/** Makes the sandbox and points the server configuration at it. No agent program is reachable
 * from it: a test that would start one fails instead. */
export const verseSandbox = (name: string): VerseSandbox => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  const profile = path.join(root, 'profile');
  const projects = path.join(root, 'projects');
  const verse = path.join(profile, 'verse');
  const style = path.join(profile, 'style.json');
  fs.mkdirSync(profile, {recursive: true});
  fs.mkdirSync(projects, {recursive: true});
  fs.copyFileSync(new URL('../../../stack/style/neutral.style.json', import.meta.url), style);
  process.env.STUDIO_PROFILE = 'demo';
  process.env.CHANNEL_STYLE = style;
  process.env.STUDIO_PROJECTS_DIR = projects;
  process.env.STUDIO_VERSE_DIR = verse;
  process.env.STUDIO_CLAUDE_BIN = path.join(root, 'no-agent-here');
  process.env.STUDIO_LOG_LEVEL ??= 'error';
  const abs = (rel: string) => path.join(verse, rel);
  return {
    root,
    projects,
    verse,
    style,
    write: (rel, src) => writeFile(verse, rel, src),
    read: (rel) => fs.readFileSync(abs(rel), 'utf8'),
    exists: (rel) => fs.existsSync(abs(rel)),
    remove: (rel) => fs.rmSync(abs(rel), {force: true}),
    cleanup: () => fs.rmSync(root, {recursive: true, force: true}),
  };
};

export const writeFile = (dir: string, rel: string, src: string): void => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), {recursive: true});
  fs.writeFileSync(path.join(dir, rel), src);
};

/** Source of a component file: `name` is what it exports, `note` ends up in its doc comment (so
 * two sources of one component differ), `imports` are lines placed above it. */
export const comp = (name: string, imports = '', note = ''): string => `${imports}/** ${name}. ${note} */\nexport const ${name} = (_: {x?: number; y?: number}) => null;\n`;

/** Source of a place's constants file. */
export const anchors = (constName: string, note = ''): string => `// ${note}\nexport const ${constName} = {extent: {x0: 0, x1: 1920, groundY: 900}, anchors: {door: [400, 900]}} as const;\n`;

/** The status an operation is refused with; undefined when it is not refused. */
export const statusOf = async (fn: () => unknown): Promise<number | undefined> => {
  try {
    await fn();
  } catch (e) {
    return (e as {status?: number}).status;
  }
  return undefined;
};

/**
 * A saved project on disk with the given files. It has no scene source and no recording: nothing
 * in it can be rendered, and a test never asks for its view.
 */
export const makeProject = (projects: string, id: string, files: Record<string, string> = {}, extra: Partial<Project> = {}): string => {
  const dir = path.join(projects, id);
  fs.mkdirSync(path.join(dir, '.studio'), {recursive: true});
  const now = new Date().toISOString();
  const project: Project = {
    version: 1,
    id,
    name: 'Episode one',
    createdAt: now,
    updatedAt: now,
    fps: 30,
    width: 1920,
    height: 1080,
    audio: null,
    brief: '',
    mode: 'quantitative',
    build: {state: 'done'},
    scenes: [],
    timeline: {slots: []},
    agent: {sessionId: null, sessionStartedAt: null},
    exports: {},
    savedAt: now,
    ...extra,
  };
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(project, null, 2));
  for (const [rel, src] of Object.entries(files)) writeFile(dir, rel, src);
  return dir;
};

/**
 * A stand-in for the agent program: every call is recorded, and `act` decides what the "agent"
 * does (write files into its working folder, return structured output, throw). No process is
 * started.
 */
export const fakeRun = (act: (o: ClaudeRunOptions, n: number) => Promise<Partial<ClaudeResult> | void> | Partial<ClaudeResult> | void = () => undefined) => {
  const calls: ClaudeRunOptions[] = [];
  const run = async (o: ClaudeRunOptions): Promise<ClaudeResult> => {
    calls.push(o);
    const out = (await act(o, calls.length)) ?? {};
    return {type: 'result', ok: true, text: '', sessionId: o.sessionId ?? o.resume ?? `session-${calls.length}`, durationMs: 1, costUsd: 0, ...out};
  };
  return {run, calls};
};
