// Writing one Channelverse entry with an agent: the run that writes its files in the Channelverse
// folder, the check of what it wrote, one repair turn when that does not hold, then the registry,
// the page and one step of the Channelverse's history. An entry that does not hold leaves no trace
// in the files. The job that populates the Channelverse from a style writes each entry of its plan
// this way, and so does a build that adds the characters of its stage play.
//
// The caller is the Channelverse's one writer while this runs (it announces itself through
// registerVerseBusy) and keeps its own record of the entry: every transition is handed to its
// `step`, which writes that record first and then shows it.
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {EPISODES_DIR, VERSE_ID, type KernelEntryState, type VerseEntry} from '../../shared/types';
import {projectToolPolicy, ClaudeRunError, type ClaudeEvent, type ClaudeResult, type ClaudeRunOptions} from '../agent/claude';
import {verseSystemPrompt} from '../agent/system-prompt';
import {diskTree} from '../build/closure';
import {renderAnchorsTs} from '../build/places';
import type {CheckResult} from '../check';
import {roleSetting} from '../config';
import {hasUnrecorded, lastEntry, record, revertTo} from '../history';
import {log} from '../log';
import {loadProject} from '../projects/store';
import {adapterFor, entryClosure, type VerseStackAdapter} from './adapters';
import {entryFiles, entryPrompt, repairPrompt, type KernelPlanEntry} from './kernel-plan';
import {VERSE_PROTECTED} from './registry';
import {broadcastVerse, lockedVerse, syncVerseHeld, type Declared} from './sync';

export const ENTRY_ATTEMPTS = 2;
export const ENTRY_TIMEOUT_MS = 1_200_000;

/** An entry to write, as its plan has it, with where its writing stands. */
export type WritableEntry = KernelPlanEntry & {state: KernelEntryState; attempts: number; error: string | null; sessionId?: string; version?: string; ms?: number; costUsd?: number};

/** Thrown when the writer was told to stop: the entry's files are taken back first, and the entry
 * is left pending. */
export class EntryStopped extends Error {}

export type EntryWriterOptions = {
  /** Starts an agent run. */
  run: (o: ClaudeRunOptions) => Promise<ClaudeResult>;
  /** The check of the whole Channelverse folder, as its agents run it. */
  check: () => Promise<CheckResult>;
  signal: AbortSignal;
  /** What the entry records as where it was made: 'kernel', or the id of a project. */
  createdIn: string;
  /** Names the writer in the history ("<cause>: <id>") and in the entry's history line. */
  cause: string;
  /** Context of the log lines; each agent run is labelled "<context>:<id>". */
  context: string;
  /** When the entry is begun, before its first transition. */
  onStart?: () => void;
  /** A transition of the entry, for the caller to record and show. */
  step: (why: string, data: Record<string, unknown>, level?: 'info' | 'warn' | 'error') => void;
  /** What the agent streams. */
  onEvent?: (e: ClaudeEvent) => void;
};

const message = (e: unknown) => (e as Error)?.message ?? String(e);
const isAbort = (e: unknown) => e instanceof ClaudeRunError && e.kind === 'aborted';

// ---------------------------------------------------------------- the files of one entry

/** The files an agent could have written, with their content: everything in the Channelverse
 * folder but the studio's own data and the episodes (exported videos, which no agent may write
 * and which an export may add while an agent works). Entry files are source code, so this is small. */
type Snapshot = Map<string, Buffer>;
const SKIP_TOP = new Set(['.studio', 'voice', 'node_modules', '.git', 'project.json', EPISODES_DIR]);
const snapshot = (dir: string): Snapshot => {
  const out: Snapshot = new Map();
  const walk = (rel: string) => {
    for (const ent of fs.readdirSync(path.join(dir, rel), {withFileTypes: true})) {
      if (!rel && SKIP_TOP.has(ent.name)) continue;
      const child = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(child);
      else if (ent.isFile()) out.set(child, fs.readFileSync(path.join(dir, child)));
    }
  };
  walk('');
  return out;
};

/**
 * Puts back every file for which `keep` is false to what it was in `before`: changed files get
 * their content back, new ones are removed, removed ones return. Returns the files it touched.
 */
const restore = (dir: string, before: Snapshot, keep: (rel: string) => boolean = () => false): string[] => {
  const now = snapshot(dir);
  const touched: string[] = [];
  for (const [rel, data] of before) {
    if (keep(rel)) continue;
    const have = now.get(rel);
    if (have && have.equals(data)) continue;
    fs.mkdirSync(path.dirname(path.join(dir, rel)), {recursive: true});
    fs.writeFileSync(path.join(dir, rel), data);
    touched.push(rel);
  }
  for (const rel of now.keys()) {
    if (before.has(rel) || keep(rel)) continue;
    fs.rmSync(path.join(dir, rel), {force: true});
    touched.push(rel);
  }
  return touched.sort();
};

/** Where the Channelverse folder stood when an entry was begun. `clean`: everything in it was
 * recorded in the history then, at step `n`. */
type Begun = {before: Snapshot; n: number; clean: boolean};

