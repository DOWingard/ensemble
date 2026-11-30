// What the prompts say per stack. A channel allows one or more stacks, and every scene is built on
// exactly one, so an agent must be told about the stacks its project has and nothing about the
// others. Three mechanisms, all here:
//
// - Regions: a template marks the passages that hold for one stack only
//   (`<!-- stack:story -->` … `<!-- /stack:story -->`, each marker alone on its line); a region
//   is kept when the channel allows that stack and removed otherwise. `stack:!story` is the
//   opposite region: what the template says instead where the channel does not have the stack.
// - Fragments: each stack ships short texts under `stacks/<id>/` (what it is for, how its scenes
//   are designed, how they are written) that the builders place into the common templates.
// - Blocks: the passages assembled from the channel itself (which stacks the director may choose
//   from and by which rules).
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {DEFAULT_STACK, STACKS, STACK_IDS, isStackId, leadStack, type ChannelBrief, type Dimension, type ProjectVisuals, type StackId} from '../../shared/types';
import {log} from '../log';
import {fillLook} from './look';

const CONTEXT = 'prompts:stack';
const STACKS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'stacks');

// ---------- regions ----------

const MARKER = /^[ \t]*<!--\s*(\/?)stack:(!?[^\s>]*)\s*-->[ \t]*$/;
const ANY_MARKER = /<!--\s*\/?stack:(!?[^\s>-]*)/;

/** Whether a text marks passages for single stacks at all (a text without any needs no channel). */
export const hasStackRegions = (text: string): boolean => ANY_MARKER.test(text);

/**
 * `text` with its stack regions resolved for a channel that allows `stacks`: a region of an
 * allowed stack stays, any other is removed, and the marker lines go in both cases; a region
 * marked `!<id>` stays exactly when the channel does not allow that stack. Where a region
 * vanishes between two blank lines, one of them goes too, so no gap is left. Regions do not nest. A marker that is not closed, not opened, nested, names no stack the studio has, or
 * shares its line with other text makes the template unusable: it throws rather than hand an
 * agent a prompt with the wrong passages.
 */
export const stackRegions = (text: string, stacks: readonly StackId[], name = 'template'): string => {
  if (!hasStackRegions(text)) return text;
  const fail = (id: string, line: number, why: string): never => {
    log('error', CONTEXT, 'template has an unbalanced stack region', {name, stack: id, line, why});
    throw new Error(`template ${name}: stack region "${id}" is not balanced`);
  };
  const out: string[] = [];
  let open: {id: string; line: number; keep: boolean} | null = null;
  let vanished = false;
  text.split('\n').forEach((line, i) => {
    const m = MARKER.exec(line);
    if (!m) {
      const stray = ANY_MARKER.exec(line);
      if (stray) fail(stray[1], i + 1, 'a marker shares its line with other text');
      if (open && !open.keep) return;
      const blank = line.trim() === '';
      if (vanished && blank && out.length && out[out.length - 1].trim() === '') {
        vanished = false;
        return;
      }
      vanished = false;
      out.push(line);
      return;
    }
    const [, closing, id] = m;
    const negated = id.startsWith('!');
    const stack = negated ? id.slice(1) : id;
    if (!isStackId(stack)) return fail(id, i + 1, `unknown stack (known: ${STACK_IDS.join(', ')})`);
    if (!closing) {
      if (open) fail(id, i + 1, `opened inside the region "${open.id}" of line ${open.line}`);
      open = {id, line: i + 1, keep: stacks.includes(stack) !== negated};
      return;
    }
    if (!open || open.id !== id) fail(id, i + 1, open ? `closes "${id}" while "${open.id}" is open` : 'closed without being open');
    else {
      vanished = !open.keep;
      open = null;
    }
  });
  const left = open as {id: string; line: number} | null;
  if (left) fail(left.id, left.line, 'never closed');
  return out.join('\n');
};

// ---------- fragments ----------

const FRAGMENT_NAME = /^[a-z][a-z-]{0,39}$/;
const LEFTOVER = /\{\{([A-Z0-9_]+)\}\}/;

/**
 * A stack's own text for one place in the common prompts (`stacks/<id>/<part>.md`), with its look
 * placeholders filled from `styleFile`, or null when the stack ships none for that place. A
 * fragment is text, not a template: a placeholder left in it after the look is filled would reach
 * an agent as it is, so that throws.
 */
export const stackFragment = (stack: StackId, part: string, styleFile: string): string | null => {
  if (!FRAGMENT_NAME.test(part)) {
    log('error', CONTEXT, 'stack fragment asked for by an invalid name', {stack, part});
    throw new Error(`stack fragment name "${part}" is not valid`);
  }
  const file = path.join(STACKS_DIR, stack, `${part}.md`);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      log('debug', CONTEXT, 'the stack ships no fragment for this place', {stack, part});
      return null;
    }
    log('error', CONTEXT, 'stack fragment unreadable', {stack, part, file}, e);
    throw new Error(`the ${STACKS[stack].label} stack's prompt fragment ${part}.md could not be read: ${(e as Error).message}`);
  }
  const name = `stacks/${stack}/${part}.md`;
  const text = fillLook(raw, styleFile, name).trim();
  const left = LEFTOVER.exec(text);
  if (left) {
    log('error', CONTEXT, 'stack fragment keeps a placeholder nothing fills', {name, placeholder: left[1]});
    throw new Error(`prompt fragment ${name}: no value for ${left[1]}`);
  }
  return text;
};

