import React from 'react';
import {useCurrentFrame} from 'remotion';
import {C, EASE, FONT, S, W, prog, useUnits} from '../style';

export type Plot = {x0: number; x1: number; y0: number; y1: number; xMax: number; yMax: number};
export const sx = (p: Plot, v: number) => p.x0 + (v / p.xMax) * (p.x1 - p.x0);
export const sy = (p: Plot, v: number) => p.y0 - (v / p.yMax) * (p.y0 - p.y1);

// Spread onto SVG <text> as attributes; numeric figures need CSS (no SVG attribute exists for them).
const labelStyle = (px: (v: number) => number, color: string = C.textSecondary) => ({
  fontFamily: FONT.label,
  fontWeight: S.typography.roles.label.weight,
  fontSize: px(S.typography.scale.steps.label),
  fill: color,
  style: {fontVariantNumeric: 'tabular-nums'} as React.CSSProperties,
});

/** Axes with sparse ticks and axis titles centred along each axis (titles must include units). */
export const Axes: React.FC<{p: Plot; xTicks: number[]; yTicks: number[]; xTitle: string; yTitle: string; fmtY?: (v: number) => string; start: number}> = ({
  p,
  xTicks,
  yTicks,
  xTitle,
  yTitle,
  fmtY = String,
  start,
}) => {
  const frame = useCurrentFrame();
  const {px, dur} = useUnits();
  const a = prog(frame, start, dur('medium'));
  const t = prog(frame, start + dur('short'), dur('short'), EASE.enter);
  const ls = labelStyle(px);
  return (
    <g>
      <g stroke={C.textSecondary} strokeWidth={px(W.thin)} strokeLinecap="round">
        <line x1={p.x0} y1={p.y0} x2={p.x0 + (p.x1 - p.x0) * a} y2={p.y0} />
        <line x1={p.x0} y1={p.y0} x2={p.x0} y2={p.y0 - (p.y0 - p.y1) * a} />
      </g>
      <g opacity={t}>
        {xTicks.map((v) => (
          <g key={`x${v}`}>
            <line x1={sx(p, v)} x2={sx(p, v)} y1={p.y0} y2={p.y0 + px(10)} stroke={C.textSecondary} strokeWidth={px(W.thin)} />
            <text x={sx(p, v)} y={p.y0 + px(44)} textAnchor="middle" {...ls}>
              {v}
            </text>
          </g>
        ))}
        {yTicks.map((v) => (
          <g key={`y${v}`}>
            <line x1={p.x0 - px(10)} x2={p.x0} y1={sy(p, v)} y2={sy(p, v)} stroke={C.textSecondary} strokeWidth={px(W.thin)} />
            <text x={p.x0 - px(20)} y={sy(p, v) + px(10)} textAnchor="end" {...ls}>
              {fmtY(v)}
            </text>
          </g>
        ))}
        <text x={(p.x0 + p.x1) / 2} y={p.y0 + px(96)} textAnchor="middle" {...ls}>
          {xTitle}
        </text>
        <text transform={`translate(${p.x0 - px(130)} ${(p.y0 + p.y1) / 2}) rotate(-90)`} textAnchor="middle" {...ls}>
          {yTitle}
        </text>
      </g>
    </g>
  );
};

type SeriesStyle = (typeof S.color.categorical)[number];

/** A data series drawn left to right with its redundant encoding (colour + weight + dash). */
export const Line: React.FC<{p: Plot; fn: (x: number) => number; series: SeriesStyle; start: number; samples?: number}> = ({p, fn, series, start, samples = 120}) => {
  const frame = useCurrentFrame();
  const {px, dur} = useUnits();
  const q = prog(frame, start, dur('long'));
  if (q <= 0) return null;
  const xEnd = p.xMax * q;
  let d = '';
  for (let i = 0; i <= samples; i++) {
    const x = (xEnd * i) / samples;
    d += `${i ? 'L' : 'M'}${sx(p, x).toFixed(1)},${sy(p, fn(x)).toFixed(1)}`;
  }
  return (
    <path
      d={d}
      fill="none"
      stroke={series.color}
      strokeWidth={px(W[series.stroke as keyof typeof W])}
      strokeDasharray={series.dash ? series.dash.map(px).join(' ') : undefined}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  );
};

/** Uncertainty as a translucent band between lo(x) and hi(x), revealed with its series. */
export const Band: React.FC<{p: Plot; lo: (x: number) => number; hi: (x: number) => number; color: string; start: number}> = ({p, lo, hi, color, start}) => {
  const frame = useCurrentFrame();
  const {dur} = useUnits();
  const q = prog(frame, start, dur('long'));
  if (q <= 0) return null;
  const n = 80;
  const xs = Array.from({length: n + 1}, (_, i) => (p.xMax * q * i) / n);
  const top = xs.map((x) => `${sx(p, x).toFixed(1)},${sy(p, hi(x)).toFixed(1)}`);
  const bot = xs.reverse().map((x) => `${sx(p, x).toFixed(1)},${sy(p, lo(x)).toFixed(1)}`);
  return <path d={`M${top.join('L')}L${bot.join('L')}Z`} fill={color} opacity={S.line.fill.bandOpacity} />;
};

/** Direct label at a series end, in the series colour. */
export const EndLabel: React.FC<{x: number; y: number; text: string; color: string; start: number}> = ({x, y, text, color, start}) => {
  const frame = useCurrentFrame();
  const {px, dur} = useUnits();
  return (
    <text x={x} y={y + px(10)} opacity={prog(frame, start, dur('short'), EASE.enter)} {...labelStyle(px, color)}>
      {text}
    </text>
  );
};
