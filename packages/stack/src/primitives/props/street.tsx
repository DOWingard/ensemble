// Street and city props: shopfronts, stalls, doors, towers, skylines, signs, trees, lamps.
// All anchor at bottom-centre on the ground line.
import React from 'react';
import {random} from 'remotion';
import {ramp} from '../../style';
import {useLook} from '../look';
import {PropFrame, Sh, circ, line, oneOf, poly, rr, roundPoly, sizeOf, usePaint, warnOnce, type PropBase} from './core';

type Pt = [number, number];

/** Striped or plain valance: a strip from yTop to yBottom whose lower edge is scalloped. */
const Valance: React.FC<{top: [number, number]; bottom: [number, number]; yTop: number; yBottom: number; striped: boolean}> = ({top, bottom, yTop, yBottom, striped}) => {
  const c = usePaint();
  const span = bottom[1] - bottom[0];
  const n = Math.max(3, Math.round(span / 64));
  const seg = span / n;
  const ry = seg * 0.32;
  const topAt = (x: number) => top[0] + ((x - bottom[0]) / span) * (top[1] - top[0]);
  const scallops = (from: number, to: number) => {
    // right-to-left run of scallops between two bottom-edge stations
    let d = '';
    for (let i = to; i > from; i--) d += ` A ${seg / 2} ${ry} 0 0 1 ${bottom[0] + (i - 1) * seg} ${yBottom}`;
    return d;
  };
  const stripes: React.ReactNode[] = [];
  for (let i = 0; i < n; i++) {
    const x0 = bottom[0] + i * seg, x1 = x0 + seg;
    const d = `M ${topAt(x0)} ${yTop} L ${topAt(x1)} ${yTop} L ${x1} ${yBottom}${scallops(i, i + 1)} Z`;
    const colour = striped ? (i % 2 === 0 ? c.accent ?? c.tone(0.3) : c.fill) : c.tone(0.16);
    stripes.push(<Sh key={i} d={d} fill={colour} stroke="none" />);
  }
  const outline = `M ${top[0]} ${yTop} L ${top[1]} ${yTop} L ${bottom[1]} ${yBottom}${scallops(0, n)} Z`;
  return (
    <>
      {stripes}
      <Sh d={outline} />
    </>
  );
};

// ---------------- Storefront ----------------
export type StorefrontProps = PropBase & {
  /** Facade width in px (default = size). */
  width?: number;
  /** Awning over the window and door (default 'striped'; stripes take `accent` when passed). */
  awning?: 'striped' | 'plain' | 'none';
  /** Window and door glass lit from inside (goods show as dark shapes against it). */
  lit?: boolean;
  /** Which side the door is on (default 'right'). */
  doorSide?: 'left' | 'right';
  /** Goods on a shelf in the display window (default true). */
  goods?: boolean;
};
const STOREFRONT_H = 560;

/**
 * Positions on a Storefront relative to its anchor (x, y), for labels and figures: the sign band's
 * centre y and width, the door's centre x and width, the window's centre x, the awning's lower edge.
 */
export const storefrontLayout = (size = STOREFRONT_H, width = size, doorSide: 'left' | 'right' = 'right') => {
  const k = size / STOREFRONT_H;
  const hw = Math.max(190, width / k / 2);
  const s = doorSide === 'left' ? -1 : 1;
  return {signY: -481 * k, signWidth: (2 * hw - 92) * k, doorX: s * (hw - 120) * k, doorWidth: 120 * k, windowX: s * -95 * k, awningY: -362 * k};
};

export const Storefront: React.FC<StorefrontProps> = (p) => {
  const size = sizeOf('Storefront', p.size, STOREFRONT_H);
  const k = size / STOREFRONT_H;
  const hw = Math.max(190, (p.width ?? size) / k / 2);
  if (p.width !== undefined && p.width / k / 2 < 190) warnOnce('Storefront', 'width too narrow for a door and window; widened', {width: p.width, size});
  const awning = oneOf('Storefront', 'awning', p.awning, ['striped', 'plain', 'none'] as const, 'striped');
  const doorSide = oneOf('Storefront', 'doorSide', p.doorSide, ['left', 'right'] as const, 'right');
  return (
    <PropFrame name="Storefront" p={p} nominal={STOREFRONT_H} size={size} flip={doorSide === 'left' ? -1 : 1}>
      <StorefrontBody hw={hw} awning={awning} lit={!!p.lit} goods={p.goods ?? true} />
    </PropFrame>
  );
};

