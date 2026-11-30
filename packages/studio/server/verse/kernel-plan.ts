// The plan of the job that populates the Channelverse from a style's specification sheet: which
// characters, props and sets the sheet names as recurring. One agent run with no tools returns
// the list; this module holds its schema, what makes a list acceptable, and the two prompts (the
// one that asks for the list and the one each entry is written from).
import fs from 'node:fs';
import path from 'node:path';
import {STACKS, VERSE_CATEGORIES, leadStack, VERSE_ENTRY_ID_RE, type CastKind, type ChannelInfo, type Place, type StackId, type VerseForm, type VerseRegistry} from '../../shared/types';
import {studioCliPath} from '../agent/claude';
import {PLACES_SCHEMA, validatePlaces} from '../build/places';
import {CONFIG} from '../config';
import {log} from '../log';
import type {SheetSection} from '../stylecompile/compile';
import {adapterFor, type VerseStackAdapter} from './adapters';
import {entryLine} from './search';
import {CAST_KINDS, DESCRIPTION_MAX} from './sync';

/** A plan lists at most this many entries: the most often needed ones. */
export const MAX_ENTRIES = 24;
/** How long one entry's brief may be. A sheet can describe a single place in a few thousand
 * characters (every stall, sign and distance of a town); the writer of the entry is given no more
 * than this brief, so it has to hold all of that. */
export const BRIEF_MAX = 4000;

/** One entry of a plan: what to write, and how it looks in the words of the sheet. */
export type KernelPlanEntry = {
  id: string;
  category: string;
  stack: StackId;
  form: VerseForm;
  /** A member of the math stack only. */
  kind?: CastKind;
  variants: string[];
  description: string;
  brief: string;
  /** A math place only: its geometry, written to its anchors file before its component. */
  place?: Place;
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const oneLine = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

/** The specification sheet as the style page sends it. */
export const sheetOk = (sheet: unknown): sheet is SheetSection[] =>
  Array.isArray(sheet) &&
  sheet.every((s) => isObj(s) && typeof s.title === 'string' && Array.isArray(s.items) && s.items.every((i) => isObj(i) && typeof i.id === 'string' && typeof i.label === 'string' && typeof i.answer === 'string'));

/** The stacks of `allowed` the Channelverse keeps assets of, with their adapters. */
const kept = (allowed: readonly StackId[]): VerseStackAdapter[] => allowed.map((s) => adapterFor(s)).filter((a): a is VerseStackAdapter => a !== null);

/** The schema the planning run answers in. A stack's own id grammar and the forms and variants it
 * has are checked afterwards (validateKernelPlan): a schema cannot make one field depend on another. */
export const kernelPlanSchema = (allowed: readonly StackId[]): object => {
  const stacks = kept(allowed);
  const place = PLACES_SCHEMA.items.properties;
  return {
    type: 'object',
    additionalProperties: false,
    required: ['verseEntries'],
    properties: {
      verseEntries: {
        type: 'array',
        maxItems: MAX_ENTRIES,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'category', 'stack', 'form', 'description', 'brief'],
          properties: {
            id: {type: 'string', pattern: VERSE_ENTRY_ID_RE.source},
            category: {type: 'string', enum: VERSE_CATEGORIES.map((c) => c.id)},
            stack: {type: 'string', enum: stacks.map((a) => a.stack)},
            form: {type: 'string', enum: [...new Set(stacks.flatMap((a) => a.forms))]},
            kind: {type: 'string', enum: [...CAST_KINDS]},
            variants: {type: 'array', items: {type: 'string', enum: [...new Set(stacks.flatMap((a) => a.forms.flatMap((f) => a.variantsOf(f))))]}},
            description: {type: 'string', maxLength: DESCRIPTION_MAX},
            brief: {type: 'string', maxLength: BRIEF_MAX},
            place: {type: 'object', additionalProperties: false, required: ['dimension', 'extent', 'anchors'], properties: {dimension: place.dimension, extent: place.extent, anchors: place.anchors, generator: place.generator}},
          },
        },
      },
    },
  };
};

/**
 * Reads a plan as the agent returned it. `entries`: the usable entries, in the order they are
 * written (by category, then as listed). `problems`: what makes the plan unacceptable, in
 * sentences the agent can act on; a plan with any is asked for again.
 *
 * `taken`: 'problem' for a fresh plan (an id the Channelverse already has would be built over
 * nothing, or mean something else), 'drop' for a plan that is being carried on (those entries
 * were built by the run before).
 */
