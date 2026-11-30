// The continuity audit of an auto build: the last pass before the scenes go on the timeline. It
// makes every object that appears in more than one scene, adjacent or not, the same object in each
// of them, and keeps every cut inside an act continuous.
//
// Lightweight by construction. Per act (a run of scenes between fades) one agent turn with no tools
// reads, inlined: the act's scene code, the earlier scenes where its recurring objects first appear,
// the act's designs, the seams measured at its cuts and the frames its cues resolve to. It returns
// findings with exact text patches. The server applies the patches (a finding's patches together or
// not at all), checks the edited scenes and measures their seams again. One follow-up turn in the
// same session gets what failed, was undone or got worse, and may correct it. A finding whose
// scenes fail the check, or that leaves a seam worse than before, is undone. Only the act's scene
// files can change. Report: .studio/build/audit.json and a note in the creator's chat. Best effort:
// the caller treats a failure as non-fatal.
import {normLayerId} from './places';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {SceneDesign, Treatment, VoiceTimings} from '../../shared/types';
import type {ClaudeResult} from '../agent/claude';
import {postNote} from '../agent/chat';
import {checkProject} from '../check';
import {CONFIG} from '../config';
import {log} from '../log';
import {auditorPrompt, auditorRepairPrompt, AUDITOR_SYSTEM} from '../prompts';
import {renderSeams, type SeamResult} from '../render/seams';
import {styleFileOf} from '../style';
import type {RunClaudeFn} from './plan';
import {BUILD_STATE_DIR} from './scaffold';
import {actPredecessor, inActSeamPairs, pool, sceneIdForBeat} from './scenes';
import {stackOfRow, writeJsonFile} from './story';
import {cueTokens} from './text';
import {beatSlots, sceneWords, type SceneWordFrame} from './timing';

/** One turn reads ~30–40k tokens and writes a JSON report; this only bounds a hung run. */
const TURN_TIMEOUT_MS = 20 * 60_000;
/** A seam still changing more than this share of pixels without a declared cut is unresolved. The
 * idle motion of living figures alone leaves 0.4–0.7 % at a continuous cut. */
export const UNRESOLVED_PCT = 1;
/** A seam got worse when its share rises by more than this many points or this fraction of its
 * value, whichever is larger. At a reframe the camera change dominates the share, so a fix that
 * moves an object into place can shift it by a point without making the cut worse. */
const WORSE_PCT = 0.5;
const WORSE_REL = 0.1;
const isWorse = (before: number | null, after: number | null) => before !== null && after !== null && after > before + Math.max(WORSE_PCT, WORSE_REL * before);
/** A cut-in or cut-out changes the framing by at least this factor; below it is a reframe. */
const CUT_SCALE = 1.8;
/** Earlier scenes inlined per act as read-only references for its recurring objects. */
const MAX_REFS = 6;
export const AUDIT_REPORT = path.join(BUILD_STATE_DIR, 'audit.json');

const CLASSES = ['state', 'identity', 'rule', 'text'] as const;
export type AuditClass = (typeof CLASSES)[number];
type Patch = {scene: string; old: string; new: string};
type RawFinding = {object: string; class: AuditClass; scenes: string[]; evidence: string; reason?: string; patches: Patch[]};
type RawObject = {name: string; scenes: string[]; identity: string};
type RawOutput = {summary: string; objects: RawObject[]; findings: RawFinding[]};

export type AuditFinding = {act: string; round: 1 | 2; object: string; class: AuditClass; scenes: string[]; evidence: string; action: 'fixed' | 'reported' | 'failed'; reason?: string; patches: Patch[]};
/** One in-act seam: changed share before and after the pass (null: not measured). Only seams that
 * touch an edited scene are measured again (`remeasured`). */
export type AuditSeam = {from: string; to: string; transition: string; declared: boolean; before: number | null; after: number | null; remeasured: boolean; image?: string; unresolved: boolean};
export type AuditActResult = {act: string; scenes: string[]; ok: boolean; error?: string; summary?: string; objects: number; edited: string[]; fixed: number; reported: number; failed: number; costUsd: number; ms: number};
export type AuditReport = {at: string; acts: AuditActResult[]; objects: (RawObject & {act: string})[]; findings: AuditFinding[]; seams: AuditSeam[]};

export type AuditContext = {
  projectId: string;
  dir: string;
  treatment: Treatment;
  designs: Map<number, SceneDesign>;
  timings: VoiceTimings;
  fps: number;
  run: RunClaudeFn;
  /** House rules block for the system prompt ('' when there are none). */
  houseRules: string;
  onProgress?: (detail: string, done?: number, total?: number) => void;
  /** Audit only these acts (labels from auditActs); the others are left alone and unmeasured. */
  onlyActs?: string[];
  /** Scene ids the auditor may patch; the other scenes of the audited acts are read as they are
   * and stay unchanged. Default: every scene of the audited acts. */
  editable?: string[];
};
export type AuditOutcome = {costUsd: number; edited: string[]; report: AuditReport};

const TRANSITION_WORDS: Record<string, string> = {cut: 'cut', match: 'match cut', camera: 'camera handover (the move continues across the cut)'};
const seamKey = (from: string, to: string) => `${from}>${to}`;
const sceneFile = (dir: string, id: string) => path.join(dir, 'scenes', `${id}.tsx`);