const StorefrontBody: React.FC<{hw: number; awning: 'striped' | 'plain' | 'none'; lit: boolean; goods: boolean}> = ({hw, awning, lit, goods}) => {
  const c = usePaint();
  const L = -hw, R = hw;
  const dx0 = R - 180;
  const wx0 = L + 36, wx1 = dx0 - 46;
  const wTop = -336, wBot = -84;
  // A lit window is bright with goods as dark shapes; an unlit one is dark with outlined goods.
  const glass = lit ? (awning === 'striped' ? c.bright : c.accent ?? c.bright) : c.dim;
  const goodsFill = lit ? c.tone(c.inkIsLight ? 0.14 : 0.8) : c.tone(0.16);
  const goodsLine = lit ? 'none' : undefined;
  const items: React.ReactNode[] = [];
  if (goods && wx1 - wx0 > 140) {
    const shelfY = -190;
    const kinds = ['jar', 'box', 'bottle', 'box', 'jar', 'bottle'];
    const slots = Math.floor((wx1 - wx0 - 40) / 48);
    for (let i = 0; i < slots; i++) {
      const cx = wx0 + 36 + i * 48 + (i % 2) * 4;
      const kind = kinds[i % kinds.length];
      const d =
        kind === 'jar'
          ? rr(cx - 13, shelfY - 32, 26, 32, 7)
          : kind === 'box'
            ? rr(cx - 15, shelfY - 44, 30, 44, 3)
            : `M ${cx - 8} ${shelfY} V ${shelfY - 28} Q ${cx - 8} ${shelfY - 35} ${cx - 3} ${shelfY - 39} V ${shelfY - 50} H ${cx + 3} V ${shelfY - 39} Q ${cx + 8} ${shelfY - 35} ${cx + 8} ${shelfY - 28} V ${shelfY} Z`;
      items.push(<Sh key={`g${i}`} d={d} fill={goodsFill} stroke={goodsLine} w="hair" />);
    }
    items.push(<Sh key="shelf" d={line(wx0 + 10, shelfY, wx1 - 10, shelfY)} w="thin" />);
    items.push(<Sh key="f1" d={rr(wx0 + 26, wBot - 60, 70, 60, 6)} fill={goodsFill} stroke={goodsLine} w="hair" />);
    items.push(<Sh key="f2" d={rr(wx1 - 92, wBot - 42, 60, 42, 6)} fill={goodsFill} stroke={goodsLine} w="hair" />);
  }
  return (
    <>
      <Sh d={rr(L + 10, -530, 2 * hw - 20, 530, 0)} fill={c.fill} />
      <Sh d={rr(L, -560, 2 * hw, 32, 6)} fill={c.fill} />
      <Sh d={rr(L + 46, -512, 2 * hw - 92, 62, 8)} fill={c.tone(0.07)} w="thin" />
      {/* display window */}
      <Sh d={rr(wx0, wTop, wx1 - wx0, wBot - wTop, 6)} fill={glass} stroke="none" />
      {items}
      <Sh d={rr(wx0, wTop, wx1 - wx0, wBot - wTop, 6)} />
      <Sh d={line((wx0 + wx1) / 2, wTop, (wx0 + wx1) / 2, wBot)} w="thin" />
      <Sh d={line(wx0, wTop + 46, wx1, wTop + 46)} w="hair" />
      <Sh d={rr(wx0 - 10, wBot, wx1 - wx0 + 20, 12, 3)} fill={c.fill} w="thin" />
      {/* door */}
      <Sh d={rr(dx0 - 8, -368, 136, 368, [12, 12, 0, 0])} w="thin" />
      <Sh d={rr(dx0, -360, 120, 360, [8, 8, 0, 0])} fill={c.tone(0.1)} />
      <Sh d={rr(dx0 + 16, -336, 74, 156, 5)} fill={lit ? glass : c.dim} w="thin" />
      <Sh d={rr(dx0 + 16, -150, 74, 122, 4)} w="hair" />
      <Sh d={line(dx0 + 104, -206, dx0 + 104, -170)} w="thin" />
      <Sh d={line(L + 10, -26, dx0 - 8, -26)} w="hair" />
      {awning !== 'none' && <Valance top={[L + 22, R - 22]} bottom={[L - 4, R + 4]} yTop={-432} yBottom={-380} striped={awning === 'striped'} />}
    </>
  );
};

