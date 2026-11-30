// What a stage play measures as, for the turn's prompt. The script agent cannot run code, and it
// wrote the lines itself, so the counts a script editor would take (how long the play runs, how
// much of it is silence, whether any two people ever talk for long, how the sentences are built)
// are taken here with the format's own parser and handed to it as facts.
//
// A flag marks a measure outside the range that produced scripts sit in: broadcast animated
// comedies and stage plays measured the same way. Flags are alarms to go and read a scene, not
// targets. A play can clear all of them and still be dull, and a few produced scripts trip one.
import { estimateLine, timeline, voiceLines, WORDS_PER_MINUTE } from '../public/js/stageplay.js';

/** Words that take a position on the line before. The craft guide's count pattern uses the same list. */
const REPLY_WORDS = ['no', 'yes', 'oh', 'well', 'but', 'and', 'so', 'then', 'or', 'what', 'why'];
const REPLY_WORD = new RegExp(`^(${REPLY_WORDS.join('|')})\\b`, 'i');
/** A speech this long is somebody making a case. */
const LONG_SPEECH_WORDS = 25;
const SHORT_SENTENCE_WORDS = 5;
const LONG_SENTENCE_WORDS = 12;
/** The block lists this many scenes and voices at most, the largest first when it has to choose. */
const MAX_SCENES_LISTED = 12;
const MAX_VOICES_LISTED = 8;

/** Where each alarm sounds. Every value sits at the edge of what the produced scripts measured. */
export const ALARMS = Object.freeze({
  /** A play driven by talk is waiting once more than about a fifth of it is silent. */
  silentShare: 0.22,
  /**
   * Voice direction. Neither value comes from produced scripts (they carry no voice tags): both are
   * judgements about a voice that records each speech alone. One character with the same tag on
   * this share of their speeches (and at least `repeatedTagMin` of them) is having their usual
   * manner tagged, which belongs to the voice. A play of talk with fewer tagged speeches than
   * `undirectedShare` (once it has `undirectedMinSpeeches`) leaves nearly every line to be read in
   * its character's resting manner, whatever the moment.
   */
  repeatedTagShare: 0.4,
  repeatedTagMin: 3,
  undirectedShare: 0.1,
  undirectedMinSpeeches: 20,
  /** In a play that is heard, more voices than this is a crowd. */
  voices: 6,
  /** Produced comedy: the longest two-person run is 8 to 41 speeches, median 17. Under this, the lines go round the room. */
  pairRun: 10,
  /** The run alarm needs a play long enough to hold such a run. */
  pairRunMinSeconds: 120,
  /** A short play in several scenes has one that holds at least this share of the talk. */
  largestSceneShare: 0.33,
  /** Plays under this length count as short for the scene alarm; longer ones spread their talk. */
  shortPlaySeconds: 720,
  /** Produced comedy: 45 to 68% of sentences are five words or fewer. */
  shortSentenceShare: 0.72,
  /** Produced comedy: 5 to 21% of sentences reach twelve words. */
  longSentenceShare: 0.05,
  /** Produced comedy: 19 to 58% of the words are in speeches of 25 words or more. */
  longSpeechWordShare: 0.19,
  /** Produced scripts: 11 to 29% of speeches end on a question. The guide's count: one in seven. */
  questionShare: 0.14,
  /** Produced scripts: 11 to 36% of speeches open on a reply word. The guide's count: one in eight. */
  replyShare: 0.125,
  /** One voice with this share of the words makes a narrated piece, which the exchange alarms do not fit. */
  narratedShare: 0.7,
});

