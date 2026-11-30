// Scene designers of an auto build: one read-only agent session per act designs the act's scenes in
// order, one scene per turn, resuming the same session so every scene starts from the last frame
// the same designer gave the previous scene. Acts run in parallel (they are separated by fades, so
// their boundaries need no matching). Each design is validated (shape, cue phrases against the
// spoken words, register rules) right after its turn, with one corrective resume in the session.
// A deterministic check afterwards only logs boundaries that still look discontinuous.
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {DEFAULT_STACK, STACKS, type SceneDesign, type Treatment, type TreatmentScene, type VoiceTimings} from '../../shared/types';
import type {ClaudeResult, ClaudeRunOptions} from '../agent/claude';
import {projectChannel} from '../channel';
import {CONFIG, agentCliEnv} from '../config';
import {log} from '../log';
import {stackReadDirs} from '../stacks';
import {craftSystemBlock, designerFeedbackPrompt, designerNextPrompt, designerPrompt, designerSystem, type DesignerSceneInput} from '../prompts';
import {stackParts} from '../prompts/byStack';
import type {RunClaudeFn} from './plan';
import {readMemo, updateMemo} from './scaffold';
import {readStageplay} from './stageplay';
import {designerStageplayBlock, heardOf, retimePlay, type TimedPlay} from './stageplayPrompt';
import {beatWordsOf, DESIGN_SCHEMA, designRel, sceneIdOf, stackOfRow, validateDesign, writeJsonFile} from './story';
import {beatSlots, sceneWords} from './timing';
import {styleFileOf} from '../style';

/** One scene's turn (the corrective resume gets its own turn budget). */
export const TURN_TIMEOUT_MS = 30 * 60_000;
/** An act's whole session is bounded by this per scene it designs. */
export const ACT_BUDGET_PER_SCENE_MS = 20 * 60_000;
/** A turn needs at least this much of the act's budget to be worth starting. */
const MIN_TURN_MS = 4 * 60_000;

export type Act = Treatment['acts'][number];

export type DesignJobContext = {
  projectId: string;
  dir: string;
  treatment: Treatment;
  timings: VoiceTimings;
  fps: number;
  run: RunClaudeFn;
  /** A project voiced from a stage play: the play laid on the voice timings, and the Channelverse
   * ids its build made for the play's characters (by cast key). */
  stageplay?: {timed: TimedPlay; created: Record<string, string>};
};

/** The stage play of a project for its designers, laid on the voice timings; undefined for a
 * project without one. */
export const designStageplay = (projectId: string, dir: string, timings: VoiceTimings, created: Record<string, string> = {}): DesignJobContext['stageplay'] => {
  const play = readStageplay(dir);
  if (!play) return undefined;
  return {timed: retimePlay(play, heardOf(timings.words), {projectId, role: 'designer'}), created};
};

/** What one act's designer is told of the stage play; undefined without one, or when nothing of
 * the play falls in the act. */
const actStageplay = (ctx: DesignJobContext, act: Act): string | undefined => {
  if (!ctx.stageplay) return undefined;
  const slots = beatSlots(ctx.timings, ctx.fps);
  const window = act.scenes.flatMap((n) => {
    const s = slots[n - 1];
    return s ? [{scene: n, start: s.start, end: s.start + s.frames / ctx.fps}] : [];
  });
  const block = designerStageplayBlock(ctx.stageplay.timed, window, ctx.treatment, ctx.stageplay.created, {projectId: ctx.projectId, act: act.id});
  log('debug', 'build:design', 'the act designer is given the stage play', {projectId: ctx.projectId, act: act.id, chars: block?.length ?? 0});
  return block;
};

const abs = (p: string) => '/' + path.resolve(p);

/** Read-only tools: the designer may look at the project, the source of the stacks its channel
 * allows and the channel files. */
