// Voiceover → word timings aligned to the known script.
//
// Runs Whisper (word timestamps) on the recording, then aligns Whisper's words to the script's
// narration with an edit-distance alignment. Times come from the audio, words from the script, so
// recognition errors ("so are" for "so why are") never reach the video. Beats are the narration's
// paragraphs.
//
// Usage: node scripts/voice-timings.mjs <audio> <script.md> <out.json> [--model base] [--force]
//   The narration is the section under "## Read-aloud version" in script.md if present, else the
//   whole file. Paragraphs (blank-line separated) are beats. Whisper's raw JSON is cached next to
//   the output as <out>.whisper.json; --force re-transcribes.
import {spawnSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const traceId = `timings-${Date.now().toString(36)}`;
const log = (level, message, extra = {}, error) => {
  const e = {timestamp: new Date().toISOString(), level, context: 'voice-timings', traceId, message, ...extra};
  if (error) Object.assign(e, {error: error.message ?? String(error), stack: error.stack});
  (level === 'error' ? console.error : console.log)(JSON.stringify(e));
};
const fail = (message, extra, error) => {
  log('error', message, extra, error);
  process.exit(1);
};

const args = process.argv.slice(2);
const flag = (name, dflt) => {
  const i = args.indexOf(name);
  if (i < 0) return dflt;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const force = args.includes('--force') && (args.splice(args.indexOf('--force'), 1), true);
const model = flag('--model', 'base');
const [audio, scriptPath, outPath] = args;
if (!audio || !scriptPath || !outPath) fail('usage: voice-timings.mjs <audio> <script.md> <out.json> [--model base] [--force]');
for (const [k, p] of Object.entries({audio, scriptPath})) if (!existsSync(p)) fail('input file not found', {[k]: p});

// ---------- narration ----------
const md = readFileSync(scriptPath, 'utf8');
const section = (() => {
  const m = md.match(/^##\s+Read-aloud version\s*$/m);
  if (!m) return md;
  const rest = md.slice(m.index + m[0].length);
  const end = rest.search(/^(##\s|---\s*$)/m);
  return end < 0 ? rest : rest.slice(0, end);
})();
const paragraphs = section
  .split(/\n\s*\n/)
  .map((p) => p.replace(/\s+/g, ' ').trim())
  .filter((p) => p && !/^\*.*\*$/.test(p) && !/^the narration only/i.test(p));
if (!paragraphs.length) fail('no narration paragraphs found', {scriptPath});

const norm = (w) => w.toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9$%.]/g, '');
const scriptWords = []; // {text, norm, beat}
paragraphs.forEach((p, beat) =>
  p.split(' ').forEach((text) => {
    // "twenty-five" speaks as two words; keep the display text on the first part.
    text
      .split('-')
      .map(norm)
      .filter(Boolean)
      .forEach((n, k) => scriptWords.push({text: k === 0 ? text : '', norm: n.replace(/[.$%]/g, ''), beat}));
  }),
);

// ---------- whisper ----------
// The transcription command: WHISPER_BIN (or STUDIO_WHISPER_BIN, so both callers follow one setting), else `whisper` on PATH.
const WHISPER_BIN = process.env.WHISPER_BIN || process.env.STUDIO_WHISPER_BIN || 'whisper';
const whisperJson = outPath.replace(/\.json$/, '') + '.whisper.json';
/** Runs Whisper into a temporary folder and installs its JSON as the cache; returns what went wrong, or null. */
const transcribe = () => {
  let tmp;
  try {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'whisper-'));
  } catch (e) {
    return ['could not create a temporary folder for the transcription', {tmpdir: os.tmpdir()}, e];
  }
  const part = `${whisperJson}.part`;
  try {
    log('info', 'transcribing', {audio, model});
    const t0 = performance.now();
    const r = spawnSync(WHISPER_BIN, [audio, '--model', model, '--language', 'en', '--word_timestamps', 'True', '--output_format', 'json', '--output_dir', tmp, '--fp16', 'False'], {encoding: 'utf8'});
    if (r.error) return ['could not run whisper (is openai-whisper installed? WHISPER_BIN names another command)', {bin: WHISPER_BIN}, r.error];
    if (r.status !== 0) return ['whisper failed', {status: r.status, signal: r.signal, stderr: r.stderr?.slice(-2000)}];
    const produced = path.join(tmp, path.basename(audio).replace(/\.[^.]+$/, '') + '.json');
    if (!existsSync(produced)) return ['whisper produced no JSON', {expected: produced}];
    // The temporary folder is often on another filesystem than the project (a tmpfs /tmp, a
    // second drive), where a rename fails with EXDEV. So the file is copied to beside its
    // destination and renamed there: the cache appears whole or not at all.
    try {
      mkdirSync(path.dirname(whisperJson), {recursive: true});
      copyFileSync(produced, part);
      renameSync(part, whisperJson);
    } catch (e) {
      return ['could not write the transcript cache', {from: produced, to: whisperJson, code: e.code}, e];
    }
    log('info', 'transcribed', {whisperJson, ms: Math.round(performance.now() - t0)});
    return null;
  } finally {
    for (const leftover of [tmp, part]) {
      try {
        rmSync(leftover, {recursive: true, force: true});
      } catch (e) {
        log('warn', 'could not remove a temporary transcription file; it is left behind', {path: leftover}, e);
      }
    }
  }
};
if (force || !existsSync(whisperJson)) {
  const failure = transcribe();
  if (failure) fail(...failure);
} else log('info', 'using cached transcript', {whisperJson});

const W = JSON.parse(readFileSync(whisperJson, 'utf8'));
const heard = (W.segments ?? []).flatMap((s) => s.words ?? []);
if (!heard.length) fail('transcript has no word timestamps', {whisperJson});

// Spoken forms for digits Whisper writes as numerals: "$20" → twenty dollars, "70%" → seventy percent.
const ONES = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS = ' ten twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const spell = (n) => {
  if (n < 20) return [ONES[n]];
  if (n < 100) return [TENS[Math.floor(n / 10)], ...(n % 10 ? [ONES[n % 10]] : [])];
  if (n < 1000) return [ONES[Math.floor(n / 100)], 'hundred', ...(n % 100 ? spell(n % 100) : [])];
  return [String(n)];
};
const expand = (raw) => {
  const w = norm(raw).replace(/[.,]$/, '');
  let m;
  if ((m = w.match(/^\$(\d+)$/))) return [...spell(+m[1]), 'dollars'];
  if ((m = w.match(/^(\d+)%$/))) return [...spell(+m[1]), 'percent'];
  if ((m = w.match(/^\d+$/))) return spell(+m[0]);
  const plain = w.replace(/[.$%]/g, '');
  return plain ? [plain] : [];
};
const heardTokens = heard.flatMap((h) => {
  const parts = expand(h.word);
  const d = (h.end - h.start) / Math.max(1, parts.length);
  return parts.map((n, k) => ({norm: n, start: h.start + k * d, end: h.start + (k + 1) * d, p: h.probability}));
});

