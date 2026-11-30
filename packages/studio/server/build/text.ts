// Word normalisation and transcript ↔ narration matching. The rules mirror the stack exactly:
// script words are tokenised like stack/scripts/voice-timings.mjs (which aligns the narration to
// the recording) and cue phrases like stack/src/lib/voice.ts (which resolves cue("…") at render
// time). That lets the build predict alignment quality and reject unusable cue phrases before
// any audio is aligned or any scene is written.

/** Whisper's raw JSON (subset used here). */
export type WhisperWord = {word: string; start: number; end: number; probability?: number};
export type WhisperSegment = {start: number; end: number; text: string; words?: WhisperWord[]};
export type WhisperJson = {text?: string; language?: string; segments?: WhisperSegment[]};

// ---------- script side (voice-timings.mjs) ----------
const normScript = (w: string) =>
  w
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9$%.]/g, '');

/** Narration → tokens exactly as voice-timings.mjs builds its script words (hyphenated words split). */
export const narrationTokens = (text: string): string[] =>
  text
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .flatMap((t) =>
      t
        .split('-')
        .map(normScript)
        .filter(Boolean)
        .map((n) => n.replace(/[.$%]/g, '')),
    );

// ---------- heard side (Whisper words, numerals spelled out like voice-timings.mjs) ----------
const ONES = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS = ' ten twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const spell = (n: number): string[] => {
  if (n < 20) return [ONES[n]];
  if (n < 100) return [TENS[Math.floor(n / 10)], ...(n % 10 ? [ONES[n % 10]] : [])];
  if (n < 1000) return [ONES[Math.floor(n / 100)], 'hundred', ...(n % 100 ? spell(n % 100) : [])];
  return [String(n)];
};
const expandHeard = (raw: string): string[] => {
  const w = normScript(raw).replace(/[.,]$/, '');
  let m: RegExpMatchArray | null;
  if ((m = w.match(/^\$(\d+)$/))) return [...spell(+m[1]), 'dollars'];
  if ((m = w.match(/^(\d+)%$/))) return [...spell(+m[1]), 'percent'];
  if ((m = w.match(/^\d+$/))) return spell(+m[0]);
  const plain = w.replace(/[.$%]/g, '');
  return plain ? [plain] : [];
};

export type HeardToken = {norm: string; raw: string; start: number; end: number};
export const whisperWords = (w: WhisperJson): WhisperWord[] => (w.segments ?? []).flatMap((s) => s.words ?? []);
export const heardTokens = (w: WhisperJson): HeardToken[] =>
  whisperWords(w).flatMap((h) => expandHeard(h.word).map((norm) => ({norm, raw: h.word.trim(), start: h.start, end: h.end})));