const designerTools = (dir: string): Pick<ClaudeRunOptions, 'tools' | 'allowedTools' | 'disallowedTools' | 'settingSources' | 'env'> => ({
  tools: 'Read,Glob,Grep',
  allowedTools: [
    `Read(${abs(dir)}/**)`,
    ...stackReadDirs(projectChannel(dir).stacks).map((d) => `Read(${abs(d)}/**)`),
    `Read(${abs(path.join(CONFIG.studioDir, 'runtime'))}/**)`,
    `Read(${abs(styleFileOf(dir))})`,
    `Read(${abs(CONFIG.specFile)})`,
  ],
  disallowedTools: ['Edit', 'Write', 'Bash', 'WebFetch', 'WebSearch'],
  settingSources: 'project,local',
  env: agentCliEnv(path.basename(path.resolve(dir))),
});

const baseOptions = (ctx: DesignJobContext, act: Act, scene: number, timeoutMs: number): Omit<ClaudeRunOptions, 'prompt'> => ({
  label: `build:design:${ctx.projectId}:${act.id}:${sceneIdOf(scene)}`,
  cwd: ctx.dir,
  appendSystemPrompt: designerSystem(styleFileOf(ctx.dir)) + craftSystemBlock(styleFileOf(ctx.dir)),
  ...designerTools(ctx.dir),
  jsonSchema: DESIGN_SCHEMA,
  model: CONFIG.designerModel,
  effort: CONFIG.designerEffort,
  timeoutMs,
});

const validationContext = (ctx: DesignJobContext, scene: number) => ({
  scene,
  treatment: ctx.treatment,
  beatWords: beatWordsOf(ctx.timings, scene - 1),
  frames: beatSlots(ctx.timings, ctx.fps)[scene - 1]?.frames,
});

const parseResult = (r: ClaudeResult): unknown => {
  if (r.structured !== undefined) return r.structured;
  const m = r.text?.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch (e) {
    log('warn', 'build:design', 'designer text is not JSON (no structured output either)', {chars: r.text?.length}, e);
    return null;
  }
};

const TRANSITION_NAME: Record<string, string> = {cut: 'cut', match: 'match cut', camera: 'camera handover (the move continues across the cut)'};

/** The block describing one scene to its act's designer: row, length, edges, words, set piece. */
export const sceneInput = (ctx: DesignJobContext, scene: number): DesignerSceneInput => {
  const t = ctx.treatment;
  const i = scene - 1;
  const row = t.scenes[i];
  const prevRow = t.scenes[i - 1];
  const nextRow = t.scenes[i + 1];
  return {
    scene,
    sceneId: sceneIdOf(scene),
    stack: stackOfRow(row),
    sceneCount: t.scenes.length,
    frames: beatSlots(ctx.timings, ctx.fps)[i]?.frames ?? 0,
    fps: ctx.fps,
    row: JSON.stringify({n: scene, ...row}, null, 1),
    edgeIn:
      row.transitionIn === 'fade'
        ? 'Frame 0 fades in from black (this scene starts the act): open on an establishing picture of the act.'
        : prevRow && stackOfRow(prevRow) !== stackOfRow(row)
          ? `Frame 0 is a hard cut from scene ${scene - 1}, which is built on another stack: the picture changes completely.`
          : `Frame 0 is a hard ${TRANSITION_NAME[row.transitionIn] ?? row.transitionIn} from scene ${scene - 1}: the first frame continues its last frame.`,
    edgeOut: !nextRow
      ? 'This is the last scene of the video: it ends with a fade to black.'
      : nextRow.transitionIn === 'fade'
        ? `Scene ${scene + 1} starts the next act after a fade through black: end on a resolved picture.`
        : stackOfRow(nextRow) !== stackOfRow(row)
          ? `Scene ${scene + 1} ("${nextRow.title}": ${nextRow.idea}) follows with a hard cut (no fade) and is built on another stack: it shows a picture of its own, so end on a complete one.`
          : `Scene ${scene + 1} ("${nextRow.title}": ${nextRow.idea}) follows with a ${TRANSITION_NAME[nextRow.transitionIn] ?? nextRow.transitionIn} (no fade): your last frame is its first frame, so set it up.`,
    words: sceneWords(ctx.timings, ctx.fps, i),
    setPiece: t.setPieces.find((s) => s.scene === scene),
    staging: stagingLine(row, t.scenes[i - 1], nextRow),
  };
};

