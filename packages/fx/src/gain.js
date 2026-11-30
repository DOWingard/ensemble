// Gain conversions shared by every fader. Stored gains are linear (0 = silence);
// the fader taper is p^2 (40·log10 p dB: half way is -12 dB, the bottom is -inf).

/** Time constant of a fader move, seconds. */
export const FADER_TAU = 0.02;

const MINUS = '−';

/** dB -> linear gain; -Infinity, null and NaN give 0. */
export function dbToGain(db) {
  if (typeof db !== 'number' || Number.isNaN(db) || db === -Infinity) return 0;
  return Math.pow(10, db / 20);
}

/** Linear gain -> dB; -Infinity for 0, negative or NaN. */
export function gainToDb(gain) {
  return gain > 0 ? 20 * Math.log10(gain) : -Infinity;
}

const unit = (v) => (typeof v === 'number' && v > 0 ? (v < 1 ? v : 1) : 0);

/** Fader position in [0, 1] -> linear gain. */
export function faderToGain(position) {
  const p = unit(position);
  return p * p;
}

/** Linear gain -> fader position in [0, 1]. */
export function gainToFader(gain) {
  return Math.sqrt(unit(gain));
}

/** A fader label: '−∞ dB', '0.0 dB', '−6.0 dB' (typographic minus). */
export function formatGainDb(gain) {
  if (!(gain > 0)) return `${MINUS}∞ dB`;
  const db = gainToDb(gain);
  if (Math.abs(db) < 0.05) return '0.0 dB';
  return `${db.toFixed(1).replace('-', MINUS)} dB`;
}