// ---------------- Kiosk ----------------
export type KioskProps = PropBase & {
  awning?: 'striped' | 'plain';
  goods?: boolean;
  /** Draw only the 'back' (posts, canopy) or the 'front' (counter, goods), so a vendor figure can stand between them (default 'all'). */
  part?: 'all' | 'back' | 'front';
};
const KIOSK_H = 420;

/** World y of a Kiosk's counter top (a vendor stands behind it between part="back" and part="front"). */
export const kioskCounterY = (y: number, size = KIOSK_H) => y - (192 / KIOSK_H) * size;

export const Kiosk: React.FC<KioskProps> = (p) => {
  const awning = oneOf('Kiosk', 'awning', p.awning, ['striped', 'plain'] as const, 'striped');
  const part = oneOf('Kiosk', 'part', p.part, ['all', 'back', 'front'] as const, 'all');
  return (
    <PropFrame name="Kiosk" p={p} nominal={KIOSK_H}>
      <KioskBody striped={awning === 'striped'} goods={p.goods ?? true} part={part} />
    </PropFrame>
  );
};

const KioskBody: React.FC<{striped: boolean; goods: boolean; part: 'all' | 'back' | 'front'}> = ({striped, goods, part}) => {
  const c = usePaint();
  const t = -192; // counter top
  const back = part !== 'front', front = part !== 'back';
  return (
    <>
      {back && (
        <>
          <Sh d={rr(-128, -396, 12, 210, 4)} fill={c.fill} w="thin" />
          <Sh d={rr(116, -396, 12, 210, 4)} fill={c.fill} w="thin" />
          <Valance top={[-146, 146]} bottom={[-148, 148]} yTop={-398} yBottom={-360} striped={striped} />
          <Sh d={rr(-156, -420, 312, 24, 8)} fill={c.fill} />
        </>
      )}
      {front && goods && (
        <>
          <Sh d={rr(-104, t - 36, 30, 36, 7)} fill={c.tone(0.16)} w="thin" />
          <Sh d={circ(-44, t - 15, 15)} fill={c.tone(0.16)} w="thin" />
          <Sh d={circ(-16, t - 13, 13)} fill={c.tone(0.16)} w="thin" />
          <Sh d={rr(22, t - 42, 36, 42, 4)} fill={c.tone(0.16)} w="thin" />
          <Sh d={`M 80 ${t} V ${t - 26} Q 80 ${t - 32} 85 ${t - 36} V ${t - 48} H 93 V ${t - 36} Q 98 ${t - 32} 98 ${t - 26} V ${t} Z`} fill={c.tone(0.16)} w="thin" />
        </>
      )}
      {front && (
        <>
          <Sh d={rr(-150, t, 300, 16, 5)} fill={c.fill} />
          <Sh d={rr(-138, t + 16, 276, -t - 16, [0, 0, 6, 6])} fill={c.fill} />
          <Sh d={rr(-112, t + 40, 224, -t - 66, 6)} fill={c.tone(0.07)} w="thin" />
        </>
      )}
    </>
  );
};

// ---------------- Door ----------------
export type DoorProps = PropBase & {
  /** 0 = closed, 1 = wide open toward the viewer; the opening shows `accent` (light spilling) or a light tone. */
  open?: number;
};
const DOOR_H = 375;

