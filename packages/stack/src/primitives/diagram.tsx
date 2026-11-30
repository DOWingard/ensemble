import React from 'react';
import {useCurrentFrame} from 'remotion';
import {C, EASE, F, S, W, prog, useUnits} from '../style';

type NodeProps = {x: number; y: number; r?: number; w?: number; h?: number; start: number; active?: boolean; activeFrom?: number};

/** Diagram node: circle (r) or rounded rectangle (w × h). Outline draws on, then fill fades. */
export const Node: React.FC<NodeProps> = ({x, y, r, w = 0, h = 0, start, active = false, activeFrom = Infinity}) => {
  const frame = useCurrentFrame();
  const {px, dur} = useUnits();
  const draw = prog(frame, start, dur('medium'));
  const fill = active ? prog(frame, Math.max(start + dur('medium'), activeFrom), dur('short')) : 0;
  const common = {
    stroke: S.diagrams.nodes.strokeColor,
    strokeWidth: px(W.base),
    pathLength: 1,
    strokeDasharray: 1,
    strokeDashoffset: 1 - draw,
    fill: F.purple.deep,
    fillOpacity: fill,
  };
  return r ? (
    <circle cx={x} cy={y} r={r} {...common} transform={`rotate(-90 ${x} ${y})`} />
  ) : (
    <rect x={x - w / 2} y={y - h / 2} width={w} height={h} rx={px(S.line.shape.cornerRadius)} {...common} />
  );
};

/** Curved connector with an open-chevron arrowhead; dashes travel along it to show flow. */
export const Connector: React.FC<{d: string; end: [number, number]; angle: number; start: number; flowing?: boolean}> = ({d, end, angle, start, flowing = true}) => {
  const frame = useCurrentFrame();
  const {px, dur, fps} = useUnits();
  const draw = prog(frame, start, dur('medium'));
  const done = frame >= start + dur('medium');
  const dash = S.line.dashes.dashed.map(px);
  const L = S.line.arrowhead.length;
  const a = (S.line.arrowhead.angle * Math.PI) / 180;
  const head = [angle + Math.PI - a, angle + Math.PI + a].map((t) => `${end[0] + px(L) * Math.cos(t)},${end[1] + px(L) * Math.sin(t)}`);
  // Flow speed: one dash period per second.
  const offset = -(((frame - start) / fps) * (dash[0] + dash[1]));
  return (
    <g stroke={S.diagrams.connectors.color === 'textSecondary' ? C.textSecondary : S.diagrams.connectors.color} strokeWidth={px(W.thin)} fill="none" strokeLinecap="round" strokeLinejoin="round">
      {done && flowing ? (
        <path d={d} strokeDasharray={dash.join(' ')} strokeDashoffset={offset} />
      ) : (
        <path d={d} pathLength={1} strokeDasharray={1} strokeDashoffset={1 - draw} />
      )}
      <path d={`M${head[0]} L${end[0]},${end[1]} L${head[1]}`} opacity={prog(frame, start + dur('medium') - dur('micro'), dur('micro'), EASE.enter)} />
    </g>
  );
};