/**
 * Takes everything an entry's agent wrote away again, file by file, so the history gets no step
 * for an entry that never was. Should that leave something behind in a folder that was fully
 * recorded when the entry was begun, the history takes the folder back to that step (and keeps
 * what it took in a step of its own). A folder that held unrecorded work before is not taken
 * back that way: that work is not the entry's.
 */
const discard = async (dir: string, at: Begun, e: WritableEntry, why: string, o: EntryWriterOptions): Promise<void> => {
  let touched: string[] = [];
  let failure: unknown = null;
  try {
    touched = restore(dir, at.before);
  } catch (err) {
    failure = err;
    log('error', o.context, 'the files of an entry could not all be put back one by one', {id: e.id, why}, err);
  }
  try {
    if (at.clean && (await hasUnrecorded(dir))) {
      log('warn', o.context, 'something of an entry was left after its files were put back; the history takes the folder back', {id: e.id, why});
      await revertTo(dir, at.n, `${o.cause}: ${e.id} ${why}`);
    } else if (failure) {
      log('error', o.context, 'what is left of an entry that did not hold stays in the folder; undo in the Channelverse tab removes it', {id: e.id, why});
    }
    log('info', o.context, 'entry files discarded', {id: e.id, why, files: touched});
  } catch (err) {
    log('error', o.context, 'the files of an entry that did not hold could not all be taken back; undo in the Channelverse tab removes what is left', {id: e.id, why}, err);
  }
};

/** What the registry is told about an entry the writer wrote. */
const declared = (e: WritableEntry, createdIn: string): Declared => ({category: e.category, kind: e.kind, description: e.description, place: e.place, createdIn});

/** The entry as the registry will hold it, for the questions an adapter answers about one. */
const provisional = (e: WritableEntry, createdIn: string): VerseEntry => ({
  id: e.id,
  category: e.category,
  stack: e.stack,
  form: e.form,
  ...(e.kind ? {kind: e.kind} : {}),
  variants: e.variants,
  description: e.description,
  version: '',
  files: [],
  status: 'active',
  createdIn,
  createdAt: '',
  updatedAt: '',
  history: [],
  ...(e.place ? {place: e.place} : {}),
});

/**
 * What keeps an entry from being usable, in sentences its agent can act on: a file that was not
 * written, an import that reaches outside the entry, a component its page cannot show, and what
 * the check reports for its files. Empty when it holds.
 */
const contract = async (dir: string, a: VerseStackAdapter, e: WritableEntry, o: EntryWriterOptions): Promise<string[]> => {
  const tree = diskTree(dir);
  const findings: string[] = [];
  const missing = a.filesOf(e).filter((f) => tree.read(f) === null);
  if (missing.length) return missing.map((f) => `${f} was not written`);
  const closure = entryClosure(tree, e);
  for (const x of closure.outside) findings.push(`${x}: an entry imports only packages and its own files (${e.id}.<part>), never another entry, a file the folder shares or a file of a video`);
  const canvas = await loadProject(VERSE_ID);
  for (const v of e.variants) {
    const file = a.fileOf(e.id, e.form, v);
    try {
      if (a.pageTsx(provisional(e, o.createdIn), v, tree.read(file)!.toString('utf8'), canvas) === null) findings.push(`${file} exports no component its page can show`);
    } catch (err) {
      findings.push(`${file} cannot be read as source: ${message(err)}`);
    }
  }
  let check: CheckResult;
  try {
    check = await o.check();
  } catch (err) {
    log('error', o.context, 'the check could not run for an entry', {id: e.id}, err);
    return [...findings, `the check could not run: ${message(err)}`];
  }
  const mine = new Set(closure.files.map((f) => f.path));
  for (const d of check.diagnostics) if (mine.has(d.file)) findings.push(`${d.file}${d.line ? `:${d.line}` : ''}: ${d.message}`);
  return findings;
};

// ---------------------------------------------------------------- the writer

const agentOptions = (dir: string) => ({appendSystemPrompt: verseSystemPrompt(), ...projectToolPolicy(dir, {protect: VERSE_PROTECTED}), ...roleSetting('channelverse')});

/**
 * Writes one entry in the Channelverse folder `dir`: its agent run, the check of what it wrote,
 * one repair turn when that does not hold, then the registry, the page and one step of the
 * history. `e` is updated in place (state, attempts, error, session, version, time, cost); it ends
 * `done` or `failed`. Throws EntryStopped when told to stop, after the entry's files are taken back.
 */
