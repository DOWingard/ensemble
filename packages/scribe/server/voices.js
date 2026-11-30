// The Voices tab's rows: every character of the open play with its Channelverse match and the
// voice it will speak with. The script's own link wins; without one, the voice stored on the
// matching Channelverse character is used, so a recurring character needs choosing only once.
import { characters } from '../public/js/stageplay.js';
import { matchMember } from './verse.js';

/**
 * @param {{play: import('../public/js/stageplay.js').Play, meta: {voices: Record<string, {id: string, title: string}>}, verse: Awaited<ReturnType<typeof import('./verse.js').readVerse>>}} o
 */
export function voiceRows({ play, meta, verse }) {
  return characters(play).map((c) => row(c, meta, verse));
}

/** One row; also what PUT /api/voices/:key answers with. */
export function row(c, meta, verse) {
  const m = verse.available ? matchMember(c.key, verse.characters) : null;
  const linked = meta.voices[c.key] ?? null;
  const fromVerse = m?.voice ?? null;
  return {
    name: c.name,
    key: c.key,
    description: c.description,
    lines: c.lines,
    words: c.words,
    inCast: c.inCast,
    member: m ? { id: m.id, stack: m.stack, description: m.description } : null,
    voice: linked ?? fromVerse,
    voiceFrom: linked ? 'script' : fromVerse ? 'channelverse' : null,
  };
}

/** The voice of every character who speaks, by cast key, and the names of those without one. */
export function speakingVoices(rows) {
  const voices = {};
  const missing = [];
  for (const r of rows) {
    if (!r.lines) continue;
    if (r.voice) voices[r.key] = r.voice;
    else missing.push(r.name);
  }
  return { voices, missing };
}
