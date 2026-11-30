// Voice-driven timeline: turns voiceover timings (scripts/voice-timings.mjs) into scene
// boundaries and cue times, so animations land on the words that motivate them.
//
// Everything a scene is timed by is a whole frame on a grid: where each beat starts, how long it
// is, and where each word of the beat starts and ends counted from the beat's first frame. The
// timings file may carry that grid (written by whoever aligned the audio for one frame rate); when
// it does not, or was made for another frame rate, the grid is derived from the seconds.
import type React from 'react';
import type {SceneDef} from '../style/Frame';
import {log} from './log';

/** The frame rate the stored frame numbers were computed for, and the length of the video. */
export type VoiceGrid = {fps: number; total: number};

export type VoiceTimings = {
  audio: {file: string; duration: number};
  source?: {transcript: string; model: string};
  /** Present exactly when every beat has from/frames and every word has frame/endFrame. */
  grid?: VoiceGrid;
  /** `from`, `frames`: the beat's first frame and its length. `start`, `end`: where its words are
   * in the audio, in seconds. */
  beats: {index: number; start: number; end: number; text: string; from?: number; frames?: number}[];
  /** `frame`, `endFrame`: the word's start and end in frames from the first frame of its beat. */
  words: {text: string; word: string; beat: number; start: number; end: number; matched: boolean; frame?: number; endFrame?: number}[];
};

export type GridWord = {text: string; word: string; frame: number; endFrame: number};
export type GridBeat = {from: number; frames: number; words: GridWord[]};
/** `stored`: the frames are the ones written in the timings; otherwise derived from the seconds. */
export type Grid = {stored: boolean; total: number; beats: GridBeat[]};

