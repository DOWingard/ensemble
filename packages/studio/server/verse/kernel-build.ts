// The job that populates the Channelverse from a style's specification sheet. When a compiled
// style is adopted (or the creator asks for it), one agent run reads the sheet and lists the
// characters, props and sets it names as recurring; then each is written by its own agent run in
// the Channelverse folder, one after the other, checked, registered and recorded as one step of
// the Channelverse's history (entry-writer.ts writes one entry).
//
// There is one job per Channelverse. Its state lives in a file there and is written at every
// transition, so a job a restart cut short can be carried on entry by entry. While it runs it is
// the Channelverse's one writer: the chat is refused, the creator's edits and undo wait, and
// saves put what they would give aside. An entry that fails leaves no trace in the files; the
// job goes on with the next one. Entries the Channelverse already has are never rewritten.
import {randomBytes, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {VERSE_ID, type KernelEntryView, type KernelJobState, type KernelJobView} from '../../shared/types';
import {runClaude, ClaudeRunError, type ClaudeEvent, type ClaudeResult, type ClaudeRunOptions} from '../agent/claude';
import {profileChannel} from '../channel';
import {checkProject, type CheckResult} from '../check';
import {CONFIG, roleSetting} from '../config';
import {hasUnrecorded, lastEntry, record, revertTo} from '../history';
import {broadcastAll, totalClients} from '../hub';
import {log} from '../log';
import {StudioError, badRequest, conflict} from '../projects/errors';
import type {SheetSection} from '../stylecompile/compile';
import {EntryStopped as Stopped, writeVerseEntry, type WritableEntry} from './entry-writer';
import {kernelPlanSchema, planPrompt, sheetOk, validateKernelPlan} from './kernel-plan';
import {ensureVerse} from './project';
import {readRegistry} from './registry';
import {BUSY_MESSAGE, broadcastVerse, lockedVerse, registerBuildView, registerVerseBusy, syncVerseHeld, verseBusy} from './sync';
import {drainOutboxes} from './writeback';

export const PLAN_ATTEMPTS = 2;
export const PLAN_TIMEOUT_MS = 600_000;
export {ENTRY_ATTEMPTS, ENTRY_TIMEOUT_MS} from './entry-writer';
/** What an entry's agent is doing reaches the open pages at most this often. */
const ACTIVITY_INTERVAL_MS = 500;
export const KERNEL_JOB_REL = '.studio/kernel-build.json';

/** Collaborators of the job, replaceable in tests: no test starts an agent or a type check. */
export const kernelDeps = {
  run: (o: ClaudeRunOptions): Promise<ClaudeResult> => runClaude(o),
  now: (): string => new Date().toISOString(),
  /** The check of the whole Channelverse folder, as its agents run it. */
  check: (): Promise<CheckResult> => checkProject(VERSE_ID),
  /** Whether the Channelverse's own chat agent is at work. */
  chatBusy: async (): Promise<boolean> => (await import('../agent/chat')).agentState(VERSE_ID).busy,
};

type JobEntry = WritableEntry;
type KernelJob = {
  version: 1;
  id: string;
  state: KernelJobState;
  reason: 'adopted' | 'manual';
  startedAt: string;
  updatedAt: string;
  /** What the plan is made from, kept so a job that never got its plan can ask again. */
  sheet: SheetSection[];
  comments: string;
  planned: boolean;
  entries: JobEntry[];
  current: string | null;
  activity: string | null;
  error: string | null;
};

const jobFile = () => path.join(CONFIG.verseDir, KERNEL_JOB_REL);
const message = (e: unknown) => (e as Error)?.message ?? String(e);
const isAbort = (e: unknown) => e instanceof ClaudeRunError && e.kind === 'aborted';
const running = (s: KernelJobState) => s === 'planning' || s === 'running';

// ---------------------------------------------------------------- the job and its file

/** undefined: not read from disk yet. */
let job: KernelJob | null | undefined;
/** The run that is working on the job now. Set synchronously when a run is started, so a second
 * start, a chat message and a save all see it at once. */
let active: {controller: AbortController; done: Promise<void>} | null = null;

registerVerseBusy('kernel', () => active !== null);

const readJob = (): KernelJob | null => {
  let text: string;
  try {
    text = fs.readFileSync(jobFile(), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('error', 'verse:kernel', 'the record of the Channelverse build cannot be read; it is treated as never started', {file: jobFile()}, e);
    return null;
  }
  try {
    const raw = JSON.parse(text) as KernelJob;
    if (raw?.version !== 1 || typeof raw.id !== 'string' || !Array.isArray(raw.entries) || !sheetOk(raw.sheet)) throw new Error('it is not a record of a Channelverse build');
    return raw;
  } catch (e) {
    log('error', 'verse:kernel', 'the record of the Channelverse build is not usable; it is treated as never started', {file: jobFile()}, e);
    return null;
  }
};

const current = (): KernelJob | null => {
  if (job === undefined) {
    job = readJob();
    // On disk it still says it is at work, and nothing is: the run that wrote it is gone.
    if (job && running(job.state) && !active) {
      for (const e of job.entries) if (e.state === 'writing') e.state = 'pending';
      job.state = 'interrupted';
      job.current = null;
      job.activity = null;
    }
  }
  return job;
};

const writeJob = (j: KernelJob): void => {
  j.updatedAt = kernelDeps.now();
  const file = jobFile();
  const tmp = path.join(path.dirname(file), `.tmp-${process.pid}-${randomBytes(4).toString('hex')}-kernel-build.json`);
  try {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(tmp, `${JSON.stringify(j, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, {force: true});
    // The job goes on from memory; only a restart would not know where it stood.
    log('error', 'verse:kernel', 'the record of the Channelverse build could not be written; a restart would not find where it stood', {file}, e);
  }
};

const entryView = (e: JobEntry): KernelEntryView => ({id: e.id, category: e.category, stack: e.stack, form: e.form, description: e.description, state: e.state, attempts: e.attempts, error: e.error});

const viewOf = (j: KernelJob): KernelJobView => ({
  id: j.id,
  state: j.state,
  reason: j.reason,
  startedAt: j.startedAt,
  updatedAt: j.updatedAt,
  entries: j.entries.map(entryView),
  total: j.entries.length,
  done: j.entries.filter((e) => e.state === 'done').length,
  failed: j.entries.filter((e) => e.state === 'failed').length,
  current: j.current,
  activity: j.activity,
  error: j.error,
});

/** The job as the pages show it; null when none was ever started for this Channelverse. */
export const kernelJobView = (): KernelJobView | null => {
  const j = current();
  return j ? viewOf(j) : null;
};
registerBuildView(kernelJobView);

let lastTick = 0;
const emit = (j: KernelJob): void => {
  lastTick = performance.now();
  if (totalClients() > 0) broadcastAll({type: 'verse-build', job: viewOf(j)});
};

/** A transition: on disk first, then to the open pages. */
const step = (j: KernelJob, why: string, data: Record<string, unknown> = {}, level: 'info' | 'warn' | 'error' = 'info'): void => {
  writeJob(j);
  emit(j);
  log(level, 'verse:kernel', why, {job: j.id, state: j.state, current: j.current, ...data});
};

/** One line on what the agent is doing, from what it streams. Not written to disk. */
const activityOf = (e: ClaudeEvent): string | null => {
  if (e.type === 'tool-use') {
    const input = (e.input ?? {}) as {file_path?: unknown; command?: unknown};
    if (typeof input.file_path === 'string') return `${e.name} ${path.relative(CONFIG.verseDir, input.file_path) || input.file_path}`.slice(0, 160);
    if (typeof input.command === 'string') return `${e.name} ${input.command.replace(/^node \S+ /, '')}`.slice(0, 160);
    return e.name;
  }
  if (e.type === 'text') return e.text.replace(/\s+/g, ' ').trim().slice(0, 160) || null;
  return null;
};

const tick = (j: KernelJob) => (e: ClaudeEvent): void => {
  const line = activityOf(e);
  if (!line || line === j.activity) return;
  j.activity = line;
  if (performance.now() - lastTick >= ACTIVITY_INTERVAL_MS) emit(j);
};

// ---------------------------------------------------------------- the run

/** Asks for the plan. True when the job has its entries; false when it ended here (failed). */
const plan = async (j: KernelJob, dir: string, signal: AbortSignal): Promise<boolean> => {
  const channel = profileChannel();
  let problems: string[] = [];
  for (let attempt = 1; attempt <= PLAN_ATTEMPTS; attempt++) {
    const registry = readRegistry(dir);
    const t0 = performance.now();
    let result: ClaudeResult;
    try {
      result = await kernelDeps.run({
        label: 'verse:kernel:plan',
        cwd: dir,
        tools: '',
        jsonSchema: kernelPlanSchema(channel.stacks),
        prompt: planPrompt({channel, registry, sheet: j.sheet, comments: j.comments, problems}),
        timeoutMs: PLAN_TIMEOUT_MS,
        signal,
        ...roleSetting('channelverse'),
        onEvent: tick(j),
      });
    } catch (e) {
      if (isAbort(e) || signal.aborted) throw new Stopped();
      log('error', 'verse:kernel', 'the planning run failed', {job: j.id, attempt}, e);
      j.state = 'failed';
      j.error = message(e);
      return false;
    }
    if (!result.ok) {
      log('error', 'verse:kernel', 'the planning run ended with an error', {job: j.id, attempt, error: result.error});
      j.state = 'failed';
      j.error = result.error ?? 'the planning run ended with an error';
      return false;
    }
    log('debug', 'verse:kernel', 'plan returned', {job: j.id, attempt, plan: result.structured});
    // An id the Channelverse already has is first handed back to be fixed; listed again on the
    // last attempt it is simply left out, so a style adopted a second time never fails on what
    // the first one built.
    const read = validateKernelPlan(result.structured, {allowed: channel.stacks, registry, taken: attempt < PLAN_ATTEMPTS ? 'problem' : 'drop'});
    if (!read.problems.length) {
      j.entries = read.entries.map((e) => ({...e, state: 'pending', attempts: 0, error: null}));
      j.planned = true;
      log('info', 'verse:kernel', 'plan accepted', {job: j.id, attempt, entries: j.entries.map((e) => e.id), ms: Math.round(performance.now() - t0), costUsd: result.costUsd});
      return true;
    }
    problems = read.problems;
    log('warn', 'verse:kernel', 'the plan is not usable; asking once more', {job: j.id, attempt, left: PLAN_ATTEMPTS - attempt, problems});
  }
  j.state = 'failed';
  j.error = problems[0];
  log('error', 'verse:kernel', 'no usable plan after every attempt', {job: j.id, problems});
  return false;
};

/** Writes one entry of the plan with the job's agent runner and check, as one entry of the job:
 * it becomes the job's current entry, and every transition is written to the job's record. */
const writeEntry = (j: KernelJob, dir: string, e: JobEntry, signal: AbortSignal): Promise<void> =>
  writeVerseEntry(dir, e, {
    run: (o) => kernelDeps.run(o),
    check: () => kernelDeps.check(),
    signal,
    createdIn: 'kernel',
    cause: 'kernel build',
    context: 'verse:kernel',
    onStart: () => {
      j.current = e.id;
      j.activity = null;
    },
    step: (why, data, level) => step(j, why, data, level),
    onEvent: tick(j),
  });

const work = async (j: KernelJob, signal: AbortSignal): Promise<void> => {
  const dir = await ensureVerse();
  // Whatever the studio was writing there (a save, an edit) has finished before the first run.
  await lockedVerse(async () => undefined);
  try {
    if (!j.planned) {
      j.state = 'planning';
      step(j, 'planning');
      if (!(await plan(j, dir, signal))) return;
    }
    j.state = 'running';
    j.error = null;
    step(j, 'writing entries', {entries: j.entries.filter((e) => e.state === 'pending').map((e) => e.id)});
    for (const e of [...j.entries]) {
      if (e.state !== 'pending') continue;
      if (signal.aborted) throw new Stopped();
      // The Channelverse has this id already (a save gave it one since the plan was made): what
      // is there is never rewritten, so the entry leaves the job.
      if (readRegistry(dir).entries.some((x) => x.id === e.id)) {
        j.entries = j.entries.filter((x) => x !== e);
        step(j, 'planned entry is already in the Channelverse; left out', {id: e.id});
        continue;
      }
      await writeEntry(j, dir, e, signal);
    }
    j.state = 'done';
  } catch (e) {
    if (!(e instanceof Stopped)) throw e;
    j.state = 'cancelled';
  }
};

/** Starts a run on the job in memory. The claim is made here, synchronously. */
const launch = (j: KernelJob): void => {
  const controller = new AbortController();
  const run = {controller, done: Promise.resolve()};
  active = run;
  const t0 = performance.now();
  run.done = (async () => {
    try {
      await work(j, controller.signal);
    } catch (e) {
      log('error', 'verse:kernel', 'the Channelverse build crashed', {job: j.id}, e);
      j.state = 'failed';
      j.error = message(e);
    } finally {
      for (const e of j.entries) if (e.state === 'writing') e.state = 'pending';
      j.current = null;
      j.activity = null;
      active = null;
      step(j, 'job ended', {done: j.entries.filter((e) => e.state === 'done').length, failed: j.entries.filter((e) => e.state === 'failed').map((e) => e.id), error: j.error, ms: Math.round(performance.now() - t0)});
      // The Channelverse is free again: saves that waited go through, and the tab follows.
      void drainOutboxes();
      await broadcastVerse().catch((e) => log('warn', 'verse:kernel', 'the open pages could not be told that the build ended', {job: j.id}, e));
    }
  })();
};

const refuseUnlessFree = async (agent: boolean): Promise<void> => {
  if (active) throw conflict('a Channelverse build is already running');
  if (!CONFIG.styleConfirmed) throw conflict('adopt a style before building the Channelverse');
  if (!agent) throw new StudioError(503, 'the agent program is not available');
  if (await kernelDeps.chatBusy()) throw conflict(BUSY_MESSAGE);
  // Another writer, such as a video's build adding the characters of its stage play.
  if (verseBusy({except: 'kernel'})) {
    log('warn', 'verse:kernel', 'the Channelverse build is refused: another agent writes there');
    throw conflict(BUSY_MESSAGE);
  }
  // Looked at again after the wait above: two requests at once start one job.
  if (active) throw conflict('a Channelverse build is already running');
};

/**
 * Starts the job for a specification sheet and returns at once; the job runs on its own.
 * `agent`: whether the agent program can be started at all.
 */
export const startKernelBuild = async (input: {sheet: unknown; comments?: unknown; reason?: unknown}, opts: {agent: boolean}): Promise<KernelJobView> => {
  if (!sheetOk(input.sheet)) throw badRequest('sheet must be a list of sections, each with a title and items of {id, label, answer}');
  if (input.reason !== 'adopted' && input.reason !== 'manual') throw badRequest('reason must be "adopted" or "manual"');
  if (input.comments !== undefined && typeof input.comments !== 'string') throw badRequest('comments must be text');
  await refuseUnlessFree(opts.agent);
  await ensureVerse();
  const now = kernelDeps.now();
  const j: KernelJob = {version: 1, id: randomUUID(), state: 'planning', reason: input.reason, startedAt: now, updatedAt: now, sheet: input.sheet, comments: input.comments ?? '', planned: false, entries: [], current: null, activity: null, error: null};
  job = j;
  launch(j);
  step(j, 'job started', {reason: j.reason, sections: j.sheet.length});
  return viewOf(j);
};

/** Stops the running job: the entry being written is taken back and waits; the job can be
 * resumed. False when nothing was running. Resolves when the job has let go of the files. */
export const stopKernelBuild = async (): Promise<boolean> => {
  const run = active;
  if (!run) return false;
  log('warn', 'verse:kernel', 'the Channelverse build is stopped by the user', {job: current()?.id, current: current()?.current});
  run.controller.abort();
  await run.done;
  return true;
};

/**
 * Carries a job on that was stopped, cut short by a restart, failed, or finished with entries
 * that did not hold: a job with no plan asks for it again, entries that failed are tried again,
 * and entries whose files have left the Channelverse since are written again.
 */
export const resumeKernelBuild = async (opts: {agent: boolean}): Promise<KernelJobView> => {
  const j = current();
  const resumable = !!j && !active && (j.state === 'cancelled' || j.state === 'interrupted' || j.state === 'failed' || (j.state === 'done' && j.entries.some((e) => e.state === 'failed')));
  if (!j || (!resumable && !active)) throw conflict('there is no Channelverse build to resume');
  await refuseUnlessFree(opts.agent);
  const dir = await ensureVerse();
  const have = new Set(readRegistry(dir).entries.filter((e) => !e.missing).map((e) => e.id));
  for (const e of j.entries) {
    if (e.state === 'failed' || e.state === 'writing' || (e.state === 'done' && !have.has(e.id))) {
      e.state = 'pending';
      e.error = null;
      e.attempts = 0;
    }
  }
  j.error = null;
  j.state = j.planned ? 'running' : 'planning';
  launch(j);
  step(j, 'job resumed', {pending: j.entries.filter((e) => e.state === 'pending').map((e) => e.id)});
  return viewOf(j);
};

/**
 * At start-up: a job the previous run left unfinished is marked interrupted, so it can be
 * resumed. What its agent had half written goes: the files return to the last recorded step.
 * No agent is started here.
 */
export const kernelStartup = async (): Promise<void> => {
  // A build asked for while the studio was still opening is already at work: the job in memory is
  // the one its run changes, and the copy on disk would stay as it was when the run began.
  if (active) {
    log('info', 'verse:kernel', 'a Channelverse build started before start-up looked for an unfinished one; it is left as it is', {job: job?.id ?? null});
    return;
  }
  job = readJob();
  const j = job;
  if (!j || !running(j.state)) return;
  const dir = CONFIG.verseDir;
  try {
    if (await hasUnrecorded(dir)) {
      const out = await revertTo(dir, await lastEntry(dir), 'kernel build: half-written entry discarded');
      await lockedVerse(() => syncVerseHeld('kernel build interrupted'));
      if (await hasUnrecorded(dir)) await record(dir, 'channelverse: sync (kernel build interrupted)');
      log('warn', 'verse:kernel', 'half-written entry of an interrupted build discarded', {job: j.id, files: out.files});
    }
  } catch (e) {
    log('error', 'verse:kernel', 'what an interrupted build left half written could not be taken back; undo in the Channelverse tab removes it', {job: j.id}, e);
  }
  for (const e of j.entries) if (e.state === 'writing') e.state = 'pending';
  j.state = 'interrupted';
  j.current = null;
  j.activity = null;
  step(j, 'job found unfinished at start-up; it can be resumed', {pending: j.entries.filter((e) => e.state === 'pending').length}, 'warn');
};

/** Resolves when no run is working on the job (at once when none is). */
export const kernelIdle = async (): Promise<void> => {
  while (active) await active.done;
};

/** For tests: forgets the job in memory, so the next question reads the file again. */
export const forgetKernelJob = (): void => {
  job = undefined;
};
