// Scene writers and repair turns of the build: a Claude Code session with its own --session-id
// (remembered per scene in .studio/build/state.json so a repair can resume it), the project tool
// policy, and the scene-writer prompt with each beat's words, plan and neighbours. Each scene is
// built on one stack: its writer is told that stack's contract, what the project holds for it and
// nothing about the others.
//
// An auto build has one writer per run: the scenes of one act on one stack, in the order they play
// (writerRuns). What stays on screen across the cuts inside an act must be identical on both sides,
// and a writer that writes both sides copies its own values. A scene such a session leaves
// unwritten is written by a session of its own (writeScene), as every scene of a build without
// acts is.
//
// In a project voiced from a stage play each writer is also told what the play has happen while its
// scene plays, laid on the voice timings, and its scene counts as written only for the part of the
// play it was written from: a change there has it written again. A repair turn resumes the writer's
// session, which already holds that part.
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {formatSceneHeader} from '../../shared/sceneHeader';
import {DEFAULT_STACK, STACKS, type SceneDesign, type StackId, type Treatment, type VoiceTimings} from '../../shared/types';
import {projectToolPolicy, type ClaudeResult, type ClaudeRunOptions} from '../agent/claude';
import type {Diagnostic} from '../check';
import {CONFIG} from '../config';
import {log} from '../log';
import {fadeFrames as fadeFramesOf, readSceneTransitions} from '../export/transitions';
import {actWriterPrompt, craftSystemBlock, repairPrompt, sceneWriterAutoPrompt, sceneWriterPrompt, SCENE_WRITER_SYSTEM, type ActWriterSceneInput, type SceneWriterAutoPromptInput} from '../prompts';
import {allowedStackIds, stackOfScene, stackWriterContext} from '../stacks';
import {styleFileOf} from '../style';
import {listKernelSheets} from './kernel';
import {placeComponent, placeConst, placesOf} from './places';
import {describePalette, type Plan, type RunClaudeFn} from './plan';
import {sceneFileValid, updateMemo, type SceneSession} from './scaffold';
import {readStageplay} from './stageplay';
import {heardOf, retimePlay, treatmentCastOf, writerStageplayBlock, type WriterStageplay} from './stageplayPrompt';
import {stackOfRow} from './story';
import {beatSlots, sceneWords} from './timing';

export const SCENE_TIMEOUT_MS = 20 * 60_000;
export const REPAIR_TIMEOUT_MS = 10 * 60_000;
/** Scenes one writer session of an auto build writes at most: more, and the session's context and
 * its length grow past what one sitting holds well. */
export const ACT_WRITER_MAX_SCENES = 6;
/** A writer of several scenes gets this long plus RUN_TIMEOUT_PER_SCENE_MS for each scene. A scene
 * takes a writer about three minutes of its own work; the rest is room for slow stills and fixes. */
export const RUN_TIMEOUT_BASE_MS = 10 * 60_000;
export const RUN_TIMEOUT_PER_SCENE_MS = 6 * 60_000;
/** How often a run's scene files are looked at while its writer works. */
const RUN_POLL_MS = 400;

/** Build scene id for a beat: beat 0 → s01. */
export const sceneIdForBeat = (beat: number) => `s${String(beat + 1).padStart(2, '0')}`;

/** PascalCase component name from the scene title, always ending in "Scene" so it can never
 * collide with an imported identifier (Title, Text, Label, Node…). */
export const componentName = (title: string, beat: number): string => {
  const words = title
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 4)
    .map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase());
  const base = words.join('');
  return /^[A-Z]/.test(base) ? `${base}Scene` : `Scene${String(beat + 1).padStart(2, '0')}`;
};

export type SceneJobContext = {
  projectId: string;
  dir: string;
  plan: Plan;
  timings: VoiceTimings;
  fps: number;
  run: RunClaudeFn;
  model?: string;
  /** Auto mode: writers implement the approved design of their scene inside the treatment's world. */
  story?: {treatment: Treatment; designs: Map<number, SceneDesign>; castIds: string[]};
  /** House rules block for the system prompt ('' or absent: none). */
  houseRules?: string;
  /** What each beat's writer is told of the project's stage play (writerStageplay), worked out the
   * first time it is asked for; absent or null for a project without one. */
  stageplay?: () => (WriterStageplay | undefined)[] | null;
};

/**
 * What each beat's writer is told of the project's stage play, by beat, laid on the voice timings;
 * null for a project without one or with one that cannot be read. A play that cannot be laid on the
 * recording keeps the times it was voiced with (the designers of the same build get it so too) and
 * says so. `treatment`: an auto build's, whose cast components the play's characters are mapped to
 * (each scene only to its own stack's); `created`: the Channelverse ids the build made for them.
 * `quiet`: only deciding whether scenes stand, so nothing is logged above debug.
 */
export const writerStageplay = (o: {projectId: string; dir: string; timings: VoiceTimings; fps: number; treatment?: Treatment | null; created?: Record<string, string>; quiet?: boolean}): (WriterStageplay | undefined)[] | null => {
  const context = {projectId: o.projectId, role: 'writer'};
  try {
    const play = readStageplay(o.dir);
    if (!play) return null;
    const timed = retimePlay(play, heardOf(o.timings.words), context);
    if (!timed.aligned) log(o.quiet ? 'debug' : 'warn', 'build:generate', 'the stage play could not be laid on the recording; the scene writers get it with the times it was voiced with', {...context, ...timed.stats});
    const slots = beatSlots(o.timings, o.fps);
    const blocks = slots.map((slot, beat) => {
      const row = o.treatment?.scenes[beat];
      const cast = o.treatment && row ? treatmentCastOf(play, o.treatment.cast.filter((c) => stackOfRow(c) === stackOfRow(row)), o.created) : [];
      const window = {from: slot.start, to: slot.start + slot.frames / o.fps, last: beat === slots.length - 1, fps: o.fps, frames: slot.frames};
      return writerStageplayBlock(timed, window, cast, {...context, scene: sceneIdForBeat(beat)});
    });
    const rows = Object.fromEntries(blocks.map((b, beat) => [sceneIdForBeat(beat), b?.rows ?? 0]));
    log(o.quiet ? 'debug' : 'info', 'build:generate', 'the scene writers are given the stage play', {...context, aligned: timed.aligned, rows});
    blocks.forEach((b, beat) => log('debug', 'build:generate', 'the stage play of a scene', {...context, scene: sceneIdForBeat(beat), chars: b?.text.length ?? 0, text: b?.text ?? null}));
    return blocks;
  } catch (e) {
    log(o.quiet ? 'debug' : 'warn', 'build:generate', 'the stage play could not be prepared for the scene writers; they write without it', context, e);
    return null;
  }
};