export const validateKernelPlan = (raw: unknown, opts: {allowed: readonly StackId[]; registry: VerseRegistry; taken?: 'problem' | 'drop'}): {entries: KernelPlanEntry[]; problems: string[]} => {
  const problems: string[] = [];
  const list = isObj(raw) && Array.isArray(raw.verseEntries) ? raw.verseEntries : null;
  if (!list) return {entries: [], problems: ['the answer needs a "verseEntries" list (it may be empty)']};
  if (list.length > MAX_ENTRIES) problems.push(`the list has ${list.length} entries; at most ${MAX_ENTRIES} are built: keep the most often needed`);
  const inRegistry = new Set(opts.registry.entries.map((e) => e.id));
  const seen = new Set<string>();
  const entries: KernelPlanEntry[] = [];
  list.slice(0, MAX_ENTRIES).forEach((o, i) => {
    if (!isObj(o)) {
      problems.push(`entry ${i + 1} is not an object`);
      return;
    }
    const id = typeof o.id === 'string' ? o.id : '';
    const label = `entry "${id || i + 1}"`;
    const bad = (why: string) => problems.push(`${label}: ${why}`);
    const before = problems.length;
    const stack = typeof o.stack === 'string' ? o.stack : '';
    const a = (opts.allowed as readonly string[]).includes(stack) ? adapterFor(stack as StackId) : null;
    if (!a) {
      bad(`stack "${stack.slice(0, 40)}" is not one this channel may use (${kept(opts.allowed).map((x) => x.stack).join(', ')})`);
      return;
    }
    // Each stack names its files after the id, so each has its own grammar for it.
    if (!VERSE_ENTRY_ID_RE.test(id) || !a.idRe.test(id)) bad(`the id must match ${a.idRe.source} for the ${a.stack} stack`);
    else if (seen.has(id)) bad('the id is listed twice');
    else if (inRegistry.has(id)) {
      if (opts.taken === 'drop') {
        log('debug', 'verse:kernel', 'planned entry is already in the Channelverse; left out', {id});
        return;
      }
      bad('the Channelverse already has an entry of this id; leave it out, or choose another id for something else');
    }
    seen.add(id);
    const form = typeof o.form === 'string' && (a.forms as string[]).includes(o.form) ? (o.form as VerseForm) : null;
    if (!form) bad(`form "${String(o.form).slice(0, 40)}" is not one of the ${a.stack} stack (${a.forms.join(', ')})`);
    const category = typeof o.category === 'string' && VERSE_CATEGORIES.some((c) => c.id === o.category) ? o.category : null;
    if (!category) bad(`category must be one of ${VERSE_CATEGORIES.map((c) => c.id).join(', ')}`);
    const description = oneLine(o.description);
    if (!description) bad('it needs a one-line description');
    else if (description.length > DESCRIPTION_MAX) bad(`the description is longer than ${DESCRIPTION_MAX} characters`);
    const brief = typeof o.brief === 'string' ? o.brief.trim() : '';
    if (!brief) bad('it needs a brief that says how it looks');
    else if (brief.length > BRIEF_MAX) bad(`the brief is longer than ${BRIEF_MAX} characters`);

    let kind: CastKind | undefined;
    let place: Place | undefined;
    let variants: string[] = [];
    if (form) {
      const possible = a.variantsOf(form);
      if (a.stack === 'math' && form === 'member') {
        if ((CAST_KINDS as readonly unknown[]).includes(o.kind)) kind = o.kind as CastKind;
        else bad(`a math member needs a kind (${CAST_KINDS.join(', ')})`);
      }
      if (a.stack === 'math' && form === 'place') {
        if (!isObj(o.place)) bad('a math place needs its geometry ("place": dimension, extent, anchors)');
        else {
          const found = validatePlaces([{...o.place, id, description, meaning: oneLine(o.place.meaning)}], new Set(), (message) => problems.push(`${label}: ${message.replace(/^place "[^"]*": /, '')}`), () => undefined);
          place = found[0];
          if (place) variants = [place.dimension];
        }
      } else {
        const given = Array.isArray(o.variants) ? o.variants.filter((v): v is string => typeof v === 'string') : [];
        const wrong = given.filter((v) => !possible.includes(v));
        if (wrong.length) bad(`variants ${wrong.map((v) => `"${v.slice(0, 20)}"`).join(', ')} are not ones of the ${a.stack} stack (${possible.join(', ')})`);
        // In the stack's own order, the first one when none is named.
        variants = given.length ? possible.filter((v) => given.includes(v)) : possible.slice(0, 1);
        if (!variants.length && !wrong.length) bad(`it needs at least one variant (${possible.join(', ')})`);
      }
    }
    if (problems.length > before || !form || !category) return;
    entries.push({id, category, stack: a.stack, form, ...(kind ? {kind} : {}), variants, description, brief, ...(place ? {place} : {})});
  });
  const order = new Map(VERSE_CATEGORIES.map((c, i) => [c.id, i]));
  const ordered = entries.map((e, i) => ({e, i})).sort((x, y) => (order.get(x.e.category) ?? 0) - (order.get(y.e.category) ?? 0) || x.i - y.i).map((x) => x.e);
  return {entries: ordered, problems};
};

