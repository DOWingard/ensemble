// Words as the comparison of two voiceovers sees them. A new recording of the same narration is
// never transcribed the same way twice: numbers come as digits or as words, "start up" as one word
// or two, "gonna" as "going to", and a quieter or louder copy of the very same audio moves word
// boundaries by a transcription step or two. Everything here exists to make those differences
// disappear before words are compared, so that only what was actually said differently is left.
//
// Nothing in this module, or in the comparison built on it, looks at samples, levels or spectra:
// the only inputs are the two transcripts (words, their times and how sure the transcription was).
import type {WhisperJson} from '../build/text';

/** Whisper places word boundaries on a grid of 20 ms. The time tolerances below assume that a
 * boundary of the same audio, transcribed again at another level or through another effect, lands
 * within two steps of where it did; they are written in steps so the assumption stays visible. */
export const WHISPER_STEP_S = 0.02;

/**
 * Every threshold of the comparison, with the reason for its value. They are reasoned from how
 * the transcription behaves, not measured on a corpus; `DIFF` is the one place to change them.
 */
export const DIFF = Object.freeze({
  // ---- "is the audio around this difference the same recording?" ----
  /** Agreeing words looked at on each side of a small difference. Four: a re-recorded sentence is
   * nearly always longer than two words on some side, so at least one of its words is among them. */
  FLANK_K: 4,
  /** Fewest agreeing words needed on each side. Two: one word alone could sit at the same place by
   * chance; two in a row with the same offset rarely do. */
  FLANK_MIN: 2,
  /** How far the words around a difference may be off their common shift, and how much the gap
   * across the difference may change, for the audio to count as the same: three steps. Stricter
   * than the measure of a moved beat on purpose. Calling re-read audio "the same" hides a word
   * that was really changed, and nobody is told; failing to call same audio the same only shows
   * a mishearing as a change in the question that is asked before anything is rebuilt. */
  FLANK_TOL_S: 3 * WHISPER_STEP_S,
  /** Largest difference, in words, that same audio around it can explain away. Two: the
   * transcription flips a word or splits one in two; it does not replace three in a row. */
  VETO_MAX: 2,
  /** From this probability on, the transcription counts as sure of a word. Clearly spoken words
   * mostly score above 0.8; a word it wavers on between two readings scores lower in at least
   * one of them. A difference whose every word is sure, and that does not sound alike, was said
   * differently even when the audio around it did not move (a word replaced in place). */
  SURE_P: 0.8,
  /** Two words sound alike when more than half of the longer one's letters survive the edit
   * ("thought"/"taught" 0.71, "fifteen"/"fifty" 0.57; "twenty"/"thirty" 0.5 does not). Spelling
   * stands in for sound: the transcript is all there is. */
  ALIKE: 0.5,
  /** Words the transcription adds before the first or after the last shared word of a recording
   * are inventions (it hears words in noise and silence) when it gives them, on average, worse
   * than even odds. The same mark flags a counted difference as a possible mishearing. */
  EDGE_P: 0.5,

  // ---- what the transcription writes differently by itself ----
  /** Longest run of words that can be one word written apart ("state of the art" is four). */
  JOIN_MAX: 4,
  /** Longest run of words read as one number ("one hundred and twenty five thousand three
   * hundred" is eight); longer runs are compared word by word. */
  NUMBER_MAX: 8,

  // ---- how much a difference weighs ----
  /** One changed function word (a, the, and, of, …) weighs a quarter: such words are dropped and
   * added by the transcription all the time and never decide what a scene shows. */
  W_FUNCTION: 0.25,
  /** A homophone or inflection flip (their/there, raise/raised) weighs a half: likelier noise
   * than a function word is meaning, but a few of them together are a rewording. */
  W_VARIANT: 0.5,
  /** One content word, number, name, pronoun or negation that changed is enough: it can change
   * what the scene has to show. */
  HARD_MIN: 1,
  /** Light differences change a beat only together: six function words, or three inflection
   * flips, in one beat are no longer noise. */
  LIGHT_MIN: 1.5,
  /** … and in a long beat only above 6 % of its words (a 40-word beat tolerates 2.4), since the
   * count of noise differences grows with the length. */
  LIGHT_REL: 0.06,

  // ---- "did this beat only move?" (seconds, because the transcription's step is in seconds) ----
  /** A measured shift up to this counts as none, and two neighbouring beats whose shifts differ
   * by no more moved together (they get one common shift in frames, so the cut between them stays
   * where it was for both). Two and a half steps: just above the two steps a boundary of the same
   * audio can be off, so a copy at another level measures as not moved at all and every frame
   * stays where it was. The price is at most 50 ms between a word and its picture, below what is
   * seen as out of sync, and it cannot add up: the comparison is always against the timings that
   * were last stored. */
  SHIFT_NOISE_S: 2.5 * WHISPER_STEP_S,
  /** A beat moved as a block when at least half of its words are within this of the beat's own
   * shift. Two and a half steps, for the same reason. (The test takes one frame instead where a
   * frame is longer: a deviation below one frame cannot be seen.) */
  RIGID_MEDIAN_S: 2.5 * WHISPER_STEP_S,
  /** … and nine words in ten are within this. Four and a half steps: just above the four steps
   * between a word measured two steps early and a beat shift measured two steps late. Reading a
   * sentence again moves its words against each other by more than this (two frames where that is
   * longer). The bound stops a beat that was half re-read from passing on its untouched half. */
  RIGID_P90_S: 4.5 * WHISPER_STEP_S,
  /** Words with old and new times needed to measure a shift (fewer in a beat that has fewer). */
  RIGID_MIN_PAIRS: 3,
  /** … and they must be at least this share of the beat's words: a shift measured on a minority
   * says nothing about the rest. */
  RIGID_MIN_SHARE: 0.6,

  // ---- attaching new words, and when to ask ----
  /** Pauses within this of the longest one count as equally long when new words between two beats
   * are split between them; the later pause then wins (an addition continues the thought before
   * it). Two and a half steps: below that two pauses cannot be told apart. */
  BOUNDARY_TIE_S: 2.5 * WHISPER_STEP_S,
  /** A run of this many new words with no counterpart is a new passage (a sentence or more), not
   * a rewording: worth asking whether it belongs in the scene it attached to. */
  INSERT_TOKENS: 12,
  /** A beat that holds more than this many times its old words, plus a passage's worth, took in a
   * passage even when no single run of new words is that long. Twice: rewording a sentence
   * rarely doubles it. */
  GROWN_FACTOR: 2,
  /** Words of a new passage quoted in the question: enough to recognise it, short enough for one
   * line. */
  PASSAGE_WORDS: 8,
  /** More than half of the beats changed: rebuilding them one by one is no longer the cheaper way. */
  MANY_SHARE: 0.5,

  // ---- size ----
  /** Cells of the alignment table held at once (2 bytes each: 50 MB). A 20-minute voiceover is
   * 9 million; beyond this the transcripts are first pinned at phrases they share. */
  MAX_CELLS: 25_000_000,
  /** Length of such a phrase. Five words that occur once in each transcript are the same place. */
  ANCHOR_N: 5,
});
export type DiffConfig = {[K in keyof typeof DIFF]: number};