/** Whether a beat's scene stands as written: its file is valid, its writer did not leave it
 * unfinished, and it was written from the part of the stage play its writer would be told now
 * (none, for a project without a play). */
export const sceneStands = (dir: string, beat: number, session: SceneSession | undefined, play: WriterStageplay | undefined): boolean =>
  sceneFileValid(dir, sceneIdForBeat(beat), beat) && session?.done !== false && session?.play === play?.key;

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** The video's scenes with the writer's own marked: one beat, or the beats of a run. */
const outlineFor = (plan: Plan, beat: number | number[]) => {
  const own = new Set(typeof beat === 'number' ? [beat] : beat);
  return (
    `Scenes of the video (→ = ${typeof beat === 'number' ? 'this one' : 'yours'}):\n` +
    plan.scenes.map((s, i) => `${own.has(i) ? '→' : ' '} ${i + 1}. ${sceneIdForBeat(i)} "${s.title}": ${s.intent}`).join('\n')
  );
};

const neighboursFor = (plan: Plan, beat: number) => {
  const part = (i: number, label: string) => {
    const s = plan.scenes[i];
    if (!s) return `${label}: none (this is the ${label === 'Previous scene' ? 'first' : 'last'} scene).`;
    return `${label} (${sceneIdForBeat(i)} "${s.title}"): narration "${clip(s.narration, 400)}". Visual: ${s.visual}`;
  };
  return [part(beat - 1, 'Previous scene'), part(beat + 1, 'Next scene')].join('\n\n');
};

const baseOptions = (ctx: SceneJobContext, label: string): Omit<ClaudeRunOptions, 'prompt'> => ({
  label,
  cwd: ctx.dir,
  appendSystemPrompt: (ctx.story ? SCENE_WRITER_SYSTEM + craftSystemBlock(styleFileOf(ctx.dir)) : SCENE_WRITER_SYSTEM) + (ctx.houseRules ?? ''),
  ...projectToolPolicy(ctx.dir),
  model: ctx.model ?? CONFIG.writerModel,
  effort: CONFIG.writerEffort,
});

const fadeEdges = (t: Treatment, beat: number) => ({
  fadeIn: beat === 0 || t.scenes[beat]?.transitionIn === 'fade',
  fadeOut: !t.scenes[beat + 1] || t.scenes[beat + 1].transitionIn === 'fade',
});

/** Rendered kernel pages of one stack as project-relative paths, for the writer to Read on demand
 * (not attached): a page shows what scenes of its own stack are drawn with. */
const kernelPagesOf = (dir: string, stack: StackId): string[] => {
  try {
    return listKernelSheets(dir)
      .filter((s) => stackOfScene(dir, s.id) === stack)
      .map((s) => path.relative(dir, s.file).split(path.sep).join('/'));
  } catch (e) {
    log('warn', 'build:generate', 'kernel pages unreadable; the writer prompt names none', {dir, stack}, e);
    return [];
  }
};

type Story = NonNullable<SceneJobContext['story']>;

/** The header line of a beat's scene file on `stack`. */
const headerOf = (ctx: SceneJobContext, beat: number, stack: StackId): string => formatSceneHeader({beat, title: ctx.plan.scenes[beat].title, stack}, allowedStackIds(ctx.dir));

/**
 * What the shared cast and the places of an auto build mean to a scene's writer. `common` is the
 * same for every scene of one stack; `scene` says what holds for this scene alone (the variants of
 * its dimension, the places it is set in). `whole` is the two as a writer of this scene alone reads
 * them. The shared cast and the places of shared/world are the default stack's; a scene of another
 * stack is told what its own stack shares instead (its assets, through `shared`).
 */
const castParts = (ctx: SceneJobContext, story: Story, beat: number): {common: string; scene: string; whole: string} => {
  const t = story.treatment;
  const row = t.scenes[beat];
  const design = story.designs.get(beat + 1);
  const dim = design?.dimension ?? row.dimension;
  const own = stackOfRow(row) === DEFAULT_STACK;
  const ownCast = t.cast.filter((c) => stackOfRow(c) === DEFAULT_STACK);
  const built = own && story.castIds.length > 0 && ownCast.length > 0;
  const castHead = `Cast (\`../shared/cast\`, already built and checked; import, never redefine or edit): ${ownCast.map((c) => `\`${c.id}\` (${c.kind}) ${c.description}`).join('; ')}.`;
  const castDim = `This is a ${dim.toUpperCase()} scene: use the cast's ${dim === '3d' ? '3D variants (`<Name>3D`, from `<id>.3d.tsx`)' : '2D components (`<Name>`, from `<id>.tsx`)'}.`;
  const castTail = 'Read `shared/cast/index.ts` for each component\'s props before using it.';
  const noCast = 'This video has no shared cast: draw any figure or prop inside your scene file.';
  const places = own ? placesOf(t).filter((p) => stackOfRow(p) === DEFAULT_STACK) : [];
  const here = design?.places ?? [];
  const placesHead = places.length
    ? `Places (\`../shared/world\`, built once from the treatment and checked; import, never redefine or edit): ${places
        .map((p) => `\`${p.id}\` (${p.dimension.toUpperCase()}): \`${placeComponent(p)}\` from \`../shared/world/${p.id}${p.dimension === '3d' ? '.3d' : ''}\`, its numbers \`${placeConst(p.id)}\`${p.generator ? ` and buildings \`${placeConst(p.id)}_LAYOUT\`` : ''} from \`../shared/world/${p.id}.anchors\``)
        .join('; ')}.`
    : '';
  const placesHere = !places.length
    ? ''
    : here.length
      ? `This scene is set in ${here.map((id) => `\`${id}\``).join(', ')}: draw it with its component and take every position the design gives relative to an anchor from \`<PLACE>.anchors\`. Never call \`City3D\` or \`cityLayout\` yourself (\`check\` rejects it in a scene set in a place).`
      : 'This scene is set in none of them.';
  const castBlock = !own ? '' : built ? `${castHead} ${castDim} ${castTail}` : noCast;
  const placesBlock = places.length ? `\n\n${placesHead} ${placesHere}` : '';
  return {
    common: (!own ? '' : built ? `${castHead} ${castTail}` : noCast) + (places.length ? `\n\n${placesHead}` : ''),
    scene: [built ? castDim : '', placesHere].filter(Boolean).join(' '),
    whole: castBlock + placesBlock,
  };
};

