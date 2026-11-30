// Contact sheets of the prop library: every prop at its default size next to a 320 px figure
// stand-in, in both graphic looks, plus enlarged rows and close-ups for line-quality review.
import React from 'react';
import {AbsoluteFill, Series} from 'remotion';
import {C, F, FONT, S, W, useUnits} from '../style';
import {LookProvider, useLook, type LookName} from '../primitives/look';
import {
  Banknote,
  Box,
  Briefcase,
  Building,
  Cart,
  Chair,
  Coin,
  CoinStack,
  Desk,
  Document,
  Door,
  Easel,
  Flag,
  Gear,
  Kiosk,
  Lab,
  Laptop,
  Lightbulb,
  Phone,
  Rocket,
  Sign,
  Skyline,
  Storefront,
  StreetLamp,
  Tree,
  Trophy,
  chairSeatY,
  deskTopY,
} from '../primitives/props';

const SHEET = 150;
const HERO = F.orange.primary;
const M = S.canvas.safeMargin.landscapePx;

const Label: React.FC<{x: number; y: number; children: string}> = ({x, y, children}) => {
  const {px} = useUnits();
  const look = useLook();
  return (
    <div
      style={{
        position: 'absolute',
        left: x,
        top: y,
        transform: 'translateX(-50%)',
        fontFamily: FONT.label,
        fontWeight: S.typography.roles.label.weight,
        fontSize: px(S.typography.scale.steps.label),
        color: look.backdrop ? look.ink : C.textSecondary,
        whiteSpace: 'nowrap',
      }}
    >
      {children}
    </div>
  );
};

/** Proportion reference: a plain stand-in for a 320 px tall figure. */
const RefFigure: React.FC<{x: number; y: number; h?: number}> = ({x, y, h = 320}) => {
  const look = useLook();
  const k = h / 320;
  return (
    <g fill={look.figure} opacity={0.85}>
      <circle cx={x} cy={y - 292 * k} r={27 * k} />
      <rect x={x - 34 * k} y={y - 258 * k} width={68 * k} height={110 * k} rx={22 * k} />
      <rect x={x - 26 * k} y={y - 170 * k} width={52 * k} height={170 * k} rx={14 * k} />
    </g>
  );
};

/** One sheet: backdrop per look, ground line, and the props passed in. */
const Sheet: React.FC<{look: LookName; ground?: number; labels: [number, number, string][]; children: React.ReactNode}> = ({look, ground, labels, children}) => {
  const {px} = useUnits();
  return (
    <LookProvider look={look}>
      <AbsoluteFill style={{backgroundColor: S.surface.canvas}}>
        <SheetBody ground={ground} px={px}>
          {children}
        </SheetBody>
        {labels.map(([x, y, t]) => (
          <Label key={`${x}-${y}`} x={x} y={y}>
            {t}
          </Label>
        ))}
      </AbsoluteFill>
    </LookProvider>
  );
};

const SheetBody: React.FC<{ground?: number; px: (v: number) => number; children: React.ReactNode}> = ({ground, px, children}) => {
  const look = useLook();
  return (
    <svg width={1920} height={1080} viewBox="0 0 1920 1080" style={{position: 'absolute', inset: 0}}>
      {look.backdrop && <rect x={M.x} y={M.y} width={1920 - 2 * M.x} height={1080 - 2 * M.y} rx={px(S.canvas.framing.panelRadius)} fill={look.backdrop} />}
      {ground !== undefined && <line x1={M.x} x2={1920 - M.x} y1={ground} y2={ground} stroke={look.ink} strokeWidth={px(W.thin)} strokeLinecap="round" />}
      {children}
    </svg>
  );
};

const st = (i: number) => 4 + i * 3;

const StreetProps: React.FC<{g: number; solid: boolean}> = ({g, solid}) => {
  const look = useLook();
  // "solid": props as mid-tone silhouettes with backdrop-coloured lines (the lit look's alternative)
  const o = solid ? {fill: look.depth.mid, ink: look.bg} : {};
  return (
    <>
      <Skyline x={960} y={g} width={1720} size={420} seed="sheet" start={st(0)} />
      <Storefront x={400} y={g} awning="plain" start={st(1)} {...o} />
      <StreetLamp x={765} y={g} lit start={st(2)} {...o} />
      <Storefront x={1130} y={g} accent={HERO} lit start={st(3)} {...o} />
      <Tree x={1600} y={g} start={st(4)} {...o} />
      <RefFigure x={1290} y={g} />
      <RefFigure x={1760} y={g} />
    </>
  );
};