const share = (n, of) => (of ? n / of : 0);
const pct = (x) => `${Math.round(x * 100)}%`;
const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, '0')}`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A speech part as it is heard: voice tags, paired tags and the overlap mark taken out. */
const heard = (s) => s.replace(/\[[^\]]*\]/g, ' ').replace(/<[^>]*>/g, ' ').replace(/\/\//g, ' ');
const wordsOf = (s) => heard(s).match(/[A-Za-z0-9]+(?:['’][A-Za-z]+)?/g) ?? [];
const sentencesOf = (s) => heard(s)
  .replace(/\b(Mr|Mrs|Ms|Dr|St)\./g, '$1')
  .split(/(?<=[.!?…])["”’']?\s+|\s+[-–—]{1,2}\s+/)
  .filter((x) => wordsOf(x).length);

/** Tags that are a pause in the speaker's mouth, not a way of saying the words. */
const PAUSE_TAGS = new Set(['break', 'long-break']);
/** The delivery tags of a speech, each once, in lower case. */
const tagsOf = (s) => [...new Set([...s.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1].trim().toLowerCase()).filter((t) => t && !PAUSE_TAGS.has(t)))];

/** The tag one character carries on the most speeches, or null when nobody repeats one. */
function mostRepeatedTag(speeches) {
  const counts = new Map();
  const spoke = new Map();
  for (const s of speeches) {
    spoke.set(s.who, (spoke.get(s.who) ?? 0) + 1);
    for (const tag of tagsOf(s.text)) counts.set(`${s.who}\u0000${tag}`, (counts.get(`${s.who}\u0000${tag}`) ?? 0) + 1);
  }
  let best = null;
  for (const [key, count] of counts) {
    const [who, tag] = key.split('\u0000');
    const of = spoke.get(who);
    if (count >= 2 && (!best || count / of > best.count / best.of || (count / of === best.count / best.of && count > best.count))) best = { who, tag, count, of };
  }
  return best;
}

/** The longest stretch of one scene's speeches in which only two people speak. */
function longestPairRun(speeches) {
  let best = 0;
  for (let i = 0; i < speeches.length; i += 1) {
    const seen = [];
    let j = i;
    for (; j < speeches.length; j += 1) {
      if (seen.includes(speeches[j].who)) continue;
      if (seen.length === 2) break;
      seen.push(speeches[j].who);
    }
    if (seen.length === 2) best = Math.max(best, j - i);
  }
  return best;
}

/**
 * The measures of a parsed play, or null when nobody speaks in it. A speech here is everything one
 * character says before somebody else speaks, so a speech broken by a direction counts once.
 * @param {object} play what `parse` returns as `play`
 */
export function playMeasures(play) {
  const lines = voiceLines(play);
  if (!lines.length) return null;
  const t = timeline(play);
  const seconds = t.total;

  const speeches = [];
  for (const l of lines) {
    const last = speeches[speeches.length - 1];
    if (last && last.who === l.character && last.scene === l.scene) {
      last.text += ` ${l.text}`;
      last.words += l.words;
    } else speeches.push({ who: l.character, scene: l.scene, text: l.text, words: l.words });
  }
  const words = speeches.reduce((n, s) => n + s.words, 0);
  const spoken = lines.reduce((n, l) => n + estimateLine(l), 0);

  const scenes = play.scenes.flatMap((sc, i) => {
    const own = speeches.filter((s) => s.scene === sc.id);
    if (!own.length) return [];
    const span = t.scenes.find((s) => s.id === sc.id);
    const w = own.reduce((n, s) => n + s.words, 0);
    return [{
      number: i + 1,
      title: sc.title || null,
      seconds: span ? span.end - span.start : 0,
      words: w,
      wordShare: share(w, words),
      voices: new Set(own.map((s) => s.who)).size,
      speeches: own.length,
      pairRun: longestPairRun(own),
    }];
  });

  const byVoice = new Map();
  for (const s of speeches) {
    const v = byVoice.get(s.who) ?? { name: s.who, words: 0, speeches: 0, longSpeeches: 0 };
    v.words += s.words;
    v.speeches += 1;
    if (s.words >= LONG_SPEECH_WORDS) v.longSpeeches += 1;
    byVoice.set(s.who, v);
  }
  const voices = [...byVoice.values()]
    .map((v) => ({ ...v, wordShare: share(v.words, words), wordsPerSpeech: share(v.words, v.speeches) }))
    .sort((a, b) => b.words - a.words);

  const sentences = speeches.flatMap((s) => sentencesOf(s.text).map((x) => wordsOf(x).length));
  const opening = (s) => heard(s.text).trim().replace(/^["“'‘]+/, '');
  const longest = scenes.reduce((a, b) => (b.pairRun > a.pairRun ? b : a), scenes[0]);
  const largest = scenes.reduce((a, b) => (b.wordShare > a.wordShare ? b : a), scenes[0]);

  const m = {
    seconds,
    words,
    wordsPerMinute: seconds ? Math.round((words / seconds) * 60) : 0,
    silentShare: Math.max(0, 1 - share(spoken, seconds)),
    speeches: speeches.length,
    scenes,
    voices,
    pairRun: longest.pairRun,
    pairRunScene: longest.number,
    largestSceneShare: largest.wordShare,
    largestScene: largest.number,
    taggedShare: share(speeches.filter((s) => tagsOf(s.text).length).length, speeches.length),
    repeatedTag: mostRepeatedTag(speeches),
    oneWordSpeeches: speeches.filter((s) => s.words === 1).length,
    longSpeechWordShare: share(speeches.filter((s) => s.words >= LONG_SPEECH_WORDS).reduce((n, s) => n + s.words, 0), words),
    questionShare: share(speeches.filter((s) => /\?["”’']?\s*$/.test(heard(s.text).trim())).length, speeches.length),
    replyShare: share(speeches.filter((s) => REPLY_WORD.test(opening(s))).length, speeches.length),
    shortSentenceShare: share(sentences.filter((n) => n <= SHORT_SENTENCE_WORDS).length, sentences.length),
    longSentenceShare: share(sentences.filter((n) => n >= LONG_SENTENCE_WORDS).length, sentences.length),
  };
  return { ...m, flags: flagsOf(m) };
}

/** The alarms a play trips, each as one line that names the number and what it usually means. */
function flagsOf(m) {
  const flags = [];
  const flag = (when, message) => {
    if (when) flags.push(message);
  };
  // A piece told by one voice is not an exchange: questions, reply words and runs between two people do not fit it.
  const exchange = m.voices.length >= 2 && m.voices[0].wordShare < ALARMS.narratedShare;
  flag(m.silentShare > ALARMS.silentShare, `nobody speaks for ${pct(m.silentShare)} of the running time (a play of talk is waiting past about a fifth)`);
  const rt = m.repeatedTag;
  flag(rt && rt.count >= ALARMS.repeatedTagMin && rt.count / rt.of > ALARMS.repeatedTagShare,
    `${rt?.who} carries the voice tag [${rt?.tag}] on ${rt?.count} of ${rt?.of} speeches: a manner a character always has belongs to the voice, and one tag repeated flattens every line it is on`);
  flag(exchange && m.speeches >= ALARMS.undirectedMinSpeeches && m.taggedShare < ALARMS.undirectedShare,
    `${pct(m.taggedShare)} of speeches carry a voice tag: each speech is recorded alone, so nearly every line will be read in its character's resting manner, whatever the moment`);
  flag(m.voices.length > ALARMS.voices, `${m.voices.length} speaking voices (more than six is a crowd in a play that is heard)`);
  flag(exchange && m.seconds >= ALARMS.pairRunMinSeconds && m.pairRun < ALARMS.pairRun,
    `the longest run between two speakers is ${plural(m.pairRun, 'speech', 'speeches')}, in scene ${m.pairRunScene} (produced comedy: 8 to 41, half of it over 17): the lines are going round the room`);
  flag(m.seconds < ALARMS.shortPlaySeconds && m.scenes.length > 1 && m.largestSceneShare < ALARMS.largestSceneShare,
    `the largest scene (${m.largestScene}) holds ${pct(m.largestSceneShare)} of the talk (a short play has one scene with a third or more): no scene has room`);
  flag(m.shortSentenceShare > ALARMS.shortSentenceShare, `${pct(m.shortSentenceShare)} of sentences are five words or fewer (produced comedy: 45 to 68%): people are talking in telegrams`);
  flag(m.longSentenceShare < ALARMS.longSentenceShare, `${pct(m.longSentenceShare)} of sentences reach twelve words (produced comedy: 5 to 21%)`);
  flag(exchange && m.longSpeechWordShare < ALARMS.longSpeechWordShare, `${pct(m.longSpeechWordShare)} of the words are in speeches of ${LONG_SPEECH_WORDS} or more (produced comedy: 19 to 58%): nobody makes a case`);
  flag(exchange && m.questionShare < ALARMS.questionShare, `${pct(m.questionShare)} of speeches end on a question (produced scripts: 11 to 29%): nobody is pressing anybody`);
  flag(exchange && m.replyShare < ALARMS.replyShare, `${pct(m.replyShare)} of speeches open on a reply word (produced scripts: 11 to 36%): the lines are not answering each other`);
  return flags;
}

