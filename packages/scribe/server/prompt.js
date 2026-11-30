// What the script agent is told: the appended system prompt (its job, plus the profile's standing
// instructions) and each turn's message with where the user pointed in the script. For a stage play
// the job also carries the format, the craft guide, the channel's style and the Channelverse
// characters, and each turn lists what the play's checks report.
import { clip, lineCol } from '../public/js/text.js';

/** The agent's copy of the script, in its working folder. */
export const SCRIPT_FILE = 'script.md';
const SELECTION_MAX = 6000;
const AROUND_CURSOR = 160;
/** Problems listed in one turn's prompt at most; errors come first. */
export const MAX_CHECKS = 30;
const MEMBER_DESCRIPTION_MAX = 600;

/**
 * What a stage play turn knows besides the script. `style` and `verse` are read by the caller.
 * @typedef {{
 *   format: string | null,
 *   craft?: string | null,
 *   style: null | {spec: string | null, specSource: 'DESIGN-SPEC.md' | 'answers.json' | null, rules: string | null, truncated: boolean},
 *   verse: {available: true, characters: {id: string, name: string, description: string}[]} | {available: false, reason: string},
 *   voiceModel?: string | null,
 * }} StageplayContext   craft: the guide to writing a play; name: the id as a display name, which matches the id by name key; voiceModel: the Fish Audio model in the settings
 */

/** The stage play parts of the system prompt, in their order: format, craft, voice model, style, Channelverse, the rule. */
function stageplaySections(sp, profileName) {
  const out = ['', '# The stage play format', ''];
  if (sp.format) out.push('<format>', sp.format.trim(), '</format>');
  else out.push('The format document could not be read this turn. Keep to the format the script already uses.');

  // The format makes a play well formed; only the craft makes it worth staging. The guide is general
  // on purpose: what belongs to one show comes after it, from the profile's instructions and skills.
  out.push('', '# Writing the play', '');
  if (sp.craft?.trim()) {
    out.push(
      'The format above says how a play is written down. This guide says what to write: how an idea becomes a story, how each scene and each line earns its place, and how to check your own work. Apply it to everything you write or change in the play. Where the standing instructions, a skill or a message sets a show\'s own rules, those win, and the guide governs everything they leave open.',
      '',
      '<craft>',
      sp.craft.trim(),
      '</craft>',
    );
  } else out.push('The guide to writing the play could not be read this turn. Hold the play to a professional standard all the same: a story that moves by cause and effect, scenes that each change something, and lines the characters say to get something from each other.');

  out.push('', '# The voice model', '');
  if (sp.voiceModel) out.push(`The voices of this play are made with the Fish Audio model \`${sp.voiceModel}\`. Use every voice tag the format allows for that model (Voice tags › Per voice model), and none it does not.`);
  else out.push('The voice model could not be read this turn. Use square-bracket voice tags only, never `< >` tags.');

  out.push('', `# The channel's style (profile “${profileName}”)`, '');
  const st = sp.style;
  if (st && (st.spec || st.rules)) {
    out.push('Every SETTING, AT RISE, direction and cue is written in this style, down to the materials, the light, the colours, the movement and the music.');
    if (st.spec) out.push('', `<style source="${st.specSource}">`, st.spec.trim(), '</style>');
    if (st.rules) out.push('', '<rules>', st.rules.trim(), '</rules>');
    if (st.truncated) out.push('', 'The style was cut short here.');
  } else out.push('The channel has no style yet. Keep the play\'s descriptions consistent with each other.');

  out.push('', '# The Channelverse characters', '');
  if (!sp.verse.available) out.push(`Channelverse unavailable (${sp.verse.reason}). Describe every character in CAST fully.`);
  else if (!sp.verse.characters.length) out.push('The Channelverse has no characters yet: every character in the play is new, so describe each fully in CAST.');
  else {
    out.push('The channel already has these characters, as @Name — Channelverse id — description. When the play features one, write its name exactly as given here and keep it as described. Any other character is new and is added to the Channelverse when the video is built, from its CAST description.', '');
    for (const c of sp.verse.characters) out.push(`@${c.name} — ${c.id} — ${clip(String(c.description ?? '').replace(/\s+/g, ' ').trim(), MEMBER_DESCRIPTION_MAX) || '(no description)'}`);
  }

  out.push(
    '',
    '# This script is a stage play',
    '',
    `${SCRIPT_FILE} is a stage play in the format above, not Markdown. It must stay valid: every edit leaves a play the format's checks accept, with every character in CAST and every speech, direction and transition well formed. Each message lists the errors and warnings the checks report; fix them when your change touches them. A valid play is the floor, not the aim: the checks cannot tell a play that works from one that only parses.`,
  );
  return out;
}

