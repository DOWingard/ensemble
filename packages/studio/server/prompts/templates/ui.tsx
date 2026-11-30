// Layout and type helpers shared by every scene of this video: canvas constants, the scene title,
// label typography, fades, rolling numbers, hero numbers, positioned labels and panels. All of it
// is derived from the video style, so scenes stay consistent and free of literal sizes/colours.
import React from 'react';
import {useCurrentFrame} from 'remotion';
import {C, EASE, FONT, S, prog, useUnits} from '@stack/style';
import {Text} from '@stack/primitives/Text';

/** Safe margin in px ({x: 96, y: 54} at 1920×1080). Everything that must be seen stays inside it. */
export const M = S.canvas.safeMargin.landscapePx;
/** Canvas size in px (1920×1080). */
export const CANVAS = {w: S.canvas.formats.landscape.width, h: S.canvas.formats.landscape.height};
/** First free y below a scene <Title>. */
export const CONTENT_TOP = 230;
/** Thin space (U+2009) between a number and its unit. */
export const UNIT_GAP = ' ';

/** Number format: thousands "," and decimal ".", e.g. fmt(14551) → "14,551". */
export const fmt = (v: number, digits = 0) => v.toLocaleString('en-US', {minimumFractionDigits: digits, maximumFractionDigits: digits});

/** A TeX fragment in a colour, for Tex terms: tex(COST, 'c') → "\color{<the hex of COST>}{c}". */
export const tex = (hex: string, s: string) => `\\color{${hex}}{${s}}`;

/** Full-canvas SVG layer for marks (Axes, Line, Node, Connector, Scribble, shapes). */
export const Svg: React.FC<{children: React.ReactNode; style?: React.CSSProperties}> = ({children, style}) => (
  <svg width={CANVAS.w} height={CANVAS.h} viewBox={`0 0 ${CANVAS.w} ${CANVAS.h}`} style={{position: 'absolute', inset: 0, ...style}}>
    {children}
  </svg>
);

/** Scene title: display role at the title step, top-left inside the safe margin. One line. */
export const Title: React.FC<{children: string; start: number}> = ({children, start}) => (
  <Text role="display" step="title" start={start} style={{position: 'absolute', left: M.x, top: M.y + 20, width: CANVAS.w - 2 * M.x}}>
    {children}
  </Text>
);

/** Label typography (label role at the label step, tabular figures, no wrapping) as an inline style. */
export const useLabel = (color: string = C.textSecondary): React.CSSProperties => {
  const {px} = useUnits();
  return {
    fontFamily: FONT.label,
    fontWeight: S.typography.roles.label.weight,
    fontSize: px(S.typography.scale.steps.label),
    lineHeight: S.typography.roles.label.lineHeight,
    letterSpacing: `${S.typography.roles.label.tracking}em`,
    color,
    fontVariantNumeric: 'tabular-nums lining-nums',
    whiteSpace: 'nowrap',
  };
};

/** 0→1 entrance opacity starting at `start` (short duration, enter easing). */
export const useFade = (start: number) => {
  const frame = useCurrentFrame();
  const {dur} = useUnits();
  return prog(frame, start, dur('short'), EASE.enter);
};

/** A value rolling from a to b, starting at `start`, over the medium duration (counters, bars
 * that change). Pass Infinity as `start` to hold at a. */
export const useRoll = (a: number, b: number, start: number) => {
  const frame = useCurrentFrame();
  const {dur} = useUnits();
  return Number.isFinite(start) ? a + (b - a) * prog(frame, start, dur('medium')) : a;
};

/** Hero number: display role at the display step, tabular lining figures. `unit` is set after
 * a thin space in the label face at body size, in the secondary text colour. */
export const BigNumber: React.FC<{children: React.ReactNode; color: string; unit?: string; style?: React.CSSProperties}> = ({children, color, unit, style}) => {
  const {px} = useUnits();
  return (
    <div
      style={{
        fontFamily: FONT.display,
        fontWeight: S.typography.roles.display.weight,
        fontSize: px(S.typography.scale.steps.display),
        lineHeight: S.typography.roles.display.lineHeight,
        color,
        fontVariantNumeric: 'tabular-nums lining-nums',
        whiteSpace: 'nowrap',
        ...style,
      }}
    >
      {children}
      {unit ? (
        <span style={{fontFamily: FONT.label, fontWeight: S.typography.roles.label.weight, fontSize: px(S.typography.scale.steps.body), color: C.textSecondary}}>
          {UNIT_GAP}
          {unit}
        </span>
      ) : null}
    </div>
  );
};

/** A unit inside running text: thin space, then the unit in the secondary text colour. */
export const Unit: React.FC<{children: string}> = ({children}) => (
  <span style={{color: C.textSecondary}}>
    {UNIT_GAP}
    {children}
  </span>
);

/**
 * Label that fades in at `start`, placed by an anchor point: (x, y) is the label's left / centre /
 * right edge (per `anchor`) and its vertical middle. Use it beside nodes, bars and points.
 */
export const Label: React.FC<{
  x: number;
  y: number;
  start: number;
  children: React.ReactNode;
  color?: string;
  anchor?: 'left' | 'center' | 'right';
  style?: React.CSSProperties;
}> = ({x, y, start, children, color = C.textSecondary, anchor = 'left', style}) => {
  const opacity = useFade(start);
  const label = useLabel(color);
  const dx = anchor === 'center' ? '-50%' : anchor === 'right' ? '-100%' : '0';
  return <div style={{...label, position: 'absolute', left: x, top: y, transform: `translate(${dx}, -50%)`, opacity, ...style}}>{children}</div>;
};

/** Panel behind grouped content (the style's panel colour and radius, no border); fades in. */
export const Panel: React.FC<{x: number; y: number; w: number; h: number; start: number; children?: React.ReactNode; style?: React.CSSProperties}> = ({
  x,
  y,
  w,
  h,
  start,
  children,
  style,
}) => {
  const opacity = useFade(start);
  const {px} = useUnits();
  return (
    <div style={{position: 'absolute', left: x, top: y, width: w, height: h, backgroundColor: S.canvas.framing.panelColor, borderRadius: px(S.canvas.framing.panelRadius), opacity, ...style}}>
      {children}
    </div>
  );
};
