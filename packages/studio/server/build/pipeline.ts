// Build pipeline: audio → transcript → scene plan → aligned timings → one generated scene per beat
// → type check → first history entry. Progress is persisted in project.build and broadcast.
//
// Quantitative projects: prepare → transcribe → plan → align → generate → check → finalize.
// Auto projects: prepare → transcribe → direct → align → design → review → cast → generate →
// check → critic → audit → finalize. `direct` writes the treatment (and the plan derived from it),
// `design` one design per scene; `review` pauses the build (state 'review') until the creator
// approves, after which the build resumes at `cast`. `audit` is the last pass: it makes recurring
// objects identical across scenes and the cuts inside each act continuous.
//
// Each stage can tell whether its outputs already exist and are valid, so a retry re-runs from the
// first stage whose outputs are missing or invalid (and every stage after it), keeping finished work.
import fs from 'node:fs';
import path from 'node:path';
import {DEFAULT_STACK, leadStack, visualsOf, type BuildStage, type BuildState, type Project, type ProjectVisuals, type SceneId, type SceneJob, type ServerEvent, type Treatment, type VoiceTimings} from '../../shared/types';
import {runClaude, terminateClaudeIn} from '../agent/claude';
import {postNote} from '../agent/chat';
import {checkProject, type Diagnostic} from '../check';
import {terminateChildrenIn} from '../children';
import {CONFIG} from '../config';
import {bus} from '../events';
import {briefOf, projectChannel} from '../channel';
import {ensureHistory, record} from '../history';
import {broadcast} from '../hub';
import {log, traceId} from '../log';
import {resolveKeywords} from '../keywords';
import {normalizeAudio, probeDuration} from '../media';
import {refuseVerse} from '../projects/errors';
import {adoptBuild, listProjects, loadProject, projectDir, syncScenesFromDisk, updateProject} from '../projects/store';
import {houseRulesBlock, sharedUiTemplate} from '../prompts';
import {fillLook} from '../prompts/look';
import {allowedStackIds} from '../stacks';
import {styleFileOf} from '../style';
import {renderAhead, setSceneStatus} from '../render/queue';
import {assetsChanged} from '../verse/assets';
import {pinVerse, pinnedVerse} from '../verse/pin';
import {addStageplayCast} from './stageplayCast';
import {inventoryBlock} from '../verse/inventory';
import {formatTranscript, type WhisperJson} from './text';
import {align, AlignmentError, readWhisper, TIMINGS_JSON, transcribe, VOICEOVER_WAV, WHISPER_JSON} from './audio';
import {runAudit} from './audit';
import {buildCast, castComplete} from './cast';
import {checkCuePhrases} from './cues';
import {MAX_FIXES, runCritic} from './critic';
import {designAct, designStageplay, handoverWarnings, type DesignJobContext} from './design';
import {runDirector} from './direct';
import {broadcastReview} from './review';
import {DESIGN_DIR, readTreatmentFile, renderTreatmentScriptMd, sceneIdOf, stackOfRow, storyProblems, TREATMENT_JSON, writeJsonFile} from './story';
import {checkStoryLines} from './storyLines';
import {MIN_MATCH_RATE, renderPaletteTs, renderScriptMd, runPlanner, validatePlan, type Plan, type RunClaudeFn} from './plan';
import {BUILD_STATE_DIR, ensureProjectScaffold, readMemo, sourceFiles, updateMemo} from './scaffold';
import {pool, repairScene, sceneIdForBeat, sceneStands, writeRuns, writeScene, writerStageplay, type SceneJobContext} from './scenes';
import {cancelSound, holdForSound, isSoundRunning, startBuildSound} from './sound';
import {timingsMatchRate} from './timing';

const STAGES = ['prepare', 'transcribe', 'plan', 'align', 'generate', 'check', 'finalize'] as const satisfies readonly BuildStage[];
const AUTO_STAGES = ['prepare', 'transcribe', 'direct', 'align', 'design', 'review', 'cast', 'generate', 'check', 'critic', 'audit', 'finalize'] as const satisfies readonly BuildStage[];
type Stage = (typeof STAGES)[number] | (typeof AUTO_STAGES)[number];
const stagesOf = (project: Project): readonly Stage[] => (project.mode === 'auto' ? AUTO_STAGES : STAGES);

/** Thrown by the review gate: the build stops without failing and waits for approval. */
/** Thrown inside a build that was told to stop (its project is being discarded). */
class BuildCancelled extends Error {
  constructor() {
    super('the build was cancelled');
    this.name = 'BuildCancelled';
  }
}

class PausedForReview extends Error {
  constructor() {
    super('waiting for review');
  }
}

/** Builds in flight in this process, by project id. */
const running = new Map<string, Promise<void>>();
/** Builds told to stop (see cancelBuild). */
const cancelled = new Set<string>();

type Ctx = {
  projectId: string;
  dir: string;
  trace: string;
  run: RunClaudeFn;
  /** Set once an agent may edit files; guarantees a matching 'agent-turn-end'. */
  turnStarted: boolean;
  turnEnded: boolean;
  /** Re-plan happened in this run: every scene is regenerated. */
  freshScenes: boolean;
  /** Some scene was (re)written in this run (the critic looks at the cut again). */
  scenesWritten: boolean;
  costUsd: number;
  /** The audio and the transcript, when they were started before their stages. */
  ahead?: Ahead;
};

/**
 * The work of the first two stages, started as the build starts instead of when its stages are
 * reached: converting the recording and transcribing it need nothing of what happens before them,
 * and the transcription is the longest step of a build that waits for no agent. The stages wait
 * for this work and report it as their own.
 */
type Ahead = {
  /** The length of the voiceover in seconds once it is converted; null when the audio stood. */
  audio: Promise<number> | null;
  /** True while the recording is being converted. */
  converting: boolean;
  transcript: Promise<void>;
  /** How far the transcription is (0 to 1), and where its progress goes once its stage shows it. */
  fraction: number;
  report: ((fraction: number) => void) | null;
  /** The transcription has ended, well or not. */
  done: boolean;
  /** Stops a transcription that is still running. */
  stop: AbortController;
  /** Resolves when nothing of this work is running any more; never rejects. */
  settled: Promise<void>;
};

const now = () => new Date().toISOString();

const send = (projectId: string, event: ServerEvent) => {
  try {
    broadcast(projectId, event);
  } catch (e) {
    log('warn', 'build', 'broadcast failed', {projectId, event: event.type}, e);
  }
};

/** Merges a patch into project.build (undefined clears a field) and broadcasts it. */
const setBuild = async (projectId: string, patch: Partial<BuildState>): Promise<Project> => {
  const p = await updateProject(projectId, (proj) => {
    proj.build = Object.fromEntries(Object.entries({...proj.build, ...patch}).filter(([, v]) => v !== undefined)) as BuildState;
  });
  send(projectId, {type: 'build', build: p.build});
  return p;
};

const stageStart = async (ctx: Ctx, stage: Stage, detail: string) => {
  log('info', 'build', 'stage started', {projectId: ctx.projectId, trace: ctx.trace, stage});
  await setBuild(ctx.projectId, {stage, detail, progress: undefined});
};

const turnStart = (ctx: Ctx) => {
  if (ctx.turnStarted) return;
  ctx.turnStarted = true;
  bus.emitEvent('agent-turn-start', {projectId: ctx.projectId, label: 'build'});
  log('info', 'build', 'agent turn started (renders held)', {projectId: ctx.projectId, trace: ctx.trace});
};

const turnEnd = (ctx: Ctx, ok: boolean) => {
  if (!ctx.turnStarted || ctx.turnEnded) return;
  ctx.turnEnded = true;
  let touched: string[] = [];
  try {
    touched = sourceFiles(ctx.dir);
  } catch (e) {
    log('warn', 'build', 'could not list source files for agent-turn-end', {projectId: ctx.projectId}, e);
  }
  bus.emitEvent('agent-turn-end', {projectId: ctx.projectId, label: 'build', touched, ok});
  log('info', 'build', 'agent turn ended', {projectId: ctx.projectId, trace: ctx.trace, ok, touched: touched.length});
};

