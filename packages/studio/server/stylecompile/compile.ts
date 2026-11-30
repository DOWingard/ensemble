// Turns the specification sheet's answers into a style. Values the answers state outright are
// copied by code; the rest is derived by one agent run that returns a list of changes to the
// base style. The result is checked against the format's schema and for legibility; what fails
// is sent back to the same conversation, twice at most.
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {carriedFonts, describeProblems, stacksOf, validateStyle, type StyleProblem} from 'channel-stack/style/index.mjs';
import type {ClaudeResult, ClaudeRunOptions} from '../agent/claude';
import {CONFIG, roleSetting} from '../config';
import {log} from '../log';
import {contrast, lookProblems, passingShade, repairLegibility, TEXT_MIN, type ShadeRepair} from './contrast';
import {exactTokens, statedChanges, type Answers, type Change} from './stated';

export type SheetSection = {title: string; items: {id: string; label: string; answer: string}[]};
export type CompileInput = {
  /** The sheet as the user sees it: sections with their questions and answers (answered or not). */
  sheet: SheetSection[];
  /** Free text the user added outside any question. */
  comments?: string;
  run: (opts: ClaudeRunOptions) => Promise<ClaudeResult>;
  signal?: AbortSignal;
  onProgress?: (stage: string) => void;
};
export type CompileResult = {
  ok: boolean;
  style: Record<string, unknown>;
  summary: string;
  /** Paths changed against the base style, with where each came from. */
  changed: {path: string; from: 'sheet' | 'derived'}[];
  /** What still fails after the last attempt; empty when ok. */
  problems: StyleProblem[];
  /** Colours the agent chose that were moved to their nearest readable shade. */
  adjusted: ShadeRepair[];
  /** Agent runs made: 0 when the answers themselves make the style fail, so no run could fix it. */
  attempts: number;
  costUsd: number;
  model: string;
  effort: string;
  ms: number;
};

export const MAX_CORRECTIONS = 2;
const TIMEOUT_MS = 12 * 60_000;

/** Tokens the agent may not change: the format itself, the channel the user chose (its kind, the
 * guidance and the story bible are copied from the answers and never reinterpreted) and values the
 * renderer is tuned around. */
const LOCKED = ['version', 'units', 'channel', 'canvas.formats', 'finish', 'threeD.lighting.rig', 'threeD.mix', 'registers.graphic.figure', 'math.renderer', 'transitions.scene.type'];
const under = (p: string, group: string) => p === group || p.startsWith(`${group}.`);
const locked = (p: string) => LOCKED.some((l) => under(p, l) || l.startsWith(`${p}.`));

/** The look group of the story stack: compiled only for a channel whose kind uses that stack. */
const STORY_GROUP = 'story';
const usesStory = (style: Record<string, any>): boolean => stacksOf(style.channel?.type).includes('story');

const OUTPUT_SCHEMA = {
  type: 'object',
  required: ['summary', 'changes'],
  additionalProperties: false,
  properties: {
    summary: {type: 'string', description: 'Two or three sentences: the look this style gives, in plain words.'},
    changes: {
      type: 'array',
      items: {
        type: 'object',
        required: ['path', 'json'],
        additionalProperties: false,
        properties: {
          path: {type: 'string', description: 'Dotted path of an existing token, e.g. color.neutrals.canvas'},
          json: {type: 'string', description: 'The new value, written as JSON (a string value includes its quotes)'},
        },
      },
    },
  },
} as const;

export const baseStyleFile = () => path.join(CONFIG.stackDir, 'style', 'neutral.style.json');

const setAt = (style: Record<string, any>, dotted: string, value: unknown): string | null => {
  const keys = dotted.split('.');
  let node: any = style;
  for (const key of keys.slice(0, -1)) {
    if (!node || typeof node !== 'object' || Array.isArray(node) || !(key in node)) return 'is not a token of the style format';
    node = node[key];
  }
  const last = keys.at(-1) as string;
  if (!node || typeof node !== 'object' || Array.isArray(node) || !(last in node)) return 'is not a token of the style format';
  node[last] = value;
  return null;
};

/** Applies the agent's changes; returns the paths applied and what could not be. A change under
 * the story group is left out, without a correction round, when the channel does not use the story
 * stack: the base values are what such a style keeps. */