// ---------- alignment (Levenshtein over words, backtracked) ----------
const A = scriptWords, B = heardTokens, n = A.length, m = B.length;
const D = Array.from({length: n + 1}, (_, i) => Int32Array.from({length: m + 1}, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
for (let i = 1; i <= n; i++)
  for (let j = 1; j <= m; j++) D[i][j] = Math.min(D[i - 1][j - 1] + (A[i - 1].norm === B[j - 1].norm ? 0 : 1), D[i - 1][j] + 1, D[i][j - 1] + 1);
const pair = new Array(n).fill(-1);
let exact = 0;
for (let i = n, j = m; i > 0 && j > 0; ) {
  const same = A[i - 1].norm === B[j - 1].norm;
  if (D[i][j] === D[i - 1][j - 1] + (same ? 0 : 1)) {
    pair[i - 1] = j - 1; // substitutions keep their timing: same position in the speech
    exact += same;
    i--, j--;
  } else if (D[i][j] === D[i - 1][j] + 1) i--;
  else j--;
}

// Unpaired script words (not spoken, or merged) get times interpolated between paired neighbours.
const words = A.map((a, i) => ({text: a.text, word: a.norm, beat: a.beat, start: null, end: null, matched: pair[i] >= 0 && B[pair[i]].norm === a.norm}));
words.forEach((w, i) => {
  if (pair[i] >= 0) Object.assign(w, {start: B[pair[i]].start, end: B[pair[i]].end});
});
let interpolated = 0;
for (let i = 0; i < n; i++) {
  if (words[i].start !== null) continue;
  let lo = i - 1, hi = i + 1;
  while (lo >= 0 && words[lo].start === null) lo--;
  while (hi < n && words[hi].start === null) hi++;
  const t0 = lo >= 0 ? words[lo].end : 0;
  const t1 = hi < n ? words[hi].start : t0 + 0.3 * (hi - lo);
  const span = hi - lo;
  for (let k = lo + 1; k < hi; k++) {
    words[k].start = t0 + ((k - lo - 0.5) / span) * (t1 - t0) - 0.01;
    words[k].end = t0 + ((k - lo + 0.5) / span) * (t1 - t0);
    interpolated++;
  }
  i = hi - 1;
}
const round = (v) => Math.round(v * 1000) / 1000;
words.forEach((w) => ((w.start = round(w.start)), (w.end = round(w.end))));

const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', audio], {encoding: 'utf8'});
const duration = parseFloat(probe.stdout);
if (!Number.isFinite(duration)) log('warn', 'could not read audio duration with ffprobe; using last word end', {stderr: probe.stderr});

const beats = paragraphs.map((text, b) => {
  const ws = words.filter((w) => w.beat === b);
  return {index: b, start: ws[0].start, end: ws[ws.length - 1].end, text};
});
const out = {
  audio: {file: path.basename(audio), duration: round(Number.isFinite(duration) ? duration : words[words.length - 1].end)},
  source: {transcript: path.basename(whisperJson), model},
  beats,
  words,
};
writeFileSync(outPath, JSON.stringify(out, null, 2) + '\n');
const matchRate = exact / n;
log(matchRate < 0.8 ? 'warn' : 'info', 'timings written', {
  outPath,
  scriptWords: n,
  heardWords: m,
  exactMatches: exact,
  matchRate: round(matchRate),
  interpolated,
  beats: beats.map((b) => [b.start, b.end]),
});
if (matchRate < 0.8) log('warn', 'low match rate: the recording may not follow the script, or the wrong script was given', {matchRate});
