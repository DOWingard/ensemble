// What the agent prompts say about the look of a video. The prompt templates state how the stack
// works; they state nothing about what a video should look like. Every such statement (essence,
// mood, what each colour family stands for, which face each type role uses, the always/never
// rules, the registers, the motion) is built here from the project's style file, so a project with
// another style gives its agents another look. A field the style leaves empty produces no line,
// and a style that cannot be read produces wording that asserts nothing about the look.
import fs from 'node:fs';
import {CHANNEL_TYPES, CHANNEL_TYPE_LABELS, DEFAULT_STACK, stacksOf, type ChannelType, type StackId} from '../../shared/types';
import {log} from '../log';

/** A parsed style file. Its shape is not trusted: every read goes through the getters below. */
export type Style = Record<string, unknown>;

const CONTEXT = 'prompts:look';
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
// Style text goes into prompts as single lines, and can never form a placeholder of its own.
const oneLine = (s: string) => s.replace(/\s+/g, ' ').replace(/\{\{/g, '{ {').trim();
const noFullStop = (s: string) => s.replace(/[.\s]+$/, '');

/** Reads and parses a style file. Never throws: a file that is missing, unreadable or not a JSON
 * object is logged (warn) and gives null, which every function below takes as "nothing known". */
export const readStyleFile = (styleFile: string): Style | null => {
  const t0 = performance.now();
  let raw: string;
  try {
    raw = fs.readFileSync(styleFile, 'utf8');
  } catch (e) {
    log('warn', CONTEXT, 'the style file cannot be read; the prompts assert nothing about the look', {styleFile}, e);
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    log('warn', CONTEXT, 'the style file is not valid JSON; the prompts assert nothing about the look', {styleFile, bytes: raw.length}, e);
    return null;
  }
  if (!isObj(parsed)) {
    log('warn', CONTEXT, 'the style file does not hold an object; the prompts assert nothing about the look', {styleFile, found: Array.isArray(parsed) ? 'array' : typeof parsed});
    return null;
  }
  log('debug', CONTEXT, 'style read for the prompts', {styleFile, bytes: raw.length, ms: Math.round(performance.now() - t0)});
  return parsed;
};

/** The value at a dotted path (`color.families.orange.role`), or undefined. */
export const at = (style: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((o, k) => (isObj(o) ? o[k] : Array.isArray(o) && /^\d+$/.test(k) ? o[Number(k)] : undefined), style);

/** A string (or number) at a path as one line of text; '' when absent or of another type. */
const str = (style: unknown, path: string): string => {
  const v = at(style, path);
  if (typeof v === 'string') return oneLine(v);
  return typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
};

/** The non-empty strings of a list at a path. */
const strs = (style: unknown, path: string): string[] => {
  const v = at(style, path);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map(oneLine).filter(Boolean) : [];
};

/** "Label: a; b" from the parts that say something, or null when none does. */
const line = (label: string, ...parts: string[]): string | null => {
  const said = parts.filter(Boolean);
  return said.length ? `${label}: ${said.join('; ')}` : null;
};
const part = (prefix: string, value: string): string => (value ? `${prefix} ${value}` : '');
/** A token the style may set to null ("none") or describe: "no texture" / "texture: …" / ''. */
const noneOr = (style: unknown, path: string, name: string): string => {
  const v = at(style, path);
  if (v === null) return `no ${name}`;
  return typeof v === 'string' && v.trim() ? `${name}: ${oneLine(v)}` : '';
};
const compact = (lines: (string | null)[]): string[] => lines.filter((l): l is string => !!l);

// ---------- colours in words ----------

const rgb = (hex: string): [number, number, number] | null => {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  return m ? [parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255] : null;
};

const HUES: [number, string][] = [
  [15, 'red'],
  [45, 'orange'],
  [70, 'yellow'],
  [165, 'green'],
  [200, 'teal'],
  [245, 'blue'],
  [295, 'purple'],
  [330, 'magenta'],
  [345, 'pink'],
  [360, 'red'],
];

/** A plain name for a hex colour ("orange", "light purple", "dark grey"), '' when it is not a hex
 * colour. The family keys of the token format are fixed names, so an agent must be told which
 * colour a key really holds in this style. */
export const colourName = (hex: string): string => {
  const c = rgb(hex);
  if (!c) return '';
  const [r, g, b] = c;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d < 0.08) return l < 0.15 ? 'almost black' : l < 0.4 ? 'dark grey' : l < 0.7 ? 'grey' : l < 0.9 ? 'light grey' : 'almost white';
  const h = (60 * (max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4) + 360) % 360;
  const hue = HUES.find(([upTo]) => h < upTo)?.[1] ?? 'red';
  return `${l < 0.3 ? 'dark ' : l > 0.78 ? 'light ' : ''}${hue}`;
};

/** Whether a canvas colour reads as dark, light or in between (relative luminance). */
export const canvasTone = (hex: string): string => {
  const c = rgb(hex);
  if (!c) return '';
  const lin = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const y = 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
  return y < 0.18 ? 'dark' : y > 0.55 ? 'light' : 'mid-tone';
};

const colourNote = (hex: string): string => {
  const name = colourName(hex);
  return hex ? `${hex}${name ? `, ${name}` : ''}` : '';
};

// ---------- statements, one function per subject ----------

/** How a prompt names what the video is made for: ` for the channel "X" (essence)`, the essence
 * alone when the style names no channel, '' when it names neither. Starts with a space so it can
 * follow "an explainer video" directly. */
export const channelClause = (style: unknown): string => {
  const channel = str(style, 'meta.channel');
  const essence = noFullStop(str(style, 'meta.essence'));
  if (channel) return ` for the channel "${channel}"${essence ? ` (${essence})` : ''}`;
  return essence ? ` (the look: ${essence})` : '';
};

/** The look in a few lines: essence, mood, signature, what it must never resemble, the canvas,
 * line and illustration style, the character of its motion. */
export const lookLines = (style: unknown): string[] => {
  const canvas = str(style, 'color.neutrals.canvas') || str(style, 'surface.canvas');
  const tone = canvasTone(canvas);
  return compact([
    line('Essence', noFullStop(str(style, 'meta.essence'))),
    line('Mood', strs(style, 'meta.mood').join(', ')),
    line('Signature', noFullStop(str(style, 'meta.signature'))),
    line('Must never look like', strs(style, 'meta.antiReferences').join('; ')),
    line('Canvas', canvas ? `\`C.canvas\` ${canvas}${tone ? ` (${tone})` : ''}` : '', noneOr(style, 'surface.canvasTexture', 'texture'), part('glow:', str(style, 'surface.glow')), noneOr(style, 'surface.vignette', 'vignette')),
    line('Line and shape', str(style, 'line.character'), part('shapes:', str(style, 'line.shape.language')), part('fills:', str(style, 'line.fill.style')), part('depth:', str(style, 'line.depth'))),
    line('Illustration', str(style, 'illustration.style')),
    line('People', str(style, 'illustration.people')),
    line('Real media', str(style, 'illustration.realMedia')),
    line('Motion', str(style, 'motion.personality')),
  ]);
};

/** What the mathematical register is in this style. */
export const mathematicalLines = (style: unknown): string[] =>
  compact([
    line('Essence', noFullStop(str(style, 'registers.mathematical.essence'))),
    line('Camera', str(style, 'registers.mathematical.camera')),
    line('Ambient motion', str(style, 'registers.mathematical.ambient')),
  ]);

/** What the graphic register changes of the common tokens: [token path, what holds instead]. The
 * keys are token paths themselves ("rules.never"), so they are read as keys, not as paths. */
const graphicOverrides = (style: unknown): [string, string][] => {
  const overrides = at(style, 'registers.graphic.overrides');
  if (!isObj(overrides)) return [];
  return Object.entries(overrides)
    .filter((e): e is [string, string] => typeof e[1] === 'string' && !!e[1].trim())
    .map(([k, v]) => [k, noFullStop(oneLine(v))]);
};

/** What the graphic register is in this style: its essence, the figure look in use (and the other
 * looks the style defines), what it overrides, and what its camera may do. */
export const graphicLines = (style: unknown): string[] => {
  const base = 'registers.graphic';
  const current = str(style, `${base}.look`);
  const looks = at(style, `${base}.looks`);
  const describe = (name: string) => `\`${name}\`${part(' —', str(style, `${base}.looks.${name}.description`))}`;
  const others = isObj(looks) ? Object.keys(looks).filter((k) => k !== current) : [];
  const allowed = at(style, `${base}.camera.allowed`);
  const moves = strs(style, `${base}.camera.moves`).join(', ');
  return compact([
    line('Essence', noFullStop(str(style, `${base}.essence`))),
    line('Figure look', current ? describe(current) : ''),
    line('Other looks the style defines (only when asked for)', others.map(describe).join('; ')),
    ...graphicOverrides(style).map(([k, v]) => line(`Instead of the common \`${k}\``, v)),
    line('Camera', allowed === true ? `moves allowed${moves ? ` (${moves})` : ''}` : allowed === false ? 'no moves' : '', at(style, `${base}.camera.effects`) === false ? 'no camera effects' : ''),
    line('Idle motion', str(style, `${base}.ambient.appliesTo`)),
  ]);
};

/** What 3D looks like in this style: render look, materials, lighting, environment. */
export const threeDLines = (style: unknown): string[] =>
  compact([
    line('Render look', str(style, 'threeD.renderLook')),
    line('Materials', str(style, 'threeD.materials')),
    line('Lighting', part('key', str(style, 'threeD.lighting.key')), part('fill', str(style, 'threeD.lighting.fill')), part('specular', str(style, 'threeD.lighting.specular')), part('shadows', str(style, 'threeD.lighting.shadows'))),
    line('Environment', str(style, 'threeD.environment')),
  ]);

export type RuleGroup = {title: string; rules: string[]};

/** The style's rules: always, never, accessibility, colour. A register's exception to a never
 * rule is listed with the rule it changes. Groups without rules are left out. */
export const ruleGroups = (style: unknown): RuleGroup[] => {
  const never = strs(style, 'rules.never');
  const exception = graphicOverrides(style).find(([k]) => k === 'rules.never')?.[1] ?? '';
  return [
    {title: 'Always', rules: strs(style, 'rules.always')},
    {title: 'Never', rules: never.length && exception ? [...never, `(graphic register) ${exception}`] : never},
    {title: 'Accessibility', rules: strs(style, 'rules.accessibility')},
    {title: 'Colour', rules: strs(style, 'color.rules')},
  ].filter((g) => g.rules.length);
};

/** One entry per colour family of the style, in file order. `token` is how a prompt refers to it:
 * `F.<key>` in scene code, `<key>.primary` in a palette. */
export const familyLines = (style: unknown, form: 'token' | 'palette'): string[] => {
  const families = at(style, 'color.families');
  if (!isObj(families)) return [];
  return Object.keys(families).map((key) => {
    const primary = str(style, `color.families.${key}.primary`);
    const role = noFullStop(str(style, `color.families.${key}.role`));
    const name = form === 'token' ? `\`F.${key}\`` : `\`${key}.primary\``;
    const colour = primary ? ` (${form === 'token' ? 'primary ' : ''}${colourNote(primary)})` : '';
    return `${name}${colour}: ${role || 'the style states no role for it'}`;
  });
};

/** How the style uses the shades around the families: tints, deep shades, the rule colour. */
export const colourUsageLines = (style: unknown): string[] =>
  compact([
    line('Tints (`.tint`)', str(style, 'color.usage.tints')),
    line('Deep shades (`.deep`)', str(style, 'color.usage.deepShades')),
    line('Rule colour (`C.rule`)', str(style, 'color.usage.rule')),
  ]);

/** ` (positive ▲, negative ▼, warning !)` with each glyph's colour, or '' when the style defines
 * no semantic colours. Starts with a space so it can follow a sentence directly. */
export const semanticClause = (style: unknown): string => {
  const semantic = at(style, 'color.semantic');
  if (!isObj(semantic)) return '';
  const entries = Object.keys(semantic)
    .map((k) => {
      const glyph = str(style, `color.semantic.${k}.glyph`);
      const colour = colourNote(str(style, `color.semantic.${k}.color`));
      return glyph ? `${k} \`${glyph}\`${colour ? ` in ${colour}` : ''}` : '';
    })
    .filter(Boolean);
  return entries.length ? ` (${entries.join('; ')})` : '';
};

/** The face of each type role: family, weight, case, and what the style says the role is for. */
export const typeLines = (style: unknown): string[] => {
  const roles = at(style, 'typography.roles');
  if (!isObj(roles)) return [];
  return compact(
    Object.keys(roles).map((role) => {
      const base = `typography.roles.${role}`;
      const face = [str(style, `${base}.family`), str(style, `${base}.weight`)].filter(Boolean).join(' ');
      const textCase = str(style, `${base}.case`);
      const said = [
        face,
        part('emphasis weight', str(style, `${base}.emphasisWeight`)),
        textCase ? (/case$/i.test(textCase) ? textCase : /written/i.test(textCase) ? `case ${textCase}` : `${textCase} case`) : '',
        part('numerals', str(style, `${base}.numerals`)),
        noFullStop(str(style, `${base}.usage`)),
      ].filter(Boolean);
      return said.length ? `${role} (\`FONT.${role}\`): ${said.join('; ')}` : null;
    }),
  );
};

/** What the style says about words and numbers on screen. */
export const textLines = (style: unknown): string[] => {
  const unitRequired = at(style, 'typography.numbers.unitRequired');
  return compact([
    line('Text policy', noFullStop(str(style, 'typography.textPolicy'))),
    line('Emphasis in text', noFullStop(str(style, 'typography.emphasis'))),
    line('Numbers', unitRequired === true ? 'every number carries its unit' : unitRequired === false ? 'units are optional' : '', part('hero numbers:', str(style, 'typography.numbers.heroNumbers'))),
  ]);
};

/** The character of the motion: personality, springs, ambient motion, entrances, exits. */
export const motionLines = (style: unknown): string[] => {
  const springs = at(style, 'motion.springs');
  const entrances = at(style, 'motion.entrances');
  return compact([
    line('Personality', str(style, 'motion.personality')),
    springs === false ? 'Springs: none (no overshoot, no bounce)' : springs === true ? 'Springs: allowed' : null,
    line('Ambient motion', str(style, 'motion.ambient')),
    line('Linear motion', str(style, 'motion.easing.linear')),
    ...(isObj(entrances) ? Object.keys(entrances).map((k) => line(`Entrance of ${k}`, str(style, `motion.entrances.${k}`))) : []),
    line('Exits', str(style, 'motion.exits')),
    line('Cadence', str(style, 'motion.cadence')),
    line('Holds', str(style, 'motion.holds.note')),
  ]);
};

/** What the style says about charts, maths, diagrams and emphasis. */
export const detailLines = (style: unknown): string[] => {
  const axisRequired = at(style, 'dataviz.axisLabels.required');
  const pointers = at(style, 'emphasis.pointers');
  return compact([
    line('Chart legends', str(style, 'dataviz.legends')),
    line('Chart axes', part('ticks', str(style, 'dataviz.axes.ticks')), part('gridlines', str(style, 'dataviz.axes.gridlines'))),
    line('Axis titles', axisRequired === true ? 'required' : axisRequired === false ? 'optional' : '', str(style, 'dataviz.axisLabels.position'), part('units', str(style, 'dataviz.axisLabels.units'))),
    line('Chart marks', part('points', str(style, 'dataviz.marks.points')), part('counters:', str(style, 'dataviz.counters')), part('uncertainty:', str(style, 'dataviz.uncertainty'))),
    line('Maths', noFullStop(str(style, 'math.style')), part('colour:', noFullStop(str(style, 'math.colorCoding'))), part('placement:', noFullStop(str(style, 'math.placement')))),
    line('Derivations', noFullStop(str(style, 'math.transform.description'))),
    line('Diagram nodes', str(style, 'diagrams.nodes.shape'), part('fill', str(style, 'diagrams.nodes.fill'))),
    line('Diagram connectors', str(style, 'diagrams.connectors.path'), str(style, 'diagrams.connectors.arrowhead'), str(style, 'diagrams.connectors.flow')),
    line('Diagram layout', str(style, 'diagrams.layout'), part('labels', str(style, 'diagrams.labels.placement'))),
    line('Arrowheads', str(style, 'line.arrowhead.style'), str(style, 'line.arrowhead.use')),
    line('Callouts', str(style, 'emphasis.callouts')),
    pointers === false ? 'Pointers: none' : pointers === true ? 'Pointers: allowed' : null,
  ]);
};

// ---------- the channel ----------

// The creator's own longer texts (guidance, the story bible) keep their lines; like all style text
// they can never form a placeholder.
const verbatim = (v: unknown): string => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').replace(/\{\{/g, '{ {').trim() : '');

type StyleChannel = {type: ChannelType; stacks: StackId[]; guidance: string; bible: {title: string; text: string}[]};

/** The channel a style describes, as the prompts state it: its kind, the stacks that follow from
 * it (the lead one first), the creator's guidance and the stated parts of the story bible. Null
 * when the style has no usable channel group; the project is then built as an explainer-only one,
 * and the prompts say only that. */
export const styleChannel = (style: unknown): StyleChannel | null => {
  const type = at(style, 'channel.type');
  if (typeof type !== 'string' || !(CHANNEL_TYPES as readonly string[]).includes(type)) return null;
  const bible = [
    {title: 'Cast', text: verbatim(at(style, 'channel.bible.cast'))},
    {title: 'Recurring places', text: verbatim(at(style, 'channel.bible.places'))},
    {title: 'Recurring props', text: verbatim(at(style, 'channel.bible.props'))},
    {title: 'Tone and world rules', text: verbatim(at(style, 'channel.bible.world'))},
  ].filter((p) => p.text);
  return {type: type as ChannelType, stacks: stacksOf(type), guidance: verbatim(at(style, 'channel.guidance')), bible};
};

/** What kind of video the project is, after "an" or "one": `explainer video`, `animated story`,
 * or plainly `animated video` for a channel that makes both or states nothing. */
export const videoKind = (style: unknown): string => {
  const kind = styleChannel(style)?.type;
  return kind === 'explainer' ? 'explainer video' : kind === 'storytelling' ? 'animated story' : 'animated video';
};

/** The channel in a few lines: its kind, its stacks and the creator's guidance on choosing
 * between them. A channel with one stack has nothing to choose, so the guidance is stated only
 * when the creator gave some. In a hybrid channel the guidance decides; the lead stack is only
 * the fallback. */
export const channelBlock = (style: unknown): string => {
  const c = styleChannel(style);
  if (!c) return `Kind of channel: not stated by this project's style. Its scenes are built on the \`${DEFAULT_STACK}\` stack.`;
  const several = c.stacks.length > 1;
  const lines = [`Kind of channel: ${CHANNEL_TYPE_LABELS[c.type]}.`, `Stacks: ${c.stacks.map((id, i) => `\`${id}\`${i === 0 && several ? ' (lead)' : ''}`).join(', ')}.`];
  if (several) lines.push('Guidance from the creator on which stack suits which scene:', c.guidance || '(none given: use the lead stack unless a scene clearly needs another)');
  else if (c.guidance) lines.push('Guidance from the creator:', c.guidance);
  return lines.join('\n');
};

/** The story bible of a channel that tells stories with recurring characters and places, as its
 * own section (it starts with a blank line, so it can follow a block directly); '' for an
 * explainer channel and for a bible with nothing stated. */
export const storyBible = (style: unknown): string => {
  const c = styleChannel(style);
  if (!c || c.type === 'explainer' || !c.bible.length) return '';
  return `\n## The story bible\n\nThe creator's story bible, word for word. This video belongs to that world: who and what recurs is described here, and the world keeps these rules.\n\n${c.bible.map((p) => `### ${p.title}\n\n${p.text}`).join('\n\n')}\n`;
};

// ---------- placeholders ----------

/** What a block says when the style states nothing for it (or could not be read). */
export const NOTHING_STATED = "- (this project's style states nothing here: take the values from `@stack/style` and assume nothing else about the look)";

const bullets = (lines: string[]): string => (lines.length ? lines.map((l) => `- ${l}`).join('\n') : NOTHING_STATED);

const rulesBlock = (style: unknown): string => {
  const groups = ruleGroups(style);
  return groups.length ? groups.map((g) => `${g.title}:\n${g.rules.map((r) => `- ${noFullStop(r)}`).join('\n')}`).join('\n') : NOTHING_STATED;
};

/** The named placeholders a template may use for the look, each filled from the style. Block
 * values are Markdown bullet lists; the clauses (`FOR_CHANNEL`, `SEMANTIC_GLYPHS`, `VIDEO_KIND`)
 * are inline and the first two may be empty; `CHANNEL` is a few lines of text and `STORY_BIBLE` a
 * whole section or nothing. A null style gives blocks that assert nothing. */
export const lookVars = (style: unknown): Record<string, string> => ({
  FOR_CHANNEL: channelClause(style),
  VIDEO_KIND: videoKind(style),
  CHANNEL: channelBlock(style),
  STORY_BIBLE: storyBible(style),
  LOOK: bullets(lookLines(style)),
  LOOK_RULES: rulesBlock(style),
  LOOK_DETAILS: bullets(detailLines(style)),
  LOOK_MOTION: bullets(motionLines(style)),
  LOOK_3D: bullets(threeDLines(style)),
  REGISTER_GRAPHIC: bullets(graphicLines(style)),
  REGISTER_MATHEMATICAL: bullets(mathematicalLines(style)),
  COLOR_FAMILIES: bullets([...familyLines(style, 'token'), ...colourUsageLines(style)]),
  PALETTE_ROLES: bullets(familyLines(style, 'palette')),
  SEMANTIC_GLYPHS: semanticClause(style),
  TYPE_ROLES: bullets(typeLines(style)),
  TEXT_RULES: bullets(textLines(style)),
});

const LOOK_NAMES = Object.keys(lookVars(null));
const NAMED = new RegExp(`\\{\\{(${LOOK_NAMES.join('|')})\\}\\}`, 'g');
/** A block placeholder alone on an indented line: its lines take that indent, so a block can sit
 * inside a list item. */
const INDENTED = new RegExp(`^([ \\t]+)\\{\\{(${LOOK_NAMES.join('|')})\\}\\}[ \\t]*$`, 'gm');
/** `{{S.<path>}}`: the style's value at that path. `{{F.<path>}}`: a time in seconds at that path
 * as frames at the style's frame rate. */
const STYLE_REF = /\{\{([SF])\.([A-Za-z0-9_.]+)\}\}/g;

/** Whether a text uses any look placeholder, so callers can skip reading the style for one that does not. */
export const usesLook = (text: string): boolean => {
  NAMED.lastIndex = 0;
  STYLE_REF.lastIndex = 0;
  return NAMED.test(text) || STYLE_REF.test(text);
};

const refValue = (v: unknown): string | null => {
  if (typeof v === 'string') return oneLine(v);
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'boolean') return String(v);
  if (Array.isArray(v) && v.length && v.every((x) => typeof x === 'number')) return `[${v.join(',')}]`;
  if (Array.isArray(v) && v.length && v.every((x) => typeof x === 'string')) return v.map((x) => oneLine(x as string)).join(', ');
  return null;
};

/** Replaces `{{S.<path>}}` and `{{F.<path>}}` with the style's values. A value the style does not
 * have is replaced by the token's own name (`S.<path>`, `f(S.<path>)`), which states no value. */
export const fillStyleRefs = (text: string, style: unknown, name = 'text'): string => {
  const missing = new Set<string>();
  const fps = at(style, 'canvas.formats.landscape.fps');
  const out = text.replace(STYLE_REF, (_whole, kind: string, path: string) => {
    const v = at(style, path);
    if (kind === 'S') {
      const value = refValue(v);
      if (value !== null) return value;
      missing.add(`S.${path}`);
      return `S.${path}`;
    }
    if (typeof v === 'number' && Number.isFinite(v) && typeof fps === 'number' && fps > 0) return String(Math.round(v * fps));
    missing.add(`F.${path}`);
    return `f(S.${path})`;
  });
  // An unreadable style was already reported when it was read; here only a readable style that
  // lacks tokens a prompt names is worth a line.
  if (missing.size && style !== null && style !== undefined) log('warn', CONTEXT, 'the style lacks values a prompt names; the prompt names the tokens instead', {name, missing: [...missing]});
  return out;
};

/** Fills the look placeholders of a text from an already parsed style; other `{{…}}` stay. */
export const fillLookFrom = (text: string, style: unknown, name = 'text'): string => {
  const vars = lookVars(style);
  return fillStyleRefs(text, style, name)
    .replace(INDENTED, (_whole, indent: string, key: string) => vars[key].split('\n').map((l) => indent + l).join('\n'))
    .replace(NAMED, (_whole, key: string) => vars[key]);
};

/** Fills the look placeholders of a text (a keyword body, a project document) from a style file.
 * A text without any is returned as it is, without reading the file. Never throws. */
export const fillLook = (text: string, styleFile: string, name = 'text'): string => (usesLook(text) ? fillLookFrom(text, readStyleFile(styleFile), name) : text);
