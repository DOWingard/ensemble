// The narration of a beat whose words changed, written from the new recording. It has to say what
// the recording says, word for word, so no agent writes it: words that were found again keep the
// spelling the narration already had, everything else is taken from the transcript. Pure and
// deterministic.
import {sanitizeNarration} from '../build/text';
import type {RevoiceDiff} from './diff';
import {isScale, spoken} from './tokens';

/** The punctuation that closes a word ("work," has a comma), or ''. */
const closing = (word: string): string => word.match(/[.,;:!?…]+$/)?.[0] ?? '';
const lettersOf = (word: string): string => word.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * A transcribed word as the narration writes it. The aligner reads the narration literally and
 * hears numbers as words, so a word it would hear otherwise than it reads ("$30", "70%", "25") is
 * written the way it is said ("thirty dollars"); every other word stays as transcribed, with its
 * capitals and punctuation.
 */
export const written = (raw: string): string => {
  const word = raw.trim();
  const said = spoken(word);
  const read = word
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9]/g, '');
  if (!said.length || (said.length === 1 && said[0] === read)) return word;
  return said.join(' ') + closing(word);
};

/**
 * New narration of one beat. Walks the alignment through the beat and writes, in order:
 *
 *  - the narration's own word (its spelling and capitals) where the word was found again, or
 *    where the transcript differs only because the transcription does and the audio is the same;
 *  - the transcript's word (see `written`) everywhere else;
 *  - nothing for hesitation sounds, the repeat of a stutter and words the transcription made up.
 *
 * A written word and a transcribed word are tied together when one stands for the other in the
 * alignment ("twenty-five" and "25", "$20" and "twenty" "dollars"); what is tied together is
 * written from one side only, the narration's when all of it was found again, so that no word is
 * written twice or half.
 */
export const narrationFor = (diff: Pick<RevoiceDiff, 'beats' | 'ops' | 'reference' | 'tokens' | 'drop' | 'stay'>, beat: number): string => {
  const b = diff.beats[beat];
  if (!b) return '';
  const {ops, reference, tokens, drop, stay} = diff;
  const [lo, hi] = b.range;

  // How many tokens each written word has, to know when all of them were found again.
  const size = new Map<number, number>();
  for (const pos of reference) if (pos.sw !== null) size.set(pos.sw, (size.get(pos.sw) ?? 0) + 1);

  const out: string[] = [];
  // "$30 million" is written "thirty million dollars": the unit waits here for the magnitude
  // words after its figure, with the punctuation that then closes the amount.
  let unit: string | null = null;
  const settle = () => {
    if (unit !== null) out.push(unit);
    unit = null;
  };
  const writeScript = (text: string) => {
    settle();
    out.push(text);
  };
  const writeHeard = (raw: string) => {
    const word = raw.trim();
    const close = closing(word);
    const bare = word.slice(0, word.length - close.length);
    if (unit !== null && isScale(bare.toLowerCase().replace(/[^a-z]/g, ''))) {
      out.push(bare);
      unit = `dollars${close}`;
      return;
    }
    settle();
    const said = spoken(word);
    if (word.includes('$') && said.length > 1 && said[said.length - 1] === 'dollars') {
      out.push(said.slice(0, -1).join(' '));
      unit = `dollars${close}`;
    } else out.push(written(word));
  };
  // The group being collected: written words (by their index, with the tokens found so far and the
  // text) and transcribed words (by their index, and whether every token of theirs was found).
  let script = new Map<number, {found: number; text: string}>();
  let heard = new Map<number, {raw: string; found: boolean; said: boolean}>();
  const flush = () => {
    const whole = [...script].every(([sw, s]) => s.found === size.get(sw));
    const spokenWords = [...heard.values()].filter((h) => h.said);
    if (script.size && whole && spokenWords.every((h) => h.found)) {
      const texts = [...script.values()].map((s) => s.text);
      // One written word found again as one transcribed word keeps its spelling and takes the
      // punctuation it is said with now: the sentence around it may have changed.
      if (texts.length === 1 && spokenWords.length === 1 && lettersOf(texts[0]) === lettersOf(spokenWords[0].raw)) {
        const text = texts[0];
        writeScript(text.slice(0, text.length - closing(text).length) + closing(spokenWords[0].raw));
      } else texts.forEach(writeScript);
    } else for (const h of spokenWords) writeHeard(h.raw);
    script = new Map();
    heard = new Map();
  };

  for (const op of ops) {
    const mine = op.j >= 0 ? op.j >= lo && op.j < hi : reference[op.i].beat === beat;
    if (!mine) continue;
    const pos = op.i >= 0 ? reference[op.i] : null;
    const tok = op.j >= 0 ? tokens[op.j] : null;
    // The narration's word counts as found when the new recording has it, or when it stands.
    const kept = pos !== null && pos.sw !== null && (op.match || stay[op.i]);
    const sw = kept ? (pos.sw as number) : null;
    const wi = tok && !drop[op.j] ? tok.wi : null;
    const tied = (sw !== null && script.has(sw)) || (tok !== null && heard.has(tok.wi));
    if (!tied && (script.size || heard.size)) flush();
    if (sw !== null) {
      const s = script.get(sw) ?? {found: 0, text: ''};
      s.found++;
      if (pos?.text) s.text = pos.text;
      script.set(sw, s);
    }
    if (tok) {
      const h = heard.get(tok.wi) ?? {raw: tok.raw, found: true, said: false};
      if (wi !== null) {
        h.said = true;
        if (!(op.match && sw !== null)) h.found = false;
      }
      heard.set(tok.wi, h);
    }
  }
  flush();
  settle();
  return sanitizeNarration(out.join(' '));
};