// ---------- validity of stage outputs (for retries) ----------

const readJson = <T>(file: string): T | null => {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch (e) {
    log('warn', 'build', 'JSON file unreadable', {file}, e);
    return null;
  }
};
const mtime = (file: string) => (fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0);

const readPlan = (dir: string): Plan | null => {
  const raw = readJson<unknown>(path.join(dir, 'plan.json'));
  return raw ? validatePlan(raw, null).plan : null;
};
const readTimingsFile = (dir: string): VoiceTimings | null => readJson<VoiceTimings>(path.join(dir, TIMINGS_JSON));

/** The creator's notes plus the `<keyword>` blocks of any /keywords they use. What a keyword says
 * about the look is filled from the project's style. */
const briefWithKeywords = (projectId: string, dir: string, brief: string): string => {
  // A keyword bound to stacks speaks only to a project whose channel has all of them.
  const k = resolveKeywords(brief, 'notes', {projectId, source: 'build'}, projectChannel(dir).stacks);
  if (k.unknown.length) log('warn', 'build', 'unknown keywords in the notes stay plain text', {projectId, unknown: k.unknown});
  return k.blocks ? `${brief.trim()}\n\n${fillLook(k.blocks, styleFileOf(dir), 'keywords')}` : brief;
};

const readTreatment = (dir: string) => readTreatmentFile(dir).treatment;

/** How many scenes of the treatment each stack holds, for the build's summary; null without one. */
const scenesByStack = (dir: string): Record<string, number> | null => {
  try {
    const t = readTreatment(dir);
    if (!t) return null;
    const out: Record<string, number> = {};
    for (const row of t.scenes) out[stackOfRow(row)] = (out[stackOfRow(row)] ?? 0) + 1;
    return out;
  } catch (e) {
    log('warn', 'build', 'treatment unreadable for the build summary', {dir}, e);
    return null;
  }
};

const stageValid = (stage: Stage, dir: string, project: Project): boolean => {
  switch (stage) {
    case 'direct':
      return readTreatment(dir) !== null && readPlan(dir) !== null && fs.existsSync(path.join(dir, 'SCRIPT.md')) && !readMemo(dir).planFeedback;
    case 'design': {
      const t = readTimingsFile(dir);
      const plan = readPlan(dir);
      const {problems, treatment} = storyProblems(dir, t, project.fps, plan?.scenes.map((s) => s.narration));
      return !!treatment && !problems.some((p) => p.severity === 'error');
    }
    case 'review':
      return !!project.build.approvedAt;
    case 'cast': {
      const {treatment, designs} = storyProblems(dir, readTimingsFile(dir), project.fps, readPlan(dir)?.scenes.map((s) => s.narration));
      return !!treatment && castComplete(dir, treatment, designs);
    }
    case 'audit':
    case 'critic':
      return false; // decided inside the stage (it is skipped when the cut has not changed)
    case 'prepare': {
      const wav = path.join(dir, VOICEOVER_WAV);
      return !!project.audio && project.audio.duration > 0 && fs.existsSync(wav) && fs.statSync(wav).size > 1024 && fs.existsSync(path.join(dir, 'brief.md'));
    }
    case 'transcribe':
      return readWhisper(path.join(dir, WHISPER_JSON)) !== null;
    case 'plan':
      return readPlan(dir) !== null && fs.existsSync(path.join(dir, 'SCRIPT.md')) && !readMemo(dir).planFeedback;
    case 'align': {
      const plan = readPlan(dir);
      const t = readTimingsFile(dir);
      return (
        !!plan &&
        !!t &&
        Array.isArray(t.beats) &&
        Array.isArray(t.words) &&
        t.beats.length === plan.scenes.length &&
        t.words.length > 0 &&
        timingsMatchRate(t) >= MIN_MATCH_RATE &&
        mtime(path.join(dir, TIMINGS_JSON)) >= mtime(path.join(dir, 'SCRIPT.md'))
      );
    }
    case 'generate': {
      const plan = readPlan(dir);
      if (!plan) return false;
      const memo = readMemo(dir);
      const timings = readTimingsFile(dir);
      const treatment = project.mode === 'auto' ? readTreatmentFile(dir, null, plan.scenes.map((s) => s.narration)).treatment : null;
      const play = timings ? writerStageplay({projectId: project.id, dir, timings, fps: project.fps, treatment, created: project.build.stageplay?.created, quiet: true}) : null;
      return plan.scenes.every((_, i) => sceneStands(dir, i, memo.sessions[sceneIdForBeat(i)], play?.[i]));
    }
    case 'check':
    case 'finalize':
      return false; // cheap, and they depend on everything before them: always run
  }
};

// ---------- stages ----------

/** The build's 48 kHz mono voiceover, converted from the recording where it is not there yet,
 * and its length in seconds. `onConvert` is told before a conversion starts. */
const ensureVoiceover = async (dir: string, project: Project, onConvert?: () => Promise<unknown> | void): Promise<number> => {
  const wav = path.join(dir, VOICEOVER_WAV);
  if (!fs.existsSync(wav) || fs.statSync(wav).size <= 1024) {
    const original = project.audio?.original ? path.join(dir, project.audio.original) : findOriginal(dir);
    if (!original || !fs.existsSync(original)) throw new Error('No audio in the project (assets/original.* is missing); create the project again with a recording.');
    await onConvert?.();
    await normalizeAudio(original, wav);
  }
  const duration = await probeDuration(wav);
  if (!(duration > 0.5)) throw new Error(`The recording is too short to build a video (${duration.toFixed(2)} s).`);
  return duration;
};

/**
 * Starts what the prepare and transcribe stages of this run will need, for the stages to wait
 * for: the conversion of the recording where `prepare` has to run, and the transcription. Null
 * when both stages stand and nothing is to do. A failure is kept for the stage it belongs to,
 * which fails the build with it as it would have on its own.
 */
const startAhead = (ctx: Ctx, project: Project): Ahead | null => {
  const convert = !stageValid('prepare', ctx.dir, project);
  if (!convert && stageValid('transcribe', ctx.dir, project)) return null;
  const t0 = performance.now();
  const context = {projectId: ctx.projectId, trace: ctx.trace};
  const stop = new AbortController();
  let audioFailed = false;
  const ahead: Ahead = {audio: null, converting: false, transcript: Promise.resolve(), fraction: 0, report: null, done: false, stop, settled: Promise.resolve()};
  const audio = convert
    ? ensureVoiceover(ctx.dir, project, () => {
        ahead.converting = true;
      }).finally(() => {
        ahead.converting = false;
      })
    : null;
  const transcript = (audio ?? Promise.resolve(project.audio?.duration ?? 0)).then(async (duration) => {
    // A build that was cancelled or has ended meanwhile starts no Whisper.
    if (cancelled.has(ctx.projectId) || stop.signal.aborted) throw new BuildCancelled();
    await transcribe(
      ctx.projectId,
      ctx.dir,
      duration,
      (fraction) => {
        ahead.fraction = fraction;
        ahead.report?.(fraction);
      },
      undefined,
      stop.signal,
    );
  });
  ahead.audio = audio;
  ahead.transcript = transcript;
  ahead.settled = Promise.allSettled([audio, transcript]).then(() => undefined);
  audio?.then(
    (duration) => log('info', 'build:prepare', 'voiceover ready before its stage', {...context, duration, ms: Math.round(performance.now() - t0)}),
    (e) => {
      audioFailed = true;
      log('warn', 'build:prepare', 'preparing the audio before its stage failed; the prepare stage reports it', context, e);
    },
  );
  transcript.then(
    () => {
      ahead.done = true;
      log('info', 'build:transcribe', 'transcript ready before or during its stage', {...context, ms: Math.round(performance.now() - t0)});
    },
    (e) => {
      ahead.done = true;
      if (audioFailed) return;
      if (stop.signal.aborted || cancelled.has(ctx.projectId)) log('info', 'build:transcribe', 'transcription started before its stage was stopped with the build', {...context, ms: Math.round(performance.now() - t0)});
      else log('warn', 'build:transcribe', 'transcription started before its stage failed; the transcribe stage reports it', {...context, ms: Math.round(performance.now() - t0)}, e);
    },
  );
  log('info', 'build', 'audio and transcript started beside the steps before their stages', {...context, convert});
  return ahead;
};