const DIM_NAME = {'2d': '2D', '3d': '3D'} as const;
/** How the scene is staged, and what a change of dimension at its edges means for continuity. */
const stagingLine = (row: TreatmentScene, prevRow: TreatmentScene | undefined, nextRow: TreatmentScene | undefined): string => {
  const stack = stackOfRow(row);
  // Across a change of stack nothing carries: the cut shows another picture, and the scene after
  // an insert of another stack picks its own stack's picture up where it was left.
  const across: string[] = [];
  if (prevRow && row.transitionIn !== 'fade' && stackOfRow(prevRow) !== stack)
    across.push(`the previous scene is built on the ${STACKS[stackOfRow(prevRow)].label} stack, so this scene opens on a plain cut to a picture of its own (nothing is carried over; if an earlier scene of this act was a ${STACKS[stack].label} scene in the same place, pick up where that one ended)`);
  if (nextRow && nextRow.transitionIn !== 'fade' && stackOfRow(nextRow) !== stack)
    across.push(`the next scene is built on the ${STACKS[stackOfRow(nextRow)].label} stack and cuts to a picture of its own: end on a complete picture, set nothing up for it`);
  const withCuts = (what: string) => (across.length ? `${what} Across the cut: ${across.join('; ')}.` : what);
  // A stack that stages scenes one way says how itself.
  const own = stackParts(stack).stagingLine;
  if (own !== null) return withCuts(own);
  const what =
    row.dimension === '3d'
      ? row.register === 'graphic'
        ? '**3D** (dimension "3d"): a WebGL world in metres under `camera3d` keys; layers are placed in world metres (STACK.md, 3D primitives appendix).'
        : '**3D** (dimension "3d"): the maths is three-dimensional; one fixed `camera3d` key, objects rotate instead of the camera.'
      : row.register === 'graphic'
        ? '**2D** (dimension "2d"): the flat SVG world in px under 2D `camera` keys.'
        : '**2D** (dimension "2d"): locked camera, flat SVG.';
  const edges: string[] = [...across];
  if (prevRow && row.transitionIn !== 'fade' && stackOfRow(prevRow) === stack && prevRow.dimension !== row.dimension)
    edges.push(`the previous scene is ${DIM_NAME[prevRow.dimension]}: continue the same place, objects and screen direction in the other dimension (the cut changes the medium, not the world)`);
  if (nextRow && nextRow.transitionIn !== 'fade' && stackOfRow(nextRow) === stack && nextRow.dimension !== row.dimension)
    edges.push(`the next scene is ${DIM_NAME[nextRow.dimension]}: end on a picture it can redraw in its dimension (same place, objects and screen direction)`);
  return edges.length ? `${what} Across the cut: ${edges.join('; ')}.` : what;
};

const lastKey = (d: SceneDesign | undefined) => d?.camera?.keys[d.camera.keys.length - 1];
const lastKey3 = (d: SceneDesign | undefined) => d?.camera3d?.keys[d.camera3d.keys.length - 1];
const v3 = (v: {x: number; y: number; z: number}) => `(${v.x}, ${v.y}, ${v.z})`;
const keyText = (d: SceneDesign) => {
  const k3 = lastKey3(d);
  if (k3) return ` (last camera3d key pos ${v3(k3.pos)}, target ${v3(k3.target)}, fov ${k3.fov})`;
  const k = lastKey(d);
  return k ? ` (last camera key x ${k.x}, y ${k.y}, zoom ${k.zoom})` : '';
};

/** What the next turn must continue: the previous scene's last picture and camera. */
const continueFrom = (ctx: DesignJobContext, scene: number, prev: SceneDesign | undefined): string => {
  const into = ctx.treatment.scenes[scene - 1]?.transitionIn;
  if (into === 'fade' || !prev) return 'This scene fades in from black: open on an establishing picture of where the act now is.';
  const how =
    into === 'camera'
      ? 'The camera move continues across the cut: your first camera key is exactly that key.'
      : into === 'match'
        ? 'A match cut: the last shape of that frame becomes your first picture.'
        : 'A cut: the same world with every object where it was; the framing may change, the layout may not.';
  return (
    `It continues your design of scene ${scene - 1}, which ends on: "${prev.handover.lastFrame}"` +
    keyText(prev) +
    `. ${how}`
  );
};

