// A rough cost estimate for a build, shown before it starts. It is built from what agent runs of
// each role have cost in practice, scaled to the chosen model and effort:
//
//   cost(role) = runs(role) × base(role) × price(model) / price(sonnet) × effort factor
//
// `base` is the observed range of one run on Sonnet at medium effort, in US dollars. Every current
// model has the same input:output price ratio, so a run's cost scales with the model's price. The
// result is a range, not a quote: retries, long voiceovers and house rules all move it.

export type EstimateRole = 'director' | 'designer' | 'cast' | 'writer' | 'critic' | 'auditor' | 'soundDesigner';
export type EstimateInput = {
  /** Length of the voiceover in seconds; used when `scenes` is not known yet. */
  seconds?: number;
  /** Number of scenes, once the plan or treatment exists. */
  scenes?: number;
  mode: 'auto' | 'quantitative';
  /** The sound designer adds effects to every scene: counted only when set. */
  fillAudioFx?: boolean;
  roles: Record<EstimateRole, {model: string; effort: string}>;
};
export type EstimateLine = {role: EstimateRole; model: string; effort: string; runs: number; low: number; high: number};
export type Estimate = {
  scenes: number;
  /** True when the scene count was guessed from the voiceover's length. */
  scenesGuessed: boolean;
  low: number;
  high: number;
  lines: EstimateLine[];
  /** Roles whose model has no known price; their cost is not in the totals. */
  unpriced: EstimateRole[];
};

/** A narration beat, and with it a scene, lasts about this long on average. */
const SECONDS_PER_SCENE = 10;
/** Scenes per act in an auto build (designers and the auditor work per act). */
const SCENES_PER_ACT = 5;

/** Dollars per million input tokens (output is 5× on every model listed). Prices of 2026-11. */
const PRICE: [RegExp, number][] = [
  [/haiku/i, 0.1],
  [/sonnet/i, 2],
  [/opus/i, 4],
  [/fable|mythos/i, 8],
];
const SONNET_PRICE = 2;
const priceOf = (model: string): number | null => PRICE.find(([re]) => re.test(model))?.[1] ?? null;

/** How much more (or less) a run spends at an effort level than at medium. */
const EFFORT: Record<string, number> = {low: 0.6, medium: 1, high: 1.6, xhigh: 2.4, max: 3.5};

/** One run on Sonnet at medium effort: [low, high] dollars, and how many runs a build makes. */
const BASE: Record<EstimateRole, {range: [number, number]; runs: (scenes: number, acts: number) => number; modes: ('auto' | 'quantitative')[]}> = {
  director: {range: [0.1, 0.3], runs: () => 1, modes: ['auto', 'quantitative']},
  designer: {range: [0.3, 0.9], runs: (scenes) => scenes, modes: ['auto']},
  cast: {range: [0.5, 1.5], runs: () => 1, modes: ['auto']},
  writer: {range: [0.1, 0.3], runs: (scenes) => scenes, modes: ['auto', 'quantitative']},
  critic: {range: [0.3, 1], runs: () => 1, modes: ['auto']},
  auditor: {range: [0.5, 1.2], runs: (_scenes, acts) => acts, modes: ['auto']},
  soundDesigner: {range: [0.1, 0.4], runs: (scenes) => scenes, modes: ['auto', 'quantitative']},
};

const round = (n: number) => Math.round(n * 100) / 100;