/** What a writer is told about one scene of an auto build, whoever writes the scenes around it:
 * its header, length, edges, design, words, part of the stage play and neighbours. */
const sceneFields = (
  ctx: SceneJobContext,
  story: Story,
  beat: number,
  header: string,
  frames: number,
  play: WriterStageplay | undefined,
): Pick<SceneWriterAutoPromptInput, 'sceneId' | 'sceneFile' | 'component' | 'beat' | 'header' | 'frames' | 'narration' | 'register' | 'dimension' | 'edgeIn' | 'edgeOut' | 'design' | 'words' | 'neighbours' | 'stageplay'> => {
  const t = story.treatment;
  const row = t.scenes[beat];
  const sceneId = sceneIdForBeat(beat);
  const stack = stackOfRow(row);
  const design = story.designs.get(beat + 1);
  const edges = fadeEdges(t, beat);
  // The fades the runtime adds at act boundaries are the style's, so the writer is told those.
  const fades = readSceneTransitions(ctx.dir);
  const fade = fadeFramesOf(fades, ctx.fps);
  const neighbour = (i: number, label: string) => {
    const r = t.scenes[i];
    if (!r) return `${label}: none.`;
    const d = story.designs.get(i + 1);
    const other = stackOfRow(r);
    const kind = other === DEFAULT_STACK ? `${r.register}, ${r.dimension.toUpperCase()}` : `${STACKS[other].label} stack`;
    // Across a change of stack the cut shows another picture: there is no frame to match.
    const edge =
      other !== stack
        ? ' It is built on another stack, so the cut between you shows a picture of its own.'
        : d
          ? ` ${label === 'Previous scene' ? 'Its last frame' : 'Its first frame'}: "${label === 'Previous scene' ? d.handover.lastFrame : d.handover.firstFrame}".`
          : '';
    return `${label} (${sceneIdForBeat(i)} "${r.title}", ${kind}): ${r.idea}${edge}`;
  };
  return {
    sceneId,
    sceneFile: `scenes/${sceneId}.tsx`,
    component: componentName(row.title, beat),
    beat,
    header,
    frames,
    narration: row.narration,
    register: row.register,
    dimension: design?.dimension ?? row.dimension,
    edgeIn: edges.fadeIn ? `fades in from black over the first ${fade.tin} frames (${fades.fadeIn} s; an act starts here).` : `hard ${row.transitionIn} from the previous scene: frame 0 is fully composed, nothing fades in.`,
    edgeOut: edges.fadeOut ? `fades to black over the last ${fade.tout} frames (${fades.fadeOut} s; an act ends here).` : 'hard cut into the next scene: the last frame is its first frame, nothing fades out.',
    design: design ? JSON.stringify(design, null, 1) : `(design/${sceneId}.json is missing: implement the treatment's idea for this scene: ${row.idea})`,
    words: sceneWords(ctx.timings, ctx.fps, beat),
    neighbours: [neighbour(beat - 1, 'Previous scene'), neighbour(beat + 1, 'Next scene')].join('\n'),
    ...(play ? {stageplay: play.text} : {}),
  };
};

/** What every scene of one stack is told about the video and the project: the world, the outline
 * with the writer's own scenes marked, the colours, the kernel pages and what the stack shares. */
const sharedFields = (
  ctx: SceneJobContext,
  story: Story,
  stack: StackId,
  beats: number | number[],
): Pick<SceneWriterAutoPromptInput, 'sceneCount' | 'fps' | 'videoTitle' | 'stack' | 'shared' | 'world' | 'outline' | 'palette' | 'kernelPages' | 'styleFile'> => {
  const t = story.treatment;
  const own = stack === DEFAULT_STACK;
  return {
    sceneCount: t.scenes.length,
    fps: ctx.fps,
    videoTitle: t.title,
    stack,
    ...(own ? {} : {shared: stackWriterContext(ctx.dir, stack)}),
    world: `Thesis: ${t.thesis}\nWorld: ${t.world.setting}. Metaphor: ${t.world.metaphor}.${t.world.rules.length ? `\nRules of the world: ${t.world.rules.join(' · ')}` : ''}`,
    outline: outlineFor(ctx.plan, beats),
    // The palette module is the default stack's; another stack cuts its colours from the style.
    palette: own ? describePalette(ctx.plan) : `- (none to import: a ${STACKS[stack].label} scene takes every colour from the style through its stack, as ${STACKS[stack].docs.project.stack} says, and imports nothing from \`../shared/palette\`)`,
    kernelPages: kernelPagesOf(ctx.dir, stack),
    styleFile: styleFileOf(ctx.dir),
  };
};

/** The auto-mode writer prompt: the approved design plus the world, cast and neighbours' handovers. */
const autoPrompt = (ctx: SceneJobContext, story: Story, beat: number, header: string, frames: number, play: WriterStageplay | undefined, resumeNote?: string) =>
  sceneWriterAutoPrompt({
    ...sharedFields(ctx, story, stackOfRow(story.treatment.scenes[beat]), beat),
    ...sceneFields(ctx, story, beat, header, frames, play),
    cast: castParts(ctx, story, beat).whole,
    previous: previousCut(ctx, story, beat),
    resumeNote,
  });

/** The scene an auto-mode scene follows inside its act (null at an act start or the first beat). */
export const actPredecessor = (t: Treatment, beat: number): number | null =>
  beat > 0 && t.scenes[beat] && t.scenes[beat].transitionIn !== 'fade' ? beat - 1 : null;

/**
 * The scene whose last frame an auto-mode scene continues from: the latest earlier scene of the
 * same act on the same stack (null when there is none). That is the scene just before it, except
 * after an insert of another stack, which is joined by plain cuts and carries nothing across: the
 * scene after the insert picks its own stack's picture up where the scene before the insert left
 * it. Scene writers run in this order so each can copy what stays on screen from that scene's code
 * instead of re-deriving it from the design's prose.
 */
export const continuityPredecessor = (t: Treatment, beat: number): number | null => {
  const stack = stackOfRow(t.scenes[beat]);
  for (let b = beat; b > 0 && actPredecessor(t, b) !== null; b--) if (stackOfRow(t.scenes[b - 1]) === stack) return b - 1;
  return null;
};

