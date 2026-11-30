// What the sound tool tests share: a private temporary folder and projects folder (set before any
// server module loads, so nothing of another test file's runs is seen), a project with a timed
// voiceover, two placed scenes and a plan, the Python engine run through the stand-in interpreter,
// a guard that fails any reach for the real render browser, and a way to call a tool as the MCP
// core does (schema first, then the handler, refusals as error payloads).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {Project, VoiceTimings} from '../../shared/types';
import {writeAudioProject} from './audio';

const FAKE_PYTHON = path.join(import.meta.dirname, '..', 'fixtures', 'sfx', 'fake-python.mjs');

/** The spoken words of the test project: [text, start, end] in seconds, in two beats (0–4 s, 4–8 s). */
export const WORDS: [string, number, number, number][] = [
  ['The', 0.5, 0.7, 0],
  ['shop', 0.75, 1.0, 0],
  ['door', 1.05, 1.3, 0],
  ['closes', 1.35, 1.8, 0],
  ['and', 3.0, 3.2, 0],
  ['then', 3.25, 3.5, 0],
  ['rain', 4.4, 4.8, 1],
  ['starts', 4.85, 5.4, 1],
];
export const FPS = 30;
export const SECONDS = 8;
export const BEATS = [0, 4];

const timingsWithWords = (): VoiceTimings => {
  const total = SECONDS * FPS;
  const from = BEATS.map((s) => Math.round(s * FPS));
  return {
    audio: {file: 'assets/voiceover.wav', duration: SECONDS},
    grid: {fps: FPS, total},
    beats: BEATS.map((s, i) => ({index: i, start: s, end: BEATS[i + 1] ?? SECONDS, text: WORDS.filter((w) => w[3] === i).map((w) => w[0]).join(' '), from: from[i], frames: (from[i + 1] ?? total) - from[i]})),
    words: WORDS.map(([text, start, end, beat]) => ({text, word: text.toLowerCase(), beat, start, end, matched: true, frame: Math.round((start - BEATS[beat]) * FPS), endFrame: Math.round((end - BEATS[beat]) * FPS)})),
  } as VoiceTimings;
};