// ---------- acts ----------

export type AuditAct = {label: string; beats: number[]};

/** The runs of scenes between fades, labelled with the treatment act holding their first scene
 * (suffixed when one treatment act holds several runs). */
export const auditActs = (t: Treatment): AuditAct[] => {
  const runs: number[][] = [];
  t.scenes.forEach((_, beat) => {
    if (actPredecessor(t, beat) === null || !runs.length) runs.push([beat]);
    else runs[runs.length - 1].push(beat);
  });
  const actOf = (beat: number) => t.acts.find((a) => a.scenes.includes(beat + 1))?.id ?? `scenes ${sceneIdForBeat(beat)}`;
  const count = new Map<string, number>();
  runs.forEach((r) => count.set(actOf(r[0]), (count.get(actOf(r[0])) ?? 0) + 1));
  const seen = new Map<string, number>();
  return runs.map((beats) => {
    const id = actOf(beats[0]);
    const k = (seen.get(id) ?? 0) + 1;
    seen.set(id, k);
    return {label: (count.get(id) ?? 1) > 1 ? `${id}.${k}` : id, beats};
  });
};

// ---------- recurring objects (free: from the designs) ----------

/** Design layer ids name the same object loosely ("creamFinder", "cream-finder", "ties"). */
const normId = normLayerId;
/** Objects of a design: cast members, normalised layer ids and the places it is set in. */
const objectKeys = (d: SceneDesign | undefined): string[] => (d ? [...new Set([...d.layers.map((l) => l.castRef ?? normId(l.id)), ...(d.places ?? []).map((p) => `place:${p}`)])] : []);

/** Earlier scenes, outside the act, where objects of the act first appear (by castRef or layer id):
 * the read-only references for identity across acts. At most MAX_REFS, those covering the most
 * objects first. Objects the designs name differently in each scene are not matched here; the
 * auditor still compares everything inside its act. */
export const referenceScenes = (t: Treatment, designs: Map<number, SceneDesign>, act: AuditAct): {sceneId: string; objects: string[]}[] => {
  const first = new Map<string, number>();
  t.scenes.forEach((_, beat) => objectKeys(designs.get(beat + 1)).forEach((k) => first.has(k) || first.set(k, beat)));
  const byBeat = new Map<number, Set<string>>();
  for (const b of act.beats)
    for (const k of objectKeys(designs.get(b + 1))) {
      const f = first.get(k);
      if (f !== undefined && f < act.beats[0]) byBeat.set(f, (byBeat.get(f) ?? new Set()).add(k));
    }
  const ranked = [...byBeat].sort((a, b) => b[1].size - a[1].size || a[0] - b[0]);
  if (ranked.length > MAX_REFS) log('debug', 'build:audit', 'reference scenes capped', {act: act.label, dropped: ranked.slice(MAX_REFS).map(([b, o]) => `${sceneIdForBeat(b)}:${[...o].join(',')}`)});
  return ranked
    .slice(0, MAX_REFS)
    .sort((a, b) => a[0] - b[0])
    .map(([b, o]) => ({sceneId: sceneIdForBeat(b), objects: [...o]}));
};

// ---------- declared cuts (from the designs, never from the agent) ----------

/** Height of the framed view at the camera's first or last design key (any unit; only ratios
 * matter), or null when the design has no camera of that kind. */
const framing = (d: SceneDesign | undefined, which: 'first' | 'last'): {dim: '2d' | '3d'; h: number} | null => {
  if (!d) return null;
  const pick = <T>(keys: T[] | undefined) => (keys?.length ? (which === 'first' ? keys[0] : keys[keys.length - 1]) : undefined);
  const k3 = pick(d.camera3d?.keys);
  if (d.dimension === '3d' && k3) {
    const dist = Math.hypot(k3.pos.x - k3.target.x, k3.pos.y - k3.target.y, k3.pos.z - k3.target.z);
    const h = dist * Math.tan(((k3.fov || 0) * Math.PI) / 360);
    return h > 0 ? {dim: '3d', h} : null;
  }
  const k2 = pick(d.camera?.keys);
  if (k2 && k2.zoom > 0) return {dim: '2d', h: 1 / k2.zoom};
  return null;
};

/** True when the incoming scene's design changes the picture on purpose at the cut: a change of
 * stack, a match cut, a change of register or dimension, or a cut-in/out of at least CUT_SCALE
 * between the designed framings. A camera handover is never a declared change: the move continues
 * from the outgoing scene's last key. A new place described only in prose is not detected. */
export const declaredCut = (t: Treatment, designs: Map<number, SceneDesign>, fromBeat: number, toBeat: number): boolean => {
  const a = t.scenes[fromBeat];
  const b = t.scenes[toBeat];
  if (!a || !b) return false;
  // Two stacks share no picture: the cut between them is a new one by construction.
  if (stackOfRow(a) !== stackOfRow(b)) return true;
  if (b.transitionIn === 'match') return true;
  const da = designs.get(fromBeat + 1);
  const db = designs.get(toBeat + 1);
  if ((da?.register ?? a.register) !== (db?.register ?? b.register)) return true;
  if ((da?.dimension ?? a.dimension) !== (db?.dimension ?? b.dimension)) return true;
  if (b.transitionIn === 'camera') return false;
  const out = framing(da, 'last');
  const into = framing(db, 'first');
  if (!out || !into || out.dim !== into.dim) return false;
  const r = out.h / into.h;
  return r >= CUT_SCALE || r <= 1 / CUT_SCALE;
};