// ---------------------------------------------------------------- prompts

const promptsDir = () => path.join(CONFIG.studioDir, 'server', 'prompts');

/** A prompt template of the studio. A missing one is a broken installation: the job fails with
 * that as its error instead of asking an agent something half-said. */
const template = (name: string): string => {
  const file = path.join(promptsDir(), name);
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    log('error', 'verse:kernel', 'prompt template missing or unreadable', {file}, e);
    throw new Error(`the prompt template ${name} is missing from the studio`);
  }
};

const fill = (text: string, values: Record<string, string>): string => Object.entries(values).reduce((t, [k, v]) => t.replaceAll(`{{${k}}}`, () => v), text);

/** The sheet as the planner reads it: a heading per section, a line per answered item. */
export const sheetText = (sheet: SheetSection[]): string => {
  const out: string[] = [];
  for (const section of sheet) {
    const answered = section.items.filter((i) => i.answer.trim());
    if (!answered.length) continue;
    out.push(`## ${section.title}`);
    for (const i of answered) out.push(`- ${i.label}: ${i.answer.trim().replace(/\n+/g, ' / ')}`);
    out.push('');
  }
  return out.join('\n').trim() || '(the sheet has no answers)';
};

export type PlanPromptInput = {channel: ChannelInfo; registry: VerseRegistry; sheet: SheetSection[]; comments: string; problems: string[]};

export const planPrompt = (input: PlanPromptInput): string => {
  const stacks = kept(input.channel.stacks);
  const label = (a: VerseStackAdapter) => `${a.stack} (${STACKS[a.stack].label}${a.stack === leadStack(input.channel.type) ? ', the lead one' : ''})`;
  return fill(template('verse-kernel-plan.md'), {
    CHANNEL_TYPE: input.channel.type,
    GUIDANCE: input.channel.guidance.trim(),
    STACKS: stacks.map(label).join('; ') || '(none)',
    CATEGORIES: VERSE_CATEGORIES.map((c) => `${c.id} (${c.label})`).join(', '),
    INVENTORY: input.registry.entries.map(entryLine).join('\n') || '(nothing yet)',
    ID_RULES: stacks.map((a) => `${a.stack}: ${a.idRe.source}`).join('; '),
    FORMS: stacks.map((a) => `${a.stack}: ${a.forms.join(' | ')}`).join('; '),
    KINDS: CAST_KINDS.join(' | '),
    VARIANTS: stacks.map((a) => `${a.stack}: ${[...new Set(a.forms.flatMap((f) => a.variantsOf(f)))].join(' | ')}, default ${a.variantsOf(a.forms[0])[0]}`).join('; '),
    BRIEF_MAX: String(BRIEF_MAX),
    MAX: String(MAX_ENTRIES),
    PROBLEMS: input.problems.length ? `\nYour previous list was not usable. Fix these and answer again:\n${input.problems.map((p) => `- ${p}`).join('\n')}\n` : '',
    SHEET: sheetText(input.sheet),
    COMMENTS: input.comments.trim() ? `\n# Notes from the user\n${input.comments.trim()}\n` : '',
  });
};

/** The files an entry's agent is asked to write: one per variant. A place's anchors file is the
 * studio's, written before the agent starts. */
export const entryFiles = (e: Pick<KernelPlanEntry, 'id' | 'stack' | 'form' | 'variants'>): string[] => {
  const a = adapterFor(e.stack);
  return a ? e.variants.map((v) => a.fileOf(e.id, e.form, v)) : [];
};

export const entryPrompt = (e: KernelPlanEntry): string => {
  const one = VERSE_CATEGORIES.find((c) => c.id === e.category)?.one.toLowerCase() ?? e.category;
  const place = e.place
    ? `Its geometry is fixed and already written to shared/world/${e.id}.anchors.ts (import it, never edit it): ${e.place.dimension.toUpperCase()}, extent ${JSON.stringify(e.place.extent)}, anchors ${e.place.anchors.map((a) => `${a.name} ${JSON.stringify(a.at)}`).join(', ') || 'none'}.`
    : e.kind
      ? `Kind: ${e.kind}.`
      : '';
  return fill(template('verse-kernel-entry.md'), {
    ID: e.id,
    CATEGORY_ONE: one,
    STACK_LABEL: STACKS[e.stack].label,
    FILES: entryFiles(e).join(', '),
    DESCRIPTION: e.description,
    BRIEF: e.brief,
    PLACE: place,
    CLI: studioCliPath(),
  });
};

/** What an entry's agent is told when its work does not hold yet. */
export const repairPrompt = (e: KernelPlanEntry, findings: string[]): string =>
  [`Channelverse entry: ${e.id}`, 'The entry is not usable yet. Fix exactly these and nothing else, run the check again, then stop:', ...findings.slice(0, 20).map((f) => `- ${f}`)].join('\n');