const StreetSheet: React.FC<{look: LookName; solid?: boolean}> = ({look, solid = false}) => {
  const g = 930;
  return (
    <Sheet look={look} ground={g} labels={[[400, g + 16, 'Storefront'], [765, g + 16, 'StreetLamp'], [1130, g + 16, solid ? 'solid props variant' : 'Storefront (accent, lit)'], [1600, g + 16, 'Tree'], [1760, g + 16, 'Figure 320']]}>
      <StreetProps g={g} solid={solid} />
    </Sheet>
  );
};

const CitySheet: React.FC<{look: LookName}> = ({look}) => {
  const g = 900;
  return (
    <Sheet
      look={look}
      ground={g}
      labels={[[300, g + 16, 'Kiosk'], [600, g + 16, 'Door (open 0.4)'], [860, g + 16, 'Building'], [1110, g + 16, 'antenna, lit'], [1360, g + 16, 'setback'], [1580, g + 16, 'Sign'], [1750, g + 16, 'Figure']]}
    >
      <Kiosk x={300} y={g} part="back" start={st(1)} />
      <RefFigure x={300} y={g - 10} />
      <Kiosk x={300} y={g} part="front" start={st(1)} />
      <Door x={600} y={g} open={0.4} start={st(2)} />
      <Building x={860} y={g} start={st(3)} />
      <Building x={1110} y={g} roof="antenna" lit={0.3} accent={HERO} seed="lit" start={st(4)} />
      <Building x={1360} y={g} roof="setback" size={460} start={st(5)} />
      <Sign x={1580} y={g} board="arrow" start={st(6)} />
      <RefFigure x={1750} y={g} />
    </Sheet>
  );
};

const WorkSheet: React.FC<{look: LookName}> = ({look}) => {
  const g = 900;
  return (
    <Sheet
      look={look}
      ground={g}
      labels={[[250, g + 16, 'Desk, Chair, Laptop'], [560, g + 16, 'Easel'], [830, g + 16, 'Lab'], [1110, g + 16, 'Cart'], [1330, g + 16, 'Rocket'], [1510, g + 16, 'Tree tall, pine'], [1760, g + 16, 'Figure']]}
    >
      <Chair x={160} y={g} start={st(0)} />
      <Desk x={310} y={g} start={st(1)} />
      <Laptop x={250} y={deskTopY(g)} view="side" anchor="bottom" start={st(2)} />
      <Laptop x={340} y={deskTopY(g)} anchor="bottom" lit accent={HERO} start={st(2)} />
      <Easel x={560} y={g} accent={HERO} start={st(3)} />
      <Lab x={830} y={g} start={st(4)} />
      <Cart x={1110} y={g} full start={st(5)} />
      <Rocket x={1330} y={g} flame={0.7} accent={HERO} start={st(6)} />
      <Tree x={1460} y={g} kind="tall" start={st(7)} />
      <Easel x={560} y={g - 420} chart="line" values={[0.2, 0.45, 0.4, 0.7, 0.9]} accent={HERO} start={st(3)} size={150} />
      <Tree x={1580} y={g} kind="pine" start={st(7)} />
      <RefFigure x={1760} y={g} />
      <circle cx={160} cy={chairSeatY(g)} r={3} fill={HERO} />
    </Sheet>
  );
};