const actLine = (ctx: DesignJobContext, act: Act): string => {
  const t = ctx.treatment;
  // A scene of another stack than the default one is named by its stack: that says how it is staged.
  const kind = (row: TreatmentScene | undefined) => (stackOfRow(row) !== DEFAULT_STACK ? `${STACKS[stackOfRow(row)].label} stack` : `${row?.register}, ${DIM_NAME[row?.dimension ?? '2d']}`);
  const rows = act.scenes.map((n) => `- scene ${n} "${t.scenes[n - 1]?.title}" (${kind(t.scenes[n - 1])}, in: ${t.scenes[n - 1]?.transitionIn})`).join('\n');
  return `${act.id} "${act.title}" (${act.register}): ${act.purpose}\n${rows}`;
};

/** The act's earlier designs for a new session taking over a partly designed act: the previous
 * scene in full, the ones before it as concept and handover. */
const earlierDesigns = (scenes: number[], designs: Map<number, SceneDesign>): string | undefined => {
  if (!scenes.length) return undefined;
  const prev = scenes[scenes.length - 1];
  const brief = scenes.slice(0, -1).map((n) => {
    const d = designs.get(n)!;
    return {scene: n, concept: d.concept, handover: d.handover, lastCameraKey: lastKey(d)};
  });
  return JSON.stringify([...brief, designs.get(prev)], null, 1);
};

type TurnResult = {ok: boolean; design?: SceneDesign; sessionId: string; costUsd: number; attempts: number; warnings: string[]; error?: string; ran: boolean};

/** One scene's turn in the act's session: a run, validation, one corrective resume (same session).
 * `ran` is false when the first run produced nothing (e.g. a session that cannot be resumed). */
const designTurn = async (
  ctx: DesignJobContext,
  act: Act,
  scene: number,
  prompt: string,
  session: {resume: string} | {sessionId: string},
  timeoutMs: number,
): Promise<TurnResult> => {
  const vctx = validationContext(ctx, scene);
  const t0 = performance.now();
  let sessionId = 'resume' in session ? session.resume : session.sessionId;
  let costUsd = 0;
  let result: ClaudeResult;
  try {
    result = await ctx.run({...baseOptions(ctx, act, scene, timeoutMs), prompt, ...session});
  } catch (e) {
    log('error', 'build:design', 'designer turn failed to run', {projectId: ctx.projectId, act: act.id, scene, sessionId, ms: Math.round(performance.now() - t0)}, e);
    return {ok: false, sessionId, costUsd, attempts: 1, warnings: [], error: (e as Error).message, ran: false};
  }
  costUsd += result.costUsd ?? 0;
  sessionId = result.sessionId || sessionId;
  for (let attempt = 1; ; attempt++) {
    if (!result.ok) {
      log('error', 'build:design', 'designer turn finished with an error', {projectId: ctx.projectId, act: act.id, scene, attempt, sessionId, error: result.error});
      return {ok: false, sessionId, costUsd, attempts: attempt, warnings: [], error: result.error ?? 'the designer reported an error', ran: attempt > 1 || costUsd > 0};
    }
    const v = validateDesign(parseResult(result), vctx);
    log(v.design ? 'info' : 'warn', 'build:design', 'design validated', {projectId: ctx.projectId, act: act.id, scene, attempt, errors: v.errors, warnings: v.warnings, ms: Math.round(performance.now() - t0), costUsd});
    if (v.design) {
      writeJsonFile(path.join(ctx.dir, designRel(scene)), v.design);
      return {ok: true, design: v.design, sessionId, costUsd, attempts: attempt, warnings: v.warnings, ran: true};
    }
    if (attempt >= 2) return {ok: false, sessionId, costUsd, attempts: attempt, warnings: v.warnings, error: v.errors.join(' ').slice(0, 600), ran: true};
    try {
      result = await ctx.run({...baseOptions(ctx, act, scene, timeoutMs), prompt: designerFeedbackPrompt(v.errors.map((e) => `- ${e}`).join('\n')), resume: sessionId});
      costUsd += result.costUsd ?? 0;
      sessionId = result.sessionId || sessionId;
    } catch (e) {
      log('error', 'build:design', 'designer corrective run failed', {projectId: ctx.projectId, act: act.id, scene, sessionId}, e);
      return {ok: false, sessionId, costUsd, attempts: attempt + 1, warnings: v.warnings, error: (e as Error).message, ran: true};
    }
  }
};

