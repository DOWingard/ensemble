// The scene plan: the planner agent turns the Whisper transcript (+ the creator's brief) into
// beats with verbatim narration, an intent, a visual plan and cue phrases, plus one colour per
// quantity for the whole video. This module owns the plan's JSON schema, its validation against
// the transcript (so the later word alignment cannot fail on a paraphrased plan), and the files
// derived from it: plan.json, SCRIPT.md (read by the stack's alignment script) and
// shared/palette.ts.
import {randomUUID} from 'node:crypto';
import type {ClaudeResult, ClaudeRunOptions} from '../agent/claude';
import {log} from '../log';
import {plannerFeedbackPrompt, plannerPrompt} from '../prompts';
import {alignStats, cueTokens, findRun, formatTranscript, heardTokens, narrationTokens, sanitizeNarration, sanitizeTitle, type AlignStats, type WhisperJson} from './text';
import {CONFIG} from '../config';
import {styleFileOf} from '../style';

// The palette vocabulary: the colour families of the token format (fixed key names) and the
// neutral text colour. Which colour a family holds and what it stands for is the style's choice,
// so nothing here gives a family a meaning.
export const PALETTE_COLORS = ['orange.primary', 'orange.tint', 'purple.primary', 'purple.tint', 'green.primary', 'green.tint', 'text'] as const;
export type PaletteColor = (typeof PALETTE_COLORS)[number];

export type PlanCue = {phrase: string; action: string};
export type PlanScene = {title: string; narration: string; intent: string; visual: string; cues: PlanCue[]};
export type PlanColor = {name: string; meaning: string; color: PaletteColor};
export type Plan = {title: string; palette: PlanColor[]; scenes: PlanScene[]};

/** Structured-output schema given to the planner (--json-schema). */
export const PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'palette', 'scenes'],
  properties: {
    title: {type: 'string', description: 'Video title, sentence case, at most 60 characters.'},
    palette: {
      type: 'array',
      description: 'One colour per quantity for the whole video.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'meaning', 'color'],
        properties: {
          name: {type: 'string', pattern: '^[A-Z][A-Z0-9_]{0,23}$', description: 'UPPER_SNAKE identifier, e.g. COST.'},
          meaning: {type: 'string', description: 'What the quantity is, with its unit.'},
          color: {type: 'string', enum: [...PALETTE_COLORS]},
        },
      },
    },
    scenes: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'narration', 'intent', 'visual', 'cues'],
        properties: {
          title: {type: 'string', description: 'Scene display name, sentence case, at most 40 characters, no double quotes.'},
          narration: {type: 'string', description: 'The exact words spoken in this scene, in order; numbers and symbols written as spoken words.'},
          intent: {type: 'string', description: 'One sentence: what the viewer understands after this scene.'},
          visual: {type: 'string', description: 'Concrete visual plan using real stack primitives and palette names.'},
          cues: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['phrase', 'action'],
              properties: {
                phrase: {type: 'string', description: '1–5 consecutive words copied from this scene narration.'},
                action: {type: 'string', description: 'What appears or changes at that word.'},
              },
            },
          },
        },
      },
    },
  },
} as const;

/** Minimum share of narration words matched exactly to the recording (the alignment threshold). */
export const MIN_MATCH_RATE = 0.8;
const RESERVED_NAMES = new Set(['SERIES', 'FAMILY', 'PALETTE']);

export type PlanValidation = {plan: Plan | null; fatal: string[]; warnings: string[]; stats: AlignStats | null};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/**
 * Validates and normalises a planner result. Fatal problems (shape, empty narration, narration
 * that does not reproduce the recording) make the plan unusable; everything else is repaired in
 * place (titles cleaned, unusable cue phrases dropped, bad palette entries dropped) and reported
 * as a warning. Without a transcript only the structure is checked.
 */