/** Every cut inside an act between two scenes of one stack as a seam: the outgoing scene's last
 * frame against the incoming frame 0. A cut between two stacks changes the picture on purpose and
 * is not a seam. */
export const inActSeamPairs = (t: Treatment, timings: VoiceTimings, fps: number): {from: string; to: string; fromFrame: number}[] => {
  const slots = beatSlots(timings, fps);
  return t.scenes.flatMap((row, beat) => {
    const prev = actPredecessor(t, beat);
    if (prev === null || !slots[prev] || stackOfRow(t.scenes[prev]) !== stackOfRow(row)) return [];
    return [{from: sceneIdForBeat(prev), to: sceneIdForBeat(beat), fromFrame: Math.max(0, slots[prev].frames - 1)}];
  });
};

const TRANSITION_WORDS: Record<string, string> = {cut: 'hard cut', camera: 'camera handover (the move continues across the cut)', match: 'match cut'};

/** The cut into a beat's scene from the scene it continues. `own`: that scene is written by the
 * same writer just before this one, so it counts as written though its file is not there yet. */
const previousCut = (ctx: SceneJobContext, story: Story, beat: number, own = false): NonNullable<ActWriterSceneInput['previous']> | undefined => {
  const prev = continuityPredecessor(story.treatment, beat);
  if (prev === null) return undefined;
  const sceneId = sceneIdForBeat(prev);
  const slot = beatSlots(ctx.timings, ctx.fps)[prev];
  const written = own || (!!slot && sceneFileValid(ctx.dir, sceneId, prev));
  if (!written) log('warn', 'build:generate', 'previous scene of the act is not written; the writer follows the design handover alone', {projectId: ctx.projectId, sceneId: sceneIdForBeat(beat), previous: sceneId});
  const transition = story.treatment.scenes[beat].transitionIn;
  // The scenes of another stack between the two, when the scene picks up after an insert.
  const between = Array.from({length: beat - prev - 1}, (_, k) => sceneIdForBeat(prev + 1 + k));
  return {sceneId, lastFrame: Math.max(0, (slot?.frames ?? 1) - 1), transition: TRANSITION_WORDS[transition] ?? transition, written, ...(own ? {own} : {}), ...(between.length ? {across: between} : {})};
};

export type SceneWriteOutcome = {sceneId: string; ok: boolean; attempts: number; costUsd: number; error?: string};

/** Writes the scene of `beat`, with one retry (fresh session) when the first attempt fails.
 * `note`: said to the writer after its brief (a scene written again for new words is told what
 * around it is finished and must not change). */
export const writeScene = async (ctx: SceneJobContext, beat: number, opts: {resumeExisting: boolean; onStart?: () => void; note?: string}): Promise<SceneWriteOutcome> => {
  const sceneId = sceneIdForBeat(beat);
  const s = ctx.plan.scenes[beat];
  const slot = beatSlots(ctx.timings, ctx.fps)[beat];
  if (!s || !slot) return {sceneId, ok: false, attempts: 0, costUsd: 0, error: `beat ${beat} is missing from the plan or the timings`};
  const stack = ctx.story ? stackOfRow(ctx.story.treatment.scenes[beat]) : DEFAULT_STACK;
  const header = formatSceneHeader({beat, title: s.title, stack}, allowedStackIds(ctx.dir));
  const play = ctx.stageplay?.()?.[beat];
  const promptFor = (resumeNote?: string) =>
    ctx.story ? autoPrompt(ctx, ctx.story, beat, header, slot.frames, play, resumeNote) : sceneWriterPrompt({
      sceneId,
      sceneFile: `scenes/${sceneId}.tsx`,
      component: componentName(s.title, beat),
      beat,
      sceneCount: ctx.plan.scenes.length,
      header,
      frames: slot.frames,
      fps: ctx.fps,
      videoTitle: ctx.plan.title,
      narration: s.narration,
      intent: s.intent,
      visual: s.visual,
      cues: s.cues,
      words: sceneWords(ctx.timings, ctx.fps, beat),
      outline: outlineFor(ctx.plan, beat),
      neighbours: neighboursFor(ctx.plan, beat),
      palette: describePalette(ctx.plan),
      resumeNote,
      styleFile: styleFileOf(ctx.dir),
      ...(play ? {stageplay: play.text} : {}),
    });
  let costUsd = 0;
  let lastError = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const sessionId = randomUUID();
    const note =
      attempt > 1
        ? `Note: a previous attempt at this scene failed (${clip(lastError, 300)}). \`scenes/${sceneId}.tsx\` may exist partially: Read it first and complete or rewrite it.`
        : opts.resumeExisting
          ? `Note: \`scenes/${sceneId}.tsx\` exists from an interrupted build. Read it first and complete or repair it rather than starting over.`
          : undefined;
    await updateMemo(ctx.dir, (m) => {
      m.sessions[sceneId] = {sessionId, done: false, attempts: attempt, updatedAt: new Date().toISOString()};
    });
    const t0 = performance.now();
    try {
      opts.onStart?.();
    } catch (e) {
      log('warn', 'build:generate', 'scene start callback failed', {projectId: ctx.projectId, sceneId}, e);
    }
    log('info', 'build:generate', 'scene writer started', {projectId: ctx.projectId, sceneId, beat, stack, attempt, sessionId, frames: slot.frames, ...(play ? {stageplayRows: play.rows} : {})});
    let result: ClaudeResult | null = null;
    try {
      const prompt = opts.note ? `${promptFor(note)}\n\n${opts.note.trim()}\n` : promptFor(note);
      result = await ctx.run({...baseOptions(ctx, `build:scene:${ctx.projectId}:${sceneId}`), prompt, sessionId, timeoutMs: SCENE_TIMEOUT_MS});
      costUsd += result.costUsd ?? 0;
    } catch (e) {
      lastError = (e as Error).message;
      log('error', 'build:generate', 'scene writer run failed', {projectId: ctx.projectId, sceneId, attempt, sessionId, ms: Math.round(performance.now() - t0)}, e);
    }
    const fileOk = sceneFileValid(ctx.dir, sceneId, beat);
    if (result?.ok && fileOk) {
      await updateMemo(ctx.dir, (m) => {
        m.sessions[sceneId] = {sessionId, done: true, attempts: attempt, updatedAt: new Date().toISOString(), ...(play ? {play: play.key} : {})};
      });
      log('info', 'build:generate', 'scene written', {projectId: ctx.projectId, sceneId, attempt, ms: Math.round(performance.now() - t0), costUsd: result.costUsd});
      return {sceneId, ok: true, attempts: attempt, costUsd};
    }
    if (result) lastError = !result.ok ? result.error || 'the agent reported an error' : `the agent finished without a valid scenes/${sceneId}.tsx (header with beat=${beat}${stack === DEFAULT_STACK ? '' : ` and stack=${stack}`} and a named default export)`;
    await updateMemo(ctx.dir, (m) => {
      m.sessions[sceneId] = {sessionId, done: false, attempts: attempt, updatedAt: new Date().toISOString(), error: clip(lastError, 500)};
    });
    log(attempt < 2 ? 'warn' : 'error', 'build:generate', attempt < 2 ? 'scene writer failed; retrying with a fresh session' : 'scene writer failed twice', {
      projectId: ctx.projectId,
      sceneId,
      attempt,
      error: lastError,
      fileOk,
    });
  }
  return {sceneId, ok: false, attempts: 2, costUsd, error: lastError};
};

