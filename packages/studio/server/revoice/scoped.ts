// The scenes of a replaced voiceover whose words changed are made again, and nothing else: their
// plan rows (a quantitative project) or designs (an auto project), their code, a check of the
// project with repairs for those scenes only and, in an auto project, the seams they share with
// the scenes around them. Every other scene is finished, read-only context: the server takes a
// snapshot of what the agents could touch before their turns and puts back whatever they changed
// outside the scenes they were given.
//
// Each finished step is recorded per scene (`done`), so a retry after a failure resumes where the
// job stopped. A step that fails throws; the job records the failure and keeps the new voiceover.
import fs from 'node:fs';
import path from 'node:path';
import type {RevoiceStage} from '../../shared/revoice';
import type {SceneDesign, SceneId, Treatment} from '../../shared/types';
import type {ClaudeResult} from '../agent/claude';
import type {Diagnostic} from '../check';
import {CONFIG} from '../config';
import {log} from '../log';
import {PROMPTS_DIR, renderTemplate} from '../prompts';
import {broadcast} from '../hub';
import {loadProject, syncScenesFromDisk} from '../projects/store';
import {auditActs, declaredCut, UNRESOLVED_PCT, type measureSeams, type runAudit} from '../build/audit';
import {designScene, type DesignJobContext} from '../build/design';
import {diff as guardDiff, restore as guardRestore, snapshot as guardSnapshot} from '../build/guard';
import type {JobHandle} from '../build/pipeline';
import {renderScriptMd, type Plan, type RunClaudeFn} from '../build/plan';
import {deriveFromTreatment} from '../build/review';
import {readMemo} from '../build/scaffold';
import {continuityPredecessor, inActSeamPairs, pool, poolChained, repairScene, sceneIdForBeat, writeScene, type SceneJobContext} from '../build/scenes';
import {designRel, readJsonFile, stackOfRow, storyProblems, TREATMENT_JSON, writeJsonFile} from '../build/story';
import {cueTokens, findRun, narrationTokens, sanitizeTitle} from '../build/text';
import {TIMINGS_JSON} from '../build/audio';

const CONTEXT = 'revoice.scoped';

export type ScopedDeps = {
  run: RunClaudeFn;
  /** The build's project check, grouped by scene id (null: outside scene files). */
  fullCheck: (sc: SceneJobContext) => Promise<Map<string | null, Diagnostic[]>>;
  measureSeams: typeof measureSeams;
  runAudit: typeof runAudit;
};

export type ScopedCtx = {
  projectId: string;
  dir: string;
  trace: string;
  h: JobHandle;
  /** Beats whose scenes are made again, ascending. */
  beats: number[];
  /** Narration of each beat before the new voiceover. */
  before: (beat: number) => string;
  /** Finished steps of a scene: `design` (its design or plan row), `write` (its code). */
  done: (sceneId: SceneId) => {design?: boolean; write?: boolean};
  /** Records a finished step of a scene. */
  finished: (sceneId: SceneId, step: 'design' | 'write') => Promise<void>;
  /** Shows where the job is. */
  stage: (stage: RevoiceStage, detail: string, progress?: {done: number; total: number}) => Promise<void>;
  /** Adds what an agent turn cost. */
  cost: (usd: number) => void;
  deps: ScopedDeps;
};

const toast = (projectId: string, level: 'info' | 'warn' | 'error', text: string) => {
  try {
    broadcast(projectId, {type: 'toast', level, text});
  } catch (e) {
    log('warn', CONTEXT, 'a message to the page could not be sent', {projectId, text}, e);
  }
};

const template = (name: string, vars: Record<string, string | number>): string => {
  const file = path.join(PROMPTS_DIR, name);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    log('error', CONTEXT, 'prompt template missing or unreadable', {file}, e);
    throw new Error(`prompt template ${name} could not be read: ${(e as Error).message}`);
  }
  return renderTemplate(raw, vars, name);
};

const quote = (s: string) => s.replace(/\s+/g, ' ').trim();
const ids = (beats: number[]) => beats.map(sceneIdForBeat);

// ---------------------------------------------------------------- the file guard

/** What an agent of the scoped rebuild could change but must not: every scene file but the ones
 * being made again, the shared code, the designs and the derived narration files. */
const GUARDED = ['scenes', 'shared', 'design', 'plan.json', 'treatment.json', 'SCRIPT.md', 'voice'];