const prepare = async (ctx: Ctx) => {
  await stageStart(ctx, 'prepare', 'Preparing the audio');
  let project = await loadProject(ctx.projectId);
  const converting = () => setBuild(ctx.projectId, {detail: 'Converting the recording to 48 kHz mono'});
  let duration: number;
  if (ctx.ahead?.audio) {
    if (ctx.ahead.converting) await converting();
    duration = await ctx.ahead.audio;
  } else duration = await ensureVoiceover(ctx.dir, project, converting);
  project = await updateProject(ctx.projectId, (p) => {
    p.audio = {file: VOICEOVER_WAV, original: p.audio?.original ?? path.relative(ctx.dir, findOriginal(ctx.dir) ?? path.join(ctx.dir, VOICEOVER_WAV)), duration};
  });
  ensureProjectScaffold(ctx.dir, project);
  const brief = path.join(ctx.dir, 'brief.md');
  if (!fs.existsSync(brief)) fs.writeFileSync(brief, project.brief.trim() ? `${project.brief.trim()}\n` : '');
  await ensureHistory(ctx.dir);
  log('info', 'build:prepare', 'audio ready', {projectId: ctx.projectId, duration});
};

const findOriginal = (dir: string): string | null => {
  const assets = path.join(dir, 'assets');
  if (!fs.existsSync(assets)) return null;
  const f = fs.readdirSync(assets).find((n) => /^original\./.test(n));
  return f ? path.join(assets, f) : null;
};

const transcribeStage = async (ctx: Ctx) => {
  await stageStart(ctx, 'transcribe', `Transcribing the voiceover (Whisper ${CONFIG.whisperModel})`);
  const report = (fraction: number) => {
    const pct = Math.round(fraction * 100);
    setBuild(ctx.projectId, {detail: `Transcribing the voiceover · ${pct}%`, progress: {done: pct, total: 100}}).catch((e) =>
      log('warn', 'build:transcribe', 'progress update failed', {projectId: ctx.projectId}, e),
    );
  };
  const ahead = ctx.ahead;
  if (ahead) {
    // Already running, or finished: the stage shows how far it is and ends when it does.
    if (!ahead.done && ahead.fraction > 0) report(ahead.fraction);
    ahead.report = report;
    try {
      await ahead.transcript;
    } finally {
      ahead.report = null;
    }
    return;
  }
  const project = await loadProject(ctx.projectId);
  await transcribe(ctx.projectId, ctx.dir, project.audio?.duration ?? 0, report);
};

/** The Channelverse section of the planner's prompt, from the build's pin: the planner draws
 * everything itself, so it only learns how the shared things it may describe look. */
export const plannerVerse = (o: {projectId: string; dir: string}, whisper: WhisperJson, brief: string, visuals: ProjectVisuals): string => {
  const pin = pinnedVerse(o.dir);
  if (!pin) log('warn', 'build:plan', 'the build has no pinned Channelverse; the planner is told nothing about it', {projectId: o.projectId});
  const channel = projectChannel(o.dir, {strict: true});
  return inventoryBlock(pin, {allowed: channel.stacks, visuals: channel.stacks.includes('math') ? visuals : null, script: `${brief}\n${formatTranscript(whisper)}`, role: 'planner'});
};

const planStage = async (ctx: Ctx) => {
  await stageStart(ctx, 'plan', 'Planning the scenes from the transcript');
  const project = await loadProject(ctx.projectId);
  const whisper = readWhisper(path.join(ctx.dir, WHISPER_JSON));
  if (!whisper) throw new Error('The transcript is missing; retry to transcribe again.');
  const memo = readMemo(ctx.dir);
  const brief = briefWithKeywords(ctx.projectId, ctx.dir, project.brief);
  const out = await runPlanner({
    projectId: ctx.projectId,
    dir: ctx.dir,
    whisper,
    brief,
    durationSec: project.audio?.duration ?? 0,
    feedback: memo.planFeedback,
    verse: plannerVerse(ctx, whisper, brief, visualsOf(project)),
    run: ctx.run,
  });
  ctx.costUsd += out.costUsd;
  fs.writeFileSync(path.join(ctx.dir, 'plan.json'), JSON.stringify(out.plan, null, 2) + '\n');
  fs.writeFileSync(path.join(ctx.dir, 'SCRIPT.md'), renderScriptMd(out.plan, {durationSec: project.audio?.duration ?? 0}));
  await updateMemo(ctx.dir, (m) => {
    delete m.planFeedback;
    m.sessions = {}; // a new plan invalidates every scene writer session
  });
  ctx.freshScenes = true;
  if (out.warnings.length) log('warn', 'build:plan', 'plan repaired with warnings', {projectId: ctx.projectId, warnings: out.warnings});
  log('info', 'build:plan', 'plan written', {projectId: ctx.projectId, scenes: out.plan.scenes.length, title: out.plan.title, attempts: out.attempts, matchRate: out.stats?.matchRate, costUsd: out.costUsd});
  await setBuild(ctx.projectId, {detail: `Planned ${out.plan.scenes.length} scenes`});
};

const directStage = async (ctx: Ctx) => {
  await stageStart(ctx, 'direct', 'Directing: thesis, world, cast, acts and scenes');
  const project = await loadProject(ctx.projectId);
  const whisper = readWhisper(path.join(ctx.dir, WHISPER_JSON));
  if (!whisper) throw new Error('The transcript is missing; retry to transcribe again.');
  const memo = readMemo(ctx.dir);
  const durationSec = project.audio?.duration ?? 0;
  const out = await runDirector({
    projectId: ctx.projectId,
    dir: ctx.dir,
    whisper,
    brief: briefWithKeywords(ctx.projectId, ctx.dir, project.brief),
    durationSec,
    visuals: visualsOf(project),
    // A build never runs on a channel other than the one the project's style states.
    channel: briefOf(projectChannel(ctx.dir, {strict: true})),
    feedback: memo.planFeedback,
    ...(project.build.stageplay ? {stageplayIds: project.build.stageplay.created} : {}),
    run: ctx.run,
  });
  ctx.costUsd += out.costUsd;
  // A new treatment invalidates every design, the cast and the approval.
  fs.rmSync(path.join(ctx.dir, DESIGN_DIR), {recursive: true, force: true});
  fs.rmSync(path.join(ctx.dir, 'shared/cast'), {recursive: true, force: true});
  fs.rmSync(path.join(ctx.dir, 'scenes/cast.tsx'), {force: true});
  writeJsonFile(path.join(ctx.dir, TREATMENT_JSON), out.treatment);
  fs.writeFileSync(path.join(ctx.dir, 'plan.json'), JSON.stringify(out.plan, null, 2) + '\n');
  fs.writeFileSync(path.join(ctx.dir, 'SCRIPT.md'), renderTreatmentScriptMd(out.treatment, {durationSec}));
  fs.mkdirSync(path.join(ctx.dir, 'shared'), {recursive: true});
  fs.writeFileSync(path.join(ctx.dir, 'shared/palette.ts'), renderPaletteTs(out.plan));
  await updateMemo(ctx.dir, (m) => {
    delete m.planFeedback;
    m.sessions = {};
    m.designSessions = {};
    delete m.cast;
    delete m.criticDoneAt;
    delete m.auditDoneAt;
  });
  await setBuild(ctx.projectId, {approvedAt: undefined});
  ctx.freshScenes = true;
  if (out.warnings.length) log('warn', 'build:direct', 'treatment repaired with warnings', {projectId: ctx.projectId, warnings: out.warnings});
  log('info', 'build:direct', 'treatment written', {
    projectId: ctx.projectId,
    title: out.treatment.title,
    scenes: out.treatment.scenes.length,
    acts: out.treatment.acts.length,
    cast: out.treatment.cast.map((c) => c.id),
    registers: out.treatment.scenes.map((s) => s.register[0]).join(''),
    attempts: out.attempts,
    matchRate: out.stats?.matchRate,
    costUsd: out.costUsd,
  });
  await setBuild(ctx.projectId, {detail: `Treatment: ${out.treatment.scenes.length} scenes in ${out.treatment.acts.length} acts`});
};