// ---------------------------------------------------------------- lexicons (normalised forms)

const set = (words: string): ReadonlySet<string> => new Set(words.split(/\s+/).filter(Boolean));

/** Hesitation sounds: free to appear and to disappear. */
export const FILLERS = set('um umm uh uhh er erm ah eh hm hmm mm mhm huh');

/** Words that turn a statement around: never light, whatever else they are. */
export const NEGATION = set('not no never none nothing nobody nowhere neither nor without cant dont doesnt didnt isnt arent wasnt werent wont wouldnt couldnt shouldnt havent hasnt hadnt');

/** Words that carry grammar, not content. Personal pronouns and possessives are not among them:
 * "he" for "she" or "our" for "their" changes who a scene is about. */
export const FUNCTION = set(
  'a an the and or but so of to in on at by for from with as is are was were be been am do does did have has had it its this that these those there here just then than very really also too well like oh okay yes yeah right now',
);

const HOMOPHONE_GROUPS = ['their there theyre', 'to too two', 'then than', 'your youre', 'its its', 'whose whos', 'were where', 'affect effect', 'for four', 'by buy bye', 'no know', 'one won', 'right write', 'here hear'];
const HOMOPHONE = new Map<string, number>(HOMOPHONE_GROUPS.flatMap((g, k) => g.split(' ').map((w) => [w, k] as [string, number])));
/** Two different words that sound the same. */
export const homophones = (a: string, b: string): boolean => a !== b && HOMOPHONE.has(a) && HOMOPHONE.get(a) === HOMOPHONE.get(b);