export const Door: React.FC<DoorProps> = (p) => {
  const open = Math.min(1, Math.max(0, p.open ?? 0));
  if (p.open !== undefined && (p.open < 0 || p.open > 1)) warnOnce('Door', 'open must be within [0, 1]; clamped', {open: p.open});
  return (
    <PropFrame name="Door" p={p} nominal={DOOR_H}>
      <DoorBody open={open} />
    </PropFrame>
  );
};

const DoorBody: React.FC<{open: number}> = ({open}) => {
  const c = usePaint();
  const a = open * (Math.PI / 180) * 78;
  // The panel swings about its left edge toward the viewer: the free edge slides left and,
  // being nearer, grows a little.
  const xe = -70 + 140 * Math.cos(a);
  const grow = Math.sin(a);
  const q: [Pt, Pt, Pt, Pt] = [
    [-70, -360],
    [xe, -360 - 16 * grow],
    [xe, 6 * grow],
    [-70, 0],
  ];
  // bilinear map from panel coordinates (u across, v down; both 0..1) into the swung quad
  const at = (u: number, v: number): Pt => {
    const top: Pt = [q[0][0] + (q[1][0] - q[0][0]) * u, q[0][1] + (q[1][1] - q[0][1]) * u];
    const bot: Pt = [q[3][0] + (q[2][0] - q[3][0]) * u, q[3][1] + (q[2][1] - q[3][1]) * u];
    return [top[0] + (bot[0] - top[0]) * v, top[1] + (bot[1] - top[1]) * v];
  };
  const inset = (u0: number, v0: number, u1: number, v1: number) => poly([at(u0, v0), at(u1, v0), at(u1, v1), at(u0, v1)]);
  const handle = at(0.86, 0.5);
  return (
    <>
      <Sh d={rr(-86, -376, 172, 376, [10, 10, 0, 0])} fill={c.fill} />
      <Sh d={rr(-70, -360, 140, 360, [4, 4, 0, 0])} fill={open > 0 ? c.accent ?? c.bright : c.dim} w="thin" />
      {open < 0.999 && (
        <>
          <Sh d={poly(q)} fill={c.tone(0.1)} />
          <Sh d={inset(0.14, 0.07, 0.86, 0.48)} w="hair" />
          <Sh d={inset(0.14, 0.56, 0.86, 0.93)} w="hair" />
          <Sh d={circ(handle[0], handle[1], 6)} fill={c.fill} w="thin" />
        </>
      )}
    </>
  );
};

// ---------------- Building ----------------
export type BuildingProps = PropBase & {
  /** Facade width in px (default 0.42 × size). */
  width?: number;
  floors?: number;
  cols?: number;
  roof?: 'flat' | 'antenna' | 'setback';
  /** Fraction of windows lit (seeded); lit windows take `accent` when passed. */
  lit?: number;
  seed?: string;
};
const BUILDING_H = 520;

export const Building: React.FC<BuildingProps> = (p) => {
  const size = sizeOf('Building', p.size, BUILDING_H);
  const k = size / BUILDING_H;
  const hw = (p.width ?? size * 0.42) / k / 2;
  const roof = oneOf('Building', 'roof', p.roof, ['flat', 'antenna', 'setback'] as const, 'flat');
  const floors = Math.max(1, Math.round(p.floors ?? 9));
  const cols = Math.max(1, Math.round(p.cols ?? Math.max(2, Math.round(hw / 28))));
  return (
    <PropFrame name="Building" p={p} nominal={BUILDING_H} size={size}>
      <BuildingBody hw={hw} roof={roof} floors={floors} cols={cols} lit={p.lit ?? 0} seed={p.seed ?? 'building'} />
    </PropFrame>
  );
};