const alignStage = async (ctx: Ctx) => {
  await stageStart(ctx, 'align', 'Aligning the narration to the recording');
  const plan = readPlan(ctx.dir);
  if (!plan) throw new Error('plan.json is missing or invalid; retry to plan again.');
  // The frame grid is stamped for the project's frame rate: every reader then counts the same frames.
  const {fps} = await loadProject(ctx.projectId);
  try {
    const r = await align(ctx.projectId, ctx.dir, MIN_MATCH_RATE, {fps});
    if (r.beats !== plan.scenes.length) throw new Error(`Alignment produced ${r.beats} beats for ${plan.scenes.length} planned scenes.`);
  } catch (e) {
    if (e instanceof AlignmentError && e.matchRate !== null) {
      // The plan paraphrased the recording: discard it so a retry re-plans with this feedback.
      const feedback = `A previous plan was rejected: only ${Math.round(e.matchRate * 100)}% of its narration words matched the recording word for word. Copy the transcript's words verbatim (fix only clear mishearings) and spell numbers and symbols as spoken words.`;
      await updateMemo(ctx.dir, (m) => {
        m.planFeedback = feedback;
      });
      for (const f of ['plan.json', TIMINGS_JSON, TREATMENT_JSON]) {
        const abs = path.join(ctx.dir, f);
        if (fs.existsSync(abs)) fs.renameSync(abs, path.join(ctx.dir, BUILD_STATE_DIR, `${path.basename(f, '.json')}.rejected.json`));
      }
      log('warn', 'build:align', 'plan discarded after a failed alignment; a retry will re-plan', {projectId: ctx.projectId, matchRate: e.matchRate});
    }
    throw e;
  }
};

const designContext = async (ctx: Ctx): Promise<DesignJobContext> => {
  const project = await loadProject(ctx.projectId);
  const plan = readPlan(ctx.dir);
  const tv = readTreatmentFile(ctx.dir, null, plan?.scenes.map((s) => s.narration));
  const timings = readTimingsFile(ctx.dir);
  if (!tv.treatment) throw new Error(`treatment.json is unusable (${tv.fatal.join(' ').slice(0, 300)}); retry to direct again.`);
  if (!timings) throw new Error('voice/timings.json is missing; retry to align again.');
  const stageplay = designStageplay(ctx.projectId, ctx.dir, timings, project.build.stageplay?.created);
  return {projectId: ctx.projectId, dir: ctx.dir, treatment: tv.treatment, timings, fps: project.fps, run: ctx.run, ...(stageplay ? {stageplay} : {})};
};

const designStage = async (ctx: Ctx) => {
  const dc = await designContext(ctx);
  const total = dc.treatment.scenes.length;
  await stageStart(ctx, 'design', `Designing scenes 0/${total}`);
  await setBuild(ctx.projectId, {approvedAt: undefined});
  const {problems, designs} = storyProblems(ctx.dir, dc.timings, dc.fps, readPlan(ctx.dir)?.scenes.map((s) => s.narration));
  if (ctx.freshScenes) designs.clear();
  const acts = dc.treatment.acts;
  const todo = acts.filter((a) => a.scenes.some((n) => !designs.has(n)));
  // An act is designed from its first missing scene to its end, so those scenes count as not done.
  const pending = todo.reduce((sum, a) => {
    const sorted = [...a.scenes].sort((x, y) => x - y);
    return sum + sorted.length - sorted.findIndex((n) => !designs.has(n));
  }, 0);
  let done = total - pending;
  log('info', 'build:design', 'act designers scheduled', {projectId: ctx.projectId, total, acts: acts.map((a) => a.id), todo: todo.map((a) => a.id), pending, concurrency: CONFIG.actConcurrency, previousProblems: problems.filter((p) => p.severity === 'error').length});
  const progress = (detail: string) =>
    setBuild(ctx.projectId, {detail, progress: {done, total}}).catch((e) => log('warn', 'build:design', 'progress update failed', {projectId: ctx.projectId}, e));
  await progress(`Designing scenes ${done}/${total}`);
  const failures: {act: string; scene?: number; error: string}[] = [];
  // Acts are separated by fades and designed in sessions of their own: none waits for another.
  await pool(todo, CONFIG.actConcurrency, async (act) => {
    const actNo = acts.indexOf(act) + 1;
    try {
      const r = await designAct(dc, act, designs, {
        onTurn: (scene, index, count) => progress(`Designing act ${actNo} · scene ${index + 1}/${count}`),
        onDesigned: async (scene, design) => {
          done++;
          designs.set(scene, design);
          await progress(`Designed ${sceneIdOf(scene)} (act ${actNo})`);
          broadcastReview(ctx.projectId);
        },
      });
      ctx.costUsd += r.costUsd;
      if (!r.ok) failures.push({act: act.id, scene: r.failedScene, error: r.error ?? 'unknown error'});
    } catch (e) {
      log('error', 'build:design', 'act design job crashed', {projectId: ctx.projectId, act: act.id}, e);
      failures.push({act: act.id, error: (e as Error).message});
    }
  });
  if (failures.length) {
    const list = failures.map((f) => `act ${f.act}${f.scene ? ` at ${sceneIdOf(f.scene)}` : ''} (${f.error.slice(0, 160)})`).join('; ');
    throw new Error(`Could not design ${failures.length} of ${acts.length} acts: ${list}. Retry to continue; finished designs are kept.`);
  }
  const warnings = handoverWarnings(dc.treatment, designs);
  log(warnings.length ? 'warn' : 'info', 'build:design', 'handover continuity checked', {projectId: ctx.projectId, warnings: warnings.map((w) => `${sceneIdOf(w.scene)}: ${w.message}`)});
  broadcastReview(ctx.projectId);
};

const reviewStage = async (ctx: Ctx) => {
  const project = await loadProject(ctx.projectId);
  if (project.build.approvedAt) {
    log('info', 'build:review', 'review already approved; continuing', {projectId: ctx.projectId, approvedAt: project.build.approvedAt});
    return;
  }
  const {problems, treatment} = storyProblems(ctx.dir, readTimingsFile(ctx.dir), project.fps, readPlan(ctx.dir)?.scenes.map((s) => s.narration));
  await setBuild(ctx.projectId, {state: 'review', stage: 'review', detail: 'Waiting for your review of the treatment and designs', progress: undefined});
  broadcastReview(ctx.projectId, 0);
  const warnings = problems.filter((p) => p.severity === 'warning').length;
  await postNote(
    ctx.projectId,
    `The treatment and ${treatment?.scenes.length ?? 0} scene designs are ready for review${warnings ? ` (${warnings} warning${warnings === 1 ? '' : 's'})` : ''}. Ask me to change anything (registers, ideas, cast, a scene's design), or approve to build the cast and write the scenes.`,
    {role: 'system', origin: 'review'},
  );
  log('info', 'build:review', 'build paused for review', {projectId: ctx.projectId, trace: ctx.trace, warnings, costUsd: Math.round(ctx.costUsd * 100) / 100});
  throw new PausedForReview();
};

