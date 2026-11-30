// Showcase of the graphic register: a short story in three acts. A street where a crowd ignores one
// shop for another, its keeper struggles and is helped, and the crowd comes back; the idea spreads
// across a globe; people, shop and growth as a morph and particle flows. Rendered in both looks.
import React from 'react';
import {AbsoluteFill, Sequence, useCurrentFrame, useVideoConfig} from 'remotion';
import {F, S, prog, EASE, useUnits} from '../style';
import {LookProvider, useLook, type LookName} from '../primitives/look';
import {Camera, type CameraKey, type Viewport} from '../primitives/Camera';
import {Set} from '../primitives/Set';
import {Crowd} from '../primitives/Crowd';
import {Figure, figurePosition, type MoveCue, type PoseCue} from '../primitives/Figure';
import {Cart, Skyline, StreetLamp, Storefront, Tree} from '../primitives/props';
import {ArcFan, CITIES, Globe, GlobePoint, type CityName} from '../primitives/Globe';
import {Morph, shapes} from '../primitives/Morph';
import {Flow} from '../primitives/Flow';

const ACT1 = 1500;
const ACT2 = 420;
const ACT3 = 420;
export const GraphicShowcase_FRAMES = ACT1 + ACT2 + ACT3;

const W = S.canvas.formats.landscape.width;
const H = S.canvas.formats.landscape.height;
const ORANGE = F.orange.primary;

/** Lit look: the world sits on a light panel inset from the frame. */
const useViewport = (): Viewport | undefined => {
  const look = useLook();
  return look.backdrop ? {x: 48, y: 48, w: W - 96, h: H - 96} : undefined;
};

const Canvas: React.FC<{children: React.ReactNode}> = ({children}) => (
  <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} style={{position: 'absolute', inset: 0}}>
    {children}
  </svg>
);

/** Acts open and close through black; nothing else in the showcase fades. */
const ActFade: React.FC<{len: number; children: React.ReactNode}> = ({len, children}) => {
  const frame = useCurrentFrame();
  const {f} = useUnits();
  const t = S.transitions.betweenActs;
  const inn = prog(frame, 0, f(t.fadeIn), EASE.enter);
  const out = 1 - prog(frame, len - f(t.fadeOut), f(t.fadeOut), EASE.exit);
  return (
    <AbsoluteFill>
      {children}
      <AbsoluteFill style={{backgroundColor: '#000000', opacity: 1 - Math.min(inn, out)}} />
    </AbsoluteFill>
  );
};

// ------------------------------------------------------------------ act 1: the street

const GROUND = 860;
const SHOP_A = 650;
const SHOP_B = 2150;
const KEEPER0: [number, number] = [1080, 905];
const HELPER0: [number, number] = [-300, 940];
const CART_DX = 168;
const PUSH_AT = 1172;
const PUSH_BY = 270;

const STREET_CAM: CameraKey[] = [
  {frame: 0, x: 1330, y: 470, zoom: 0.84},
  {frame: 220, x: 1380, y: 470, zoom: 0.86},
  {frame: 520, x: 2080, y: 560, zoom: 1.0},
  {frame: 600, x: 2080, y: 560, zoom: 1.0},
  {frame: 800, x: 1140, y: 760, zoom: 1.75},
  {frame: 1160, x: 1200, y: 760, zoom: 1.75},
  {frame: 1400, x: 1420, y: 470, zoom: 0.84},
];

const KEEPER_MOVES: MoveCue[] = [{at: PUSH_AT, to: [KEEPER0[0] + PUSH_BY, KEEPER0[1]]}];
const KEEPER_POSES: PoseCue[] = [
  {at: 0, pose: 'stand'},
  {at: 640, pose: 'push'},
  {at: 760, pose: 'slump'},
  {at: 830, pose: 'push', ease: 'anticipate'},
  {at: 910, pose: 'slump'},
  {at: 1035, pose: 'handshake', facing: -1},
  {at: 1100, pose: 'push', facing: 1},
  {at: 1262, pose: 'cheer', ease: 'anticipate'},
];
const HELPER_MOVES: MoveCue[] = [
  {at: 680, to: [860, 935]},
  {at: 1070, to: [1096, 942]},
  {at: PUSH_AT, to: [1096 + PUSH_BY, 942]},
];
const HELPER_POSES: PoseCue[] = [
  {at: 0, pose: 'stand'},
  {at: 1028, pose: 'handshake', facing: 1},
  {at: 1110, pose: 'push'},
  {at: 1270, pose: 'cheer', ease: 'anticipate'},
];