export type ActOutcome = {act: string; ok: boolean; designed: number[]; skipped: boolean; costUsd: number; ms: number; error?: string; failedScene?: number};

export type ActHooks = {
  /** Before a scene's turn (index within the act, 0-based). */
  onTurn?: (scene: number, index: number, count: number) => unknown;
  /** After a scene's design was written. */
  onDesigned?: (scene: number, design: SceneDesign) => unknown;
};

const memoKey = (act: Act) => `act:${act.id}`;

/** Designs an act's scenes in order in one session, from its first scene without a valid design
 * (later designs of the act are redone so the act stays continuous). Never throws. */
export const designAct = async (ctx: DesignJobContext, act: Act, existing: Map<number, SceneDesign>, hooks: ActHooks = {}): Promise<ActOutcome> => {
  const scenes = [...act.scenes].sort((a, b) => a - b);
  const t0 = performance.now();
  const out: ActOutcome = {act: act.id, ok: true, designed: [], skipped: false, costUsd: 0, ms: 0};
  const first = scenes.findIndex((n) => !existing.has(n));
  if (first < 0) {
    log('info', 'build:design', 'act already designed; skipped', {projectId: ctx.projectId, act: act.id, scenes});
    return {...out, skipped: true};
  }
  const redone = scenes.slice(first + 1).filter((n) => existing.has(n));
  if (redone.length) log('info', 'build:design', 'designs after the first missing scene are redone to keep the act continuous', {projectId: ctx.projectId, act: act.id, firstMissing: scenes[first], redone});
  const designs = new Map(existing);
  const budgetMs = ACT_BUDGET_PER_SCENE_MS * (scenes.length - first);
  // A partly designed act resumes the session that designed its earlier scenes when there is one.
  let session: string | undefined = first > 0 ? readMemo(ctx.dir).designSessions?.[memoKey(act)] : undefined;
  let started = Boolean(session);
  log('info', 'build:design', 'act designer started', {projectId: ctx.projectId, act: act.id, scenes, from: scenes[first], resumeSession: session ?? null, budgetMin: Math.round(budgetMs / 60_000), model: CONFIG.designerModel});

  for (let k = first; k < scenes.length; k++) {
    const scene = scenes[k];
    const left = budgetMs - (performance.now() - t0);
    if (left < MIN_TURN_MS) {
      out.ok = false;
      out.failedScene = scene;
      out.error = `act ${act.id} ran out of its ${Math.round(budgetMs / 60_000)}-minute budget before scene ${scene}`;
      log('error', 'build:design', 'act designer out of time', {projectId: ctx.projectId, act: act.id, scene, budgetMin: Math.round(budgetMs / 60_000), elapsedMs: Math.round(performance.now() - t0)});
      break;
    }
    await hooks.onTurn?.(scene, k, scenes.length);
    const timeoutMs = Math.min(TURN_TIMEOUT_MS, left);
    const opening = () => {
      const sessionId = randomUUID();
      return {
        prompt: designerPrompt({
          actId: act.id,
          actScenes: `${scenes[0]}–${scenes[scenes.length - 1]}`,
          treatmentJson: JSON.stringify({...ctx.treatment, scenes: ctx.treatment.scenes.map((s, j) => ({n: j + 1, ...s}))}, null, 1),
          actLine: actLine(ctx, act),
          earlier: earlierDesigns(scenes.slice(0, k), designs),
          stageplay: actStageplay(ctx, act),
          scene: sceneInput(ctx, scene),
          styleFile: styleFileOf(ctx.dir),
        }),
        session: {sessionId},
      };
    };
    const next = () => ({prompt: designerNextPrompt({scene: sceneInput(ctx, scene), continueFrom: continueFrom(ctx, scene, designs.get(scenes[k - 1]))}), session: {resume: session!}});
    const turnT0 = performance.now();
    let turn: TurnResult | undefined;
    if (started) {
      const n = next();
      turn = await designTurn(ctx, act, scene, n.prompt, n.session, timeoutMs);
      if (!turn.ok && !turn.ran) {
        // The session is gone (restart, expired): a new one gets the act's designs so far.
        log('warn', 'build:design', 'act session could not be resumed; starting a new one with the designs so far', {projectId: ctx.projectId, act: act.id, scene, session, error: turn.error});
        out.costUsd += turn.costUsd;
        started = false;
      }
    }
    if (!started) {
      const o = opening();
      await updateMemo(ctx.dir, (m) => {
        m.designSessions = {...(m.designSessions ?? {}), [memoKey(act)]: o.session.sessionId};
      });
      turn = await designTurn(ctx, act, scene, o.prompt, o.session, timeoutMs);
    }
    if (!turn) throw new Error('unreachable: no designer turn ran');
    const done = turn;
    out.costUsd += done.costUsd;
    session = done.sessionId;
    started = true;
    await updateMemo(ctx.dir, (m) => {
      m.designSessions = {...(m.designSessions ?? {}), [memoKey(act)]: done.sessionId};
    });
    log(done.ok ? 'info' : 'error', 'build:design', 'act turn finished', {projectId: ctx.projectId, act: act.id, scene, turn: `${k + 1}/${scenes.length}`, ok: done.ok, attempts: done.attempts, ms: Math.round(performance.now() - turnT0), costUsd: Math.round(done.costUsd * 100) / 100, error: done.error});
    if (!done.ok || !done.design) {
      out.ok = false;
      out.failedScene = scene;
      out.error = done.error ?? 'the designer failed';
      break;
    }
    designs.set(scene, done.design);
    out.designed.push(scene);
    await hooks.onDesigned?.(scene, done.design);
  }
  out.ms = Math.round(performance.now() - t0);
  log(out.ok ? 'info' : 'error', 'build:design', 'act designer finished', {projectId: ctx.projectId, act: act.id, ok: out.ok, designed: out.designed, failedScene: out.failedScene, ms: out.ms, budgetMin: Math.round(budgetMs / 60_000), costUsd: Math.round(out.costUsd * 100) / 100, error: out.error});
  return out;
};