const castStage = async (ctx: Ctx) => {
  await stageStart(ctx, 'cast', 'Building the cast');
  turnStart(ctx);
  const dc = await designContext(ctx);
  const plan = readPlan(ctx.dir);
  if (!plan) throw new Error('plan.json is missing; retry to direct again.');
  const {designs} = storyProblems(ctx.dir, dc.timings, dc.fps, plan.scenes.map((s) => s.narration));
  const r = await buildCast({projectId: ctx.projectId, dir: ctx.dir, treatment: dc.treatment, plan, designs, run: ctx.run, houseRules: houseRulesBlock()});
  ctx.costUsd += r.costUsd;
  try {
    await syncScenesFromDisk(ctx.projectId);
  } catch (e) {
    log('warn', 'build:cast', 'scene library sync failed', {projectId: ctx.projectId}, e);
  }
  broadcastReview(ctx.projectId);
  await setBuild(ctx.projectId, {detail: r.skipped ? 'No cast to build' : `Cast built (${dc.treatment.cast.length})`});
};

const sceneContext = async (ctx: Ctx): Promise<SceneJobContext> => {
  const project = await loadProject(ctx.projectId);
  const plan = readPlan(ctx.dir);
  const timings = readTimingsFile(ctx.dir);
  if (!plan || !timings) throw new Error('plan.json or voice/timings.json is missing; retry to rebuild them.');
  // The writers' part of the stage play is worked out once, when the generate stage or a writer first asks.
  const playOf = (treatment: Treatment | null) => {
    let play: ReturnType<typeof writerStageplay> | undefined;
    return () => (play === undefined ? (play = writerStageplay({projectId: ctx.projectId, dir: ctx.dir, timings, fps: project.fps, treatment, created: project.build.stageplay?.created})) : play);
  };
  const base: SceneJobContext = {projectId: ctx.projectId, dir: ctx.dir, plan, timings, fps: project.fps, run: ctx.run, houseRules: houseRulesBlock()};
  if (project.mode !== 'auto') return {...base, stageplay: playOf(null)};
  const {treatment, designs} = storyProblems(ctx.dir, timings, project.fps, plan.scenes.map((s) => s.narration));
  if (!treatment) throw new Error('treatment.json is unusable; retry to direct again.');
  // A member seen only in 3D scenes has only its .3d.tsx variant.
  const built = (id: string) => fs.existsSync(path.join(ctx.dir, 'shared/cast', `${id}.tsx`)) || fs.existsSync(path.join(ctx.dir, 'shared/cast', `${id}.3d.tsx`));
  return {...base, story: {treatment, designs, castIds: treatment.cast.map((c) => c.id).filter(built)}, stageplay: playOf(treatment)};
};

const generateStage = async (ctx: Ctx) => {
  const sc = await sceneContext(ctx);
  const total = sc.plan.scenes.length;
  await stageStart(ctx, 'generate', `Writing scenes 0/${total}`);
  turnStart(ctx);

  const sharedDir = path.join(ctx.dir, 'shared');
  const scenesDir = path.join(ctx.dir, 'scenes');
  fs.mkdirSync(sharedDir, {recursive: true});
  fs.mkdirSync(scenesDir, {recursive: true});
  if (ctx.freshScenes) {
    // Scenes of an earlier plan no longer match the beats; they stay in the project's history.
    for (const f of fs.readdirSync(scenesDir).filter((n) => /^s\d{2,}\.tsx$/.test(n))) fs.rmSync(path.join(scenesDir, f));
  }
  if (ctx.freshScenes || !fs.existsSync(path.join(sharedDir, 'palette.ts'))) fs.writeFileSync(path.join(sharedDir, 'palette.ts'), renderPaletteTs(sc.plan));
  // The layout helpers are the default stack's; a channel without it has no scene that imports them.
  if (allowedStackIds(ctx.dir).includes(DEFAULT_STACK) && (ctx.freshScenes || !fs.existsSync(path.join(sharedDir, 'ui.tsx')))) fs.writeFileSync(path.join(sharedDir, 'ui.tsx'), sharedUiTemplate());
  await syncScenesFromDisk(ctx.projectId);

  const memo = readMemo(ctx.dir);
  const todo: number[] = [];
  let done = 0;
  const play = sc.stageplay?.() ?? null;
  sc.plan.scenes.forEach((_, beat) => {
    const id = sceneIdForBeat(beat);
    if (!ctx.freshScenes && sceneStands(ctx.dir, beat, memo.sessions[id], play?.[beat])) done++;
    else todo.push(beat);
  });
  // Auto builds have one writer for the scenes of an act on one stack, the acts side by side: what
  // stays on screen across a cut is the same code on both sides of it. Quantitative builds have no
  // acts: one writer per scene.
  const story = sc.story;
  if (!story) log('info', 'build:generate', 'scene writers scheduled', {projectId: ctx.projectId, total, todo: todo.map(sceneIdForBeat), concurrency: CONFIG.agentConcurrency});
  // Auto builds expose per-scene progress (the creator watches the scenes arrive after approving).
  const jobs: SceneJob[] | undefined = story ? sc.plan.scenes.map((_, beat) => ({sceneId: sceneIdForBeat(beat), status: todo.includes(beat) ? 'pending' : 'done'})) : undefined;
  const setJob = (sceneId: string, status: SceneJob['status']) => {
    const j = jobs?.find((x) => x.sceneId === sceneId);
    if (j) j.status = status;
  };
  await setBuild(ctx.projectId, {detail: `Writing scenes ${done}/${total}`, progress: {done, total}, ...(jobs ? {sceneJobs: jobs} : {})});
  if (todo.length) ctx.scenesWritten = true;

  const failures: {sceneId: string; error: string}[] = [];
  const exists = (beat: number) => !ctx.freshScenes && fs.existsSync(path.join(scenesDir, `${sceneIdForBeat(beat)}.tsx`));
  if (story) {
    const finished = new Set(sc.plan.scenes.map((_, beat) => beat).filter((beat) => !todo.includes(beat)));
    // Scenes arrive while their writers are still at work: the library and the progress follow
    // them one update at a time, in the order things happened.
    let reporting: Promise<void> = Promise.resolve();
    const report = (sync: boolean): Promise<void> => {
      reporting = reporting.then(async () => {
        if (sync) {
          try {
            await syncScenesFromDisk(ctx.projectId);
          } catch (e) {
            log('warn', 'build:generate', 'scene library sync failed', {projectId: ctx.projectId}, e);
          }
        }
        try {
          await setBuild(ctx.projectId, {detail: `Writing scenes ${finished.size}/${total}`, progress: {done: finished.size, total}, sceneJobs: jobs});
        } catch (e) {
          log('warn', 'build:generate', 'scene job update failed', {projectId: ctx.projectId}, e);
        }
      });
      return reporting;
    };
    const outcomes = await writeRuns(sc, todo, {
      concurrency: CONFIG.actConcurrency,
      resumeExisting: exists,
      hooks: {
        onSceneStart: (beat) => {
          const id = sceneIdForBeat(beat);
          // A scene its act's writer left unfinished is written again: it is not done any more.
          finished.delete(beat);
          setJob(id, 'writing');
          setSceneStatus(ctx.projectId, id, {status: 'editing'});
          void report(false);
        },
        onSceneWritten: (beat) => {
          finished.add(beat);
          setJob(sceneIdForBeat(beat), 'done');
          void report(true);
        },
      },
      onRun: async (r) => {
        ctx.costUsd += r.costUsd;
        for (const x of r.scenes) {
          const beat = sc.plan.scenes.findIndex((_, b) => sceneIdForBeat(b) === x.sceneId);
          if (x.ok) finished.add(beat);
          else finished.delete(beat);
          setJob(x.sceneId, x.ok ? 'done' : 'failed');
        }
        await report(true);
      },
    });
    for (const r of outcomes) for (const x of r.scenes) if (!x.ok) failures.push({sceneId: x.sceneId, error: x.error ?? 'unknown error'});
    await reporting;
  } else {
    const writeOne = async (beat: number) => {
      const id = sceneIdForBeat(beat);
      try {
        const r = await writeScene(sc, beat, {resumeExisting: exists(beat)});
        ctx.costUsd += r.costUsd;
        if (!r.ok) failures.push({sceneId: id, error: r.error ?? 'unknown error'});
        else done++;
      } catch (e) {
        log('error', 'build:generate', 'scene job crashed', {projectId: ctx.projectId, sceneId: id}, e);
        failures.push({sceneId: id, error: (e as Error).message});
      }
      try {
        await syncScenesFromDisk(ctx.projectId);
      } catch (e) {
        log('warn', 'build:generate', 'scene library sync failed', {projectId: ctx.projectId, sceneId: id}, e);
      }
      await setBuild(ctx.projectId, {detail: `Writing scenes ${done}/${total}`, progress: {done, total}});
    };
    await pool(todo, CONFIG.agentConcurrency, writeOne);
  }
  if (failures.length) {
    const list = failures.map((f) => `${f.sceneId} (${f.error.slice(0, 160)})`).join('; ');
    throw new Error(`Could not write ${failures.length} of ${total} scenes: ${list}. Retry to continue; finished scenes are kept.`);
  }
};

