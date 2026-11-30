// The part of the specification sheet that is a value, not a description: answers that name a
// token outright (a font from the list, a colour written as a hex code, a number on an axis, a
// list of rules) are copied into the style by code. Everything else is derived by the compiler
// agent, which is told these values are fixed. The channel (its kind, the guidance and the story
// bible) is always a value: the user chooses it, and no agent may reinterpret it. Its stacks are no
// answer: they follow from the kind. The medium of the story look is copied word for word too: it
// is the user's own description of what the world is made of.
import {CHANNEL_TYPES, stacksOf} from 'channel-stack/style/index.mjs';
import {log} from '../log';

export type Answers = Record<string, string>;
export type Change = {path: string; value: unknown; from: string};

const HEX = /#[0-9a-fA-F]{6}\b/g;
const lines = (text: string): string[] =>
  text
    .split(/\n|;/)
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
    .filter(Boolean);
const words = (text: string): string[] =>
  text
    .split(/,|;|\n|\band\b/)
    .map((w) => w.trim())
    .filter(Boolean);
const nearest = (wanted: number, available: number[]): number => available.reduce((best, w) => (Math.abs(w - wanted) < Math.abs(best - wanted) ? w : best), available[0]);

const TEXT: [string, string][] = [
  ['channel_name', 'meta.channel'],
  ['look_essence', 'meta.essence'],
  ['signature_device', 'meta.signature'],
  ['variation_policy', 'meta.variation'],
  ['channel_guidance', 'channel.guidance'],
  ['story_cast', 'channel.bible.cast'],
  ['story_places', 'channel.bible.places'],
  ['story_props', 'channel.bible.props'],
  ['story_world', 'channel.bible.world'],
  ['scene_medium', 'story.medium'],
];
/** The look group of the story stack: it holds only for a channel whose kind uses that stack. */
const STORY_GROUP = 'story.';
/** Answers that pick one of a closed set of values. */
const CHOICES: [string, string, readonly string[]][] = [['channel_type', 'channel.type', CHANNEL_TYPES]];
const LISTS: [string, string, (t: string) => string[]][] = [
  ['mood_words', 'meta.mood', words],
  ['anti_references', 'meta.antiReferences', lines],
  ['always', 'rules.always', lines],
  ['never', 'rules.never', lines],
  ['accessibility', 'rules.accessibility', lines],
];
const AXES = ['temperature', 'material', 'energy', 'space', 'luminance', 'dimension', 'abstraction', 'ornament', 'tone', 'finish', 'saturation'];
const FONT_ROLES: [string, string][] = [
  ['font_display', 'display'],
  ['font_body', 'body'],
  ['font_label', 'label'],
  ['font_hand', 'annotation'],
];
/** An answer that is exactly one colour names a token; one that lists several needs judgement. */
const ONE_COLOUR: [string, string[]][] = [
  ['background_color', ['color.neutrals.canvas', 'surface.canvas']],
  ['ink_primary', ['color.neutrals.text']],
  ['ink_secondary', ['color.neutrals.textSecondary']],
];

/** Groups the exact token values may not name: the channel comes from its own answers and the
 * format's frame is not the user's to set. */
const EXACT_FORBIDDEN = ['channel', 'version', 'units'];
const kindOf = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

type Exact = {changes: Change[]; problems: {path: string; message: string}[]};

/** The exact token values answer: a JSON object of dotted token paths and their values, each an
 * existing token of `base` and of the same kind of value. Empty when unanswered. */
export const exactTokens = (answers: Answers, base: Record<string, any>): Exact => {
  const text = (answers.exact_tokens ?? '').trim();
  const out: Exact = {changes: [], problems: []};
  if (!text) return out;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    out.problems.push({path: 'exact_tokens', message: `is not valid JSON: ${(e as Error).message}`});
    return out;
  }
  if (kindOf(raw) !== 'object') {
    out.problems.push({path: 'exact_tokens', message: 'must be a JSON object of token paths and values'});
    return out;
  }
  for (const [path, value] of Object.entries(raw as Record<string, unknown>)) {
    const current = at(base, path);
    if (EXACT_FORBIDDEN.some((g) => path === g || path.startsWith(`${g}.`))) out.problems.push({path, message: 'cannot be set as an exact value; it has its own answer or is fixed by the format'});
    else if (current === undefined) out.problems.push({path, message: 'is not a token of the style format'});
    else if (kindOf(current) !== kindOf(value) && current !== null) out.problems.push({path, message: `must be a ${kindOf(current)}, like the base value, not a ${kindOf(value)}`});
    else out.changes.push({path, value, from: 'exact_tokens'});
  }
  log(out.problems.length ? 'warn' : 'debug', 'style-compile', 'exact token values read', {tokens: out.changes.length, problems: out.problems.length});
  return out;
};

