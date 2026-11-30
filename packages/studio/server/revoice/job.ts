// Replacing the voiceover of a finished project with a new export of the same recording.
//
// The job transcribes the new recording, compares what is said with what was said, aligns the
// narration (with the new words where they changed) to the new recording and plans a frame grid
// that keeps every beat whose words and pace stayed exactly where its scene expects it. All of
// that happens in a staging folder: until the swap nothing of the project changes. When no
// narration changed the new voiceover is swapped in at once; otherwise the creator is asked
// first, and only the scenes whose words changed are made again (see scoped.ts). What triggers a
// rebuild is the transcript alone: a recording that is only louder, quieter or processed again
// transcribes to the same words and moves nothing.
//
// The swap keeps the previous voiceover (snapshot.ts), so Discard returns to it and Save keeps the
// new one. While the job works the build counts as running, so every guard keyed on a running
// build applies; its own state (phase, question, progress) lives in .studio/revoice/state.json.
import fs from 'node:fs';
import path from 'node:path';
import {callHost} from '@ensemble/bridge';
import {estimateRevoice, type Estimate, type EstimateRole} from '../../shared/estimate';
import {REKORD_ID_RE, type RevoiceAsk, type RevoiceBeat, type RevoicePhase, type RevoiceStage, type RevoiceState, type RevoiceTarget} from '../../shared/revoice';
import type {BuildState, Project, Treatment, VoiceTimings} from '../../shared/types';
import {agentState, postNote} from '../agent/chat';
import {runClaude} from '../agent/claude';
import type {Diagnostic} from '../check';
import {roleSetting} from '../config';
import {bus} from '../events';
import {exportJob} from '../export/jobs';
import {record} from '../history';
import {broadcast} from '../hub';
import {log, traceId} from '../log';
import {normalizeAudio, probeDuration} from '../media';
import {StudioError, badRequest} from '../projects/errors';
import {hasUnsaved, listProjects, loadProject, normalizeSlots, projectDir, syncScenesFromDisk, updateProject} from '../projects/store';
import {readMix} from '../audio/ops';
import {align, AlignmentError, readWhisper, stampTimings, TIMINGS_JSON, transcribe, WHISPER_JSON, type AlignOpts, type AlignResult, type TranscribeFiles} from '../build/audio';
import {measureSeams, runAudit} from '../build/audit';
import {cancelBuild, isBuilding, launchJob, type JobHandle} from '../build/pipeline';
import {renderScriptMd, MIN_MATCH_RATE, type Plan, type RunClaudeFn} from '../build/plan';
import {sourceFiles, updateMemo} from '../build/scaffold';
import {sceneIdForBeat, type SceneJobContext} from '../build/scenes';
import {isSoundRunning, startSound} from '../build/sound';
import {readJsonFile, renderTreatmentScriptMd, TREATMENT_JSON} from '../build/story';
import {cueTokens, findRun, narrationTokens, type WhisperJson} from '../build/text';
import {diffTranscripts, questionOf, type RevoiceDiff} from './diff';
import {planRetime, type RetimePlan} from './retime';
import {dateScriptBeforeTimings, runScoped} from './scoped';
import {abandonRevoice, clearRevoice, hasSnapshot, readState, recoverRevoice, revoiceActive, revoiceDir, revoiceView, STAGED, stagingDir, swapIn, updateState, writeState} from './snapshot';
import {moveSounds} from './sounds';

const CONTEXT = 'revoice';

// ---------------------------------------------------------------- what the job runs on

/** Everything the job reaches outside its own logic; tests replace members. */
export type RevoiceDeps = {
  normalize: (input: string, outWav: string) => Promise<void>;
  probe: (file: string) => Promise<number>;
  transcribe: (projectId: string, dir: string, durationSec: number, onProgress: (fraction: number) => void, files: TranscribeFiles) => Promise<WhisperJson>;
  align: (projectId: string, dir: string, minMatchRate: number, opts: AlignOpts) => Promise<AlignResult>;
  run: RunClaudeFn;
  measureSeams: typeof measureSeams;
  runAudit: typeof runAudit;
  /** The project check of the scoped rebuild; null: the build's own. */
  fullCheck: ((projectId: string, sc: SceneJobContext) => Promise<Map<string | null, Diagnostic[]>>) | null;
  startSound: typeof startSound;
  isSoundRunning: (projectId: string) => boolean;
  /** Asks the application to open a Rekord project by its id. */
  openRekord: (rekordId: string) => Promise<unknown>;
  /** Posts the completion note to the project's chat. */
  note: (projectId: string, text: string) => Promise<void>;
};

export const revoiceDeps: RevoiceDeps = {
  normalize: normalizeAudio,
  probe: probeDuration,
  transcribe: (projectId, dir, durationSec, onProgress, files) => transcribe(projectId, dir, durationSec, onProgress, files),
  align: (projectId, dir, minMatchRate, opts) => align(projectId, dir, minMatchRate, opts),
  run: runClaude,
  measureSeams,
  runAudit,
  fullCheck: null,
  startSound,
  isSoundRunning,
  // A Rekord project with unsaved work asks the creator first, so there is no time limit.
  openRekord: (rekordId) => callHost('open-rekord-project', {id: rekordId}, {timeoutMs: 0}),
  note: (projectId, text) => postNote(projectId, text, {origin: 'revoice'}),
};

/** A failure whose message is meant for the creator as it is. */
class RevoiceFailure extends Error {}
/** The job stops because it was cancelled; whoever cancelled it cleans up. */
class Cancelled extends Error {
  constructor() {
    super('the voiceover replacement was cancelled');
  }
}

const ACTIVE: ReadonlySet<RevoicePhase> = new Set(['analysing', 'asking', 'swapped', 'agents']);

// Staged files, relative to the project (the aligner and the transcriber take project paths).
const STAGE_REL = '.studio/revoice/next';
const staged = (name: string) => `${STAGE_REL}/${name}`;
/** The narration the staged recording is aligned to (never moved into the project itself). */
const ALIGN_SCRIPT = 'narration.md';

const coded = <E extends Error>(e: E, code: string): E & {code: string} => Object.assign(e, {code});

// ---------------------------------------------------------------- refusals

type Blocker = {status: 404 | 409; code: string; message: string; short: string};