// ---------- cue frames (free: same maths as the runtime's cue()) ----------

const CUE_RE = /\bcue\(\s*(['"`])((?:\\.|(?!\1).)*?)\1\s*(?:,\s*\{([^}]*)\})?\s*\)/g;

/** Every literal cue('…') in a scene with the scene-local frame it resolves to, so the auditor
 * can tell which keys have been reached by the last frame without running anything. */
export const cueFrames = (src: string, words: SceneWordFrame[]): string[] => {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of src.matchAll(CUE_RE)) {
    const [, , phrase, rawOpts] = m;
    const opts = (rawOpts ?? '').trim();
    const key = `${phrase}|${opts}`;
    if (seen.has(key) || phrase.includes('${')) continue;
    seen.add(key);
    const nth = Number(/\bnth\s*:\s*(\d+)/.exec(opts)?.[1] ?? 0);
    const end = /\bend\s*:\s*true/.test(opts);
    const want = cueTokens(phrase);
    let n = 0;
    let frame: number | null = null;
    for (let i = 0; want.length && i + want.length <= words.length; i++) {
      if (want.every((w, k) => words[i + k].word === w) && n++ === nth) {
        frame = end ? words[i + want.length - 1].endFrame : words[i].frame;
        break;
      }
    }
    const note = /\boffset\s*:/.test(opts) ? ' plus its offset' : '';
    out.push(`cue('${phrase}'${opts ? `, {${opts}}` : ''}) = ${frame === null ? 'not found' : `frame ${frame}${note}`}`);
  }
  return out;
};

// ---------- the agent's output ----------

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['objects', 'findings', 'summary'],
  properties: {
    summary: {type: 'string'},
    objects: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'scenes', 'identity'],
        properties: {name: {type: 'string'}, scenes: {type: 'array', items: {type: 'string'}}, identity: {type: 'string'}},
      },
    },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['object', 'class', 'scenes', 'evidence', 'patches'],
        properties: {
          object: {type: 'string'},
          class: {type: 'string', enum: [...CLASSES]},
          scenes: {type: 'array', items: {type: 'string'}},
          evidence: {type: 'string'},
          reason: {type: 'string'},
          patches: {
            type: 'array',
            items: {type: 'object', additionalProperties: false, required: ['scene', 'old', 'new'], properties: {scene: {type: 'string'}, old: {type: 'string'}, new: {type: 'string'}}},
          },
        },
      },
    },
  },
} as const;

const str = (x: unknown) => (typeof x === 'string' ? x : '');
const strs = (x: unknown) => (Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string').map((v) => v.trim()) : []);

const parseOutput = (projectId: string, act: string, r: ClaudeResult): RawOutput | null => {
  let raw: unknown = r.structured;
  if (raw === undefined) {
    const m = r.text?.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        raw = JSON.parse(m[0]);
      } catch (e) {
        log('warn', 'build:audit', 'auditor text is not JSON (no structured output either)', {projectId, act, chars: r.text?.length}, e);
      }
    }
  }
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as {summary?: unknown; objects?: unknown; findings?: unknown};
  let dropped = 0;
  const findings: RawFinding[] = [];
  for (const f of Array.isArray(o.findings) ? o.findings : []) {
    const x = (f ?? {}) as Record<string, unknown>;
    if (typeof x.object !== 'string' || !(CLASSES as readonly unknown[]).includes(x.class)) {
      dropped++;
      continue;
    }
    const patches = (Array.isArray(x.patches) ? x.patches : [])
      .map((p) => (p ?? {}) as Record<string, unknown>)
      .filter((p) => typeof p.scene === 'string' && typeof p.old === 'string' && typeof p.new === 'string')
      .map((p) => ({scene: (p.scene as string).trim(), old: p.old as string, new: p.new as string}));
    findings.push({object: x.object, class: x.class as AuditClass, scenes: strs(x.scenes), evidence: str(x.evidence), ...(x.reason ? {reason: str(x.reason)} : {}), patches});
  }
  const objects: RawObject[] = (Array.isArray(o.objects) ? o.objects : []).flatMap((v) => {
    const x = (v ?? {}) as Record<string, unknown>;
    return typeof x.name === 'string' ? [{name: x.name, scenes: strs(x.scenes), identity: str(x.identity)}] : [];
  });
  if (dropped) log('warn', 'build:audit', 'malformed findings dropped', {projectId, act, dropped});
  log('debug', 'build:audit', 'auditor output parsed', {projectId, act, objects: objects.length, findings: findings.length, patches: findings.reduce((n, f) => n + f.patches.length, 0)});
  return {summary: str(o.summary), objects, findings};
};

// ---------- patches ----------

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Replaces the one occurrence of `old`. Falls back to a whitespace-insensitive match, since a
 * model copying code can change indentation or line breaks without changing the code. */
