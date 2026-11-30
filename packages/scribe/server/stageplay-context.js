// What a stage play turn of the script agent reads besides the script, afresh every turn: the
// format document (how a play is written down), the craft guide (what makes one worth staging),
// the active profile's channel style, the Channelverse characters, and the Fish Audio model that
// will make the voices (it decides which voice tags the play may use). Nothing here fails a turn:
// what cannot be read is reported and the prompt says it is missing.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { profilesDir, readSettings } from '@ensemble/settings';
import { logger } from './log.js';
import { displayName, readVerse } from './verse.js';

const log = logger('stageplay-context');
export const FORMAT_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'stageplay-format.md');
/** The guide to story, scenes, dialogue, character and genre: content-agnostic, the same for every channel. */
export const CRAFT_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'stageplay-craft.md');
/** The channel style the agent gets at most (spec and rules together). */
export const MAX_STYLE_CHARS = 40_000;

function readOptional(file, what) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') log.error(`could not read ${what}; the agent goes without it`, { err, file });
    return null;
  }
}

/** The format document as it is on disk now; null when it cannot be read. */
export function readFormatDoc(file = FORMAT_FILE) {
  const text = readOptional(file, 'the stage play format document');
  if (text === null) log.error('the stage play format document is missing; the agent is told so', { file });
  return text;
}

/** The craft guide as it is on disk now; null when it cannot be read or holds nothing. */
export function readCraftDoc(file = CRAFT_FILE) {
  const text = readOptional(file, 'the stage play craft guide');
  if (text === null) log.error('the stage play craft guide is missing; the agent writes without it and is told so', { file });
  else if (!text.trim()) log.error('the stage play craft guide is empty; the agent writes without it and is told so', { file });
  return text?.trim() ? text : null;
}

/** The questionnaire's answers as `key: value` lines; empty answers are left out. */
export function renderAnswers(answers) {
  const lines = [];
  for (const [k, v] of Object.entries(answers ?? {})) {
    const value = typeof v === 'string' ? v.trim() : Array.isArray(v) ? v.filter((x) => x !== null && x !== '').join(', ') : v && typeof v === 'object' ? JSON.stringify(v) : v === null || v === undefined ? '' : String(v);
    if (value) lines.push(`${k}: ${value}`);
  }
  return lines.join('\n');
}

/**
 * A profile's channel style: its DESIGN-SPEC.md, else its questionnaire answers, plus its rules.md,
 * together at most MAX_STYLE_CHARS. Null when the profile has none of them.
 * @param {string} dir the profile's folder
 */
export function readChannelStyle(dir) {
  let spec = readOptional(path.join(dir, 'DESIGN-SPEC.md'), 'the channel design spec');
  let specSource = spec?.trim() ? 'DESIGN-SPEC.md' : null;
  if (!specSource) {
    const raw = readOptional(path.join(dir, 'answers.json'), 'the style questionnaire answers');
    spec = null;
    if (raw !== null) {
      try {
        const rendered = renderAnswers(JSON.parse(raw)?.answers);
        if (rendered) [spec, specSource] = [rendered, 'answers.json'];
      } catch (err) {
        log.error('the style questionnaire answers are not valid JSON; the agent goes without them', { err, dir });
      }
    }
  }
  let rules = readOptional(path.join(dir, 'rules.md'), 'the channel rules');
  if (!rules?.trim()) rules = null;
  if (!spec && !rules) return null;
  let truncated = false;
  if (spec && spec.length > MAX_STYLE_CHARS) [spec, rules, truncated] = [spec.slice(0, MAX_STYLE_CHARS), null, true];
  const room = MAX_STYLE_CHARS - (spec?.length ?? 0);
  if (rules && rules.length > room) [rules, truncated] = [room > 0 ? rules.slice(0, room) : null, true];
  if (truncated) log.warn('the channel style is longer than the agent gets; it is cut', { dir, limit: MAX_STYLE_CHARS });
  return { spec, specSource, rules, truncated };
}

/** The Fish Audio model in the settings now; null when the settings cannot be read. */
export function readVoiceModel(read = readSettings) {
  try {
    const r = read();
    if (r.error) log.warn('the settings could not be read; the agent is not told the voice model', { error: r.error });
    for (const p of r.problems ?? []) if (/fishModel/.test(p)) log.warn('the voice model setting is invalid; the agent gets the default', { problem: p });
    return typeof r.settings?.fishModel === 'string' ? r.settings.fishModel : null;
  } catch (err) {
    log.error('reading the voice model failed; the agent is not told it', { err });
    return null;
  }
}

/**
 * Everything a stage play turn needs besides the script.
 * @param {{profileId: string, host: Parameters<typeof readVerse>[0], formatFile?: string, craftFile?: string, profilesRoot?: string, readModel?: () => string | null}} o
 * @returns {Promise<import('./prompt.js').StageplayContext>}
 */
export async function readStageplayContext({ profileId, host, formatFile = FORMAT_FILE, craftFile = CRAFT_FILE, profilesRoot = profilesDir(), readModel = readVoiceModel }) {
  const t0 = performance.now();
  const format = readFormatDoc(formatFile);
  const craft = readCraftDoc(craftFile);
  const style = readChannelStyle(path.join(profilesRoot, profileId));
  const v = await readVerse(host);
  const voiceModel = readModel();
  const verse = v.available ? { available: true, characters: v.characters.map((c) => ({ id: c.id, name: displayName(c.id), description: c.description })) } : v;
  log.debug('stage play context read', { profile: profileId, format: Boolean(format), craft: Boolean(craft), style: style?.specSource ?? null, rules: Boolean(style?.rules), verse: verse.available ? verse.characters.length : verse.reason, voiceModel, ms: Math.round(performance.now() - t0) });
  return { format, craft, style, verse, voiceModel };
}