const BuildingBody: React.FC<{hw: number; roof: 'flat' | 'antenna' | 'setback'; floors: number; cols: number; lit: number; seed: string}> = ({hw, roof, floors, cols, lit, seed}) => {
  const c = usePaint();
  const top = roof === 'flat' ? -500 : roof === 'antenna' ? -468 : -432;
  const windows: React.ReactNode[] = [];
  const ax0 = -hw + 18, ax1 = hw - 18, ay0 = top + 26, ay1 = -84;
  const rowH = (ay1 - ay0) / floors, colW = (ax1 - ax0) / cols;
  for (let r = 0; r < floors; r++) {
    for (let q = 0; q < cols; q++) {
      const on = random(`${seed}-w-${r}-${q}`) < lit;
      const wx = ax0 + q * colW + colW * 0.2, wy = ay0 + r * rowH + rowH * 0.2;
      windows.push(<Sh key={`${r}-${q}`} d={rr(wx, wy, colW * 0.6, rowH * 0.58, 2.5)} fill={on ? c.accent ?? c.bright : c.dim} stroke="none" />);
    }
  }
  return (
    <>
      {roof === 'antenna' && (
        <>
          <Sh d={line(hw * 0.35, top - 12, hw * 0.35, -520)} w="thin" />
          <Sh d={circ(hw * 0.35, -520, 3)} fill={c.fill} w="hair" />
        </>
      )}
      {roof === 'setback' && <Sh d={rr(-hw * 0.62, -500, hw * 1.24, 80, [8, 8, 0, 0])} fill={c.fill} />}
      <Sh d={rr(-hw, top, 2 * hw, -top, [6, 6, 0, 0])} fill={c.fill} />
      {roof !== 'setback' && <Sh d={rr(-hw - 6, top - 12, 2 * hw + 12, 16, 4)} fill={c.fill} w="thin" />}
      {roof === 'setback' && <Sh d={rr(-hw - 6, top - 10, 2 * hw + 12, 14, 4)} fill={c.fill} w="thin" />}
      {windows}
      <Sh d={line(-hw, -76, hw, -76)} w="thin" />
      <Sh d={rr(-26, -58, 52, 58, [4, 4, 0, 0])} fill={c.tone(0.12)} w="thin" />
      <Sh d={rr(-40, -68, 80, 9, 3)} fill={c.fill} w="thin" />
    </>
  );
};

// ---------------- Skyline ----------------
export type SkylineProps = PropBase & {
  /** Total width in px (default 1920), centred on x. */
  width?: number;
  seed?: string;
  /** Flat silhouettes in the look's far depth tone (default true); false draws outlined towers. */
  flat?: boolean;
  /** Sparse window marks. */
  windows?: boolean;
};
const SKYLINE_H = 300;

type Tower = {x0: number; x1: number; h: number; roof: 'flat' | 'antenna' | 'setback' | 'slant'};
const towers = (seed: string, width: number, maxH: number): Tower[] => {
  const out: Tower[] = [];
  let x = -width / 2;
  let i = 0;
  while (x < width / 2) {
    const w = 60 + random(`${seed}-w${i}`) * 95;
    // alternate tall and low so the edge has rhythm rather than noise
    const tall = random(`${seed}-t${i}`) < (i % 2 ? 0.35 : 0.7);
    const h = maxH * (tall ? 0.62 + random(`${seed}-h${i}`) * 0.38 : 0.3 + random(`${seed}-h${i}`) * 0.3);
    const r = random(`${seed}-r${i}`);
    out.push({x0: x, x1: x + w, h, roof: r < 0.18 ? 'antenna' : r < 0.36 ? 'setback' : r < 0.48 ? 'slant' : 'flat'});
    x += w - 6 + random(`${seed}-g${i}`) * 18;
    i++;
  }
  // the row ends exactly at its stated width
  if (out.length) {
    out[0].x0 = Math.max(out[0].x0, -width / 2);
    const last = out[out.length - 1];
    last.x1 = Math.min(last.x1, width / 2);
    if (last.x1 - last.x0 < 30) out.pop();
  }
  return out;
};

