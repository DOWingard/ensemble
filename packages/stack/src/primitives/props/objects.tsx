// Money and startup objects: coins, stacks, banknotes, lightbulb, rocket, trophy, cart, gear, flag.
import React from 'react';
import {random} from 'remotion';
import {PropFrame, Sh, circ, ell, line, rr, sizeOf, usePaint, warnOnce, type PropBase} from './core';

// ---------------- Coin ----------------
export type CoinProps = PropBase & {
  /** Face mark: an inner ring (default) or a dollar sign. */
  mark?: 'ring' | 'dollar';
  /** Vertical squash 0..1 (1 = face on), for a coin turning or seen at an angle. */
  squash?: number;
  rotate?: number;
};
const COIN_H = 36;

export const Coin: React.FC<CoinProps> = (p) => {
  const squash = Math.max(0.02, Math.min(1, p.squash ?? 1));
  return (
    <PropFrame name="Coin" p={p} nominal={COIN_H} rotate={p.rotate} squash={squash}>
      <CoinBody dollar={p.mark === 'dollar'} />
    </PropFrame>
  );
};

const CoinBody: React.FC<{dollar: boolean}> = ({dollar}) => {
  const c = usePaint();
  const face = c.accent ?? c.tone(0.22);
  return (
    <>
      <Sh d={circ(0, 0, 18)} fill={face} />
      <Sh d={circ(0, 0, 12.5)} w="hair" />
      {dollar && (
        <>
          <Sh d={`M 5 -5 C 4 -8 -5 -8 -5 -3.5 C -5 1 5 -1 5 3.5 C 5 8 -4 8 -5.5 4.5`} w="hair" />
          <Sh d={line(0, -9.5, 0, 9.5)} w="hair" />
        </>
      )}
    </>
  );
};

// ---------------- CoinStack ----------------
export type CoinStackProps = PropBase & {count?: number; seed?: string};
const COIN_T = 8;
const COIN_RX = 22;
const COIN_RY = 6.5;

export const CoinStack: React.FC<CoinStackProps> = (p) => {
  const count = Math.max(1, Math.round(p.count ?? 5));
  if (p.count !== undefined && (!(p.count >= 1) || !Number.isFinite(p.count))) warnOnce('CoinStack', 'count must be ≥ 1; using 1', {count: p.count});
  const nominal = count * COIN_T + 2 * COIN_RY;
  // size defaults keep one coin the same size whatever the count
  const size = sizeOf('CoinStack', p.size, nominal);
  return (
    <PropFrame name="CoinStack" p={p} nominal={nominal} size={size}>
      <CoinStackBody count={count} seed={p.seed ?? 'coins'} />
    </PropFrame>
  );
};

const CoinStackBody: React.FC<{count: number; seed: string}> = ({count, seed}) => {
  const c = usePaint();
  const face = c.accent ?? c.tone(0.22);
  const coins: React.ReactNode[] = [];
  for (let i = 0; i < count; i++) {
    const dx = i === 0 ? 0 : (random(`${seed}-${i}`) - 0.5) * 3;
    const yb = -COIN_RY - i * COIN_T; // centre of this coin's lower face
    const yt = yb - COIN_T;
    const side = `M ${dx - COIN_RX} ${yt} V ${yb} A ${COIN_RX} ${COIN_RY} 0 0 0 ${dx + COIN_RX} ${yb} V ${yt} Z`;
    coins.push(
      <React.Fragment key={i}>
        <Sh d={side} fill={face} w="thin" />
        <Sh d={ell(dx, yt, COIN_RX, COIN_RY)} fill={face} w="thin" />
      </React.Fragment>,
    );
  }
  return <>{coins}</>;
};

// ---------------- Banknote ----------------
export type BanknoteProps = PropBase & {rotate?: number};
const NOTE_H = 34;

export const Banknote: React.FC<BanknoteProps> = (p) => (
  <PropFrame name="Banknote" p={p} nominal={NOTE_H} rotate={p.rotate}>
    <BanknoteBody />
  </PropFrame>
);

const BanknoteBody: React.FC = () => {
  const c = usePaint();
  return (
    <>
      <Sh d={rr(-37, -17, 74, 34, 3)} fill={c.accent ?? c.tone(0.2)} />
      <Sh d={rr(-31, -11, 62, 22, 2)} w="hair" />
      <Sh d={circ(0, 0, 6.5)} w="hair" />
    </>
  );
};

// ---------------- Lightbulb ----------------
export type LightbulbProps = PropBase & {/** Glass lit: `accent` when passed, else a light tone. */ lit?: boolean; /** Short rays around a lit bulb. */ rays?: boolean; rotate?: number};
const BULB_H = 66;

export const Lightbulb: React.FC<LightbulbProps> = (p) => (
  <PropFrame name="Lightbulb" p={p} nominal={BULB_H} rotate={p.rotate}>
    <BulbBody lit={!!p.lit} rays={!!p.rays} />
  </PropFrame>
);

