// Synthetic recordings for the voiceover-replacement tests: transcripts built word by word with
// exact times, the ways a transcription of the same audio varies, and the timings the aligner
// writes for a narration. Nothing here transcribes or plays audio.
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {WhisperJson, WhisperWord} from '../../../server/build/text';
import type {VoiceTimings} from '../../../shared/types';

const r3 = (v: number) => Math.round(v * 1000) / 1000;

/** Words as a transcript has them: `step` seconds apart from `t0`, each `len` long, with
 * probability `p`. Defaults: 0.3 s apart, 0.25 s long, 0.98. */
export const say = (text: string, t0: number, o: {step?: number; len?: number; p?: number} = {}): WhisperWord[] =>
  text
    .split(/\s+/)
    .filter(Boolean)
    .map((word, k) => {
      const start = r3(t0 + k * (o.step ?? 0.3));
      return {word: ` ${word}`, start, end: r3(start + (o.len ?? 0.25)), probability: o.p ?? 0.98};
    });

/** A transcript of the given runs of words, in order. */
export const whisperJson = (...runs: WhisperWord[][]): WhisperJson => {
  const words = runs.flat();
  return {text: words.map((w) => w.word).join(''), language: 'en', segments: [{start: words[0]?.start ?? 0, end: words[words.length - 1]?.end ?? 0, text: words.map((w) => w.word).join(''), words}]};
};

/** The same words `dt` seconds later. */
export const later = (words: WhisperWord[], dt: number): WhisperWord[] => words.map((w) => ({...w, start: r3(w.start + dt), end: r3(w.end + dt)}));

/** A small deterministic generator (mulberry32): the same seed gives the same sequence. */
export const seeded = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/**
 * The same audio transcribed again (another level, an effect in the chain): every word boundary
 * moves by up to `steps` transcription steps of 20 ms either way, and the probabilities wander.
 * A word never ends before it starts nor starts before the word before it.
 */
export const reheard = (words: WhisperWord[], seed: number, steps = 1): WhisperWord[] => {
  const rnd = seeded(seed);
  const move = () => (Math.floor(rnd() * (2 * steps + 1)) - steps) * 0.02;
  let floor = 0;
  return words.map((w) => {
    const start = r3(Math.max(floor, w.start + move()));
    const end = r3(Math.max(start + 0.02, w.end + move()));
    floor = start;
    return {...w, start, end, probability: r3(Math.max(0.05, Math.min(1, (w.probability ?? 1) - 0.25 * rnd())))};
  });
};

/** `words` with the word at `index` replaced by other words that share its time. */
export const swap = (words: WhisperWord[], index: number, text: string, p?: number): WhisperWord[] => {
  const old = words[index];
  const parts = text.split(/\s+/).filter(Boolean);
  const d = (old.end - old.start) / Math.max(1, parts.length);
  const put = parts.map((word, k) => ({word: ` ${word}`, start: r3(old.start + k * d), end: r3(old.start + (k + 1) * d), probability: p ?? old.probability}));
  return [...words.slice(0, index), ...put, ...words.slice(index + 1)];
};

// ---------------------------------------------------------------- the aligner, in memory

const norm = (w: string) => w.toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9$%.]/g, '');
const ONES = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS = ' ten twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const spell = (n: number): string[] => {
  if (n < 20) return [ONES[n]];
  if (n < 100) return [TENS[Math.floor(n / 10)], ...(n % 10 ? [ONES[n % 10]] : [])];
  if (n < 1000) return [ONES[Math.floor(n / 100)], 'hundred', ...(n % 100 ? spell(n % 100) : [])];
  return [String(n)];
};
const expand = (raw: string): string[] => {
  const w = norm(raw).replace(/[.,]$/, '');
  let m: RegExpMatchArray | null;
  if ((m = w.match(/^\$(\d+)$/))) return [...spell(+m[1]), 'dollars'];
  if ((m = w.match(/^(\d+)%$/))) return [...spell(+m[1]), 'percent'];
  if ((m = w.match(/^\d+$/))) return spell(+m[0]);
  const plain = w.replace(/[.$%]/g, '');
  return plain ? [plain] : [];
};

/**
 * The timings the stack's aligner writes for `narrations` (one beat each) over a transcript, for a
 * recording `duration` seconds long: the same steps as its script, without files. `matchRate` is
 * the share of narration words it found. A test holds this to the script's own output.
 */