/**
 * @param {{instructions: string, profileName: string, skills?: {name: string, text: string, dir: string, truncated: boolean, scope: 'always' | 'message'}[], stageplay?: StageplayContext | null}} o
 *   skills: the skills named with /name in the instructions ('always') or in this turn's message ('message')
 *   stageplay: set when the script is in stage play mode
 */
export function systemPrompt({ instructions, profileName, skills = [], stageplay = null }) {
  const lines = [
    `You are the script agent in Scribe, the script-writing part of Ensemble. The user writes ${stageplay ? 'a stage play' : 'a video script in Markdown'} and talks to you in a chat beside it.`,
    '',
    `The script is the file ${SCRIPT_FILE} in your working directory. It holds the user's text exactly as it is in their editor, and it is replaced with their latest text before each of their messages, so read it again at the start of every turn: what you read in an earlier turn may be out of date.`,
    '',
    `- When the user asks for a change to the script, make it by editing ${SCRIPT_FILE} in place (Edit; Write only to replace the whole text). Change only what the request covers and keep everything else exactly as it is, ${stageplay ? "the play's syntax" : 'Markdown formatting'} included.`,
    `- When the user asks a question or wants an opinion, answer in the chat and leave ${SCRIPT_FILE} alone.`,
    '- The user can undo any edit you make, so make the change instead of asking for permission. Ask only when the request is genuinely ambiguous.',
    '- Reply briefly: say what you changed, or answer the question. Do not paste the script back into the chat.',
    `- A message may say where the user's cursor or selection was in ${SCRIPT_FILE} when they wrote it. Words like "this", "here" and "it" refer to that place.`,
    '- A message may list images the user attached (a screenshot, a photo of notes, a page to work from), each as a file path. Read every one with the Read tool before you answer or edit: they are part of the message. You can read those files, not change them.',
  ];
  if (skills.length) lines.push('- "/name" in the instructions or in a message names one of the user\'s skills. Each named skill is included below; follow it.');
  if (stageplay) lines.push(...stageplaySections(stageplay, profileName));
  if (instructions.trim()) {
    lines.push(
      '',
      `# Standing instructions (profile “${profileName}”)`,
      '',
      'The user wrote these for every script agent turn. Follow them in every turn unless a message in the chat asks otherwise.',
      '',
      '<instructions>',
      instructions.trim(),
      '</instructions>',
    );
  }
  for (const k of skills) {
    lines.push(
      '',
      `# Skill /${k.name} (${k.scope === 'always' ? 'named in the standing instructions: apply it in every turn' : 'named in this message: apply it to this request'})`,
      '',
      `Follow these instructions as written. Where they say to run a script or a command, you cannot: do that step yourself as well as you can, and do not mention it unless it changes the result. Files the skill refers to are in ${k.dir}; you can read them, not change them.${k.truncated ? ' The skill was cut short here; read SKILL.md in that folder for the rest.' : ''}`,
      '',
      `<skill name="${k.name}">`,
      k.text,
      '</skill>',
    );
  }
  return lines.join('\n');
}

/**
 * What a turn's system prompt is made of, as names and sizes only (never the text), for the log:
 * which parts the agent was given is then checkable afterwards without keeping what they said.
 * A part is counted only when `prompt` (the assembled system prompt) really holds it.
 * @param {string} prompt the system prompt as systemPrompt() returned it
 * @param {Parameters<typeof systemPrompt>[0]} o what it was assembled from
 */
export function promptParts(prompt, { instructions, skills = [], stageplay = null }) {
  const held = (text) => (typeof text === 'string' && text.trim() && prompt.includes(text.trim()) ? text.trim().length : 0);
  const st = stageplay?.style ?? null;
  return {
    systemChars: prompt.length,
    instructionsChars: held(instructions),
    skills: skills.map((k) => ({ name: k.name, scope: k.scope, chars: held(k.text), truncated: Boolean(k.truncated) })),
    stageplay: stageplay
      ? {
          formatChars: held(stageplay.format),
          craftChars: held(stageplay.craft),
          voiceModel: stageplay.voiceModel ?? null,
          style: st ? { source: st.specSource, specChars: held(st.spec), rulesChars: held(st.rules), truncated: Boolean(st.truncated) } : null,
          verse: stageplay.verse.available
            ? { available: true, characters: stageplay.verse.characters.filter((c) => prompt.includes(`@${c.name} — ${c.id} — `)).map((c) => c.id) }
            : { available: false, reason: stageplay.verse.reason },
        }
      : null,
  };
}

