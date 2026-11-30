// What a style file must be, for every part of the application that takes one in: the schema of
// the format and the tokens the stack cannot do without. Plain modules with no build step, so the
// window, the servers and the bundler share them.
import Ajv2020 from 'ajv/dist/2020.js';
import minimum from './minimum.json' with {type: 'json'};
import schema from './style.schema.json' with {type: 'json'};
import {channelProblems, storyProblems} from './channel.mjs';
import {STYLE_VERSION} from './version.mjs';

export {STYLE_VERSION, schema};
export {BIBLE_KEYS, CHANNEL_TYPES, NO_STORY_GROUP, STACKS_BY_TYPE, STACK_IDS, channelProblems, leadStack, stacksOf, storyProblems} from './channel.mjs';

/** The tokens the stack's code reads, each a list of keys joined by '/'. */
export const MINIMUM = minimum.tokens;

/** @typedef {{path: string, message: string}} StyleProblem */

let compiled = null;
const validator = () => (compiled ??= new Ajv2020({allErrors: true, strict: false}).compile(schema));

const dotted = (pointer) =>
  pointer
    .split('/')
    .slice(1)
    .map((k) => k.replace(/~1/g, '/').replace(/~0/g, '~'))
    .join('.');

/**
 * Checks a parsed style against the current format.
 * @param {unknown} style
 * @returns {{ok: boolean, problems: StyleProblem[]}} problems name the token ("color.neutrals.canvas")
 *   and say what is wrong with it, most specific first
 */
export const validateStyle = (style) => {
  const validate = validator();
  const fits = validate(style);
  /** @type {Map<string, StyleProblem>} */
  const problems = new Map();
  for (const e of fits ? [] : (validate.errors ?? [])) {
    // A list item that fits none of its allowed shapes reports each shape; the summary is enough.
    if (e.keyword === 'anyOf' || e.keyword === 'if') continue;
    const at = e.keyword === 'required' ? `${e.instancePath}/${e.params.missingProperty}` : e.instancePath;
    const path = dotted(at) || '(the file)';
    const message =
      e.keyword === 'required' ? 'is missing'
      : e.keyword === 'type' ? `must be ${/^[aeiou]/.test(e.params.type) ? 'an' : 'a'} ${e.params.type}`
      : e.keyword === 'pattern' && e.schemaPath.endsWith('version/pattern') ? `must be a version of format ${Number.parseInt(STYLE_VERSION, 10)} (like ${STYLE_VERSION})`
      : e.keyword === 'pattern' ? 'must be a colour written as #RRGGBB'
      : e.keyword === 'enum' ? `must be one of: ${e.params.allowedValues.join(', ')}`
      : e.keyword === 'minItems' || e.keyword === 'maxItems' ? `must have exactly ${e.params.limit} numbers`
      : (e.message ?? 'is not valid');
    if (!problems.has(path)) problems.set(path, {path, message});
  }
  // Rules the schema cannot state: the channel's own checks, and the ranges of the story look.
  // A token the schema already faulted keeps the schema's message.
  if (style !== null && typeof style === 'object' && !Array.isArray(style)) {
    for (const p of [...channelProblems(style.channel), ...storyProblems(style)]) if (!problems.has(p.path)) problems.set(p.path, p);
  }
  return {ok: problems.size === 0, problems: [...problems.values()]};
};

/** One line for a log or a message: the first few problems, and how many more there are. */
export const describeProblems = (problems, max = 4) => {
  const shown = problems.slice(0, max).map((p) => `${p.path} ${p.message}`);
  return `${shown.join('; ')}${problems.length > max ? `; and ${problems.length - max} more` : ''}`;
};

/**
 * Parses and checks the text of a style file. A file of another format version is reported as a
 * problem with its `version`.
 * @param {string} text
 * @returns {{style: any, problems: StyleProblem[]}}
 * @throws when the text is not a JSON object
 */
export const loadStyle = (text) => {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`it is not valid JSON (${e.message})`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('it is not a JSON object');
  return {style: parsed, problems: validateStyle(parsed).problems};
};

/**
 * The font families a style may name, each with the weights it has, as the schema states them.
 * @returns {Record<string, number[]>}
 */
export const carriedFonts = () => {
  const role = schema.properties.typography.properties.roles.properties.display;
  return Object.fromEntries(role.allOf.map((rule) => [rule.if.properties.family.const, rule.then.properties.weight.enum]));
};
