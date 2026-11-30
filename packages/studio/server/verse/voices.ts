// The Channelverse's characters as Scribe matches a stage play against them, and the voice each
// speaks with. A voice is declared, like a description: Scribe links it when a play's character
// is a Channelverse character, and a build sets the voice a play was voiced with on the entries it
// matched or made. The registry keeps it across every sync; nothing else in the studio reads it.
import {VOICE_ID_RE, VOICE_TITLE_MAX, stacksOf, type ChannelType, type VerseCharacter, type VerseRegistry, type VerseVoice} from '../../shared/types';
import {CONFIG} from '../config';
import {record} from '../history';
import {broadcastAll, totalClients} from '../hub';
import {log} from '../log';
import {badRequest, conflict, notFound} from '../projects/errors';
import {BUSY_MESSAGE, lockedVerse, syncVerse, syncVerseHeld, verseBusy, verseView} from './sync';
import {ensureVerse} from './project';
import {readRegistry, writeRegistry} from './registry';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A voice as a request or a play gives it: the voice with only its known fields, null to clear
 * one, or a sentence saying what is wrong with it. */
export const parseVoice = (raw: unknown): {voice: VerseVoice | null} | {error: string} => {
  if (raw === null) return {voice: null};
  if (!isObj(raw) || raw.provider !== 'fish') return {error: 'voice must be a Fish Audio voice ({provider: "fish", id, title}), or null to clear it'};
  if (typeof raw.id !== 'string' || !VOICE_ID_RE.test(raw.id)) return {error: `voice.id must match ${VOICE_ID_RE.source}`};
  if (typeof raw.title !== 'string' || raw.title.length > VOICE_TITLE_MAX) return {error: `voice.title must be text of at most ${VOICE_TITLE_MAX} characters`};
  return {voice: {provider: 'fish', id: raw.id, title: raw.title}};
};

/** The voice an entry has when it is a well-formed one; a hand-edited registry may say anything. */
const voiceOf = (raw: unknown): VerseVoice | null => {
  if (raw === undefined) return null;
  const v = parseVoice(raw);
  return 'voice' in v ? v.voice : null;
};

/**
 * The characters a channel's videos can use: active entries of category `characters` whose files
 * are there, on a stack the channel allows, in the order the channel prefers its stacks and then
 * by id. A play's character is the first of them whose id has its name key.
 */
export const charactersOf = (registry: VerseRegistry, type: ChannelType): VerseCharacter[] => {
  const order = stacksOf(type);
  return registry.entries
    .filter((e) => e.status === 'active' && e.category === 'characters' && !e.missing && order.includes(e.stack))
    .sort((a, b) => order.indexOf(a.stack) - order.indexOf(b.stack) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((e) => ({id: e.id, stack: e.stack, description: e.description, status: e.status, voice: voiceOf(e.voice)}));
};

/** The profile's characters as they are on disk now: the registry is brought in line with the
 * files first, unless an agent is writing there (then as written). */
export const listCharacters = async (type: ChannelType): Promise<VerseCharacter[]> => {
  if (!verseBusy()) await syncVerse('opened');
  return charactersOf(readRegistry(CONFIG.verseDir), type);
};

/** Refused while another writer has the Channelverse: the shell reads the code. */
const busy = () => Object.assign(conflict(BUSY_MESSAGE), {code: 'busy'});

/**
 * Sets (or, with null, clears) the voice of characters, as one step of the Channelverse's history.
 * Refused while an agent is writing in the folder, for an id the registry does not have and for
 * an entry that is no character; then nothing is changed. `cause` names who sets them in the log
 * and the history ("user", "stage play of <project>"). Returns the ids whose voice changed.
 */
export const setVoices = (changes: {id: string; voice: VerseVoice | null}[], cause: string): Promise<string[]> =>
  lockedVerse(async () => {
    const dir = await ensureVerse();
    if (verseBusy()) {
      log('warn', 'verse', 'voice not set: another writer has the Channelverse', {ids: changes.map((c) => c.id), cause});
      throw busy();
    }
    // The files as they are now, so an entry put there since the last look can take a voice.
    const synced = await syncVerseHeld('edited');
    const registry = synced.registry;
    const changed: string[] = [];
    for (const c of changes) {
      const entry = registry.entries.find((e) => e.id === c.id);
      if (!entry) throw notFound(`no Channelverse entry "${c.id.slice(0, 80)}"`);
      if (entry.category !== 'characters') throw badRequest(`only a character has a voice; "${entry.id}" is filed under ${entry.category || 'no category'}`);
      const before = JSON.stringify(entry.voice ?? null);
      if (c.voice) entry.voice = c.voice;
      else delete entry.voice;
      if (JSON.stringify(entry.voice ?? null) === before) continue;
      entry.updatedAt = new Date().toISOString();
      changed.push(entry.id);
    }
    if (changed.length) writeRegistry(dir, registry);
    if (changed.length || synced.wrote) {
      const subject = changed.length === 1 ? `channelverse: ${changed[0]}: voice` : changed.length ? `channelverse: voices (${cause})` : 'channelverse: sync (edited)';
      try {
        await record(dir, subject);
      } catch (e) {
        log('error', 'verse', 'a change to the Channelverse could not be recorded; undo will not cover it', {subject}, e);
      }
    }
    log(changed.length ? 'info' : 'debug', 'verse', changed.length ? 'voices set' : 'voices already as asked', {cause, changed, asked: changes.map((c) => ({id: c.id, voice: c.voice?.id ?? null}))});
    if (changed.length && totalClients() > 0) {
      try {
        broadcastAll({type: 'verse', verse: await verseView()});
      } catch (e) {
        log('warn', 'verse', 'the open pages could not be told about a new voice; they follow at the next change', {changed}, e);
      }
    }
    return changed;
  });