/**
 * Where the user pointed: a selection (start < end) or a cursor (start === end), as offsets into
 * `text`. Returns null for anything that does not fit the text.
 * @returns {null | {kind: 'selection' | 'cursor', start: number, end: number, label: string, excerpt: string, block: string}}
 */
export function describeWhere(text, where) {
  if (!where || typeof where !== 'object') return null;
  const { start, end } = where;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > text.length) return null;
  const a = lineCol(text, start);
  if (start === end) {
    const before = text.slice(Math.max(0, start - AROUND_CURSOR), start);
    const after = text.slice(start, start + AROUND_CURSOR);
    const excerpt = `${start > AROUND_CURSOR ? '…' : ''}${before}‸${after}${start + AROUND_CURSOR < text.length ? '…' : ''}`;
    return {
      kind: 'cursor',
      start,
      end,
      label: `Cursor at line ${a.line}, column ${a.column}`,
      excerpt: clip(`${before.slice(-40)}‸${after.slice(0, 40)}`, 90),
      block: `Where: the user's cursor was at line ${a.line}, column ${a.column} of ${SCRIPT_FILE} (character ${start}). The text around it, with ‸ marking the cursor:\n<cursor>\n${excerpt}\n</cursor>`,
    };
  }
  const b = lineCol(text, end);
  const selected = text.slice(start, end);
  const span = a.line === b.line ? `line ${a.line}` : `lines ${a.line}–${b.line}`;
  return {
    kind: 'selection',
    start,
    end,
    label: `Selection on ${span}`,
    excerpt: clip(selected.replace(/\s+/g, ' ').trim(), 90),
    block: `Where: the user selected text on ${span} of ${SCRIPT_FILE} (line ${a.line}, column ${a.column} to line ${b.line}, column ${b.column}; characters ${start}–${end}). The selected text${selected.length > SELECTION_MAX ? ' (cut short here; read the file for all of it)' : ''}:\n<selection>\n${clip(selected, SELECTION_MAX)}\n</selection>`,
  };
}

/**
 * What the play's checks report, for the turn's prompt: errors, then warnings, at most MAX_CHECKS,
 * each as `line:column severity: message`. Null when there is nothing to report.
 * @param {string} text
 * @param {{severity: string, from: number, message: string}[]} problems
 */
export function checksBlock(text, problems) {
  const errors = problems.filter((p) => p.severity === 'error');
  const warnings = problems.filter((p) => p.severity === 'warning');
  const all = [...errors, ...warnings];
  if (!all.length) return null;
  const shown = all.slice(0, MAX_CHECKS).map((p) => {
    const at = lineCol(text, p.from);
    return `${at.line}:${at.column} ${p.severity}: ${p.message}`;
  });
  const more = all.length - shown.length;
  return [
    `The script's checks report ${errors.length} error${errors.length === 1 ? '' : 's'} and ${warnings.length} warning${warnings.length === 1 ? '' : 's'} (line:column):`,
    '<checks>',
    ...shown,
    ...(more ? [`…and ${more} more.`] : []),
    '</checks>',
    'Fix these when your change touches them.',
  ].join('\n');
}

/** What the agent is told about the images of a message: where each one is, and to look first. */
export function imagesBlock(files) {
  const n = files.length;
  return [`Images: the user attached ${n === 1 ? 'an image' : `${n} images`} to this message. Read ${n === 1 ? 'it' : 'each one'} with the Read tool before anything else:`, '<images>', ...files, '</images>'].join('\n');
}

/**
 * The prompt of one turn: where the user is in the script and the images attached, then the
 * message, then what the play's checks and measures report (what is broken, then what is thin).
 * @param {string} message
 * @param {ReturnType<typeof describeWhere>} [where]
 * @param {{images?: string[], checks?: string | null, measures?: string | null}} [extra] `images`
 *   are absolute paths of the images attached to the message; `checks` comes from checksBlock and
 *   `measures` is the text of a measuresBlock
 */
export function turnPrompt(message, where, { images = [], checks = null, measures = null } = {}) {
  const blocks = [...(where ? [where.block] : []), ...(images.length ? [imagesBlock(images)] : [])];
  const said = message || `(No text: the attached image${images.length === 1 ? ' is' : 's are'} the message. Do what ${images.length === 1 ? 'it shows' : 'they show'} is wanted; ask when that is not clear.)`;
  const base = blocks.length ? `${blocks.join('\n\n')}\n\nMessage:\n${said}` : message;
  return [base, checks, measures].filter(Boolean).join('\n\n');
}
