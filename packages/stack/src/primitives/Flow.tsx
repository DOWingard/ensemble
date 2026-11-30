// Deterministic particle stream along a path: dots, coins or tiny people travelling at constant
// speed, spawned at a steady seeded rate. Every particle's position is a closed-form function of the
// frame, so any frame renders identically in preview, render and parallel render workers.
import React, {useMemo} from 'react';
import {random, useCurrentFrame, useVideoConfig} from 'remotion';
import {F, S, W, ramp, useUnits} from '../style';
import {log} from '../lib/log';
import {asPolyline, pointAt, type Pt} from '../lib/path';
import {useLook} from './look';

export type FlowGlyph = 'dot' | 'coin' | 'person';

export type FlowProps = {
  /** SVG path string or a list of points (world px); particles run from its start to its end. */
  path: string | Pt[];
  /** First frame particles leave the start (default 0). */
  start?: number;
  /** Last frame a particle is emitted; the ones in flight finish their trip (default: never stops). */
  end?: number;
  /** Particles emitted per second (default 3). */
  rate?: number;
  /** Travel speed in px per second (default 260). */
  speed?: number;
  glyph?: FlowGlyph;
  /** Glyph size in px: dot diameter, coin diameter, person height (defaults 10, 26, 34). */
  size?: number;
  color?: string;
  /** Sideways scatter in px either side of the path (default 0: single file). */
  spread?: number;
  /** Seeded ±fraction of irregularity in spawn times (default 0.35). */
  jitter?: number;
  /** Show the stream already in steady state at `start` instead of the first particle leaving then. */
  prefill?: boolean;
  /** Draw the path itself as a thin track under the particles. */
  track?: boolean;
  seed?: string;
  opacity?: number;
};

const Glyph: React.FC<{kind: FlowGlyph; x: number; y: number; size: number; color: string; ink: string; squash: number; thin: number}> = ({kind, x, y, size, color, ink, squash, thin}) => {
  if (kind === 'dot') return <circle cx={x} cy={y} r={size / 2} fill={color} />;
  if (kind === 'coin') {
    const r = size / 2;
    const rx = r * (0.35 + 0.65 * squash);
    return (
      <g>
        <ellipse cx={x} cy={y} rx={rx} ry={r} fill={color} stroke={ink} strokeWidth={thin} />
        <ellipse cx={x} cy={y} rx={rx * 0.62} ry={r * 0.62} fill="none" stroke={ink} strokeWidth={thin} />
      </g>
    );
  }
  // A person icon: head over a rounded body, standing on the path.
  const h = size;
  const head = h * 0.17;
  const bw = h * 0.36;
  const top = y - h;
  return (
    <g>
      <circle cx={x} cy={top + head} r={head} fill={color} />
      <path
        d={`M${x - bw / 2},${y} V${top + head * 2.9} Q${x - bw / 2},${top + head * 2.25} ${x},${top + head * 2.25} Q${x + bw / 2},${top + head * 2.25} ${x + bw / 2},${top + head * 2.9} V${y} Z`}
        fill={color}
      />
    </g>
  );
};

export const Flow: React.FC<FlowProps> = ({
  path,
  start = 0,
  end,
  rate = 3,
  speed = 260,
  glyph = 'dot',
  size,
  color,
  spread = 0,
  jitter = 0.35,
  prefill = false,
  track = false,
  seed = 'flow',
  opacity = 1,
}) => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const {px} = useUnits();
  const look = useLook();
  const key = typeof path === 'string' ? path : JSON.stringify(path);
  const pl = useMemo(() => asPolyline(path, 'Flow'), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!pl || pl.length <= 0) return null;
  if (!(rate > 0) || !(speed > 0)) {
    log('warn', 'Flow', 'rate and speed must be positive; stream hidden', {rate, speed, seed});
    return null;
  }
  const sz = size ?? {dot: 10, coin: 26, person: 34}[glyph];
  const fill = color ?? (glyph === 'coin' ? F.orange.primary : look.figure);
  const ink = glyph === 'coin' ? look.bg : look.ink;
  const t = (frame - start) / fps; // seconds since the stream started
  const travel = pl.length / speed; // seconds a particle needs end to end
  const tEnd = end === undefined ? Infinity : (end - start) / fps;
  const k0 = Math.floor((t - travel) * rate) - 1;
  const k1 = Math.floor(Math.min(t, tEnd) * rate) + 1;
  const edge = Math.min(40, pl.length * 0.08); // fade in/out length at the ends, px
  const particles: React.ReactNode[] = [];
  for (let k = prefill ? k0 : Math.max(0, k0); k <= k1; k++) {
    const born = (k + (random(`${seed}-j-${k}`) - 0.5) * jitter) / rate;
    if (born > tEnd || (!prefill && born < 0)) continue;
    const s = (t - born) * speed;
    if (s < 0 || s > pl.length) continue;
    const {p, angle} = pointAt(pl, s);
    const off = spread ? (random(`${seed}-s-${k}`) * 2 - 1) * spread : 0;
    const x = p[0] - Math.sin(angle) * off;
    const y = p[1] + Math.cos(angle) * off;
    const a = Math.min(1, s / edge, (pl.length - s) / edge);
    const squash = glyph === 'coin' ? Math.abs(Math.cos(2 * Math.PI * (0.6 * (t - born) + random(`${seed}-r-${k}`)))) : 1;
    particles.push(
      <g key={k} opacity={a}>
        <Glyph kind={glyph} x={x} y={y} size={sz} color={fill} ink={ink} squash={squash} thin={px(W.hair)} />
      </g>,
    );
  }
  return (
    <g opacity={opacity}>
      {track && <path d={pl.pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('')} fill="none" stroke={ramp([look.bg, look.ink], 0.35)} strokeWidth={px(W.thin)} strokeLinecap="round" strokeDasharray={S.line.dashes.dotted.map(px).join(' ')} />}
      {particles}
    </g>
  );
};
