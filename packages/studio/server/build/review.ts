// The review gate of an auto build. After the designers finish, the build waits in
// build.state = 'review' until the creator approves the treatment and the designs. Meanwhile the
// creator (directly through PATCH, or by asking the chat agent, who edits the files and runs
// `design-check`) can change them; every change is validated and broadcast as a 'review' event.
// Approval re-derives plan.json, SCRIPT.md and the palette from the treatment and resumes the
// build at `cast`.
import fs from 'node:fs';
import path from 'node:path';
import {visualsOf, type ReviewView, type SceneDesign, type SceneId, type StoryEdit, type StoryProblem} from '../../shared/types';
import {record} from '../history';
import {broadcast} from '../hub';
import {log} from '../log';
import {badRequest, conflict, StudioError} from '../projects/errors';
import {loadProject, projectDir, updateProject} from '../projects/store';
import {renderPaletteTs, validatePlan} from './plan';
import {DESIGN_DIR, designRel, readJsonFile, renderTreatmentScriptMd, storyProblems, TREATMENT_JSON, validateDesign, validateTreatment, writeJsonFile, beatWordsOf, projectVisualsOf, treatmentOptionsOf} from './story';
import {beatSlots} from './timing';
import {TIMINGS_JSON} from './audio';
import {listKernelSheets} from './kernel';
import {placesOf, writePlaceAnchors} from './places';
import type {VoiceTimings} from '../../shared/types';

const readTimings = (dir: string): VoiceTimings | null => {
  const t = readJsonFile(path.join(dir, TIMINGS_JSON));
  return t && typeof t === 'object' && Array.isArray((t as VoiceTimings).beats) ? (t as VoiceTimings) : null;
};

/** Narrations aligned to the recording (plan.json), which treatment edits must keep verbatim. */
export const alignedNarrations = (dir: string): string[] | undefined => {
  if (!readTimings(dir)) return undefined;
  const raw = readJsonFile(path.join(dir, 'plan.json'));
  const plan = raw ? validatePlan(raw, null).plan : null;
  return plan?.scenes.map((s) => s.narration);
};

export const reviewView = async (projectId: string): Promise<ReviewView> => {
  const project = await loadProject(projectId);
  const dir = projectDir(projectId);
  const timings = readTimings(dir);
  const {problems, treatment, designs} = storyProblems(dir, timings, project.fps, alignedNarrations(dir));
  const designMap: Record<SceneId, SceneDesign | null> = {};
  const rawDesigns: Record<SceneId, unknown | null> = {};
  const rawOf = (file: string) => {
    const v = readJsonFile(file);
    return v === undefined ? null : v;
  };
  if (treatment) treatment.scenes.forEach((_, i) => (designMap[`s${String(i + 1).padStart(2, '0')}`] = designs.get(i + 1) ?? null));
  // Raw files let the creator see and fix an invalid design; every file in design/ is listed.
  const ids = new Set(Object.keys(designMap));
  try {
    for (const f of fs.readdirSync(path.join(dir, DESIGN_DIR))) if (/^s\d{2,}\.json$/.test(f)) ids.add(f.slice(0, -5));
  } catch {
    // no design/ yet
  }
  for (const id of [...ids].sort()) rawDesigns[id] = rawOf(path.join(dir, DESIGN_DIR, `${id}.json`));
  let kernelSheets: ReviewView['kernelSheets'] = [];
  try {
    kernelSheets = listKernelSheets(dir).map((s) => ({
      id: s.id,
      title: s.title,
      url: `/api/projects/${encodeURIComponent(projectId)}/kernel-sheets/${encodeURIComponent(s.id)}?v=${Math.round(s.mtimeMs)}`,
      updatedAt: new Date(s.mtimeMs).toISOString(),
    }));
  } catch (e) {
    log('warn', 'build:review', 'kernel sheets unreadable; the review shows none', {projectId}, e);
  }
  return {
    projectId,
    mode: project.mode,
    build: project.build,
    treatment,
    designs: designMap,
    rawTreatment: rawOf(path.join(dir, TREATMENT_JSON)),
    rawDesigns,
    problems,
    approvable: project.build.state === 'review' && !!treatment && !problems.some((p) => p.severity === 'error'),
    kernelSheets,
  };
};

