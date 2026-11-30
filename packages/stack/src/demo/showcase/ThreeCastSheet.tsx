// Cast sheet for the 3D graphic primitives: every figure pose, every prop, the globe and held
// props, labelled with SVG text placed over the 3D scene through worldToScreen3D. One static
// page per 30 frames.
import React from 'react';
import {AbsoluteFill, useCurrentFrame, useVideoConfig} from 'remotion';
import {F, FONT, S} from '../../style';
import {Stage3D} from '../../three/Stage3D';
import {camera3DAt, type Camera3DKey, worldToScreen3D} from '../../three/Camera3D';
import {Figure3D, POSES3D, type PoseName3D} from '../../three/Figure3D';
import {Box3D, Building3D, City3D} from '../../three/sets';
import {Cart3D, Chair3D, Coin3D, DESK3D_HEIGHT, Desk3D, Door3D, Laptop3D, Phone3D, StreetLamp3D, Storefront3D, Tree3D} from '../../three/props3d';
import {Globe3D} from '../../three/Globe3D';
import {Crowd3D} from '../../three/Crowd3D';
import type {V3} from '../../three/look3d';

const POSE_NAMES = Object.keys(POSES3D) as PoseName3D[];
const PER_PAGE = 6;
const SPACING = 1.7;
const PAGE_LEN = 30;

type Page = {keys: Camera3DKey[]; labels: {at: V3; text: string}[]; content: React.ReactNode; ground?: boolean};

const posePage = (names: PoseName3D[]): Page => {
  const x0 = (-(PER_PAGE - 1) * SPACING) / 2;
  return {
    keys: [{frame: 0, pos: [0, 1.7, 13.5], target: [0, 0.95, 0], fov: 30}],
    labels: names.map((n, i) => ({at: [x0 + i * SPACING, -0.35, 0], text: n})),
    content: names.map((n, i) => <Figure3D key={n} x={x0 + i * SPACING} z={0} facing={55} poses={[{at: 0, pose: n}]} seed={`cast-${n}`} idle={false} />),
  };
};

const POSE_PAGES: Page[] = Array.from({length: Math.ceil(POSE_NAMES.length / PER_PAGE)}, (_, p) => posePage(POSE_NAMES.slice(p * PER_PAGE, (p + 1) * PER_PAGE)));

const STREET: Page = {
  keys: [{frame: 0, pos: [-0.5, 2.6, 17], target: [-0.5, 2.0, 0], fov: 40}],
  labels: [
    {at: [-9, -0.6, 0], text: 'Tree3D'},
    {at: [-5.5, -0.6, 0], text: "kind='pine'"},
    {at: [-2.6, -0.6, 0], text: "kind='tall'"},
    {at: [0.4, -0.6, 0], text: 'StreetLamp3D lit'},
    {at: [3.2, -0.6, 0], text: 'Door3D open=0.4'},
    {at: [7.8, -0.6, 0], text: 'Storefront3D'},
  ],
  content: (
    <>
      <Tree3D x={-9} z={0} />
      <Tree3D x={-5.5} z={0} kind="pine" />
      <Tree3D x={-2.6} z={0} kind="tall" />
      <StreetLamp3D x={0.4} z={0} rotation={-30} lit />
      <Door3D x={3.2} z={0} open={0.4} />
      <Storefront3D x={7.8} z={0} width={5} depth={3} accent={F.orange.primary} lit />
    </>
  ),
};

const OFFICE: Page = {
  keys: [{frame: 0, pos: [0, 1.7, 7.2], target: [0, 0.65, 0], fov: 40}],
  labels: [
    {at: [-3.1, -0.3, 0.6], text: 'Desk3D Chair3D Laptop3D'},
    {at: [-1.2, -0.25, 0], text: "Chair3D 'simple'"},
    {at: [0.3, -0.25, 0], text: 'Cart3D full'},
    {at: [1.65, -0.25, 0], text: 'Box3D'},
    {at: [2.55, -0.25, 0], text: 'Coin3D'},
    {at: [3.4, -0.25, 0], text: 'Laptop3D'},
    {at: [4.2, -0.25, 0], text: 'Phone3D'},
  ],
  content: (
    <>
      <Desk3D x={-2.75} z={0} rotation={-90} pedestal="left" />
      <Laptop3D x={-2.8} y={DESK3D_HEIGHT} z={0} rotation={-90} />
      <Chair3D x={-3.6} z={0} rotation={90} />
      <Figure3D x={-3.6} z={0} facing={90} poses={[{at: 0, pose: 'type'}]} seed="cast-typist" />
      <Chair3D x={-1.2} z={0} kind="simple" rotation={30} />
      <Cart3D x={0.3} z={0} rotation={-25} full />
      <Box3D x={1.65} z={0} w={0.5} h={0.4} d={0.4} rotation={20} />
      <Coin3D x={2.55} z={0} color={F.orange.primary} rotation={-25} />
      <Laptop3D x={3.4} z={0} rotation={-20} lit />
      <Phone3D x={4.2} y={0.01} z={0} rotation={-20} />
    </>
  ),
};

