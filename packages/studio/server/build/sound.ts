// The stage that fills a video with sound effects ("Fill audio FX"): one sound-designer turn per
// scene, beside the build's own stages or on its own. Each turn gets only the sound tools, through
// a launch that may place sounds inside its scene's window and change only its own; every sound it
// keeps goes into the project's audio through the audio ops, and nothing else is left behind (the
// agent CLI keeps no transcript, drafts end with the launch, a failed or stopped turn's sounds are
// removed again). The stage never holds renders: it writes no scene source.
//
// Ambience beds follow the places of the scenes: a run of consecutive scenes in one place gets one
// bed, laid by the turn of the run's first scene, and a later run of the same place reuses that bed.
// What a scene's sounds were designed from is hashed (narration, design, bed plan, the stage play's
// moments in it; never where the scene starts, so a re-timed scene keeps its sounds), and a scene
// whose hash is unchanged and whose sounds are still in the mix is not designed again.
//
// A project voiced from a stage play gives each turn the play's moments in its scene, laid on the
// recording: the sounds the play asks for, the lines, directions, pauses, settings and transitions.
// A play that cannot be read or laid on the recording is left out; the stage goes on as without one.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {SampleId} from '../../shared/projectAudio';
import {SFX_ENGINES, SFX_TOOLS, type SfxEngineInfo, type SoundProgress} from '../../shared/sound';
import {leadStack, type BuildState, type Project, type SceneId, type ServerEvent, type VoiceTimings} from '../../shared/types';
import {runClaude, type ClaudeResult} from '../agent/claude';
import {projectChannel} from '../channel';
import {CONFIG} from '../config';
import {broadcast} from '../hub';
import {log} from '../log';
import {openMcpLaunch, type McpLaunchHandle, type McpScope, type SfxOp} from '../mcp/launch';
import {conflict} from '../projects/errors';
import {listProjects, loadProject, projectDir, readTimings, updateProject} from '../projects/store';
import {PROMPTS_DIR, renderTemplate} from '../prompts';
import {revoiceActive} from '../revoice/snapshot';
import {sfxDeps} from '../sfx/deps';
import {ENGINE_CONTRACTS, listEngines} from '../sfx/engines/index';
import {voiceLevel} from '../sfx/levels';
import {validatePlan, type Plan, type RunClaudeFn} from './plan';
import {readMemo, updateMemo, type SoundSceneMemo} from './scaffold';
import {poolChained, sceneIdForBeat} from './scenes';
import {readStageplay} from './stageplay';
import {heardOf, retimePlay, soundStageplayBlock, type SoundStageplay} from './stageplayPrompt';
import {readDesignFile, readTreatmentFile, stackOfRow} from './story';
import {beatSlots} from './timing';

/** What a build hands the stage it starts: its project, its trace id (one per build, so the stage
 * starts once however often it is asked) and the agent runner that stops with the build. */
export type BuildSoundContext = {projectId: string; dir: string; trace: string; run: RunClaudeFn};

/** Limits of one scene's turn. */
const TURN_RENDERS = 12;
const TURN_CLIPS = 8;
const TURN_TIMEOUT_MS = 12 * 60_000;
/** A failed turn is tried once more with a fresh launch. */
const ATTEMPTS = 2;
/** A bed covers a run of scenes in one place for at most this long, then a new run starts. */
const BED_MAX_SEC = 170;
const MEMO_VERSION = 1;

/** What the stage reaches outside its own module, replaceable in tests. */
export const soundDeps = {
  /** The runner of a stand-alone run (a build's run uses the build's runner). Under the test
   * runner it starts an agent only through a stand-in binary (STUDIO_CLAUDE_BIN), so a test that
   * reaches the stage without passing its own runner never spends agent usage. */
  run: ((opts) => {
    if (process.env.NODE_TEST_CONTEXT && !process.env.STUDIO_CLAUDE_BIN) {
      log('error', 'build:sound', 'no agent is started under the test runner without a stand-in binary', {label: opts.label});
      return Promise.reject(new Error('no agent is started under the test runner without a stand-in binary'));
    }
    return runClaude(opts);
  }) as RunClaudeFn,
  openMcpLaunch: (o: Parameters<typeof openMcpLaunch>[0]): McpLaunchHandle => openMcpLaunch(o),
  engines: (): Promise<SfxEngineInfo[]> => listEngines(),
  voiceLevel: (projectId: string) => voiceLevel(projectId),
  isBuilding: async (projectId: string): Promise<boolean> => (await import('./pipeline')).isBuilding(projectId),
  revoiceActive: (dir: string): boolean => revoiceActive(dir),
  postNote: async (projectId: string, text: string): Promise<void> => (await import('../agent/chat')).postNote(projectId, text, {role: 'system', origin: 'sound'}),
  broadcast: (projectId: string, event: ServerEvent): void => broadcast(projectId, event),
  timeoutMs: TURN_TIMEOUT_MS,
};

