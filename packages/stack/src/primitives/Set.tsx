// Layered backdrop for graphic-register scenes: far, middle and foreground layers that parallax
// under the <Camera>, a flat floor below the ground line, and the action layer in between.
import React from 'react';
import {S, W, useUnits} from '../style';
import {Parallax} from './Camera';
import {useLook} from './look';

const PAR = S.registers.graphic.parallax;

export type SetProps = {
  /** World y of the ground line (figures and ground props stand on it). */
  ground: number;
  /** Far layer: skyline, hills (moves registers.graphic.parallax.bg × the camera). */
  bg?: React.ReactNode;
  /** Middle distance (parallax.mid). */
  mid?: React.ReactNode;
  /** Foreground that passes in front of the action (parallax.fg); keep it sparse and at the frame edges. */
  fg?: React.ReactNode;
  /** Override the layer depths. */
  depths?: {bg?: number; mid?: number; fg?: number};
  /** Flat floor below the ground line (default true). */
  floor?: boolean;
  floorColor?: string;
  /** The action layer (moves with the camera). */
  children?: React.ReactNode;
};

export const Set: React.FC<SetProps> = ({ground, bg, mid, fg, depths, floor = true, floorColor, children}) => {
  const look = useLook();
  const {px} = useUnits();
  const d = {bg: depths?.bg ?? PAR.bg, mid: depths?.mid ?? PAR.mid, fg: depths?.fg ?? PAR.fg};
  // Wide enough to stay under any camera move within the style's zoom range.
  const span = {x0: -4000, x1: 6000};
  return (
    <g>
      {bg && <Parallax depth={d.bg}>{bg}</Parallax>}
      {mid && <Parallax depth={d.mid}>{mid}</Parallax>}
      {floor && (
        <g>
          <rect x={span.x0} y={ground} width={span.x1 - span.x0} height={4000} fill={floorColor ?? look.depth.bg} />
          <line x1={span.x0} x2={span.x1} y1={ground} y2={ground} stroke={look.ink} strokeWidth={px(W.thin)} strokeLinecap="round" />
        </g>
      )}
      {children}
      {fg && <Parallax depth={d.fg}>{fg}</Parallax>}
    </g>
  );
};

/** Alias of Set for scene files that also use JavaScript's built-in Set. */
export const Stage = Set;
