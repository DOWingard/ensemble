import React from 'react';
import {useCurrentFrame} from 'remotion';
import {EASE, FONT, S, prog, useUnits} from '../style';

type Step = keyof typeof S.typography.scale.steps;
type Role = keyof typeof S.typography.roles;

type Props = {
  children: string;
  role?: Exclude<Role, 'annotation'>;
  step?: Step;
  color?: string;
  /** Scene frame at which the entrance starts. */
  start?: number;
  /** Words (exact, case-sensitive) to set in a colour: emphasis = colour of the related visual. */
  emphasis?: Record<string, string>;
  style?: React.CSSProperties;
};

/** On-screen text: per-word opacity fade, no movement, typography from the style file. */
export const Text: React.FC<Props> = ({children, role = 'body', step = 'body', color, start = 0, emphasis = {}, style}) => {
  const frame = useCurrentFrame();
  const {px, f, dur} = useUnits();
  const r = S.typography.roles[role];
  const words = children.split(' ');
  const stagger = f(S.motion.stagger);
  return (
    <div
      style={{
        fontFamily: FONT[role],
        fontWeight: r.weight,
        fontSize: px(S.typography.scale.steps[step]),
        lineHeight: r.lineHeight,
        letterSpacing: `${r.tracking}em`,
        fontOpticalSizing: 'auto',
        fontVariantNumeric: 'tabular-nums lining-nums',
        color: color ?? 'inherit',
        ...style,
      }}
    >
      {words.map((w, i) => {
        const key = w.replace(/[.,;:!?]$/, '');
        const c = emphasis[key];
        return (
          <span key={i} style={{opacity: prog(frame, start + i * stagger, dur('short'), EASE.enter), color: c}}>
            {w}
            {i < words.length - 1 ? ' ' : ''}
          </span>
        );
      })}
    </div>
  );
};