// ---------- cue side (lib/voice.ts) ----------
/** Cue phrase → tokens as voiceTimeline().at() normalises it. */
export const cueTokens = (phrase: string): string[] =>
  phrase
    .toLowerCase()
    .replace(/[’']/g, '')
    .split(/[\s-]+/)
    .map((w) => w.replace(/[^a-z0-9]/g, ''))
    .filter(Boolean);

/** Index of the first occurrence of `needle` as a contiguous run in `hay`, or -1. */
export const findRun = (hay: string[], needle: string[]): number => {
  if (!needle.length) return -1;
  for (let i = 0; i + needle.length <= hay.length; i++) if (needle.every((w, k) => hay[i + k] === w)) return i;
  return -1;
};

// ---------- alignment quality ----------
export type AlignStats = {
  /** Narration tokens (the script side). */
  scriptWords: number;
  /** Heard tokens (the recording side). */
  heardWords: number;
  exact: number;
  /** exact / scriptWords: the matchRate voice-timings.mjs reports. */
  matchRate: number;
  /** exact / heardWords: how much of the recording the narration covers. */
  coverage: number;
  /** Runs of ≥ minRun consecutive recording words the narration does not reproduce. */
  missing: string[];
  /** Runs of ≥ minRun consecutive narration words that were not heard. */
  invented: string[];
};

/** Word-level Levenshtein alignment with backtracking, identical to voice-timings.mjs. */
export const alignStats = (script: string[], heard: {norm: string; raw?: string}[], minRun = 4): AlignStats => {
  const n = script.length;
  const m = heard.length;
  const D = Array.from({length: n + 1}, (_, i) => Int32Array.from({length: m + 1}, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= n; i++)
    for (let j = 1; j <= m; j++) D[i][j] = Math.min(D[i - 1][j - 1] + (script[i - 1] === heard[j - 1].norm ? 0 : 1), D[i - 1][j] + 1, D[i][j - 1] + 1);
  const scriptOk = new Array<boolean>(n).fill(false);
  const heardOk = new Array<boolean>(m).fill(false);
  let exact = 0;
  for (let i = n, j = m; i > 0 && j > 0; ) {
    const same = script[i - 1] === heard[j - 1].norm;
    if (D[i][j] === D[i - 1][j - 1] + (same ? 0 : 1)) {
      if (same) {
        exact++;
        scriptOk[i - 1] = true;
        heardOk[j - 1] = true;
      }
      i--;
      j--;
    } else if (D[i][j] === D[i - 1][j] + 1) i--;
    else j--;
  }
  const runs = (ok: boolean[], text: (k: number) => string) => {
    const out: string[] = [];
    for (let k = 0; k < ok.length; ) {
      if (ok[k]) {
        k++;
        continue;
      }
      let e = k;
      while (e < ok.length && !ok[e]) e++;
      if (e - k >= minRun) out.push(Array.from({length: e - k}, (_, q) => text(k + q)).join(' '));
      k = e;
    }
    return out;
  };
  // Heard tokens of one Whisper word share its raw text; collapse the repeats for display.
  const heardText = (k: number) => (k > 0 && heard[k - 1].raw === heard[k].raw && heard[k].raw ? '' : heard[k].raw ?? heard[k].norm);
  return {
    scriptWords: n,
    heardWords: m,
    exact,
    matchRate: n ? exact / n : 0,
    coverage: m ? exact / m : 0,
    missing: runs(heardOk, heardText).map((s) => s.replace(/\s+/g, ' ').trim()),
    invented: runs(scriptOk, (k) => script[k]),
  };
};

// ---------- transcript presentation for the planner ----------
const clock = (s: number) => {
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${(s - m * 60).toFixed(1).padStart(4, '0')}`;
};

/**
 * Whisper transcript as timestamped lines, one per segment, with pause markers (⏸) wherever the
 * speaker stopped for ≥ `pause` seconds. Long pauses are where the speaker separated ideas, so
 * they are the natural scene boundaries.
 */
export const formatTranscript = (w: WhisperJson, pause = 0.5): string => {
  const lines: string[] = [];
  let prevEnd: number | null = null;
  for (const seg of w.segments ?? []) {
    const words = seg.words ?? [];
    if (!words.length) continue;
    if (prevEnd !== null && words[0].start - prevEnd >= pause) lines.push(`        ⏸ ${(words[0].start - prevEnd).toFixed(1)} s`);
    let text = '';
    words.forEach((word, i) => {
      if (i > 0 && word.start - words[i - 1].end >= pause) text += ` ⏸${(word.start - words[i - 1].end).toFixed(1)}s`;
      // Whisper words carry their own leading space; continuations (e.g. "%") attach directly.
      text += word.word;
    });
    lines.push(`[${clock(words[0].start)}–${clock(words[words.length - 1].end)}] ${text.trim()}`);
    prevEnd = words[words.length - 1].end;
  }
  return lines.join('\n');
};

/** Narration cleanup: one line, no markdown emphasis wrappers, no punctuation-only tokens (they
 * would become unmatchable empty words in the alignment). */
export const sanitizeNarration = (s: string): string =>
  s
    .replace(/[\r\n]+/g, ' ')
    .replace(/[*_`#>]/g, '')
    .split(/\s+/)
    .filter((t) => /[A-Za-z0-9]/.test(t))
    .join(' ')
    .trim();

/** Scene titles live inside `title="…"` in the scene header: one line, no double quotes. */
export const sanitizeTitle = (s: string, max = 60): string => {
  const t = s
    .replace(/[\r\n]+/g, ' ')
    .replace(/"([^"]*)"/g, '“$1”')
    .replace(/"/g, '”')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? t.slice(0, max - 1).trimEnd() + '…' : t;
};
