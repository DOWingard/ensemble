// Figure rig lab: pose sheet in both looks, walk cycles, turnarounds and variants. Used to review
// the rig with stills; not part of any video.
import React from 'react';
import {AbsoluteFill, Sequence} from 'remotion';
import {C, FONT, S, useUnits} from '../style';
import {Figure, POSES, type PoseName} from '../primitives/Figure';
import {LookProvider, useLook} from '../primitives/look';

const PAGE = 120;
export const FigureLab_FRAMES = PAGE * 7;

const Label: React.FC<{x: number; y: number; children: string}> = ({x, y, children}) => {
  const {px} = useUnits();
  return (
    <div style={{position: 'absolute', left: x - 150, top: y, width: 300, textAlign: 'center', fontFamily: FONT.label, fontSize: px(S.typography.scale.steps.label), color: C.textSecondary}}>
      {children}
    </div>
  );
};

const Backdrop: React.FC = () => {
  const look = useLook();
  return look.backdrop ? <rect x={60} y={40} width={1800} height={1000} rx={S.canvas.framing.panelRadius} fill={look.backdrop} /> : null;
};

const NAMES = Object.keys(POSES) as PoseName[];

const PoseSheet: React.FC = () => {
  const perRow = 9;
  const H = 300;
  return (
    <AbsoluteFill>
      <svg width={1920} height={1080} style={{position: 'absolute', inset: 0}}>
        <Backdrop />
        {NAMES.map((n, i) => {
          const row = Math.floor(i / perRow);
          const col = i % perRow;
          const x = 170 + col * 197;
          const y = 440 + row * 470;
          return <Figure key={n} x={x} y={y} height={H} poses={[{at: 0, pose: n}]} hair={(['short', 'bun', 'ponytail', 'long', 'curly', 'none'] as const)[i % 6]} seed={n} idle={false} />;
        })}
      </svg>
      {NAMES.map((n, i) => (
        <Label key={n} x={170 + (i % perRow) * 197} y={452 + Math.floor(i / perRow) * 470}>
          {n}
        </Label>
      ))}
    </AbsoluteFill>
  );
};

const WalkPage: React.FC = () => (
  <AbsoluteFill>
    <svg width={1920} height={1080} style={{position: 'absolute', inset: 0}}>
      <Backdrop />
      <Figure x={150} y={420} height={320} moves={[{at: 0, to: [1750, 420]}]} seed="w1" />
      <Figure x={1750} y={760} height={300} build="heavy" hair="curly" coat moves={[{at: 10, to: [200, 760]}]} seed="w2" />
      <Figure x={300} y={1000} height={280} build="slim" hair="ponytail" bag="shoulder" moves={[{at: 0, to: [900, 1000]}, {at: 70, to: [500, 1000]}]} seed="w3" />
      <Figure x={1300} y={1000} height={330} build="broad" hair="none" poses={[{at: 0, pose: 'stand'}, {at: 20, pose: 'cheer', ease: 'anticipate'}, {at: 70, pose: 'gesture', toward: [1700, 700]}]} seed="w4" />
    </svg>
  </AbsoluteFill>
);

const Variants: React.FC = () => {
  const builds = ['slim', 'average', 'broad', 'heavy'] as const;
  return (
    <AbsoluteFill>
      <svg width={1920} height={1080} style={{position: 'absolute', inset: 0}}>
        <Backdrop />
        {builds.map((bd, i) => (
          <Figure key={bd} x={200 + i * 210} y={500} height={300 + (i - 1) * 14} build={bd} hair={(['long', 'short', 'none', 'curly'] as const)[i]} seed={bd} idle={false} />
        ))}
        <Figure x={1080} y={500} height={310} coat hair="short" seed="coat" idle={false} />
        <Figure x={1300} y={500} height={300} bag="shoulder" hair="bun" seed="bag" idle={false} />
        <Figure x={1520} y={500} height={300} bag="backpack" hair="ponytail" seed="bp" idle={false} poses={[{at: 0, pose: 'phone'}]} />
        <Figure x={1740} y={500} height={300} coat={S.color.families.orange.primary} seed="hero" idle={false} poses={[{at: 0, pose: 'point'}]} color={S.color.families.orange.primary} />
        {[0, 1, 2, 3, 4, 5, 6].map((k) => (
          <Figure key={k} x={200 + k * 240} y={1000} height={340} seed={`t${k}`} idle={false} poses={[{at: 0, pose: {...POSES.stand, turn: -1 + k / 3}}]} />
        ))}
      </svg>
    </AbsoluteFill>
  );
};

const CloseUp: React.FC = () => (
  <AbsoluteFill>
    <svg width={1920} height={1080} style={{position: 'absolute', inset: 0}}>
      <Backdrop />
      <Figure x={260} y={1010} height={820} seed="c1" idle={false} poses={[{at: 0, pose: {...POSES.stand, turn: 0}}]} hair="short" />
      <Figure x={720} y={1010} height={820} seed="c2" idle={false} poses={[{at: 0, pose: {...POSES.stand, turn: 0.45}}]} hair="ponytail" />
      <Figure x={1180} y={1010} height={820} seed="c3" idle={false} poses={[{at: 0, pose: {...POSES.stand, turn: 1}}]} hair="long" />
      <Figure x={1640} y={1010} height={820} seed="c4" idle={false} poses={[{at: 0, pose: 'walk'}]} hair="curly" />
    </svg>
  </AbsoluteFill>
);

export const FigureLab: React.FC = () => (
  <AbsoluteFill style={{backgroundColor: S.surface.canvas}}>
    <Sequence durationInFrames={PAGE}>
      <PoseSheet />
    </Sequence>
    <Sequence from={PAGE} durationInFrames={PAGE}>
      <LookProvider look="lit">
        <PoseSheet />
      </LookProvider>
    </Sequence>
    <Sequence from={PAGE * 2} durationInFrames={PAGE * 2}>
      <WalkPage />
    </Sequence>
    <Sequence from={PAGE * 4} durationInFrames={PAGE}>
      <Variants />
    </Sequence>
    <Sequence from={PAGE * 5} durationInFrames={PAGE}>
      <LookProvider look="lit">
        <Variants />
      </LookProvider>
    </Sequence>
    <Sequence from={PAGE * 6} durationInFrames={PAGE}>
      <CloseUp />
    </Sequence>
  </AbsoluteFill>
);
