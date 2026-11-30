// Generation jobs of the Assets tab: one agent run writes ONE Short (promo/shorts/<id>/Short.tsx) or
// THREE thumbnails (promo/thumbnails/<id>/Thumbnail.tsx). The prompt inlines everything the agent
// needs (the best-practice guide, the narration with timings, the treatment, the cast files and the
// assets that already exist) so the run spends its turns on writing and checking, not exploring.
// Afterwards the studio records the new files in the history and renders them.
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {assetFile, type AssetKey, type AssetKind, type PromoJob, type Treatment} from '../../shared/types';
import {PROJECT_STACK_DOCS} from '../../shared/stacks';
import {fmtClock} from '../agent/refs';
import {projectToolPolicy, runClaude, studioCliPath, ClaudeRunError} from '../agent/claude';
import {CONFIG} from '../config';
import {record} from '../history';
import {log, traceId} from '../log';
import {loadProject, projectDir, readTimings, resolveClips} from '../projects/store';
import {PROMPTS_DIR, houseRulesBlock} from '../prompts';
import {listAssets, releaseEmpty, reserveIds} from './assets';
import {queuePromoRender} from './render';

/** Thumbnails per press (YouTube's Test & Compare takes three). */
export const THUMBNAILS_PER_JOB = 3;
const JOB_TIMEOUT_MS = 25 * 60 * 1000;
const MAX_JOBS_KEPT = 12;

export const shortsGuideFile = () => path.join(PROMPTS_DIR, 'promo', 'SHORTS.md');
export const thumbnailsGuideFile = () => path.join(PROMPTS_DIR, 'promo', 'THUMBNAILS.md');
export const guideFile = (kind: AssetKind) => (kind === 'short' ? shortsGuideFile() : thumbnailsGuideFile());

type LiveJob = PromoJob & {controller: AbortController};
const jobs = new Map<string, LiveJob[]>();
const projectJobs = (projectId: string) => {
  let l = jobs.get(projectId);
  if (!l) jobs.set(projectId, (l = []));
  return l;
};

let onChange: (projectId: string) => void = () => {};
export const setJobChangeListener = (fn: (projectId: string) => void) => {
  onChange = fn;
};

export const listJobs = (projectId: string): PromoJob[] => projectJobs(projectId).map(({controller: _c, ...j}) => ({...j}));
/** Asset ids a running job is still writing. */
export const generatingIds = (projectId: string): Set<string> => new Set(projectJobs(projectId).filter((j) => j.state === 'running').flatMap((j) => j.assets));

const readText = (file: string, what: string): string => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    log('error', 'promo.generate', `${what} is missing; the agent works without it`, {file}, e);
    return `(${what} unavailable)`;
  }
};

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Files of shared/ with their exported names, so the agent knows what it can reuse. */
const sharedIndex = (dir: string): string => {
  const root = path.join(dir, 'shared');
  const lines: string[] = [];
  const walk = (d: string) => {
    let names: fs.Dirent[] = [];
    try {
      names = fs.readdirSync(d, {withFileTypes: true});
    } catch {
      return;
    }
    for (const n of names) {
      const abs = path.join(d, n.name);
      if (n.isDirectory()) walk(abs);
      else if (/\.tsx?$/.test(n.name)) {
        const src = fs.readFileSync(abs, 'utf8');
        const names = [...src.matchAll(/export\s+(?:const|function|class|type)\s+([A-Za-z0-9_]+)/g)].map((m) => m[1]);
        lines.push(`  - ${path.relative(dir, abs)}${names.length ? `: ${cut(names.join(', '), 300)}` : ''}`);
      }
    }
  };
  walk(root);
  return lines.length ? lines.join('\n') : '  (none)';
};

const readTreatment = (dir: string): Treatment | null => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'treatment.json'), 'utf8')) as Treatment;
  } catch {
    return null;
  }
};

