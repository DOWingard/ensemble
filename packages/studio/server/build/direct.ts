// The director of an auto build: one tool-less agent reasons over the whole recording and writes
// the treatment (thesis, world, cast, acts, set pieces, and per scene the verbatim narration, the
// point, the register and the visual idea). Its narration is validated exactly like the plain
// planner's, with one corrective resume of the same session when the result is unusable.
import {randomUUID} from 'node:crypto';
import type {ClaudeRunOptions} from '../agent/claude';
import {CONFIG} from '../config';
import {log} from '../log';
import {directorFeedbackPrompt, directorPrompt} from '../prompts';
import type {Plan, RunClaudeFn} from './plan';
import {inventoryBlock} from '../verse/inventory';
import {pinnedVerse} from '../verse/pin';
import {reuseVerseOf} from './reuse';
import {treatmentSchema, validateTreatment} from './story';
import {formatTranscript, heardTokens, type AlignStats, type WhisperJson} from './text';
import {readStageplay} from './stageplay';
import {characterIds, directorStageplayBlock, retimePlay} from './stageplayPrompt';
import type {ChannelBrief, ProjectVisuals, Treatment, VerseRegistry} from '../../shared/types';
import {styleFileOf} from '../style';

export type DirectorInput = {
  projectId: string;
  dir: string;
  whisper: WhisperJson;
  /** The creator's notes with any resolved `<keyword>` blocks. */
  brief: string;
  durationSec: number;
  /** How graphic scenes are staged; the treatment's scene dimensions are validated against it. */
  visuals: ProjectVisuals;
  /** The project's channel: the stacks the director chooses among per scene, and the primary one. */
  channel: ChannelBrief;
  feedback?: string;
  /** A project voiced from a stage play: the Channelverse ids its build made for the play's
   * characters, by cast key. */
  stageplayIds?: Record<string, string>;
  run: RunClaudeFn;
  timeoutMs?: number;
};
export type DirectorOutput = {treatment: Treatment; plan: Plan; warnings: string[]; stats: AlignStats | null; costUsd: number; attempts: number; sessionId: string};

const DIRECTOR_TIMEOUT_MS = 25 * 60_000;

const tryParseJson = (text: string | undefined): unknown => {
  const m = text?.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch (e) {
    log('warn', 'build:direct', 'director text is not JSON (no structured output either)', {chars: text?.length}, e);
    return null;
  }
};

/** The stage play the recording was voiced from, laid on the transcript, with the Channelverse
 * ids of its characters as the pin holds them; undefined for a project without one. */
const stageplayForDirector = (input: DirectorInput, registry: VerseRegistry | null): string | undefined => {
  const play = readStageplay(input.dir);
  if (!play) return undefined;
  const context = {projectId: input.projectId, role: 'director'};
  const timed = retimePlay(play, heardTokens(input.whisper), context);
  const ids = characterIds(play, registry, input.channel.stacks, input.stageplayIds);
  const block = directorStageplayBlock(timed, ids, context);
  log('info', 'build:direct', 'the director is given the stage play', {...context, chars: block.length, aligned: timed.aligned, characters: Object.fromEntries(ids.map((x) => [x.key, x.id]))});
  return block;
};

export const runDirector = async (input: DirectorInput): Promise<DirectorOutput> => {
  // The Channelverse as the build pinned it: what the director may reuse, and what it is checked against.
  const pin = pinnedVerse(input.dir);
  const verse = reuseVerseOf(input.dir, pin);
  const ctx = {projectId: input.projectId, visuals: input.visuals, channel: input.channel.type, allowed: input.channel.stacks.join(','), verseEntries: pin?.registry.entries.length ?? null};
  if (!pin) log('warn', 'build:direct', 'the build has no pinned Channelverse; the director reuses nothing', ctx);
  const transcript = formatTranscript(input.whisper);
  const stageplay = stageplayForDirector(input, pin?.registry ?? null);
  const base: ClaudeRunOptions = {
    label: `build:direct:${input.projectId}`,
    cwd: input.dir,
    prompt: directorPrompt({
      transcript,
      brief: input.brief,
      durationSec: input.durationSec,
      visuals: input.visuals,
      feedback: input.feedback,
      verse: inventoryBlock(pin, {allowed: input.channel.stacks, visuals: input.channel.stacks.includes('math') ? input.visuals : null, script: `${input.brief}\n${transcript}`, role: 'director'}),
      ...(stageplay ? {stageplay} : {}),
      styleFile: styleFileOf(input.dir),
    }),
    tools: '',
    jsonSchema: treatmentSchema(input.channel.stacks),
    model: CONFIG.directorModel,
    effort: CONFIG.directorEffort,
    timeoutMs: input.timeoutMs ?? DIRECTOR_TIMEOUT_MS,
  };
  let costUsd = 0;
  let sessionId: string = randomUUID();
  const t0 = performance.now();
  let result = await input.run({...base, sessionId});
  costUsd += result.costUsd ?? 0;
  for (let attempt = 1; ; attempt++) {
    if (!result.ok) {
      log('error', 'build:direct', 'director run failed', {...ctx, attempt, error: result.error, text: result.text?.slice(0, 500)});
      throw new Error(`the director failed: ${result.error ?? 'no result'}`);
    }
    const raw = result.structured ?? tryParseJson(result.text);
    const v = validateTreatment(raw, input.whisper, undefined, input.visuals, {channel: input.channel, verse});
    log(v.treatment ? 'info' : 'warn', 'build:direct', 'treatment validated', {
      ...ctx,
      attempt,
      scenes: Array.isArray((raw as {scenes?: unknown[]})?.scenes) ? (raw as {scenes: unknown[]}).scenes.length : 0,
      dimensions: v.treatment ? v.treatment.scenes.map((s) => s.dimension).join(',') : undefined,
      stacks: v.treatment ? v.treatment.scenes.map((s) => s.stack).join(',') : undefined,
      reused: v.treatment ? [...v.treatment.cast, ...v.treatment.world.places].filter((e) => e.from).map((e) => e.id) : undefined,
      fatal: v.fatal,
      warnings: v.warnings,
      matchRate: v.stats?.matchRate,
      coverage: v.stats?.coverage,
      ms: Math.round(performance.now() - t0),
    });
    if (v.treatment && v.plan) return {treatment: v.treatment, plan: v.plan, warnings: v.warnings, stats: v.stats, costUsd, attempts: attempt, sessionId: result.sessionId || sessionId};
    if (attempt >= 2) throw new Error(`the director's treatment is still unusable after a correction: ${v.fatal.join(' ').slice(0, 800)}`);
    log('warn', 'build:direct', 'treatment unusable; asking the director for a corrected treatment', {...ctx, problems: v.fatal});
    sessionId = result.sessionId || sessionId;
    result = await input.run({...base, prompt: directorFeedbackPrompt(v.fatal.map((f) => `- ${f}`).join('\n')), resume: sessionId});
    costUsd += result.costUsd ?? 0;
  }
};