const SETS: Page = {
  keys: [{frame: 0, pos: [0, 9, 46], target: [0, 8, -10], fov: 40}],
  labels: [
    {at: [-14, -2, 0], text: 'Building3D lit'},
    {at: [6, -2, 0], text: 'City3D clear=[plaza]'},
  ],
  content: (
    <>
      <Building3D x={-14} z={-2} w={8} d={8} h={22} lit seed={0.3} />
      <City3D area={{x: 14, z: -30, w: 64, d: 64}} seed="cast-city" heights={[6, 30]} clear={[{x: 4, z: -10, w: 12, d: 12}]} lit />
      <Figure3D x={4} z={2} facing={30} seed="cast-scale" />
    </>
  ),
};

const CROWD: Page = {
  keys: [{frame: 0, pos: [0, 5.5, 19], target: [0, 0.6, -2], fov: 40}],
  labels: [{at: [0, -0.2, 3.4], text: 'Crowd3D count={60} (mill)'}],
  content: <Crowd3D count={60} area={{x: 0, z: -2, w: 18, d: 9}} seed="cast-crowd" behaviors={[{at: -400, type: 'mill'}]} overrides={{17: {color: F.orange.primary}}} />,
};

const GLOBE: Page = {
  keys: [{frame: 0, pos: [0, 2.0, 12], target: [0, 1.3, 0], fov: 38}],
  labels: [
    {at: [-4.2, -0.4, 0], text: 'Globe3D'},
    {at: [0.2, -0.4, 0], text: "carry + hold 'both'"},
    {at: [2.6, -0.4, 0], text: 'phone + hold'},
    {at: [5.0, -0.4, 0], text: 'offer + hold'},
  ],
  content: (
    <>
      <Globe3D
        radius={1.5}
        position={[-4.2, 1.7, 0]}
        rotation={-10}
        tilt={30}
        points={[{city: 'London', size: 0.03}, {city: 'Lagos', color: F.green.primary, size: 0.03}]}
        arcs={['New York', 'São Paulo', 'Nairobi', 'Bangalore'].map((c) => ({from: 'London' as const, to: c as 'New York', at: -200, len: 1}))}
      />
      <Figure3D x={0.2} z={0} facing={55} poses={[{at: 0, pose: 'carry'}]} seed="cast-carry" hold={{hand: 'both', node: <Box3D x={0} y={-0.18} z={0.08} w={0.42} h={0.32} d={0.3} />}} />
      <Figure3D x={2.6} z={0} facing={55} poses={[{at: 0, pose: 'phone'}]} seed="cast-phone" hold={{node: <Phone3D x={0} z={0} rotation={0} />}} />
      <Figure3D x={5.0} z={0} facing={55} poses={[{at: 0, pose: 'offer'}]} seed="cast-offer" hold={{node: <Coin3D x={0} y={0.01} z={0.02} size={0.2} color={F.orange.primary} />}} />
    </>
  ),
};

const PAGES: Page[] = [...POSE_PAGES, STREET, OFFICE, SETS, CROWD, GLOBE];
export const ThreeCastSheet_FRAMES = PAGES.length * PAGE_LEN;

const Labels: React.FC<{page: Page}> = ({page}) => {
  const {width, height} = useVideoConfig();
  const pose = camera3DAt(page.keys, 0);
  return (
    <svg width="100%" height="100%" viewBox={`0 0 ${width} ${height}`}>
      {page.labels.map((l) => {
        const p = worldToScreen3D(pose, l.at, width, height);
        return p ? (
          <text key={l.text} x={p[0]} y={p[1]} textAnchor="middle" fill={S.color.neutrals.textSecondary} fontFamily={FONT.label} fontSize={28}>
            {l.text}
          </text>
        ) : null;
      })}
    </svg>
  );
};

export const ThreeCastSheet: React.FC = () => {
  const frame = useCurrentFrame();
  const page = PAGES[Math.min(PAGES.length - 1, Math.floor(frame / PAGE_LEN))];
  return (
    <AbsoluteFill>
      <Stage3D camera={page.keys} ground>
        {page.content}
      </Stage3D>
      <AbsoluteFill>
        <Labels page={page} />
      </AbsoluteFill>
    </AbsoluteFill>
  );
};