const buildPrompt = async (projectId: string, kind: AssetKind, ids: string[], notes: string): Promise<string> => {
  const dir = projectDir(projectId);
  const [project, timings] = await Promise.all([loadProject(projectId), readTimings(projectId)]);
  if (!timings) throw new Error('the voiceover has not been aligned yet (voice/timings.json is missing)');
  const {clips} = resolveClips(project, timings);
  const fps = project.fps;
  const treatment = readTreatment(dir);
  const title = (id: string | null) => (id ? (project.scenes.find((s) => s.id === id)?.title ?? '') : '');

  const narration = clips.map((c) => {
    const ts = treatment?.scenes[c.beat];
    const extra = ts ? ` · ${ts.register}${ts.dimension === '3d' ? ' 3D' : ''} · idea: ${cut(oneLine(ts.idea), 200)}` : '';
    return `- ${fmtClock(c.from / fps)}–${fmtClock((c.from + c.frames) / fps)} · beat ${c.beat} · ${c.sceneId ? `${c.sceneId} "${title(c.sceneId)}"` : '(no scene placed)'}${extra}\n  "${oneLine(timings.beats[c.beat]?.text ?? '')}"`;
  });

  const existing = listAssets(dir, kind)
    .filter((a) => !ids.includes(a.id))
    .map((a) => `- ${a.id}: ${a.header.ok ? `"${a.header.header.title}"${a.header.header.seconds ? `, ${a.header.header.seconds} s` : ''}` : '(invalid header)'} · ${a.file}`);

  const cli = `node ${studioCliPath()}`;
  const files = ids.map((id) => `- ${assetFile({kind, id})}`).join('\n');
  const parts = [
    kind === 'short'
      ? `# Task: write ONE YouTube Short for this video\n\nWrite exactly this file (its folder exists):\n${files}`
      : `# Task: write THREE thumbnail variants for this video\n\nWrite exactly these files (their folders exist), one variant each:\n${files}`,
    `## The guide (follow it)\n\n${readText(guideFile(kind), 'the promo guide')}`,
    `## The video\n\n- project: "${project.name}" · ${fps} fps · ${project.width}×${project.height} · ${fmtClock(project.audio?.duration ?? 0)} long`,
    treatment
      ? `- title: ${treatment.title}\n- thesis: ${oneLine(treatment.thesis)}\n- world: ${oneLine(treatment.world.setting)} · metaphor: ${oneLine(treatment.world.metaphor)}\n- cast:\n${treatment.cast.map((c) => `  - ${c.id} (${c.kind}): ${cut(oneLine(c.description), 160)} — means ${cut(oneLine(c.meaning), 120)}`).join('\n')}\n- palette:\n${treatment.palette.map((p) => `  - ${p.name} = ${p.color}: ${cut(oneLine(p.meaning), 100)}`).join('\n')}\n- set pieces: ${treatment.setPieces.map((s) => `scene ${s.scene} (${cut(oneLine(s.idea), 100)})`).join('; ')}`
      : `- brief from the creator: ${cut(oneLine(project.brief || '(none)'), 1500)}`,
    `## Narration on the project timeline (project time · beat · scene)\n\n${narration.join('\n')}`,
    `## Reusable project code (shared/)\n\n${sharedIndex(dir)}`,
    `## ${kind === 'short' ? 'Shorts' : 'Thumbnails'} that already exist (make something different)\n\n${existing.length ? existing.join('\n') : '(none yet)'}`,
    houseRulesBlock(),
    notes.trim() ? `## Notes from the creator for this request\n\n${notes.trim()}` : '',
    `## Tools\n\nBash runs only the studio CLI, exactly in this form: \`${cli} <command> [args…]\`\n- promo-check <id>                       header, imports and TypeScript of one asset\n- promo-still <id> <frame|1.5s> [more…]  PNG stills of the asset as it is now (Read them)\n- promo-words <from> <to>                narration words between two project times (seconds) with their exact times\n- still <sceneId> <frame|1.5s>           a still of a long-form scene (scene-local frame), if you need to look at one\n\nThe studio's \`@studio/promo\` source is ${path.join(CONFIG.studioDir, 'runtime', 'promo.tsx')} (read-only). Write only the file(s) named above.`,
  ];
  return parts.filter(Boolean).join('\n\n');
};