/** A fragment the prompts cannot do without: its absence is a broken installation. */
const requiredFragment = (stack: StackId, part: string, styleFile: string): string => {
  const text = stackFragment(stack, part, styleFile);
  if (text === null || !text) {
    log('error', CONTEXT, 'a stack lacks a fragment the prompts need', {stack, part});
    throw new Error(`the ${STACKS[stack].label} stack has no prompt fragment ${part}.md`);
  }
  return text;
};

// ---------- what each stack contributes ----------

export type StackParts = {
  id: StackId;
  /** The document of the stack in a project folder (the contract its scenes are written against). */
  reference: string;
  /** Director: what the stack is, when to choose it and what it asks of the treatment. */
  brief: (styleFile: string) => string;
  /** Designer: how a scene of the stack is designed in the fields of a design. '' for a stack
   * whose scenes the designer template itself describes. */
  design: (styleFile: string) => string;
  /** Designer, per scene: how the scene is staged; null for a stack whose staging follows the
   * row's register and dimension (the caller words it). */
  stagingLine: string | null;
  /** Scene writer: the stack's rules for implementing a design, replacing the rules chosen by
   * register and dimension; null for a stack that has none of its own. */
  writerRules: (styleFile: string) => string | null;
  /** Scene writer: the line of "This scene" that says what kind of scene it is. */
  kindLine: (row: {register: string; dimension: Dimension}) => string;
};

const DIM_LABEL: Record<Dimension, string> = {'2d': '2D', '3d': '3D'};

const PARTS: Record<StackId, Omit<StackParts, 'id' | 'reference'>> = {
  math: {
    brief: (styleFile) => requiredFragment('math', 'brief', styleFile),
    design: () => '',
    stagingLine: null,
    writerRules: () => null,
    kindLine: (row) => `- Register: **${row.register}** (follow that register's rules in STACK.md §8 and §11), staged in **${DIM_LABEL[row.dimension]}**.`,
  },
  story: {
    brief: (styleFile) => requiredFragment('story', 'brief', styleFile),
    design: (styleFile) => requiredFragment('story', 'design', styleFile),
    stagingLine:
      '**Story** (stack "story"): rigs on the marks of one set, under `camera3d` keys in metres, in the medium the style states. Design it as "Story scenes" (in your first message) says: one place, a layer per character and acting prop, `lines` for who speaks, no on-screen text.',
    writerRules: (styleFile) => requiredFragment('story', 'writer', styleFile),
    kindLine: () => '- Stack: **story**. STORY.md (in the project folder) is this scene\'s contract; the rules under "How to implement the design" say how a design becomes a story scene.',
  },
};

/** Everything the prompts take from one stack. */
export const stackParts = (id: StackId): StackParts => ({id, reference: STACKS[id].docs.project.stack, ...PARTS[id]});

// ---------- blocks built from the channel ----------

type Channel = Pick<ChannelBrief, 'type' | 'stacks'>;
const leadFirst = (c: Channel): StackId[] => {
  const lead = leadStack(c.type);
  return [lead, ...c.stacks.filter((id) => id !== lead)];
};
const tick = (id: string) => `\`${id}\``;

/**
 * The director's section on stacks, with its heading: which stacks the channel has, what each is
 * for and the rules of choosing between them. '' for a channel with the default stack alone,
 * whose director prompt describes that stack throughout and has nothing to choose.
 */
export const stacksDirectorBlock = (channel: Channel, styleFile: string): string => {
  const ids = leadFirst(channel);
  if (ids.length === 1 && ids[0] === DEFAULT_STACK) return '';
  if (ids.length === 1) {
    const id = ids[0];
    return `## Stacks\n\nA stack is the toolkit a scene is drawn and animated with. Every scene of this video is built on the ${tick(id)} stack: set \`stack\` to "${id}" on every scene, cast member and place.\n\n${stackParts(id).brief(styleFile)}\n`;
  }
  const lead = ids[0];
  const briefs = ids.map((id) => `### ${tick(id)}${id === lead ? ' (lead)' : ''}\n\n${stackParts(id).brief(styleFile)}`).join('\n\n');
  const others = ids.filter((id) => id !== DEFAULT_STACK).map(tick).join(' or ');
  const rules = [
    channel.type === 'hybrid'
      ? `The creator's guidance (under "The channel") decides which stack a scene is built on. Where it says nothing about a scene, use ${tick(lead)}.`
      : `The lead stack is ${tick(lead)}. Choose another stack only where the creator's guidance (under "The channel") or the scene itself calls for it.`,
    'One scene uses one stack; set `stack` on every scene.',
    'A scene may change stack inside an act (a chart cut into a story, and back). Such a change is always a plain `cut`, never `match` or `camera`: nothing carries across it, and the scene after the insert picks the story up where it was left.',
    'Cast members and places are built for one stack and name it (`stack`). A scene shows only cast members and places of its own stack; something seen on two stacks is two entries with different ids.',
    ...(channel.stacks.includes(DEFAULT_STACK) ? [`\`register\`, \`registerWhy\` and \`dimension\` are chosen for ${tick(DEFAULT_STACK)} scenes only; leave them out of ${others} scenes.`] : []),
  ];
  return `## Stacks\n\nA stack is the toolkit a scene is drawn and animated with. This channel has ${ids.length} stacks; every scene is built on exactly one of them, and you choose which (\`stack\`).\n\n${briefs}\n\nRules for choosing:\n\n${rules.map((r) => `- ${r}`).join('\n')}\n`;
};