const BLOCK = {
  running: {status: 409, code: 'revoice-running', message: 'A voiceover replacement is already running in that project.', short: 'replacement running'},
  sound: {status: 409, code: 'sound-running', message: 'Sound effects are being added to that Studio project. Wait for them or stop them.', short: 'adding sound effects'},
  building: {status: 409, code: 'building', message: 'That Studio project is still building.', short: 'building'},
  review: {status: 409, code: 'review', message: 'That Studio project is waiting for its review. Approve it first.', short: 'waiting for review'},
  notBuilt: {status: 409, code: 'not-built', message: 'That Studio project has no finished build.', short: 'no finished build'},
  untimed: {status: 409, code: 'not-built', message: 'That Studio project has no timed voiceover to compare the new one with. Build it again first.', short: 'no finished build'},
  agent: {status: 409, code: 'agent-busy', message: 'The agent is working in that Studio project. Wait for it or stop it.', short: 'agent working'},
  exporting: {status: 409, code: 'exporting', message: 'That Studio project is exporting.', short: 'exporting'},
} as const satisfies Record<string, Blocker>;

const refusal = (b: Blocker) => coded(new StudioError(b.status, b.message), b.code);

/** Why the project cannot take a new voiceover now, or null. */
const blockerOf = (project: Project, dir: string): Blocker | null => {
  if (revoiceActive(dir)) return BLOCK.running;
  if (revoiceDeps.isSoundRunning(project.id)) return BLOCK.sound;
  if (project.build.state === 'running' || isBuilding(project.id)) return BLOCK.building;
  if (project.build.state === 'review') return BLOCK.review;
  if (project.build.state !== 'done') return BLOCK.notBuilt;
  if (!project.audio || ![TIMINGS_JSON, WHISPER_JSON, 'plan.json'].every((rel) => fs.existsSync(path.join(dir, rel)))) return BLOCK.untimed;
  if (agentState(project.id).busy) return BLOCK.agent;
  if (exportJob(project.id)) return BLOCK.exporting;
  return null;
};

/** The Rekord id a request names, when it is the one the project was made from; throws otherwise. */
export const refuseUnlinked = (project: Project, rekordId: unknown): string => {
  if (typeof rekordId !== 'string' || !REKORD_ID_RE.test(rekordId)) throw coded(badRequest('rekordId must be a Rekord project id'), 'bad-request');
  if (project.source?.rekordId !== rekordId) {
    log('warn', CONTEXT, 'refused: the project was not made from this Rekord project', {projectId: project.id, rekordId, linked: project.source?.rekordId ?? null});
    throw coded(new StudioError(409, 'That Studio project was not made from this Rekord project.'), 'not-linked');
  }
  return rekordId;
};

/**
 * Whether the project can take a new voiceover now. `start` also refuses unsaved work (the swap
 * keeps the last save, so the project must be exactly that); `check` reports it for the caller to
 * settle first.
 */
export const checkRevoice = async (projectId: string, mode: 'check' | 'start'): Promise<{ok: true; id: string; name: string; draft: boolean; unsaved: boolean}> => {
  const project = await loadProject(projectId);
  const dir = projectDir(projectId);
  const b = blockerOf(project, dir);
  if (b) {
    log('warn', CONTEXT, 'voiceover replacement refused', {projectId, mode, code: b.code});
    throw refusal(b);
  }
  const draft = !!project.draft;
  const unsaved = draft || (await hasUnsaved(project));
  if (mode === 'start' && unsaved) {
    log('warn', CONTEXT, 'voiceover replacement refused', {projectId, mode, code: 'unsaved', draft});
    throw coded(new StudioError(409, 'That Studio project has unsaved changes.'), 'unsaved');
  }
  return {ok: true, id: projectId, name: project.name, draft, unsaved};
};

/** Studio projects made from the Rekord project `rekordId`, newest first, and whether each can
 * take a new voiceover now. A draft or unsaved one can: the application settles it first. */
export const revoiceTargets = async (rekordId: string): Promise<RevoiceTarget[]> => {
  const out: (RevoiceTarget & {at: number})[] = [];
  for (const s of await listProjects()) {
    let project: Project;
    try {
      project = await loadProject(s.id);
    } catch (e) {
      log('warn', CONTEXT, 'a project could not be read while listing the targets of a new voiceover; it is left out', {projectId: s.id}, e);
      continue;
    }
    if (project.source?.rekordId !== rekordId) continue;
    const b = blockerOf(project, projectDir(project.id));
    out.push({id: project.id, name: project.name, available: !b, ...(b ? {reason: b.short, code: b.code} : {}), scenes: project.timeline.slots.length, duration: project.audio?.duration ?? null, updatedAt: project.updatedAt, at: Date.parse(project.updatedAt) || 0});
  }
  out.sort((a, b) => b.at - a.at);
  log('debug', CONTEXT, 'targets of a new voiceover listed', {rekordId, targets: out.map((t) => ({id: t.id, available: t.available, code: t.code}))});
  return out.map(({at: _at, ...t}) => t);
};

/** True while a voiceover replacement is at work in the project (or waits for an answer). */
export const isRevoiceRunning = (projectId: string): boolean => revoiceActive(projectDir(projectId));

// ---------------------------------------------------------------- state, events, renders

const emit = (projectId: string, dir: string): void => {
  try {
    broadcast(projectId, {type: 'revoice', revoice: revoiceView(dir)});
  } catch (e) {
    log('warn', CONTEXT, 'the state of the voiceover replacement could not be sent to the page', {projectId}, e);
  }
};

const toast = (projectId: string, level: 'info' | 'warn' | 'error', text: string): void => {
  try {
    broadcast(projectId, {type: 'toast', level, text});
  } catch (e) {
    log('warn', CONTEXT, 'a message to the page could not be sent', {projectId, text}, e);
  }
};

/** Changes the stored state and tells the page; throws when there is no state to change. */
const change = (projectId: string, dir: string, fn: (s: RevoiceState) => void): RevoiceState => {
  const s = updateState(dir, fn);
  if (!s) throw new Error('the record of the voiceover replacement is gone');
  emit(projectId, dir);
  return s;
};

const RUNNING = (stage: RevoiceStage, detail: string, progress?: {done: number; total: number}): Partial<BuildState> => ({state: 'running', kind: 'revoice', stage, detail, progress});
const ENDED = (): Partial<BuildState> => ({state: 'done', kind: undefined, stage: undefined, detail: undefined, progress: undefined, sceneJobs: undefined, finishedAt: new Date().toISOString()});