const BulbBody: React.FC<{lit: boolean; rays: boolean}> = ({lit, rays}) => {
  const c = usePaint();
  const glass = `M -10 12 C -10 4 -21 -1 -21 -12 A 21 21 0 0 1 21 -12 C 21 -1 10 4 10 12 Z`;
  return (
    <>
      {rays &&
        [-150, -115, -90, -65, -30].map((a) => {
          const r = (a * Math.PI) / 180;
          return <Sh key={a} d={line(Math.cos(r) * 27, -12 + Math.sin(r) * 27, Math.cos(r) * 35, -12 + Math.sin(r) * 35)} w="thin" />;
        })}
      <Sh d={glass} fill={lit ? c.accent ?? c.bright : c.fill} />
      <Sh d={`M -5 12 V 2 L -3 -6 L 0 -1 L 3 -6 L 5 2 V 12`} w="hair" />
      <Sh d={rr(-11, 12, 22, 7, 2.5)} fill={c.fill} w="thin" />
      <Sh d={rr(-10, 19, 20, 6, 2.5)} fill={c.fill} w="thin" />
      <Sh d={`M -6 25 Q 0 32 6 25`} fill={c.fill} w="thin" />
    </>
  );
};

// ---------------- Rocket ----------------
export type RocketProps = PropBase & {/** 0..1 exhaust flame length (takes `accent` when passed). */ flame?: number; rotate?: number};
const ROCKET_H = 220;

export const Rocket: React.FC<RocketProps> = (p) => (
  <PropFrame name="Rocket" p={p} nominal={ROCKET_H} rotate={p.rotate}>
    <RocketBody flame={Math.max(0, Math.min(1, p.flame ?? 0))} />
  </PropFrame>
);

const RocketBody: React.FC<{flame: number}> = ({flame}) => {
  const c = usePaint();
  const L = 80 * flame;
  return (
    <>
      {flame > 0.01 && (
        <>
          <Sh d={`M -17 -22 Q -16 ${-22 + L * 0.55} 0 ${-22 + L} Q 16 ${-22 + L * 0.55} 17 -22 Z`} fill={c.accent ?? c.bright} w="thin" />
          <Sh d={`M -7 -22 Q -6 ${-22 + L * 0.32} 0 ${-22 + L * 0.58} Q 6 ${-22 + L * 0.32} 7 -22`} w="hair" />
        </>
      )}
      <Sh d={`M -36 -92 C -62 -74 -68 -42 -64 -6 Q -63 0 -58 -3 L -34 -36 Z`} fill={c.fill} />
      <Sh d={`M 36 -92 C 62 -74 68 -42 64 -6 Q 63 0 58 -3 L 34 -36 Z`} fill={c.fill} />
      <Sh d={`M -20 -40 H 20 L 25 -22 H -25 Z`} fill={c.fill} />
      <Sh d={`M 0 -220 C 30 -194 38 -144 36 -84 L 35 -40 H -35 L -36 -84 C -38 -144 -30 -194 0 -220 Z`} fill={c.fill} />
      <Sh d={`M -28 -174 Q 0 -166 28 -174`} w="thin" />
      <Sh d={circ(0, -128, 15)} fill={c.tone(0.12)} />
      <Sh d={circ(0, -128, 9)} w="hair" />
      <Sh d={`M -7 -76 H 7 L 9 -16 Q 0 -6 -9 -16 Z`} fill={c.fill} />
    </>
  );
};

// ---------------- Trophy ----------------
export type TrophyProps = PropBase;
const TROPHY_H = 110;

export const Trophy: React.FC<TrophyProps> = (p) => (
  <PropFrame name="Trophy" p={p} nominal={TROPHY_H}>
    <TrophyBody />
  </PropFrame>
);

const star = (cx: number, cy: number, r: number) =>
  Array.from({length: 10}, (_, i) => {
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const rad = i % 2 ? r * 0.45 : r;
    return `${i ? 'L' : 'M'} ${cx + rad * Math.cos(a)} ${cy + rad * Math.sin(a)}`;
  }).join(' ') + ' Z';

const TrophyBody: React.FC = () => {
  const c = usePaint();
  const metal = c.accent ?? c.fill;
  return (
    <>
      <Sh d={`M -30 -100 C -52 -100 -52 -70 -22 -64`} w="base" />
      <Sh d={`M 30 -100 C 52 -100 52 -70 22 -64`} w="base" />
      <Sh d={rr(-34, -16, 68, 16, 3)} fill={c.fill} />
      <Sh d={rr(-23, -34, 46, 18, 3)} fill={c.fill} w="thin" />
      <Sh d={`M -6 -34 V -46 Q -6 -52 -11 -55 H 11 Q 6 -52 6 -46 V -34 Z`} fill={metal} w="thin" />
      <Sh d={`M -31 -110 H 31 V -92 C 31 -66 15 -55 0 -55 C -15 -55 -31 -66 -31 -92 Z`} fill={metal} />
      <Sh d={star(0, -86, 8)} w="hair" />
    </>
  );
};

// ---------------- Cart ----------------
export type CartProps = PropBase & {/** Direction it is pushed (default 1 = right; the handle is on the left). */ facing?: 1 | -1; /** Goods sticking out of the basket. */ full?: boolean};
const CART_H = 170;

