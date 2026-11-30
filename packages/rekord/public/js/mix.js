// Channel fader maths (pure). Stored gains are linear in [0, 1] with 0 meaning minus infinity;
// every conversion between gain and dB comes from the effects package, so Rekord and Studio read
// the same numbers. What stays here is Rekord's fader feel: a slider of 1000 steps that is linear
// in dB over its top three quarters and steeper below.
//
//   posToDb(p) = -inf                    p <= 0
//              = -24 + (p - 0.25) * 32   p >= 0.25   (0 dB at the top, 0.032 dB per step)
//              = -72 + p * 192           otherwise   (0.192 dB per step down to -72 dB)
//
// A slider position stores dbToGain(round1(posToDb(p))), so every gain set by hand is a whole
// tenth of a dB (or exactly 0).
import { dbToGain, gainToDb, formatGainDb } from '../fx/gain.js';

export { dbToGain, gainToDb };

/** Steps of the fader slider (`<input type=range min=0 max=FADER_STEPS step=1>`). */
export const FADER_STEPS = 1000;
/** The quietest level a typed value can ask for, above minus infinity. */
export const MIN_TYPED_DB = -144;

const KNEE_POS = 0.25;
const KNEE_DB = -24;
const FLOOR_DB = -72;

/** One decimal, and never -0. */
export function round1(d) {
  if (!Number.isFinite(d)) return d;
  const r = Math.round(d * 10) / 10;
  return r === 0 ? 0 : r;
}

/** Slider position in [0, 1] -> dB (-Infinity at the bottom). */
export function posToDb(p) {
  if (!(p > 0)) return -Infinity;
  const q = p > 1 ? 1 : p;
  if (q >= KNEE_POS) return KNEE_DB + (q - KNEE_POS) * 32;
  return FLOOR_DB + q * 192;
}

/** dB -> slider position in [0, 1]; a level below the floor sits on the lowest step above 0. */
export function dbToPos(d) {
  if (typeof d !== 'number' || Number.isNaN(d) || d === -Infinity) return 0;
  if (d >= KNEE_DB) return KNEE_POS + (Math.min(0, d) - KNEE_DB) / 32;
  return Math.max(1 / FADER_STEPS, (Math.max(FLOOR_DB, d) - FLOOR_DB) / 192);
}

/** Slider position -> the stored linear gain (a whole tenth of a dB, or 0). */
export const posToGain = (p) => dbToGain(round1(posToDb(p)));

/** Stored linear gain -> slider position. */
export const gainToPos = (g) => dbToPos(gainToDb(g));

/** Slider step (0..FADER_STEPS) for a stored gain. */
export const gainToStep = (g) => Math.round(gainToPos(g) * FADER_STEPS);

/** Stored gain for a slider step. */
export const stepToGain = (step) => posToGain(step / FADER_STEPS);

/** The fader read-out for a stored gain: '0.0 dB', '−6.3 dB', '−∞ dB'. */
export const formatDb = (g) => formatGainDb(g);

/**
 * A typed level -> dB in [MIN_TYPED_DB, 0] or -Infinity; null when the text is not a level.
 * Accepts '-12', '-12 dB', '−6.5dB', '0', '-inf', '-∞', 'inf'. Positive levels are capped at 0 dB.
 */
export function parseDb(text) {
  if (typeof text !== 'string') return null;
  const t = text.replace(/−/g, '-').trim();
  if (/^-?\s*(inf(inity)?|∞)\s*(db)?$/i.test(t)) return -Infinity;
  const num = t.replace(/\s*db\s*$/i, '').replace(/\s+/g, '');
  if (!/^[-+]?(\d+\.?\d*|\.\d+)$/.test(num)) return null;
  const d = Number(num);
  if (!Number.isFinite(d)) return null;
  return Math.min(0, Math.max(MIN_TYPED_DB, d));
}

/**
 * Frames to drop from the start of an offline render: the aligned channels' latency plus the
 * master chain's, rounded to whole samples.
 */
export function trimOf(groupLatency, masterLatency = 0) {
  const a = Number.isFinite(groupLatency) && groupLatency > 0 ? groupLatency : 0;
  const b = Number.isFinite(masterLatency) && masterLatency > 0 ? masterLatency : 0;
  return Math.round(a + b);
}