const applyChanges = (style: Record<string, any>, raw: unknown, story: boolean, trace: string): {applied: string[]; problems: StyleProblem[]} => {
  const applied: string[] = [];
  const problems: StyleProblem[] = [];
  const changes = (raw as {changes?: unknown})?.changes;
  if (!Array.isArray(changes)) return {applied, problems: [{path: '(output)', message: 'has no list of changes'}]};
  for (const c of changes as {path?: unknown; json?: unknown}[]) {
    if (typeof c?.path !== 'string' || typeof c?.json !== 'string') {
      problems.push({path: String(c?.path ?? '(change)'), message: 'needs a path and a JSON value'});
      continue;
    }
    if (locked(c.path)) {
      problems.push({path: c.path, message: 'is fixed and cannot be changed; leave it out'});
      continue;
    }
    if (!story && under(c.path, STORY_GROUP)) {
      log('warn', 'style-compile', 'change to a story token left out: the channel does not use the story stack', {trace, path: c.path});
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(c.json);
    } catch {
      problems.push({path: c.path, message: 'has a value that is not JSON (write strings with their quotes)'});
      continue;
    }
    const failed = setAt(style, c.path, value);
    if (failed) problems.push({path: c.path, message: failed});
    else applied.push(c.path);
  }
  return {applied, problems};
};

const sheetText = (sheet: SheetSection[], comments?: string): string => {
  const out: string[] = [];
  for (const section of sheet) {
    const answered = section.items.filter((i) => i.answer.trim());
    if (!answered.length) continue;
    out.push(`### ${section.title}`);
    for (const i of answered) out.push(`- **${i.label}** (\`${i.id}\`): ${i.answer.trim().replace(/\n+/g, ' / ')}`);
    out.push('');
  }
  if (comments?.trim()) out.push('### Notes from the user', comments.trim(), '');
  return out.join('\n');
};

/** The base style as the agent is shown it: with the channel as the answers set it (the group it is
 * told to read), and without the story group when the channel does not use the story stack, so
 * nothing invites a change to tokens that stay at their base values. */
const shownBase = (base: Record<string, unknown>, channel: unknown, story: boolean): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(base)
      .filter(([k]) => story || k !== STORY_GROUP)
      .map(([k, v]) => [k, k === 'channel' ? channel : v]),
  );

const STORY_TOKENS = `- The \`story\` group is the look of the story stack, which stages scenes as flat cards standing in a lit 3D world. Start from \`story.medium\`: what the world is made of, in words (cut paper, clean flat vector, painted cards, or anything else the answers describe). Every other token of the group follows the medium and states nothing a different medium would not: the swatches every piece is drawn from (\`story.swatches\`, 6 to 24 colours from light to dark), what is behind the cards and the haze towards it, the surface texture (\`story.grain\`, 0 for none), the shadow a piece casts on the card beneath it and the light that throws one card's shadow onto the cards behind, the rim at each outline, how irregular outlines are (\`story.edge.wobble\`, 0 for exact), what a colour turns towards in shade and light, how drawings move (\`story.exposure\` and \`story.jitter\`, 0 for none), and the colours of ink and faces. A clean flat medium has no grain, no wobble and no jitter; a handmade one has as much as the answers ask for. Derive it from the answers about the scene look and keep it in one world with the neutrals and the families. When \`story.medium\` is already set from the answers, keep it word for word. Colours are \`#rrggbb\`, every \`alpha\` and \`story.grain.amount\` is between 0 and 1, \`story.exposure.rate\` is 6 to 30 drawings a second, \`story.sun.radius\` is 0 to 8, directions are lists of numbers that are not all zero, and \`story.fog.far\` is greater than \`story.fog.near\`.`;
const NO_STORY_TOKENS = `- This channel does not use the story stack. The \`story\` group of the style is not shown and keeps its base values: return no change under \`story\`.`;

/** What the questionnaire of each kind of channel leaves to the compiler. */
const SHEET_SCOPE: Record<string, string> = {
  explainer: `- This channel answered the explainer questionnaire: palette, charts, diagrams, notation, 3D and emphasis are asked directly. Follow those answers.`,
  storytelling: `- This channel answered the storytelling questionnaire: its videos are visuals of scenes, not visualisations of explanations; it may still use 3D for scenes. It asks no palette and nothing about charts, diagrams, notation or emphasis. Derive the colour families, neutrals, categorical, sequential, diverging and semantic colours from the look the answers describe (the medium, the swatches, the colour feel, the mood and the axes), so every colour belongs to the same world. Give the chart, diagram, notation, 3D visualisation and emphasis tokens quiet values in harmony with that look: they are used only when a scene cuts to the math stack.`,
  hybrid: `- This channel answered both questionnaires: the explainer answers decide the palette, charts, diagrams and notation; the storytelling answers decide the scene look and the world. Keep the two looks in one family of colours.`,
};

