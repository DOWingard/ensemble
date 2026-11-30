// The `channel` group of a style: what kind of channel the style is for (explainers, storytelling,
// or both), free-text guidance for the director, and the story bible. The kind alone decides which
// animation stacks a channel's scenes may use and which one leads (STACKS_BY_TYPE). Also the rules
// of the story stack's look group that the generated schema cannot state (ranges, lengths,
// relations between two values).
//
// A plain module with no imports, so the schema generator, the format module and every reader of a
// style share it. The lists are the format's: a style naming any other value is not a style.

/** @typedef {'explainer'|'storytelling'|'hybrid'} ChannelType */
/** @typedef {'math'|'story'} StackId */
/** @typedef {{cast: string, places: string, props: string, world: string}} BibleText */
/** @typedef {{type: ChannelType, guidance: string, bible: BibleText}} Channel */
/** @typedef {{path: string, message: string}} StyleProblem */

/** The kinds of channel a style can be for. */
export const CHANNEL_TYPES = Object.freeze(['explainer', 'storytelling', 'hybrid']);
/** The animation stacks, in their canonical order. */
export const STACK_IDS = Object.freeze(['math', 'story']);
/** The free-text answers of the story bible, in the order the sheet asks them. */
export const BIBLE_KEYS = Object.freeze(['cast', 'places', 'props', 'world']);

/**
 * The stacks a kind of channel may use, lead stack first. The lead stack is where a scene goes when
 * nothing (the guidance, the scene's own needs) says otherwise. A storytelling channel lists math
 * second so a scene that must show an exact chart, number or derivation can cut to a math scene.
 */
export const STACKS_BY_TYPE = Object.freeze({
  explainer: Object.freeze(['math']),
  storytelling: Object.freeze(['story', 'math']),
  hybrid: Object.freeze(['math', 'story']),
});

/**
 * The stacks of a kind of channel, lead first, as a fresh array; an unknown kind reads as explainer.
 * @param {unknown} type
 * @returns {StackId[]}
 */
export const stacksOf = (type) => [...(STACKS_BY_TYPE[/** @type {ChannelType} */ (type)] ?? STACKS_BY_TYPE.explainer)];

/**
 * The lead stack of a kind of channel.
 * @param {unknown} type
 * @returns {StackId}
 */
export const leadStack = (type) => stacksOf(type)[0];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const oneOf = (list) => `must be one of: ${list.join(', ')}`;

/**
 * Everything wrong with a `channel` group, as dotted paths and messages; empty when it is valid.
 * Covers the value types and closed sets the schema also states, so a reader that holds only the
 * group can check it.
 * @param {unknown} channel
 * @returns {StyleProblem[]}
 */
export const channelProblems = (channel) => {
  if (!isObject(channel)) return [{path: 'channel', message: channel === undefined ? 'is missing' : 'must be an object'}];
  /** @type {StyleProblem[]} */
  const out = [];
  const add = (path, message) => out.push({path: `channel.${path}`, message});

  if (channel.type === undefined) add('type', 'is missing');
  else if (!CHANNEL_TYPES.includes(channel.type)) add('type', oneOf(CHANNEL_TYPES));

  if (channel.guidance === undefined) add('guidance', 'is missing');
  else if (typeof channel.guidance !== 'string') add('guidance', 'must be a string');

  if (channel.bible === undefined) add('bible', 'is missing');
  else if (!isObject(channel.bible)) add('bible', 'must be an object');
  else {
    for (const key of BIBLE_KEYS) {
      const v = channel.bible[key];
      if (v === undefined) add(`bible.${key}`, 'is missing');
      else if (typeof v !== 'string') add(`bible.${key}`, 'must be a string');
    }
  }
  return out;
};

// ---------------------------------------------------------------- the story look

const HEX = /^#[0-9a-fA-F]{6}$/;

const num =
  (lo = -Infinity, hi = Infinity, loOpen = false) =>
  (v) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return 'must be a number';
    if (loOpen ? v <= lo : v < lo) return loOpen ? `must be greater than ${lo}` : `must be at least ${lo}`;
    if (v > hi) return `must be at most ${hi}`;
    return null;
  };
const hex = (v) => (typeof v === 'string' && HEX.test(v) ? null : 'must be a colour written #rrggbb');
const vec = (n) => (v) => {
  if (!Array.isArray(v) || v.length !== n || v.some((x) => typeof x !== 'number' || !Number.isFinite(x))) return `must be a list of ${n} numbers`;
  if (Math.hypot(...v) < 1e-9) return 'must not be the zero vector';
  return null;
};

const text = (v) => (typeof v === 'string' ? null : 'must be a string');

/** Every key of the story group with its check, in the order problems are reported. The story
 * engine applies the same rules when it builds its look; a test holds the two together. */
const STORY = {
  medium: text,
  swatches: (v) => {
    if (!Array.isArray(v)) return 'must be a list of colours';
    if (v.length < 6 || v.length > 24) return `must hold 6 to 24 colours (has ${v.length})`;
    const bad = v.findIndex((c) => hex(c) !== null);
    return bad >= 0 ? `entry ${bad} must be a colour written #rrggbb` : null;
  },
  backdrop: hex,
  fog: {color: hex, near: num(0), far: num(0)},
  grain: {amount: num(0, 1), fine: num(0, Infinity, true), coarse: num(0, Infinity, true)},
  shadow: {color: hex, alpha: num(0, 1), blur: num(0), reach: num(0), lift: num(0), direction: vec(2)},
  sun: {direction: vec(3), tint: hex, radius: num(0, 8)},
  rim: {color: hex, width: num(0), alpha: num(0, 1)},
  edge: {wobble: num(0)},
  shade: {dark: hex, light: hex},
  exposure: {rate: num(6, 30)},
  jitter: {position: num(0), rotation: num(0)},
  ink: hex,
  face: {ink: hex, white: hex, mouth: hex, teeth: hex, tongue: hex, blush: hex},
};

/** Said when a style has no story group at all. */
export const NO_STORY_GROUP = 'The style has no "story" group. Story scenes need a style whose channel type allows the story stack.';

/**
 * Everything wrong with the `story` group of a style (the look of story scenes): ranges a renderer
 * cannot draw with, list lengths, and a fog that ends before it starts. Empty when valid.
 * @param {unknown} style the whole style
 * @returns {StyleProblem[]}
 */
export const storyProblems = (style) => {
  const group = isObject(style) ? style.story : undefined;
  if (group === undefined) return [{path: 'story', message: NO_STORY_GROUP}];
  if (!isObject(group)) return [{path: 'story', message: 'must be an object'}];
  /** @type {StyleProblem[]} */
  const out = [];
  for (const [key, spec] of Object.entries(STORY)) {
    const path = `story.${key}`;
    const v = group[key];
    if (typeof spec === 'function') {
      const m = v === undefined ? 'is missing' : spec(v);
      if (m) out.push({path, message: m});
      continue;
    }
    if (v === undefined) {
      out.push({path, message: 'is missing'});
      continue;
    }
    if (!isObject(v)) {
      out.push({path, message: 'must be an object'});
      continue;
    }
    for (const [sub, check] of Object.entries(spec)) {
      const sv = v[sub];
      const m = sv === undefined ? 'is missing' : check(sv);
      if (m) out.push({path: `${path}.${sub}`, message: m});
    }
  }
  const fog = group.fog;
  if (isObject(fog) && typeof fog.near === 'number' && typeof fog.far === 'number' && fog.far <= fog.near) out.push({path: 'story.fog.far', message: 'must be greater than story.fog.near'});
  return out;
};