const SYSTEM = `# Role: promo designer of the Video Studio

You make YouTube promo assets (Shorts and thumbnails) for ONE finished video project (your working
directory). The video's scenes are React/Remotion code and stay untouched: you reuse them through
@studio/promo and the project's shared/ code. You write only the asset files your task names, check
them with the studio CLI, look at stills of them, and finish with a short summary. Be decisive:
pick the strongest idea and execute it; do not ask questions.`;

const trim = (projectId: string) => {
  const l = projectJobs(projectId);
  while (l.length > MAX_JOBS_KEPT) {
    const i = l.findIndex((j) => j.state !== 'running');
    if (i < 0) break;
    l.splice(i, 1);
  }
};

const runJob = async (projectId: string, job: LiveJob, notes: string) => {
  const trace = traceId('promo-gen');
  const t0 = performance.now();
  const dir = projectDir(projectId);
  const keys: AssetKey[] = job.assets.map((id) => ({kind: job.kind, id}));
  try {
    const prompt = await buildPrompt(projectId, job.kind, job.assets, notes);
    const policy = projectToolPolicy(dir);
    const abs = (p: string) => '/' + path.resolve(p);
    // The agent may write only its own asset folders.
    const allowedWrite = new Set(job.assets.map((id) => path.dirname(assetFile({kind: job.kind, id}))));
    const others = ['scenes/**', 'shared/**', 'design/**', 'treatment.json', 'CLAUDE.md', ...PROJECT_STACK_DOCS];
    log('info', 'promo.generate', 'generation started', {trace, projectId, job: job.id, kind: job.kind, assets: job.assets, promptChars: prompt.length, model: CONFIG.promoModel, effort: CONFIG.promoEffort});
    job.detail = job.kind === 'short' ? 'Writing the Short' : 'Writing 3 thumbnails';
    onChange(projectId);
    const r = await runClaude({
      label: `promo:${job.kind}:${projectId}`,
      cwd: dir,
      prompt,
      sessionId: randomUUID(),
      appendSystemPrompt: SYSTEM,
      ...policy,
      allowedTools: [...(policy.allowedTools ?? []), `Read(${abs(path.join(PROMPTS_DIR, 'promo'))}/**)`],
      disallowedTools: [
        ...(policy.disallowedTools ?? []),
        ...others.flatMap((p) => [`Edit(${abs(dir)}/${p})`, `Write(${abs(dir)}/${p})`]),
        // Other assets stay as they are; only this job's folders are writable.
        ...listAssets(dir, 'short')
          .concat(listAssets(dir, 'thumbnail'))
          .filter((a) => !allowedWrite.has(path.dirname(a.file)))
          .flatMap((a) => [`Edit(${abs(path.join(dir, a.file))})`, `Write(${abs(path.join(dir, a.file))})`]),
      ],
      model: CONFIG.promoModel,
      effort: CONFIG.promoEffort,
      signal: job.controller.signal,
      timeoutMs: JOB_TIMEOUT_MS,
      onEvent: (e) => {
        // A stopping job keeps showing 'Stopping' while the process winds down.
        if (e.type === 'tool-use' && !job.stopping) {
          const i = (e.input ?? {}) as {file_path?: string; command?: string};
          const what = i.file_path ? `${e.name} ${path.relative(dir, i.file_path)}` : i.command ? cut(i.command.replace(studioCliPath(), 'studio'), 80) : e.name;
          job.detail = what;
          onChange(projectId);
          log('debug', 'promo.generate', 'agent tool call', {trace, job: job.id, tool: e.name, what});
        }
      },
    });
    job.costUsd = r.costUsd;
    const written = keys.filter((k) => fs.existsSync(path.join(dir, assetFile(k))));
    if (!r.ok) throw new Error(r.error || 'the agent run failed');
    if (!written.length) throw new Error('the agent finished without writing the asset file');
    job.state = 'done';
    job.detail = r.text ? cut(oneLine(r.text), 600) : `Wrote ${written.length}`;
    if (written.length < keys.length) log('warn', 'promo.generate', 'the agent wrote fewer assets than asked', {trace, job: job.id, asked: job.assets, written: written.map((k) => k.id)});
    log('info', 'promo.generate', 'generation finished', {trace, projectId, job: job.id, written: written.map((k) => k.id), costUsd: r.costUsd, ms: Math.round(performance.now() - t0)});
  } catch (e) {
    const stopped = e instanceof ClaudeRunError && e.kind === 'aborted';
    job.state = stopped ? 'stopped' : 'failed';
    job.error = stopped ? undefined : ((e as Error)?.message ?? String(e)).slice(0, 2000);
    if (!stopped) log('error', 'promo.generate', 'generation failed', {trace, projectId, job: job.id, kind: job.kind, ms: Math.round(performance.now() - t0)}, e);
    else log('info', 'promo.generate', 'generation stopped', {trace, projectId, job: job.id});
  } finally {
    job.finishedAt = new Date().toISOString();
    for (const k of keys) releaseEmpty(dir, k);
    onChange(projectId);
  }
  const done = keys.filter((k) => fs.existsSync(path.join(dir, assetFile(k))));
  if (!done.length) return;
  try {
    const entry = await record(dir, `promo: ${job.kind === 'short' ? 'short' : 'thumbnails'} ${done.map((k) => k.id).join(', ')}`);
    log('info', 'promo.generate', entry ? 'promo assets recorded' : 'nothing to record after generation', {trace, projectId, entry});
  } catch (e) {
    log('error', 'promo.generate', 'could not record the generated assets in the project history', {trace, projectId}, e);
  }
  await queuePromoRender(projectId, done);
};