type Guard = {before: Map<string, Buffer>; allowed: Set<string>};

const guardTake = (ctx: ScopedCtx): Guard => {
  const before = guardSnapshot(ctx.dir, GUARDED);
  const allowed = new Set(ctx.beats.map((b) => path.join('scenes', `${sceneIdForBeat(b)}.tsx`)));
  log('debug', CONTEXT, 'file guard taken', {projectId: ctx.projectId, files: before.size, allowed: [...allowed]});
  return {before, allowed};
};

/** Puts back every guarded file an agent changed outside the scenes it may write. */
const guardCheck = (ctx: ScopedCtx, g: Guard, who: string): string[] => {
  let strays: string[];
  try {
    strays = guardDiff(ctx.dir, g.before, GUARDED).filter((rel) => !g.allowed.has(rel));
  } catch (e) {
    log('error', CONTEXT, 'the files around the rebuilt scenes could not be compared after an agent turn; nothing was put back', {projectId: ctx.projectId, who}, e);
    return [];
  }
  if (!strays.length) return [];
  for (const rel of strays) {
    try {
      guardRestore(ctx.dir, g.before, rel);
    } catch (e) {
      log('error', CONTEXT, 'a file an agent changed outside its scene could not be put back', {projectId: ctx.projectId, who, file: rel}, e);
    }
  }
  log('warn', CONTEXT, 'an agent changed files outside the scenes it was given; they were put back', {projectId: ctx.projectId, who, files: strays.slice(0, 40), count: strays.length});
  return strays;
};

// ---------------------------------------------------------------- quantitative: the plan rows

export const REVOICE_PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['rows'],
  properties: {
    rows: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['scene', 'title', 'intent', 'visual', 'cues'],
        properties: {
          scene: {type: 'integer', description: 'The scene number as listed.'},
          title: {type: 'string', description: 'Scene display name, sentence case, at most 40 characters, no double quotes.'},
          intent: {type: 'string', description: 'One sentence: what the viewer understands after this scene.'},
          visual: {type: 'string', description: 'Concrete visual plan for the new words, using stack primitives and palette names.'},
          cues: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['phrase', 'action'],
              properties: {
                phrase: {type: 'string', description: '1–5 consecutive words copied from the scene\'s new narration.'},
                action: {type: 'string', description: 'What appears or changes at that word.'},
              },
            },
          },
        },
      },
    },
  },
} as const;

type PlanRow = {scene: number; title: string; intent: string; visual: string; cues: {phrase: string; action: string}[]};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** The rows the planner returned, checked against the changed scenes; `problems` say why they
 * cannot be used. */
