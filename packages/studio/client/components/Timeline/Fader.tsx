// A small vertical fader for the audio track headers. `value` is the thumb position, 0 (bottom) …
// 1 (top); the caller maps it to volume or seconds. Drag, click the track, use the arrow keys
// (Shift for bigger steps), or double-click to return to `reset`.
import {useRef, useState, type KeyboardEvent, type PointerEvent} from 'react';

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

export function Fader({value, onChange, reset, label, short, valueText, disabled, readout}: {
  value: number;
  onChange: (v: number) => void;
  reset: number;
  /** Accessible name and tooltip, e.g. "A2 volume". */
  label: string;
  /** Caption under the fader, e.g. "Vol". */
  short: string;
  /** The value in its own unit, e.g. "−6.0 dB". */
  valueText: string;
  disabled?: boolean;
  /** Show the value under the caption at all times (roomier layouts such as the ducking panel). */
  readout?: boolean;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);

  const fromPointer = (clientY: number) => {
    const r = trackRef.current?.getBoundingClientRect();
    if (!r || r.height <= 0) return value;
    return clamp01(1 - (clientY - r.top) / r.height);
  };
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled || e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    // Keyboard nudges work after a drag; no focus ring for a mouse focus.
    e.currentTarget.focus({preventScroll: true, focusVisible: false} as FocusOptions);
    setDragging(true);
    onChange(fromPointer(e.clientY));
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (dragging) onChange(fromPointer(e.clientY));
  };
  const end = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const step = e.shiftKey ? 0.1 : 0.02;
    const next =
      e.key === 'ArrowUp' || e.key === 'ArrowRight' ? value + step
      : e.key === 'ArrowDown' || e.key === 'ArrowLeft' ? value - step
      : e.key === 'PageUp' ? value + 0.1
      : e.key === 'PageDown' ? value - 0.1
      : e.key === 'Home' ? 0
      : e.key === 'End' ? 1
      : null;
    if (next === null) return;
    e.preventDefault();
    onChange(clamp01(next));
  };

  const pct = `${clamp01(value) * 100}%`;
  return (
    <div className={`fader${dragging ? ' dragging' : ''}${disabled ? ' disabled' : ''}`}>
      <div
        className="fader-hit"
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={label}
        aria-orientation="vertical"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(clamp01(value) * 100)}
        aria-valuetext={valueText}
        aria-disabled={disabled}
        title={`${label}: ${valueText}\nDrag · arrow keys · double-click to reset`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={end}
        onPointerCancel={end}
        onDoubleClick={() => !disabled && onChange(reset)}
        onKeyDown={onKeyDown}
      >
        <div className="fader-track" ref={trackRef}>
          <span className="fader-fill" style={{height: pct}} />
          <span className="fader-thumb" style={{bottom: pct}} />
        </div>
        <span className="fader-val" aria-hidden>
          {valueText}
        </span>
      </div>
      <span className="fader-cap" aria-hidden>
        {short}
      </span>
      {readout && (
        <span className="fader-readout" aria-hidden>
          {valueText}
        </span>
      )}
    </div>
  );
}