export const Skyline: React.FC<SkylineProps> = (p) => {
  const look = useLook();
  const size = sizeOf('Skyline', p.size, SKYLINE_H);
  const k = size / SKYLINE_H;
  const width = (p.width ?? 1920) / k;
  const flat = p.flat ?? true;
  const ts = towers(p.seed ?? 'skyline', width, SKYLINE_H);
  const flatFill = p.fill ?? look.depth.bg;
  return (
    <PropFrame name="Skyline" p={flat ? {...p, fill: flatFill} : p} nominal={SKYLINE_H} size={size}>
      <SkylineBody ts={ts} flat={flat} windows={!!p.windows} seed={p.seed ?? 'skyline'} markTone={ramp([flatFill, p.ink ?? look.ink], 0.16)} />
    </PropFrame>
  );
};

const towerPath = (t: Tower) => {
  const {x0, x1, h} = t;
  const w = x1 - x0;
  if (t.roof === 'slant') return poly([[x0, 0], [x0, -h * 0.9], [x1, -h], [x1, 0]]);
  if (t.roof === 'setback')
    return poly([[x0, 0], [x0, -h * 0.82], [x0 + w * 0.2, -h * 0.82], [x0 + w * 0.2, -h], [x1 - w * 0.2, -h], [x1 - w * 0.2, -h * 0.82], [x1, -h * 0.82], [x1, 0]]);
  return rr(x0, -h, w, h, [3, 3, 0, 0]);
};

const SkylineBody: React.FC<{ts: Tower[]; flat: boolean; windows: boolean; seed: string; markTone: string}> = ({ts, flat, windows, seed, markTone}) => {
  const c = usePaint();
  return (
    <>
      {ts.map((t, i) => (
        <React.Fragment key={i}>
          {t.roof === 'antenna' && <Sh d={line((t.x0 + t.x1) / 2, -t.h, (t.x0 + t.x1) / 2, -t.h - 34)} stroke={flat ? c.fill : c.ink} w="thin" />}
          <Sh d={towerPath(t)} fill={c.fill} stroke={flat ? 'none' : c.ink} w="thin" />
          {(windows || !flat) &&
            Array.from({length: Math.floor((t.h - 30) / 26)}, (_, r) =>
              Array.from({length: Math.max(1, Math.floor((t.x1 - t.x0 - 16) / 20))}, (_, q) =>
                random(`${seed}-m${i}-${r}-${q}`) < (flat ? 0.22 : 0.55) ? (
                  <Sh key={`${r}-${q}`} d={rr(t.x0 + 12 + q * 20, -t.h * (t.roof === 'setback' ? 0.82 : 1) + 18 + r * 26, 8, 12, 1.5)} fill={flat ? markTone : c.tone(0.1)} stroke="none" />
                ) : null,
              ),
            )}
        </React.Fragment>
      ))}
    </>
  );
};

// ---------------- Sign ----------------
export type SignProps = PropBase & {board?: 'rect' | 'arrow'; /** Direction an arrow board points (default 1 = right). */ pointing?: 1 | -1};
const SIGN_H = 260;

/** Vertical offset of a Sign's board centre from its anchor, for placing a label on it. */
export const signBoardY = (size = SIGN_H) => (-220 / SIGN_H) * size;

export const Sign: React.FC<SignProps> = (p) => {
  const board = oneOf('Sign', 'board', p.board, ['rect', 'arrow'] as const, 'rect');
  return (
    <PropFrame name="Sign" p={p} nominal={SIGN_H} flip={p.pointing === -1 ? -1 : 1}>
      <SignBody arrow={board === 'arrow'} />
    </PropFrame>
  );
};

const SignBody: React.FC<{arrow: boolean}> = ({arrow}) => {
  const c = usePaint();
  return (
    <>
      <Sh d={rr(-6, -190, 12, 190, [3, 3, 0, 0])} fill={c.fill} />
      <Sh
        d={
          arrow
            ? roundPoly([[-84, -260], [46, -260], [86, -220], [46, -180], [-84, -180]], 8)
            : rr(-84, -260, 168, 80, 8)
        }
        fill={c.fill}
      />
    </>
  );
};

// ---------------- Tree ----------------
export type TreeProps = PropBase & {kind?: 'round' | 'tall' | 'pine'};
const TREE_H = 300;
const TREE_SIZE = 480;