// ---------- one writer per run of scenes ----------

/** The scenes one writer session of an auto build writes: scenes of one act on one stack, in the
 * order they play. `after`: the run that holds the scenes just before these on the same stack in
 * the same act (a stretch longer than a session holds is split), by id; this run starts when that
 * one has finished and continues from its last scene's file. */
export type WriterRun = {id: string; act: string; stack: StackId; beats: number[]; after: string | null};

const runIdOf = (beats: number[]) => (beats.length > 1 ? `${sceneIdForBeat(beats[0])}-${sceneIdForBeat(beats[beats.length - 1])}` : sceneIdForBeat(beats[0]));

/**
 * The writer runs of a treatment. A run follows continuityPredecessor: within an act, each scene
 * joins the run of the latest earlier scene on its stack, so a scene after an insert of another
 * stack stays with the scenes whose picture it continues, and the insert is a run of its own. A
 * stretch of more than `max` scenes is split into consecutive runs of even length.
 */
export const writerRuns = (t: Treatment, max = ACT_WRITER_MAX_SCENES): WriterRun[] => {
  const stretches: number[][] = [];
  const stretchOf = new Map<number, number[]>();
  t.scenes.forEach((_, beat) => {
    const prev = continuityPredecessor(t, beat);
    const stretch = prev === null ? undefined : stretchOf.get(prev);
    if (stretch) stretch.push(beat);
    else stretches.push([beat]);
    stretchOf.set(beat, stretch ?? stretches[stretches.length - 1]);
  });
  const cap = Math.max(1, Math.floor(max));
  const runs: WriterRun[] = [];
  for (const stretch of stretches) {
    const size = Math.ceil(stretch.length / Math.ceil(stretch.length / cap));
    let after: string | null = null;
    for (let i = 0; i < stretch.length; i += size) {
      const beats = stretch.slice(i, i + size);
      const run: WriterRun = {id: runIdOf(beats), act: t.acts.find((a) => a.scenes.includes(beats[0] + 1))?.id ?? '?', stack: stackOfRow(t.scenes[beats[0]]), beats, after};
      runs.push(run);
      after = run.id;
    }
  }
  return runs;
};

/** The scene that continues a beat's scene (the one continuityPredecessor sends back to it); null
 * when the picture ends with it. */
export const continuitySuccessor = (t: Treatment, beat: number): number | null => {
  for (let b = beat + 1; b < t.scenes.length && actPredecessor(t, b) !== null; b++) if (continuityPredecessor(t, b) === beat) return b;
  return null;
};

/** What the writer of a beat's scene is told when the scene after it is finished and stays: its
 * own last frame must meet that scene, which it may not touch. undefined when nothing follows it
 * that stands. */
export const finishedSuccessorNote = (t: Treatment, beat: number, finished: (beat: number) => boolean): string | undefined => {
  const next = continuitySuccessor(t, beat);
  if (next === null || !finished(next)) return undefined;
  const id = sceneIdForBeat(next);
  return `Note: \`scenes/${id}.tsx\`, the scene this one cuts into, is finished and stays as it is. Read it, and end this scene on exactly what its frame 0 shows: the same values for everything that stays on screen across the cut. Never edit \`scenes/${id}.tsx\`.`;
};

const INTERRUPTED_NOTE = (sceneId: string) => `Note: \`scenes/${sceneId}.tsx\` exists from an interrupted build. Read it first and complete or repair it rather than starting over.`;

export type RunHooks = {
  /** A scene of the run is the one its writer works on now. */
  onSceneStart?: (beat: number) => void;
  /** A scene's file has become a valid scene file. Its writer may still change it. */
  onSceneWritten?: (beat: number) => void;
};

export type RunWriteOptions = {
  /** True for a scene whose file is kept from an interrupted build: its writer completes it. */
  resumeExisting?: (beat: number) => boolean;
  /** True for a scene outside the ones written now that stands and must not change. */
  finished?: (beat: number) => boolean;
  hooks?: RunHooks;
};

/** `scenes`: one outcome per scene asked for. `fellBack`: the scenes a session of their own wrote
 * (or tried to) after the run's session left them unwritten. */
export type RunWriteOutcome = {runId: string; sessionId: string | null; costUsd: number; scenes: SceneWriteOutcome[]; fellBack: string[]};

const safely = (what: string, context: Record<string, unknown>, fn: () => void) => {
  try {
    fn();
  } catch (e) {
    log('warn', 'build:generate', `${what} failed`, context, e);
  }
};

const mtimeOf = (file: string): number => {
  try {
    return fs.statSync(file).mtimeMs;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('debug', 'build:generate', 'scene file cannot be looked at', {file, error: (e as Error).message});
    return 0;
  }
};

/**
 * Follows the scene files of a run while its writer works: says which scene is being written (the
 * first without a valid file) and when a scene's file has become valid. A file that was there
 * before the writer started counts only once it has changed. `stop` looks one last time.
 */