// ---------------------------------------------------------------- the scenes and their beds

/** One scene the stage may work on, in timeline order. Times are seconds on the timeline. */
export type SoundScene = {
  id: SceneId;
  beat: number;
  title: string;
  from: number;
  to: number;
  frames: number;
  narration: string;
  /** The first place the scene's design shows; null for none (and in every quantitative project). */
  place: string | null;
  story: boolean;
  /** Whether the timeline shows it (sfx_context can describe a placed scene by its id). */
  placed: boolean;
  /** What its sounds are designed from besides the narration (the design or the plan's scene). */
  basis: unknown;
  /** What is shown, for the turn's message. */
  lines: string[];
};

export type BedPlan = NonNullable<McpScope['bed']>;

/**
 * The bed of every scene: runs of consecutive scenes with the same place (cut where a run would
 * pass BED_MAX_SEC) get one bed, laid by the run's first scene over the whole run, and a later run
 * of the same place reuses the bed of the nearest earlier one. `duration`: the video's length.
 */
export const planBeds = (scenes: readonly Pick<SoundScene, 'id' | 'from' | 'to' | 'place'>[], duration: number): {plans: BedPlan[]; head: number[]; prior: (number | null)[]} => {
  const plans: BedPlan[] = [];
  const head: number[] = [];
  const prior: (number | null)[] = [];
  const runs: {place: string; first: number; last: number}[] = [];
  for (let i = 0; i < scenes.length; i++) {
    const p = scenes[i].place;
    const cur = runs.at(-1);
    if (p !== null && cur && cur.place === p && cur.last === i - 1 && scenes[i].to - scenes[cur.first].from <= BED_MAX_SEC) cur.last = i;
    else if (p !== null) runs.push({place: p, first: i, last: i});
  }
  const runOf = new Map<number, number>();
  runs.forEach((r, n) => {
    for (let i = r.first; i <= r.last; i++) runOf.set(i, n);
  });
  for (let i = 0; i < scenes.length; i++) {
    const n = runOf.get(i);
    if (n === undefined) {
      plans.push({plan: 'none'});
      head.push(i);
      prior.push(null);
      continue;
    }
    const r = runs[n];
    let before: number | null = null;
    for (let m = n - 1; m >= 0; m--) {
      if (runs[m].place === r.place) {
        before = runs[m].first;
        break;
      }
    }
    head.push(r.first);
    prior.push(i === r.first ? before : null);
    if (i === r.first) {
      const window = {from: Math.max(0, scenes[r.first].from - 0.5), to: Math.min(duration, scenes[r.last].to + 1.0)};
      plans.push({plan: 'lay', place: r.place, window, reuse: before === null ? null : {fromScene: scenes[before].id}});
    } else {
      plans.push({plan: 'covered', place: r.place, by: scenes[r.first].id});
    }
  }
  return {plans, head, prior};
};

/** Spot cues one scene may hold: more where nobody speaks, more in a story register. */
export const sceneBudget = (speechSec: number, quietSec: number, story: boolean): number => {
  const [rs, rq] = story ? [3, 6] : [2, 4];
  return Math.max(1, Math.min(8, Math.ceil((Math.max(0, speechSec) / 10) * rs + (Math.max(0, quietSec) / 10) * rq)));
};

/** Seconds of speech inside [from, to). */
const speechIn = (timings: VoiceTimings, from: number, to: number) =>
  timings.words.reduce((s, w) => (Number.isFinite(w.start) && Number.isFinite(w.end) ? s + Math.max(0, Math.min(to, w.end) - Math.max(from, w.start)) : s), 0);

