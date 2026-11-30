// What kind of channel a profile is for, as the sheet and the onboarding ask it: the kinds, the
// animation stacks a scene can be built on, the stacks that follow from each kind, and the channel
// that follows from the saved answers. Pure: the page, the main process and the tests share it.
//
// The lists repeat the style format's own (packages/stack/style/channel.mjs), because the page
// cannot load that package; a test holds the two together.

/** The kinds of channel, in the order they are offered. */
export const CHANNEL_TYPES = Object.freeze(['explainer', 'storytelling', 'hybrid']);
/** The animation stacks, in their canonical order. */
export const STACK_IDS = Object.freeze(['math', 'story']);

/** The stacks each kind of channel uses, lead stack first. The lead stack is where a scene goes
 * when nothing (the guidance, the scene's own needs) says otherwise. */
export const STACKS_BY_TYPE = Object.freeze({
  explainer: Object.freeze(['math']),
  storytelling: Object.freeze(['story', 'math']),
  hybrid: Object.freeze(['math', 'story']),
});

/** The stacks of a kind of channel, lead first, as a fresh array; an unknown kind reads as explainer. */
export const stacksOf = (type) => [...(STACKS_BY_TYPE[type] ?? STACKS_BY_TYPE.explainer)];

/** The lead stack of a kind of channel. */
export const leadStack = (type) => stacksOf(type)[0];

/** @typedef {{value: string, label: string, help?: string}} Option */

/** @type {readonly Option[]} */
export const TYPE_OPTIONS = Object.freeze([
  {value: 'explainer', label: 'Explainer', help: 'Videos that explain with visualisations: charts, diagrams, numbers, derivations, in 2D and 3D, on the math stack.'},
  {value: 'storytelling', label: 'Storytelling', help: 'Videos told through scenes: characters, places and a camera in a world, on the story stack, whose look you set below. A scene can cut to the math stack when it must show an exact chart or number.'},
  {value: 'hybrid', label: 'Hybrid', help: 'Both, chosen per scene; your guidance tells the director which.'},
]);

/** @type {readonly Option[]} */
export const STACKS = Object.freeze([
  {value: 'math', label: 'Math', help: 'Visualisations of ideas: charts, diagrams, notation, 2D and 3D maths.'},
  {value: 'story', label: 'Story', help: 'Scenes in a world: cast, places and a camera, in the look the style sets.'},
]);

const typeLabel = (type) => TYPE_OPTIONS.find((o) => o.value === type)?.label ?? type;
const stackLabel = (id) => STACKS.find((o) => o.value === id)?.label ?? id;

/**
 * The channel the answers describe. A kind that is not answered reads as an explainer channel
 * (`typeAnswered` says so); the stacks always follow from the kind.
 * @param {Record<string, string>} answers
 * @returns {{type: string, stacks: string[], typeAnswered: boolean}}
 */
export const channelFromAnswers = (answers = {}) => {
  const typeAnswered = CHANNEL_TYPES.includes(answers.channel_type);
  const type = typeAnswered ? answers.channel_type : 'explainer';
  return {type, stacks: stacksOf(type), typeAnswered};
};

/** "Story (lead), Math": the stacks of a channel, the lead one marked when there is a choice. */
export const stacksLine = (c) => (c.stacks.length > 1 ? [`${stackLabel(c.stacks[0])} (lead)`, ...c.stacks.slice(1).map(stackLabel)] : c.stacks.map(stackLabel)).join(', ');

/** "Storytelling · Story (lead), Math": the kind, then its stacks. */
export const channelLine = (c) => `${typeLabel(c.type)} · ${stacksLine(c)}`;

/** True when two channels are of the same kind (the stacks follow from it). */
export const sameChannel = (a, b) => Boolean(a && b) && a.type === b.type;

/**
 * What the channel question shows for these answers: which kind is ticked, and the stacks that
 * follow from it as read-only text (empty until a kind is chosen).
 * @param {Record<string, string>} answers
 */
export const channelControls = (answers = {}) => {
  const channel = channelFromAnswers(answers);
  return {
    channel,
    channel_type: TYPE_OPTIONS.map((o) => ({...o, checked: channel.typeAnswered && o.value === channel.type})),
    stacks: channel.typeAnswered ? `Stacks: ${stacksLine(channel)}` : '',
  };
};

/** The start button of the onboarding offer, for the kind chosen there (null: none yet). */
export const offerStart = (chosen) =>
  CHANNEL_TYPES.includes(chosen) ? {disabled: false, title: ''} : {disabled: true, title: 'Choose a kind of channel first'};
