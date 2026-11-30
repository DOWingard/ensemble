// Scribe's stage play format: the parser, the checks, the highlighting and the timeline. The same
// module runs in the page (colours, problems, the voices tab) and in the server (the script
// agent's checks, voice generation, the hand-off to Rekord and Studio), so every part of Ensemble
// reads a play the same way. What the format means is written for writers and for the script agent
// in server/stageplay-format.md; this file is its one implementation, and the two change together.
//
// Offsets are JavaScript string indices into the text as given (a textarea's value), so tokens and
// problems line up with the editor without any conversion.

export const FORMAT_VERSION = 1;
/**
 * The silence between two lines when the script writes nothing between them, in seconds: what
 * people leave each other in conversation. `reply` is the usual gap before another speaker's
 * answer (about a fifth of a second); an answer to a question comes sooner, a line after a long
 * speech or a trailing-off later, and somebody going on after their own line takes a breath.
 * `vary` is how far a gap may fall either side of its value, so no two sound measured out.
 */
export const GAPS = Object.freeze({ reply: 0.2, afterQuestion: 0.14, afterTrailingOff: 0.42, sameSpeaker: 0.34, afterLongSpeech: 0.08, beforeShortReply: -0.04, vary: 0.05, min: 0.08, max: 0.6 });
/** A speech this long is taken in before it is answered; a reply this short comes fast. */
const GAP_LONG_WORDS = 25;
const GAP_SHORT_WORDS = 3;
/** How long a scene is seen before anything happens in it, when its AT RISE gives no ~Ns. */
export const OPENING_HOLD_S = 1;
/** Speaking pace for the running time before the voices exist (the same as Scribe's word count). */
export const WORDS_PER_MINUTE = 145;
/** The longest one direction may hold the stage. */
export const MAX_DURATION_S = 600;
export const NAME_MAX = 40;
/** Directions that are nothing but silence, and how long each holds when no ~Ns is given. */
export const TIMING_WORDS = Object.freeze({ beat: 1, pause: 2, 'long pause': 4, silence: 6 });
/** Transitions written on their own line in ( ), with how long each takes when no ~Ns is given. */
export const TRANSITIONS = Object.freeze({ BLACKOUT: 1.5, CURTAIN: 2.5, 'LIGHTS FADE': 2, INTERMISSION: 3, 'END OF SCENE': 0, 'END OF ACT': 0, 'END OF PLAY': 0 });
/** The categories a direction may start with; anything else is action (blocking and business). */
export const CUES = Object.freeze(['LIGHTS', 'SOUND', 'MUSIC', 'PROJECTION', 'SET']);
/** Problems drawn in the editor at most; the list beside it still has them all. */
export const DRAWN_PROBLEMS = 500;

const ENDINGS = new Set(['END OF SCENE', 'END OF ACT', 'END OF PLAY']);
const KEYWORD_RE = /^(TITLE|SUBTITLE|BY|CAST|PLACE|TIME|SETTING|AT RISE):/;
const HEADING_RE = /^(ACT|SCENE)(?=[ \t:]|$)/;
const HEADING_PARTS_RE = /^(ACT|SCENE)(?:[ \t]+([^:]*?))?[ \t]*(?::[ \t]*(.*?))?[ \t]*$/;
const NAME_RE = /^\p{L}[\p{L}\p{N}'’._-]*(?: [\p{L}\p{N}][\p{L}\p{N}'’._-]*)*$/u;
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const DURATION_STICKY_RE = /~(\d+(?:\.\d+)?)s(?![\p{L}\p{N}])/uy;
const DURATION_ALL_RE = /~(\d+(?:\.\d+)?)s(?![\p{L}\p{N}])/gu;
const CUE_RE = new RegExp(`^(\\s*)(${CUES.join('|')}):`);
/** Delivery a wryly is often given that the voice cannot hear: it belongs in the speech as a [tag]. */
const DELIVERY = new Set(['shouting', 'yelling', 'screaming', 'whispering', 'whispered', 'softly', 'quietly', 'loudly', 'angrily', 'sadly', 'happily', 'nervously', 'excitedly', 'sarcastically', 'laughing', 'crying', 'sobbing', 'sighing', 'tearfully', 'coldly', 'warmly', 'gently', 'firmly']);
const SEVERITY_RANK = { error: 3, warning: 2, info: 1 };