export const Cart: React.FC<CartProps> = (p) => (
  <PropFrame name="Cart" p={p} nominal={CART_H} flip={p.facing === -1 ? -1 : 1}>
    <CartBody full={!!p.full} />
  </PropFrame>
);

const CartBody: React.FC<{full: boolean}> = ({full}) => {
  const c = usePaint();
  // basket corners: top-left, top-right, bottom-right, bottom-left
  const tl: [number, number] = [-66, -150], trr: [number, number] = [96, -150], br: [number, number] = [78, -72], bl: [number, number] = [-44, -72];
  const lerp = (a: [number, number], b: [number, number], t: number): [number, number] => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const grid: React.ReactNode[] = [];
  for (let i = 1; i < 6; i++) {
    const t = i / 6;
    const a = lerp(tl, trr, t), b = lerp(bl, br, t);
    grid.push(<Sh key={`v${i}`} d={line(a[0], a[1], b[0], b[1])} w="hair" />);
  }
  for (let i = 1; i < 3; i++) {
    const t = i / 3;
    const a = lerp(tl, bl, t), b = lerp(trr, br, t);
    grid.push(<Sh key={`h${i}`} d={line(a[0], a[1], b[0], b[1])} w="hair" />);
  }
  return (
    <>
      {full && (
        <>
          <Sh d={rr(-40, -184, 46, 42, 3)} fill={c.tone(0.16)} w="thin" />
          <Sh d={rr(10, -172, 34, 30, 3)} fill={c.tone(0.16)} w="thin" />
          <Sh d={circ(62, -160, 16)} fill={c.tone(0.16)} w="thin" />
        </>
      )}
      <Sh d={`M ${tl[0]} ${tl[1]} L ${trr[0]} ${trr[1]} L ${br[0]} ${br[1]} L ${bl[0]} ${bl[1]} Z`} fill={c.fill} />
      {grid}
      <Sh d={`M -62 -144 L -96 -176`} w="base" />
      <Sh d={line(-106, -178, -88, -178)} w="bold" />
      <Sh d={`M -44 -72 L -50 -30 H 84`} w="base" />
      <Sh d={circ(-40, -14, 13)} fill={c.fill} />
      <Sh d={circ(72, -14, 13)} fill={c.fill} />
      <Sh d={circ(-40, -14, 3.5)} fill={c.ink} stroke="none" />
      <Sh d={circ(72, -14, 3.5)} fill={c.ink} stroke="none" />
    </>
  );
};

// ---------------- Gear ----------------
export type GearProps = PropBase & {teeth?: number; rotate?: number};
const GEAR_H = 60;

export const Gear: React.FC<GearProps> = (p) => {
  const teeth = Math.max(5, Math.round(p.teeth ?? 8));
  return (
    <PropFrame name="Gear" p={p} nominal={GEAR_H} rotate={p.rotate}>
      <GearBody teeth={teeth} />
    </PropFrame>
  );
};

const GearBody: React.FC<{teeth: number}> = ({teeth}) => {
  const c = usePaint();
  const ro = 30, ri = 23;
  const step = (2 * Math.PI) / teeth;
  const pts: string[] = [];
  for (let i = 0; i < teeth; i++) {
    const a = i * step;
    // tooth: flat top spanning 36% of the pitch, flanks tapering to the root circle
    const at = (ang: number, r: number) => `${r * Math.cos(ang)} ${r * Math.sin(ang)}`;
    pts.push(`${i ? 'L' : 'M'} ${at(a - step * 0.3, ri)}`, `L ${at(a - step * 0.17, ro)}`, `L ${at(a + step * 0.17, ro)}`, `L ${at(a + step * 0.3, ri)}`, `A ${ri} ${ri} 0 0 1 ${at(a + step * 0.7, ri)}`);
  }
  return (
    <>
      <Sh d={pts.join(' ') + ' Z'} fill={c.accent ?? c.fill} />
      <Sh d={circ(0, 0, 9)} fill={c.tone(0.12)} w="thin" />
    </>
  );
};

// ---------------- Flag ----------------
export type FlagProps = PropBase & {/** Side the flag flies toward (default 1 = right). */ facing?: 1 | -1};
const FLAG_H = 200;

export const Flag: React.FC<FlagProps> = (p) => (
  <PropFrame name="Flag" p={p} nominal={FLAG_H} flip={p.facing === -1 ? -1 : 1}>
    <FlagBody />
  </PropFrame>
);

const FlagBody: React.FC = () => {
  const c = usePaint();
  return (
    <>
      <Sh d={`M 3 -190 C 32 -202 58 -180 92 -192 V -136 C 58 -124 32 -146 3 -134 Z`} fill={c.accent ?? c.tone(0.22)} />
      <Sh d={rr(-3, -194, 6, 194, [3, 3, 0, 0])} fill={c.fill} w="thin" />
      <Sh d={circ(0, -198, 5)} fill={c.fill} w="thin" />
    </>
  );
};