/**
 * The designer's section on the stacks other than the default one, with its heading: how a scene
 * of each is designed. '' when the channel has none (the designer template describes the default
 * stack itself).
 */
export const stackDesignBlock = (channel: Channel, styleFile: string): string => {
  const blocks = leadFirst(channel)
    .map((id) => stackParts(id).design(styleFile))
    .filter(Boolean);
  if (!blocks.length) return '';
  const several = channel.stacks.length > 1;
  const intro = several
    ? 'Each scene is built on one stack (the `stack` of its row in the treatment, repeated in its block under "Staging"). Copy it into the design\'s `stack`. A scene of the `math` stack is designed as this prompt says everywhere else; for a scene of another stack, what follows replaces the rules on layers, camera, registers and text.'
    : 'Every scene of this video is built on one stack. What follows says how its scenes are designed, and replaces the rules on layers, camera, registers and text given elsewhere in this prompt.';
  return `## Stacks\n\n${intro}\n\n${blocks.join('\n\n')}\n`;
};

const MATHS_DIMENSION =
  'Mathematical scenes are not governed by this choice: give them "3d" only when the maths itself is three-dimensional (a surface, a solid, a vector field or trajectory in space), otherwise "2d".';

/**
 * The director's section on 2D and 3D staging for the creator's visuals choice, with its heading.
 * The choice governs scenes of the default stack only, so the section is '' for a channel without
 * that stack, and says whose scenes it is about where the channel has others too.
 */
export const visualsDirectorBlock = (visuals: ProjectVisuals, channel: Channel = {type: 'explainer', stacks: [DEFAULT_STACK]}): string => {
  if (!channel.stacks.includes(DEFAULT_STACK)) return '';
  const pick: Record<ProjectVisuals, string> = {
    '2d': 'The creator chose **2D**. Every graphic scene is flat (`dimension` "2d"): SVG figures, props and sets under the 2D camera.',
    '3d': 'The creator chose **3D**. Every graphic scene is staged in a 3D world (`dimension` "3d"): figures, props, buildings and sets in world metres under a moving 3D camera, so use what depth gives you: establishing shots from height, dolly-ins, tracking alongside a walking figure, orbits, crane moves, scale reveals with real distance.',
    mixed:
      'The creator chose **mixed**: choose each graphic scene\'s `dimension`. Use "3d" where depth carries the point (scale and distance, a place the camera travels through, crowds in space, establishing shots of the world, the set pieces) and "2d" where a flat picture reads faster (a single character beat, a symbolic or diagrammatic metaphor, a close gesture). Keep acts coherent: change dimension at an act boundary or on a deliberate cut, never on a `camera` transition (a camera move cannot cross a change of dimension; it becomes a cut). A scene that cuts across a change of dimension continues the same place, objects and screen direction in the other medium.',
  };
  const layout3d =
    'When any scene is 3D, the places its scenes happen in are 3D places (`world.places` with `dimension` "3d": extent and anchors in metres, y up, the ground at y 0, +z toward the default viewer, figures 1.8 m tall). Positions live only in places: every recurring position (where a tower, a shop front or a founder stands, where the camera looks from) is an anchor, never a rule. The rules keep the size of recurring objects (a shop 6 m wide, a tower 40 m tall) and screen direction (who stands toward −x / left). 3D designers copy these numbers, so cuts line up.' +
    (visuals === 'mixed' ? ' A place lives in one dimension: a part of the world seen in both gets a 2D and a 3D place with the same left-to-right order and relative sizes, so a cut between the dimensions keeps the world in place.' : '');
  const several = channel.stacks.length > 1;
  const heading = several ? `## Staging of ${DEFAULT_STACK} scenes: 2D or 3D` : '## Staging: 2D or 3D';
  const scope = several ? `This section is about scenes of the ${tick(DEFAULT_STACK)} stack only; a scene of another stack is staged the one way its stack does.\n\n` : '';
  return `${heading}\n\n${scope}${pick[visuals]} ${MATHS_DIMENSION}${visuals === '2d' ? '' : `\n\n${layout3d}`}\n`;
};