const pending = new Map<string, NodeJS.Timeout>();

/** Broadcasts the current ReviewView (debounced; file watchers fire in bursts). Never throws. */
export const broadcastReview = (projectId: string, delayMs = 150): void => {
  clearTimeout(pending.get(projectId));
  pending.set(
    projectId,
    setTimeout(() => {
      pending.delete(projectId);
      reviewView(projectId)
        .then((review) => {
          if (review.mode !== 'auto') return;
          broadcast(projectId, {type: 'review', review});
          log('debug', 'review', 'review broadcast', {projectId, problems: review.problems.length, approvable: review.approvable});
        })
        .catch((e) => log('warn', 'review', 'review broadcast failed', {projectId}, e));
    }, delayMs),
  );
};

/** Whether story files may be edited now: in review, or after the build (the creator iterating).
 * While the build runs past the gate, designs are the writers' input and stay fixed. */
const assertEditable = async (projectId: string) => {
  const p = await loadProject(projectId);
  if (p.mode !== 'auto') throw conflict('this project has no treatment (it was built in quantitative mode)');
  if (p.build.state === 'running') throw conflict('the build is running; edit the treatment and designs while it waits for review or after it finishes');
  return p;
};

// ---------- JSON-pointer edits ----------

const decode = (seg: string) => seg.replace(/~1/g, '/').replace(/~0/g, '~');

/** Applies RFC 6901 pointer edits (replace/add a value; array index "-" appends; value undefined
 * deletes) to a deep copy of `doc`. Throws 400 on a path that does not exist. */
export const applyEdits = (doc: unknown, edits: StoryEdit[]): unknown => {
  const root = structuredClone(doc) as Record<string, unknown>;
  for (const e of edits) {
    if (e?.path === '') {
      // "" replaces the whole document (e.g. pasting a corrected design).
      if (!e.value || typeof e.value !== 'object' || Array.isArray(e.value)) throw badRequest('an edit of the whole document ("") needs an object value');
      for (const k of Object.keys(root)) delete root[k];
      Object.assign(root, structuredClone(e.value));
      continue;
    }
    if (typeof e?.path !== 'string' || !e.path.startsWith('/')) throw badRequest(`edit path "${String(e?.path)}" must be a JSON pointer starting with "/" (or "" for the whole document)`);
    const segs = e.path.slice(1).split('/').map(decode);
    let node: unknown = root;
    for (const s of segs.slice(0, -1)) {
      if (Array.isArray(node) && /^\d+$/.test(s) && Number(s) < node.length) node = node[Number(s)];
      else if (node && typeof node === 'object' && !Array.isArray(node) && s in (node as object)) node = (node as Record<string, unknown>)[s];
      else throw badRequest(`edit path "${e.path}" does not exist`);
    }
    const last = segs[segs.length - 1];
    if (Array.isArray(node)) {
      if (last === '-') node.push(e.value);
      else if (/^\d+$/.test(last) && Number(last) <= node.length) {
        if (e.value === undefined) node.splice(Number(last), 1);
        else node[Number(last)] = e.value;
      } else throw badRequest(`edit path "${e.path}": no index ${last}`);
    } else if (node && typeof node === 'object') {
      if (e.value === undefined) delete (node as Record<string, unknown>)[last];
      else (node as Record<string, unknown>)[last] = e.value;
    } else throw badRequest(`edit path "${e.path}" does not point into an object or array`);
  }
  return root;
};