/** The key two spellings of one name share: what @Name is matched by, here and against the Channelverse. */
export const nameKey = (name) =>
  String(name ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');

const collapse = (s) => s.replace(/\s+/g, ' ').trim();
const wordCount = (s) => (s.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []).length;
const isOffstage = (wryly) => Boolean(wryly) && (/^\s*(off|offstage|o\.s\.|v\.o\.)(?![\p{L}])/iu.test(wryly) || /(offstage|voice-over|\bo\.s\.|\bv\.o\.)/i.test(wryly));
const round = (v) => Math.round(v * 1000) / 1000;

/**
 * Reads a play.
 * @param {string} source
 * @returns {{play: Play, tokens: Token[], problems: Problem[]}}
 *
 * @typedef {{from: number, to: number, type: string}} Token
 * @typedef {{severity: 'error' | 'warning' | 'info', from: number, to: number, message: string, code: string}} Problem
 * @typedef {{name: string, key: string, description: string, from: number, to: number}} CastEntry
 * @typedef {{type: 'line', id: string, text: string, voice: string, words: number, cut: boolean, overlapAt: number | null, from: number, to: number}} Line
 * @typedef {{type: 'direction', id: string, internal: boolean, category: string | null, text: string, timing: string | null, duration: number | null, enters: string[], exits: string[], refs: string[], from: number, to: number}} Direction
 * @typedef {{type: 'speech', id: string, character: string, key: string, wryly: string | null, refs: string[], group: string | null, parts: (Line | Direction)[], from: number, to: number}} Speech
 * @typedef {{type: 'transition', id: string, name: string, duration: number, from: number, to: number}} Transition
 * @typedef {{id: string, index: number, act: string | null, label: string, title: string | null, implicit: boolean, setting: string | null, atRise: string | null, atRiseDuration: number | null, time: string | null, enters: string[], ended: string | null, events: (Speech | Direction | Transition)[], from: number}} Scene
 * @typedef {{version: number, title: string | null, subtitle: string | null, by: string | null, place: string | null, time: string | null, cast: CastEntry[], acts: {label: string, title: string | null, from: number}[], scenes: Scene[]}} Play
 */
export function parse(source) {
  const t = String(source ?? '');
  const n = t.length;
  /** @type {Token[]} */
  const tokens = [];
  /** @type {Problem[]} */
  const problems = [];
  /** @type {Play} */
  const play = { version: FORMAT_VERSION, title: null, subtitle: null, by: null, place: null, time: null, cast: [], acts: [], scenes: [] };
  const seq = { sp: 0, l: 0, d: 0, t: 0, g: 0 };
  /** @type {Map<string, CastEntry>} */
  const castByKey = new Map();
  const castNames = prescanCast(t);

  const tok = (from, to, type) => {
    if (to > from) tokens.push({ from, to, type });
  };
  const problem = (severity, from, to, message, code) => {
    const a = Math.max(0, Math.min(from, n));
    problems.push({ severity, from: a, to: Math.max(a + 1, Math.min(to, n)), message, code });
  };
  const lineEndAt = (i) => {
    const k = t.indexOf('\n', i);
    return k < 0 ? n : k;
  };
  /** At a newline: whether the line after it is blank, which ends anything left open. */
  const blankAfter = (k) => k + 1 >= n || /^[ \t\r]*$/.test(t.slice(k + 1, lineEndAt(k + 1)));
  const startsStatement = (b) => /^(\/\/|[@&[({#])/.test(b) || KEYWORD_RE.test(b) || HEADING_RE.test(b);
  /** Spaces, tabs and at most line breaks inside one paragraph. */
  const skipWs = (k) => {
    while (k < n && /[ \t\r\n]/.test(t[k])) {
      if (t[k] === '\n' && blankAfter(k)) break;
      k++;
    }
    return k;
  };
  const skipSpaces = (k) => {
    while (k < n && (t[k] === ' ' || t[k] === '\t' || t[k] === '\r')) k++;
    return k;
  };

  // ---------------------------------------------------------------- names and inline marks

  /** The cast name written at `p` (just after @), longest first; an unknown word otherwise. */
  const matchName = (p, to) => {
    const lower = t.slice(p, Math.min(to, p + NAME_MAX + 1)).toLowerCase();
    for (const name of castNames) {
      if (p + name.length <= to && lower.startsWith(name.toLowerCase()) && !WORD_CHAR_RE.test(t[p + name.length] ?? '')) return { name, len: name.length, unknown: false };
    }
    const w = /^\p{L}[\p{L}\p{N}'’_-]*/u.exec(t.slice(p, to));
    if (!w) return null;
    const word = w[0].replace(/['’]s?$/, '');
    return { name: word, len: word.length, unknown: true };
  };

  /** Puts `base` over [from, to) with `inner` tokens cut out of it. */
  const fill = (from, to, base, inner) => {
    let k = from;
    for (const x of inner.sort((a, b) => a.from - b.from)) {
      tok(k, x.from, base);
      tok(x.from, x.to, x.type);
      k = x.to;
    }
    tok(k, to, base);
  };

  /**
   * Character references (@Name), entrances (+@Name), exits (-@Name) and a duration (~Ns) inside
   * running text. Tokens are drawn here; what was found is returned.
   */
  const inline = (from, to, base, { presence, durations }) => {
    const inner = [];
    const out = { refs: [], enters: [], exits: [], duration: null };
    let k = from;
    while (k < to) {
      const ch = t[k];
      const signed = (ch === '+' || ch === '-') && t[k + 1] === '@';
      if ((ch === '@' || signed) && (k === from || !WORD_CHAR_RE.test(t[k - 1]))) {
        const at = signed ? k + 1 : k;
        const m = matchName(at + 1, to);
        if (m) {
          const type = signed ? (ch === '+' ? 'enter' : 'exit') : 'ref';
          inner.push({ from: k, to: at + 1 + m.len, type });
          const known = castByKey.get(nameKey(m.name)) ?? null;
          if (m.unknown || !known) problem('error', k, at + 1 + m.len, `@${m.name} is not in CAST. Add “@${m.name}: description” to CAST, or correct the name.`, 'unknown-character');
          const name = known?.name ?? m.name;
          if (type === 'ref') out.refs.push(name);
          else if (!presence) problem('warning', k, at + 1 + m.len, 'Entrances (+@Name) and exits (-@Name) belong in AT RISE or in a stage direction.', 'presence-here');
          else (type === 'enter' ? out.enters : out.exits).push(name);
          k = at + 1 + m.len;
          continue;
        }
      }
      if (ch === '~' && /\d/.test(t[k + 1] ?? '')) {
        DURATION_STICKY_RE.lastIndex = k;
        const m = DURATION_STICKY_RE.exec(t);
        if (m && k + m[0].length <= to) {
          const v = Number(m[1]);
          inner.push({ from: k, to: k + m[0].length, type: 'timing' });
          if (!durations) problem('error', k, k + m[0].length, 'Only AT RISE, stage directions and transitions take a duration (~Ns).', 'duration-here');
          else if (!(v > 0 && v <= MAX_DURATION_S)) problem('error', k, k + m[0].length, `A duration is more than 0 and at most ${MAX_DURATION_S} seconds.`, 'duration-range');
          else if (out.duration !== null) problem('error', k, k + m[0].length, 'One duration (~Ns) per direction.', 'duration-twice');
          else out.duration = v;
          k += m[0].length;
          continue;
        }
        if (durations) problem('warning', k, k + 2, 'Write a duration as ~2s or ~1.5s.', 'duration-form');
      }
      k++;
    }
    fill(from, to, base, inner);
    return out;
  };

  // ---------------------------------------------------------------- scenes and events

  let act = null;
  /** @type {Scene | null} */
  let scene = null;
  let implicitReported = false;
  let endOfPlayAt = -1;
  let afterEndReported = false;
  /** @type {Speech | Direction | Transition | null} */
  let lastEvent = null;
  const inBody = () => play.acts.length > 0 || play.scenes.length > 0;

  const newScene = (label, title, from, implicit) => {
    /** @type {Scene} */
    const s = { id: `s${play.scenes.length + 1}`, index: play.scenes.length, act: act?.label ?? null, label, title, implicit, setting: null, atRise: null, atRiseDuration: null, time: null, enters: [], ended: null, events: [], from };
    play.scenes.push(s);
    return s;
  };

  const closeScene = () => {
    if (scene && scene.events.length && !scene.ended) problem('warning', scene.from, lineEndAt(scene.from), 'End this scene with (END OF SCENE) or (END OF ACT), after its (BLACKOUT), (CURTAIN) or (LIGHTS FADE).', 'scene-not-ended');
  };

  const pushEvent = (ev) => {
    if (endOfPlayAt >= 0 && !afterEndReported) {
      afterEndReported = true;
      problem('error', ev.from, ev.to, 'Nothing comes after (END OF PLAY).', 'after-end');
    }
    if (!scene) {
      if (!implicitReported) problem('error', ev.from, ev.to, 'Begin the play with SCENE (and ACT, if it has acts) before the first speech, direction or transition.', 'no-scene');
      implicitReported = true;
      scene = newScene('1', null, ev.from, true);
    } else if (scene.ended && ev.type !== 'transition') {
      problem('error', ev.from, ev.to, `After (${scene.ended}) comes a new SCENE.`, 'after-scene-end');
    }
    scene.events.push(ev);
    lastEvent = ev;
  };

  // ---------------------------------------------------------------- statements

  /** `[ … ]`: a stage direction, external (its own statement) or internal (between parts of a speech). */
  const direction = (at, internal) => {
    let k = at + 1;
    let close = -1;
    while (k < n) {
      const ch = t[k];
      if (ch === ']') {
        close = k;
        break;
      }
      if (ch === '[') problem('error', k, k + 1, 'A stage direction cannot hold another [ ].', 'nested-bracket');
      if (ch === '\n' && blankAfter(k)) break;
      k++;
    }
    const cTo = close >= 0 ? close : k;
    if (close < 0) problem('error', at, at + 1, 'This stage direction has no closing ].', 'unclosed-bracket');
    tok(at, at + 1, 'bracket');
    const content = t.slice(at + 1, cTo);
    const cue = CUE_RE.exec(content);
    let bodyFrom = at + 1;
    let base = 'direction';
    let category = null;
    if (cue) {
      category = cue[2].toLowerCase();
      const kf = at + 1 + cue[1].length;
      tok(at + 1, kf, 'direction');
      tok(kf, kf + cue[2].length + 1, 'cue');
      bodyFrom = kf + cue[2].length + 1;
      base = `cue-${category}`;
    }
    const plain = collapse(t.slice(bodyFrom, cTo).replace(DURATION_ALL_RE, ' '));
    const word = plain.toLowerCase();
    const timing = !category && Object.hasOwn(TIMING_WORDS, word) ? word : null;
    const info = inline(bodyFrom, cTo, timing ? 'timing' : base, { presence: true, durations: true });
    if (close >= 0) tok(close, close + 1, 'bracket');
    let kind = timing;
    if (!plain && category) problem('error', at, close >= 0 ? close + 1 : cTo, `Say what the cue is, for example [${cue[2]}: …].`, 'empty-cue');
    else if (!plain && info.duration === null) problem('error', at, close >= 0 ? close + 1 : cTo, 'Empty stage direction.', 'empty-direction');
    else if (!plain) kind = 'hold';
    const duration = info.duration ?? (timing ? TIMING_WORDS[timing] : null);
    /** @type {Direction} */
    const d = { type: 'direction', id: `d${++seq.d}`, internal, category, text: plain, timing: kind, duration, enters: info.enters, exits: info.exits, refs: info.refs, from: at, to: close >= 0 ? close + 1 : cTo };
    return d;
  };

  /** `{ … }`: one part of a speech, sent to the voice as written apart from the format's own marks. */
  const segment = (at) => {
    let k = at + 1;
    let close = -1;
    const inner = [];
    let overlapPos = -1;
    while (k < n) {
      const ch = t[k];
      if (ch === '}') {
        close = k;
        break;
      }
      if (ch === '\n' && blankAfter(k)) break;
      if (ch === '{') {
        problem('error', k, k + 1, 'A speech cannot hold another { }. Close it with } first.', 'nested-brace');
      } else if (ch === '[') {
        let m = k + 1;
        while (m < n && t[m] !== ']' && t[m] !== '}' && t[m] !== '[' && !(t[m] === '\n' && blankAfter(m))) m++;
        if (t[m] === ']') {
          inner.push({ from: k, to: m + 1, type: 'voice' });
          if (!t.slice(k + 1, m).trim()) problem('error', k, m + 1, 'Empty voice tag [ ].', 'empty-voice');
          k = m + 1;
          continue;
        }
        problem('error', k, k + 1, 'This voice tag has no closing ].', 'unclosed-voice');
      } else if (ch === '/' && t[k + 1] === '/') {
        inner.push({ from: k, to: k + 2, type: 'overlap' });
        if (overlapPos >= 0) problem('error', k, k + 2, 'Mark the point where the next speaker cuts in (//) once per part.', 'overlap-twice');
        else overlapPos = k;
        k += 2;
        continue;
      }
      k++;
    }
    const cTo = close >= 0 ? close : k;
    if (close < 0) problem('error', at, at + 1, 'This speech has no closing }.', 'unclosed-brace');
    const raw = t.slice(at + 1, cTo);
    const cut = /--\s*$/.exec(raw);
    if (cut) inner.push({ from: at + 1 + cut.index, to: at + 3 + cut.index, type: 'cut' });
    tok(at, at + 1, 'brace');
    fill(at + 1, cTo, 'speech', inner);
    if (close >= 0) tok(close, close + 1, 'brace');
    // The words as heard: voice tags, paired `<tag>`s and phoneme spellings are direction for the voice, not words.
    const spokenOf = (s) => collapse(s.replace(/<\|phoneme_start\|>[\s\S]*?<\|phoneme_end\|>/g, ' ').replace(/<\/?[A-Za-z]+>|<\|[^|>]*\|>/g, ' ').replace(/\[[^\]]*\]/g, ' ').replace(/\/\//g, ' '));
    const text = spokenOf(raw);
    const words = wordCount(text);
    if (!words) problem('error', at, close >= 0 ? close + 1 : cTo, 'This speech has no words to say.', 'no-words');
    const overlapAt = overlapPos >= 0 ? Math.min(1, Math.max(0, spokenOf(t.slice(at + 1, overlapPos)).length / Math.max(1, text.length))) : null;
    /** @type {Line} */
    const line = { type: 'line', id: `l${++seq.l}`, text, voice: collapse(raw.replace(/\/\//g, ' ')).replace(/\s*--$/, '—'), words, cut: Boolean(cut), overlapAt: overlapAt === null ? null : round(overlapAt), from: at, to: close >= 0 ? close + 1 : cTo };
    return line;
  };

  /** `@Name(wryly){…}[…]{…}`: one speech of one character. */
  const speech = (at) => {
    let k = at + 1;
    while (k < n && !'({[\n'.includes(t[k])) k++;
    const rawName = t.slice(at + 1, k);
    const name = rawName.trim();
    const nameTo = at + 1 + rawName.trimEnd().length;
    tok(at, nameTo, 'name');
    /** @type {Speech} */
    const ev = { type: 'speech', id: `sp${++seq.sp}`, character: name, key: nameKey(name), wryly: null, refs: [], group: null, parts: [], from: at, to: nameTo };
    if (!name) problem('error', at, at + 1, 'Write the character’s name right after @.', 'no-name');
    else if (!NAME_RE.test(name) || name.length > NAME_MAX) problem('error', at, nameTo, `“${name}” is not a usable character name: letters, digits, spaces and ' . _ - only, starting with a letter, at most ${NAME_MAX} characters.`, 'bad-name');
    else {
      const c = castByKey.get(ev.key);
      if (!c) problem('error', at, nameTo, `@${name} is not in CAST. Add “@${name}: description” to CAST.`, 'unknown-character');
      else {
        ev.character = c.name;
        if (c.name !== name) problem('warning', at, nameTo, `CAST spells it “${c.name}”.`, 'name-spelling');
      }
    }
    if (t[k] === '(') {
      const le = lineEndAt(k);
      const close = t.indexOf(')', k);
      if (close < 0 || close > le) {
        problem('error', k, k + 1, 'This wryly has no closing ) on its line.', 'unclosed-paren');
        tok(k, le, 'wryly');
        k = le;
      } else {
        tok(k, k + 1, 'wryly');
        const info = inline(k + 1, close, 'wryly', { presence: false, durations: false });
        tok(close, close + 1, 'wryly');
        ev.wryly = collapse(t.slice(k + 1, close)) || null;
        ev.refs = info.refs;
        if (!ev.wryly) problem('warning', k, close + 1, 'Empty wryly ( ).', 'empty-wryly');
        else if (DELIVERY.has(ev.wryly.toLowerCase())) problem('info', k, close + 1, `The voice never hears a wryly. Put delivery inside the speech: {[${ev.wryly.toLowerCase()}] …}.`, 'delivery-in-wryly');
        k = close + 1;
      }
    }
    let p = skipWs(k);
    if (t[p] !== '{') {
      problem('error', at, Math.max(nameTo, k), 'A speech needs its words in { } right after the name and its wryly.', 'speech-without-words');
      ev.to = k;
      return ev;
    }
    for (;;) {
      const seg = segment(p);
      ev.parts.push(seg);
      let e = seg.to;
      let next = -1;
      for (;;) {
        const q = skipSpaces(e);
        if (t[q] === '[') {
          const d = direction(q, true);
          ev.parts.push(d);
          e = d.to;
          continue;
        }
        if (t[q] === '{') next = q;
        else if (t[q] === '\n') {
          const r = skipSpaces(q + 1);
          if (t[r] === '{') next = r;
        }
        break;
      }
      ev.to = e;
      if (next < 0) return ev;
      p = next;
    }
  };

  /** One or more speeches joined by & on one line: spoken at the same time. */
  const speechStatement = (at, continuing) => {
    const evs = [speech(at)];
    let e = evs[0].to;
    for (;;) {
      const q = skipSpaces(e);
      if (t[q] !== '&') break;
      tok(q, q + 1, 'amp');
      const r = skipSpaces(q + 1);
      if (t[r] !== '@') {
        problem('error', q, q + 1, 'After & comes the next speaker’s @Name{…}.', 'amp-without-speech');
        e = q + 1;
        break;
      }
      const ev = speech(r);
      evs.push(ev);
      e = ev.to;
    }
    if (evs.length > 1 || continuing) {
      const g = continuing ? (continuing.group ??= `g${++seq.g}`) : `g${++seq.g}`;
      for (const ev of evs) ev.group = g;
    }
    for (const ev of evs) pushEvent(ev);
    return e;
  };

  const transition = (at) => {
    const le = lineEndAt(at);
    const close = t.indexOf(')', at);
    if (close < 0 || close > le) {
      problem('error', at, le, 'A transition is written on its own line in ( ), for example (BLACKOUT).', 'unclosed-transition');
      return le;
    }
    const content = t.slice(at + 1, close);
    const m = /^\s*([A-Z][A-Z ]*[A-Z])\s*(~(\d+(?:\.\d+)?)s)?\s*$/.exec(content);
    if (!m || !Object.hasOwn(TRANSITIONS, m[1].replace(/\s+/g, ' '))) {
      const lower = /[a-z]/.test(content);
      problem(
        'error',
        at,
        close + 1,
        lower ? 'A ( ) on its own line is a transition such as (BLACKOUT). A wryly goes right after @Name, before the speech.' : `Unknown transition. Use one of: ${Object.keys(TRANSITIONS).map((x) => `(${x})`).join(', ')}.`,
        'unknown-transition',
      );
      tok(at, close + 1, 'transition');
      return close + 1;
    }
    const name = m[1].replace(/\s+/g, ' ');
    const v = m[3] === undefined ? null : Number(m[3]);
    if (m[2]) {
      const df = at + 1 + content.indexOf(m[2]);
      tok(at, df, 'transition');
      tok(df, df + m[2].length, 'timing');
      tok(df + m[2].length, close + 1, 'transition');
      if (!(v > 0 && v <= MAX_DURATION_S)) problem('error', df, df + m[2].length, `A duration is more than 0 and at most ${MAX_DURATION_S} seconds.`, 'duration-range');
      if (ENDINGS.has(name)) problem('warning', df, df + m[2].length, `(${name}) takes no time; give the duration to the transition before it.`, 'duration-on-ending');
    } else tok(at, close + 1, 'transition');
    /** @type {Transition} */
    const tr = { type: 'transition', id: `t${++seq.t}`, name, duration: ENDINGS.has(name) ? 0 : v !== null && v > 0 && v <= MAX_DURATION_S ? v : TRANSITIONS[name], from: at, to: close + 1 };
    pushEvent(tr);
    if (ENDINGS.has(name) && scene) {
      if (scene.ended) problem('warning', at, close + 1, `This scene already ended with (${scene.ended}).`, 'ended-twice');
      else scene.ended = name;
      if (name === 'END OF ACT' && !scene.act) problem('warning', at, close + 1, 'This play has no ACT: end the scene with (END OF SCENE), and the play with (END OF PLAY).', 'no-act');
    }
    if (name === 'END OF PLAY' && endOfPlayAt < 0) endOfPlayAt = at;
    return close + 1;
  };

  /** The end of a keyword's paragraph: up to a blank line or the next statement. */
  const paragraphEnd = (le) => {
    let end = le;
    while (end < n) {
      const ns = end + 1;
      const ne = lineEndAt(ns);
      const b = t.slice(ns, ne).replace(/\r$/, '');
      if (!b.trim() || startsStatement(b.trimStart())) break;
      end = ne;
    }
    return end;
  };

  const castBlock = (s, le, body) => {
    const after = body.slice('CAST:'.length);
    tok(s, s + 5, 'keyword');
    if (after.trim()) problem('error', s + 5, le, 'CAST: stands alone on its line; the characters follow, one per line, as @Name: description.', 'cast-inline');
    if (inBody()) problem('error', s, s + 5, 'CAST belongs before the first ACT or SCENE.', 'cast-in-body');
    if (play.cast.length) problem('error', s, s + 5, 'There is one CAST list.', 'cast-twice');
    let lastEnd = le;
    let last = null;
    let j = le + 1;
    while (j < n) {
      const je = lineEndAt(j);
      const raw = t.slice(j, je).replace(/\r$/, '');
      if (!raw.trim()) break;
      const s2 = j + raw.length - raw.trimStart().length;
      const b = raw.trimStart();
      if (b.startsWith('//')) {
        tok(s2, s2 + b.length, 'comment');
      } else if (b.startsWith('@')) {
        const m = /^@([^:\n{}()[\]]*?)[ \t]*:/.exec(b);
        if (!m) {
          if (/[{(]/.test(b)) {
            problem('error', s2, s2 + b.length, 'End the CAST list with a blank line before the play begins.', 'cast-not-closed');
            break;
          }
          problem('error', s2, s2 + b.length, 'A cast line is @Name: description.', 'cast-line');
        } else {
          const name = m[1].trim();
          const nameTo = s2 + 1 + m[1].trimEnd().length;
          tok(s2, nameTo, 'cast-name');
          tok(s2 + m[0].length - 1, s2 + m[0].length, 'keyword');
          tok(s2 + m[0].length, s2 + b.length, 'cast-desc');
          const description = collapse(b.slice(m[0].length));
          const key = nameKey(name);
          if (!name || !NAME_RE.test(name) || name.length > NAME_MAX) problem('error', s2, nameTo, `“${name}” is not a usable character name: letters, digits, spaces and ' . _ - only, starting with a letter, at most ${NAME_MAX} characters.`, 'bad-name');
          else if (castByKey.has(key)) problem('error', s2, nameTo, `${name} is already in CAST.`, 'cast-duplicate');
          else {
            last = { name, key, description, from: s2, to: je };
            play.cast.push(last);
            castByKey.set(key, last);
          }
        }
      } else if (startsStatement(b)) {
        problem('warning', s2, s2 + b.length, 'End the CAST list with a blank line.', 'cast-not-closed');
        break;
      } else if (last) {
        last.description = collapse(`${last.description} ${b}`);
        last.to = je;
        tok(s2, s2 + b.length, 'cast-desc');
      } else problem('error', s2, s2 + b.length, 'A cast line is @Name: description.', 'cast-line');
      lastEnd = je;
      j = je + 1;
    }
    if (!play.cast.length) problem('warning', s, s + 5, 'CAST lists every character, one per line: @Name: description.', 'cast-empty');
    return lastEnd;
  };

  const keywordStatement = (s, le, body) => {
    const key = KEYWORD_RE.exec(body)[1];
    if (key === 'CAST') return castBlock(s, le, body);
    const keyEnd = s + key.length + 1;
    tok(s, keyEnd, 'keyword');
    const end = paragraphEnd(le);
    const where = { from: s, to: keyEnd };
    const once = (have, what) => {
      if (have !== null) problem('error', where.from, where.to, `${what} is given once.`, 'keyword-twice');
    };
    const empty = () => problem('error', where.from, where.to, `${key}: needs a value.`, 'keyword-empty');
    if (key === 'SETTING' || key === 'AT RISE' || (key === 'TIME' && inBody())) {
      if (!scene) {
        problem('error', s, keyEnd, `${key}: belongs to a scene: write it right after SCENE.`, 'keyword-outside-scene');
        tok(keyEnd, end, 'setting');
        return end;
      }
      if (scene.events.length) problem('warning', s, keyEnd, `${key}: comes before the scene's first speech or direction.`, 'keyword-late');
      const info = inline(keyEnd, end, key === 'TIME' ? 'meta' : 'setting', { presence: key === 'AT RISE', durations: key === 'AT RISE' });
      const value = collapse(t.slice(keyEnd, end).replace(key === 'AT RISE' ? DURATION_ALL_RE : /$^/, ' '));
      if (!value) empty();
      if (key === 'SETTING') {
        once(scene.setting, 'SETTING');
        scene.setting = value || null;
        if (scene.atRise !== null) problem('warning', s, keyEnd, 'SETTING comes before AT RISE.', 'setting-order');
      } else if (key === 'AT RISE') {
        once(scene.atRise, 'AT RISE');
        scene.atRise = value || null;
        scene.atRiseDuration = info.duration;
        scene.enters.push(...info.enters);
        if (info.exits.length) problem('warning', s, keyEnd, 'Nobody exits at rise: AT RISE names who is on stage (+@Name).', 'exit-at-rise');
      } else {
        once(scene.time, 'TIME');
        scene.time = value || null;
      }
      return end;
    }
    if (inBody()) problem('error', s, keyEnd, `${key}: belongs before the first ACT or SCENE.`, 'keyword-in-body');
    inline(keyEnd, end, 'meta', { presence: false, durations: false });
    const value = collapse(t.slice(keyEnd, end)) || null;
    if (!value) empty();
    const field = { TITLE: 'title', SUBTITLE: 'subtitle', BY: 'by', PLACE: 'place', TIME: 'time' }[key];
    once(play[field], key);
    play[field] = value;
    return end;
  };

  const headingStatement = (s, le, body) => {
    const m = HEADING_PARTS_RE.exec(body);
    const kind = body.startsWith('ACT') ? 'ACT' : 'SCENE';
    const label = m?.[2]?.trim() ?? '';
    const title = m?.[3]?.trim() || null;
    tok(s, s + kind.length, 'keyword');
    tok(s + kind.length, s + body.length, 'heading');
    if (!label) problem('error', s, s + body.length, `${kind} needs a number or name, for example ${kind === 'ACT' ? 'ACT I' : 'SCENE 1'}.`, 'heading-label');
    closeScene();
    if (kind === 'ACT') {
      if (play.scenes.length && !act) problem('error', s, s + body.length, 'Once a play has acts, every scene belongs to one: put ACT before the first SCENE.', 'act-after-scene');
      act = { label: label || String(play.acts.length + 1), title, from: s };
      play.acts.push(act);
      scene = null;
    } else {
      scene = newScene(label || String(play.scenes.length + 1), title, s, false);
    }
    return s + body.length;
  };

  // ---------------------------------------------------------------- the main loop

  let i = 0;
  while (i < n) {
    const le = lineEndAt(i);
    const line = t.slice(i, le).replace(/\r$/, '');
    const s = i + line.length - line.trimStart().length;
    const body = line.trimStart();
    if (!body) {
      i = le + 1;
      continue;
    }
    let end;
    if (body.startsWith('//')) {
      tok(s, s + body.length, 'comment');
      i = le + 1;
      continue;
    } else if (body[0] === '@') end = speechStatement(s, null);
    else if (body[0] === '&') {
      tok(s, s + 1, 'amp');
      const r = skipSpaces(s + 1);
      if (lastEvent?.type !== 'speech' || t[r] !== '@') {
        problem('error', s, s + 1, 'A line starting with & joins a speech to the one before it: & @Name{…}.', 'amp-without-speech');
        end = s + 1;
      } else end = speechStatement(r, lastEvent);
    } else if (body[0] === '[') {
      const d = direction(s, false);
      pushEvent(d);
      end = d.to;
    } else if (body[0] === '(') end = transition(s);
    else if (body[0] === '{') {
      problem('error', s, s + 1, 'Words in { } belong to a speech: start it with @Name.', 'orphan-speech');
      end = segment(s).to;
    } else if (KEYWORD_RE.test(body)) end = keywordStatement(s, le, body);
    else if (HEADING_RE.test(body)) end = headingStatement(s, le, body);
    else {
      problem(
        'error',
        s,
        s + body.length,
        body.startsWith('#') ? 'Markdown headings are not part of a stage play. Use ACT or SCENE, or // for a note.' : 'This line belongs to no statement. Speech is @Name{…}, a stage direction is […], a note starts with //.',
        'stray-text',
      );
      end = s + body.length;
    }
    // What follows a statement on its line: nothing, or a note.
    const re = lineEndAt(end);
    const rest = t.slice(end, re).replace(/\r$/, '');
    if (rest.trim()) {
      const rs = end + rest.length - rest.trimStart().length;
      if (rest.trimStart().startsWith('//')) tok(rs, rs + rest.trim().length, 'comment');
      else problem('error', rs, rs + rest.trim().length, 'Unexpected text after the statement. Start a new line for the next one.', 'trailing-text');
    }
    i = re + 1;
  }
  closeScene();

  // ---------------------------------------------------------------- checks over the whole play

  const hasContent = play.scenes.length > 0 || play.cast.length > 0;
  if (hasContent && play.title === null) problem('warning', 0, lineEndAt(0), 'Give the play a TITLE: at the top.', 'no-title');
  if (play.scenes.length && endOfPlayAt < 0) {
    const lastScene = play.scenes[play.scenes.length - 1];
    problem('warning', lastScene.from, lineEndAt(lastScene.from), 'End the play with (END OF PLAY).', 'no-end');
  }
  const spoken = new Set();
  const mentioned = new Set();
  for (const sc of play.scenes) {
    if (!sc.implicit && sc.setting === null) problem('warning', sc.from, lineEndAt(sc.from), 'Describe the stage in SETTING: right after SCENE.', 'no-setting');
    if (!sc.implicit && sc.atRise === null) problem('warning', sc.from, lineEndAt(sc.from), 'Say who is on stage and what is happening in AT RISE: after SETTING.', 'no-at-rise');
    const on = new Set(sc.enters);
    for (const name of sc.enters) mentioned.add(name);
    const presence = (d) => {
      for (const name of d.enters) {
        mentioned.add(name);
        if (on.has(name)) problem('warning', d.from, d.to, `${name} is already on stage.`, 'already-on');
        on.add(name);
      }
      for (const name of d.exits) {
        mentioned.add(name);
        if (!on.has(name)) problem('warning', d.from, d.to, `${name} is not on stage.`, 'not-on');
        on.delete(name);
      }
      for (const name of d.refs) mentioned.add(name);
    };
    let group = null;
    let groupNames = new Set();
    for (const ev of sc.events) {
      if (ev.type === 'direction') presence(ev);
      if (ev.type !== 'speech') {
        group = null;
        continue;
      }
      if (ev.group !== group) {
        group = ev.group;
        groupNames = new Set();
      }
      if (ev.group) {
        if (groupNames.has(ev.key)) problem('error', ev.from, ev.to, `${ev.character} cannot speak twice at once.`, 'twice-at-once');
        groupNames.add(ev.key);
      }
      spoken.add(ev.character);
      for (const name of ev.refs) mentioned.add(name);
      if (castByKey.has(ev.key) && !on.has(ev.character) && !isOffstage(ev.wryly)) {
        problem('warning', ev.from, ev.from + 1 + ev.character.length, `${ev.character} speaks without being on stage: bring them on with +@${ev.character} (in AT RISE or a direction), or mark the line (off).`, 'not-on-stage');
      }
      for (const part of ev.parts) if (part.type === 'direction') presence(part);
    }
  }
  for (const c of play.cast) {
    if (!spoken.has(c.name) && !mentioned.has(c.name)) problem('warning', c.from, c.from + 1 + c.name.length, `${c.name} never appears in the play.`, 'cast-unused');
    if (!c.description) problem('warning', c.from, c.to, `Describe ${c.name}: who they are, how they look and move, how they sound.`, 'cast-no-description');
  }

  tokens.sort((a, b) => a.from - b.from || a.to - b.to);
  problems.sort((a, b) => a.from - b.from || SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
  return { play, tokens, problems };
}

/** Every name a cast line declares, before the play's first ACT or SCENE, longest first. */
function prescanCast(t) {
  const first = t.search(/^[ \t]*(ACT|SCENE)(?=[ \t:]|$)/m);
  const head = first < 0 ? t : t.slice(0, first);
  const names = new Set();
  for (const m of head.matchAll(/^[ \t]*@([^:\n{}()[\]]+?)[ \t]*:/gm)) {
    const name = m[1].trim();
    if (name) names.add(name);
  }
  return [...names].sort((a, b) => b.length - a.length);
}

/** Counts by severity. */
export function summary(problems) {
  const out = { errors: 0, warnings: 0, infos: 0 };
  for (const p of problems) out[p.severity === 'error' ? 'errors' : p.severity === 'warning' ? 'warnings' : 'infos']++;
  return out;
}

/** A number in [0, 1) that depends only on `key`: the same play always gets the same gaps. */
function unit(key) {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return (h >>> 0) / 4294967296;
}

/**
 * The silence between the end of `prev` and the start of `next` when the script writes nothing
 * between them: short and slightly uneven, as in conversation (see GAPS). Both are spoken lines
 * with the character who says them; the result depends only on the two lines, so the page, the
 * voices job and Studio all lay a play out the same way.
 * @param {{id: string, text: string, words: number, who: string}} prev
 * @param {{id: string, text: string, words: number, who: string}} next
 */
export function gapBetween(prev, next) {
  const end = prev.text.replace(/[\s"”’'-]+$/, '');
  let gap;
  if (prev.who === next.who) gap = GAPS.sameSpeaker;
  else if (/(…|\.\.\.)$/.test(end)) gap = GAPS.afterTrailingOff;
  else {
    gap = end.endsWith('?') ? GAPS.afterQuestion : GAPS.reply;
    if (prev.words >= GAP_LONG_WORDS) gap += GAPS.afterLongSpeech;
    if (next.words <= GAP_SHORT_WORDS) gap += GAPS.beforeShortReply;
  }
  gap += (unit(`${prev.id}>${next.id}`) * 2 - 1) * GAPS.vary;
  return round(Math.min(GAPS.max, Math.max(GAPS.min, gap)));
}

/** A line's spoken length before its voice exists. */
export const estimateLine = (line) => Math.max(0.5, (line.words * 60) / WORDS_PER_MINUTE);

/**
 * When everything happens, in seconds from the start of the play. `duration(line)` gives a spoken
 * line's real length (the generated voice); a line it has no answer for is estimated from its words.
 *
 * The rules (also in the format document): a line follows the line before it after the gap people
 * leave in conversation (gapBetween); a line whose predecessor ended with -- (cut off) follows at
 * once; a line whose predecessor holds // starts at that point of it; directions, transitions and a
 * scene's opening hold the stage for their duration, which replaces the gap (never shorter than
 * it); speeches joined by & start together.
 * @param {Play} play
 * @param {{duration?: (line: Line) => number | null | undefined}} [o]
 */
export function timeline(play, o = {}) {
  const lineDur = (l) => {
    const d = o.duration?.(l);
    return Number.isFinite(d) && d > 0 ? d : estimateLine(l);
  };
  /** @type {Map<string, {start: number, end: number}>} */
  const at = new Map();
  const scenes = [];
  const state = { free: 0, last: null, held: false };
  const spoken = (line, who) => ({ id: line.id, text: line.text, words: line.words, who });
  /** When `line`, said by `who`, starts after what `st` holds. */
  const lineStart = (st, line, who) => {
    if (!st.last) return st.free;
    const gap = gapBetween(st.last.line, spoken(line, who));
    if (st.held) return Math.max(st.free, st.last.end + gap);
    if (st.last.overlapAt !== null) return st.last.start + st.last.dur * st.last.overlapAt;
    if (st.last.cut) return st.last.end;
    return st.last.end + gap;
  };
  const placeLine = (st, line, who, start) => {
    const d = lineDur(line);
    at.set(line.id, { start: round(start), end: round(start + d) });
    st.last = { start, end: start + d, dur: d, cut: line.cut, overlapAt: line.overlapAt, line: spoken(line, who) };
    st.free = Math.max(st.free, start + d);
    st.held = false;
  };
  const placeHold = (st, id, duration) => {
    const d = duration ?? 0;
    at.set(id, { start: round(st.free), end: round(st.free + d) });
    st.free += d;
    if (d > 0) st.held = true;
  };
  const placeSpeech = (st, ev, start) => {
    let first = true;
    for (const p of ev.parts) {
      if (p.type === 'line') {
        placeLine(st, p, ev.key, first ? start : lineStart(st, p, ev.key));
        first = false;
      } else placeHold(st, p.id, p.duration);
    }
    const spans = ev.parts.map((p) => at.get(p.id));
    at.set(ev.id, spans.length ? { start: Math.min(...spans.map((x) => x.start)), end: Math.max(...spans.map((x) => x.end)) } : { start: round(start), end: round(start) });
  };
  for (const sc of play.scenes) {
    const start = state.free;
    placeHold(state, `open:${sc.id}`, sc.atRiseDuration ?? OPENING_HOLD_S);
    for (let k = 0; k < sc.events.length; k++) {
      const ev = sc.events[k];
      if (ev.type !== 'speech') {
        placeHold(state, ev.id, ev.duration);
        continue;
      }
      const opens = ev.parts.find((p) => p.type === 'line');
      // A speech with nothing to say (an error the checks report) takes no time of its own.
      const startOf = (st) => (opens ? lineStart(st, opens, ev.key) : st.free);
      if (!ev.group) {
        placeSpeech(state, ev, startOf(state));
        continue;
      }
      // A group: every member starts when the first would, and the play goes on from the last to end.
      const members = [];
      while (k < sc.events.length && sc.events[k].type === 'speech' && sc.events[k].group === ev.group) members.push(sc.events[k++]);
      k--;
      const groupStart = startOf(state);
      let latest = null;
      for (const m of members) {
        const st = { free: groupStart, last: null, held: false };
        placeSpeech(st, m, groupStart);
        if (!latest || (st.last && (!latest.last || st.last.end > latest.last.end))) latest = st;
      }
      state.free = Math.max(state.free, latest.free);
      state.last = latest.last ?? state.last;
      state.held = false;
    }
    scenes.push({ id: sc.id, start: round(start), end: round(state.free) });
  }
  return { at, scenes, total: round(state.free) };
}

/** What each character says, in order: what voice generation sends, one request per line. */
export function voiceLines(play) {
  const out = [];
  for (const sc of play.scenes) {
    for (const ev of sc.events) {
      if (ev.type !== 'speech') continue;
      for (const p of ev.parts) if (p.type === 'line' && p.words) out.push({ id: p.id, speech: ev.id, scene: sc.id, character: ev.character, key: ev.key, wryly: ev.wryly, text: p.voice, words: p.words });
    }
  }
  return out;
}

/** The cast with what each does in the play, plus anyone who speaks without being in it. */
export function characters(play) {
  const by = new Map(play.cast.map((c) => [c.key, { name: c.name, key: c.key, description: c.description, inCast: true, lines: 0, words: 0 }]));
  for (const l of voiceLines(play)) {
    if (!by.has(l.key)) by.set(l.key, { name: l.character, key: l.key, description: '', inCast: false, lines: 0, words: 0 });
    const c = by.get(l.key);
    c.lines++;
    c.words += l.words;
  }
  return [...by.values()];
}

/**
 * The play as the rest of Ensemble reads it: the structure, every event with its time, and the
 * cast. This is the stage.json carried from Scribe to Rekord and on to Studio.
 * @param {Play} play
 * @param {ReturnType<typeof timeline>} times
 */
export function stageJson(play, times) {
  const span = (id) => times.at.get(id) ?? { start: 0, end: 0 };
  const partOut = (p) =>
    p.type === 'line'
      ? { kind: 'line', id: p.id, text: p.text, voice: p.voice, cut: p.cut, overlapAt: p.overlapAt, ...span(p.id) }
      : { kind: 'direction', id: p.id, category: p.category, text: p.text, timing: p.timing, duration: p.duration, enters: p.enters, exits: p.exits, refs: p.refs, ...span(p.id) };
  const counts = new Map(characters(play).map((c) => [c.key, c]));
  return {
    format: 'ensemble-stageplay',
    version: FORMAT_VERSION,
    title: play.title,
    subtitle: play.subtitle,
    by: play.by,
    place: play.place,
    time: play.time,
    cast: play.cast.map((c) => ({ name: c.name, key: c.key, description: c.description, lines: counts.get(c.key)?.lines ?? 0 })),
    acts: play.acts.map((a) => ({ label: a.label, title: a.title })),
    scenes: play.scenes.map((sc) => {
      const s = times.scenes.find((x) => x.id === sc.id) ?? { start: 0, end: 0 };
      return {
        id: sc.id,
        act: sc.act,
        label: sc.label,
        title: sc.title,
        setting: sc.setting,
        atRise: sc.atRise,
        time: sc.time,
        onStageAtRise: sc.enters,
        start: s.start,
        end: s.end,
        events: sc.events.map((ev) =>
          ev.type === 'speech'
            ? { kind: 'speech', id: ev.id, character: ev.character, key: ev.key, wryly: ev.wryly, refs: ev.refs, group: ev.group, ...span(ev.id), parts: ev.parts.map(partOut) }
            : ev.type === 'direction'
              ? partOut(ev)
              : { kind: 'transition', id: ev.id, name: ev.name, duration: ev.duration, ...span(ev.id) },
        ),
      };
    }),
    duration: times.total,
  };
}

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * The text as HTML for the layer under the editor: every token in a span of class `sp-<type>`,
 * and every stretch a problem covers also `sp-error`, `sp-warning` or `sp-info`. The text itself is
 * unchanged, so the layer lines up with a textarea that has the same font, size and wrapping. A text
 * ending in a newline gets a space after it, so the layer has the textarea's last empty line too.
 */
export function toHtml(text, tokens, problems = []) {
  const n = text.length;
  const drawn = problems.slice(0, DRAWN_PROBLEMS);
  const cuts = new Set([0, n]);
  for (const x of tokens) cuts.add(x.from).add(x.to);
  for (const p of drawn) cuts.add(Math.min(n, p.from)).add(Math.min(n, p.to));
  const points = [...cuts].filter((v) => v >= 0 && v <= n).sort((a, b) => a - b);
  const byStart = [...drawn].sort((x, y) => x.from - y.from);
  let ti = 0;
  let pi = 0;
  let active = [];
  let html = '';
  for (let k = 0; k + 1 < points.length; k++) {
    const a = points[k];
    const b = points[k + 1];
    while (ti < tokens.length && tokens[ti].to <= a) ti++;
    const token = ti < tokens.length && tokens[ti].from <= a ? tokens[ti] : null;
    while (pi < byStart.length && byStart[pi].from <= a) active.push(byStart[pi++]);
    active = active.filter((p) => p.to > a);
    let sev = null;
    for (const p of active) if (!sev || SEVERITY_RANK[p.severity] > SEVERITY_RANK[sev]) sev = p.severity;
    const cls = [token ? `sp-${token.type}` : null, sev ? `sp-${sev}` : null].filter(Boolean).join(' ');
    const chunk = escapeHtml(text.slice(a, b));
    html += cls ? `<span class="${cls}">${chunk}</span>` : chunk;
  }
  return text.endsWith('\n') ? `${html} ` : html;
}
