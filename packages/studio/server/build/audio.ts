// Audio stages of the build: Whisper transcription with word timestamps, and alignment of the
// planned narration to the recording with the stack's voice-timings script (which reuses the
// Whisper cache written here, voice/timings.whisper.json).
import fs from 'node:fs';
import path from 'node:path';
import type {VoiceTimings} from '../../shared/types';
import {CONFIG} from '../config';
import {log} from '../log';
import {runProcess, tail} from './proc';
import type {WhisperJson} from './text';
import {planProblem, stampGrid, type GridPlan, type GridStamp} from './timing';

export const WHISPER_JSON = 'voice/timings.whisper.json';
export const TIMINGS_JSON = 'voice/timings.json';
export const VOICEOVER_WAV = 'assets/voiceover.wav';

const clockSeconds = (h: string | undefined, m: string, s: string) => (h ? +h * 3600 : 0) + +m * 60 + +s;
const WHISPER_LINE = /\[(?:(\d+):)?(\d+):(\d+(?:\.\d+)?) --> (?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\]/;

/** Reads and sanity-checks a Whisper JSON; null when missing or unusable. */
export const readWhisper = (file: string): WhisperJson | null => {
  if (!fs.existsSync(file)) return null;
  try {
    const w = JSON.parse(fs.readFileSync(file, 'utf8')) as WhisperJson;
    const words = (w.segments ?? []).reduce((n, s) => n + (s.words?.length ?? 0), 0);
    if (!words) {
      log('warn', 'build:transcribe', 'whisper JSON has no word timestamps', {file});
      return null;
    }
    return w;
  } catch (e) {
    log('warn', 'build:transcribe', 'whisper JSON unreadable', {file}, e);
    return null;
  }
};

/** Project-relative recording to transcribe and transcript to write; a voiceover replacement
 * transcribes its staged recording without touching the project's own transcript. */
export type TranscribeFiles = {wav: string; out: string};

/**
 * Transcribes assets/voiceover.wav into voice/timings.whisper.json (or `files.wav` into
 * `files.out`). `onProgress` receives the fraction of the audio transcribed so far (from Whisper's
 * per-segment output).
 */
export const transcribe = async (
  projectId: string,
  dir: string,
  durationSec: number,
  onProgress?: (fraction: number) => void,
  files: TranscribeFiles = {wav: VOICEOVER_WAV, out: WHISPER_JSON},
  /** Stops Whisper when aborted; the call then rejects and no transcript is written. */
  signal?: AbortSignal,
): Promise<WhisperJson> => {
  // Whisper's own output lands beside the transcript it becomes, so a staged transcription never
  // shares a working folder with a build's.
  const tmp = files.out === WHISPER_JSON ? path.join(dir, '.studio', 'build', 'whisper') : path.join(dir, path.dirname(files.out), '.whisper');
  fs.rmSync(tmp, {recursive: true, force: true});
  fs.mkdirSync(tmp, {recursive: true});
  fs.mkdirSync(path.dirname(path.join(dir, files.out)), {recursive: true});
  const audio = path.join(dir, files.wav);
  const args = [audio, '--model', CONFIG.whisperModel, '--language', 'en', '--word_timestamps', 'True', '--output_format', 'json', '--output_dir', tmp, '--fp16', 'False', '--verbose', 'True'];
  log('info', 'build:transcribe', 'whisper started', {projectId, model: CONFIG.whisperModel, durationSec});
  let lastReport = 0;
  const r = await runProcess(CONFIG.whisperBin, args, {
    label: `whisper:${projectId}`,
    cwd: dir,
    timeoutMs: Math.max(15 * 60_000, durationSec * 20_000),
    // Python block-buffers a piped stdout; unbuffered output gives live progress.
    env: {...process.env, PYTHONUNBUFFERED: '1'},
    ...(signal ? {signal} : {}),
    onStdoutLine: (line) => {
      const m = line.match(WHISPER_LINE);
      if (!m || !onProgress || durationSec <= 0) return;
      const end = clockSeconds(m[4], m[5], m[6]);
      const now = Date.now();
      if (now - lastReport < 1500) return;
      lastReport = now;
      onProgress(Math.min(1, end / durationSec));
    },
  });
  if (r.code !== 0) {
    log('error', 'build:transcribe', 'whisper failed', {projectId, code: r.code, signal: r.signal, stderr: tail(r.stderr)});
    throw new Error(`Whisper failed (exit ${r.code ?? r.signal}): ${tail(r.stderr, 400) || 'no error output'}`);
  }
  const produced = path.join(tmp, path.basename(audio).replace(/\.[^.]+$/, '') + '.json');
  const whisper = readWhisper(produced);
  if (!whisper) {
    log('error', 'build:transcribe', 'whisper produced no usable JSON', {projectId, expected: produced, stdout: tail(r.stdout, 500)});
    throw new Error('Whisper produced no transcript with word timestamps (is there speech in the recording?)');
  }
  fs.renameSync(produced, path.join(dir, files.out));
  fs.rmSync(tmp, {recursive: true, force: true});
  const words = (whisper.segments ?? []).reduce((n, s) => n + (s.words?.length ?? 0), 0);
  log('info', 'build:transcribe', 'whisper finished', {projectId, ms: r.ms, segments: whisper.segments?.length ?? 0, words, out: files.out});
  return whisper;
};

/** `planned`: the frame grid was stamped from the plan it was given (false: from the seconds).
 * `kept`: beats that took their frames from the plan. */
export type AlignResult = {matchRate: number; scriptWords: number; heardWords: number; interpolated: number; beats: number; planned: boolean; kept: number};

/** `fps`: the frame rate the frame grid is stamped for. `plan`: the grid to stamp instead of the
 * one the seconds give (a voiceover replacement keeps the frames of beats that only moved).
 * `files`: project-relative recording, narration and timings to use instead of the project's own
 * (a replacement aligns its staged narration to its staged recording); the aligner reuses the
 * transcript beside `out` (`<out>.whisper.json`) when there is one. */
export type AlignOpts = {fps: number; plan?: GridPlan; files?: {wav: string; script: string; out: string}};

/**
 * Writes the frame grid into the timings the aligner just made, so every reader counts the same
 * frames and a beat can keep its frames when beats before it move. The file is replaced by rename:
 * a reader sees the timings without a grid or with a whole one. A plan that does not fit the
 * timings is dropped (the grid then follows from the seconds); a failure to write fails the
 * alignment, because timings without a grid would give other frames than the build has quoted.
 */
export const stampTimings = (projectId: string, file: string, opts: Pick<AlignOpts, 'fps' | 'plan'>): {planned: boolean; kept: number} => {
  const t0 = performance.now();
  let raw: VoiceTimings;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8')) as VoiceTimings;
  } catch (e) {
    log('error', 'build:align', 'the timings the aligner wrote cannot be read; no frame grid was stamped', {projectId, file}, e);
    throw new AlignmentError(`Alignment produced timings that cannot be read (${(e as Error).message})`, null);
  }
  let plan = opts.plan;
  if (plan) {
    const why = planProblem(raw, plan);
    if (why) {
      log('error', 'build:align', 'the grid plan does not fit the new timings; dropped, the grid follows from the seconds', {projectId, why, cuts: plan.cuts.length, beats: raw.beats?.length});
      plan = undefined;
    }
  }
  let stamp: GridStamp;
  try {
    stamp = stampGrid(raw, opts.fps, plan);
  } catch (e) {
    log('error', 'build:align', 'the frame grid could not be computed from the timings', {projectId, file, fps: opts.fps}, e);
    throw new AlignmentError(`Alignment produced timings no frame grid fits (${(e as Error).message})`, null);
  }
  if (stamp.moved || stamp.clamped) {
    log('warn', 'build:align', 'the seconds left no room for some beats or words on the frame grid; they were moved inside', {projectId, movedCuts: stamp.moved, clampedWords: stamp.clamped, fps: opts.fps});
  }
  const tmp = path.join(path.dirname(file), `.tmp-${process.pid}-${Date.now().toString(36)}-${path.basename(file)}`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(stamp.timings, null, 2) + '\n');
    fs.renameSync(tmp, file);
  } catch (e) {
    log('error', 'build:align', 'the frame grid could not be written into the timings; the alignment fails', {projectId, file}, e);
    fs.rmSync(tmp, {force: true});
    throw new AlignmentError(`The frame grid could not be written (${(e as Error).message})`, null);
  }
  log('info', 'build:align', 'grid stamped', {projectId, fps: opts.fps, beats: stamp.timings.beats.length, total: stamp.timings.grid?.total, planned: !!plan, kept: stamp.kept, ms: Math.round(performance.now() - t0)});
  return {planned: !!plan, kept: stamp.kept};
};