const followRun = (ctx: SceneJobContext, beats: number[], hooks: RunHooks): {stop: () => void; written: () => Set<number>} => {
  const file = (beat: number) => path.join(ctx.dir, 'scenes', `${sceneIdForBeat(beat)}.tsx`);
  const seen = new Map(beats.map((beat) => [beat, mtimeOf(file(beat))]));
  const written = new Set<number>();
  let current: number | null = null;
  const look = () => {
    for (const beat of beats) {
      if (written.has(beat)) continue;
      const m = mtimeOf(file(beat));
      if (!m || m === seen.get(beat)) continue;
      seen.set(beat, m);
      if (!sceneFileValid(ctx.dir, sceneIdForBeat(beat), beat)) continue;
      written.add(beat);
      safely('scene written callback', {projectId: ctx.projectId, sceneId: sceneIdForBeat(beat)}, () => hooks.onSceneWritten?.(beat));
    }
    const next = beats.find((beat) => !written.has(beat)) ?? null;
    if (next !== null && next !== current) {
      current = next;
      safely('scene start callback', {projectId: ctx.projectId, sceneId: sceneIdForBeat(next)}, () => hooks.onSceneStart?.(next));
    }
  };
  look();
  const timer = setInterval(look, RUN_POLL_MS);
  return {
    stop: () => {
      clearInterval(timer);
      look();
    },
    written: () => new Set(written),
  };
};

/** The prompt of a run's writer: what each scene's own writer would be told about it, with what
 * the scenes share said once. `notes`: said about single scenes, by beat. */
const runPrompt = (ctx: SceneJobContext, story: Story, beats: number[], notes: Map<number, string>): string => {
  const t = story.treatment;
  const inRun = new Set(beats);
  const slots = beatSlots(ctx.timings, ctx.fps);
  const plays = ctx.stageplay?.() ?? null;
  const stack = stackOfRow(t.scenes[beats[0]]);
  return actWriterPrompt({
    ...sharedFields(ctx, story, stack, beats),
    cast: castParts(ctx, story, beats[0]).common,
    scenes: beats.map((beat): ActWriterSceneInput => {
      const prev = continuityPredecessor(t, beat);
      return {
        ...sceneFields(ctx, story, beat, headerOf(ctx, beat, stack), slots[beat].frames, plays?.[beat]),
        previous: previousCut(ctx, story, beat, prev !== null && inRun.has(prev)),
        castNote: castParts(ctx, story, beat).scene,
        note: notes.get(beat),
      };
    }),
  });
};

/**
 * Writes the scenes `beats` of `run` (all of them, or those a retry found missing) with one writer
 * session, each scene continuing from the one before it. Every scene keeps a session record of its
 * own (the run's session id), so a repair resumes the session that wrote it and a retry sees which
 * scenes stand. A scene the session leaves without a valid file, and every scene of a session that
 * failed or timed out, is written by a session of its own, in order (writeScene, which retries
 * once). One scene alone is written that way from the start. Never throws.
 */
export const writeRun = async (ctx: SceneJobContext, run: WriterRun, beats: number[], opts: RunWriteOptions = {}): Promise<RunWriteOutcome> => {
  const story = ctx.story;
  const hooks = opts.hooks ?? {};
  const out: RunWriteOutcome = {runId: run.id, sessionId: null, costUsd: 0, scenes: [], fellBack: []};
  const ids = beats.map(sceneIdForBeat);
  const context = {projectId: ctx.projectId, run: run.id, act: run.act, stack: run.stack};
  /** What a scene's writer is told about the scene after it, where that one stands: outside the
   * scenes written now, or (`also`) among those this run's session finished. */
  const noteFor = (beat: number, also?: ReadonlySet<number>): string | undefined => (story ? finishedSuccessorNote(story.treatment, beat, (b) => !!opts.finished?.(b) || !!also?.has(b)) : undefined);
  /** A scene written alone: the first way for a run of one, the way back for a scene a session left unwritten. */
  const alone = async (beat: number, resumeExisting: boolean, finished?: ReadonlySet<number>): Promise<void> => {
    try {
      const r = await writeScene(ctx, beat, {resumeExisting, onStart: () => hooks.onSceneStart?.(beat), note: noteFor(beat, finished)});
      out.costUsd += r.costUsd;
      out.scenes.push(r);
      if (r.ok) safely('scene written callback', {...context, sceneId: r.sceneId}, () => hooks.onSceneWritten?.(beat));
    } catch (e) {
      log('error', 'build:generate', 'scene job crashed', {...context, sceneId: sceneIdForBeat(beat)}, e);
      out.scenes.push({sceneId: sceneIdForBeat(beat), ok: false, attempts: 0, costUsd: 0, error: (e as Error).message});
    }
  };
  const slots = beatSlots(ctx.timings, ctx.fps);
  const unknown = beats.filter((beat) => !ctx.plan.scenes[beat] || !slots[beat]);
  if (!story || unknown.length || beats.length < 2) {
    // Nothing to gain from one session (a single scene), or nothing it could be told (no treatment,
    // a beat the plan or the timings do not have: writeScene reports that scene by scene).
    if (beats.length > 1) log('warn', 'build:generate', 'a run of scenes cannot be written by one writer; writing its scenes one by one', {...context, scenes: ids, treatment: !!story, unknown: unknown.map(sceneIdForBeat)});
    for (const beat of beats) await alone(beat, opts.resumeExisting?.(beat) ?? false);
    return out;
  }

  const t0 = performance.now();
  const sessionId = randomUUID();
  out.sessionId = sessionId;
  const plays = ctx.stageplay?.() ?? null;
  const timeoutMs = RUN_TIMEOUT_BASE_MS + RUN_TIMEOUT_PER_SCENE_MS * beats.length;
  const notes = new Map<number, string>();
  for (const beat of beats) {
    const lines = [opts.resumeExisting?.(beat) ? INTERRUPTED_NOTE(sceneIdForBeat(beat)) : undefined, noteFor(beat)].filter((x): x is string => !!x);
    if (lines.length) notes.set(beat, lines.join('\n'));
  }
  let result: ClaudeResult | null = null;
  let error = '';
  const follow = {stop: () => undefined as void, written: () => new Set<number>()};
  try {
    const prompt = runPrompt(ctx, story, beats, notes);
    await updateMemo(ctx.dir, (m) => {
      for (const id of ids) m.sessions[id] = {sessionId, done: false, attempts: 1, updatedAt: new Date().toISOString()};
    });
    log('info', 'build:generate', 'act writer started', {...context, scenes: ids, sessionId, promptChars: prompt.length, timeoutMs, ...(plays ? {stageplayRows: Object.fromEntries(beats.map((b) => [sceneIdForBeat(b), plays[b]?.rows ?? 0]))} : {})});
    Object.assign(follow, followRun(ctx, beats, hooks));
    result = await ctx.run({...baseOptions(ctx, `build:scenes:${ctx.projectId}:${run.id}`), prompt, sessionId, timeoutMs});
    out.costUsd += result.costUsd ?? 0;
    if (!result.ok) error = result.error || 'the agent reported an error';
  } catch (e) {
    error = (e as Error).message;
    log('error', 'build:generate', 'act writer run failed', {...context, scenes: ids, sessionId, ms: Math.round(performance.now() - t0)}, e);
  } finally {
    follow.stop();
  }

  const sessionOk = !!result?.ok;
  const valid = new Set(beats.filter((beat) => sceneFileValid(ctx.dir, sceneIdForBeat(beat), beat)));
  // A session that failed or ran out of time may have left any of its scenes half done.
  const kept = sessionOk ? beats.filter((beat) => valid.has(beat)) : [];
  const left = beats.filter((beat) => !kept.includes(beat));
  try {
    await updateMemo(ctx.dir, (m) => {
      const at = new Date().toISOString();
      for (const beat of beats) {
        const id = sceneIdForBeat(beat);
        const play = plays?.[beat];
        m.sessions[id] = kept.includes(beat)
          ? {sessionId, done: true, attempts: 1, updatedAt: at, ...(play ? {play: play.key} : {})}
          : {sessionId, done: false, attempts: 1, updatedAt: at, error: clip(error || `the writer of ${run.id} finished without a valid scenes/${id}.tsx`, 500)};
      }
    });
  } catch (e) {
    log('error', 'build:generate', 'the sessions of an act writer could not be recorded; its scenes are written again on a retry', {...context, scenes: ids, sessionId}, e);
  }
  const written = follow.written();
  for (const beat of kept) {
    out.scenes.push({sceneId: sceneIdForBeat(beat), ok: true, attempts: 1, costUsd: 0});
    if (!written.has(beat)) safely('scene written callback', {...context, sceneId: sceneIdForBeat(beat)}, () => hooks.onSceneWritten?.(beat));
  }
  log(left.length ? 'warn' : 'info', 'build:generate', left.length ? 'act writer left scenes unwritten; writing them one by one' : 'act written', {
    ...context,
    scenes: ids,
    sessionId,
    sessionOk,
    ...(error ? {error: clip(error, 500)} : {}),
    written: kept.map(sceneIdForBeat),
    unwritten: left.map(sceneIdForBeat),
    ms: Math.round(performance.now() - t0),
    costUsd: result?.costUsd,
  });
  // In order: each continues from the scene before it, which is finished by then, and meets a
  // scene after it that the session did finish.
  const keptSet = new Set(kept);
  for (const beat of left) {
    out.fellBack.push(sceneIdForBeat(beat));
    await alone(beat, fs.existsSync(path.join(ctx.dir, 'scenes', `${sceneIdForBeat(beat)}.tsx`)), keptSet);
  }
  // In the order the scenes play.
  out.scenes.sort((a, b) => ids.indexOf(a.sceneId) - ids.indexOf(b.sceneId));
  return out;
};