class InvalidEdit extends StudioError {
  constructor(
    message: string,
    readonly problems: StoryProblem[],
  ) {
    super(422, message);
  }
}
export const isInvalidEdit = (e: unknown): e is InvalidEdit => e instanceof InvalidEdit;

/** Edits treatment.json. Narration and the scene count are fixed once the narration is aligned. */
export const patchTreatment = async (projectId: string, edits: StoryEdit[]): Promise<ReviewView> => {
  const project = await assertEditable(projectId);
  const dir = projectDir(projectId);
  const raw = readJsonFile(path.join(dir, TREATMENT_JSON));
  const wholeDoc = edits[0]?.path === '';
  if ((!raw || typeof raw !== 'object') && !wholeDoc) throw conflict('treatment.json is missing or not valid JSON; replace it as a whole (edit path "")');
  const next = applyEdits(raw && typeof raw === 'object' ? raw : {}, edits);
  const v = validateTreatment(next, null, alignedNarrations(dir), visualsOf(project), treatmentOptionsOf(dir));
  log(v.treatment ? 'info' : 'warn', 'review', 'treatment patch validated', {projectId, edits: edits.map((e) => e.path), fatal: v.fatal, warnings: v.warnings});
  if (!v.treatment) throw new InvalidEdit(`the edited treatment is invalid: ${v.fatal.join(' ')}`, v.issues.errors.map((i) => ({file: TREATMENT_JSON, severity: 'error' as const, ...i})));
  writeJsonFile(path.join(dir, TREATMENT_JSON), v.treatment);
  log('info', 'review', 'treatment patched', {projectId, edits: edits.length});
  const view = await reviewView(projectId);
  broadcast(projectId, {type: 'review', review: view});
  return view;
};

/** Edits design/sNN.json; the result must validate against its treatment row and beat words. */
export const patchDesign = async (projectId: string, sceneId: SceneId, edits: StoryEdit[]): Promise<ReviewView> => {
  const project = await assertEditable(projectId);
  const dir = projectDir(projectId);
  const m = /^s(\d{2,})$/.exec(sceneId);
  if (!m) throw badRequest(`"${sceneId}" is not a scene id of the form sNN`);
  const scene = Number(m[1]);
  const tv = validateTreatment(readJsonFile(path.join(dir, TREATMENT_JSON)), null, undefined, visualsOf(project), treatmentOptionsOf(dir));
  if (!tv.treatment) throw conflict(`treatment.json is invalid; fix it first: ${tv.fatal.join(' ')}`);
  if (scene < 1 || scene > tv.treatment.scenes.length) throw badRequest(`scene ${sceneId} does not exist (s01–s${String(tv.treatment.scenes.length).padStart(2, '0')})`);
  const timings = readTimings(dir);
  if (!timings) throw conflict('the narration is not aligned yet');
  const file = path.join(dir, designRel(scene));
  const raw = readJsonFile(file);
  const wholeDoc = edits[0]?.path === '';
  if ((!raw || typeof raw !== 'object') && !wholeDoc) throw conflict(`${designRel(scene)} is missing or not valid JSON; replace it as a whole (edit path "")`);
  const next = applyEdits(raw && typeof raw === 'object' ? raw : {}, edits);
  const v = validateDesign(next, {scene, treatment: tv.treatment, beatWords: beatWordsOf(timings, scene - 1), frames: beatSlots(timings, project.fps)[scene - 1]?.frames});
  log(v.design ? 'info' : 'warn', 'review', 'design patch validated', {projectId, sceneId, edits: edits.map((e) => e.path), errors: v.errors, warnings: v.warnings});
  if (!v.design) throw new InvalidEdit(`the edited design is invalid: ${v.errors.join(' ')}`, v.issues.errors.map((i) => ({file: designRel(scene), severity: 'error' as const, ...i, scene})));
  writeJsonFile(file, v.design);
  log('info', 'review', 'design patched', {projectId, sceneId, edits: edits.length});
  const view = await reviewView(projectId);
  broadcast(projectId, {type: 'review', review: view});
  return view;
};