const Street: React.FC = () => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const keeper = figurePosition(KEEPER0[0], KEEPER0[1], KEEPER_MOVES, frame, fps, 320, 'keeper');
  return (
    <Canvas>
      <Camera keys={STREET_CAM} viewport={useViewport()}>
        <Set ground={GROUND} bg={<Skyline x={1400} y={GROUND} width={5200} size={520} seed="street" />}>
          <Tree x={150} y={GROUND} size={430} kind="tall" />
          <Storefront x={SHOP_A} y={GROUND} awning="plain" lit={false} doorSide="right" />
          <StreetLamp x={1500} y={GROUND} />
          <Tree x={1700} y={GROUND} size={400} />
          <Storefront x={SHOP_B} y={GROUND} awning="striped" accent={ORANGE} lit doorSide="left" />
          <StreetLamp x={2700} y={GROUND} facing={-1} />
          <Tree x={2950} y={GROUND} size={460} kind="tall" />
          <Crowd
            count={11}
            seed="street"
            area={{x: 300, y: 885, w: 650, h: 70}}
            height={300}
            behaviors={[
              {at: 0, type: 'mill', radius: 160},
              {at: 200, type: 'gather', to: [SHOP_B - 40, 888], radius: 360},
              {at: 1110, type: 'face', to: KEEPER0},
              {at: 1180, type: 'gather', to: [1920, 886], radius: 300},
              {at: 1390, type: 'face', to: [KEEPER0[0] + PUSH_BY, KEEPER0[1]]},
              {at: 1430, type: 'pose', pose: 'cheer', share: 0.45},
            ]}
          />
          <Cart x={keeper.x + CART_DX} y={KEEPER0[1] - 2} size={190} full />
          <Figure x={KEEPER0[0]} y={KEEPER0[1]} height={320} hair="none" build="broad" coat moves={KEEPER_MOVES} poses={KEEPER_POSES} seed="keeper" />
          <Figure x={HELPER0[0]} y={HELPER0[1]} height={310} hair="ponytail" build="slim" color={ORANGE} moves={HELPER_MOVES} poses={HELPER_POSES} seed="helper" />
        </Set>
      </Camera>
    </Canvas>
  );
};

// ------------------------------------------------------------------ act 2: the globe

const FAN: CityName[] = ['London', 'Berlin', 'Stockholm', 'New York', 'Toronto', 'São Paulo', 'Lagos', 'Nairobi', 'Cairo', 'Dubai'];

const World: React.FC = () => (
  <Canvas>
    <Camera keys={[{frame: 0, x: 960, y: 540, zoom: 1}, {frame: ACT2, x: 960, y: 520, zoom: 1.12}]} viewport={useViewport()}>
      <Globe cx={960} cy={540} r={400} lon={-40} lat={26} spin={3} start={0} graticule views={[{frame: 30, lon: -14, lat: 24, len: 110}]}>
        {FAN.map((c, i) => (
          <GlobePoint key={c} {...CITIES[c]} start={170 + i * 6} r={5} />
        ))}
        <ArcFan from="Lisbon" to={FAN} start={160} stagger={9} len={80} />
        <GlobePoint {...CITIES.Lisbon} start={140} r={9} color={ORANGE} />
      </Globe>
    </Camera>
  </Canvas>
);

// ------------------------------------------------------------------ act 3: people, shop, growth

const ICON_X = 960;
const ICON_BASE = 740;
const SHOP_ICON = (() => {
  const cx = ICON_X;
  const b = ICON_BASE;
  const body = `M${cx - 160},${b} V${b - 220} H${cx + 160} V${b} Z`;
  // The door is wound the other way so it stays a hole under the nonzero fill rule.
  const door = `M${cx - 44},${b} H${cx + 44} V${b - 140} H${cx - 44} Z`;
  const scallops = [1, 2, 3, 4].map((i) => `A50,32 0 0 1 ${cx + 200 - 100 * i},${b - 220}`).join(' ');
  const awning = `M${cx - 200},${b - 220} L${cx - 172},${b - 305} H${cx + 172} L${cx + 200},${b - 220} ${scallops} Z`;
  return `${body} ${door} ${awning}`;
})();
const ARROW = shapes.arrowUp(ICON_X - 170, ICON_BASE - 430, 340, 430);
const BARS = shapes.bars(ICON_X - 200, ICON_BASE, 400, 430, [0.36, 0.64, 1]);

const Growth: React.FC = () => (
  <Canvas>
    <Camera keys={[]} viewport={useViewport()}>
      <Flow path={[[-60, ICON_BASE], [500, ICON_BASE], [ICON_X - 10, ICON_BASE]]} glyph="person" size={62} rate={2.2} speed={260} end={190} prefill seed="in" />
      <Morph
        keys={[
          {at: 0, d: SHOP_ICON},
          {at: 190, d: ARROW, fill: ORANGE},
          {at: 300, d: BARS, fill: ORANGE},
        ]}
        len={60}
      />
      <Flow path={`M ${ICON_X + 230} ${ICON_BASE - 260} C 1450 ${ICON_BASE - 260} 1560 300 1960 230`} glyph="coin" size={32} rate={3.4} speed={330} start={230} spread={16} seed="out" track />
    </Camera>
  </Canvas>
);

// ------------------------------------------------------------------ composition

const Showcase: React.FC<{look: LookName}> = ({look}) => (
  <LookProvider look={look}>
    <AbsoluteFill style={{backgroundColor: S.surface.canvas}}>
      <Sequence durationInFrames={ACT1}>
        <ActFade len={ACT1}>
          <Street />
        </ActFade>
      </Sequence>
      <Sequence from={ACT1} durationInFrames={ACT2}>
        <ActFade len={ACT2}>
          <World />
        </ActFade>
      </Sequence>
      <Sequence from={ACT1 + ACT2} durationInFrames={ACT3}>
        <ActFade len={ACT3}>
          <Growth />
        </ActFade>
      </Sequence>
    </AbsoluteFill>
  </LookProvider>
);

export const GraphicShowcase: React.FC = () => <Showcase look="silhouette" />;
export const GraphicShowcaseLit: React.FC = () => <Showcase look="lit" />;