const readPlan = (dir: string): Plan | null => {
  try {
    return validatePlan(JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8')), null).plan;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'build:sound', 'the plan could not be read; scenes are described without it', {dir}, e);
    return null;
  }
};

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * The scenes of the project in timeline order with what their sounds are designed from. A build
 * works on every beat (its scenes are placed only at its end); a run on its own works on the
 * placed scenes. Rejects with `no-timings` when the voiceover is not timed.
 */
export const soundScenes = async (projectId: string, origin: 'build' | 'manual' | 'revoice'): Promise<{project: Project; dir: string; timings: VoiceTimings; duration: number; scenes: SoundScene[]}> => {
  const project = await loadProject(projectId);
  const dir = projectDir(projectId);
  const timings = await readTimings(projectId);
  if (!timings || !timings.beats.length) throw Object.assign(conflict('The voiceover is not timed yet, so there is nothing to place sounds against.'), {code: 'no-timings'});
  const fps = project.fps;
  const slots = beatSlots(timings, fps);
  const last = slots.at(-1);
  const duration = Math.max(project.audio?.duration ?? 0, timings.audio.duration ?? 0, last ? (last.from + last.frames) / fps : 0);
  const channel = projectChannel(dir);
  const treatment = project.mode === 'auto' ? readTreatmentFile(dir).treatment : null;
  const plan = project.mode === 'auto' ? null : readPlan(dir);
  const scenes: SoundScene[] = [];
  for (const slot of slots) {
    const placedId = project.timeline.slots.find((s) => s.beat === slot.beat)?.sceneId ?? null;
    const id = placedId ?? (origin === 'build' ? sceneIdForBeat(slot.beat) : null);
    if (!id) continue;
    const row = treatment?.scenes[slot.beat];
    const design = treatment ? readDesignFile(dir, treatment, timings, fps, slot.beat + 1).design : null;
    const planScene = plan?.scenes[slot.beat];
    // The register follows the stack the scene is built on: a story stack in a channel that tells
    // stories; a math scene stays explanatory whatever its own register says.
    const stack = treatment ? stackOfRow(row) : leadStack(channel.type);
    const story = channel.type !== 'explainer' && stack === 'story';
    const lines: string[] = [];
    if (design) {
      lines.push(`Point: ${clip(design.point, 300)}`, `Concept: ${clip(design.concept, 400)}`);
      if (design.places?.length) lines.push(`Places on screen: ${design.places.join(', ')}`);
      const events = design.timeline.slice(0, 12).map((e) => `"${e.cue}": ${e.element} ${e.action}`);
      if (events.length) lines.push(`Timed events (on the words in quotes): ${events.join('; ')}`);
      lines.push(`Payoff: "${design.payoff.cue}": ${clip(design.payoff.what, 200)}`);
    } else if (row) {
      lines.push(`Point: ${clip(row.point, 300)}`, `Idea: ${clip(row.idea, 300)}`);
    } else if (planScene) {
      lines.push(`Intent: ${clip(planScene.intent, 300)}`, `Visual: ${clip(planScene.visual, 400)}`);
      const cues = planScene.cues.slice(0, 12).map((c) => `"${c.phrase}": ${c.action}`);
      if (cues.length) lines.push(`Timed events (on the words in quotes): ${cues.join('; ')}`);
    }
    scenes.push({
      id,
      beat: slot.beat,
      title: project.scenes.find((s) => s.id === id)?.title ?? row?.title ?? planScene?.title ?? id,
      from: slot.start,
      to: slot.start + slot.frames / fps,
      frames: slot.frames,
      narration: slot.text,
      place: design?.places?.[0] ?? null,
      story,
      placed: placedId === id,
      basis: design ?? row ?? planScene ?? null,
      lines,
    });
  }
  return {project, dir, timings, duration, scenes};
};

/** Hash of what a scene's sounds are designed from. `play`: the scene's stage play moments as
 * SoundStageplay's `key` gives them; a scene without any hashes as it always has. */
export const sceneKey = (s: Pick<SoundScene, 'id' | 'frames' | 'narration' | 'basis'>, bed: BedPlan, play?: string): string =>
  crypto.createHash('sha256').update(JSON.stringify({v: MEMO_VERSION, scene: s.id, frames: s.frames, narration: s.narration, basis: s.basis, bed, ...(play === undefined ? {} : {play})})).digest('hex');

/**
 * What each scene's turn is told of the project's stage play (by index of `scenes`), laid on the
 * voice timings; null for a project without one, and for one that cannot be read or laid on the
 * recording (logged; the stage goes on without it).
 */
export const soundStageplay = (projectId: string, dir: string, timings: VoiceTimings, scenes: readonly Pick<SoundScene, 'id' | 'beat' | 'from' | 'to'>[], trace?: string): (SoundStageplay | undefined)[] | null => {
  try {
    const play = readStageplay(dir);
    if (!play) return null;
    const timed = retimePlay(play, heardOf(timings.words), {projectId, role: 'sound', trace});
    if (!timed.aligned) {
      log('warn', 'build:sound', 'the stage play could not be laid on the recording; the sounds are designed without it', {projectId, trace, ...timed.stats});
      return null;
    }
    const lastBeat = timings.beats.length - 1;
    const blocks = scenes.map((s) => soundStageplayBlock(timed, {from: s.from, to: s.to, last: s.beat === lastBeat}, {projectId, trace, scene: s.id}));
    const rows = Object.fromEntries(scenes.map((s, i) => [s.id, blocks[i]?.rows ?? 0]));
    const asks = Object.fromEntries(scenes.map((s, i) => [s.id, blocks[i]?.asks ?? 0]));
    log('info', 'build:sound', 'the sound designer is given the stage play', {projectId, trace, scenes: scenes.length, rows, asks, matched: timed.stats.matched, words: timed.stats.words});
    scenes.forEach((s, i) => log('debug', 'build:sound', 'the stage play of a scene', {projectId, trace, scene: s.id, chars: blocks[i]?.text.length ?? 0, text: blocks[i]?.text ?? null}));
    return blocks;
  } catch (e) {
    log('warn', 'build:sound', 'the stage play could not be prepared for the sound designer; the sounds are designed without it', {projectId, trace}, e);
    return null;
  }
};

// ---------------------------------------------------------------- prompts

const readPrompt = (name: string): string => {
  const file = path.join(PROMPTS_DIR, name);
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    log('error', 'build:sound', 'a sound-designer prompt could not be read', {file}, e);
    throw new Error(`the prompt ${name} could not be read: ${(e as Error).message}`);
  }
};