const norm = (s: string) => s.toLowerCase().replace(/[’']/g, '').split(/[\s-]+/).map((w) => w.replace(/[^a-z0-9]/g, '')).filter(Boolean);

const whole = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

/**
 * Why the frame grid stored in `t` cannot be used, or null when it can. A usable grid tiles the
 * video: the first beat starts at frame 0, every beat is at least one frame long and starts where
 * the one before it ends, the total is the end of the last beat, and the words of a beat lie inside
 * it in order.
 */
export const gridProblem = (t: VoiceTimings): string | null => {
  const g = t.grid;
  if (!g || typeof g !== 'object') return 'no grid';
  if (typeof g.fps !== 'number' || !Number.isFinite(g.fps) || g.fps <= 0) return 'grid.fps is not a positive number';
  if (!t.beats.length) return 'no beats';
  let at = 0;
  for (let b = 0; b < t.beats.length; b++) {
    const {from, frames} = t.beats[b];
    if (!whole(from) || !whole(frames)) return `beat ${b} has no whole from/frames`;
    if (from !== at) return `beat ${b} starts at frame ${from}, the beat before it ends at ${at}`;
    if (frames < 1) return `beat ${b} is ${frames} frames long`;
    at += frames;
  }
  if (g.total !== at) return `grid.total is ${g.total}, the last beat ends at ${at}`;
  const all = Array.isArray(t.words) ? t.words : [];
  const last = new Array<number>(t.beats.length).fill(0);
  for (let i = 0; i < all.length; i++) {
    const w = all[i];
    if (!whole(w.beat) || w.beat < 0 || w.beat >= t.beats.length) return `word ${i} is in beat ${w.beat}, which does not exist`;
    if (!whole(w.frame) || !whole(w.endFrame)) return `word ${i} has no whole frame/endFrame`;
    if (w.frame < 0 || w.endFrame < w.frame || w.endFrame > (t.beats[w.beat].frames as number)) return `word ${i} lies outside its beat`;
    if (w.frame < last[w.beat]) return `word ${i} starts before the word before it`;
    last[w.beat] = w.frame;
  }
  return null;
};

// One log line per timings object, however many timelines are made from it.
const reported = new WeakSet<object>();

/**
 * The frame grid of `t` at `fps`: the stored one when it was made for this frame rate, otherwise
 * derived from the seconds. Derived cuts sit at the midpoint of the silence between beats, so a
 * fade-through-black happens while nobody is speaking, and the video ends `tail` seconds after the
 * audio; beat lengths are whole frames from cumulative cut times, so scenes never drift against
 * the audio.
 */
export const gridOf = (t: VoiceTimings, fps: number, tail = 0.6): Grid => {
  const b = t.beats;
  if (!b.length) return {stored: false, total: 0, beats: []};
  const words: GridWord[][] = b.map(() => []);
  // The scene runtime hands over the file as it is: timings without a word list have no words.
  const all = Array.isArray(t.words) ? t.words : [];
  if (t.grid && t.grid.fps === fps) {
    const why = gridProblem(t);
    if (!why) {
      for (const w of all) words[w.beat].push({text: w.text, word: w.word, frame: w.frame as number, endFrame: w.endFrame as number});
      return {stored: true, total: t.grid.total, beats: b.map((x, i) => ({from: x.from as number, frames: x.frames as number, words: words[i]}))};
    }
    if (!reported.has(t)) {
      reported.add(t);
      log('error', 'voice', 'the frame grid stored with the voice timings is not consistent; frames are derived from the seconds', {why, fps});
    }
  }
  const cuts = [0, ...b.slice(1).map((x, i) => (b[i].end + x.start) / 2), Math.max(t.audio.duration, b[b.length - 1].end) + tail];
  const frameAt = cuts.map((c) => Math.round(c * fps));
  for (const w of all) {
    if (!words[w.beat]) continue;
    const start = frameAt[w.beat] / fps;
    words[w.beat].push({text: w.text, word: w.word, frame: Math.round((w.start - start) * fps), endFrame: Math.round((w.end - start) * fps)});
  }
  return {stored: false, total: frameAt[frameAt.length - 1], beats: b.map((_, i) => ({from: frameAt[i], frames: frameAt[i + 1] - frameAt[i], words: words[i]}))};
};

/** One scene per beat, on the frame grid of the timings (see gridOf). */
export const voiceTimeline = (t: VoiceTimings, fps: number, tail = 0.6) => {
  if (!t.beats.length) throw new Error('voice timings contain no beats');
  const grid = gridOf(t, fps, tail);
  const scenes = grid.beats.map((g) => ({start: g.from / fps, frames: g.frames}));

  /** First and last word of the `nth` occurrence of a phrase inside a beat. */
  const find = (beat: number, phrase: string, nth = 0): {first: GridWord; last: GridWord} => {
    const want = norm(phrase);
    const ws = grid.beats[beat]?.words ?? [];
    let seen = 0;
    for (let i = 0; i + want.length <= ws.length; i++) {
      if (want.every((w, k) => ws[i + k].word === w) && seen++ === nth) return {first: ws[i], last: ws[i + want.length - 1]};
    }
    log('error', 'voice', 'cue phrase not found in beat', {beat, phrase});
    throw new Error(`cue "${phrase}" not found in beat ${beat}`);
  };

  /** Absolute time (s) of a phrase inside a beat, on the frame grid; `end` gives the end of its last word. */
  const at = (beat: number, phrase: string, opts: {end?: boolean; nth?: number} = {}) => {
    const hit = find(beat, phrase, opts.nth);
    return (grid.beats[beat].from + (opts.end ? hit.last.endFrame : hit.first.frame)) / fps;
  };
  /** Scene-local frame of a phrase, for the scene that shows `beat`. It depends on the beat's own
   * frames only, never on where the beat sits in the video. */
  const cue = (beat: number, phrase: string, opts?: {end?: boolean; nth?: number; offset?: number}) => {
    const hit = find(beat, phrase, opts?.nth);
    return (opts?.end ? hit.last.endFrame : hit.first.frame) + Math.round((opts?.offset ?? 0) * fps);
  };

  const sceneDefs = (components: React.FC[]): SceneDef[] => {
    if (components.length !== scenes.length) throw new Error(`expected ${scenes.length} scene components (one per beat), got ${components.length}`);
    return components.map((component, i) => ({seconds: scenes[i].frames / fps, component}));
  };
  return {scenes, at, cue, sceneDefs, totalFrames: grid.total, grid};
};