export const alignedTimings = (narrations: string[], whisper: WhisperJson, duration: number): {timings: VoiceTimings; matchRate: number} => {
  const A: {text: string; norm: string; beat: number}[] = [];
  narrations.forEach((p, beat) =>
    p
      .replace(/\s+/g, ' ')
      .trim()
      .split(' ')
      .forEach((text) =>
        text
          .split('-')
          .map(norm)
          .filter(Boolean)
          .forEach((n, k) => A.push({text: k === 0 ? text : '', norm: n.replace(/[.$%]/g, ''), beat})),
      ),
  );
  const B = (whisper.segments ?? [])
    .flatMap((s) => s.words ?? [])
    .flatMap((h) => {
      const parts = expand(h.word);
      const d = (h.end - h.start) / Math.max(1, parts.length);
      return parts.map((n, k) => ({norm: n, start: h.start + k * d, end: h.start + (k + 1) * d}));
    });
  const n = A.length;
  const m = B.length;
  const D = Array.from({length: n + 1}, (_, i) => Int32Array.from({length: m + 1}, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) D[i][j] = Math.min(D[i - 1][j - 1] + (A[i - 1].norm === B[j - 1].norm ? 0 : 1), D[i - 1][j] + 1, D[i][j - 1] + 1);
  const pair = new Array<number>(n).fill(-1);
  let exact = 0;
  for (let i = n, j = m; i > 0 && j > 0; ) {
    const same = A[i - 1].norm === B[j - 1].norm;
    if (D[i][j] === D[i - 1][j - 1] + (same ? 0 : 1)) {
      pair[i - 1] = j - 1;
      if (same) exact++;
      i--;
      j--;
    } else if (D[i][j] === D[i - 1][j] + 1) i--;
    else j--;
  }
  const words: {text: string; word: string; beat: number; start: number | null; end: number | null; matched: boolean}[] = A.map((a, i) => ({
    text: a.text,
    word: a.norm,
    beat: a.beat,
    start: pair[i] >= 0 ? B[pair[i]].start : null,
    end: pair[i] >= 0 ? B[pair[i]].end : null,
    matched: pair[i] >= 0 && B[pair[i]].norm === a.norm,
  }));
  for (let i = 0; i < n; i++) {
    if (words[i].start !== null) continue;
    let lo = i - 1;
    let hi = i + 1;
    while (lo >= 0 && words[lo].start === null) lo--;
    while (hi < n && words[hi].start === null) hi++;
    const t0 = lo >= 0 ? (words[lo].end as number) : 0;
    const t1 = hi < n ? (words[hi].start as number) : t0 + 0.3 * (hi - lo);
    const span = hi - lo;
    for (let k = lo + 1; k < hi; k++) {
      words[k].start = t0 + ((k - lo - 0.5) / span) * (t1 - t0) - 0.01;
      words[k].end = t0 + ((k - lo + 0.5) / span) * (t1 - t0);
    }
    i = hi - 1;
  }
  const timed = words.map((w) => ({...w, start: r3(w.start as number), end: r3(w.end as number)}));
  const beats = narrations.map((p, b) => {
    const own = timed.filter((w) => w.beat === b);
    return {index: b, start: own[0].start, end: own[own.length - 1].end, text: p.replace(/\s+/g, ' ').trim()};
  });
  return {timings: {audio: {file: 'voiceover.wav', duration: r3(duration)}, source: {transcript: 'timings.whisper.json', model: 'base'}, beats, words: timed}, matchRate: n ? exact / n : 0};
};

// ---------------------------------------------------------------- the aligner, as a script

/** Writes `seconds` of 16-bit mono silence at 8 kHz. */
export const silentWav = (file: string, seconds: number): void => {
  const samples = Math.round(seconds * 8000);
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, wav);
};

/**
 * A project folder the stack's aligner can run in: the narration of every beat, a recording
 * (silence of the given length) and its transcript, which the aligner reuses instead of
 * transcribing. Returns the folder.
 */
export const projectWith = (dir: string, narrations: string[], whisper: WhisperJson, seconds: number): string => {
  fs.mkdirSync(path.join(dir, 'voice'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'SCRIPT.md'), `# Script\n\n## Read-aloud version\n\n${narrations.join('\n\n')}\n`);
  silentWav(path.join(dir, 'assets', 'voiceover.wav'), seconds);
  fs.writeFileSync(path.join(dir, 'voice', 'timings.whisper.json'), JSON.stringify(whisper));
  return dir;
};

/** Runs the stack's aligner in a folder made by `projectWith` and returns the timings it wrote.
 * It finds the transcript beside the output and does not transcribe. */
export const scriptTimings = (dir: string): VoiceTimings => {
  const script = path.resolve(import.meta.dirname, '..', '..', '..', '..', 'stack', 'scripts', 'voice-timings.mjs');
  const r = spawnSync(process.execPath, [script, 'assets/voiceover.wav', 'SCRIPT.md', 'voice/timings.json', '--model', 'base'], {cwd: dir, encoding: 'utf8'});
  if (r.status !== 0) throw new Error(`the aligner failed: ${r.stderr || r.stdout}`);
  if (!/using cached transcript/.test(r.stdout)) throw new Error('the aligner did not reuse the transcript it was given');
  return JSON.parse(fs.readFileSync(path.join(dir, 'voice', 'timings.json'), 'utf8')) as VoiceTimings;
};

// ---------------------------------------------------------------- the example used throughout

/** Three beats; at 30 fps their cuts are frames 0, 79, 145 and 228 for a 7 s recording. */
export const NARRATIONS = ['We raised 20 million in March.', 'Nobody thought it would work.', 'Then the numbers came in.'];
export const TAKE = () => [say(NARRATIONS[0], 0.5), say(NARRATIONS[1], 3.0), say(NARRATIONS[2], 5.2)];
export const TAKE_SECONDS = 7;