/** The sound designer's system prompt: the practice brief, then how code for every engine of the
 * product must look, then, for a project voiced from a stage play, how to read the play's moments
 * and what they oblige. The same for every scene. */
export const soundDesignerPrompt = (o: {stageplay?: boolean} = {}): string => {
  const base = `${readPrompt('sound-designer.md').trimEnd()}\n\n${SFX_ENGINES.map((id) => ENGINE_CONTRACTS[id].trim()).join('\n\n')}\n`;
  return o.stageplay ? `${base}\n${readPrompt('sound-stageplay.md').trim()}\n` : base;
};

const s2 = (v: number) => v.toFixed(2);
const lufs = (v: number) => `${v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)} LUFS`;

/** The window a scene's turn may place sounds in: its slot with a little room, and its bed's. */
export const sceneWindow = (s: Pick<SoundScene, 'from' | 'to'>, bed: BedPlan, duration: number): {from: number; to: number} => {
  let from = Math.max(0, s.from - 0.25);
  let to = Math.min(duration, s.to + 1.5);
  if (bed.plan === 'lay' && bed.window) {
    from = Math.min(from, bed.window.from);
    to = Math.max(to, bed.window.to);
  }
  return {from: Math.round(from * 1000) / 1000, to: Math.round(to * 1000) / 1000};
};

/** The message of one scene's turn. `stageplay`: the play's moments in the scene (the text of
 * soundStageplayBlock), set after what the scene shows. */
