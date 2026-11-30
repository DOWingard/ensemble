// The critic of an auto build: after the scenes pass the check, one agent judges the whole cut from
// contact sheets and seam images (each in-act cut) against the designs, the craft guide and the
// kernel pages (the video's cast and look), and rewrites at most MAX_FIXES scenes.
// The server enforces the limits the agent is told about: shared/ stays untouched, edits beyond
// the limit are reverted, and an edited scene that no longer type-checks is restored. Its summary
// is posted to the creator's chat. Everything here is best effort: the caller treats a failure as
// non-fatal.
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import type {SceneDesign, Treatment, VoiceTimings} from '../../shared/types';
import {projectToolPolicy} from '../agent/claude';
import {postNote} from '../agent/chat';
import {checkProject} from '../check';
import {CONFIG} from '../config';
import {log} from '../log';
import {craftSystemBlock, criticPrompt, CRITIC_SYSTEM} from '../prompts';
import {stackOfScene} from '../stacks';
import {styleFileOf} from '../style';
import {renderContactSheets, type ContactRow} from '../render/contact';
import {renderSeams} from '../render/seams';
import {diff, restore, sceneOfFile, snapshot} from './guard';
import {listKernelSheets, type KernelSheet} from './kernel';
import {inActSeamPairs} from './scenes';
import type {RunClaudeFn} from './plan';
import {cueTokens, findRun} from './text';
import {beatSlots, sceneWords} from './timing';
import {sceneIdOf} from './story';

export const MAX_FIXES = 4;
/** Kernel pages attached to the critic's prompt: each costs about 1.5k input tokens when Read. */
const MAX_KERNEL_PAGES = 4;

/** Up to MAX_KERNEL_PAGES rendered kernel pages: per stack, the look and places pages first (one
 * each, and they cover every scene), then the cast pages in order; where the video has several
 * stacks, their pages take turns, so every stack's scenes have a reference. */
export const criticKernelPages = (dir: string): string[] => {
  const byStack = new Map<string, KernelSheet[]>();
  for (const s of listKernelSheets(dir)) {
    const stack = stackOfScene(dir, s.id);
    byStack.set(stack, [...(byStack.get(stack) ?? []), s]);
  }
  const ranked = [...byStack.values()].map((sheets) => [...sheets.filter((s) => s.id.startsWith('kernel')), ...sheets.filter((s) => !s.id.startsWith('kernel'))]);
  const out: string[] = [];
  for (let i = 0; out.length < MAX_KERNEL_PAGES && ranked.some((r) => i < r.length); i++)
    for (const r of ranked) if (i < r.length && out.length < MAX_KERNEL_PAGES) out.push(r[i].file);
  return out;
};
const CRITIC_TIMEOUT_MS = 40 * 60_000;

/** houseRules: block for the system prompt ('' or absent: none). */
export type CriticContext = {projectId: string; dir: string; treatment: Treatment; designs: Map<number, SceneDesign>; timings: VoiceTimings; fps: number; run: RunClaudeFn; houseRules?: string};
export type CriticOutcome = {costUsd: number; changed: string[]; reverted: string[]; summary: string};

const abs = (p: string) => '/' + path.resolve(p);

const rowsFor = (ctx: CriticContext): ContactRow[] => {
  const slots = beatSlots(ctx.timings, ctx.fps);
  return ctx.treatment.scenes.map((s, i) => {
    const frames = slots[i]?.frames ?? 0;
    const at = (f: number) => Math.max(0, Math.min(frames - 1, Math.round(frames * f)));
    const picks = [at(0.15), at(0.5), at(0.9)];
    const design = ctx.designs.get(i + 1);
    if (design) {
      const words = sceneWords(ctx.timings, ctx.fps, i);
      const k = findRun(words.map((w) => w.word), cueTokens(design.payoff.cue));
      if (k >= 0) picks.push(Math.min(frames - 1, words[k].frame + 24));
    }
    return {sceneId: sceneIdOf(i + 1), frames: [...new Set(picks)].sort((a, b) => a - b), label: s.register};
  });
};