export const applyPatch = (src: string, p: {old: string; new: string}): {ok: true; out: string; loose: boolean} | {ok: false; why: string} => {
  if (!p.old.trim()) return {ok: false, why: '`old` is empty'};
  const at = src.indexOf(p.old);
  if (at >= 0) {
    if (src.indexOf(p.old, at + 1) >= 0) return {ok: false, why: '`old` occurs more than once'};
    return {ok: true, out: src.slice(0, at) + p.new + src.slice(at + p.old.length), loose: false};
  }
  const lead = /^\s*/.exec(p.old)![0];
  const trail = /\s*$/.exec(p.old)![0];
  const re = new RegExp(p.old.trim().split(/\s+/).map(escapeRe).join('\\s+'), 'g');
  const hits = [...src.matchAll(re)];
  if (hits.length !== 1) return {ok: false, why: hits.length ? '`old` occurs more than once' : '`old` is not in the file'};
  let rep = p.new;
  if (lead && rep.startsWith(lead)) rep = rep.slice(lead.length);
  if (trail && rep.endsWith(trail)) rep = rep.slice(0, rep.length - trail.length);
  const h = hits[0];
  return {ok: true, out: src.slice(0, h.index) + rep + src.slice(h.index! + h[0].length), loose: true};
};

/** A finding as the server tracks it: applied findings are folded onto the original files in order. */
type Tracked = RawFinding & {act: string; round: 1 | 2; n: number; status: 'applied' | 'reported' | 'failed'; why?: string};

/** Original files plus every applied finding, in order; its patches apply together or not at all.
 * A finding whose patch does not apply (it may depend on one that was undone) is skipped and
 * returned in `failures`; with `commit` it is also marked failed. */
const fold = (originals: Map<string, string>, findings: Tracked[], own: Map<string, string>, commit: boolean): {texts: Map<string, string>; loose: number; failures: number} => {
  const texts = new Map(originals);
  let loose = 0;
  let failures = 0;
  for (const f of findings) {
    if (f.status !== 'applied') continue;
    const next = new Map<string, string>();
    let why: string | null = null;
    for (const [i, p] of f.patches.entries()) {
      if (own.get(p.scene) !== f.act) {
        why = `patch ${i + 1} targets ${p.scene}, which is not a scene this pass may change`;
        break;
      }
      const src = next.get(p.scene) ?? texts.get(p.scene);
      if (src === undefined) {
        why = `patch ${i + 1}: scenes/${p.scene}.tsx does not exist`;
        break;
      }
      const r = applyPatch(src, p);
      if (!r.ok) {
        why = `patch ${i + 1} (${p.scene}): ${r.why}`;
        break;
      }
      next.set(p.scene, r.out);
      if (r.loose) loose++;
    }
    if (why) {
      failures++;
      if (commit) {
        f.status = 'failed';
        f.why = why;
      }
    } else next.forEach((v, k) => texts.set(k, v));
  }
  return {texts, loose, failures};
};