/** Small props enlarged ×2 (top row) and at default size (bottom row). */
const SmallSheet: React.FC<{look: LookName}> = ({look}) => {
  const items: [string, (x: number, y: number, k: number, s: number) => React.ReactNode][] = [
    ['Laptop', (x, y, k, s) => <Laptop x={x} y={y} size={60 * k} start={s} />],
    ['Phone', (x, y, k, s) => <Phone x={x} y={y} size={40 * k} lit start={s} />],
    ['Coin', (x, y, k, s) => <Coin x={x} y={y} size={36 * k} accent={HERO} start={s} />],
    ['Coin $', (x, y, k, s) => <Coin x={x} y={y} size={36 * k} mark="dollar" start={s} />],
    ['CoinStack', (x, y, k, s) => <CoinStack x={x} y={y + 26 * k} size={52 * k} accent={HERO} start={s} />],
    ['Banknote', (x, y, k, s) => <Banknote x={x} y={y} size={34 * k} start={s} />],
    ['Document', (x, y, k, s) => <Document x={x} y={y} size={64 * k} start={s} />],
    ['chart', (x, y, k, s) => <Document x={x} y={y} size={64 * k} kind="chart" accent={HERO} start={s} />],
    ['contract', (x, y, k, s) => <Document x={x} y={y} size={64 * k} kind="contract" start={s} />],
    ['Lightbulb', (x, y, k, s) => <Lightbulb x={x} y={y} size={66 * k} lit rays accent={HERO} start={s} />],
    ['Trophy', (x, y, k, s) => <Trophy x={x} y={y + 55 * k} size={110 * k} accent={HERO} start={s} />],
    ['Briefcase', (x, y, k, s) => <Briefcase x={x} y={y + 35 * k} size={70 * k} start={s} />],
    ['Box', (x, y, k, s) => <Box x={x} y={y} size={90 * k} anchor="center" start={s} />],
    ['Gear', (x, y, k, s) => <Gear x={x} y={y} size={60 * k} start={s} />],
    ['Flag', (x, y, k, s) => <Flag x={x - 20 * Math.min(k, 1.2)} y={y + 100 * Math.min(k, 1.2)} size={200 * Math.min(k, 1.2)} accent={HERO} start={s} />],
  ];
  const rowA = items.slice(0, 8), rowB = items.slice(8);
  const xA = (i: number) => 190 + i * 220;
  const xB = (i: number) => 250 + i * 230;
  const x1 = (i: number) => 150 + (i * (1560 - 150)) / (items.length - 1);
  const labels: [number, number, string][] = [
    ...rowA.map(([t], i) => [xA(i), 330, t] as [number, number, string]),
    ...rowB.map(([t], i) => [xB(i), 680, t] as [number, number, string]),
  ];
  return (
    <Sheet look={look} labels={labels}>
      {rowA.map(([, draw], i) => (
        <React.Fragment key={`a${i}`}>{draw(xA(i), 210, 2, st(i))}</React.Fragment>
      ))}
      {rowB.map(([, draw], i) => (
        <React.Fragment key={`b${i}`}>{draw(xB(i), 540, 2, st(i + 8))}</React.Fragment>
      ))}
      {items.map(([, draw], i) => (
        <React.Fragment key={`c${i}`}>{draw(x1(i), 880, 1, st(i))}</React.Fragment>
      ))}
      <RefFigure x={1760} y={1000} />
    </Sheet>
  );
};

/** Close-up at 3×: line quality and corner radii when the camera pushes in. */
const CloseSheet: React.FC<{look: LookName}> = ({look}) => (
  <Sheet look={look} labels={[]}>
    <Storefront x={760} y={1560} size={1680} accent={HERO} lit />
    <CoinStack x={1560} y={760} size={52 * 4} count={5} accent={HERO} />
    <Laptop x={1560} y={300} size={60 * 4} lit />
  </Sheet>
);

const SHEETS: React.FC[] = [
  () => <StreetSheet look="silhouette" />,
  () => <StreetSheet look="lit" />,
  () => <StreetSheet look="lit" solid />,
  () => <CitySheet look="silhouette" />,
  () => <CitySheet look="lit" />,
  () => <WorkSheet look="silhouette" />,
  () => <WorkSheet look="lit" />,
  () => <SmallSheet look="silhouette" />,
  () => <SmallSheet look="lit" />,
  () => <CloseSheet look="silhouette" />,
  () => <CloseSheet look="lit" />,
];

export const PropsDemo_FRAMES = SHEETS.length * SHEET;

export const PropsDemo: React.FC = () => (
  <Series>
    {SHEETS.map((Comp, i) => (
      <Series.Sequence key={i} durationInFrames={SHEET}>
        <Comp />
      </Series.Sequence>
    ))}
  </Series>
);