export const sceneMessage = (o: {scene: SoundScene; bed: BedPlan; fps: number; voiceLufs: number | null; engines: string[]; budget: number; window: {from: number; to: number}; stageplay?: string}): string => {
  const {scene, bed} = o;
  let bedLine: string;
  if (bed.plan === 'lay' && bed.window) {
    const dur = s2(bed.window.to - bed.window.from);
    bedLine = `Bed: this scene opens a stretch in the place "${bed.place}". Lay one bed for the whole stretch: a clip from ${s2(bed.window.from)} to ${s2(bed.window.to)} s (render ${dur} s), channel "auto".`;
    if (bed.reuse) bedLine += ` The place already has a bed from scene ${bed.reuse.fromScene}: find it with sfx_list and place that same sample, trimmed to ${dur} s; if it is too short, render its code again with the same seed and the longer duration.`;
  } else if (bed.plan === 'covered') {
    bedLine = `Bed: the place "${bed.place}" already gets its bed from scene ${bed.by}'s turn. Do not add a bed.`;
  } else {
    bedLine = 'Bed: this scene is in no place. Do not add a bed.';
  }
  const lines = [`Narration: "${scene.narration}"`, ...scene.lines];
  return renderTemplate(
    readPrompt('sound-scene.md'),
    {
      SCENE_ID: scene.id,
      TITLE: scene.title.replace(/"/g, "'"),
      FROM: s2(scene.from),
      TO: s2(scene.to),
      DUR: s2(scene.to - scene.from),
      FPS: o.fps,
      REGISTER: scene.story ? 'story' : 'explanatory',
      SCENE_LINES: o.stageplay ? `${lines.join('\n')}\n\n${o.stageplay}\n` : lines.join('\n'),
      BED_LINE: bedLine,
      LVO: o.voiceLufs === null ? 'unknown (−18 LUFS is assumed)' : lufs(o.voiceLufs),
      ENGINES: o.engines.length ? o.engines.join(', ') : 'none',
      BUDGET: o.budget,
      CLIP_LIMIT: TURN_CLIPS,
      RENDER_LIMIT: TURN_RENDERS,
      WINDOW_FROM: s2(o.window.from),
      WINDOW_TO: s2(o.window.to),
      TOON_LINE: scene.story ? 'Cartoon accents are allowed on comic beats.' : 'No cartoon accents.',
      // A scene the timeline does not show yet (during a build) is read by its time range.
      CONTEXT_ARGS: scene.placed ? `{"scene": "${scene.id}"}` : `{"from": ${s2(scene.from)}, "to": ${s2(scene.to)}}`,
    },
    'sound-scene.md',
  );
};

// ---------------------------------------------------------------- runs

type Origin = 'build' | 'manual' | 'revoice';
type SoundRun = {
  projectId: string;
  dir: string;
  trace: string;
  origin: Origin;
  run: RunClaudeFn;
  controller: AbortController;
  launches: Set<McpLaunchHandle>;
  progress: SoundProgress;
  holding: boolean;
  promise: Promise<void>;
};

const runs = new Map<string, SoundRun>();
/** Projects whose run is being set up (between the checks and the run's registration). */
const starting = new Set<string>();
/** The build each project's stage was last started for. */
const startedForBuild = new Map<string, string>();

const refuse = (code: string, message: string) => Object.assign(conflict(message), {code});

/** Writes the progress (and, while the build waits for it, the build's step text) and tells the page. */
const publish = async (run: SoundRun): Promise<void> => {
  try {
    const p = await updateProject(run.projectId, (proj) => {
      const sound = Object.fromEntries(Object.entries({...run.progress, holdingBuild: run.holding || undefined}).filter(([, v]) => v !== undefined)) as SoundProgress;
      proj.build = {...proj.build, sound} as BuildState;
      if (run.holding && run.progress.state === 'running') proj.build.detail = `Adding sound effects (${run.progress.done} of ${run.progress.total}) — the scenes are rendering`;
    });
    soundDeps.broadcast(run.projectId, {type: 'build', build: p.build});
  } catch (e) {
    log('error', 'build:sound', 'the sound progress could not be written', {projectId: run.projectId, trace: run.trace, progress: run.progress}, e);
  }
};

const opCtx = (run: SoundRun) => ({by: 'agent' as const, trace: run.trace});

/** Removes clips (when they are still in the mix) and then the samples no clip plays any more.
 * Each failure is logged; what could not be removed is returned. */
const removeSounds = async (run: SoundRun, clips: readonly string[], samples: readonly string[], why: string): Promise<{clipsLeft: string[]}> => {
  const clipsLeft: string[] = [];
  if (!clips.length && !samples.length) return {clipsLeft};
  let live = new Set<string>();
  try {
    const mix = await sfxDeps.audio.readMix(run.projectId);
    live = new Set(mix.channels.flatMap((c) => c.clips.map((k) => k.id)));
  } catch (e) {
    log('error', 'build:sound', 'the mix could not be read to remove sounds; they stay', {projectId: run.projectId, trace: run.trace, why, clips: clips.length}, e);
    return {clipsLeft: [...clips]};
  }
  for (const id of clips) {
    if (!live.has(id)) continue;
    try {
      await sfxDeps.audio.removeClip(run.projectId, id, opCtx(run));
    } catch (e) {
      clipsLeft.push(id);
      log('error', 'build:sound', 'a sound could not be removed from the mix', {projectId: run.projectId, trace: run.trace, why, clip: id}, e);
    }
  }
  for (const id of new Set(samples)) {
    try {
      if (!(await sfxDeps.audio.getSample(run.projectId, id as SampleId))) continue;
      // Refused while a clip still plays it (a bed another scene reuses): it stays.
      await sfxDeps.audio.deleteSample(run.projectId, id as SampleId, opCtx(run), {clips: 'refuse'});
    } catch (e) {
      log('debug', 'build:sound', 'a sample stays: it is still played or could not be deleted', {projectId: run.projectId, trace: run.trace, why, sample: id, error: (e as Error).message});
    }
  }
  log('info', 'build:sound', 'sounds removed', {projectId: run.projectId, trace: run.trace, why, clips: clips.length - clipsLeft.length, clipsLeft: clipsLeft.length});
  return {clipsLeft};
};

const ledgerSounds = (ledger: readonly SfxOp[]) => ({
  clips: ledger.flatMap((o) => (o.op === 'place' ? [o.clip] : [])),
  samples: ledger.flatMap((o) => (o.op === 'place' || o.op === 'keep' ? [o.sample] : [])),
});

/** The report's first line ("SOUND: 3 cues"), or the first line of the reply. */
const noteOf = (text: string) => clip((text.split('\n').find((l) => /^SOUND:/.test(l.trim())) ?? text.split('\n').find((l) => l.trim()) ?? '').trim(), 300);

type Prepared = {scene: SoundScene; bed: BedPlan; key: string; window: {from: number; to: number}; budget: number; stageplay?: string};

/** One scene's turn, tried twice. Never throws. */
const runScene = async (run: SoundRun, item: Prepared, shared: {fps: number; voiceLufs: number | null; engines: string[]; system: string}): Promise<void> => {
  const {scene, bed, key, window, budget} = item;
  const signal = run.controller.signal;
  if (signal.aborted) return;
  // Sounds an earlier turn made for this scene go first (only what it placed: a sample a later
  // scene's bed reuses stays while that clip plays it).
  const before = readMemo(run.dir).sound?.[scene.id];
  let ownClips: string[] = [];
  if (before) {
    ownClips = (await removeSounds(run, before.clips, before.samples, 'scene designed again')).clipsLeft;
    await updateMemo(run.dir, (m) => {
      if (m.sound) delete m.sound[scene.id];
    }).catch((e) => log('error', 'build:sound', 'the stage record of a scene could not be cleared', {projectId: run.projectId, scene: scene.id}, e));
  }
  const prompt = sceneMessage({scene, bed, fps: shared.fps, voiceLufs: shared.voiceLufs, engines: shared.engines, budget, window, ...(item.stageplay ? {stageplay: item.stageplay} : {})});
  let lastError = '';
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    if (signal.aborted) return;
    const t0 = performance.now();
    const handle = soundDeps.openMcpLaunch({
      projectId: run.projectId,
      role: 'soundDesigner',
      tools: SFX_TOOLS,
      scope: {sceneId: scene.id, window, ownOnly: true, ownClips, bed, limits: {renders: TURN_RENDERS, clips: TURN_CLIPS}},
      trace: `${run.trace}:${scene.id}`,
    });
    run.launches.add(handle);
    let result: ClaudeResult | null = null;
    let failure: unknown = null;
    try {
      result = await run.run({
        label: `build:sound:${scene.id}`,
        cwd: run.dir,
        prompt,
        appendSystemPrompt: shared.system,
        tools: '',
        allowedTools: handle.allowedTools,
        permissionMode: 'dontAsk',
        settingSources: 'local',
        mcpServers: handle.mcpServers,
        env: handle.env,
        noSessionPersistence: true,
        model: CONFIG.soundModel,
        effort: CONFIG.soundEffort as ClaudeRunOptionsEffort,
        signal,
        timeoutMs: soundDeps.timeoutMs,
      });
      if (!result.ok) failure = new Error(result.error || 'the sound designer did not finish its turn');
    } catch (e) {
      failure = e;
    }
    // The token stops working before anything is read or tidied, so no late call lands after it.
    const ledger = [...handle.launch.ledger];
    handle.close();
    run.launches.delete(handle);
    if (failure || signal.aborted || !result) {
      const made = ledgerSounds(ledger);
      await removeSounds(run, made.clips, made.samples, signal.aborted ? 'stage stopped' : 'turn failed');
      if (signal.aborted) {
        log('info', 'build:sound', 'scene turn stopped with the stage; its sounds were removed', {projectId: run.projectId, trace: run.trace, scene: scene.id});
        return;
      }
      lastError = (failure as Error)?.message ?? String(failure);
      log('warn', 'build:sound', attempt < ATTEMPTS ? 'scene turn failed; trying once more' : 'scene turn failed again; the scene stays without sounds', {projectId: run.projectId, trace: run.trace, scene: scene.id, attempt, ms: Math.round(performance.now() - t0)}, failure);
      continue;
    }
    // What the turn left: only clips still in the mix count, and a sample it kept without placing
    // it anywhere is not left in the audio list.
    const made = ledgerSounds(ledger);
    let clips: string[] = [];
    let samples: string[] = [];
    try {
      const mix = await sfxDeps.audio.readMix(run.projectId);
      const live = new Map(mix.channels.flatMap((c) => c.clips.map((k) => [k.id, k.sample] as const)));
      const played = new Set(live.values());
      clips = made.clips.filter((id) => live.has(id));
      const unplayed = [...new Set(made.samples)].filter((id) => !played.has(id));
      if (unplayed.length) await removeSounds(run, [], unplayed, 'kept but never placed');
      samples = [...new Set(made.samples)].filter((id) => played.has(id));
    } catch (e) {
      log('error', 'build:sound', 'the mix could not be read after a scene turn; its record lists what the turn reported', {projectId: run.projectId, scene: scene.id}, e);
      clips = made.clips;
      samples = [...new Set(made.samples)];
    }
    const memo: SoundSceneMemo = {state: 'done', key, clips, samples, silent: !made.clips.length, note: noteOf(result.text), costUsd: result.costUsd ?? 0, at: new Date().toISOString()};
    await updateMemo(run.dir, (m) => {
      m.sound = {...(m.sound ?? {}), [scene.id]: memo};
    }).catch((e) => log('error', 'build:sound', 'the stage record of a scene could not be written; it is designed again next time', {projectId: run.projectId, scene: scene.id}, e));
    run.progress.done++;
    run.progress.placed += clips.length;
    if (memo.silent) run.progress.silent++;
    await publish(run);
    log('info', 'build:sound', 'scene done', {projectId: run.projectId, trace: run.trace, scene: scene.id, clips: clips.length, silent: memo.silent, attempt, ms: Math.round(performance.now() - t0), costUsd: memo.costUsd});
    return;
  }
  await updateMemo(run.dir, (m) => {
    m.sound = {...(m.sound ?? {}), [scene.id]: {state: 'failed', key, clips: [], samples: [], silent: false, note: '', costUsd: 0, at: new Date().toISOString(), error: lastError}};
  }).catch((e) => log('error', 'build:sound', 'the stage record of a failed scene could not be written', {projectId: run.projectId, scene: scene.id}, e));
  run.progress.done++;
  run.progress.failed.push(scene.id);
  await publish(run);
};