export const writeVerseEntry = async (dir: string, e: WritableEntry, o: EntryWriterOptions): Promise<void> => {
  const {signal} = o;
  const a = adapterFor(e.stack);
  if (!a) {
    e.state = 'failed';
    e.error = `the Channelverse keeps no assets of the ${e.stack} stack`;
    o.step('entry failed', {id: e.id, error: e.error}, 'error');
    return;
  }
  const t0 = performance.now();
  const at: Begun = {n: await lastEntry(dir), clean: !(await hasUnrecorded(dir)), before: snapshot(dir)};
  const before = at.before;
  e.state = 'writing';
  e.error = null;
  e.attempts = 0;
  delete e.sessionId;
  o.onStart?.();
  o.step('entry started', {id: e.id, stack: e.stack, form: e.form, files: entryFiles(e)});

  // A place's geometry is the plan's: its anchors file is the studio's to write and to keep.
  const anchors = e.place ? {rel: a.filesOf(e).find((f) => f.endsWith('.anchors.ts'))!, src: renderAnchorsTs(e.place)} : null;
  const writeAnchors = () => {
    if (!anchors) return;
    fs.mkdirSync(path.dirname(path.join(dir, anchors.rel)), {recursive: true});
    fs.writeFileSync(path.join(dir, anchors.rel), anchors.src);
  };
  /** What an agent may leave behind: this entry's own files. */
  const own = (rel: string) => a.ownerOf(rel) === e.id && rel !== anchors?.rel;

  let findings: string[] = [];
  let cost = 0;
  try {
    writeAnchors();
    for (let attempt = 1; attempt <= ENTRY_ATTEMPTS; attempt++) {
      e.attempts = attempt;
      const repair: boolean = attempt > 1 && !!e.sessionId;
      const sid: string = repair ? e.sessionId! : randomUUID();
      if (attempt > 1) o.step('entry repair turn', {id: e.id, attempt, findings: findings.slice(0, 5)});
      let result: ClaudeResult | null = null;
      try {
        result = await o.run({
          label: `${o.context}:${e.id}`,
          cwd: dir,
          prompt: repair ? repairPrompt(e, findings) : entryPrompt(e),
          ...(repair ? {resume: sid} : {sessionId: sid}),
          ...agentOptions(dir),
          timeoutMs: ENTRY_TIMEOUT_MS,
          signal,
          onEvent: o.onEvent,
        });
      } catch (err) {
        if (isAbort(err) || signal.aborted) throw new EntryStopped();
        log('error', o.context, 'the run of an entry failed', {id: e.id, attempt}, err);
        findings = [`the agent run failed: ${message(err)}`];
        continue;
      }
      if (signal.aborted) throw new EntryStopped();
      cost += result.costUsd ?? 0;
      e.sessionId = result.sessionId || sid;
      // Whatever else the agent touched is not part of this entry: another entry's version would
      // move with it, under this entry's name.
      const stray = restore(dir, before, own);
      if (stray.length) log('warn', o.context, 'the agent changed files that are not the entry\'s; they are put back', {id: e.id, attempt, files: stray});
      writeAnchors();
      if (!result.ok) {
        findings = [`the agent run ended with an error: ${result.error ?? 'unknown'}`];
        log('warn', o.context, 'the run of an entry ended with an error', {id: e.id, attempt, error: result.error});
        continue;
      }
      findings = await contract(dir, a, e, o);
      if (!findings.length) break;
      log('warn', o.context, 'the entry does not hold yet', {id: e.id, attempt, left: ENTRY_ATTEMPTS - attempt, findings: findings.slice(0, 10)});
    }
  } catch (err) {
    await discard(dir, at, e, err instanceof EntryStopped ? 'stopped' : 'failed', o);
    e.state = 'pending';
    e.error = null;
    if (err instanceof EntryStopped) throw err;
    log('error', o.context, 'an entry could not be written', {id: e.id}, err);
    e.state = 'failed';
    e.error = message(err);
    o.step('entry failed', {id: e.id, error: e.error}, 'error');
    return;
  }

  if (findings.length) {
    await discard(dir, at, e, 'failed', o);
    e.state = 'failed';
    e.error = findings[0];
    e.ms = Math.round(performance.now() - t0);
    e.costUsd = cost;
    o.step('entry failed', {id: e.id, attempts: e.attempts, error: e.error, ms: e.ms}, 'error');
    return;
  }

  try {
    const synced = await lockedVerse(async () => {
      const out = await syncVerseHeld(o.cause, new Map([[e.id, declared(e, o.createdIn)]]), {force: true});
      await record(dir, `${o.cause}: ${e.id}`);
      return out;
    });
    e.version = synced.registry.entries.find((x) => x.id === e.id)?.version;
  } catch (err) {
    log('error', o.context, 'an entry was written but could not be registered; its files are taken back', {id: e.id}, err);
    await discard(dir, at, e, 'failed', o);
    await lockedVerse(() => syncVerseHeld(`${o.cause} undone`)).catch((e2) => log('error', o.context, 'the registry could not be brought in line after an entry was taken back', {id: e.id}, e2));
    e.state = 'failed';
    e.error = message(err);
    o.step('entry failed', {id: e.id, error: e.error}, 'error');
    return;
  }
  e.state = 'done';
  e.error = null;
  e.ms = Math.round(performance.now() - t0);
  e.costUsd = cost;
  o.step('entry done', {id: e.id, attempts: e.attempts, version: e.version?.slice(0, 12), ms: e.ms, costUsd: cost});
  // The page of the new entry is drawn by the render queue, which follows the scene library.
  await broadcastVerse().catch((err) => log('warn', o.context, 'the open pages could not be told about a new entry; they follow at the next change', {id: e.id}, err));
};
