// The agent roles (Scribe's script agent and the agents of a Studio build) and what each may be set to.

export const EFFORTS = /** @type {const} */ (['low', 'medium', 'high', 'xhigh', 'max']);
/** Aliases the Claude Code CLI resolves to the latest model of each family. */
export const MODEL_ALIASES = /** @type {const} */ (['sonnet', 'opus', 'fable', 'haiku']);
/** A full model name typed by the user: letters, digits and the punctuation model ids use. */
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/\[\]-]{2,99}$/;

/**
 * `env`: the development override variables, most specific first; the first one that is set wins
 * over the settings file. `quality`: the roles that decide most of a video's quality.
 */
export const ROLES = /** @type {const} */ ([
  {id: 'scribe', label: 'Script agent', does: 'Answers and edits the script in the Scribe chat.', env: {model: ['SCRIBE_MODEL'], effort: ['SCRIBE_EFFORT']}, quality: false},
  {id: 'director', label: 'Director', does: 'Writes the treatment: the acts, the story and what each scene is for.', env: {model: ['STUDIO_DIRECTOR_MODEL', 'STUDIO_MODEL'], effort: ['STUDIO_DIRECTOR_EFFORT', 'STUDIO_EFFORT']}, quality: true},
  {id: 'designer', label: 'Designers', does: 'Design every scene of an act: layout, motion and timing.', env: {model: ['STUDIO_DESIGNER_MODEL', 'STUDIO_MODEL'], effort: ['STUDIO_DESIGNER_EFFORT', 'STUDIO_EFFORT']}, quality: true},
  {id: 'cast', label: 'Cast writer', does: 'Writes the shared characters, props and places the scenes reuse.', env: {model: ['STUDIO_DESIGNER_MODEL', 'STUDIO_MODEL'], effort: ['STUDIO_EFFORT']}, quality: false},
  {id: 'writer', label: 'Scene writers', does: 'Turn each design into scene code.', env: {model: ['STUDIO_MODEL'], effort: ['STUDIO_EFFORT']}, quality: false},
  {id: 'critic', label: 'Critic', does: 'Reviews rendered frames and asks for fixes.', env: {model: ['STUDIO_CRITIC_MODEL', 'STUDIO_MODEL'], effort: ['STUDIO_EFFORT']}, quality: false},
  {id: 'auditor', label: 'Continuity auditor', does: 'Checks that scenes inside an act join without a visible seam.', env: {model: ['STUDIO_AUDIT_MODEL', 'STUDIO_MODEL'], effort: ['STUDIO_AUDIT_EFFORT', 'STUDIO_EFFORT']}, quality: false},
  {id: 'chat', label: 'Chat edits', does: 'Makes the changes you ask for in the Studio chat.', env: {model: ['STUDIO_MODEL'], effort: ['STUDIO_EFFORT']}, quality: false},
  {id: 'promo', label: 'Shorts and thumbnails', does: 'Writes the Shorts and thumbnails in the Assets tab.', env: {model: ['STUDIO_PROMO_MODEL', 'STUDIO_MODEL'], effort: ['STUDIO_PROMO_EFFORT', 'STUDIO_EFFORT']}, quality: false},
  {id: 'styleCompiler', label: 'Style compiler', does: 'Turns the specification sheet into style tokens.', env: {model: ['STUDIO_STYLE_MODEL', 'STUDIO_MODEL'], effort: ['STUDIO_STYLE_EFFORT', 'STUDIO_EFFORT']}, quality: false},
  {id: 'channelverse', label: 'Channelverse', does: 'Builds and edits the shared characters, props and sets every video can use.', env: {model: ['STUDIO_VERSE_MODEL', 'STUDIO_MODEL'], effort: ['STUDIO_VERSE_EFFORT', 'STUDIO_EFFORT']}, quality: false},
  {id: 'soundDesigner', label: 'Sound designer', does: 'Adds ambience and sound effects to each scene when "Fill audio FX" is on.', env: {model: ['STUDIO_SOUND_MODEL', 'STUDIO_MODEL'], effort: ['STUDIO_SOUND_EFFORT', 'STUDIO_EFFORT']}, quality: false},
]);

export const ROLE_IDS = ROLES.map((r) => r.id);

/** What every role starts at in a new settings file. */
export const DEFAULT_ROLE = Object.freeze({model: 'sonnet', effort: 'medium'});

/**
 * Checks one role setting. Returns the reason it is invalid, or null.
 * @param {unknown} value
 */
export const roleProblem = (value) => {
  if (!value || typeof value !== 'object') return 'must be an object with a model and an effort';
  const {model, effort} = /** @type {{model?: unknown, effort?: unknown}} */ (value);
  if (typeof model !== 'string' || !model) return 'the model is missing';
  if (!(/** @type {readonly string[]} */ (MODEL_ALIASES).includes(model)) && !MODEL_ID_RE.test(model)) return `"${model}" is neither a model alias (${MODEL_ALIASES.join(', ')}) nor a model name`;
  if (typeof effort !== 'string' || !(/** @type {readonly string[]} */ (EFFORTS).includes(effort))) return `the effort must be one of ${EFFORTS.join(', ')}`;
  // The aliases always resolve to a current model, and every current model takes all five levels.
  // Only older models named in full have a shorter range; the CLI would reject these mid-build.
  if (/(?:sonnet|haiku)-4-5/.test(model) && effort !== 'medium') return `${model} has no effort setting; leave it at medium (it is not sent)`;
  if (/opus-4-5/.test(model) && (effort === 'xhigh' || effort === 'max')) return `effort "${effort}" is not available on ${model}; choose low, medium or high`;
  if (/(?:opus|sonnet)-4-6/.test(model) && effort === 'xhigh') return `effort "xhigh" is not available on ${model}; choose high or max`;
  return null;
};