export type RunsWriteOptions = {
  /** Writer sessions at once. Runs of one stretch of an act follow each other whatever it is. */
  concurrency: number;
  resumeExisting?: (beat: number) => boolean;
  hooks?: RunHooks;
  /** Told when a run has ended, with the outcome of each of its scenes. */
  onRun?: (outcome: RunWriteOutcome) => Promise<void> | void;
};

/**
 * Writes the scenes `todo` of an auto build, one writer per run (writerRuns): the runs of different
 * acts and stacks side by side, a run that continues another after it. Scenes outside `todo` are
 * finished and stay as they are: a run with some of them writes only the others and is told so.
 * Never throws for a scene; throws only when the context has no treatment.
 */
export const writeRuns = async (ctx: SceneJobContext, todo: number[], opts: RunsWriteOptions): Promise<RunWriteOutcome[]> => {
  const story = ctx.story;
  if (!story) {
    log('error', 'build:generate', 'writer runs asked for a build without a treatment', {projectId: ctx.projectId, todo: todo.map(sceneIdForBeat)});
    throw new Error('scenes can be written in runs only for a build with a treatment');
  }
  const want = new Set(todo);
  const work = writerRuns(story.treatment)
    .map((run) => ({run, beats: run.beats.filter((b) => want.has(b))}))
    .filter((w) => w.beats.length);
  const covered = new Set(work.flatMap((w) => w.beats));
  const stray = todo.filter((b) => !covered.has(b));
  if (stray.length) {
    // The plan has beats the treatment does not: each is written (or reported) on its own.
    log('warn', 'build:generate', 'scenes to write are in no act of the treatment; writing them one by one', {projectId: ctx.projectId, scenes: stray.map(sceneIdForBeat)});
    for (const beat of stray) work.push({run: {id: sceneIdForBeat(beat), act: '?', stack: DEFAULT_STACK, beats: [beat], after: null}, beats: [beat]});
  }
  const byId = new Map(work.map((w) => [w.run.id, w]));
  const t0 = performance.now();
  log('info', 'build:generate', 'act writers scheduled', {
    projectId: ctx.projectId,
    scenes: todo.length,
    concurrency: opts.concurrency,
    maxScenes: ACT_WRITER_MAX_SCENES,
    runs: work.map((w) => ({id: w.run.id, act: w.run.act, stack: w.run.stack, scenes: w.beats.map(sceneIdForBeat), ...(w.run.after && byId.has(w.run.after) ? {after: w.run.after} : {})})),
  });
  const out: RunWriteOutcome[] = [];
  await poolChained(
    work,
    opts.concurrency,
    (w) => (w.run.after ? (byId.get(w.run.after) ?? null) : null),
    async (w) => {
      const r = await writeRun(ctx, w.run, w.beats, {resumeExisting: opts.resumeExisting, finished: (b) => !want.has(b), hooks: opts.hooks});
      out.push(r);
      try {
        await opts.onRun?.(r);
      } catch (e) {
        log('warn', 'build:generate', 'run outcome callback failed', {projectId: ctx.projectId, run: w.run.id}, e);
      }
    },
  );
  const failed = out.flatMap((r) => r.scenes.filter((x) => !x.ok).map((x) => x.sceneId));
  log(failed.length ? 'warn' : 'info', 'build:generate', 'act writers finished', {
    projectId: ctx.projectId,
    runs: out.length,
    fellBack: out.flatMap((r) => r.fellBack),
    failed,
    ms: Math.round(performance.now() - t0),
    costUsd: Math.round(out.reduce((n, r) => n + r.costUsd, 0) * 1000) / 1000,
  });
  // In the order the runs' first scenes play.
  const order = work.map((w) => w.run.id);
  return out.sort((a, b) => order.indexOf(a.runId) - order.indexOf(b.runId));
};

