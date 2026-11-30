// The second step of a stage play turn. When the script agent has written or rewritten a good part
// of a play, the same agent, in the same conversation, goes through what it wrote once more as a
// script editor would at a read-through: against the play's measures (which it could not have
// while it was writing), for how the lines sound said aloud, how each voice is directed and where
// the stage holds. The first step builds the play; this one makes it sound like people talking.
//
// It is one more run of the script agent with its own prompt, not another agent: same model, same
// effort, same instructions and skills.
import { parse, voiceLines } from '../public/js/stageplay.js';
import { SCRIPT_FILE } from './prompt.js';

/** The second step runs when a turn wrote at least this many spoken lines that the play did not have. */
export const TUNE_MIN_LINES = 8;
/** What the second step's part of the reply opens with in the chat. */
export const TUNE_HEADING = '**Second pass: fine-tuning**';

/**
 * How many spoken lines of `after` the play did not have in `before`: a line is the same when the
 * same character says the same words with the same voice tags.
 * @param {string} before the script before the turn
 * @param {string} after the script as the first step left it
 */
export function linesWritten(before, after) {
  const said = (text) => voiceLines(parse(text).play).map((l) => `${l.key}\u0000${l.text}`);
  const had = new Map();
  for (const k of said(before)) had.set(k, (had.get(k) ?? 0) + 1);
  let n = 0;
  for (const k of said(after)) {
    const left = had.get(k) ?? 0;
    if (left > 0) had.set(k, left - 1);
    else n++;
  }
  return n;
}

/**
 * The prompt of the second step.
 * @param {{lines: number, measures?: string | null, checks?: string | null}} o `lines`: the spoken
 *   lines the first step wrote; `measures` and `checks`: of the play as the first step left it
 */
export function tunePrompt({ lines, measures = null, checks = null }) {
  const body = [
    `Second pass: fine-tune what you have just written (${lines} spoken line${lines === 1 ? '' : 's'} are new or changed in ${SCRIPT_FILE}).`,
    '',
    'The first pass built the play. This pass makes it sound like people talking. First settle what kind of piece this is, from the play itself, the channel\'s style, the standing instructions and what the user asked for: its genre, its form, who watches it. The standard is the produced work of that kind: how the lines of its best writers sound when they are performed, not how a script reads on the page.',
    '',
    'You are the script editor at the read-through, not the writer starting again. Keep the story, the scenes and their order, what every speech does, the plan notes, everything the user asked for, and the running time to within about a tenth. Change wording, rhythm, who answers whom, the voice tags and the pauses. Work only on what this turn wrote or changed; leave the rest of the play exactly as it is, except where a line beside your change has to meet it.',
    '',
    `Read ${SCRIPT_FILE} again from the top, then go through it speech by speech, in this order.`,
    '',
    '1. **Measure.** The measures below are of the play as it now stands; you did not have them while you wrote. Take each flagged one first and mend it in the scene it points at, by rewriting the exchanges there. Never pad, and never add questions or reply words to move a number.',
    '',
    '2. **Hear it.** For each speech, ask whether a person in that state, wanting that, facing that person, would say it that way, aloud, without having prepared it.',
    '   - People answer what was just said. A line takes up a word, a claim or the tone of the line before it, or pointedly ignores it. A line that would sit as well anywhere else in the scene is not part of the conversation.',
    '   - People do not wait for their turn. Where one would cut in, end the line that is cut with `--` and start the next with what the speaker cannot hold back. Where one talks over the end of another, mark the point with `//`. Where two answer at once, join them with `&`.',
    '   - People speak spoken grammar: contractions, a sentence that starts in the middle, a thought restarted, a name used to get attention and never to fill. Nobody keeps to finished written sentences for long, and nobody speaks only in fragments either.',
    '   - Turns are uneven. A long run is answered in three words; two quick exchanges, then somebody takes the floor. Equal turns of equal length sound written.',
    '   - Every voice keeps its own rhythm, vocabulary and length. A line read without its name should still tell who said it.',
    '   - Cut what only the page needs: the reply that restates the question, the half of a line that explains the other half, the tidy remark after a line that has already landed.',
    '   - Leave alone what already works. Say it over; do not improve it.',
    '',
    '3. **Direct the voices.** Each speech is recorded alone, by a voice that knows nothing of the scene and reads an untagged line in the character\'s resting manner at an even pace. For every speech decide what this moment adds to that: how much feeling (most talk carries a little, so prefer the slight form of an emotion to the full one), how fast (a retort comes quickly, a careful or unwilling line slows, a list runs), how loud (under the breath, raised across a room), and where the stress falls. Then write it, using what the format allows for this voice model:',
    '   - a short plain tag at the start of the sentence it governs, about the sound of the voice only, and another where the delivery turns inside a speech;',
    '   - punctuation for the melody: a comma for a breath, a dash for breaking off, an ellipsis for trailing away, a question mark where the voice lifts, a short sentence where it lands hard, `[break]` for a real hesitation;',
    '   - nothing, where the resting read is the right one.',
    '   Never tag the manner a character always has. Never put the same tag on line after line: say what is different about this one. Build a change of mood over several lines. And put the feeling in the words as well: a tag colours a line, it cannot supply what the words do not say.',
    '',
    '4. **Time it.** Lines already follow each other as fast as talk does: about a fifth of a second, less after a question, a little more after a long speech. So write no pause for ordinary turn-taking. Write `[beat]`, `[pause]` or a `~Ns` only where the stage really holds: a look that lands, a thought that changes, a silence somebody has to break. Take out pauses that mean nothing. Where a reply should come hard on the line before it, cut that line off with `--`.',
    '',
    '5. **Check.** The play still passes the format\'s checks, the story and what the user asked for are unchanged, and the length is within a tenth of where you started.',
    '',
    'Reply in two or three lines: the kinds of change you made and to roughly how many speeches, and anything you decided to leave. Do not repeat the notes of the first pass.',
  ].join('\n');
  return [body, checks, measures].filter(Boolean).join('\n\n');
}