/**
 * The measures of the play as it stands, for the turn's prompt. Null when nobody speaks yet.
 * @param {object} play what `parse` returns as `play`
 * @returns {{text: string, flags: number} | null}
 */
export function measuresBlock(play) {
  const m = playMeasures(play);
  if (!m) return null;
  const listed = m.scenes.length > MAX_SCENES_LISTED
    ? [...m.scenes].sort((a, b) => b.words - a.words).slice(0, MAX_SCENES_LISTED).sort((a, b) => a.number - b.number)
    : m.scenes;
  const sceneLine = (s) => `${s.number}${s.title ? ` "${s.title}"` : ''}: ${clock(s.seconds)}, ${plural(s.words, 'word')}, ${plural(s.voices, 'voice')}, run of ${s.pairRun}`;
  const voiceLine = (v) => `${v.name} ${pct(v.wordShare)}, ${v.wordsPerSpeech.toFixed(1)}, ${v.longSpeeches}`;
  const text = [
    `The play as it stands, measured (voices at ${WORDS_PER_MINUTE} words a minute, holds as written):`,
    '<measures>',
    `Runs ${clock(m.seconds)}. ${plural(m.scenes.length, 'scene')}, ${plural(m.voices.length, 'speaking voice')}, ${plural(m.speeches, 'speech', 'speeches')}, ${plural(m.words, 'spoken word')} (${m.wordsPerMinute} a minute of running time). Nobody speaks for ${pct(m.silentShare)} of it.`,
    'Scenes (running time, words, voices, longest run between two speakers):',
    ...listed.map(sceneLine),
    ...(listed.length < m.scenes.length ? [`…and ${m.scenes.length - listed.length} shorter scenes.`] : []),
    'Voices (share of the words, words a speech, speeches of 25 words or more):',
    m.voices.slice(0, MAX_VOICES_LISTED).map(voiceLine).join('; ') + (m.voices.length > MAX_VOICES_LISTED ? `; and ${m.voices.length - MAX_VOICES_LISTED} more.` : '.'),
    `Sentences: ${pct(m.shortSentenceShare)} are five words or fewer; ${pct(m.longSentenceShare)} reach twelve. ${pct(m.longSpeechWordShare)} of the words are in speeches of ${LONG_SPEECH_WORDS} or more.`,
    `Speeches: ${pct(m.questionShare)} end on a question; ${pct(m.replyShare)} open on a reply word (${REPLY_WORDS.join(', ')}); ${pct(m.taggedShare)} carry a voice tag; ${m.oneWordSpeeches} ${m.oneWordSpeeches === 1 ? 'is' : 'are'} a single word.`,
    ...(m.flags.length ? ['Outside what produced scripts do:', ...m.flags.map((f) => `- ${f}`)] : ['Nothing measured here is outside what produced scripts do. That does not make the play good.']),
    '</measures>',
    'These are alarms, not targets. When you write, restructure or improve the play, look at a flagged measure first and fix it by rewriting the scene it points at: never by padding, and never by adding questions or reply words to move a number. For a small change, leave them.',
  ].join('\n');
  return { text, flags: m.flags.length };
}