/** Starts a generation job (1 Short or 3 thumbnails) and returns it at once; the agent runs in the background. */
export const startGeneration = (projectId: string, kind: AssetKind, notes = ''): PromoJob => {
  const dir = projectDir(projectId);
  if (!fs.existsSync(path.join(dir, 'voice/timings.json'))) throw Object.assign(new Error('the project has no aligned voiceover yet; build it first'), {status: 409});
  const ids = reserveIds(dir, kind, kind === 'short' ? 1 : THUMBNAILS_PER_JOB);
  const job: LiveJob = {id: randomUUID(), kind, assets: ids, state: 'running', detail: 'Starting', startedAt: new Date().toISOString(), controller: new AbortController()};
  projectJobs(projectId).push(job);
  trim(projectId);
  onChange(projectId);
  void runJob(projectId, job, notes.slice(0, 4000));
  const {controller: _c, ...out} = job;
  return {...out};
};

/**
 * Stops one running job (its partial files are kept if the agent already wrote them). Idempotent:
 * a repeat press, or a press on a job that already ended, is not an error. Every outcome
 * re-broadcasts the view so a client holding a stale job row converges.
 * 'unknown' = no such job in memory (it was trimmed, or the server restarted since).
 */
export const stopGeneration = (projectId: string, jobId: string): 'stopping' | 'ended' | 'unknown' => {
  const job = projectJobs(projectId).find((j) => j.id === jobId);
  onChange(projectId);
  if (!job) {
    log('warn', 'promo.generate', 'stop requested for an unknown job; re-broadcasting the view', {projectId, job: jobId});
    return 'unknown';
  }
  if (job.state !== 'running') {
    log('info', 'promo.generate', 'stop requested for a job that already ended', {projectId, job: jobId, state: job.state});
    return 'ended';
  }
  if (job.stopping) {
    log('debug', 'promo.generate', 'repeat stop request while the job winds down', {projectId, job: jobId});
    return 'stopping';
  }
  job.stopping = true;
  job.detail = 'Stopping';
  job.controller.abort();
  log('info', 'promo.generate', 'generation stop requested', {projectId, job: jobId});
  return 'stopping';
};

/** Stops every running generation (server shutdown). */
export const stopAllGenerations = () => {
  for (const l of jobs.values()) for (const j of l) if (j.state === 'running') j.controller.abort();
};
