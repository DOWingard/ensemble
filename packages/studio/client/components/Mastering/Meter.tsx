// A stereo peak meter: two bars from −60 to 0 dBFS with a peak hold of one second, read from the
// live mix on animation frames while the Mastering view is shown (nothing runs otherwise).
import {useEffect, useRef} from 'react';

export const METER_FLOOR_DB = -60;
const HOLD_MS = 1000;

/** Position (0 … 1) of a linear peak on the meter's dB scale. */
export const meterPos = (peak: number): number => {
  if (!(peak > 0)) return 0;
  const db = 20 * Math.log10(peak);
  return Math.min(1, Math.max(0, (db - METER_FLOOR_DB) / -METER_FLOOR_DB));
};

/** Holds the highest value for HOLD_MS, then follows the value down. */
export const holdPeak = (held: {v: number; at: number}, v: number, now: number): {v: number; at: number} => (v >= held.v || now - held.at > HOLD_MS ? {v, at: now} : held);

export function Meter({read, active, label}: {read: () => readonly [number, number] | null; active: boolean; label: string}) {
  const bars = useRef<(HTMLSpanElement | null)[]>([]);
  const holds = useRef<(HTMLSpanElement | null)[]>([]);
  const readRef = useRef(read);
  readRef.current = read;

  useEffect(() => {
    if (!active) return;
    const held = [
      {v: 0, at: 0},
      {v: 0, at: 0},
    ];
    let raf = 0;
    const frame = () => {
      raf = requestAnimationFrame(frame);
      const lv = readRef.current();
      const now = performance.now();
      for (let i = 0; i < 2; i++) {
        const p = meterPos(lv?.[i] ?? 0);
        held[i] = holdPeak(held[i], p, now);
        const bar = bars.current[i];
        const hold = holds.current[i];
        if (bar) bar.style.transform = `scaleX(${p})`;
        if (hold) hold.style.left = `${held[i].v * 100}%`;
      }
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [active]);

  return (
    <span className="mst-meter" role="img" aria-label={label}>
      {[0, 1].map((i) => (
        <span key={i} className="mst-meter-ch">
          <span
            className="mst-meter-bar"
            ref={(el) => {
              bars.current[i] = el;
            }}
          />
          <span
            className="mst-meter-hold"
            ref={(el) => {
              holds.current[i] = el;
            }}
          />
        </span>
      ))}
    </span>
  );
}