/** Problems of the treatment and the given designs (all when empty), for `design-check`. */
export const checkStory = async (projectId: string, scenes?: number[]): Promise<{ok: boolean; problems: StoryProblem[]}> => {
  const project = await loadProject(projectId);
  const dir = projectDir(projectId);
  const {problems} = storyProblems(dir, readTimings(dir), project.fps, alignedNarrations(dir), scenes);
  const ok = !problems.some((p) => p.severity === 'error');
  log(ok ? 'info' : 'warn', 'review', 'story check', {projectId, scenes: scenes ?? 'all', errors: problems.filter((p) => p.severity === 'error').length, warnings: problems.filter((p) => p.severity === 'warning').length});
  return {ok, problems};
};

/** Re-derives plan.json, SCRIPT.md, shared/palette.ts and the place anchors (shared/world/<id>.anchors.ts) from the (possibly edited) treatment.
 * SCRIPT.md keeps its modification time when its read-aloud is unchanged, so the alignment is not
 * considered stale by a resumed build. */
export const deriveFromTreatment = (dir: string, durationSec: number): void => {
  const v = validateTreatment(readJsonFile(path.join(dir, TREATMENT_JSON)), null, alignedNarrations(dir), projectVisualsOf(dir), treatmentOptionsOf(dir));
  if (!v.treatment || !v.plan) throw conflict(`treatment.json is invalid: ${v.fatal.join(' ')}`);
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify(v.plan, null, 2) + '\n');
  const scriptFile = path.join(dir, 'SCRIPT.md');
  let before: fs.Stats | null = null;
  try {
    before = fs.statSync(scriptFile);
  } catch {
    before = null;
  }
  fs.writeFileSync(scriptFile, renderTreatmentScriptMd(v.treatment, {durationSec}));
  // Narrations are immutable after alignment (validated above), so the read-aloud is unchanged.
  if (before) fs.utimesSync(scriptFile, before.atime, before.mtime);
  const palette = path.join(dir, 'shared/palette.ts');
  fs.mkdirSync(path.dirname(palette), {recursive: true});
  fs.writeFileSync(palette, renderPaletteTs(v.plan));
  writePlaceAnchors(dir, placesOf(v.treatment));
};

/** Approves the review: validates, notes approvedAt, records the state in the history, and resumes the build via `resume`. */
export const approveReview = async (projectId: string, resume: () => void): Promise<{approvedAt: string}> => {
  const project = await loadProject(projectId);
  if (project.build.state !== 'review') throw conflict(`the build is not waiting for review (state: ${project.build.state})`);
  const dir = projectDir(projectId);
  const {problems} = storyProblems(dir, readTimings(dir), project.fps, alignedNarrations(dir));
  const errors = problems.filter((p) => p.severity === 'error');
  if (errors.length) {
    log('warn', 'review', 'approve refused: problems remain', {projectId, errors: errors.map((p) => `${p.file}: ${p.message}`).slice(0, 20)});
    throw new InvalidEdit(`fix ${errors.length} problem${errors.length === 1 ? '' : 's'} before approving: ${errors.slice(0, 5).map((p) => `${p.file}: ${p.message}`).join(' ')}`, errors);
  }
  deriveFromTreatment(dir, project.audio?.duration ?? 0);
  const approvedAt = new Date().toISOString();
  await updateProject(projectId, (p) => {
    p.build = {...p.build, approvedAt};
  });
  try {
    await record(dir, 'build: approved treatment and designs', {baseline: true});
  } catch (e) {
    log('error', 'review', 'could not record the approved story in the project history; continuing', {projectId}, e);
  }
  log('info', 'review', 'review approved; resuming the build at cast', {projectId, approvedAt, warnings: problems.length});
  resume();
  return {approvedAt};
};
