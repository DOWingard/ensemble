import React, {useEffect} from 'react';
import {interpolate, useCurrentFrame} from 'remotion';
import {FONT, S, useUnits} from '../style';
import {log} from '../lib/log';

const WRITE_CPS = 18;

/** Annotation colour: the tint of a family the scene's data does not use; else the style's fallback (secondary text). */
export const annotationColor = (familiesInUse: (keyof typeof S.color.families)[]) => {
  const free = (Object.entries(S.color.families) as [keyof typeof S.color.families, {tint: string}][]).find(([k]) => !familiesInUse.includes(k));
  return free ? free[1].tint : S.color.annotation.fallback;
};

/**
 * Handwritten margin note, written on character by character.
 *
 * Handwriting only comments on, or updates, a visualization that is already complete; it never
 * completes one. Labels, axis titles and equation term labels use the label or body roles. So a
 * note must say when the thing it marks up is finished (`after`, scene frame); it starts at
 * max(start, after) and logs a warning if asked to start earlier.
 */
export const Annotation: React.FC<{text: string; color: string; start: number; after: number; size?: number; style?: React.CSSProperties}> = ({
  text,
  color,
  start: requested,
  after,
  size,
  style,
}) => {
  const frame = useCurrentFrame();
  const {px, fps} = useUnits();
  const r = S.typography.roles.annotation;
  const start = Math.max(requested, after);
  useEffect(() => {
    if (requested < after) log('warn', 'Annotation', 'note scheduled before its visualization is complete; delayed', {text, requested, after});
  }, [text, requested, after]);
  const perChar = fps / WRITE_CPS;
  return (
    <div
      style={{
        fontFamily: FONT.annotation,
        fontWeight: r.weight,
        fontSize: px(size ?? S.typography.scale.steps.head),
        lineHeight: r.lineHeight,
        color,
        whiteSpace: 'nowrap',
        ...style,
      }}
    >
      {[...text].map((ch, i) => {
        const p = interpolate(frame, [start + i * perChar, start + (i + 1.6) * perChar], [0, 1], {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'});
        // Right edge sweeps past the glyph box: script fonts overhang their advance width.
        return (
          <span key={i} style={{display: 'inline-block', whiteSpace: 'pre', clipPath: `inset(-60% ${(1 - p) * 140 - 40}% -60% -40%)`, opacity: p > 0 ? 1 : 0}}>
            {ch}
          </span>
        );
      })}
    </div>
  );
};