export const validatePlanRows = (raw: unknown, plan: Plan, beats: number[]): {rows: PlanRow[] | null; problems: string[]} => {
  const problems: string[] = [];
  if (!isObj(raw) || !Array.isArray(raw.rows)) return {rows: null, problems: ['The answer is not an object with a "rows" array.']};
  const want = new Set(beats.map((b) => b + 1));
  const rows: PlanRow[] = [];
  const seen = new Set<number>();
  raw.rows.forEach((r, i) => {
    if (!isObj(r) || !Number.isInteger(r.scene)) {
      problems.push(`Row ${i + 1} has no scene number.`);
      return;
    }
    const scene = r.scene as number;
    if (!want.has(scene)) {
      problems.push(`Row ${i + 1} is for scene ${scene}, which did not change: plan only scenes ${[...want].join(', ')}.`);
      return;
    }
    if (seen.has(scene)) {
      problems.push(`Scene ${scene} has more than one row.`);
      return;
    }
    seen.add(scene);
    const tokens = narrationTokens(plan.scenes[scene - 1].narration);
    const cues: PlanRow['cues'] = [];
    for (const c of Array.isArray(r.cues) ? r.cues : []) {
      const phrase = str(isObj(c) ? c.phrase : '').replace(/\s+/g, ' ');
      const action = str(isObj(c) ? c.action : '').replace(/\s+/g, ' ');
      if (!phrase || findRun(tokens, cueTokens(phrase)) < 0) {
        problems.push(`Scene ${scene}: the cue "${phrase}" is not a run of words of its new narration.`);
        continue;
      }
      cues.push({phrase, action: action || 'entrance'});
    }
    rows.push({scene, title: sanitizeTitle(str(r.title) || plan.scenes[scene - 1].title, 40), intent: str(r.intent).replace(/\s+/g, ' '), visual: str(r.visual).replace(/^#+\s*/gm, ''), cues});
  });
  for (const s of want) if (!seen.has(s)) problems.push(`Scene ${s} changed but has no row.`);
  return {rows: problems.length ? null : rows, problems};
};

const parseJson = (r: ClaudeResult): unknown => {
  if (r.structured !== undefined) return r.structured;
  const m = r.text?.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch (e) {
    log('warn', CONTEXT, 'the planner\'s text is not JSON (no structured output either)', {chars: r.text?.length}, e);
    return null;
  }
};

/** Keeps the timings counting as made from the narration: SCRIPT.md must not be newer than them,
 * or a later build aligns the narration again and loses the frames of the beats that were kept. */
export const dateScriptBeforeTimings = (dir: string) => {
  const script = path.join(dir, 'SCRIPT.md');
  try {
    const t = fs.statSync(path.join(dir, TIMINGS_JSON));
    const s = fs.statSync(script);
    if (s.mtimeMs >= t.mtimeMs) fs.utimesSync(script, s.atime, new Date(t.mtimeMs - 1));
  } catch (e) {
    log('warn', CONTEXT, 'the narration could not be dated before the timings; a later build may align the narration again', {dir}, e);
  }
};

const readPlanFile = (dir: string): Plan => JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8')) as Plan;

const PLAN_TIMEOUT_MS = 15 * 60_000;

/** One planner turn for the changed rows, with one corrective resume. */
const planStage = async (ctx: ScopedCtx): Promise<void> => {
  const todo = ctx.beats.filter((b) => !ctx.done(sceneIdForBeat(b)).design);
  if (!todo.length) {
    log('info', CONTEXT, 'every changed scene is planned already; skipping the planner', {projectId: ctx.projectId, trace: ctx.trace});
    return;
  }
  await ctx.stage('plan', `Planning ${todo.length} scene${todo.length === 1 ? '' : 's'}`);
  const project = await loadProject(ctx.projectId);
  const plan = readPlanFile(ctx.dir);
  const changed = new Set(todo);
  const rows = plan.scenes
    .map((s, b) => {
      const head = `### ${b + 1}. ${sceneIdForBeat(b)} "${s.title}"${changed.has(b) ? ' — **CHANGED**' : ''}`;
      const body = changed.has(b)
        ? [`Old narration: "${quote(ctx.before(b))}"`, `New narration: "${quote(s.narration)}"`, `Old intent: ${s.intent}`, `Old visual: ${s.visual}`]
        : [`Narration: "${quote(s.narration)}"`, `Intent: ${s.intent}`, `Visual: ${s.visual}`];
      return [head, ...body].join('\n');
    })
    .join('\n\n');
  const prompt = template('planner-revoice.md', {
    TITLE: plan.title,
    PALETTE: plan.palette.length ? plan.palette.map((c) => `- ${c.name}: ${c.meaning} (${c.color})`).join('\n') : '- (none)',
    ROWS: rows,
    CHANGED_COUNT: todo.length,
    SCENE_COUNT: plan.scenes.length,
    CHANGED_LIST: todo.map((b) => `scene ${b + 1}`).join(', '),
  });
  log('debug', CONTEXT, 'planner prompt written', {projectId: ctx.projectId, chars: prompt.length, scenes: ids(todo)});
  const base = {
    label: `revoice:plan:${ctx.projectId}`,
    cwd: ctx.dir,
    tools: '',
    jsonSchema: REVOICE_PLAN_SCHEMA,
    // The planner is the director of a quantitative project.
    model: CONFIG.directorModel,
    effort: CONFIG.directorEffort,
    timeoutMs: PLAN_TIMEOUT_MS,
  };
  const t0 = performance.now();
  let result = await ctx.deps.run({...base, prompt, sessionId: crypto.randomUUID()});
  ctx.cost(result.costUsd ?? 0);
  for (let attempt = 1; ; attempt++) {
    if (!result.ok) {
      log('error', CONTEXT, 'planner turn failed', {projectId: ctx.projectId, attempt, error: result.error});
      throw new Error(`the planner failed: ${result.error ?? 'no result'}`);
    }
    const v = validatePlanRows(parseJson(result), plan, todo);
    log(v.rows ? 'info' : 'warn', CONTEXT, 'planner rows checked', {projectId: ctx.projectId, attempt, problems: v.problems, ms: Math.round(performance.now() - t0), costUsd: result.costUsd});
    if (v.rows) {
      for (const r of v.rows) plan.scenes[r.scene - 1] = {...plan.scenes[r.scene - 1], title: r.title, intent: r.intent, visual: r.visual, cues: r.cues};
      fs.writeFileSync(path.join(ctx.dir, 'plan.json'), JSON.stringify(plan, null, 2) + '\n');
      fs.writeFileSync(path.join(ctx.dir, 'SCRIPT.md'), renderScriptMd(plan, {durationSec: project.audio?.duration ?? 0}));
      dateScriptBeforeTimings(ctx.dir);
      for (const b of todo) await ctx.finished(sceneIdForBeat(b), 'design');
      return;
    }
    if (attempt >= 2) throw new Error(`the planner's rows for the changed scenes cannot be used: ${v.problems.join(' ').slice(0, 600)}`);
    log('warn', CONTEXT, 'planner rows unusable; asking for corrected rows', {projectId: ctx.projectId, problems: v.problems});
    result = await ctx.deps.run({...base, prompt: `Your rows cannot be used yet. Fix every problem below and return every row again through the structured output.\n\n${v.problems.map((p) => `- ${p}`).join('\n')}`, resume: result.sessionId});
    ctx.cost(result.costUsd ?? 0);
  }
};

// ---------------------------------------------------------------- auto: the designs

const designNote = (dc: DesignJobContext, beat: number, previous: SceneDesign | undefined, changed: Set<number>, designs: Map<number, SceneDesign>, before: string): string => {
  const t = dc.treatment;
  const row = t.scenes[beat];
  const edges: string[] = [];
  const prev = designs.get(beat);
  const next = designs.get(beat + 2);
  // A neighbour that is made again too has no picture yet to hold this scene to.
  if (beat > 0 && row.transitionIn !== 'fade' && !changed.has(beat - 1) && prev && stackOfRow(t.scenes[beat - 1]) === stackOfRow(row))
    edges.push(`- Scene ${beat} is finished and ends on: "${prev.handover.lastFrame}". Your first frame continues it.`);
  const nextRow = t.scenes[beat + 1];
  if (nextRow && nextRow.transitionIn !== 'fade' && !changed.has(beat + 1) && next && stackOfRow(nextRow) === stackOfRow(row))
    edges.push(`- Scene ${beat + 2} is finished and opens on: "${next.handover.firstFrame}". Your last frame must lead into it.`);
  return template('designer-revoice.md', {
    SCENE: beat + 1,
    OLD_NARRATION: quote(before),
    NEW_NARRATION: quote(row.narration),
    PREVIOUS_DESIGN: previous ? JSON.stringify(previous, null, 1) : '(none: the scene had no design)',
    STACK: stackOfRow(row),
    EDGES: edges.join('\n'),
  });
};

/** One fresh designer turn per changed scene, in order; the treatment row then follows the new
 * design and the plan and script are derived from it again. */
const designStage = async (ctx: ScopedCtx): Promise<void> => {
  const todo = ctx.beats.filter((b) => !ctx.done(sceneIdForBeat(b)).design);
  if (!todo.length) {
    log('info', CONTEXT, 'every changed scene is designed already; skipping the designers', {projectId: ctx.projectId, trace: ctx.trace});
    return;
  }
  const project = await loadProject(ctx.projectId);
  const dc0 = await ctx.h.designContext();
  const dc: DesignJobContext = {...dc0, run: ctx.h.guard(ctx.deps.run)};
  const plan = readPlanFile(ctx.dir);
  const {designs} = storyProblems(ctx.dir, dc.timings, dc.fps, plan.scenes.map((s) => s.narration));
  const changed = new Set(ctx.beats);
  let n = 0;
  for (const beat of todo) {
    n++;
    const scene = beat + 1;
    const sceneId = sceneIdForBeat(beat);
    await ctx.stage('design', `Designing scene ${n}/${todo.length}`, {done: n - 1, total: todo.length});
    const act = dc.treatment.acts.find((a) => a.scenes.includes(scene));
    if (!act) throw new Error(`${sceneId} belongs to no act of the treatment`);
    // The design it had is read as it is: it fails validation now that its words changed.
    const previous = (readJsonFile(path.join(ctx.dir, designRel(scene))) as SceneDesign | null) ?? designs.get(scene);
    const note = designNote(dc, beat, previous, changed, designs, ctx.before(beat));
    log('debug', CONTEXT, 'designer note written', {projectId: ctx.projectId, sceneId, chars: note.length});
    // The designer works from what the act holds now, without the design it replaces.
    const context = new Map(designs);
    context.delete(scene);
    const r = await designScene(dc, act, scene, {note, designs: context});
    ctx.cost(r.costUsd);
    if (!r.ok || !r.design) throw new Error(`${sceneId} could not be designed again: ${r.error ?? 'the designer failed'}`);
    designs.set(scene, r.design);
    // The treatment row follows its design, and the plan and script follow the treatment.
    const t = JSON.parse(fs.readFileSync(path.join(ctx.dir, TREATMENT_JSON), 'utf8')) as Treatment;
    t.scenes[beat] = {...t.scenes[beat], point: r.design.point, idea: r.design.concept};
    writeJsonFile(path.join(ctx.dir, TREATMENT_JSON), t);
    deriveFromTreatment(ctx.dir, project.audio?.duration ?? 0);
    dateScriptBeforeTimings(ctx.dir);
    await ctx.finished(sceneId, 'design');
    log('info', CONTEXT, 'scene designed again', {projectId: ctx.projectId, trace: ctx.trace, sceneId, costUsd: r.costUsd});
  }
};

// ---------------------------------------------------------------- the scenes

const writerNote = (sc: SceneJobContext, beat: number, changed: Set<number>): string => {
  const sceneId = sceneIdForBeat(beat);
  const others = sc.plan.scenes.map((_, b) => b).filter((b) => b !== beat);
  const near = others.filter((b) => Math.abs(b - beat) === 1).map(sceneIdForBeat);
  const edges: string[] = [];
  const story = sc.story;
  if (story) {
    const row = story.treatment.scenes[beat];
    const prev = story.designs.get(beat);
    const next = story.designs.get(beat + 2);
    if (beat > 0 && row.transitionIn !== 'fade' && !changed.has(beat - 1) && prev && stackOfRow(story.treatment.scenes[beat - 1]) === stackOfRow(row))
      edges.push(`Your frame 0 must meet the last frame of ${sceneIdForBeat(beat - 1)}: "${prev.handover.lastFrame}".`);
    const nextRow = story.treatment.scenes[beat + 1];
    if (nextRow && nextRow.transitionIn !== 'fade' && !changed.has(beat + 1) && next && stackOfRow(nextRow) === stackOfRow(row))
      edges.push(`Your last frame must meet the first frame of ${sceneIdForBeat(beat + 1)}: "${next.handover.firstFrame}".`);
  }
  return template('writer-revoice.md', {
    SCENE_ID: sceneId,
    NEIGHBOURS: near.length ? `${near.map((id) => `\`scenes/${id}.tsx\``).join(', ')} among them` : 'all of them',
    EDGES: edges.join(' '),
  });
};

const generateStage = async (ctx: ScopedCtx): Promise<void> => {
  const todo = ctx.beats.filter((b) => !ctx.done(sceneIdForBeat(b)).write);
  if (!todo.length) {
    log('info', CONTEXT, 'every changed scene is written already; skipping the writers', {projectId: ctx.projectId, trace: ctx.trace});
    return;
  }
  const sc0 = await ctx.h.sceneContext();
  const sc: SceneJobContext = {...sc0, run: ctx.h.guard(ctx.deps.run)};
  const changed = new Set(ctx.beats);
  let written = 0;
  await ctx.stage('generate', `Writing scenes 0/${todo.length}`, {done: 0, total: todo.length});
  const guard = guardTake(ctx);
  const failures: {sceneId: string; error: string}[] = [];
  const writeOne = async (beat: number) => {
    const sceneId = sceneIdForBeat(beat);
    try {
      const r = await writeScene(sc, beat, {resumeExisting: false, note: writerNote(sc, beat, changed)});
      ctx.cost(r.costUsd);
      guardCheck(ctx, guard, `writer ${sceneId}`);
      if (!r.ok) failures.push({sceneId, error: r.error ?? 'unknown error'});
      else {
        written++;
        await ctx.finished(sceneId, 'write');
      }
    } catch (e) {
      log('error', CONTEXT, 'a scene writer crashed', {projectId: ctx.projectId, sceneId}, e);
      failures.push({sceneId, error: (e as Error).message});
      guardCheck(ctx, guard, `writer ${sceneId}`);
    }
    await syncScenesFromDisk(ctx.projectId).catch((e) => log('warn', CONTEXT, 'the scene library could not be brought in line after a writer', {projectId: ctx.projectId, sceneId}, e));
    await ctx.stage('generate', `Writing scenes ${written}/${todo.length}`, {done: written, total: todo.length}).catch((e) => log('warn', CONTEXT, 'progress could not be shown', {projectId: ctx.projectId}, e));
  };
  const story = sc.story;
  // Inside an act each scene starts from the finished scene before it, as in a build.
  if (story) await poolChained(todo, CONFIG.agentConcurrency, (beat) => continuityPredecessor(story.treatment, beat), writeOne);
  else await pool(todo, CONFIG.agentConcurrency, writeOne);
  if (failures.length) throw new Error(`Could not write ${failures.length} of ${todo.length} scenes: ${failures.map((f) => `${f.sceneId} (${f.error.slice(0, 160)})`).join('; ')}`);
};

const checkStage = async (ctx: ScopedCtx): Promise<void> => {
  await ctx.stage('check', 'Checking the scenes');
  const sc0 = await ctx.h.sceneContext();
  const sc: SceneJobContext = {...sc0, run: ctx.h.guard(ctx.deps.run)};
  const mine = new Set(ids(ctx.beats));
  const groups = await ctx.deps.fullCheck(sc);
  const elsewhere = [...groups.keys()].filter((k) => k === null || !mine.has(k));
  if (elsewhere.length) {
    log('warn', CONTEXT, 'the check found problems outside the rebuilt scenes; they are left as they are', {projectId: ctx.projectId, where: elsewhere.map((k) => k ?? 'shared'), problems: elsewhere.reduce((n, k) => n + (groups.get(k)?.length ?? 0), 0)});
    toast(ctx.projectId, 'warn', `The check found problems outside the rebuilt scenes (${elsewhere.map((k) => k ?? 'shared').join(', ')}); they were left as they are.`);
  }
  const targets = [...groups.keys()].filter((k): k is string => k !== null && mine.has(k));
  if (!targets.length) {
    log('info', CONTEXT, 'the rebuilt scenes pass the check', {projectId: ctx.projectId});
    return;
  }
  const memo = readMemo(ctx.dir);
  const guard = guardTake(ctx);
  let repaired = 0;
  await ctx.stage('check', `Repairing ${targets.length} scene${targets.length === 1 ? '' : 's'}`, {done: 0, total: targets.length});
  await pool(targets, CONFIG.agentConcurrency, async (sceneId) => {
    const r = await repairScene(sc, sceneId, groups.get(sceneId) ?? [], memo.sessions[sceneId]?.sessionId ?? null);
    ctx.cost(r.costUsd);
    guardCheck(ctx, guard, `repair ${sceneId}`);
    repaired++;
    await ctx.stage('check', `Repairing scenes ${repaired}/${targets.length}`, {done: repaired, total: targets.length}).catch((e) => log('warn', CONTEXT, 'progress could not be shown', {projectId: ctx.projectId}, e));
  });
  await syncScenesFromDisk(ctx.projectId).catch((e) => log('warn', CONTEXT, 'the scene library could not be brought in line after repairs', {projectId: ctx.projectId}, e));
  const left = [...(await ctx.deps.fullCheck(sc)).keys()].filter((k): k is string => k !== null && mine.has(k));
  if (left.length) {
    // Like a build: broken scenes show an error card, and the chat agent can fix them.
    log('warn', CONTEXT, 'problems remain in rebuilt scenes after the repair turns', {projectId: ctx.projectId, scenes: left});
    toast(ctx.projectId, 'warn', `Some rebuilt scenes still have problems (${left.join(', ')}). Ask the agent to fix them.`);
  } else log('info', CONTEXT, 'the rebuilt scenes pass the check after repairs', {projectId: ctx.projectId});
};

/**
 * The seams inside an act that touch a rebuilt scene are measured first; only when one of them
 * still changes more of the picture than a continuous cut does is the auditor asked, for those
 * acts, and it may patch only the rebuilt scenes. Best effort, like a build's audit.
 */
const auditStage = async (ctx: ScopedCtx): Promise<void> => {
  const sc = await ctx.h.sceneContext();
  const story = sc.story;
  if (!story) return;
  const mine = new Set(ids(ctx.beats));
  const pairs = inActSeamPairs(story.treatment, sc.timings, sc.fps).filter((p) => mine.has(p.from) || mine.has(p.to));
  if (!pairs.length) {
    log('info', CONTEXT, 'no seam inside an act touches a rebuilt scene; no audit', {projectId: ctx.projectId});
    return;
  }
  await ctx.stage('audit', `Measuring ${pairs.length} seam${pairs.length === 1 ? '' : 's'}`);
  const beatOf = (id: string) => Number(id.slice(1)) - 1;
  const measured = await ctx.deps.measureSeams(ctx.projectId, pairs, 'revoice-seams');
  const failing = pairs.filter((p) => {
    const m = measured.get(`${p.from}>${p.to}`);
    if (!m || 'error' in m) {
      log('warn', CONTEXT, 'a seam of a rebuilt scene could not be measured; it is not audited', {projectId: ctx.projectId, from: p.from, to: p.to});
      return false;
    }
    // A change the designs declare (a cut-in, a cut-out) is meant to change the picture.
    return m.changedPct > UNRESOLVED_PCT && !declaredCut(story.treatment, story.designs, beatOf(p.from), beatOf(p.to));
  });
  log('info', CONTEXT, 'seams of the rebuilt scenes measured', {projectId: ctx.projectId, seams: pairs.map((p) => `${p.from}>${p.to}`), failing: failing.map((p) => `${p.from}>${p.to}`)});
  if (!failing.length) return;
  const acts = auditActs(story.treatment)
    .filter((a) => failing.some((p) => a.beats.includes(beatOf(p.to))))
    .map((a) => a.label);
  await ctx.stage('audit', 'Checking the seams');
  try {
    const guard = guardTake(ctx);
    const r = await ctx.deps.runAudit({
      projectId: ctx.projectId,
      dir: ctx.dir,
      treatment: story.treatment,
      designs: story.designs,
      timings: sc.timings,
      fps: sc.fps,
      run: ctx.h.guard(ctx.deps.run),
      houseRules: sc.houseRules ?? '',
      onlyActs: acts,
      editable: [...mine],
      onProgress: (detail, done, total) => void ctx.stage('audit', detail, done !== undefined && total ? {done, total} : undefined).catch((e) => log('warn', CONTEXT, 'progress could not be shown', {projectId: ctx.projectId}, e)),
    });
    ctx.cost(r.costUsd);
    guardCheck(ctx, guard, 'auditor');
    await syncScenesFromDisk(ctx.projectId).catch((e) => log('warn', CONTEXT, 'the scene library could not be brought in line after the audit', {projectId: ctx.projectId}, e));
    log('info', CONTEXT, 'seams of the rebuilt scenes audited', {projectId: ctx.projectId, acts, edited: r.edited, costUsd: r.costUsd});
  } catch (e) {
    if (ctx.h.cancelled()) throw e;
    // The rebuilt scenes are complete without the audit; its failure must not cost the job.
    log('error', CONTEXT, 'the audit of the rebuilt scenes failed; continuing without it', {projectId: ctx.projectId, trace: ctx.trace, acts}, e);
    toast(ctx.projectId, 'warn', 'The seams of the rebuilt scenes could not be checked; the voiceover replacement finishes without it.');
  }
};

/** Makes the changed scenes again: brief (plan rows or designs), code, check and, in an auto
 * project, the seams. Throws when a step fails; finished steps are kept for a retry. */
export const runScoped = async (ctx: ScopedCtx): Promise<void> => {
  const project = await loadProject(ctx.projectId);
  const auto = project.mode === 'auto';
  log('info', CONTEXT, 'scoped rebuild started', {projectId: ctx.projectId, trace: ctx.trace, mode: project.mode, scenes: ids(ctx.beats), done: Object.fromEntries(ids(ctx.beats).map((id) => [id, ctx.done(id)]))});
  const stop = () => {
    if (ctx.h.cancelled()) throw new Error('the voiceover replacement was cancelled');
  };
  if (auto) await designStage(ctx);
  else await planStage(ctx);
  stop();
  await generateStage(ctx);
  stop();
  await checkStage(ctx);
  stop();
  if (auto) await auditStage(ctx);
  stop();
  log('info', CONTEXT, 'scoped rebuild finished', {projectId: ctx.projectId, trace: ctx.trace, scenes: ids(ctx.beats)});
};