export const sfxSandbox = async (label: string) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ensemble-${label}-`));
  const tmpRoot = path.join(root, 'tmp');
  const projectsDir = path.join(root, 'projects');
  fs.mkdirSync(tmpRoot);
  process.env.TMPDIR = tmpRoot;
  process.env.STUDIO_PROJECTS_DIR = projectsDir;
  process.env.STUDIO_AUDIO_LIBRARY_DIR = path.join(root, 'library');
  for (const k of ['STUDIO_SFX_DIR', 'STUDIO_SFX_PYTHON', 'STUDIO_PYTHON_DIR', 'STUDIO_CSOUND_DIR', 'STUDIO_TOKEN']) delete process.env[k];

  const {sfxDeps} = await import('../../server/sfx/deps');
  sfxDeps.tmpRoot = () => tmpRoot;
  const sandbox = await import('../../server/sfx/engines/sandbox');
  sandbox.sandboxDeps.bwrapBin = () => null;
  sandbox.resetSandboxProbe();
  const pageHost = await import('../../server/sfx/engines/pageHost');
  pageHost.pageDeps.browser = async () => {
    throw new Error('a test reached for the real render browser');
  };
  const engines = await import('../../server/sfx/engines/index');
  const {createPythonEngine} = await import('../../server/sfx/engines/python');
  const fakePython = (wallMs?: number) => createPythonEngine({interpreter: () => ({cmd: process.execPath, prefix: [FAKE_PYTHON], roBinds: [], version: 'python fake'}), wallMs});
  engines.registerEngine(fakePython());
  const tools = await import('../../server/sfx/tools');
  // The tools are registered where the server mounts the MCP endpoint.
  await import('../../server/mcp/server');
  const launchMod = await import('../../server/mcp/launch');
  const {ToolError} = await import('../../server/mcp/registry');
  const {validate} = await import('../../server/mcp/schema');
  const ops = await import('../../server/audio/ops');
  const {drafts} = await import('../../server/sfx/drafts');
  const {forgetVoiceLevel} = await import('../../server/sfx/levels');
  const {forgetWavsUnder} = await import('../../server/audio/wav');

  let serial = 0;
  /** A quantitative project with the words above, scenes s01 (beat 0) and s02 (beat 1), a plan
   * with one cue per scene and a scene source with a cue call of its own. */
  const makeProject = (o: {timed?: boolean; extra?: Partial<Project>} = {}) => {
    const id = `sfx-${label}-${String(serial++).padStart(3, '0')}`;
    const now = new Date().toISOString();
    const {dir} = writeAudioProject(projectsDir, id, {
      seconds: SECONDS,
      fps: FPS,
      beats: o.timed === false ? [] : BEATS,
      extra: {
        scenes: [
          {id: 's01', title: 'The shop', beat: 0, file: 'scenes/s01.tsx', origin: 'build', createdAt: now},
          {id: 's02', title: 'Rain', beat: 1, file: 'scenes/s02.tsx', origin: 'build', createdAt: now},
        ],
        timeline: {slots: [{beat: 0, sceneId: 's01'}, {beat: 1, sceneId: 's02'}]},
        ...o.extra,
      },
    });
    if (o.timed !== false) fs.writeFileSync(path.join(dir, 'voice', 'timings.json'), JSON.stringify(timingsWithWords()));
    fs.writeFileSync(
      path.join(dir, 'plan.json'),
      JSON.stringify({
        title: 'A test video',
        palette: [],
        scenes: [
          {title: 'The shop', narration: 'The shop door closes and then', intent: 'the shop closes for the night', visual: 'a shop front at dusk', cues: [{phrase: 'door closes', action: 'the door swings shut'}]},
          {title: 'Rain', narration: 'rain starts', intent: 'weather turns', visual: 'rain on the window', cues: [{phrase: 'rain', action: 'first drops hit the glass'}]},
        ],
      }),
    );
    fs.writeFileSync(path.join(dir, 'scenes', 's01.tsx'), "export const S = () => { const t = cue('shop'); return null; };\n");
    return {id, dir};
  };

  type Handle = ReturnType<typeof launchMod.openMcpLaunch>;
  const open = (projectId: string, o: {role?: 'chat' | 'soundDesigner'; sceneId?: string; window?: {from: number; to: number}; ownOnly?: boolean; ownClips?: string[]; renders?: number; clips?: number} = {}): Handle =>
    launchMod.openMcpLaunch({
      projectId,
      role: o.role ?? 'chat',
      tools: tools.SFX_TOOL_LIST.map((t) => t.name),
      scope: {sceneId: o.sceneId, window: o.window, ownOnly: o.ownOnly ?? o.role === 'soundDesigner', ownClips: o.ownClips, limits: {renders: o.renders ?? 40, clips: o.clips ?? 40}},
      trace: `${o.role ?? 'chat'}-test`,
    });

  type Called = {ok: true; result: any} | {ok: false; error: {code: string; message: string; [k: string]: unknown}};
  /** Calls a tool the way the MCP core does: input checked against its schema, refusals returned. */
  const call = async (h: Handle, name: string, args: Record<string, unknown>, signal: AbortSignal = new AbortController().signal): Promise<Called> => {
    const tool = tools.SFX_TOOL_LIST.find((t) => t.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    const problems = validate(tool.inputSchema, args);
    if (problems.length) return {ok: false, error: {code: 'invalid-input', message: problems.join('; ')}};
    try {
      return {ok: true, result: await tool.handler(args, {launch: h.launch, log: () => {}, signal})};
    } catch (e) {
      if (e instanceof ToolError) return {ok: false, error: {...e.detail, code: e.code, message: e.message}};
      throw e;
    }
  };

  /** A render request that passes the checks with the stand-in interpreter. */
  const renderArgs = (over: Record<string, unknown> = {}) => ({engine: 'python', code: 'def render():\n    return tone()\n', durationSec: 0.5, seed: 11, name: 'door thud', class: 'foley', transientMs: 40, ...over});

  /** Every file under `dir`, relative, sorted. */
  const filesUnder = (dir: string): string[] => {
    const out: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, {withFileTypes: true})) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else out.push(path.relative(dir, p));
      }
    };
    if (fs.existsSync(dir)) walk(dir);
    return out.sort();
  };

  const cleanup = async () => {
    launchMod.closeAllLaunches();
    await engines.stopEngines();
    forgetVoiceLevel();
    forgetWavsUnder(root);
    fs.rmSync(root, {recursive: true, force: true});
  };

  return {root, tmpRoot, projectsDir, sfxDeps, sandbox, engines, fakePython, tools, launchMod, ops, drafts, makeProject, open, call, renderArgs, filesUnder, cleanup};
};