type ClaudeRunOptionsEffort = Parameters<RunClaudeFn>[0]['effort'];

const summary = (p: SoundProgress) => {
  const filled = p.total - p.silent - p.failed.length;
  const failed = p.failed.length ? `; ${p.failed.length} failed` : '';
  return `Sound effects: ${p.placed} sounds in ${filled} scene${filled === 1 ? '' : 's'}; ${p.silent} scene${p.silent === 1 ? '' : 's'} left without sounds${failed}. Ask me to change any of them, or right-click a sound.`;
};

/**
 * Starts the stage for `scenes` (default: every scene). `replace`: scenes that already have
 * sounds get new ones. Resolves with the number of scenes it will work on, once it has started;
 * rejects with a 409 and a `code` when it cannot start: `build-running`, `sound-running`,
 * `revoice-running`, `no-timings`, `no-engine`. A revoice calls it from inside its own job, so
 * neither its job nor itself refuses that call.
 */
export const startSound = async (projectId: string, o: {scenes?: SceneId[]; replace?: boolean; origin: Origin; run?: RunClaudeFn; trace?: string}): Promise<{total: number}> => {
  if (runs.has(projectId) || starting.has(projectId)) throw refuse('sound-running', 'Sound effects are already being added to this project.');
  starting.add(projectId);
  try {
    const dir = projectDir(projectId);
    if (o.origin !== 'revoice' && soundDeps.revoiceActive(dir)) throw refuse('revoice-running', 'The voiceover is being replaced; add sound effects when that has finished.');
    if (o.origin === 'manual' && (await soundDeps.isBuilding(projectId))) throw refuse('build-running', 'A build is running; its sound effects are added with it.');
    const engines = await soundDeps.engines();
    const available = engines.filter((e) => e.available).map((e) => e.id);
    if (!available.length) throw refuse('no-engine', 'No sound engine is available.');
    const {project, timings, duration, scenes} = await soundScenes(projectId, o.origin);
    const beds = planBeds(scenes, duration);
    const memo = readMemo(dir).sound ?? {};
    let live = new Set<string>();
    try {
      const mix = await sfxDeps.audio.readMix(projectId);
      live = new Set(mix.channels.flatMap((c) => c.clips.map((k) => k.id)));
    } catch (e) {
      log('warn', 'build:sound', 'the mix could not be read; every scene is designed again', {projectId}, e);
    }
    const wanted = o.scenes ? new Set(o.scenes) : null;
    const todo: number[] = [];
    const trace = o.trace ?? `sound-${crypto.randomUUID().slice(0, 8)}`;
    const play = soundStageplay(projectId, dir, timings, scenes, trace);
    const prepared = scenes.map((scene, i): Prepared => {
      const bed = beds.plans[i];
      const speech = speechIn(timings, scene.from, scene.to);
      const budget = sceneBudget(speech, scene.to - scene.from - speech, scene.story);
      const block = play?.[i];
      if (!block) return {scene, bed, key: sceneKey(scene, bed), window: sceneWindow(scene, bed, duration), budget};
      // Every sound the play asks for in the scene fits the budget, within the turn's clip limit.
      return {scene, bed, key: sceneKey(scene, bed, block.key), window: sceneWindow(scene, bed, duration), budget: Math.min(TURN_CLIPS, Math.max(budget, block.asks)), stageplay: block.text};
    });
    prepared.forEach((p, i) => {
      if (wanted && !wanted.has(p.scene.id)) return;
      const m = memo[p.scene.id];
      // Done only while its record matches and its sounds are still there (a discard or an edit in
      // the mix may have taken them away), or it was left silent on purpose.
      const done = m?.state === 'done' && m.key === p.key && (m.silent || m.clips.some((k) => live.has(k)));
      if (done && !o.replace) return;
      todo.push(i);
    });
    const run: SoundRun = {
      projectId,
      dir,
      trace,
      origin: o.origin,
      run: o.run ?? soundDeps.run,
      controller: new AbortController(),
      launches: new Set(),
      progress: {state: 'running', total: todo.length, done: 0, placed: 0, silent: 0, failed: [], startedAt: new Date().toISOString()},
      holding: false,
      promise: Promise.resolve(),
    };
    runs.set(projectId, run);
    log('info', 'build:sound', 'sound stage started', {projectId, trace, origin: o.origin, scenes: scenes.length, todo: todo.map((i) => scenes[i].id), replace: !!o.replace, engines: available, stageplay: !!play});
    run.promise = execute(run, prepared, todo, beds, {fps: project.fps, engines: available, stageplay: prepared.some((p) => p.stageplay)});
    return {total: todo.length};
  } finally {
    starting.delete(projectId);
  }
};