export const formatDiagnostics = (ds: Diagnostic[]) =>
  ds
    .slice(0, 40)
    .map((d) => `${d.file}${d.line ? `:${d.line}${d.col ? `:${d.col}` : ''}` : ''}  ${d.message}`)
    .join('\n') + (ds.length > 40 ? `\n… and ${ds.length - 40} more` : '');

const MISSING_SESSION = /no conversation found/i;

/** One repair turn for a scene's diagnostics, resuming that scene writer's session (a fresh one
 * when the session is unknown). `sceneId` null = problems outside scene files. */
export const repairScene = (ctx: SceneJobContext, sceneId: string | null, diagnostics: Diagnostic[], resumeSessionId: string | null): Promise<{ok: boolean; costUsd: number}> =>
  inSessionOrder(resumeSessionId, {projectId: ctx.projectId, sceneId}, () => repairTurn(ctx, sceneId, diagnostics, resumeSessionId));

// A writer of several scenes has one session for all of them, and a session takes one turn at a
// time: repairs that resume the same session run one after another, the others side by side.
const sessionTurns = new Map<string, Promise<unknown>>();
const inSessionOrder = <T>(sessionId: string | null, context: Record<string, unknown>, fn: () => Promise<T>): Promise<T> => {
  if (!sessionId) return fn();
  const before = sessionTurns.get(sessionId);
  if (before) log('debug', 'build:check', 'repair turn waits for another turn of the same session', {...context, sessionId});
  const run = (before ?? Promise.resolve()).then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  sessionTurns.set(sessionId, tail);
  void tail.then(() => {
    if (sessionTurns.get(sessionId) === tail) sessionTurns.delete(sessionId);
  });
  return run;
};

const repairTurn = async (ctx: SceneJobContext, sceneId: string | null, diagnostics: Diagnostic[], resumeSessionId: string | null): Promise<{ok: boolean; costUsd: number}> => {
  const prompt = repairPrompt({sceneId, diagnostics: formatDiagnostics(diagnostics)});
  const label = `build:repair:${ctx.projectId}:${sceneId ?? 'shared'}`;
  const t0 = performance.now();
  log('info', 'build:check', 'repair turn started', {projectId: ctx.projectId, sceneId, problems: diagnostics.length, resume: !!resumeSessionId});
  const attempt = async (resume: string | null) =>
    ctx.run({...baseOptions(ctx, label), prompt, ...(resume ? {resume} : {sessionId: randomUUID()}), timeoutMs: REPAIR_TIMEOUT_MS});
  try {
    let r = await attempt(resumeSessionId);
    if (!r.ok && resumeSessionId && MISSING_SESSION.test(`${r.error ?? ''} ${r.text ?? ''}`)) {
      log('warn', 'build:check', 'scene writer session is gone; repairing in a fresh session', {projectId: ctx.projectId, sceneId, resumeSessionId});
      r = await attempt(null);
    }
    log(r.ok ? 'info' : 'warn', 'build:check', 'repair turn finished', {projectId: ctx.projectId, sceneId, ok: r.ok, error: r.error, ms: Math.round(performance.now() - t0), costUsd: r.costUsd});
    return {ok: r.ok, costUsd: r.costUsd ?? 0};
  } catch (e) {
    if (resumeSessionId && MISSING_SESSION.test((e as Error).message)) {
      log('warn', 'build:check', 'scene writer session is gone; repairing in a fresh session', {projectId: ctx.projectId, sceneId, resumeSessionId}, e);
      try {
        const r = await attempt(null);
        return {ok: r.ok, costUsd: r.costUsd ?? 0};
      } catch (e2) {
        log('error', 'build:check', 'repair turn failed', {projectId: ctx.projectId, sceneId}, e2);
        return {ok: false, costUsd: 0};
      }
    }
    log('error', 'build:check', 'repair turn failed', {projectId: ctx.projectId, sceneId, ms: Math.round(performance.now() - t0)}, e);
    return {ok: false, costUsd: 0};
  }
};

/** Like `pool`, but an item starts only once the item it follows (`after`) has finished, when that
 * item is in `items` too; a failed predecessor still releases it. Among ready items the one heading
 * the longest remaining chain starts first, which keeps the makespan near max(chain, items / n).
 * `fn` must not throw. */
export const poolChained = async <T>(items: T[], n: number, after: (item: T) => T | null, fn: (item: T) => Promise<void>): Promise<void> => {
  const inItems = new Set(items);
  const followers = new Map<T, number>();
  for (const x of [...items].reverse()) {
    const d = after(x);
    if (d !== null && inItems.has(d)) followers.set(d, (followers.get(d) ?? 0) + 1 + (followers.get(x) ?? 0));
  }
  const done = new Set<T>();
  const running = new Map<T, Promise<void>>();
  const waiting = [...items];
  const ready = (x: T) => {
    const d = after(x);
    return d === null || !inItems.has(d) || done.has(d);
  };
  const start = (x: T) => {
    waiting.splice(waiting.indexOf(x), 1);
    running.set(
      x,
      fn(x)
        .catch((e) => log('error', 'build:pool', 'chained job threw; its followers start anyway', {}, e))
        .finally(() => {
          running.delete(x);
          done.add(x);
        }),
    );
  };
  const width = Math.max(1, n);
  while (waiting.length || running.size) {
    while (running.size < width) {
      const candidates = waiting.filter(ready);
      if (!candidates.length) break;
      start(candidates.reduce((best, x) => ((followers.get(x) ?? 0) > (followers.get(best) ?? 0) ? x : best)));
    }
    if (!running.size) {
      // Unreachable with acyclic `after`; never stall the build on a bad dependency.
      log('warn', 'build:pool', 'no chained job is ready and none is running; starting the next one unchained', {waiting: waiting.length});
      start(waiting[0]);
    }
    await Promise.race(running.values());
  }
};

/** Runs `fn` over `items` with at most `n` in flight. `fn` must not throw. */
export const pool = async <T>(items: T[], n: number, fn: (item: T) => Promise<void>): Promise<void> => {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({length: Math.max(1, Math.min(n, items.length))}, worker));
};