const cloud = (pts: Pt[], bottomCtrl: Pt) => {
  let d = `M ${pts[0][0]} ${pts[0][1]}`;
  for (let i = 1; i < pts.length; i++) {
    const r = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]) * 0.56;
    d += ` A ${r} ${r} 0 0 1 ${pts[i][0]} ${pts[i][1]}`;
  }
  return `${d} Q ${bottomCtrl[0]} ${bottomCtrl[1]} ${pts[0][0]} ${pts[0][1]} Z`;
};

export const Tree: React.FC<TreeProps> = (p) => {
  const kind = oneOf('Tree', 'kind', p.kind, ['round', 'tall', 'pine'] as const, 'round');
  return (
    <PropFrame name="Tree" p={p} nominal={TREE_H} size={sizeOf('Tree', p.size, TREE_SIZE)}>
      <TreeBody kind={kind} />
    </PropFrame>
  );
};

const TreeBody: React.FC<{kind: 'round' | 'tall' | 'pine'}> = ({kind}) => {
  const c = usePaint();
  const leaf = c.tone(0.07);
  if (kind === 'pine')
    return (
      <>
        <Sh d={rr(-11, -70, 22, 70, [2, 2, 0, 0])} fill={c.fill} />
        <Sh d={roundPoly([[0, -212], [84, -66], [-84, -66]], 9)} fill={leaf} />
        <Sh d={roundPoly([[0, -258], [66, -146], [-66, -146]], 9)} fill={leaf} />
        <Sh d={roundPoly([[0, -300], [48, -208], [-48, -208]], 8)} fill={leaf} />
      </>
    );
  if (kind === 'tall')
    return (
      <>
        <Sh d={`M -12 0 L -8 -112 H 8 L 12 0 Z`} fill={c.fill} />
        <Sh d={`M 0 -300 C 48 -272 62 -178 52 -128 Q 0 -86 -52 -128 C -62 -178 -48 -272 0 -300 Z`} fill={leaf} />
        <Sh d={`M 0 -112 V -200`} w="hair" />
      </>
    );
  return (
    <>
      <Sh d={`M -14 0 C -11 -50 -10 -96 -10 -136 L 10 -136 C 10 -96 11 -50 14 0 Z`} fill={c.fill} />
      <Sh d={cloud([[-80, -142], [-96, -206], [-52, -264], [10, -290], [70, -260], [94, -202], [78, -142]], [0, -112])} fill={leaf} />
      <Sh d={`M -2 -136 Q -4 -170 -30 -190 M 0 -150 Q 14 -176 36 -184`} w="hair" />
    </>
  );
};

// ---------------- StreetLamp ----------------
export type StreetLampProps = PropBase & {/** Side the arm reaches toward (default 1 = right). */ facing?: 1 | -1; lit?: boolean};
const LAMP_H = 440;
const LAMP_SIZE = 520;

export const StreetLamp: React.FC<StreetLampProps> = (p) => (
  <PropFrame name="StreetLamp" p={p} nominal={LAMP_H} size={sizeOf('StreetLamp', p.size, LAMP_SIZE)} flip={p.facing === -1 ? -1 : 1}>
    <LampBody lit={!!p.lit} />
  </PropFrame>
);

const LampBody: React.FC<{lit: boolean}> = ({lit}) => {
  const c = usePaint();
  return (
    <>
      <Sh d={`M 0 -392 C 0 -426 14 -432 38 -432 H 52`} w="base" />
      <Sh d={`M -7 -28 L -4 -392 Q 0 -398 4 -392 L 7 -28 Z`} fill={c.fill} />
      <Sh d={rr(-17, -28, 34, 28, [7, 7, 2, 2])} fill={c.fill} />
      <Sh d={rr(-10, -40, 20, 12, 3)} fill={c.fill} w="thin" />
      <Sh d={`M 40 -420 A 26 12 0 0 0 92 -420 Z`} fill={lit ? c.accent ?? c.bright : c.dim} w="thin" />
      <Sh d={roundPoly([[48, -446], [84, -446], [100, -420], [32, -420]], 5)} fill={c.fill} />
    </>
  );
};