export const estimateBuild = (input: EstimateInput): Estimate => {
  const known = Number.isFinite(input.scenes) && (input.scenes as number) > 0;
  const scenes = known ? Math.round(input.scenes as number) : Math.max(1, Math.round((input.seconds ?? 0) / SECONDS_PER_SCENE));
  const acts = Math.max(1, Math.ceil(scenes / SCENES_PER_ACT));
  const lines: EstimateLine[] = [];
  const unpriced: EstimateRole[] = [];
  for (const role of Object.keys(BASE) as EstimateRole[]) {
    const base = BASE[role];
    if (!base.modes.includes(input.mode)) continue;
    if (role === 'soundDesigner' && !input.fillAudioFx) continue;
    const {model, effort} = input.roles[role];
    const price = priceOf(model);
    const runs = base.runs(scenes, acts);
    if (price === null) {
      unpriced.push(role);
      lines.push({role, model, effort, runs, low: 0, high: 0});
      continue;
    }
    const factor = (price / SONNET_PRICE) * (EFFORT[effort] ?? 1);
    lines.push({role, model, effort, runs, low: round(runs * base.range[0] * factor), high: round(runs * base.range[1] * factor)});
  }
  return {scenes, scenesGuessed: !known, low: round(lines.reduce((s, l) => s + l.low, 0)), high: round(lines.reduce((s, l) => s + l.high, 0)), lines, unpriced};
};

export type RevoiceEstimateInput = {
  mode: 'auto' | 'quantitative';
  /** Scenes whose narration changed: each is made again. */
  changed: number;
  /** Acts that contain a changed scene (auto builds). */
  acts: number;
  roles: Record<EstimateRole, {model: string; effort: string}>;
};

/**
 * A rough cost range for making again only the scenes whose narration changed after the voiceover
 * was replaced, from the same per-run ranges as a build. A quantitative project plans the changed
 * scenes once (a director run) and writes each; an auto project designs and writes each. The
 * seams of an act are audited only when one of them fails its check, so an audit per act is in
 * the high end of the range and not in the low end.
 */
export const estimateRevoice = (input: RevoiceEstimateInput): Estimate => {
  const changed = Math.max(0, Math.round(input.changed));
  const acts = Math.max(0, Math.round(input.acts));
  // [role, runs, runs counted in the low end]
  const plan: [EstimateRole, number, number][] =
    changed === 0
      ? []
      : input.mode === 'quantitative'
        ? [['director', 1, 1], ['writer', changed, changed]]
        : [['designer', changed, changed], ['writer', changed, changed], ...(acts > 0 ? [['auditor', acts, 0] as [EstimateRole, number, number]] : [])];
  const lines: EstimateLine[] = [];
  const unpriced: EstimateRole[] = [];
  for (const [role, runs, sure] of plan) {
    const {model, effort} = input.roles[role];
    const price = priceOf(model);
    if (price === null) {
      unpriced.push(role);
      lines.push({role, model, effort, runs, low: 0, high: 0});
      continue;
    }
    const factor = (price / SONNET_PRICE) * (EFFORT[effort] ?? 1);
    lines.push({role, model, effort, runs, low: round(sure * BASE[role].range[0] * factor), high: round(runs * BASE[role].range[1] * factor)});
  }
  return {scenes: changed, scenesGuessed: false, low: round(lines.reduce((s, l) => s + l.low, 0)), high: round(lines.reduce((s, l) => s + l.high, 0)), lines, unpriced};
};

/** "$4–$11" (whole dollars above ten, one decimal below). */
export const formatRange = (low: number, high: number): string => {
  const f = (n: number) => (n >= 10 ? `$${Math.round(n)}` : `$${n.toFixed(n < 1 ? 2 : 1).replace(/\.0$/, '')}`);
  return low === high ? f(low) : `${f(low)}–${f(high)}`;
};

/** One run of the style compiler on Sonnet at medium effort, in dollars; a compile makes one run
 * and up to two correcting runs, each cheaper than the first. */
const COMPILE_BASE: [number, number] = [0.08, 0.3];
const COMPILE_RUNS: [number, number] = [1, 2];

export type CompileEstimate = {model: string; effort: string; low: number; high: number; priced: boolean};

/** A rough cost range for turning the specification sheet into a style. */
export const estimateCompile = (role: {model: string; effort: string}): CompileEstimate => {
  const price = priceOf(role.model);
  if (price === null) return {...role, low: 0, high: 0, priced: false};
  const factor = (price / SONNET_PRICE) * (EFFORT[role.effort] ?? 1);
  return {...role, low: round(COMPILE_BASE[0] * COMPILE_RUNS[0] * factor), high: round(COMPILE_BASE[1] * COMPILE_RUNS[1] * factor), priced: true};
};