/** The build stops counting as a running replacement; used where no job handle is at hand. */
const settleBuild = async (projectId: string): Promise<void> => {
  try {
    const p = await updateProject(projectId, (proj) => {
      if (proj.build.kind !== 'revoice') return;
      const {kind: _k, stage: _s, detail: _d, progress: _p, sceneJobs: _j, ...rest} = proj.build;
      proj.build = {...rest, state: proj.build.state === 'running' ? 'done' : proj.build.state, finishedAt: new Date().toISOString()};
    });
    broadcast(projectId, {type: 'build', build: p.build});
  } catch (e) {
    log('error', CONTEXT, 'the build could not be marked as no longer replacing the voiceover', {projectId}, e);
  }
};

// Renders wait while files change under them: from the swap to the end of the rebuild.
const held = new Set<string>();
const hold = (projectId: string): void => {
  if (held.has(projectId)) return;
  held.add(projectId);
  bus.emitEvent('agent-turn-start', {projectId, label: 'revoice'});
};
const release = (projectId: string, dir: string, ok: boolean): void => {
  if (!held.delete(projectId)) return;
  let touched: string[] = [];
  try {
    touched = sourceFiles(dir);
  } catch (e) {
    log('warn', CONTEXT, 'the source files could not be listed when renders resumed; scenes render when they are next touched', {projectId}, e);
  }
  bus.emitEvent('agent-turn-end', {projectId, label: 'revoice', touched, ok});
};