const SUFFIXES = ['s', 'es', 'd', 'ed', 'ing'];
/** Two forms of one word: they differ only by an ending (-s, -es, -d, -ed, -ing), with the usual
 * spelling changes (raise/raising, company/companies, stop/stopped). */
export const inflections = (a: string, b: string): boolean => {
  if (a === b) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  // One letter is no stem: "a" and "as" are two words.
  if (short.length < 2) return false;
  if (SUFFIXES.some((s) => long === short + s)) return true;
  if (short.endsWith('e') && ['ing', 'ed'].some((s) => long === short.slice(0, -1) + s)) return true;
  if (short.endsWith('y') && ['ies', 'ied'].some((s) => long === short.slice(0, -1) + s)) return true;
  const last = short[short.length - 1];
  return ['ed', 'ing'].some((s) => long === short + last + s);
};

/** Letters that have to change to turn one word into the other. */
const editDistance = (a: string, b: string): number => {
  let prev = Array.from({length: b.length + 1}, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row.push(Math.min(prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1), prev[j] + 1, row[j - 1] + 1));
    prev = row;
  }
  return prev[b.length];
};
/** True when two words are spelled so alike that one can be a mishearing of the other. */
export const soundAlike = (a: string, b: string, alike: number = DIFF.ALIKE): boolean => {
  const longest = Math.max(a.length, b.length);
  return longest > 0 && 1 - editDistance(a, b) / longest > alike;
};

// ---------------------------------------------------------------- numbers

const ONES = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS = ' ten twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const spell = (n: number): string[] => {
  if (n < 20) return [ONES[n]];
  if (n < 100) return [TENS[Math.floor(n / 10)], ...(n % 10 ? [ONES[n % 10]] : [])];
  if (n < 1000) return [ONES[Math.floor(n / 100)], 'hundred', ...(n % 100 ? spell(n % 100) : [])];
  return [String(n)];
};

const UNIT = new Map<string, number>(ONES.map((w, n) => [w, n]));
const TEN = new Map<string, number>(TENS.flatMap((w, n) => (n >= 2 ? [[w, n * 10] as [string, number]] : [])));
const SCALE = new Map<string, number>([['thousand', 1e3], ['million', 1e6], ['billion', 1e9], ['trillion', 1e12]]);
/** A word that multiplies the figure before it ("million"). */
export const isScale = (token: string): boolean => SCALE.has(token);
const isNumberWord = (t: string) => UNIT.has(t) || TEN.has(t) || SCALE.has(t) || t === 'hundred' || t === 'and' || t === 'oh' || t === 'a' || t === 'point' || /^\d+$/.test(t);

/** The value of tokens read as one cardinal ("one hundred and five", "fifteen hundred", "2 million",
 * "three point five"), in digits; null when they are not one. */
