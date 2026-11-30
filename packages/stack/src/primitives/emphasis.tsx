import React from 'react';
import {interpolate, random, useCurrentFrame} from 'remotion';
import {EASE, S, W, prog, useUnits} from '../style';

/**
 * Hand-drawn circle around a target: ~1.15 loops, radius drifting outward slightly each loop,
 * low-frequency wobble. Drawn on over style.emphasis.devices.scribbleCircle.draw seconds.
 */
export const Scribble: React.FC<{cx: number; cy: number; rx: number; ry: number; color: string; start: number; seed?: string}> = ({
  cx,
  cy,
  rx,
  ry,
  color,
  start,
  seed = 's',
}) => {
  const frame = useCurrentFrame();
  const {px, f} = useUnits();
  const d = S.emphasis.devices.scribbleCircle;
  const p = prog(frame, start, f(d.draw), EASE.standard);
  if (p <= 0) return null;
  const turns = d.loops * 2 * Math.PI;
  const t0 = -2.2 + random(`${seed}-a`) * 0.6;
  const phase = random(`${seed}-p`) * 6;
  const N = 90;
  let path = '';
  for (let i = 0; i <= N; i++) {
    const th = t0 + (turns * i) / N;
    const grow = 1 + 0.07 * (i / N);
    const wob = 1 + 0.035 * Math.sin(3 * th + phase) + 0.02 * Math.sin(5 * th + phase * 2);
    const x = cx + rx * grow * wob * Math.cos(th);
    const y = cy + ry * grow * wob * Math.sin(th) - 0.04 * ry * Math.cos(th);
    path += `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
  }
  return (
    <path d={path} fill="none" stroke={color} strokeWidth={px(W.base)} strokeLinecap="round" strokeLinejoin="round" pathLength={1} strokeDasharray={1} strokeDashoffset={1 - p} />
  );
};

/** Single glow flash (rise then decay), returned as a CSS filter for the emphasised element. */
export const useGlowFlash = (start: number, color: string) => {
  const frame = useCurrentFrame();
  const {px, f} = useUnits();
  const g = S.emphasis.devices.glowFlash;
  // Each part lasts at least a frame: a style may set a rise or a decay too short to round to one.
  const peak = start + Math.max(1, f(g.rise));
  const a = interpolate(frame, [start, peak, peak + Math.max(1, f(g.decay))], [0, 1, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  if (a <= 0.001) return undefined;
  const hex = Math.round(a * 230).toString(16).padStart(2, '0');
  return `drop-shadow(0 0 ${px(10)}px ${color}${hex}) drop-shadow(0 0 ${px(26)}px ${color}${hex})`;
};

/** Opacity for non-focal elements while something else is emphasised. */
export const useFocusDim = (from: number, to = Infinity) => {
  const frame = useCurrentFrame();
  const {dur} = useUnits();
  const target = S.emphasis.focusDim.opacity;
  const d = Math.max(1, dur(S.emphasis.focusDim.duration as 'short'));
  if (frame < from) return 1;
  if (frame < to) return interpolate(frame, [from, from + d], [1, target], {extrapolateRight: 'clamp', easing: EASE.standard});
  return interpolate(frame, [to, to + d], [target, 1], {extrapolateRight: 'clamp', easing: EASE.standard});
};