const sceneOf = (d: Diagnostic): string | null => d.sceneId ?? d.file.match(/^scenes\/([^/]+)\.tsx$/)?.[1] ?? null;

/** Type/contract check plus literal cue phrases and spoken lines, grouped by scene (null = outside
 * scene files). */
const fullCheck = async (ctx: Ctx, sc: SceneJobContext): Promise<Map<string | null, Diagnostic[]>> => {
  const r = await checkProject(ctx.projectId);
  const sceneIds = sc.plan.scenes.map((_, i) => sceneIdForBeat(i)).filter((id) => fs.existsSync(path.join(ctx.dir, 'scenes', `${id}.tsx`)));
  // Who says what comes from the scene's design; a scene without a design has no lines to hold it to.
  const designs = new Map([...(sc.story?.designs ?? [])].map(([scene, design]) => [sceneIdOf(scene), design]));
  const linesOf = (sceneId: SceneId) => designs.get(sceneId)?.lines ?? null;
  const all = [...r.diagnostics, ...checkCuePhrases(ctx.dir, sceneIds, sc.timings), ...checkStoryLines(ctx.dir, sceneIds, linesOf)];
  const groups = new Map<string | null, Diagnostic[]>();
  for (const d of all) {
    const k = sceneOf(d);
    groups.set(k, [...(groups.get(k) ?? []), d]);
  }
  return groups;
};

const checkStage = async (ctx: Ctx) => {
  await stageStart(ctx, 'check', 'Checking the scenes');
  turnStart(ctx);
  const sc = await sceneContext(ctx);
  if (sc.story) {
    // Designs were validated before approval; re-checking reports any drift (warnings only).
    const {problems} = storyProblems(ctx.dir, sc.timings, sc.fps, sc.plan.scenes.map((s) => s.narration));
    log(problems.length ? 'warn' : 'info', 'build:check', 'story files re-validated', {projectId: ctx.projectId, problems: problems.map((p) => `${p.file}: ${p.message}`).slice(0, 20)});
  }
  // The scenes are written: their clips start now, beside the stages that review the cut, instead
  // of when the build ends. What those stages change is rendered again then.
  const startClips = () => {
    try {
      renderAhead(ctx.projectId, sc.plan.scenes.map((_, beat) => sceneIdForBeat(beat)).filter((id) => fs.existsSync(path.join(ctx.dir, 'scenes', `${id}.tsx`))));
    } catch (e) {
      log('warn', 'build:check', 'the clips could not be started ahead of the end of the build; they render when it ends', {projectId: ctx.projectId}, e);
    }
  };
  const groups = await fullCheck(ctx, sc);
  if (!groups.size) {
    log('info', 'build:check', 'project check passed', {projectId: ctx.projectId});
    startClips();
    return;
  }
  const memo = readMemo(ctx.dir);
  const targets = [...groups.keys()];
  log('warn', 'build:check', 'project check failed; repairing', {projectId: ctx.projectId, targets, problems: [...groups.values()].reduce((n, g) => n + g.length, 0)});
  let repaired = 0;
  await setBuild(ctx.projectId, {detail: `Repairing ${targets.length} scene${targets.length === 1 ? '' : 's'}`, progress: {done: 0, total: targets.length}});
  await pool(targets, CONFIG.agentConcurrency, async (sceneId) => {
    const r = await repairScene(sc, sceneId, groups.get(sceneId) ?? [], sceneId ? (memo.sessions[sceneId]?.sessionId ?? null) : null);
    ctx.costUsd += r.costUsd;
    repaired++;
    await setBuild(ctx.projectId, {detail: `Repairing scenes ${repaired}/${targets.length}`, progress: {done: repaired, total: targets.length}}).catch((e) =>
      log('warn', 'build:check', 'progress update failed', {projectId: ctx.projectId}, e),
    );
  });
  try {
    await syncScenesFromDisk(ctx.projectId);
  } catch (e) {
    log('warn', 'build:check', 'scene library sync failed after repairs', {projectId: ctx.projectId}, e);
  }
  const remaining = await fullCheck(ctx, sc);
  if (remaining.size) {
    // The build still completes: broken scenes show an error card and badge, and the chat agent
    // can fix them; failing here would throw away every working scene.
    const ids = [...remaining.keys()].map((k) => k ?? 'shared');
    log('warn', 'build:check', 'problems remain after repair turns', {projectId: ctx.projectId, remaining: Object.fromEntries([...remaining].map(([k, v]) => [k ?? 'shared', v.map((d) => d.message).slice(0, 5)]))});
    send(ctx.projectId, {type: 'toast', level: 'warn', text: `Some scenes still have problems after the build (${ids.join(', ')}). Ask the agent to fix them.`});
  } else log('info', 'build:check', 'project check passed after repairs', {projectId: ctx.projectId});
  startClips();
};

const auditStage = async (ctx: Ctx) => {
  const memo = readMemo(ctx.dir);
  if (memo.auditDoneAt && !ctx.scenesWritten) {
    log('info', 'build:audit', 'the cut has not changed since the last audit; skipping', {projectId: ctx.projectId, auditDoneAt: memo.auditDoneAt});
    return;
  }
  await stageStart(ctx, 'audit', 'Auditing continuity');
  try {
    const sc = await sceneContext(ctx);
    if (!sc.story) throw new Error('no treatment');
    const r = await runAudit({
      projectId: ctx.projectId,
      dir: ctx.dir,
      treatment: sc.story.treatment,
      designs: sc.story.designs,
      timings: sc.timings,
      fps: sc.fps,
      run: ctx.run,
      houseRules: sc.houseRules ?? '',
      onProgress: (detail, done, total) =>
        setBuild(ctx.projectId, {detail, progress: done !== undefined && total ? {done, total} : undefined}).catch((e) => log('warn', 'build:audit', 'progress update failed', {projectId: ctx.projectId}, e)),
    });
    ctx.costUsd += r.costUsd;
    try {
      await syncScenesFromDisk(ctx.projectId);
    } catch (e) {
      log('warn', 'build:audit', 'scene library sync failed', {projectId: ctx.projectId}, e);
    }
  } catch (e) {
    // The cut is complete without the audit; its failure must not cost the build.
    log('error', 'build:audit', 'audit failed; continuing the build without it', {projectId: ctx.projectId, trace: ctx.trace}, e);
    send(ctx.projectId, {type: 'toast', level: 'warn', text: 'The continuity audit failed; the build finishes without it.'});
  }
  await updateMemo(ctx.dir, (m) => {
    m.auditDoneAt = now();
  });
};