export type SceneDesignOutcome = {ok: boolean; design: SceneDesign | null; costUsd: number; sessionId: string | null; error?: string};

/**
 * Designs one scene of an act again, in a fresh session (the act's session designed it for other
 * words). The designer gets what an act's designer gets for that scene, the act's designs before
 * it in `designs` as finished context, how its first frame continues the scene before it, and
 * `note` (what changed, what around the scene is fixed). The design is validated and corrected
 * once in the same session, like any other, and written when valid. Never throws.
 */
export const designScene = async (ctx: DesignJobContext, act: Act, scene: number, opts: {note: string; designs: Map<number, SceneDesign>}): Promise<SceneDesignOutcome> => {
  const scenes = [...act.scenes].sort((a, b) => a - b);
  const k = scenes.indexOf(scene);
  if (k < 0) {
    log('error', 'build:design', 'scene to design again is not in the act it was given', {projectId: ctx.projectId, act: act.id, scene, scenes});
    return {ok: false, design: null, costUsd: 0, sessionId: null, error: `scene ${scene} is not in act ${act.id}`};
  }
  const sessionId = randomUUID();
  const t0 = performance.now();
  const before = scenes.slice(0, k).filter((n) => opts.designs.has(n));
  let prompt: string;
  try {
    prompt =
      designerPrompt({
        actId: act.id,
        actScenes: `${scenes[0]}–${scenes[scenes.length - 1]}`,
        treatmentJson: JSON.stringify({...ctx.treatment, scenes: ctx.treatment.scenes.map((s, j) => ({n: j + 1, ...s}))}, null, 1),
        actLine: actLine(ctx, act),
        earlier: earlierDesigns(before, opts.designs),
        stageplay: actStageplay(ctx, act),
        scene: sceneInput(ctx, scene),
        styleFile: styleFileOf(ctx.dir),
      }) + `\n\n${continueFrom(ctx, scene, opts.designs.get(scene - 1))}\n\n${opts.note.trim()}\n`;
  } catch (e) {
    log('error', 'build:design', 'the brief of a scene to design again could not be written', {projectId: ctx.projectId, act: act.id, scene}, e);
    return {ok: false, design: null, costUsd: 0, sessionId: null, error: (e as Error).message};
  }
  log('info', 'build:design', 'scene designer started', {projectId: ctx.projectId, act: act.id, scene, sessionId, earlier: before, promptChars: prompt.length, model: CONFIG.designerModel});
  const turn = await designTurn(ctx, act, scene, prompt, {sessionId}, TURN_TIMEOUT_MS);
  log(turn.ok ? 'info' : 'error', 'build:design', 'scene designer finished', {projectId: ctx.projectId, act: act.id, scene, ok: turn.ok, attempts: turn.attempts, ms: Math.round(performance.now() - t0), costUsd: Math.round(turn.costUsd * 100) / 100, error: turn.error});
  return {ok: turn.ok && !!turn.design, design: turn.design ?? null, costUsd: turn.costUsd, sessionId: turn.sessionId, ...(turn.error ? {error: turn.error} : {})};
};