const execute = async (run: SoundRun, prepared: Prepared[], todo: number[], beds: ReturnType<typeof planBeds>, o: {fps: number; engines: string[]; stageplay: boolean}): Promise<void> => {
  const t0 = performance.now();
  try {
    await publish(run);
    if (todo.length) {
      let voiceLufs: number | null = null;
      try {
        voiceLufs = (await soundDeps.voiceLevel(run.projectId))?.loudnessLufs ?? null;
      } catch (e) {
        log('warn', 'build:sound', 'the voice could not be measured; −18 LUFS is assumed', {projectId: run.projectId, trace: run.trace}, e);
      }
      const shared = {fps: o.fps, voiceLufs, engines: o.engines, system: soundDesignerPrompt({stageplay: o.stageplay})};
      // A later stretch of a place waits for the turn that lays that place's first bed.
      const after = (i: number): number | null => beds.prior[i] ?? null;
      await poolChained(todo, Math.max(1, Math.min(2, CONFIG.agentConcurrency)), after, (i) => runScene(run, prepared[i], shared));
    }
    run.progress.state = run.controller.signal.aborted ? 'stopped' : 'done';
  } catch (e) {
    run.progress.state = 'failed';
    run.progress.error = (e as Error)?.message ?? String(e);
    log('error', 'build:sound', 'the sound stage failed', {projectId: run.projectId, trace: run.trace}, e);
  } finally {
    for (const l of run.launches) l.close();
    run.launches.clear();
    run.progress.finishedAt = new Date().toISOString();
    run.holding = false;
    await publish(run);
    runs.delete(run.projectId);
    log('info', 'build:sound', 'sound stage ended', {projectId: run.projectId, trace: run.trace, state: run.progress.state, total: run.progress.total, placed: run.progress.placed, silent: run.progress.silent, failed: run.progress.failed, ms: Math.round(performance.now() - t0)});
  }
  if (run.progress.state === 'done' && run.progress.total > 0) await soundDeps.postNote(run.projectId, summary(run.progress)).catch((e) => log('warn', 'build:sound', 'the chat note about the sounds could not be posted', {projectId: run.projectId}, e));
};