const criticStage = async (ctx: Ctx) => {
  const memo = readMemo(ctx.dir);
  if (memo.criticDoneAt && !ctx.scenesWritten) {
    log('info', 'build:critic', 'the cut has not changed since the last critic pass; skipping', {projectId: ctx.projectId, criticDoneAt: memo.criticDoneAt});
    return;
  }
  await stageStart(ctx, 'critic', `Reviewing the cut (fixing at most ${MAX_FIXES} scenes)`);
  try {
    const sc = await sceneContext(ctx);
    if (!sc.story) throw new Error('no treatment');
    const r = await runCritic({projectId: ctx.projectId, dir: ctx.dir, treatment: sc.story.treatment, designs: sc.story.designs, timings: sc.timings, fps: sc.fps, run: ctx.run, houseRules: sc.houseRules});
    ctx.costUsd += r.costUsd;
    try {
      await syncScenesFromDisk(ctx.projectId);
    } catch (e) {
      log('warn', 'build:critic', 'scene library sync failed', {projectId: ctx.projectId}, e);
    }
  } catch (e) {
    // The cut is complete without the critic; its failure must not cost the build.
    log('error', 'build:critic', 'critic failed; finishing the build without it', {projectId: ctx.projectId, trace: ctx.trace}, e);
    send(ctx.projectId, {type: 'toast', level: 'warn', text: 'The critic pass failed; the build finishes without it.'});
  }
  await updateMemo(ctx.dir, (m) => {
    m.criticDoneAt = now();
  });
};

const finalizeStage = async (ctx: Ctx) => {
  await stageStart(ctx, 'finalize', 'Placing the scenes on the timeline');
  const plan = readPlan(ctx.dir);
  if (!plan) throw new Error('plan.json is missing; retry to plan again.');
  const synced = await syncScenesFromDisk(ctx.projectId);
  const library = new Set(synced.scenes.map((s) => s.id));
  const slots = plan.scenes.map((_, beat) => ({beat, sceneId: library.has(sceneIdForBeat(beat)) ? sceneIdForBeat(beat) : null}));
  const missing = slots.filter((s) => !s.sceneId).map((s) => sceneIdForBeat(s.beat));
  if (missing.length) log('warn', 'build:finalize', 'scenes missing from the library; their slots stay empty', {projectId: ctx.projectId, missing});
  await updateProject(ctx.projectId, (p) => {
    p.timeline = {slots};
  });
  // The scenes are placed, so their renders may start while the build waits for the sounds that
  // are still being designed. A build cancelled during the wait must not go on to finish.
  if (isSoundRunning(ctx.projectId)) {
    turnEnd(ctx, true);
    log('info', 'build:finalize', 'waiting for the sound stage before finishing the build', {projectId: ctx.projectId, trace: ctx.trace});
    await holdForSound(ctx.projectId);
    if (cancelled.has(ctx.projectId)) throw new BuildCancelled();
  }
  let entry: number | null = null;
  try {
    entry = await record(ctx.dir, 'build: initial scenes', {baseline: true});
  } catch (e) {
    // History is a convenience (undo); failing to record must not fail a finished build.
    log('error', 'build:finalize', 'could not record the finished build in the project history', {projectId: ctx.projectId}, e);
  }
  await setBuild(ctx.projectId, {state: 'done', stage: 'finalize', detail: 'Build complete', progress: undefined, error: undefined, finishedAt: now()});
  // Only what the creator changes afterwards counts as unsaved in a project that was saved.
  await adoptBuild(ctx.projectId).catch((e) => log('error', 'build:finalize', 'could not move the save point to the finished build; the project shows unsaved changes until it is saved', {projectId: ctx.projectId}, e));
  turnEnd(ctx, true);
  log('info', 'build', 'build complete', {projectId: ctx.projectId, trace: ctx.trace, scenes: slots.length, entry, costUsd: Math.round(ctx.costUsd * 100) / 100});
};

const STAGE_FNS: Record<Stage, (ctx: Ctx) => Promise<void>> = {
  prepare,
  transcribe: transcribeStage,
  plan: planStage,
  direct: directStage,
  align: alignStage,
  design: designStage,
  review: reviewStage,
  cast: castStage,
  generate: generateStage,
  check: checkStage,
  audit: auditStage,
  critic: criticStage,
  finalize: finalizeStage,
};

// ---------- orchestration ----------

const runBuild = async (projectId: string, mode: 'start' | 'retry', run: RunClaudeFn): Promise<void> => {
  const trace = traceId('build');
  const t0 = performance.now();
  // A cancelled build starts no further agent: whatever stage is running ends at its next run.
  const guarded: RunClaudeFn = (opts) => (cancelled.has(projectId) ? Promise.reject(new BuildCancelled()) : run(opts));
  const ctx: Ctx = {projectId, dir: '', trace, run: guarded, turnStarted: false, turnEnded: false, freshScenes: false, scenesWritten: false, costUsd: 0};
  let stage: BuildStage = 'queued';
  try {
    ctx.dir = projectDir(projectId);
    // `kind` is cleared so a build after a voiceover replacement is shown as a build; a fresh
    // build also starts without the sound progress of the one before it.
    const started = await setBuild(projectId, {
      state: 'running',
      stage: 'queued',
      detail: mode === 'retry' ? 'Resuming the build' : 'Starting the build',
      progress: undefined,
      error: undefined,
      startedAt: now(),
      finishedAt: undefined,
      kind: undefined,
      ...(mode === 'start' ? {sound: undefined} : {}),
    });
    // The audio and its transcript wait for nothing below: they are made beside it.
    ctx.ahead = startAhead(ctx, started) ?? undefined;
    // A project voiced from a stage play first gets the play's characters into the Channelverse,
    // so the pin holds them and the director reuses them.
    const cast = await addStageplayCast({
      projectId,
      dir: ctx.dir,
      trace,
      cancelled: () => cancelled.has(projectId),
      state: started.build.stageplay,
      setBuild: (patch) => setBuild(projectId, patch),
      addCost: (usd) => (ctx.costUsd += usd),
    });
    if (cast.stopped) throw new BuildCancelled();
    // Everything the build reads from the Channelverse is read as it is now.
    await pinVerse(projectId, mode);
    const project = await loadProject(projectId);
    ensureProjectScaffold(ctx.dir, project);
    const stages = stagesOf(project);
    const first = stages.find((s) => !stageValid(s, ctx.dir, project)) ?? 'check';
    const planning = stages.includes('direct') ? 'direct' : 'plan';
    ctx.freshScenes = stages.indexOf(first) <= stages.indexOf(planning);
    const channel = projectChannel(ctx.dir);
    log('info', 'build', 'build started', {projectId, trace, mode, projectMode: project.mode, channel: channel.type, leadStack: leadStack(channel.type), stacks: channel.stacks, from: first, skipped: stages.slice(0, stages.indexOf(first))});
    // Sounds are designed beside the build once what they are designed from is final: the
    // approved designs (auto) or the plan and the timings (quantitative).
    const soundFrom = stages.indexOf(project.mode === 'auto' ? 'cast' : 'generate');
    for (const s of stages.slice(stages.indexOf(first))) {
      if (cancelled.has(projectId)) throw new BuildCancelled();
      stage = s;
      const ts = performance.now();
      const cost0 = ctx.costUsd;
      if (project.fillAudioFx && stages.indexOf(s) >= soundFrom) startBuildSound(ctx);
      await STAGE_FNS[s](ctx);
      log('info', 'build', 'stage finished', {projectId, trace, stage: s, ms: Math.round(performance.now() - ts), costUsd: Math.round((ctx.costUsd - cost0) * 1000) / 1000});
      // A stage may have written or changed what the Assets tab lists.
      assetsChanged(projectId);
    }
    log('info', 'build', 'build finished', {projectId, trace, ms: Math.round(performance.now() - t0), scenesByStack: scenesByStack(ctx.dir)});
  } catch (e) {
    if (e instanceof PausedForReview) {
      log('info', 'build', 'build paused at the review gate', {projectId, trace, ms: Math.round(performance.now() - t0), costUsd: Math.round(ctx.costUsd * 100) / 100});
      return;
    }
    // A stage that fails after the cancel failed because its processes were stopped; nothing is
    // written to the project, which is about to be removed.
    if (e instanceof BuildCancelled || cancelled.has(projectId)) {
      log('info', 'build', 'build cancelled', {projectId, trace, stage, ms: Math.round(performance.now() - t0), costUsd: Math.round(ctx.costUsd * 100) / 100});
      return;
    }
    const message = (e as Error)?.message ?? String(e);
    log('error', 'build', 'build failed', {projectId, trace, mode, stage, ms: Math.round(performance.now() - t0), costUsd: ctx.costUsd}, e);
    // The sound stage belongs to this build: it must not keep placing sounds into a failed one, and
    // a retry starts it afresh.
    await cancelSound(projectId, 'build failed').catch((e2) => log('error', 'build', 'could not stop the sound stage of the failed build', {projectId, trace}, e2));
    try {
      await setBuild(projectId, {state: 'failed', stage, error: message, detail: `Failed while ${STAGE_VERB[stage]}`, progress: undefined, finishedAt: now()});
    } catch (e2) {
      log('error', 'build', 'could not record the build failure in project.json', {projectId, trace}, e2);
    }
  } finally {
    turnEnd(ctx, false);
    if (ctx.ahead) {
      // A build that ends before its transcription has leaves no Whisper running behind it: a
      // retry transcribes again, beside the steps it repeats.
      if (!ctx.ahead.done) {
        log('info', 'build', 'the build ended before its transcription; stopping it', {projectId, trace, stage});
        ctx.ahead.stop.abort();
      }
      await ctx.ahead.settled;
    }
  }
};