export const validatePlan = (raw: unknown, whisper: WhisperJson | null): PlanValidation => {
  const fatal: string[] = [];
  const warnings: string[] = [];
  if (!isObj(raw) || !Array.isArray(raw.scenes)) return {plan: null, fatal: ['The plan is not an object with a "scenes" array.'], warnings, stats: null};

  const palette: PlanColor[] = [];
  const seenNames = new Set<string>();
  const seenColors = new Map<string, string>();
  for (const [i, c] of (Array.isArray(raw.palette) ? raw.palette : []).entries()) {
    const name = str(isObj(c) ? c.name : '').toUpperCase();
    const color = str(isObj(c) ? c.color : '') as PaletteColor;
    if (!/^[A-Z][A-Z0-9_]{0,23}$/.test(name) || RESERVED_NAMES.has(name) || seenNames.has(name)) {
      warnings.push(`palette entry ${i + 1} dropped: invalid or duplicate name "${name}"`);
      continue;
    }
    if (!PALETTE_COLORS.includes(color)) {
      warnings.push(`palette entry ${name} dropped: unknown colour "${color}"`);
      continue;
    }
    if (color !== 'text' && seenColors.has(color)) warnings.push(`palette: ${name} and ${seenColors.get(color)} share ${color}`);
    seenNames.add(name);
    seenColors.set(color, name);
    palette.push({name, meaning: str(isObj(c) ? c.meaning : '') || name.toLowerCase(), color});
  }

  const scenes: PlanScene[] = [];
  raw.scenes.forEach((s, i) => {
    if (!isObj(s)) {
      fatal.push(`Scene ${i + 1} is not an object.`);
      return;
    }
    const narration = sanitizeNarration(str(s.narration));
    const tokens = narrationTokens(narration);
    if (tokens.length < 2) fatal.push(`Scene ${i + 1} has no usable narration (it needs the words spoken in that scene).`);
    const title = sanitizeTitle(str(s.title) || `Scene ${i + 1}`, 40);
    const cues: PlanCue[] = [];
    for (const c of Array.isArray(s.cues) ? s.cues : []) {
      const phrase = str(isObj(c) ? c.phrase : '').replace(/\s+/g, ' ');
      const action = str(isObj(c) ? c.action : '').replace(/\s+/g, ' ');
      if (!phrase || findRun(tokens, cueTokens(phrase)) < 0) {
        warnings.push(`scene ${i + 1}: cue "${phrase}" is not in its narration; dropped`);
        continue;
      }
      cues.push({phrase, action: action || 'entrance'});
    }
    scenes.push({title, narration, intent: str(s.intent).replace(/\s+/g, ' '), visual: str(s.visual).replace(/^#+\s*/gm, ''), cues});
  });
  if (!scenes.length) fatal.push('The plan has no scenes.');

  let stats: AlignStats | null = null;
  if (whisper && scenes.length) {
    stats = alignStats(scenes.flatMap((s) => narrationTokens(s.narration)), heardTokens(whisper));
    const pct = (v: number) => `${Math.round(v * 100)}%`;
    if (stats.matchRate < MIN_MATCH_RATE || stats.coverage < MIN_MATCH_RATE) {
      const lines = [
        `The narration does not reproduce the recording closely enough: ${pct(stats.matchRate)} of your narration words match the transcript and it covers ${pct(stats.coverage)} of the spoken words (both must be at least ${pct(MIN_MATCH_RATE)}). Copy the spoken words verbatim, in order, every word once; write numbers and symbols as spoken words.`,
      ];
      if (stats.missing.length) lines.push(`Spoken but missing from your narration: ${stats.missing.slice(0, 6).map((m) => `"${m}"`).join('; ')}`);
      if (stats.invented.length) lines.push(`In your narration but not spoken: ${stats.invented.slice(0, 6).map((m) => `"${m}"`).join('; ')}`);
      fatal.push(lines.join('\n'));
    }
  }
  if (scenes.length && (scenes.length < 2 || scenes.length > 16)) warnings.push(`unusual scene count ${scenes.length}`);

  const title = sanitizeTitle(str(raw.title) || 'Untitled video', 60);
  return {plan: fatal.length ? null : {title, palette, scenes}, fatal, warnings, stats};
};

// ---------- derived files ----------

/** SCRIPT.md: the readable plan, then "## Read-aloud version" with one paragraph per beat, which
 * stack/scripts/voice-timings.mjs aligns to the recording (paragraph i = beat i). */
export const renderScriptMd = (plan: Plan, meta: {durationSec: number}): string => {
  const out: string[] = [];
  out.push(`# ${plan.title}`, '');
  out.push(`Planned by the Video Studio build from the recording (${meta.durationSec.toFixed(1)} s) and the brief. Scene N is timed to narration beat N − 1 (scenes/sNN.tsx); the read-aloud version is aligned word by word to the recording.`, '');
  if (plan.palette.length) {
    out.push('**Colours:** ' + plan.palette.map((c) => `${c.name} = ${c.meaning} (${c.color})`).join('; '), '');
  }
  out.push('---', '', '## Script with visuals', '');
  plan.scenes.forEach((s, i) => {
    out.push(`### ${i + 1}. ${s.title}`);
    out.push(`> ${s.narration}`, '');
    out.push(`*Intent:* ${s.intent}`, '');
    out.push(`*Visual:* ${s.visual}`, '');
    if (s.cues.length) {
      out.push('*Cues:*');
      for (const c of s.cues) out.push(`- "${c.phrase}" → ${c.action}`);
      out.push('');
    }
  });
  out.push('---', '', '## Read-aloud version', '');
  for (const s of plan.scenes) out.push(s.narration, '');
  return out.join('\n');
};

const COLOR_EXPR: Record<PaletteColor, {expr: string; family?: string}> = {
  'orange.primary': {expr: 'F.orange.primary', family: 'orange'},
  'orange.tint': {expr: 'F.orange.tint', family: 'orange'},
  'purple.primary': {expr: 'F.purple.primary', family: 'purple'},
  'purple.tint': {expr: 'F.purple.tint', family: 'purple'},
  'green.primary': {expr: 'F.green.primary', family: 'green'},
  'green.tint': {expr: 'F.green.tint', family: 'green'},
  text: {expr: 'C.text'},
};

/** shared/palette.ts: one exported colour per quantity, its line style and its family. */
export const renderPaletteTs = (plan: Plan): string => {
  const doc = (s: string) => s.replace(/\*\//g, '* /').replace(/\s+/g, ' ');
  const lines = [
    '// Colour per quantity for this whole video, chosen when the video was planned. A quantity keeps its',
    '// colour everywhere it appears: its curve, bar, number, equation term, label and the words naming it.',
    "import {C, F, S} from '@stack/style';",
    '',
    'type Series = (typeof S.color.categorical)[number];',
    '// A series is found by its colour: styles name their series as they like. A style need not list',
    '// every family colour among its series; one that is missing is drawn as a solid bold line.',
    'const series = (color: string): Series =>',
    "  S.color.categorical.find((c) => c.color.toLowerCase() === color.toLowerCase()) ?? ({...S.color.categorical[0], name: color, color, stroke: 'bold', dash: null} as Series);",
    '',
  ];
  for (const c of plan.palette) lines.push(`/** ${doc(c.meaning)} */`, `export const ${c.name} = ${COLOR_EXPR[c.color].expr};`);
  if (plan.palette.length) lines.push('');
  const withSeries = plan.palette.filter((c) => COLOR_EXPR[c.color].family);
  lines.push('/** Line style (colour + weight + dash) of each quantity, for <Line series={SERIES.X}>. */');
  lines.push(`export const SERIES = {${withSeries.map((c) => `${c.name}: series(${COLOR_EXPR[c.color].expr})`).join(', ')}};`);
  lines.push('');
  lines.push('/** Colour family of each quantity, for annotationColor([FAMILY.X, …]). */');
  lines.push(`export const FAMILY = {${withSeries.map((c) => `${c.name}: '${COLOR_EXPR[c.color].family}'`).join(', ')}} as const;`);
  lines.push('');
  return lines.join('\n');
};

/** Human-readable palette list for prompts. */
export const describePalette = (plan: Plan): string =>
  plan.palette.length ? plan.palette.map((c) => `- \`${c.name}\` (${c.color}): ${c.meaning}`).join('\n') : '- (no quantities: use C.text / C.textSecondary and the family that fits)';

// ---------- planner run ----------

export type RunClaudeFn = (opts: ClaudeRunOptions) => Promise<ClaudeResult>;
export type PlannerInput = {
  projectId: string;
  dir: string;
  whisper: WhisperJson;
  brief: string;
  durationSec: number;
  /** Problems from a previous build (e.g. a failed alignment) to steer this attempt. */
  feedback?: string;
  /** The Channelverse section of the prompt (verse/inventory.ts, role 'planner'); '' or absent
   * when the build has none. */
  verse?: string;
  model?: string;
  run: RunClaudeFn;
  timeoutMs?: number;
};
export type PlannerOutput = {plan: Plan; warnings: string[]; stats: AlignStats | null; costUsd: number; attempts: number};

const PLANNER_TIMEOUT_MS = 15 * 60_000;

/** Runs the planner (no tools, structured output), validates, and asks the same session for one
 * corrected plan when the first one is unusable. */
export const runPlanner = async (input: PlannerInput): Promise<PlannerOutput> => {
  const ctx = {projectId: input.projectId};
  const base: ClaudeRunOptions = {
    label: `build:plan:${input.projectId}`,
    cwd: input.dir,
    prompt: plannerPrompt({transcript: formatTranscript(input.whisper), brief: input.brief, durationSec: input.durationSec, feedback: input.feedback, verse: input.verse, styleFile: styleFileOf(input.dir)}),
    tools: '',
    jsonSchema: PLAN_SCHEMA,
    // The planner is the director of a quantitative project.
    model: input.model ?? CONFIG.directorModel,
    effort: CONFIG.directorEffort,
    timeoutMs: input.timeoutMs ?? PLANNER_TIMEOUT_MS,
  };
  let costUsd = 0;
  let sessionId: string = randomUUID();
  let result = await input.run({...base, sessionId});
  costUsd += result.costUsd ?? 0;
  for (let attempt = 1; ; attempt++) {
    if (!result.ok) {
      log('error', 'build:plan', 'planner run failed', {...ctx, attempt, error: result.error, text: result.text?.slice(0, 500)});
      throw new Error(`the planner failed: ${result.error ?? 'no result'}`);
    }
    const raw = result.structured ?? tryParseJson(result.text);
    const v = validatePlan(raw, input.whisper);
    log(v.plan ? 'info' : 'warn', 'build:plan', 'plan validated', {
      ...ctx,
      attempt,
      scenes: Array.isArray((raw as {scenes?: unknown[]})?.scenes) ? (raw as {scenes: unknown[]}).scenes.length : 0,
      fatal: v.fatal,
      warnings: v.warnings,
      matchRate: v.stats?.matchRate,
      coverage: v.stats?.coverage,
    });
    if (v.plan) return {plan: v.plan, warnings: v.warnings, stats: v.stats, costUsd, attempts: attempt};
    if (attempt >= 2) throw new Error(`the planner's narration could not be matched to the recording: ${v.fatal.join(' ').slice(0, 600)}`);
    log('warn', 'build:plan', 'plan unusable; asking the planner for a corrected plan', {...ctx, problems: v.fatal});
    sessionId = result.sessionId || sessionId;
    result = await input.run({...base, prompt: plannerFeedbackPrompt(v.fatal.map((f) => `- ${f}`).join('\n')), resume: sessionId});
    costUsd += result.costUsd ?? 0;
  }
};

const tryParseJson = (text: string | undefined): unknown => {
  if (!text) return null;
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch (e) {
    log('warn', 'build:plan', 'planner text is not JSON (no structured output either)', {chars: text.length}, e);
    return null;
  }
};