const cardinal = (tokens: string[]): string | null => {
  let total = 0;
  let group = 0;
  // What may follow inside a group below a thousand: 0 anything, 1 after a tens word (a unit below
  // ten), 2 after a unit or a teen (only "hundred" or a scale), 3 after "hundred" (tens or units).
  let state = 0;
  let seen = false;
  let i = 0;
  for (; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === 'point') break;
    if (t === 'and') {
      if (!seen) return null;
      continue;
    }
    if (t === 'a') {
      if (seen || i + 1 >= tokens.length || !(tokens[i + 1] === 'hundred' || SCALE.has(tokens[i + 1]))) return null;
      group = 1;
      state = 2;
    } else if (/^\d+$/.test(t)) {
      if (state !== 0 || group !== 0) return null;
      group = Number(t);
      state = 2;
    } else if (UNIT.has(t)) {
      const v = UNIT.get(t) as number;
      if (state === 2 || (state === 1 && (v === 0 || v > 9))) return null;
      group += v;
      state = 2;
    } else if (TEN.has(t)) {
      if (state === 1 || state === 2) return null;
      group += TEN.get(t) as number;
      state = 1;
    } else if (t === 'hundred') {
      if (group === 0 || group % 100 !== group || state === 0 || state === 3) return null;
      group *= 100;
      state = 3;
    } else if (SCALE.has(t)) {
      if (group === 0) return null;
      total += group * (SCALE.get(t) as number);
      group = 0;
      state = 0;
    } else return null;
    seen = true;
  }
  if (!seen) return null;
  let out = String(total + group);
  if (i < tokens.length) {
    const digits = tokens.slice(i + 1).map((t) => (/^\d+$/.test(t) ? t : UNIT.has(t) && (UNIT.get(t) as number) < 10 ? String(UNIT.get(t)) : t === 'oh' ? '0' : null));
    if (!digits.length || digits.includes(null)) return null;
    out += `.${digits.join('')}`;
  }
  return out;
};

/** The value of tokens read in pairs of digits, as years are ("twenty twenty four" 2024,
 * "nineteen oh five" 1905); null when they are not two or more such pairs. */
const paired = (tokens: string[]): string | null => {
  const groups: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const next = tokens[i + 1];
    if (TEN.has(t)) {
      const unit = next !== undefined && UNIT.has(next) && (UNIT.get(next) as number) >= 1 && (UNIT.get(next) as number) <= 9;
      groups.push(String((TEN.get(t) as number) + (unit ? (UNIT.get(next) as number) : 0)));
      if (unit) i++;
    } else if (t === 'oh' && next !== undefined && UNIT.has(next) && (UNIT.get(next) as number) <= 9) {
      groups.push(`0${UNIT.get(next)}`);
      i++;
    } else if (UNIT.has(t) && (UNIT.get(t) as number) >= 10) groups.push(String(UNIT.get(t)));
    else if (t === 'hundred' && groups.length === 1 && i === tokens.length - 1) groups.push('00');
    else return null;
  }
  return groups.length >= 2 ? groups.join('') : null;
};

/** Every number the tokens can be read as, written in digits. Empty when a token is no number
 * word, or when they do not read as a number either way. */
export const numberReadings = (tokens: string[]): string[] => {
  if (!tokens.length || !tokens.every(isNumberWord)) return [];
  return [...new Set([cardinal(tokens), paired(tokens)].filter((v): v is string => v !== null))];
};

// ---------------------------------------------------------------- tokens

/** The letters, digits and money / percent / decimal marks of a word, lower case. */
const letters = (w: string) => w.toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9$%.]/g, '');

/**
 * A transcribed word as it is spoken: "$20" is "twenty dollars", "70%" is "seventy percent", a
 * whole number below a thousand is spelled out, anything else loses its marks. This is, rule for
 * rule, how the aligner of the stack reads the words it hears, so a narration written with these
 * forms is one the aligner can match.
 */
export const spoken = (raw: string): string[] => {
  const w = letters(raw).replace(/[.,]$/, '');
  let m: RegExpMatchArray | null;
  if ((m = w.match(/^\$(\d+)$/))) return [...spell(+m[1]), 'dollars'];
  if ((m = w.match(/^(\d+)%$/))) return [...spell(+m[1]), 'percent'];
  if ((m = w.match(/^\d+$/))) return spell(+m[0]);
  const plain = w.replace(/[.$%]/g, '');
  return plain ? [plain] : [];
};

/** How the aligner of the stack reads a word of the narration: split at hyphens, marks dropped,
 * numbers left as written. */
export const scripted = (word: string): string[] =>
  word
    .split('-')
    .map(letters)
    .filter(Boolean)
    .map((n) => n.replace(/[.$%]/g, ''));

/** Forms of one expression that the transcription uses interchangeably. Applied to both sides of
 * the comparison only; the aligner does not know them. */
const VARIANTS: Record<string, string[]> = {
  gonna: ['going', 'to'],
  wanna: ['want', 'to'],
  gotta: ['got', 'to'],
  kinda: ['kind', 'of'],
  sorta: ['sort', 'of'],
  cannot: ['can', 'not'],
  ok: ['okay'],
  alright: ['all', 'right'],
  til: ['until'],
  till: ['until'],
  cuz: ['because'],
  cos: ['because'],
  em: ['them'],
};