const STAGE_VERB: Record<BuildStage, string> = {
  queued: 'starting',
  prepare: 'preparing the audio',
  transcribe: 'transcribing the voiceover',
  plan: 'planning the scenes',
  direct: 'directing the treatment',
  align: 'aligning the narration',
  design: 'designing the scenes',
  review: 'waiting for the review',
  cast: 'building the cast',
  generate: 'writing the scenes',
  check: 'checking the scenes',
  audit: 'auditing continuity',
  critic: 'reviewing the cut',
  finalize: 'finishing the build',
  diff: 'comparing the new voiceover with the previous one',
};

const launch = (projectId: string, mode: 'start' | 'retry', run: RunClaudeFn = runClaude) => {
  refuseVerse(projectId, 'is not built: its entries come from its own chat, from the style it was populated from and from the videos saved into it');
  if (running.has(projectId)) {
    log('warn', 'build', 'build already running; request ignored', {projectId, mode});
    return;
  }
  const job = runBuild(projectId, mode, run)
    .catch((e) => log('error', 'build', 'build crashed outside stage handling', {projectId, mode}, e))
    .finally(() => running.delete(projectId));
  running.set(projectId, job);
};

/** Starts the build in the background (returns immediately). No-op if one is running. */
export const startBuild = (projectId: string): void => launch(projectId, 'start');
/** Re-runs a failed build, skipping stages whose outputs already exist. */
export const retryBuild = (projectId: string): void => launch(projectId, 'retry');

/** What a job that is not a build gets to work with the build's own machinery: the build state,
 * whether it was told to stop, a wrapper that makes an agent runner stop with it, and the
 * contexts and the check the build's stages use. */
export type JobHandle = {
  setBuild: (patch: Partial<BuildState>) => Promise<Project>;
  cancelled: () => boolean;
  guard: (run: RunClaudeFn) => RunClaudeFn;
  sceneContext: () => Promise<SceneJobContext>;
  designContext: () => Promise<DesignJobContext>;
  fullCheck: (sc: SceneJobContext) => Promise<Map<string | null, Diagnostic[]>>;
};

/** Runs `job` in the place of a build: while it runs the project counts as building (isBuilding,
 * buildSettled) and cancelBuild stops it. `label` names it in the log. False, with nothing
 * started, when the project already has a build or a job running. */
export const launchJob = (projectId: string, label: string, job: (h: JobHandle) => Promise<void>): boolean => {
  if (running.has(projectId)) {
    log('warn', 'build', 'something is already running in the project; the job was not started', {projectId, label});
    return false;
  }
  const trace = traceId(label);
  const guard = (run: RunClaudeFn): RunClaudeFn => (opts) => (cancelled.has(projectId) ? Promise.reject(new BuildCancelled()) : run(opts));
  const ctx: Ctx = {projectId, dir: projectDir(projectId), trace, run: guard(runClaude), turnStarted: false, turnEnded: false, freshScenes: false, scenesWritten: false, costUsd: 0};
  const handle: JobHandle = {
    setBuild: (patch) => setBuild(projectId, patch),
    cancelled: () => cancelled.has(projectId),
    guard,
    sceneContext: () => sceneContext(ctx),
    designContext: () => designContext(ctx),
    fullCheck: (sc) => fullCheck(ctx, sc),
  };
  const t0 = performance.now();
  log('info', 'build', 'job started', {projectId, label, trace});
  const settled = Promise.resolve()
    .then(() => job(handle))
    .then(() => log('info', 'build', 'job finished', {projectId, label, trace, ms: Math.round(performance.now() - t0)}))
    .catch((e) => log('error', 'build', 'job crashed outside its own failure handling', {projectId, label, trace}, e))
    .finally(() => running.delete(projectId));
  running.set(projectId, settled);
  return true;
};

/** Stops the project's build: no further stage or agent starts, the agent and tool processes
 * working in the project are terminated, and the promise resolves when the build has let go of the
 * project. The build state in project.json is left as it was. A sound stage working in the project
 * is stopped as well, with or without a build. False when nothing was running. */
export const cancelBuild = async (projectId: string): Promise<boolean> => {
  const job = running.get(projectId);
  // Marked before the sounds are stopped: a build that waits for them in its last step finds
  // itself cancelled when the wait ends, instead of finishing.
  if (job) cancelled.add(projectId);
  const soundStopped = await cancelSound(projectId, 'build cancelled').catch((e) => {
    log('error', 'build', 'could not stop the sound stage while cancelling', {projectId}, e);
    return false;
  });
  if (!job) return soundStopped;
  const t0 = performance.now();
  log('info', 'build', 'cancelling the build', {projectId});
  try {
    const dir = projectDir(projectId);
    // Stages start processes one after another; keep stopping them until the build has returned.
    let settled = false;
    void job.then(() => (settled = true));
    while (!settled) {
      const stopped = (await terminateClaudeIn(dir)) + (await terminateChildrenIn(dir));
      if (stopped) log('debug', 'build', 'stopped processes of the cancelled build', {projectId, stopped});
      await Promise.race([job, new Promise((r) => setTimeout(r, 250))]);
    }
    log('info', 'build', 'build stopped after the cancel', {projectId, ms: Math.round(performance.now() - t0)});
    return true;
  } finally {
    cancelled.delete(projectId);
  }
};

/** True while this process is building the project. */
export const isBuilding = (projectId: string): boolean => running.has(projectId);
/** Resolves when the project's current build (if any) settles. For tests and graceful shutdown. */
export const buildSettled = (projectId: string): Promise<void> => running.get(projectId) ?? Promise.resolve();

/** At boot: builds left 'running' by a previous process are marked failed ("interrupted"). */
export const recoverInterruptedBuilds = async (): Promise<void> => {
  let projects: Awaited<ReturnType<typeof listProjects>>;
  try {
    projects = await listProjects();
  } catch (e) {
    log('error', 'build', 'could not list projects to recover interrupted builds', {}, e);
    return;
  }
  for (const s of projects) {
    if (s.buildState !== 'running' || running.has(s.id)) continue;
    try {
      await updateProject(s.id, (p) => {
        p.build = {...p.build, state: 'failed', error: 'interrupted — retry to continue', detail: 'The studio stopped during the build', finishedAt: now()};
        delete p.build.progress;
      });
      log('warn', 'build', 'interrupted build marked failed', {projectId: s.id});
    } catch (e) {
      log('error', 'build', 'could not mark interrupted build failed', {projectId: s.id}, e);
    }
  }
};