export class AlignmentError extends Error {
  constructor(
    message: string,
    readonly matchRate: number | null,
  ) {
    super(message);
    this.name = 'AlignmentError';
  }
}

/** Runs stack/scripts/voice-timings.mjs: SCRIPT.md's read-aloud paragraphs → voice/timings.json
 * (or the files `opts.files` names), then stamps the frame grid for `opts.fps` into it. */
export const align = async (projectId: string, dir: string, minMatchRate: number, opts: AlignOpts): Promise<AlignResult> => {
  const script = path.join(CONFIG.stackDir, 'scripts', 'voice-timings.mjs');
  const files = opts.files ?? {wav: VOICEOVER_WAV, script: 'SCRIPT.md', out: TIMINGS_JSON};
  const args = [script, files.wav, files.script, files.out, '--model', CONFIG.whisperModel];
  const entries: Record<string, unknown>[] = [];
  const collect = (line: string) => {
    try {
      const e = JSON.parse(line) as Record<string, unknown>;
      if (e && typeof e === 'object') entries.push(e);
    } catch {
      // The script logs JSON only; anything else (e.g. a Node warning) stays in the stream tail.
      log('debug', 'build:align', 'non-JSON output line from voice-timings', {projectId, line: line.slice(0, 300)});
    }
  };
  const r = await runProcess(process.execPath, args, {label: `voice-timings:${projectId}`, cwd: dir, timeoutMs: 20 * 60_000, onStdoutLine: collect, onStderrLine: collect});
  const failure = entries.find((e) => e.level === 'error');
  if (r.code !== 0 || failure) {
    log('error', 'build:align', 'voice-timings failed', {projectId, code: r.code, failure, stderr: tail(r.stderr, 800)});
    throw new AlignmentError(`Alignment failed: ${String(failure?.message ?? (tail(r.stderr, 300) || `exit ${r.code}`))}`, null);
  }
  const done = entries.find((e) => e.message === 'timings written');
  if (!done || typeof done.matchRate !== 'number') {
    log('error', 'build:align', 'voice-timings finished without a result line', {projectId, stdout: tail(r.stdout, 800)});
    throw new AlignmentError('Alignment produced no result (no "timings written" line from voice-timings.mjs)', null);
  }
  const measured = {
    matchRate: done.matchRate,
    scriptWords: Number(done.scriptWords ?? 0),
    heardWords: Number(done.heardWords ?? 0),
    interpolated: Number(done.interpolated ?? 0),
    beats: Array.isArray(done.beats) ? done.beats.length : 0,
  };
  if (measured.matchRate < minMatchRate) {
    log('error', 'build:align', 'narration does not match the recording', {projectId, ...measured, minMatchRate});
    throw new AlignmentError(
      `Only ${Math.round(measured.matchRate * 100)}% of the planned narration matched the recording (needs ${Math.round(minMatchRate * 100)}%). ` +
        'The plan paraphrased the recording or the transcript is poor; retry to re-plan from the transcript.',
      measured.matchRate,
    );
  }
  const result: AlignResult = {...measured, ...stampTimings(projectId, path.join(dir, files.out), opts)};
  log('info', 'build:align', 'narration aligned to the recording', {projectId, ...result, ms: r.ms});
  return result;
};