/**
 * The comparison's tokens of one written or transcribed word. On top of `spoken`: "&" is "and",
 * hyphens and dashes split words ("twenty-five" is two), a decimal is read out ("3.5" is "three
 * point five"), and interchangeable forms are brought to one ("gonna" is "going to"). Both the
 * narration and the transcripts go through this, so a number written "$20" in the script equals
 * "twenty dollars" in a transcript.
 */
export const diffTokens = (raw: string): string[] =>
  raw
    .replace(/&/g, ' and ')
    .split(/[\s\-\u2010-\u2015\u2212]+/)
    .filter(Boolean)
    .flatMap((part) => {
      const core = letters(part).replace(/\.+$/, '');
      const m = core.match(/^(\$?)(\d+)\.(\d+)(%?)$/);
      if (!m) return spoken(part);
      const whole = Number(m[2]) < 1000 ? spell(Number(m[2])) : [String(Number(m[2]))];
      return [...whole, 'point', ...[...m[3]].map((d) => ONES[Number(d)]), ...(m[1] ? ['dollars'] : []), ...(m[4] ? ['percent'] : [])];
    })
    .flatMap((t) => VARIANTS[t] ?? [t]);

/**
 * "$2 million" is said "two million dollars": the unit a money sign stands for comes after the
 * magnitude words that follow the figure, however the figure was written. `unit[k]` marks the
 * token that a money sign became. Only the words change places; times and word indexes stay in
 * order.
 */
const unitAfterScale = <T extends {norm: string}>(tokens: T[], unit: boolean[]): T[] => {
  for (let k = 0; k + 1 < tokens.length; k++) {
    if (!unit[k] || !isScale(tokens[k + 1].norm)) continue;
    [tokens[k].norm, tokens[k + 1].norm] = [tokens[k + 1].norm, tokens[k].norm];
    unit[k + 1] = true;
  }
  return tokens;
};
/** True for the token a money sign in `raw` became. */
const isUnit = (raw: string, parts: string[], k: number) => raw.includes('$') && k === parts.length - 1 && parts[k] === 'dollars';

/** A token of a transcript. `wi`: index of its word among all words of the transcript. A word that
 * becomes several tokens divides its time evenly among them; `p` is the transcription's
 * probability of the word (1 when it gives none). */
export type Tok = {norm: string; raw: string; wi: number; start: number; end: number; p: number};

/** A token of the narration. `text`: the word as written, on its first token ('' on the others).
 * `sw`: index of its word among all words of all narrations. */
export type ScriptTok = {norm: string; text: string; beat: number; sw: number};

export const heardTokens = (w: WhisperJson): Tok[] => {
  const out: Tok[] = [];
  const unit: boolean[] = [];
  let wi = 0;
  for (const seg of w.segments ?? []) {
    for (const h of seg.words ?? []) {
      const parts = diffTokens(h.word);
      const d = (h.end - h.start) / Math.max(1, parts.length);
      parts.forEach((norm, k) => {
        out.push({norm, raw: h.word.trim(), wi, start: h.start + k * d, end: h.start + (k + 1) * d, p: typeof h.probability === 'number' ? h.probability : 1});
        unit.push(isUnit(h.word, parts, k));
      });
      wi++;
    }
  }
  return unitAfterScale(out, unit);
};

/** The narrations of the beats, in order, as tokens. */
export const scriptTokens = (narrations: string[]): ScriptTok[] => {
  const out: ScriptTok[] = [];
  let sw = 0;
  narrations.forEach((narration, beat) => {
    const from = out.length;
    const unit: boolean[] = [];
    for (const word of narration.split(/\s+/).filter(Boolean)) {
      const parts = diffTokens(word);
      parts.forEach((norm, k) => {
        out.push({norm, text: k === 0 ? word : '', beat, sw});
        unit.push(isUnit(word, parts, k));
      });
      if (parts.length) sw++;
    }
    // Within the beat only: a unit never moves into the next beat's words.
    const own = out.slice(from);
    unitAfterScale(own, unit);
  });
  return out;
};