// ---------- deterministic continuity check ----------

const castOf = (d: SceneDesign) => new Set(d.layers.map((l) => l.castRef).filter((c): c is string => Boolean(c)));

/** Boundaries without a fade whose designs look discontinuous: a camera handover whose keys do not
 * meet, or a cut between scenes that share no cast member. Warnings only (logged by the caller). */
export const handoverWarnings = (treatment: Treatment, designs: Map<number, SceneDesign>): {scene: number; message: string}[] => {
  const out: {scene: number; message: string}[] = [];
  treatment.scenes.forEach((row, i) => {
    const scene = i + 1;
    if (scene === 1 || row.transitionIn === 'fade') return;
    // A cut between two stacks shows another picture on purpose: there is nothing to hand over.
    if (stackOfRow(row) !== stackOfRow(treatment.scenes[i - 1])) return;
    const prev = designs.get(scene - 1);
    const next = designs.get(scene);
    if (!prev || !next) return;
    if (row.transitionIn === 'camera' && prev.dimension === '3d' && next.dimension === '3d') {
      const a = lastKey3(prev);
      const b = next.camera3d?.keys[0];
      const dist = (p: {x: number; y: number; z: number}, q: {x: number; y: number; z: number}) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);
      if (!a || !b) out.push({scene, message: `camera handover from scene ${scene - 1}, but ${!a ? `scene ${scene - 1}` : `scene ${scene}`} has no camera3d keys`});
      else if (dist(a.pos, b.pos) > 0.05 || dist(a.target, b.target) > 0.05 || Math.abs(a.fov - b.fov) > 0.5)
        out.push({scene, message: `camera handover: scene ${scene - 1} ends at pos ${v3(a.pos)} target ${v3(a.target)} fov ${a.fov}, scene ${scene} starts at pos ${v3(b.pos)} target ${v3(b.target)} fov ${b.fov}`});
    } else if (row.transitionIn === 'camera' && prev.dimension !== next.dimension) {
      out.push({scene, message: `camera handover from scene ${scene - 1}, but the scenes differ in dimension (${prev.dimension} → ${next.dimension}); it plays as a cut`});
    } else if (row.transitionIn === 'camera') {
      const a = lastKey(prev);
      const b = next.camera?.keys[0];
      if (!a || !b) out.push({scene, message: `camera handover from scene ${scene - 1}, but ${!a ? `scene ${scene - 1}` : `scene ${scene}`} has no camera keys`});
      else if (Math.abs(a.x - b.x) > 4 || Math.abs(a.y - b.y) > 4 || Math.abs(Math.log(a.zoom / b.zoom)) > 0.02)
        out.push({scene, message: `camera handover: scene ${scene - 1} ends at (${a.x}, ${a.y}) zoom ${a.zoom}, scene ${scene} starts at (${b.x}, ${b.y}) zoom ${b.zoom}`});
    }
    const pc = castOf(prev);
    const nc = castOf(next);
    if (pc.size && nc.size && ![...nc].some((c) => pc.has(c))) out.push({scene, message: `${row.transitionIn} from scene ${scene - 1}, but the two designs share no cast member`});
  });
  return out;
};
