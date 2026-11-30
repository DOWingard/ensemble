// Static check of literal cue phrases. A cue('…') whose words are not spoken in the scene's beat
// throws at render time (the scene shows an error card), which the type checker cannot see; this
// scan finds those calls in the source so they can be repaired before any render. In a story scene
// the phrase an actor says (s.say(actor, '…')) is looked up the same way and fails the same way,
// so it is checked the same way.
import fs from 'node:fs';
import path from 'node:path';
import type {Diagnostic} from '../check';
import type {VoiceTimings} from '../../shared/types';
import {log} from '../log';
import {parseSceneHeader} from './scaffold';
import {cueTokens, findRun} from './text';

const CUE_CALL = /\b(cue|at)\(\s*(['"`])((?:\\.|(?!\2)[^\\])*)\2/g;
// `.say(` + one argument without commas or parentheses (the actor) + `,` + a literal phrase.
const SAY_CALL = /\.say\(\s*([^,()]+?)\s*,\s*(['"`])((?:\\.|(?!\2)[^\\])*)\2/g;

/** A literal phrase a story scene has an actor say. `actor`: the first argument as written. */
export type SayCall = {actor: string; phrase: string; index: number};

/** Every `<stage>.say(<actor>, '<phrase>')` with a literal phrase in a scene's source, in source
 * order. A phrase built with `${…}` is known only at render time and is left out. */
export const sayCalls = (src: string): SayCall[] =>
  [...src.matchAll(SAY_CALL)].filter((m) => !(m[2] === '`' && m[3].includes('${'))).map((m) => ({actor: m[1], phrase: m[3], index: m.index ?? 0}));

/** Diagnostics for literal cue/at phrases in the given scene files that are not in their beat. */
export const checkCuePhrases = (dir: string, sceneIds: string[], timings: VoiceTimings): Diagnostic[] => {
  const out: Diagnostic[] = [];
  for (const id of sceneIds) {
    const rel = `scenes/${id}.tsx`;
    let src: string;
    try {
      src = fs.readFileSync(path.join(dir, rel), 'utf8');
    } catch (e) {
      log('warn', 'build:cues', 'scene file unreadable for cue check', {dir, sceneId: id}, e);
      continue;
    }
    const header = parseSceneHeader(src);
    if (!header) continue; // the contract check reports the header
    const beatWords = timings.words.filter((w) => w.beat === header.beat).map((w) => w.word);
    if (!beatWords.length) {
      out.push({file: rel, line: 1, col: 1, sceneId: id, message: `beat ${header.beat} does not exist (the recording has ${timings.beats.length} beats, 0–${timings.beats.length - 1})`});
      continue;
    }
    const lineStarts = [0];
    for (let i = 0; i < src.length; i++) if (src[i] === '\n') lineStarts.push(i + 1);
    const lineOf = (idx: number) => {
      let lo = 0;
      let hi = lineStarts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lineStarts[mid] <= idx) lo = mid;
        else hi = mid - 1;
      }
      return {line: lo + 1, col: idx - lineStarts[lo] + 1};
    };
    const beatText = timings.beats[header.beat]?.text ?? '';
    const notSpoken = (call: string, phrase: string) =>
      `${call}("${phrase}"): these words are not spoken in beat ${header.beat} ("${beatText.length > 90 ? beatText.slice(0, 90) + '…' : beatText}"); it would throw at render time. Copy consecutive words from \`studio.mjs words ${id}\`.`;
    for (const m of src.matchAll(CUE_CALL)) {
      const phrase = m[3];
      if (m[2] === '`' && phrase.includes('${')) continue; // computed phrase: only checked at render
      const tokens = cueTokens(phrase);
      if (findRun(beatWords, tokens) >= 0) continue;
      out.push({file: rel, ...lineOf(m.index ?? 0), sceneId: id, message: notSpoken(m[1], phrase)});
    }
    if (header.stack !== 'story') continue;
    for (const say of sayCalls(src)) {
      if (findRun(beatWords, cueTokens(say.phrase)) >= 0) continue;
      out.push({file: rel, ...lineOf(say.index + 1), sceneId: id, rule: 'story/say-in-beat', message: `story/say-in-beat: ${notSpoken('say', say.phrase)}`});
    }
  }
  return out;
};