const dropStaging = (projectId: string, dir: string): void => {
  try {
    fs.rmSync(stagingDir(dir), {recursive: true, force: true});
  } catch (e) {
    log('warn', CONTEXT, 'the staging folder of the voiceover replacement could not be removed; Save or Discard removes it', {projectId}, e);
  }
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------- the narration in staging

const readPlanFile = (dir: string): Plan => {
  const plan = readJsonFile(path.join(dir, 'plan.json')) as Plan | null;
  if (!plan || !Array.isArray(plan.scenes) || !plan.scenes.length) throw new RevoiceFailure('The project has no readable plan of its scenes.');
  return plan;
};

const readTimings = (file: string): VoiceTimings | null => readJsonFile(file) as VoiceTimings | null;

/**
 * Writes the narration with the new words into staging: the script the aligner reads and, when a
 * beat's words changed, the plan, the treatment (auto) and SCRIPT.md as the swap moves them in.
 * A cue whose words are gone from its beat is dropped; the scene is planned again anyway.
 */
const stageNarration = (dir: string, project: Project, plan: Plan, narrations: string[], durationSec: number): void => {
  const next = stagingDir(dir);
  const changed = narrations.map((n, b) => n !== plan.scenes[b].narration);
  const staged: Plan = {
    ...plan,
    scenes: plan.scenes.map((s, b) => (changed[b] ? {...s, narration: narrations[b], cues: s.cues.filter((c) => findRun(narrationTokens(narrations[b]), cueTokens(c.phrase)) >= 0)} : s)),
  };
  let script: string;
  let treatment: Treatment | null = null;
  if (project.mode === 'auto') {
    const t = readJsonFile(path.join(dir, TREATMENT_JSON)) as Treatment | null;
    if (!t || !Array.isArray(t.scenes) || t.scenes.length !== plan.scenes.length) throw new RevoiceFailure('The project has no treatment that matches its scenes.');
    treatment = {...t, scenes: t.scenes.map((s, b) => (changed[b] ? {...s, narration: narrations[b]} : s))};
    script = renderTreatmentScriptMd(treatment, {durationSec});
  } else script = renderScriptMd(staged, {durationSec});
  fs.writeFileSync(path.join(next, ALIGN_SCRIPT), script);
  if (!changed.some(Boolean)) return;
  fs.writeFileSync(path.join(next, 'plan.json'), JSON.stringify(staged, null, 2) + '\n');
  if (treatment) fs.writeFileSync(path.join(next, TREATMENT_JSON), JSON.stringify(treatment, null, 2) + '\n');
  fs.writeFileSync(path.join(next, 'SCRIPT.md'), script);
};

const rowsOf = (diff: RevoiceDiff, titles: string[], before: string[], after: string[], rp: RetimePlan | null): RevoiceBeat[] =>
  diff.beats.map((d, b) => ({
    beat: b,
    sceneId: sceneIdForBeat(b),
    title: titles[b] ?? sceneIdForBeat(b),
    verdict: rp ? rp.verdicts[b] : d.changed ? 'changed' : 'kept',
    hard: d.hard,
    light: d.light,
    rigid: d.rigid,
    shiftFrames: rp ? (rp.shifts[b] ?? null) : null,
    before: before[b] ?? '',
    after: after[b] ?? '',
    edits: d.edits,
  }));

const ESTIMATE_ROLES: readonly EstimateRole[] = ['director', 'designer', 'cast', 'writer', 'critic', 'auditor', 'soundDesigner'];

const estimateFor = (project: Project, dir: string, changed: number[]): Estimate | null => {
  try {
    let acts = 0;
    if (project.mode === 'auto') {
      const t = readJsonFile(path.join(dir, TREATMENT_JSON)) as Treatment | null;
      acts = (t?.acts ?? []).filter((a) => a.scenes.some((n) => changed.includes(n - 1))).length;
    }
    const roles = Object.fromEntries(ESTIMATE_ROLES.map((r) => [r, roleSetting(r)])) as Record<EstimateRole, {model: string; effort: string}>;
    return estimateRevoice({mode: project.mode === 'auto' ? 'auto' : 'quantitative', changed: changed.length, acts, roles});
  } catch (e) {
    log('warn', CONTEXT, 'the cost of rebuilding the changed scenes could not be estimated; the question shows none', {projectId: project.id}, e);
    return null;
  }
};

const wordsIn = (w: WhisperJson): number => (w.segments ?? []).reduce((n, s) => n + (s.words?.length ?? 0), 0);

// ---------------------------------------------------------------- the analysis

const failBeforeRebuild = async (projectId: string, dir: string, h: JobHandle, trace: string, e: unknown): Promise<void> => {
  const message = (e as Error)?.message ?? String(e);
  const state = readState(dir);
  log('error', CONTEXT, 'the voiceover could not be replaced; the project goes back to its last save', {projectId, trace, stage: state?.stage, phase: state?.phase, swapped: hasSnapshot(dir)}, e);
  try {
    if (hasSnapshot(dir)) await abandonRevoice(projectId, message);
    else await clearRevoice(dir);
  } catch (err) {
    log('error', CONTEXT, 'what the failed voiceover replacement left could not all be removed; Discard changes tries again', {projectId, trace}, err);
  }
  release(projectId, dir, false);
  await h.setBuild(ENDED()).catch((err) => log('error', CONTEXT, 'the build could not be marked as finished after a failed voiceover replacement', {projectId}, err));
  emit(projectId, dir);
  toast(projectId, 'error', `The voiceover could not be replaced: ${message}`);
};

/** The analysis, up to the question or (when no narration changed) through the swap. */
const analyse =
  (projectId: string, trace: string) =>
  async (h: JobHandle): Promise<void> => {
    const dir = projectDir(projectId);
    const next = stagingDir(dir);
    const t0 = performance.now();
    const stop = () => {
      if (h.cancelled()) throw new Cancelled();
    };
    let tStage = performance.now();
    const stage = async (s: RevoiceStage, detail: string) => {
      const prev = readState(dir)?.stage;
      if (prev && prev !== s) log('info', CONTEXT, 'stage finished', {projectId, trace, stage: prev, ms: Math.round(performance.now() - tStage)});
      tStage = performance.now();
      change(projectId, dir, (st) => {
        st.stage = s;
      });
      await h.setBuild(RUNNING(s, detail));
      log('info', CONTEXT, 'stage started', {projectId, trace, stage: s});
    };
    try {
      await h.setBuild({...RUNNING('prepare', 'Preparing the audio'), startedAt: new Date().toISOString(), finishedAt: undefined, error: undefined, sceneJobs: undefined});
      await stage('prepare', 'Preparing the audio');
      const incoming = fs.readdirSync(next).find((n) => STAGED.incoming.test(n));
      if (!incoming) throw new Error('the new recording is not in the staging folder');
      const wav = path.join(next, STAGED.voiceover);
      await revoiceDeps.normalize(path.join(next, incoming), wav);
      const duration = await revoiceDeps.probe(wav);
      if (!(duration > 0)) throw new RevoiceFailure('The new voiceover is empty.');
      log('debug', CONTEXT, 'new recording prepared', {projectId, trace, incoming, duration});
      stop();

      await stage('transcribe', 'Transcribing the new voiceover');
      let shown = 0;
      const heard = await revoiceDeps.transcribe(
        projectId,
        dir,
        duration,
        (f) => {
          const pct = Math.max(0, Math.min(100, Math.round(f * 100)));
          if (pct - shown < 2) return;
          shown = pct;
          void h.setBuild({progress: {done: pct, total: 100}}).catch((e) => log('warn', CONTEXT, 'transcription progress could not be shown', {projectId}, e));
        },
        {wav: staged(STAGED.voiceover), out: staged(STAGED.whisper)},
      );
      if (!wordsIn(heard)) throw new RevoiceFailure('The new voiceover has no words Whisper could find.');
      stop();

      await stage('diff', 'Comparing with the previous voiceover');
      const project = await loadProject(projectId);
      const fps = project.fps;
      const plan = readPlanFile(dir);
      const narrations = plan.scenes.map((s) => s.narration);
      const oldTimings = readTimings(path.join(dir, TIMINGS_JSON));
      const oldWhisper = readWhisper(path.join(dir, WHISPER_JSON));
      if (!oldTimings || !oldWhisper) throw new RevoiceFailure('The project has no transcript of its current voiceover to compare with.');
      if (oldTimings.beats.length !== narrations.length) throw new RevoiceFailure(`The project's timings have ${oldTimings.beats.length} beats but its plan has ${narrations.length} scenes; build it again first.`);
      log('debug', CONTEXT, 'comparison inputs', {projectId, trace, beats: narrations.length, oldWords: wordsIn(oldWhisper), newWords: wordsIn(heard), fps});
      const diff = diffTranscripts({narrations, oldWhisper, newWhisper: heard, oldTimings, fps});
      try {
        fs.writeFileSync(path.join(next, 'diff.json'), JSON.stringify(diff));
      } catch (e) {
        log('warn', CONTEXT, 'the comparison could not be kept in the staging folder; it is only in the log', {projectId}, e);
      }
      const changedBeats = diff.beats.filter((b) => b.changed).map((b) => b.beat);
      log('info', CONTEXT, 'voiceovers compared', {projectId, trace, changed: changedBeats, removed: diff.removed, structure: diff.structure?.kind ?? null, stats: diff.stats});
      log('debug', CONTEXT, 'comparison per beat', {projectId, trace, beats: diff.beats.map((b) => ({beat: b.beat, hard: b.hard, light: b.light, changed: b.changed, rigid: b.rigid, delta: b.delta}))});
      const question = questionOf(diff);
      const titles = plan.scenes.map((s) => s.title);
      const after = narrations.map((n, b) => diff.narration[b] ?? n);

      if (question?.kind === 'structure') {
        const beats = rowsOf(diff, titles, narrations, after, null);
        change(projectId, dir, (s) => {
          s.phase = 'asking';
          s.outcome = 'changed';
          s.beats = beats;
          s.changed = changedBeats.length;
          s.retimed = 0;
          s.total = beats.length;
          s.ask = {kind: 'structure', reason: 'empty', ...(question.scene ? {scene: question.scene} : {}), estimate: null};
        });
        await h.setBuild({detail: 'Waiting for your answer', progress: undefined});
        log('info', CONTEXT, 'question asked', {projectId, trace, kind: 'structure', reason: 'empty', scene: question.scene, ms: Math.round(performance.now() - t0)});
        return;
      }
      stop();

      await stage('align', 'Aligning the narration');
      stageNarration(dir, project, plan, after, duration);
      const out = path.join(next, STAGED.timings);
      try {
        await revoiceDeps.align(projectId, dir, MIN_MATCH_RATE, {fps, files: {wav: staged(STAGED.voiceover), script: staged(ALIGN_SCRIPT), out: staged(STAGED.timings)}});
      } catch (e) {
        if (h.cancelled() || !(e instanceof AlignmentError)) throw e;
        const beats = rowsOf(diff, titles, narrations, after, null);
        change(projectId, dir, (s) => {
          s.phase = 'asking';
          s.outcome = 'changed';
          s.beats = beats;
          s.changed = changedBeats.length;
          s.retimed = 0;
          s.total = beats.length;
          s.ask = {kind: 'structure', reason: 'align', ...(e.matchRate !== null ? {matchRate: e.matchRate} : {}), estimate: null};
        });
        await h.setBuild({detail: 'Waiting for your answer', progress: undefined});
        log('warn', CONTEXT, 'the narration could not be aligned to the new voiceover; asking for a full rebuild', {projectId, trace, matchRate: e.matchRate}, e);
        return;
      }
      const raw = readTimings(out);
      if (!raw) throw new Error('the aligner wrote no readable timings for the new voiceover');
      const rp = planRetime(oldTimings, raw, diff, fps);
      stampTimings(projectId, out, {fps, plan: rp.plan});
      const beats = rowsOf(diff, titles, narrations, after, rp);
      const retimed = beats.filter((b) => b.verdict === 'retimed').length;
      const outcome = question ? 'changed' : rp.identity ? 'same' : 'retimed';
      log('info', CONTEXT, 'outcome', {projectId, trace, outcome, changed: changedBeats.length, retimed, kept: beats.filter((b) => b.verdict === 'kept').length, cuts: rp.plan.cuts, ms: Math.round(performance.now() - t0)});
      change(projectId, dir, (s) => {
        s.beats = beats;
        s.changed = changedBeats.length;
        s.retimed = retimed;
        s.total = beats.length;
        s.outcome = outcome;
      });

      if (question) {
        const ask: RevoiceAsk = {kind: question.kind, ...(question.scene ? {scene: question.scene} : {}), ...(question.passage ? {passage: question.passage} : {}), estimate: estimateFor(project, dir, changedBeats)};
        change(projectId, dir, (s) => {
          s.phase = 'asking';
          s.ask = ask;
        });
        await h.setBuild({detail: 'Waiting for your answer', progress: undefined});
        log('info', CONTEXT, 'question asked', {projectId, trace, kind: ask.kind, scene: ask.scene, estimate: ask.estimate ? {low: ask.estimate.low, high: ask.estimate.high} : null});
        return;
      }
      stop();

      // No words changed: nothing for an agent to do.
      await swapNow(projectId, dir, h, []);
      change(projectId, dir, (s) => {
        s.phase = 'done';
        s.stage = 'finalize';
      });
      await h.setBuild(ENDED());
      release(projectId, dir, true);
      dropStaging(projectId, dir);
      toast(projectId, 'info', outcome === 'same' ? 'Voiceover replaced. No scene changed.' : `Voiceover replaced. ${plural(retimed, 'scene')} re-render${retimed === 1 ? 's' : ''} to the new timing; none was rewritten.`);
      log('info', CONTEXT, 'voiceover replaced without rebuilding a scene', {projectId, trace, outcome, retimed, ms: Math.round(performance.now() - t0)});
    } catch (e) {
      if (h.cancelled() || e instanceof Cancelled) {
        release(projectId, dir, false);
        log('info', CONTEXT, 'voiceover replacement stopped by a cancel', {projectId, trace, stage: readState(dir)?.stage});
        return;
      }
      await failBeforeRebuild(projectId, dir, h, trace, e);
    }
  };

// ---------------------------------------------------------------- the swap

/**
 * Puts the staged voiceover in place and finishes the swap: placed sounds follow their beats, the
 * writer sessions of the scenes to rebuild are forgotten (they wrote for the old words) and the
 * new state is recorded in the history. A failure inside swapIn leaves the project as it was and
 * is thrown; the steps after it are best effort and never throw.
 */
const swapNow = async (projectId: string, dir: string, h: JobHandle, rebuild: number[]): Promise<void> => {
  const state = readState(dir);
  if (!state || !state.outcome) throw new Error('the voiceover replacement has no outcome to swap in');
  const t0 = performance.now();
  await h.setBuild({detail: 'Replacing the voiceover', progress: undefined});
  const project = await loadProject(projectId);
  const old = readTimings(path.join(dir, TIMINGS_JSON));
  const duration = await revoiceDeps.probe(path.join(stagingDir(dir), STAGED.voiceover));
  hold(projectId);
  await swapIn(projectId, {outcome: state.outcome, duration, source: {rekordId: state.rekordId, rekordName: state.rekordName, export: state.export}});
  if (state.outcome !== 'same' && old) {
    const now = readTimings(path.join(dir, TIMINGS_JSON));
    if (now) await moveSounds(projectId, {old, next: now, fps: project.fps, verdicts: state.beats.map((b) => b.verdict), trace: state.id});
    else log('error', CONTEXT, 'the new timings cannot be read after the swap; placed sounds stay where they were', {projectId, trace: state.id});
  }
  const ids = rebuild.map(sceneIdForBeat);
  if (ids.length) {
    await updateMemo(dir, (m) => {
      for (const id of ids) delete m.sessions[id];
    }).catch((e) => log('warn', CONTEXT, 'the writer sessions of the scenes to rebuild could not be forgotten; a writer may continue a session about the old words', {projectId, scenes: ids}, e));
  }
  const entry = await record(dir, `revoice: new voiceover (${plural(state.changed, 'scene')} reworded)`).catch((e) => {
    log('error', CONTEXT, 'the new voiceover could not be recorded in the history; Discard still returns to the last save', {projectId}, e);
    return null;
  });
  change(projectId, dir, (s) => {
    s.phase = 'swapped';
    s.snapshot = true;
    s.ask = null;
    if (entry !== null) s.entries.push(entry);
    s.progress = Object.fromEntries(ids.map((id) => [id, {}]));
  });
  log('info', CONTEXT, 'swap done', {projectId, trace: state.id, outcome: state.outcome, rebuild: ids, entry, ms: Math.round(performance.now() - t0)});
};

// ---------------------------------------------------------------- the rebuild

const finalize = async (projectId: string, dir: string, h: JobHandle, rebuild: number[]): Promise<void> => {
  const state = readState(dir);
  if (!state) throw new Error('the record of the voiceover replacement is gone');
  change(projectId, dir, (s) => {
    s.stage = 'finalize';
  });
  await h.setBuild(RUNNING('finalize', 'Finishing'));
  await syncScenesFromDisk(projectId).catch((e) => log('warn', CONTEXT, 'the scene library could not be brought in line with the rebuilt scenes', {projectId}, e));
  const ids = rebuild.map(sceneIdForBeat);
  const timings = readTimings(path.join(dir, TIMINGS_JSON));
  // The scene written for the new words is the one each rebuilt beat shows.
  const project = await updateProject(projectId, (p) => {
    if (timings) normalizeSlots(p, timings.beats.length);
    for (const b of rebuild) {
      const slot = p.timeline.slots.find((s) => s.beat === b);
      const id = sceneIdForBeat(b);
      if (slot && p.scenes.some((s) => s.id === id)) slot.sceneId = id;
    }
  });
  dateScriptBeforeTimings(dir);
  const entry = ids.length
    ? await record(dir, `revoice: rebuilt ${ids.join(', ')}`).catch((e) => {
        log('error', CONTEXT, 'the rebuilt scenes could not be recorded in the history; Discard still returns to the last save', {projectId}, e);
        return null;
      })
    : null;
  const final = change(projectId, dir, (s) => {
    if (entry !== null) s.entries.push(entry);
    s.phase = 'done';
    delete s.error;
  });
  await h.setBuild(ENDED());
  release(projectId, dir, true);
  dropStaging(projectId, dir);

  // The completion note.
  const mine = new Set(ids);
  const retimed = final.beats.filter((b) => b.verdict === 'retimed').map((b) => b.sceneId);
  const keptChanged = final.beats.filter((b) => b.verdict === 'changed' && !mine.has(b.sceneId)).map((b) => b.sceneId);
  const variants = project.scenes.filter((s) => rebuild.includes(s.beat) && s.id !== sceneIdForBeat(s.beat) && s.id !== 'cast').map((s) => s.id);
  const lines = [`Voiceover replaced.${ids.length ? ` Rebuilt: ${ids.join(', ')}.` : ''}${retimed.length ? ` Re-rendered to the new timing: ${retimed.join(', ')}.` : ''} Save keeps this; Discard changes returns to the previous voiceover.`];
  if (keptChanged.length) lines.push(`Kept as they were although their words changed: ${keptChanged.join(', ')}.`);
  if (variants.length) lines.push(`These library scenes of rebuilt beats were left as they are and may no longer match the words: ${variants.join(', ')}.`);
  try {
    const mix = await readMix(projectId);
    const counts = new Map<string, number>();
    for (const c of mix.channels) for (const k of c.clips) if (k.anchor && rebuild.includes(k.anchor.beat)) counts.set(sceneIdForBeat(k.anchor.beat), (counts.get(sceneIdForBeat(k.anchor.beat)) ?? 0) + 1);
    const n = [...counts.values()].reduce((a, b) => a + b, 0);
    if (n) lines.push(`Sounds placed in rebuilt scenes were kept at their offsets: check ${plural(n, 'sound')} in ${[...counts.keys()].join(', ')}.`);
  } catch (e) {
    log('warn', CONTEXT, 'the sounds of the rebuilt scenes could not be counted for the completion note', {projectId}, e);
  }
  await revoiceDeps.note(projectId, lines.join('\n\n')).catch((e) => log('error', CONTEXT, 'the completion note could not be posted', {projectId}, e));
  log('info', CONTEXT, 'voiceover replacement finished', {projectId, trace: final.id, rebuilt: ids, retimed, costUsd: Math.round(final.costUsd * 100) / 100});

  // Sounds for the rebuilt scenes, as the build would add them, once the build no longer runs.
  if (project.fillAudioFx && ids.length) {
    try {
      const r = await revoiceDeps.startSound(projectId, {scenes: ids, replace: true, origin: 'revoice', trace: final.id});
      log('info', CONTEXT, 'sound effects started for the rebuilt scenes', {projectId, trace: final.id, scenes: ids, total: r.total});
    } catch (e) {
      log('warn', CONTEXT, 'sound effects could not be started for the rebuilt scenes', {projectId, trace: final.id, scenes: ids, code: (e as {code?: string}).code}, e);
      toast(projectId, 'warn', `Sound effects could not be added to the rebuilt scenes: ${(e as Error).message}`);
    }
  }
};

/** Makes the changed scenes again (resuming after the steps that are done) and finishes. A
 * failure keeps the new voiceover and leaves the replacement failed: retry, keep or discard. */
const rebuildPhase = async (projectId: string, h: JobHandle): Promise<void> => {
  const dir = projectDir(projectId);
  const start = readState(dir);
  if (!start) throw new Error('the record of the voiceover replacement is gone');
  const trace = start.id;
  const rebuild = Object.keys(start.progress)
    .map((id) => Number(id.slice(1)) - 1)
    .filter((b) => Number.isInteger(b) && b >= 0)
    .sort((a, b) => a - b);
  const before = new Map(start.beats.map((b) => [b.beat, b.before]));
  change(projectId, dir, (s) => {
    s.phase = 'agents';
    delete s.error;
  });
  hold(projectId);
  let ok = false;
  try {
    if (rebuild.length) {
      await runScoped({
        projectId,
        dir,
        trace,
        h,
        beats: rebuild,
        before: (b) => before.get(b) ?? '',
        done: (id) => readState(dir)?.progress[id] ?? {},
        finished: async (id, step) => {
          change(projectId, dir, (s) => {
            s.progress[id] = {...s.progress[id], [step]: true};
          });
        },
        stage: async (stage, detail, progress) => {
          if (readState(dir)?.stage !== stage)
            change(projectId, dir, (s) => {
              s.stage = stage;
            });
          await h.setBuild(RUNNING(stage, detail, progress));
        },
        cost: (usd) => {
          if (!(usd > 0)) return;
          try {
            change(projectId, dir, (s) => {
              s.costUsd += usd;
            });
          } catch (e) {
            log('warn', CONTEXT, 'the cost of an agent turn could not be added up', {projectId, usd}, e);
          }
        },
        deps: {
          run: revoiceDeps.run,
          fullCheck: revoiceDeps.fullCheck ? (sc) => (revoiceDeps.fullCheck as NonNullable<RevoiceDeps['fullCheck']>)(projectId, sc) : h.fullCheck,
          measureSeams: revoiceDeps.measureSeams,
          runAudit: revoiceDeps.runAudit,
        },
      });
    }
    if (h.cancelled()) throw new Cancelled();
    await finalize(projectId, dir, h, rebuild);
    ok = true;
  } catch (e) {
    if (h.cancelled() || e instanceof Cancelled) {
      log('info', CONTEXT, 'scene rebuild stopped by a cancel', {projectId, trace, stage: readState(dir)?.stage});
      return;
    }
    const message = (e as Error)?.message ?? String(e);
    log('error', CONTEXT, 'rebuilding the scenes of the new voiceover failed; the new voiceover stays, the replacement can be retried', {projectId, trace, stage: readState(dir)?.stage, progress: readState(dir)?.progress}, e);
    try {
      change(projectId, dir, (s) => {
        s.phase = 'failed';
        s.error = message;
      });
    } catch (err) {
      log('error', CONTEXT, 'the failure of the voiceover replacement could not be recorded', {projectId, trace}, err);
    }
    await h.setBuild(ENDED()).catch((err) => log('error', CONTEXT, 'the build could not be marked as finished after a failed rebuild', {projectId}, err));
  } finally {
    release(projectId, dir, ok);
  }
};

// ---------------------------------------------------------------- the creator's calls

/** Starts replacing the voiceover with `file` (a real path in the audio export folder): the file
 * is copied into staging before this returns, then the analysis runs in the background. */
export const startRevoice = async (projectId: string, body: {file: string; rekordId: string; rekordName: string}): Promise<{job: string}> => {
  await checkRevoice(projectId, 'start');
  const dir = projectDir(projectId);
  // A finished or failed replacement that was saved or discarded left nothing; a record without
  // a kept voiceover is all that can be here, and it is over.
  if (fs.existsSync(revoiceDir(dir))) await clearRevoice(dir);
  const ext = path.extname(body.file).slice(1).toLowerCase();
  if (!/^[a-z0-9]{1,8}$/.test(ext)) throw coded(badRequest('the exported file has no audio file extension'), 'bad-file');
  const next = stagingDir(dir);
  const t0 = performance.now();
  try {
    fs.mkdirSync(next, {recursive: true});
    await fs.promises.copyFile(body.file, path.join(next, `incoming.${ext}`));
  } catch (e) {
    log('error', CONTEXT, 'the exported file could not be copied into the project; nothing changed', {projectId, file: body.file}, e);
    await clearRevoice(dir).catch((err) => log('warn', CONTEXT, 'the staging folder could not be removed', {projectId}, err));
    throw e;
  }
  const project = await loadProject(projectId);
  const id = traceId('revoice');
  const now = new Date().toISOString();
  writeState(dir, {
    id,
    phase: 'analysing',
    stage: 'prepare',
    outcome: null,
    beats: [],
    changed: 0,
    retimed: 0,
    total: project.timeline.slots.length,
    ask: null,
    progress: {},
    snapshot: false,
    export: body.file,
    rekordId: body.rekordId,
    rekordName: body.rekordName,
    startedAt: now,
    updatedAt: now,
    costUsd: 0,
    entries: [],
  });
  emit(projectId, dir);
  if (!launchJob(projectId, 'revoice', analyse(projectId, id))) {
    await clearRevoice(dir);
    emit(projectId, dir);
    throw refusal(BLOCK.building);
  }
  log('info', CONTEXT, 'voiceover replacement accepted', {projectId, trace: id, export: body.file, rekordId: body.rekordId, copyMs: Math.round(performance.now() - t0)});
  return {job: id};
};

/** What the page posts to /projects/from-export to build the whole video again as a new project. */
export type FromExportBody = {path: string; name: string; brief: string; mode: Project['mode']; visuals?: Project['visuals']; fillAudioFx: boolean; rekordId: string; rekordName: string};

const notAsking = () => coded(new StudioError(409, 'The voiceover replacement is not waiting for an answer.'), 'not-asking');

/**
 * The creator's answer to the question. cancel: the new voiceover is dropped. new-project: it is
 * dropped here and the body of a new project made from it is returned. scoped: the new voiceover
 * is swapped in and the changed scenes are made again; `beats` (default: every changed beat)
 * names the ones to rebuild, the others keep their scene and only re-render.
 */
export const answerRevoice = async (projectId: string, choice: 'scoped' | 'new-project' | 'cancel', beats?: unknown): Promise<{create?: FromExportBody}> => {
  const dir = projectDir(projectId);
  const state = readState(dir);
  if (!state || state.phase !== 'asking' || !state.ask) throw notAsking();
  log('info', CONTEXT, 'question answered', {projectId, trace: state.id, kind: state.ask.kind, choice, beats});
  if (choice === 'cancel' || choice === 'new-project') {
    const project = await loadProject(projectId);
    await clearRevoice(dir);
    await settleBuild(projectId);
    emit(projectId, dir);
    if (choice === 'cancel') {
      toast(projectId, 'info', 'The voiceover was not replaced.');
      return {};
    }
    return {
      create: {
        path: state.export,
        name: `${project.name} (new voiceover)`,
        brief: project.brief,
        mode: project.mode,
        ...(project.visuals ? {visuals: project.visuals} : {}),
        fillAudioFx: !!project.fillAudioFx,
        rekordId: state.rekordId,
        rekordName: state.rekordName,
      },
    };
  }
  if (state.ask.kind === 'structure') throw coded(badRequest('Only a full rebuild, made as a new project, can take this voiceover.'), 'bad-choice');
  const changed = state.beats.filter((b) => b.verdict === 'changed').map((b) => b.beat);
  let rebuild = changed;
  if (beats !== undefined) {
    if (!Array.isArray(beats) || !beats.every((b) => Number.isInteger(b) && changed.includes(b as number))) throw coded(badRequest(`beats must list changed beats only (${changed.join(', ')})`), 'bad-beats');
    rebuild = [...new Set(beats as number[])].sort((a, b) => a - b);
  }
  const proceed = async (h: JobHandle) => {
    try {
      await h.setBuild(RUNNING('align', 'Replacing the voiceover'));
      await swapNow(projectId, dir, h, rebuild);
    } catch (e) {
      if (h.cancelled() || e instanceof Cancelled) {
        release(projectId, dir, false);
        log('info', CONTEXT, 'voiceover replacement stopped by a cancel during the swap', {projectId, trace: state.id});
        return;
      }
      await failBeforeRebuild(projectId, dir, h, state.id, e);
      return;
    }
    if (h.cancelled()) return;
    await rebuildPhase(projectId, h);
  };
  if (!launchJob(projectId, 'revoice', proceed)) throw refusal(BLOCK.building);
  return {};
};

/**
 * Stops the replacement. Before the swap the new voiceover is dropped and the project is as it
 * was; after it, the agents are stopped and the project returns to its last save (which it was
 * when the replacement started). `restored`: the last save had to be put back.
 */
export const cancelRevoice = async (projectId: string): Promise<{restored: boolean}> => {
  const dir = projectDir(projectId);
  const state = readState(dir);
  if (!state || !ACTIVE.has(state.phase)) throw coded(new StudioError(409, 'No voiceover replacement is running in this project.'), 'not-running');
  const t0 = performance.now();
  log('warn', CONTEXT, 'voiceover replacement cancelled', {projectId, trace: state.id, phase: state.phase, stage: state.stage});
  await cancelBuild(projectId);
  release(projectId, dir, false);
  let restored = false;
  if (hasSnapshot(dir)) restored = await abandonRevoice(projectId, 'stopped by the creator');
  else await clearRevoice(dir);
  await settleBuild(projectId);
  emit(projectId, dir);
  toast(projectId, 'info', restored ? 'Stopped. The project is back at its last save.' : 'The voiceover was not replaced.');
  log('info', CONTEXT, 'voiceover replacement stopped', {projectId, trace: state.id, restored, ms: Math.round(performance.now() - t0)});
  return {restored};
};

const notFailed = () => coded(new StudioError(409, 'The voiceover replacement has not failed.'), 'not-failed');

/** Continues a failed rebuild after the steps that were done. */
export const retryRevoice = async (projectId: string): Promise<void> => {
  const dir = projectDir(projectId);
  const state = readState(dir);
  if (!state || state.phase !== 'failed' || !hasSnapshot(dir)) throw notFailed();
  const project = await loadProject(projectId);
  const b = blockerOf(project, dir);
  if (b && b.code !== 'not-built') {
    log('warn', CONTEXT, 'retry of the voiceover replacement refused', {projectId, code: b.code});
    throw refusal(b);
  }
  // Active again before this returns, so Save and Discard wait for it.
  change(projectId, dir, (s) => {
    s.phase = 'agents';
    delete s.error;
  });
  const ok = launchJob(projectId, 'revoice', async (h) => {
    await h.setBuild({...RUNNING(state.stage, 'Rebuilding the changed scenes'), finishedAt: undefined, error: undefined});
    await rebuildPhase(projectId, h);
  });
  if (!ok) {
    change(projectId, dir, (s) => {
      s.phase = 'failed';
      s.error = state.error;
    });
    throw refusal(BLOCK.building);
  }
  log('info', CONTEXT, 'voiceover replacement retried', {projectId, trace: state.id, progress: state.progress});
};

/** Keeps a failed replacement as it is: the new voiceover stays, unsaved, with the scenes as far
 * as they got. */
export const dismissRevoice = async (projectId: string): Promise<void> => {
  const dir = projectDir(projectId);
  const state = readState(dir);
  if (!state || state.phase !== 'failed') throw notFailed();
  change(projectId, dir, (s) => {
    s.phase = 'done';
  });
  log('info', CONTEXT, 'failed voiceover replacement kept as it is', {projectId, trace: state.id});
};

export type OpenRekordResult = {ok: true; name: string; already: boolean} | {ok: false; status: 404 | 409 | 503; code: string; error: string};

/** Asks the application to open the Rekord project this project was made from. */
export const openRekordFor = async (projectId: string): Promise<OpenRekordResult> => {
  const project = await loadProject(projectId);
  const src = project.source;
  if (!src) return {ok: false, status: 409, code: 'not-linked', error: 'This project was not made from a Rekord recording.'};
  const t0 = performance.now();
  let r: {ok?: unknown; name?: unknown; already?: unknown; code?: unknown; reason?: unknown};
  try {
    r = ((await revoiceDeps.openRekord(src.rekordId)) ?? {}) as typeof r;
  } catch (e) {
    if ((e as {code?: unknown}).code === 'no-host') {
      log('warn', CONTEXT, 'Open in Rekord asked outside the application', {projectId});
      return {ok: false, status: 409, code: 'no-host', error: 'Open in Rekord is part of the Ensemble application; this copy of Studio runs outside it.'};
    }
    log('error', CONTEXT, 'the application could not be asked to open the Rekord project', {projectId, rekordId: src.rekordId}, e);
    return {ok: false, status: 503, code: 'unavailable', error: `Rekord could not be asked to open the project: ${(e as Error).message}`};
  }
  if (r.ok === true) {
    log('info', CONTEXT, 'Rekord project opened', {projectId, rekordId: src.rekordId, already: r.already === true, ms: Math.round(performance.now() - t0)});
    return {ok: true, name: typeof r.name === 'string' ? r.name : src.rekordName, already: r.already === true};
  }
  const reason = typeof r.reason === 'string' ? r.reason : 'Rekord did not open the project.';
  log('warn', CONTEXT, 'Rekord did not open the project', {projectId, rekordId: src.rekordId, code: r.code, reason});
  if (r.code === 'gone') return {ok: false, status: 404, code: 'gone', error: `The Rekord project “${src.rekordName}” no longer exists.`};
  if (r.code === 'refused') return {ok: false, status: 409, code: 'refused', error: reason};
  return {ok: false, status: 503, code: 'unavailable', error: reason};
};

/** At start-up, before interrupted builds are marked failed: every replacement a previous run
 * left unfinished is put into a state the creator can continue, keep or discard from. */
export const recoverRevoices = async (): Promise<void> => {
  let projects: Awaited<ReturnType<typeof listProjects>>;
  try {
    projects = await listProjects();
  } catch (e) {
    log('error', CONTEXT, 'the projects could not be listed to recover voiceover replacements', {}, e);
    return;
  }
  let looked = 0;
  for (const p of projects) {
    try {
      const r = await recoverRevoice(p.id);
      if (r === 'none') continue;
      looked++;
      // A replacement that is over leaves no running build marked as one.
      await settleBuild(p.id);
    } catch (e) {
      log('error', CONTEXT, 'a voiceover replacement of a previous run could not be recovered; Discard changes returns the project to its last save', {projectId: p.id}, e);
    }
  }
  log(looked ? 'info' : 'debug', CONTEXT, 'voiceover replacements of a previous run looked at', {projects: projects.length, looked});
};
