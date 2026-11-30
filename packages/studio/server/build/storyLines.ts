// Who says what in a story scene. A story scene's design splits the narration of its beat into
// lines, each spoken by a cast member or by the narrator; the scene's code makes the speaker's
// mouth move for exactly those words (s.say(actor, 'the words')). This module resolves the lines
// against the beat's words, and checks scenes against the lines of their design: a line the scene
// never has anyone say would play over a closed mouth, which no type check and no render sees.
import fs from 'node:fs';
import path from 'node:path';
import {NARRATOR, type StoryLine} from '../../shared/stacks';
import type {SceneId} from '../../shared/types';
import type {Diagnostic} from '../check';
import {log} from '../log';
import {sayCalls} from './cues';
import {parseSceneHeader} from './scaffold';
import {cueTokens, narrationTokens} from './text';

export type LineSpan = {who: string; from: number; to: number};
export type LinesResult = {ok: true; spans: LineSpan[]} | {ok: false; error: string; at: number};

const short = (text: string) => (text.length > 60 ? `${text.slice(0, 60)}…` : text);

/**
 * Word ranges [from, to) of each line inside the beat, or why the lines do not partition it:
 * in order and without gaps, the words of the lines must be the words of the beat, compared as
 * the voice timings spell them (lower case, no punctuation, hyphenated words split). `at` is the
 * index of the first beat word the lines do not account for. `where` only labels the log line.
 */
export const resolveLines = (lines: StoryLine[], beatWords: string[], where: {sceneId?: SceneId; beat?: number} = {}): LinesResult => {
  const fail = (error: string, at: number, expected: string | null, got: string | null): LinesResult => {
    log('warn', 'build:lines', 'design lines do not match the narration', {...where, at, expected, got, error});
    return {ok: false, error, at};
  };
  if (!Array.isArray(lines) || !lines.length) return fail('the design has no lines: split the narration of the beat into lines, each with who says it', 0, beatWords[0] ?? null, null);
  const spans: LineSpan[] = [];
  let at = 0;
  for (const [i, line] of lines.entries()) {
    const n = i + 1;
    const who = typeof line?.who === 'string' ? line.who.trim() : '';
    if (!who) return fail(`line ${n} does not say who speaks it (a cast id, or "${NARRATOR}")`, at, beatWords[at] ?? null, null);
    const words = typeof line?.text === 'string' ? narrationTokens(line.text) : [];
    if (!words.length) return fail(`line ${n} (${who}) has no words`, at, beatWords[at] ?? null, null);
    for (const [k, w] of words.entries()) {
      const want = beatWords[at + k];
      if (want === undefined) return fail(`line ${n} (${who}) goes on past the end of the narration: "${w}" is word ${k + 1} of the line, and the beat has only ${beatWords.length} words`, beatWords.length, null, w);
      if (want !== w) return fail(`line ${n} (${who}): word ${k + 1} is "${w}" where the narration has "${want}" (the lines are the narration verbatim, in order, with nothing left out)`, at + k, want, w);
    }
    spans.push({who, from: at, to: at + words.length});
    at += words.length;
  }
  if (at < beatWords.length) return fail(`the lines stop after ${at} of the beat's ${beatWords.length} words; the narration goes on with "${beatWords.slice(at, at + 4).join(' ')}"`, at, beatWords[at], null);
  return {ok: true, spans};
};

// `const a = s.actor('trader', …)`: which actor a variable holds, read off the direction as written.
const ACTOR_DECL = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*[A-Za-z_$][\w$.]*\.actor\(\s*(['"`])((?:\\.|(?!\2)[^\\])*)\2/g;

/**
 * Diagnostics `story/lines` for story scenes whose spoken stretches miss a line of their design:
 * a line of a cast member that no `say` of the scene speaks, or that the scene gives to another
 * actor (where the scene names its actors plainly enough to tell). Lines of the narrator need no
 * call. `linesOf`: the lines of a scene's design, null when it has none. Scenes of other stacks
 * and scenes without lines are not looked at.
 */
export const checkStoryLines = (dir: string, sceneIds: SceneId[], linesOf: (sceneId: SceneId) => StoryLine[] | null): Diagnostic[] => {
  const out: Diagnostic[] = [];
  for (const id of sceneIds) {
    const rel = `scenes/${id}.tsx`;
    let src: string;
    try {
      src = fs.readFileSync(path.join(dir, rel), 'utf8');
    } catch (e) {
      log('warn', 'build:lines', 'scene file unreadable for the lines check', {dir, sceneId: id}, e);
      continue;
    }
    const header = parseSceneHeader(src);
    if (!header || header.stack !== 'story') continue; // the contract check reports the header
    const lines = linesOf(id);
    if (!lines?.length) continue;

    const actorOf = new Map([...src.matchAll(ACTOR_DECL)].map((m) => [m[1], m[3]]));
    // Each say is one stretch of speech: two lines with the same words need two calls.
    const says = sayCalls(src).map((s) => ({key: cueTokens(s.phrase).join(' '), speaker: actorOf.get(s.actor) ?? null, used: false}));
    let missing = 0;
    for (const line of lines) {
      if (line.who === NARRATOR) continue;
      const key = narrationTokens(line.text).join(' ');
      if (!key) continue;
      const mine = says.filter((s) => !s.used && s.key === key);
      // The right speaker first; then a call whose actor cannot be read off the source.
      const hit = mine.find((s) => s.speaker === line.who) ?? mine.find((s) => s.speaker === null);
      if (hit) {
        hit.used = true;
        continue;
      }
      missing++;
      const other = mine[0];
      if (other) {
        other.used = true;
        out.push({file: rel, line: 1, col: 1, sceneId: id, rule: 'story/lines', message: `story/lines: the design gives "${short(line.text)}" to ${line.who}, but the scene has ${other.speaker} say it; the actor's name is the cast id (s.actor('${line.who}', …))`});
      } else {
        out.push({file: rel, line: 1, col: 1, sceneId: id, rule: 'story/lines', message: `story/lines: the design gives "${short(line.text)}" to ${line.who}; add s.say(${line.who}, "${line.text}")`});
      }
    }
    log('debug', 'build:lines', 'story lines checked', {dir, sceneId: id, lines: lines.length, says: says.length, missing});
  }
  return out;
};
