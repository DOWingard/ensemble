// The mark of agent and job activity: a two-bulb hourglass drawn flat, in outline. The sand drains
// from the top bulb into the bottom one, then the whole glass flips 180° and the cycle repeats;
// after a flip the bottom pile is the new top load, so the loop is continuous. With reduced motion
// it holds half-drained and pulses.
import {useId} from 'react';
import type {SceneRuntime} from '../../shared/types';
import './Hourglass.css';

export type HourglassProps = {
  /** Height in px (width is two thirds of it). */
  size?: number;
  /** Sand colour: the activity colour (`accent` and `agent` are the same one), or grey for a
   * glass that has stopped. */
  tone?: 'accent' | 'agent' | 'muted';
  /** Freeze the animation (e.g. a failed build). */
  paused?: boolean;
  /** Accessible name; omit for a decorative hourglass next to visible text. */
  label?: string;
  className?: string;
};

export function Hourglass({size = 18, tone = 'accent', paused = false, label, className}: HourglassProps) {
  // useId output may contain characters that are awkward inside url(#…) references.
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const top = `hg-top-${uid}`;
  const bot = `hg-bot-${uid}`;
  return (
    <span
      className={`hg hg-${tone}${paused ? ' hg-paused' : ''}${className ? ` ${className}` : ''}`}
      style={{width: Math.round((size * 2) / 3), height: size}}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <svg viewBox="0 0 64 96" focusable="false">
        <defs>
          <clipPath id={top}>
            <path d="M18 11 C18 31 30.3 39 30.3 48 L33.7 48 C33.7 39 46 31 46 11 Z" />
          </clipPath>
          <clipPath id={bot}>
            <path d="M18 85 C18 65 30.3 57 30.3 48 L33.7 48 C33.7 57 46 65 46 85 Z" />
          </clipPath>
        </defs>
        <g className="hg-flip">
          {/* falling stream, drawn under the bottom pile */}
          <g clipPath={`url(#${bot})`}>
            <line className="hg-stream" x1="32" y1="47" x2="32" y2="86" />
          </g>
          <g clipPath={`url(#${top})`}>
            <g className="hg-settle">
              <rect className="hg-sand hg-sand-top" x="14" y="15" width="36" height="33" />
            </g>
          </g>
          <g clipPath={`url(#${bot})`}>
            <path className="hg-sand hg-sand-bot" d="M14 86 L14 62 Q32 50 50 62 L50 86 Z" />
          </g>
          <path className="hg-glass" d="M17 10 C17 31 29.5 39 29.5 48 C29.5 57 17 65 17 86 L47 86 C47 65 34.5 57 34.5 48 C34.5 39 47 31 47 10 Z" />
          {/* frame: two posts and the caps */}
          <rect className="hg-post" x="10" y="9" width="3.4" height="78" rx="1.4" />
          <rect className="hg-post" x="50.6" y="9" width="3.4" height="78" rx="1.4" />
          <rect className="hg-cap" x="6" y="3" width="52" height="7.5" rx="2.6" />
          <rect className="hg-cap" x="6" y="85.5" width="52" height="7.5" rx="2.6" />
        </g>
      </svg>
    </span>
  );
}

const BUSY_LABEL: Partial<Record<SceneRuntime['status'], string>> = {editing: 'Agent editing', queued: 'Queued', rendering: 'Rendering'};

export const isBusy = (rt: SceneRuntime | undefined) => !!rt && (rt.status === 'editing' || rt.status === 'queued' || rt.status === 'rendering');

/** Dims a scene item and shows a small hourglass while the scene is being edited or rendered. */
export function SceneBusy({runtime, compact = false}: {runtime: SceneRuntime | undefined; compact?: boolean}) {
  if (!runtime || !isBusy(runtime)) return null;
  const label = BUSY_LABEL[runtime.status] ?? 'Working';
  const pct = runtime.status === 'rendering' && typeof runtime.progress === 'number' ? ` ${Math.round(runtime.progress * 100)}%` : '';
  return (
    <span className={`scene-busy scene-busy-${runtime.status}${compact ? ' scene-busy-compact' : ''}`} title={`${label}${pct}`}>
      <Hourglass size={compact ? 16 : 18} tone={runtime.status === 'editing' ? 'agent' : 'accent'} label={`${label}${pct}`} />
      {!compact && (
        <span className="scene-busy-text">
          {label}
          {pct}
        </span>
      )}
    </span>
  );
}