export const runCritic = async (ctx: CriticContext): Promise<CriticOutcome> => {
  const t0 = performance.now();
  const folders = ['scenes', 'shared', 'design'];
  const before = snapshot(ctx.dir, folders);
  let sheets: string[] = [];
  try {
    sheets = (await renderContactSheets(ctx.projectId, rowsFor(ctx), 'critic')).map((s) => s.path);
  } catch (e) {
    log('warn', 'build:critic', 'contact sheets failed; the critic works from stills', {projectId: ctx.projectId}, e);
  }
  let seams: {line: string; pct: number}[] = [];
  try {
    const transition = (to: string) => ctx.treatment.scenes[Number(to.slice(1)) - 1]?.transitionIn ?? 'cut';
    const rendered = await renderSeams(ctx.projectId, inActSeamPairs(ctx.treatment, ctx.timings, ctx.fps), 'critic-seam');
    seams = rendered
      .flatMap((r) => ('error' in r ? [] : [{line: `  - ${r.from} → ${r.to} (${transition(r.to)}, ${r.changedPct} % changed): ${r.path}`, pct: r.changedPct}]))
      .sort((a, b) => b.pct - a.pct);
    const failed = rendered.filter((r) => 'error' in r);
    if (failed.length) log('warn', 'build:critic', 'some seams could not be rendered', {projectId: ctx.projectId, failed: failed.map((r) => `${r.from}→${r.to}`)});
  } catch (e) {
    log('warn', 'build:critic', 'seams failed; the critic judges continuity from the contact sheets', {projectId: ctx.projectId}, e);
  }
  let kernel: string[] = [];
  try {
    kernel = criticKernelPages(ctx.dir);
  } catch (e) {
    log('warn', 'build:critic', 'kernel pages unreadable; the critic works without them', {projectId: ctx.projectId}, e);
  }
  const policy = projectToolPolicy(ctx.dir);
  const sessionId = randomUUID();
  log('info', 'build:critic', 'critic started', {projectId: ctx.projectId, sessionId, sheets: sheets.length, seams: seams.length, kernel: kernel.length, model: CONFIG.criticModel});
  const r = await ctx.run({
    label: `build:critic:${ctx.projectId}`,
    cwd: ctx.dir,
    prompt: criticPrompt({videoTitle: ctx.treatment.title, sheets, seams: seams.map((x) => x.line), kernel, maxFixes: MAX_FIXES, styleFile: styleFileOf(ctx.dir)}),
    sessionId,
    appendSystemPrompt: CRITIC_SYSTEM + craftSystemBlock(styleFileOf(ctx.dir)) + (ctx.houseRules ?? ''),
    ...policy,
    disallowedTools: [...(policy.disallowedTools ?? []), `Edit(${abs(ctx.dir)}/shared/**)`, `Write(${abs(ctx.dir)}/shared/**)`, `Edit(${abs(ctx.dir)}/treatment.json)`, `Write(${abs(ctx.dir)}/treatment.json)`],
    model: CONFIG.criticModel,
    effort: CONFIG.criticEffort,
    timeoutMs: CRITIC_TIMEOUT_MS,
  });
  const costUsd = r.costUsd ?? 0;

  // Enforce the limits whatever the run's outcome.
  const touched = diff(ctx.dir, before, folders);
  const reverted: string[] = [];
  for (const f of touched.filter((f) => f.startsWith(`shared${path.sep}`))) {
    restore(ctx.dir, before, f);
    reverted.push(f);
  }
  const changedScenes = [...new Set(touched.map(sceneOfFile).filter((x): x is string => !!x))].sort();
  const strays = touched.filter((f) => !f.startsWith(`shared${path.sep}`) && !sceneOfFile(f));
  for (const f of strays) {
    restore(ctx.dir, before, f);
    reverted.push(f);
  }
  const revertScene = (id: string) => {
    for (const f of touched.filter((x) => sceneOfFile(x) === id)) {
      restore(ctx.dir, before, f);
      reverted.push(f);
    }
  };
  const over = changedScenes.slice(MAX_FIXES);
  let kept = changedScenes.slice(0, MAX_FIXES);
  over.forEach(revertScene);
  if (over.length) log('warn', 'build:critic', 'critic changed more scenes than allowed; extra edits reverted', {projectId: ctx.projectId, allowed: MAX_FIXES, reverted: over});
  if (kept.length) {
    try {
      const check = await checkProject(ctx.projectId, kept);
      const broken = new Set(check.diagnostics.map((d) => d.sceneId ?? /^scenes\/([^/]+)\.tsx$/.exec(d.file)?.[1]).filter((x): x is string => !!x && kept.includes(x)));
      broken.forEach(revertScene);
      if (broken.size) log('warn', 'build:critic', 'critic edits that fail the check were reverted', {projectId: ctx.projectId, scenes: [...broken]});
      kept = kept.filter((id) => !broken.has(id));
    } catch (e) {
      log('error', 'build:critic', 'checking the critic edits failed; reverting them', {projectId: ctx.projectId, scenes: kept}, e);
      kept.forEach(revertScene);
      kept = [];
    }
  }
  if (reverted.length) log('warn', 'build:critic', 'critic edits reverted', {projectId: ctx.projectId, files: reverted});

  if (!r.ok) {
    log('error', 'build:critic', 'critic run failed', {projectId: ctx.projectId, sessionId, error: r.error, kept, ms: Math.round(performance.now() - t0), costUsd});
    throw new Error(`the critic failed: ${r.error ?? 'no result'}`);
  }
  let summary = (r.text ?? '').trim() || '(the critic returned no summary)';
  if (reverted.length) summary += `\n\n_The studio reverted ${reverted.length} edit${reverted.length === 1 ? '' : 's'} outside the critic's limits: ${reverted.map((f) => `\`${f}\``).join(', ')}._`;
  await postNote(ctx.projectId, `**Critic review of the cut**\n\n${summary}`, {origin: 'critic'});
  log('info', 'build:critic', 'critic finished', {projectId: ctx.projectId, changed: kept, reverted: reverted.length, ms: Math.round(performance.now() - t0), costUsd});
  return {costUsd, changed: kept, reverted, summary};
};