const writeScene = (dir: string, id: string, text: string) => {
  const file = sceneFile(dir, id);
  const tmp = `${file}.${process.pid}.audit.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
};

// ---------- seams ----------

/** Renders both sides of each seam and measures how much of the picture changes across it, keyed
 * `from>to`. A seam that could not be measured is in the map with its error; when nothing could
 * be measured the map is empty. Never throws. */
export const measureSeams = async (projectId: string, pairs: {from: string; to: string; fromFrame: number}[], name: string): Promise<Map<string, SeamResult>> => {
  const out = new Map<string, SeamResult>();
  if (!pairs.length) return out;
  try {
    for (const r of await renderSeams(projectId, pairs, name)) out.set(seamKey(r.from, r.to), r);
    const failed = [...out.values()].filter((r) => 'error' in r);
    if (failed.length) log('warn', 'build:audit', 'some seams could not be measured', {projectId, name, failed: failed.map((r) => `${r.from}→${r.to}`)});
  } catch (e) {
    log('warn', 'build:audit', 'seam measurement failed; continuing without it', {projectId, name, pairs: pairs.length}, e);
  }
  return out;
};

const measure = measureSeams;

const pctOf = (r: SeamResult | undefined): number | null => (r && !('error' in r) ? r.changedPct : null);

// ---------- the stage ----------

type Turn = {ok: boolean; error?: string; out: RawOutput | null; costUsd: number; ms: number};
type ActState = {act: AuditAct; ids: string[]; sessionId: string; turns: Turn[]};

export const runAudit = async (ctx: AuditContext): Promise<AuditOutcome> => {
  const t0 = performance.now();
  fs.rmSync(path.join(ctx.dir, AUDIT_REPORT), {force: true});
  const acts = auditActs(ctx.treatment).filter((a) => !ctx.onlyActs || ctx.onlyActs.includes(a.label));
  if (!acts.length) throw new Error(ctx.onlyActs ? `no act matches ${ctx.onlyActs.join(', ')}` : 'the treatment has no scenes to audit');
  const inActs = new Map<string, string>(acts.flatMap((a) => a.beats.map((b) => [sceneIdForBeat(b), a.label] as [string, string])));
  // Scenes the pass may change; the others of its acts are read as finished pictures.
  const editable = ctx.editable ? new Set(ctx.editable) : null;
  const own = editable ? new Map([...inActs].filter(([id]) => editable.has(id))) : inActs;
  const pairs = inActSeamPairs(ctx.treatment, ctx.timings, ctx.fps).filter((p) => inActs.has(p.to));
  const beatOf = (id: string) => Number(id.slice(1)) - 1;
  const transitionOf = (to: string) => ctx.treatment.scenes[beatOf(to)]?.transitionIn ?? 'cut';
  const slots = beatSlots(ctx.timings, ctx.fps);

  // Every scene the pass reads: its own scenes and the reference scenes of each act.
  const refs = new Map(acts.map((a) => [a.label, referenceScenes(ctx.treatment, ctx.designs, a)]));
  const originals = new Map<string, string>();
  for (const id of new Set([...inActs.keys(), ...[...refs.values()].flat().map((r) => r.sceneId)])) {
    try {
      originals.set(id, fs.readFileSync(sceneFile(ctx.dir, id), 'utf8'));
    } catch (e) {
      log('warn', 'build:audit', 'scene file unreadable; the audit leaves it out', {projectId: ctx.projectId, sceneId: id}, e);
    }
  }
  log('info', 'build:audit', 'audit started', {
    projectId: ctx.projectId,
    acts: acts.map((a) => `${a.label}:${a.beats.length}`),
    seams: pairs.length,
    references: Object.fromEntries([...refs].map(([k, v]) => [k, v.map((r) => r.sceneId)])),
    houseRules: !!ctx.houseRules,
    model: CONFIG.auditModel,
    effort: CONFIG.auditEffort,
  });

  ctx.onProgress?.(`Auditing continuity: measuring ${pairs.length} seams`);
  const before = await measure(ctx.projectId, pairs, 'audit-before');

  const states: ActState[] = acts.map((act) => ({act, ids: act.beats.map(sceneIdForBeat), sessionId: randomUUID(), turns: []}));
  const turn = async (st: ActState, prompt: string, round: 1 | 2): Promise<Turn> => {
    const t1 = performance.now();
    try {
      const r = await ctx.run({
        label: `build:audit:${ctx.projectId}:${st.act.label}${round === 2 ? ':repair' : ''}`,
        cwd: ctx.dir,
        prompt,
        ...(round === 1 ? {sessionId: st.sessionId} : {resume: st.sessionId}),
        appendSystemPrompt: AUDITOR_SYSTEM + ctx.houseRules,
        tools: '',
        jsonSchema: OUTPUT_SCHEMA,
        model: CONFIG.auditModel,
        effort: CONFIG.auditEffort,
        timeoutMs: TURN_TIMEOUT_MS,
      });
      const ms = Math.round(performance.now() - t1);
      const costUsd = r.costUsd ?? 0;
      if (!r.ok) {
        log('error', 'build:audit', 'auditor turn failed', {projectId: ctx.projectId, act: st.act.label, round, sessionId: st.sessionId, error: r.error, ms, costUsd});
        return {ok: false, error: r.error ?? 'the turn failed', out: null, costUsd, ms};
      }
      const out = parseOutput(ctx.projectId, st.act.label, r);
      if (!out) {
        log('error', 'build:audit', 'auditor returned no usable output', {projectId: ctx.projectId, act: st.act.label, round, sessionId: st.sessionId, ms, costUsd});
        return {ok: false, error: 'no usable output', out: null, costUsd, ms};
      }
      log('info', 'build:audit', 'auditor turn finished', {projectId: ctx.projectId, act: st.act.label, round, objects: out.objects.length, findings: out.findings.length, ms, costUsd});
      return {ok: true, out, costUsd, ms};
    } catch (e) {
      const ms = Math.round(performance.now() - t1);
      log('error', 'build:audit', 'auditor turn crashed', {projectId: ctx.projectId, act: st.act.label, round, sessionId: st.sessionId, ms}, e);
      return {ok: false, error: (e as Error).message, out: null, costUsd: 0, ms};
    }
  };

  // ---- round 1: one turn per act ----
  let done = 0;
  ctx.onProgress?.(`Auditing continuity: act 0/${acts.length}`, 0, acts.length);
  await pool(states, CONFIG.agentConcurrency, async (st) => {
    let prompt = auditorPrompt({
      videoTitle: ctx.treatment.title,
      act: st.act.label,
      scenes: st.act.beats.map((beat, i) => {
        const id = sceneIdForBeat(beat);
        const row = ctx.treatment.scenes[beat];
        const d = ctx.designs.get(beat + 1);
        return {
          sceneId: id,
          frames: slots[beat]?.frames ?? 0,
          transition: i === 0 ? (beat === 0 ? 'fade (video start)' : 'fade (act start)') : (TRANSITION_WORDS[row.transitionIn] ?? row.transitionIn),
          declared: i > 0 && declaredCut(ctx.treatment, ctx.designs, beat - 1, beat),
          register: d?.register ?? row.register,
          dimension: d?.dimension ?? row.dimension,
          stack: stackOfRow(row),
          seamPct: i === 0 ? null : pctOf(before.get(seamKey(sceneIdForBeat(beat - 1), id))),
          cues: cueFrames(originals.get(id) ?? '', sceneWords(ctx.timings, ctx.fps, beat)),
          design: d ? {layers: d.layers.map(({id: lid, castRef, element, at}) => ({id: lid, ...(castRef ? {castRef} : {}), element, at})), handover: d.handover, text: d.text, camera: d.camera ?? d.camera3d} : null,
        };
      }),
      references: (refs.get(st.act.label) ?? []).filter((r) => originals.has(r.sceneId)).map((r) => ({...r, code: originals.get(r.sceneId)!})),
      code: st.ids.filter((id) => originals.has(id)).map((id) => ({sceneId: id, code: originals.get(id)!})),
      hasRules: !!ctx.houseRules,
      styleFile: styleFileOf(ctx.dir),
    });
    // Scenes outside `editable` are finished pictures this pass matches, never patches.
    const fixed = editable ? st.ids.filter((id) => !editable.has(id)) : [];
    if (fixed.length) {
      const may = st.ids.filter((id) => editable?.has(id));
      prompt += `\n\nIn this pass only ${may.map((id) => `\`${id}\``).join(', ') || 'no scene'} may be patched. ${fixed.map((id) => `\`${id}\``).join(', ')} ${fixed.length === 1 ? 'is' : 'are'} finished and read-only: make the patched scenes meet ${fixed.length === 1 ? 'it' : 'them'}; a patch to ${fixed.length === 1 ? 'it' : 'one of them'} is refused.\n`;
    }
    log('info', 'build:audit', 'act audit started', {projectId: ctx.projectId, act: st.act.label, scenes: st.ids, sessionId: st.sessionId, promptChars: prompt.length});
    st.turns.push(await turn(st, prompt, 1));
    done++;
    ctx.onProgress?.(`Auditing continuity: act ${done}/${acts.length}`, done, acts.length);
  });

  const tracked: Tracked[] = [];
  const objects: (RawObject & {act: string})[] = [];
  const track = (st: ActState, round: 1 | 2, out: RawOutput) => {
    out.objects.forEach((o) => objects.push({act: st.act.label, ...o}));
    out.findings.forEach((f, i) => tracked.push({...f, act: st.act.label, round, n: i + 1, status: f.patches.length ? 'applied' : 'reported'}));
  };
  // Acts are tracked in story order so findings fold in a stable order.
  states.forEach((st) => st.turns[0]?.out && track(st, 1, st.turns[0].out));

  const touching = (f: Tracked, ids: Set<string>) => f.patches.some((p) => ids.has(p.scene));
  /** Writes the originals plus the applied findings, undoes findings whose scenes fail the check,
   * and returns the scenes that now differ from the originals. */
  const writeAll = (commit: boolean) => {
    const r = fold(originals, tracked, own, commit);
    for (const id of own.keys()) {
      const text = r.texts.get(id);
      if (text !== undefined && fs.readFileSync(sceneFile(ctx.dir, id), 'utf8') !== text) writeScene(ctx.dir, id, text);
    }
    return {...r, edited: [...own.keys()].filter((id) => originals.has(id) && r.texts.get(id) !== originals.get(id))};
  };
  const settle = async (label: string): Promise<string[]> => {
    for (let pass = 1; ; pass++) {
      const {loose, edited} = writeAll(true);
      if (loose) log('info', 'build:audit', 'patches applied ignoring whitespace', {projectId: ctx.projectId, label, loose});
      if (!edited.length) return edited;
      const broken = new Map<string, string>();
      try {
        const check = await checkProject(ctx.projectId, edited);
        for (const d of check.diagnostics) {
          const id = d.sceneId ?? /^scenes\/([^/]+)\.tsx$/.exec(d.file)?.[1];
          if (id && edited.includes(id) && !broken.has(id)) broken.set(id, d.message);
        }
      } catch (e) {
        log('error', 'build:audit', 'checking the patched scenes failed; undoing every patch', {projectId: ctx.projectId, label, scenes: edited}, e);
        for (const f of tracked) if (f.status === 'applied') Object.assign(f, {status: 'failed', why: 'the check could not run'});
        continue;
      }
      if (!broken.size) return edited;
      log('warn', 'build:audit', 'patched scenes fail the check; undoing their findings', {projectId: ctx.projectId, label, pass, broken: Object.fromEntries(broken)});
      const ids = new Set(broken.keys());
      for (const f of tracked)
        if (f.status === 'applied' && touching(f, ids)) {
          const id = f.patches.find((p) => ids.has(p.scene))!.scene;
          f.status = 'failed';
          f.why = `${id} failed the check with it: ${broken.get(id)!.slice(0, 300)}`;
        }
    }
  };
  const remeasure = (edited: string[], name: string) => {
    const set = new Set(edited);
    return measure(
      ctx.projectId,
      pairs.filter((p) => set.has(p.from) || set.has(p.to)),
      name,
    );
  };
  const worse = (after: Map<string, SeamResult>) => pairs.filter((p) => isWorse(pctOf(before.get(seamKey(p.from, p.to))), pctOf(after.get(seamKey(p.from, p.to)))));

  ctx.onProgress?.('Auditing continuity: applying and checking the patches');
  let edited = await settle('round 1');
  let after = await remeasure(edited, 'audit-after');

  // ---- round 2: the same session corrects patches that did not apply or failed the check. Cuts
  // that got worse are settled below without the model. ----
  const repairs = states.filter((st) => st.turns[0]?.ok && tracked.some((f) => f.act === st.act.label && f.status === 'failed'));
  if (repairs.length) {
    ctx.onProgress?.(`Auditing continuity: correcting ${repairs.length} act${repairs.length === 1 ? '' : 's'}`);
    const current = fold(originals, tracked, own, false).texts;
    await pool(repairs, CONFIG.agentConcurrency, async (st) => {
      const mine = tracked.filter((f) => f.act === st.act.label && f.round === 1);
      const ids = new Set(st.ids);
      const seamLines = pairs
        .filter((p) => ids.has(p.to) && after.has(seamKey(p.from, p.to)))
        .map((p) => {
          const b = pctOf(before.get(seamKey(p.from, p.to)));
          const a = pctOf(after.get(seamKey(p.from, p.to)));
          return `- ${p.from} → ${p.to}: ${b ?? '?'} % before, ${a ?? '?'} % after${isWorse(b, a) ? ' (worse)' : ''}`;
        });
      const bad = new Set(mine.filter((f) => f.status === 'failed').flatMap((f) => f.patches.map((p) => p.scene)));
      const prompt = auditorRepairPrompt({
        results: mine.map((f) => `- finding ${f.n} (${f.object}, ${f.class}): ${f.status === 'applied' ? 'applied' : f.status === 'reported' ? 'reported (no patches)' : `not applied: ${f.why}`}`),
        seams: seamLines,
        current: st.ids.filter((id) => bad.has(id) && current.has(id)).map((id) => ({sceneId: id, code: current.get(id)!})),
      });
      const t = await turn(st, prompt, 2);
      st.turns.push(t);
    });
    // Tracked after the pool, in story order, so the fold order does not depend on which act answered first.
    repairs.forEach((st) => st.turns[1]?.out && track(st, 2, st.turns[1].out));
    edited = await settle('round 2');
    after = await remeasure(edited, 'audit-after-2');
  }

  // ---- a finding never leaves a cut worse than before: per worse cut, undo the latest finding
  // on it whose undo alone settles the cut (measuring only that cut), else every finding on it ----
  const worsened = worse(after);
  if (worsened.length) {
    ctx.onProgress?.(`Auditing continuity: settling ${worsened.length} cut${worsened.length === 1 ? '' : 's'} that got worse`);
    const undone: string[] = [];
    for (const p of worsened) {
      const k = seamKey(p.from, p.to);
      const b = pctOf(before.get(k));
      const why = (a: number | null) => `the cut ${p.from} → ${p.to} got worse with it (${b} → ${a ?? '?'} %)`;
      // An earlier undo may have settled this cut already.
      const fresh = await measure(ctx.projectId, [p], 'audit-undo');
      if (fresh.has(k)) after.set(k, fresh.get(k)!);
      const was = pctOf(after.get(k));
      if (!isWorse(b, was)) continue;
      const suspects = tracked.filter((f) => f.status === 'applied' && touching(f, new Set([p.from, p.to]))).reverse();
      let culprit: Tracked | null = null;
      for (const f of suspects) {
        f.status = 'failed';
        writeAll(false);
        const m = await measure(ctx.projectId, [p], 'audit-undo');
        const now = pctOf(m.get(k));
        if (now !== null && !isWorse(b, now)) {
          culprit = f;
          after.set(k, m.get(k)!);
          break;
        }
        f.status = 'applied';
      }
      for (const f of culprit ? [culprit] : suspects) {
        f.status = 'failed';
        f.why = why(was);
        undone.push(`${f.act} round ${f.round} finding ${f.n}`);
      }
      writeAll(false);
      log('warn', 'build:audit', 'a cut got worse; findings on it undone', {projectId: ctx.projectId, seam: `${p.from}→${p.to}`, before: b, after: was, undone: culprit ? 'the latest finding whose undo settles it' : 'every finding on it', suspects: suspects.length});
    }
    log('warn', 'build:audit', 'findings that left a cut worse were undone', {projectId: ctx.projectId, seams: worsened.map((p) => `${p.from}→${p.to}`), undone});
    edited = await settle('undo worse cuts');
    (await remeasure(edited, 'audit-final')).forEach((v, k) => after.set(k, v));
  }

  // ---- the report ----
  const editedSet = new Set(edited);
  const seams: AuditSeam[] = pairs.map((p) => {
    const k = seamKey(p.from, p.to);
    const b = pctOf(before.get(k));
    const remeasured = editedSet.has(p.from) || editedSet.has(p.to);
    const a = remeasured ? pctOf(after.get(k)) : b;
    const declared = declaredCut(ctx.treatment, ctx.designs, beatOf(p.from), beatOf(p.to));
    const img = (remeasured ? after.get(k) : before.get(k)) as SeamResult | undefined;
    const rose = isWorse(b, a);
    const still = a !== null && a > UNRESOLVED_PCT && !declared;
    return {from: p.from, to: p.to, transition: transitionOf(p.to), declared, before: b, after: a, remeasured, ...(img && !('error' in img) ? {image: img.path} : {}), unresolved: rose || still};
  });
  const findings: AuditFinding[] = tracked.map((f) => ({
    act: f.act,
    round: f.round,
    object: f.object,
    class: f.class,
    scenes: f.scenes,
    evidence: f.evidence,
    action: f.status === 'applied' ? 'fixed' : f.status,
    ...(f.status === 'failed' ? {reason: f.why} : f.reason ? {reason: f.reason} : {}),
    patches: f.patches,
  }));
  const actResults: AuditActResult[] = states.map((st) => {
    const mine = findings.filter((f) => f.act === st.act.label);
    const ok = st.turns[0]?.ok ?? false;
    return {
      act: st.act.label,
      scenes: st.ids,
      ok,
      ...(ok ? {} : {error: st.turns[0]?.error ?? 'not run'}),
      ...(st.turns[0]?.out?.summary ? {summary: st.turns[0].out.summary} : {}),
      objects: objects.filter((o) => o.act === st.act.label).length,
      edited: st.ids.filter((id) => editedSet.has(id)),
      fixed: mine.filter((f) => f.action === 'fixed').length,
      reported: mine.filter((f) => f.action === 'reported').length,
      failed: mine.filter((f) => f.action === 'failed').length,
      costUsd: st.turns.reduce((s, t) => s + t.costUsd, 0),
      ms: st.turns.reduce((s, t) => s + t.ms, 0),
    };
  });
  const report: AuditReport = {at: new Date().toISOString(), acts: actResults, objects, findings, seams};
  try {
    writeJsonFile(path.join(ctx.dir, AUDIT_REPORT), report);
  } catch (e) {
    log('error', 'build:audit', 'could not write the audit report', {projectId: ctx.projectId, file: AUDIT_REPORT}, e);
  }
  for (const a of actResults) log(a.ok ? 'info' : 'error', 'build:audit', 'act audit finished', {projectId: ctx.projectId, ...a, summary: undefined});
  await postNote(ctx.projectId, auditNote(report), {origin: 'audit'});
  const costUsd = actResults.reduce((s, a) => s + a.costUsd, 0);
  log('info', 'build:audit', 'audit finished', {
    projectId: ctx.projectId,
    acts: acts.length,
    failedActs: actResults.filter((a) => !a.ok).map((a) => a.act),
    repairs: repairs.length,
    objects: objects.length,
    edited,
    fixed: findings.filter((f) => f.action === 'fixed').length,
    reported: findings.filter((f) => f.action === 'reported').length,
    failed: findings.filter((f) => f.action === 'failed').length,
    unresolved: seams.filter((s) => s.unresolved).map((s) => `${s.from}→${s.to} ${s.before ?? '?'}→${s.after ?? '?'}%`),
    costUsd,
    ms: Math.round(performance.now() - t0),
  });
  if (!actResults.some((a) => a.ok)) throw new Error(`every act audit failed (${actResults.map((a) => `${a.act}: ${a.error ?? '?'}`).join('; ').slice(0, 400)})`);
  return {costUsd, edited, report};
};

// ---------- chat note ----------

const LIST_CAP = 20;
const range = (ids: string[]) => (ids.length > 1 ? `${ids[0]}–${ids[ids.length - 1]}` : (ids[0] ?? ''));
const pct = (n: number | null) => (n === null ? '?' : `${n} %`);
const oneLine = (s: string, n = 160) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

export const auditNote = (r: AuditReport): string => {
  const out = ['**Continuity audit**', '', '| Act | Scenes | Recurring objects | Fixed | Not fixed | Edited |', '|---|---|---|---|---|---|'];
  for (const a of r.acts) out.push(`| ${a.act} | ${range(a.scenes)} | ${a.ok ? a.objects : '—'} | ${a.ok ? a.fixed : '—'} | ${a.ok ? a.reported + a.failed : '—'} | ${a.ok ? a.edited.join(', ') || 'none' : `failed: ${oneLine(a.error ?? '?', 80)}`} |`);
  const open = r.findings.filter((f) => f.action !== 'fixed');
  if (open.length) {
    out.push('', `**Not fixed** (${open.length}):`);
    for (const f of open.slice(0, LIST_CAP)) out.push(`- ${f.scenes.join(', ')} · ${f.object}: ${oneLine(f.evidence)}${f.reason ? ` — ${oneLine(f.reason, 120)}` : ''}`);
    if (open.length > LIST_CAP) out.push(`- … and ${open.length - LIST_CAP} more`);
  }
  const unresolved = r.seams.filter((s) => s.unresolved);
  if (unresolved.length) {
    out.push('', `**Cuts that still change** (${unresolved.length}; no cut-in, match cut or register change in their designs):`);
    for (const s of unresolved.slice(0, LIST_CAP)) out.push(`- ${s.from} → ${s.to}: ${pct(s.before)} before, ${pct(s.after)} after`);
    if (unresolved.length > LIST_CAP) out.push(`- … and ${unresolved.length - LIST_CAP} more`);
  }
  out.push('', `_Full report: \`${AUDIT_REPORT}\`._`);
  return out.join('\n');
};