const firstPrompt = (input: CompileInput, base: Record<string, unknown>, stated: Change[], fonts: Record<string, number[]>, channel: unknown, story: boolean): string =>
  `You are the style compiler of a video application. A user has described their channel and how its videos should look by answering a specification sheet. Turn the answers into the application's style tokens.

You are given the base style: a complete, valid, deliberately plain style (shown with the channel the answers chose). Return the list of changes that turn it into the user's style. Every token you do not change keeps its base value.

## The user's answers

${sheetText(input.sheet, input.comments) || '(the sheet is empty)'}

## Values already set from the answers (fixed; do not change these, make everything else agree with them)

${stated.length ? stated.map((c) => `- \`${c.path}\` = ${JSON.stringify(c.value)}`).join('\n') : '(none)'}

## What the tokens are

- Colours, type, line weights, durations, easings and the like are read by the renderer: they decide the picture.
- The prose tokens (descriptions, rules, policies, usage notes) are read by the agents that later write each scene. Write them as short, direct instructions those agents can follow. They are the only place the user's intent reaches those agents, so carry over what the answers say about illustration, diagrams, charts, 3D, motion, camera, emphasis and brand.
- Sound is set outside this sheet: return no change under \`sound\`.
- The \`channel\` group says what kind of channel this is (\`type\`: \`explainer\`, \`storytelling\` or \`hybrid\`), the user's guidance on which stack suits which scene, and the story bible (\`bible\`: its cast, places, props and world). The animation stacks follow from the kind: this channel's scenes are built on ${stacksOf((channel as {type?: unknown})?.type).map((id) => `\`${id}\``).join(' and ')}. It is already set from the answers. Read it to judge every other token: the same words ask for a different look on a channel of explainers than on a storytelling channel.
${SHEET_SCOPE[(channel as {type?: string})?.type ?? 'explainer'] ?? SHEET_SCOPE.explainer}
${story ? STORY_TOKENS : NO_STORY_TOKENS}
- The three colour families keep their keys (\`purple\`, \`orange\`, \`green\`) whatever colours they hold: the keys are names in the format, not hues. Give each family the hue the user's palette calls for, write its \`role\` to say what it stands for, and keep every other colour token (categorical, sequential, diverging, semantic, annotation, the graphic looks) consistent with the neutrals and the families.

## Rules

1. Change every token the answers bear on, directly or by implication (a "warm, handmade, light" look changes the canvas, the neutrals, the families, the line character and the motion, not only the tokens named after those words). Where the answers are silent, keep the base value unless it would clash with the rest.
2. A path must be an existing token of the base style, written with dots (\`color.neutrals.canvas\`). To change a list, give the whole new list at the list's path; its items keep the shape of the base's items.
3. Each value is JSON of the same type as the base value: a string stays a string, a number a number, null may stay null. Colours are \`#RRGGBB\`.
4. Legibility: text colours (\`color.neutrals.text\`, \`textSecondary\`) need a contrast of at least 4.5:1 against both \`color.neutrals.canvas\` and \`color.neutrals.panel\`; each family's \`primary\` and \`tint\` at least 3:1 against the canvas; a graphic look's \`figure\` at least 3:1 against its \`backdrop\` (or the canvas when the backdrop is null). Compute it; do not guess.
5. Fonts: a type role's \`family\` is one of ${Object.entries(fonts).map(([name, weights]) => `${name} (${weights.join(', ')})`).join('; ')}, and its weights must be ones that family has. When the user asks for a font that is not in this list, choose the closest one that is.
6. Fixed tokens you must not change: ${LOCKED.map((l) => `\`${l}\``).join(', ')}. Never change anything under \`channel\`, whatever the answers suggest.
7. Lengths are pixels in a 1920×1080 frame and times are seconds, as the base's \`units\` say. Keep the type scale's steps consistent with its ratio and base, and nothing below \`typography.scale.minimum\`.
8. Do not invent content the user did not ask for: no channel name, slogans or subject matter of your own.

Return the changes and a short summary through the structured output. Do not explain your reasoning in the text.

## The base style

\`\`\`json
${JSON.stringify(shownBase(base, channel, story))}
\`\`\`
`;

const TEXT_INKS = ['color.neutrals.text', 'color.neutrals.textSecondary'];
const GROUNDS = ['color.neutrals.canvas', 'color.neutrals.panel'];

/**
 * Text colours the answers fix that cannot be read on the grounds behind them, as problems that
 * name the answer to change and the nearest shade that would pass. `final`: against every ground
 * (the agent was asked to move the free ones and did not); otherwise only against the grounds the
 * answers also fix, which leave no way out.
 */
