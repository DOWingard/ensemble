// Globe demo: a slowly spinning globe, cities appearing, arcs fanning out from San Francisco, then a
// turn to centre London. A second part repeats the idea in the lit look, fanning out from Sydney.
import React from 'react';
import {AbsoluteFill, Sequence} from 'remotion';
import {S, useUnits} from '../style';
import {LookProvider, useLook} from '../primitives/look';
import {ArcFan, CITIES, Globe, GlobePoint, type CityName} from '../primitives/Globe';

const PART = 480;
export const GlobeDemo_FRAMES = PART + 300;

const FAN: CityName[] = ['New York', 'Toronto', 'Mexico City', 'São Paulo', 'London', 'Paris', 'Berlin', 'Stockholm', 'Lagos', 'Bangalore'];
const SOUTH: CityName[] = ['Bangalore', 'Singapore', 'Jakarta', 'Hong Kong', 'Shanghai', 'Tokyo', 'Auckland'];

const SpinAndFan: React.FC = () => (
  <svg width={1920} height={1080} style={{position: 'absolute', inset: 0}}>
    <Globe cx={960} cy={560} r={400} lon={-45} lat={24} spin={4} start={10} graticule views={[{frame: 330, lon: CITIES.London.lon, lat: CITIES.London.lat, len: 110}]}>
      {(['San Francisco', ...FAN] as CityName[]).map((c, i) => (
        <GlobePoint key={c} {...CITIES[c]} start={80 + i * 4} r={5} />
      ))}
      <ArcFan from="San Francisco" to={FAN} start={130} stagger={8} len={90} />
    </Globe>
  </svg>
);

const LitPanel: React.FC = () => {
  const look = useLook();
  const {px} = useUnits();
  const m = S.canvas.safeMargin.landscapePx;
  return (
    <svg width={1920} height={1080} style={{position: 'absolute', inset: 0}}>
      <rect x={m.x} y={m.y} width={1920 - 2 * m.x} height={1080 - 2 * m.y} rx={px(S.canvas.framing.panelRadius)} fill={look.backdrop ?? look.bg} />
      <Globe cx={960} cy={540} r={380} lon={140} lat={-28} spin={5} start={0} graticule>
        <ArcFan from="Sydney" to={SOUTH} start={60} stagger={10} len={90} />
      </Globe>
    </svg>
  );
};

export const GlobeDemo: React.FC = () => (
  <AbsoluteFill style={{backgroundColor: S.surface.canvas}}>
    <Sequence durationInFrames={PART}>
      <SpinAndFan />
    </Sequence>
    <Sequence from={PART}>
      <LookProvider look="lit">
        <LitPanel />
      </LookProvider>
    </Sequence>
  </AbsoluteFill>
);
