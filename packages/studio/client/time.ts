// Clock formatting shared by every time readout. Rounding happens before minutes and seconds are
// split, so a value just under a minute boundary reads 2:00, never 1:60.

/** `m:ss` with `digits` decimals on the seconds (e.g. 1:05, 1:05.3, 1:05.27). */
export const fmtMinSec = (seconds: number, digits = 0): string => {
  const q = 10 ** digits;
  const t = Math.round(Math.max(0, seconds) * q) / q;
  const m = Math.floor(t / 60);
  const s = (t - m * 60).toFixed(digits);
  return `${m}:${s.padStart(digits ? 3 + digits : 2, '0')}`;
};