const fixedInkProblems = (style: Record<string, any>, stated: Change[], labels: Map<string, string>, final: boolean): StyleProblem[] => {
  const fixed = new Map(stated.map((c) => [c.path, c.from]));
  const n = style.color?.neutrals ?? {};
  const out: StyleProblem[] = [];
  for (const ink of TEXT_INKS) {
    const from = fixed.get(ink);
    const fg = n[ink.split('.').at(-1)!];
    if (!from || typeof fg !== 'string') continue;
    // Before any run only the fixed grounds count: the agent sets the others.
    const grounds = GROUNDS.filter((g) => final || fixed.has(g))
      .map((g) => ({path: g, bg: n[g.split('.').at(-1)!] as unknown}))
      .filter((g): g is {path: string; bg: string} => typeof g.bg === 'string' && /^#[0-9a-fA-F]{6}$/.test(g.bg));
    const failing = grounds.filter((g) => contrast(fg, g.bg) < TEXT_MIN);
    if (!failing.length) continue;
    const against = failing.map((g) => `${contrast(fg, g.bg).toFixed(2)}:1 against ${g.path} (${g.bg})`).join(' and ');
    const shade = passingShade(fg, grounds.map((g) => g.bg), TEXT_MIN);
    out.push({
      path: ink,
      message: `is ${fg}, fixed by your answer to "${labels.get(from) ?? from}", and has a contrast of ${against}; text needs at least ${TEXT_MIN}:1. Change that answer${shade ? `: ${shade} is the nearest shade that passes on these backgrounds` : ''}`,
    });
  }
  return out;
};

const feedbackPrompt = (problems: StyleProblem[], fixed: Set<string>): string =>
  `The style cannot be used yet. Fix every problem below and return only the changes needed for that (the changes you made before are kept), with the summary again, through the structured output.

${problems.map((p) => `- \`${p.path}\` ${p.message}${fixed.has(p.path) && TEXT_INKS.includes(p.path) ? ' (this colour is fixed by the answers: change the backgrounds it stands on instead)' : ''}`).join('\n')}`;

export const compileStyle = async (input: CompileInput): Promise<CompileResult> => {
  const t0 = performance.now();
  const trace = randomUUID().slice(0, 8);
  const role = roleSetting('styleCompiler');
  const fonts = carriedFonts();
  let base: Record<string, any>;
  try {
    base = JSON.parse(fs.readFileSync(baseStyleFile(), 'utf8'));
  } catch (e) {
    log('error', 'style-compile', 'the base style cannot be read', {file: baseStyleFile(), trace}, e);
    throw new Error(`the base style cannot be read: ${(e as Error).message}`);
  }
  const answers: Answers = Object.fromEntries(input.sheet.flatMap((s) => s.items.map((i) => [i.id, i.answer])));
  const stated = statedChanges(answers, base, fonts);
  const style: Record<string, any> = structuredClone(base);
  const applyStated = () => {
    for (const c of stated) setAt(style, c.path, c.value);
  };
  applyStated();
  // The channel is the user's own choice and locked for the agent, so a problem in it (a kind the
  // format does not know) can only be put right in the answers: say so before an agent run is
  // spent on it.
  const channelProblems = validateStyle(style).problems.filter((p) => under(p.path, 'channel'));
  if (channelProblems.length) {
    log('error', 'style-compile', 'the channel answers do not describe a valid channel; nothing was compiled', {trace, problems: channelProblems});
    throw new Error(`the channel answers contradict each other: ${describeProblems(channelProblems)}`);
  }
  // Exact values the format cannot hold would be dropped silently by a run: say so before one.
  const exactProblems = exactTokens(answers, base).problems;
  if (exactProblems.length) {
    log('error', 'style-compile', 'the exact token values are not valid; nothing was compiled', {trace, problems: exactProblems});
    throw new Error(`the exact token values cannot be used: ${describeProblems(exactProblems)}`);
  }
  // A text colour the answers fix on a background they also fix: no agent run can change either.
  const labels = new Map(input.sheet.flatMap((s) => s.items.map((i) => [i.id, i.label] as [string, string])));
  const unreadable = fixedInkProblems(style, stated, labels, false);
  if (unreadable.length) {
    log('warn', 'style-compile', 'the answers fix colours that cannot be read together; nothing was compiled', {trace, problems: describeProblems(unreadable)});
    return {ok: false, style, summary: '', changed: stated.map((c) => ({path: c.path, from: 'sheet' as const})), problems: unreadable, adjusted: [], attempts: 0, costUsd: 0, model: role.model, effort: role.effort, ms: Math.round(performance.now() - t0)};
  }
  const story = usesStory(style);
  const answered = input.sheet.reduce((n, s) => n + s.items.filter((i) => i.answer.trim()).length, 0);
  log('info', 'style-compile', 'compile started', {trace, answered, stated: stated.length, channel: style.channel?.type, stacks: stacksOf(style.channel?.type), story, model: role.model, effort: role.effort});

  const derived = new Set<string>();
  const statedPaths = new Set(stated.map((c) => c.path));
  const adjusted = new Map<string, ShadeRepair>();
  let summary = '';
  let costUsd = 0;
  let attempts = 0;
  let problems: StyleProblem[] = [];
  const sessionId = randomUUID();
  const runOptions: ClaudeRunOptions = {
    label: `style-compile:${trace}`,
    cwd: CONFIG.stackDir,
    prompt: firstPrompt(input, base, stated, fonts, style.channel, story),
    tools: '',
    jsonSchema: OUTPUT_SCHEMA,
    model: role.model,
    effort: role.effort,
    timeoutMs: TIMEOUT_MS,
    signal: input.signal,
  };
  for (let round = 0; round <= MAX_CORRECTIONS; round++) {
    attempts = round + 1;
    input.onProgress?.(round === 0 ? 'Deriving the style from your answers…' : `Correcting ${problems.length} problem${problems.length === 1 ? '' : 's'} (round ${round} of ${MAX_CORRECTIONS})…`);
    const t1 = performance.now();
    const result = await input.run(round === 0 ? {...runOptions, sessionId} : {...runOptions, prompt: feedbackPrompt(problems, new Set(stated.map((c) => c.path))), resume: sessionId});
    costUsd += result.costUsd ?? 0;
    if (!result.ok) {
      log('error', 'style-compile', 'the compiler run failed', {trace, round, error: result.error, ms: Math.round(performance.now() - t1)});
      throw new Error(`the style compiler could not finish: ${result.error ?? 'no result'}`);
    }
    const out = applyChanges(style, result.structured, story, trace);
    for (const p of out.applied) derived.add(p);
    // What the sheet states outright wins over anything derived.
    applyStated();
    // Colours the answers do not fix are made readable here; only what code cannot settle goes back.
    for (const r of repairLegibility(style, statedPaths)) {
      derived.add(r.path);
      adjusted.set(r.path, {...r, from: adjusted.get(r.path)?.from ?? r.from});
      log('warn', 'style-compile', 'a colour was too faint to read and moved to its nearest readable shade', {trace, round, ...r});
    }
    if (typeof (result.structured as {summary?: unknown})?.summary === 'string') summary = (result.structured as {summary: string}).summary;
    problems = [...out.problems, ...validateStyle(style).problems, ...lookProblems(style)];
    log(problems.length ? 'warn' : 'info', 'style-compile', problems.length ? 'the compiled style has problems' : 'the compiled style is valid', {
      trace,
      round,
      applied: out.applied.length,
      problems: problems.length,
      first: describeProblems(problems, 3),
      costUsd: result.costUsd,
      ms: Math.round(performance.now() - t1),
    });
    if (!problems.length) break;
    // Once the agent has been asked to fix them, problems left only on colours the answers fix
    // are the user's to resolve: stop instead of spending more runs, and say which answer.
    const own = fixedInkProblems(style, stated, labels, true);
    const ownPaths = new Set(own.map((p) => p.path));
    if (round >= 1 && own.length && problems.every((p) => ownPaths.has(p.path))) {
      log('warn', 'style-compile', 'only colours fixed by the answers still fail; stopping the corrections', {trace, round, problems: describeProblems(own)});
      break;
    }
  }
  {
    // However the loop ended, a failure on a colour the answers fix is reported as theirs.
    const own = fixedInkProblems(style, stated, labels, true);
    const ownPaths = new Set(own.map((p) => p.path));
    if (own.length) problems = [...own, ...problems.filter((p) => !ownPaths.has(p.path))];
  }
  const changed = [...new Set([...statedPaths, ...derived])].sort().map((p) => ({path: p, from: statedPaths.has(p) ? ('sheet' as const) : ('derived' as const)}));
  const done: CompileResult = {ok: problems.length === 0, style, summary, changed, problems, adjusted: [...adjusted.values()], attempts, costUsd, model: role.model, effort: role.effort, ms: Math.round(performance.now() - t0)};
  log(done.ok ? 'info' : 'error', 'style-compile', done.ok ? 'compile finished' : 'compile stopped: the style still fails after the corrections', {trace, attempts, changed: changed.length, adjusted: adjusted.size, problems: problems.length, costUsd, ms: done.ms});
  return done;
};