/** Starts the stage for a build that reached the point where sounds can be designed. Called
 * before every later stage of the build as well; it starts once per build. A stage that cannot
 * start is logged and never fails the build. */
export const startBuildSound = (build: BuildSoundContext): void => {
  if (startedForBuild.get(build.projectId) === build.trace) return;
  startedForBuild.set(build.projectId, build.trace);
  startSound(build.projectId, {origin: 'build', run: build.run, trace: `${build.trace}:sound`}).then(
    ({total}) => log('info', 'build:sound', 'sound stage runs beside the build', {projectId: build.projectId, trace: build.trace, total}),
    (e) => {
      const code = (e as {code?: string}).code;
      log(code === 'no-timings' || code === 'no-engine' || code === 'sound-running' ? 'warn' : 'error', 'build:sound', 'the sound stage did not start; the build goes on without it', {projectId: build.projectId, trace: build.trace, code}, e);
    },
  );
};

/** True while the stage works on the project. */
export const isSoundRunning = (projectId: string): boolean => runs.has(projectId) || starting.has(projectId);

/** Resolves when the stage running for the project (if any) has ended. */
export const soundSettled = async (projectId: string): Promise<void> => {
  await runs.get(projectId)?.promise;
};

/** The build's last step waits here for a stage that is still running, and says so in the build
 * state. Resolves when the stage has ended or was stopped. */
export const holdForSound = async (projectId: string): Promise<void> => {
  const run = runs.get(projectId);
  if (!run) return;
  run.holding = true;
  await publish(run);
  log('info', 'build:sound', 'the build waits for the sound stage', {projectId, trace: run.trace, done: run.progress.done, total: run.progress.total});
  await run.promise;
};

/** Stops the stage: its agents and tool calls end, the scene in progress loses its half-made
 * sounds, finished scenes keep theirs. True when a stage was running. `reason` goes to the log. */
export const cancelSound = async (projectId: string, reason: string): Promise<boolean> => {
  const run = runs.get(projectId);
  if (!run) return false;
  log('info', 'build:sound', 'stopping the sound stage', {projectId, trace: run.trace, reason, done: run.progress.done, total: run.progress.total});
  run.controller.abort(new Error(reason));
  for (const l of run.launches) l.close();
  await run.promise;
  return true;
};

/** At start-up: a stage a previous run left "running" is marked stopped. */
export const recoverInterruptedSound = async (): Promise<void> => {
  let projects: Awaited<ReturnType<typeof listProjects>>;
  try {
    projects = await listProjects();
  } catch (e) {
    log('error', 'build:sound', 'could not list projects to recover interrupted sound stages', {}, e);
    return;
  }
  for (const s of projects) {
    if (runs.has(s.id)) continue;
    try {
      const project = await loadProject(s.id);
      if (project.build.sound?.state !== 'running') continue;
      await updateProject(s.id, (p) => {
        if (!p.build.sound) return;
        const {holdingBuild: _held, ...rest} = p.build.sound;
        p.build.sound = {...rest, state: 'stopped', finishedAt: new Date().toISOString()};
      });
      log('warn', 'build:sound', 'an interrupted sound stage was marked stopped', {projectId: s.id});
    } catch (e) {
      log('error', 'build:sound', 'could not mark an interrupted sound stage stopped', {projectId: s.id}, e);
    }
  }
};