const at = (style: Record<string, any>, path: string): unknown => path.split('.').reduce<any>((v, k) => (v && typeof v === 'object' ? v[k] : undefined), style);

/**
 * The changes the answers state outright, against the style they will be applied to (`base`
 * decides the type each token must keep). `fonts` is the families the stack carries with their
 * weights.
 */
export const statedChanges = (answers: Answers, base: Record<string, any>, fonts: Record<string, number[]>): Change[] => {
  const out: Change[] = [];
  const answer = (id: string) => (answers[id] ?? '').trim();
  for (const [id, path] of TEXT) if (answer(id)) out.push({path, value: answer(id), from: id});
  for (const [id, path, options] of CHOICES) {
    const a = answer(id);
    if (!a) continue;
    if (options.includes(a)) out.push({path, value: a, from: id});
    else log('warn', 'style-compile', 'channel answer outside its options; skipped', {id, options});
  }
  // A story answer left over from another kind of channel states nothing: the group keeps its base
  // values on a channel without the story stack.
  const type = out.find((c) => c.path === 'channel.type')?.value ?? at(base, 'channel.type');
  if (!stacksOf(type).includes('story')) {
    const dropped = out.filter((c) => c.path.startsWith(STORY_GROUP)).map((c) => c.from);
    if (dropped.length) {
      log('debug', 'style-compile', 'story answers left out: the channel does not use the story stack', {type, dropped});
      out.splice(0, out.length, ...out.filter((c) => !c.path.startsWith(STORY_GROUP)));
    }
  }
  const channel = Object.fromEntries(out.filter((c) => c.path.startsWith('channel.')).map((c) => [c.path.slice('channel.'.length), typeof c.value === 'string' && c.path !== 'channel.type' ? `${c.value.length} characters` : c.value]));
  if (Object.keys(channel).length) log('debug', 'style-compile', 'channel changes stated by the sheet', {...channel, stacks: stacksOf(type)});
  for (const [id, path, split] of LISTS) {
    const items = split(answer(id));
    if (items.length) out.push({path, value: items, from: id});
  }
  for (const axis of AXES) {
    const a = answer(`axis_${axis}`);
    if (!a) continue;
    const current = at(base, `axes.${axis}`);
    if (typeof current === 'number') {
      const m = a.match(/\d+(?:\.\d+)?/);
      const n = m ? Number(m[0]) : NaN;
      if (n >= 0 && n <= 10) out.push({path: `axes.${axis}`, value: Number.isInteger(current) ? Math.round(n) : n, from: `axis_${axis}`});
    } else if (typeof current === 'string') out.push({path: `axes.${axis}`, value: a, from: `axis_${axis}`});
  }
  for (const [id, role] of FONT_ROLES) {
    const family = Object.keys(fonts).find((name) => name.toLowerCase() === answer(id).replace(/\s+/g, '').toLowerCase());
    if (!family) continue;
    out.push({path: `typography.roles.${role}.family`, value: family, from: id});
    // The role keeps the weight it had where the new family has it, else the nearest one.
    for (const key of ['weight', 'emphasisWeight']) {
      const current = at(base, `typography.roles.${role}.${key}`);
      if (typeof current === 'number') out.push({path: `typography.roles.${role}.${key}`, value: nearest(current, fonts[family]), from: id});
    }
  }
  for (const [id, paths] of ONE_COLOUR) {
    const found = answer(id).match(HEX) ?? [];
    if (found.length !== 1) continue;
    for (const path of paths) if (typeof at(base, path) === 'string' && /^#[0-9a-fA-F]{6}$/.test(at(base, path) as string)) out.push({path, value: found[0].toUpperCase(), from: id});
  }
  // Exact values come last so they win over every other answer.
  const exact = exactTokens(answers, base).changes.filter((c) => !c.path.startsWith(STORY_GROUP) || stacksOf(type).includes('story'));
  out.push(...exact);
  return out;
};
