// Work props: desk, chair, laptop, phone, document, briefcase, parcel, easel, lab bench.
import React from 'react';
import {PropFrame, Sh, circ, line, oneOf, roundPoly, rr, sizeOf, usePaint, warnOnce, type PropBase} from './core';

// ---------------- Desk ----------------
export type DeskProps = PropBase & {/** Side of the drawer pedestal (default 'right'); a figure sits on the other side, knees under the open end. */ pedestal?: 'left' | 'right'};
const DESK_H = 135;

/** World y of a Desk's top surface (the ground anchor minus its size): put a Laptop there with anchor 'bottom'. */
export const deskTopY = (y: number, size = DESK_H) => y - size;

export const Desk: React.FC<DeskProps> = (p) => (
  <PropFrame name="Desk" p={p} nominal={DESK_H} flip={oneOf('Desk', 'pedestal', p.pedestal, ['left', 'right'] as const, 'right') === 'right' ? -1 : 1}>
    <DeskBody />
  </PropFrame>
);

const DeskBody: React.FC = () => {
  const c = usePaint();
  return (
    <>
      <Sh d={rr(-140, -121, 86, 121, [0, 0, 3, 3])} fill={c.fill} />
      <Sh d={line(-140, -80, -54, -80)} w="thin" />
      <Sh d={line(-140, -40, -54, -40)} w="thin" />
      {[-101, -61, -21].map((yy) => (
        <Sh key={yy} d={line(-108, yy, -86, yy)} w="thin" />
      ))}
      <Sh d={rr(124, -121, 12, 121, [0, 0, 3, 3])} fill={c.fill} />
      <Sh d={rr(-154, -135, 308, 14, 4)} fill={c.fill} />
    </>
  );
};

// ---------------- Chair ----------------
export type ChairProps = PropBase & {
  kind?: 'office' | 'simple';
  /** Direction the seat faces (default 1 = right; the back is on the left). */
  facing?: 1 | -1;
};
const CHAIR_H = 175;
const CHAIR_SEAT = 76;

/** World y of a Chair's seat surface. A seated figure of height H needs a seat surface near 0.22·H: the default 175 px chair suits a 320 px figure. */
export const chairSeatY = (y: number, size = CHAIR_H) => y - (CHAIR_SEAT / CHAIR_H) * size;

export const Chair: React.FC<ChairProps> = (p) => {
  const kind = oneOf('Chair', 'kind', p.kind, ['office', 'simple'] as const, 'office');
  return (
    <PropFrame name="Chair" p={p} nominal={CHAIR_H} flip={p.facing === -1 ? -1 : 1}>
      {kind === 'office' ? <OfficeChair /> : <SimpleChair />}
    </PropFrame>
  );
};

const OfficeChair: React.FC = () => {
  const c = usePaint();
  return (
    <>
      <Sh d={`M -26 -62 C -44 -62 -50 -74 -50 -96`} w="bold" />
      <Sh d={rr(-64, -178, 24, 90, 12)} fill={c.fill} />
      <Sh d={rr(-5, -62, 10, 38, 3)} fill={c.fill} w="thin" />
      <Sh d={`M -44 -22 Q 0 -30 46 -22`} w="bold" />
      <Sh d={circ(-42, -10, 8)} fill={c.fill} w="thin" />
      <Sh d={circ(44, -10, 8)} fill={c.fill} w="thin" />
      <Sh d={rr(-3, -112, 6, 36, 2)} fill={c.fill} w="thin" />
      <Sh d={rr(-50, -76, 102, 16, 8)} fill={c.fill} />
      <Sh d={rr(-26, -118, 54, 9, 4.5)} fill={c.fill} w="thin" />
    </>
  );
};

const SimpleChair: React.FC = () => {
  const c = usePaint();
  return (
    <>
      <Sh d={`M -44 0 L -44 -150 Q -44 -175 -36 -175 Q -32 -175 -33 -150 L -34 0 Z`} fill={c.fill} />
      <Sh d={rr(30, -64, 10, 64, [0, 0, 2, 2])} fill={c.fill} />
      <Sh d={line(-34, -28, 30, -28)} w="thin" />
      <Sh d={rr(-48, -72, 94, 12, 4)} fill={c.fill} />
    </>
  );
};

// ---------------- Laptop ----------------
export type LaptopProps = PropBase & {
  /** 'front' faces the viewer; 'side' is the profile seen next to a seated figure (default 'front'). */
  view?: 'front' | 'side';
  /** Side view: which side the user sits on (default 1 = user on the left, screen hinge on the right). */
  facing?: 1 | -1;
  /** Anchor at the centre (default) or at the bottom edge (to sit on a desk top). */
  anchor?: 'center' | 'bottom';
  /** Screen lit: takes `accent` when passed, else a light tone. */
  lit?: boolean;
  rotate?: number;
};
const LAPTOP_H = 60;

export const Laptop: React.FC<LaptopProps> = (p) => {
  const view = oneOf('Laptop', 'view', p.view, ['front', 'side'] as const, 'front');
  const bottom = oneOf('Laptop', 'anchor', p.anchor, ['center', 'bottom'] as const, 'center') === 'bottom';
  return (
    <PropFrame name="Laptop" p={p} nominal={LAPTOP_H} rotate={p.rotate} flip={p.facing === -1 ? -1 : 1} shift={[0, bottom ? -30 : 0]}>
      {view === 'front' ? <LaptopFront lit={!!p.lit} /> : <LaptopSide lit={!!p.lit} />}
    </PropFrame>
  );
};

const LaptopFront: React.FC<{lit: boolean}> = ({lit}) => {
  const c = usePaint();
  return (
    <>
      <Sh d={rr(-38, -30, 76, 50, 5)} fill={c.fill} />
      <Sh d={rr(-32, -24, 64, 38, 2)} fill={lit ? c.accent ?? c.bright : c.dim} stroke="none" />
      <Sh d={`M -42 20 H 42 L 49 27 Q 50 30 46 30 H -46 Q -50 30 -49 27 Z`} fill={c.fill} />
    </>
  );
};

const LaptopSide: React.FC<{lit: boolean}> = ({lit}) => {
  const c = usePaint();
  return (
    <>
      <Sh d={roundPoly([[22, 24], [31, 24], [42, -30], [33, -31]], 3)} fill={lit ? c.accent ?? c.bright : c.fill} w="thin" />
      <Sh d={rr(-38, 23, 72, 7, 3)} fill={c.fill} w="thin" />
    </>
  );
};

// ---------------- Phone ----------------
export type PhoneProps = PropBase & {/** Screen lit: `accent` when passed, else a light tone. */ lit?: boolean; rotate?: number};
const PHONE_H = 40;

export const Phone: React.FC<PhoneProps> = (p) => (
  <PropFrame name="Phone" p={p} nominal={PHONE_H} rotate={p.rotate}>
    <PhoneBody lit={!!p.lit} />
  </PropFrame>
);

const PhoneBody: React.FC<{lit: boolean}> = ({lit}) => {
  const c = usePaint();
  return (
    <>
      <Sh d={rr(-11.5, -20, 23, 40, 5)} fill={c.fill} />
      <Sh d={rr(-8, -15.5, 16, 31, 2)} fill={lit ? c.accent ?? c.bright : c.dim} stroke="none" />
    </>
  );
};

// ---------------- Document ----------------
export type DocumentProps = PropBase & {kind?: 'text' | 'chart' | 'contract'; rotate?: number};
const DOC_H = 64;

export const Document: React.FC<DocumentProps> = (p) => {
  const kind = oneOf('Document', 'kind', p.kind, ['text', 'chart', 'contract'] as const, 'text');
  return (
    <PropFrame name="Document" p={p} nominal={DOC_H} rotate={p.rotate}>
      <DocumentBody kind={kind} />
    </PropFrame>
  );
};

const DocumentBody: React.FC<{kind: 'text' | 'chart' | 'contract'}> = ({kind}) => {
  const c = usePaint();
  const page = `M -21 -32 H 9 L 25 -16 V 29 Q 25 32 22 32 H -21 Q -25 32 -25 29 V -29 Q -25 -32 -21 -32 Z`;
  return (
    <>
      <Sh d={page} fill={c.fill} />
      <Sh d={`M 9 -32 V -19 Q 9 -16 12 -16 H 25`} w="thin" />
      <Sh d={line(-16, -18, 0, -18)} w="thin" />
      {kind === 'chart' ? (
        <>
          <Sh d={line(-16, 22, 16, 22)} w="hair" />
          {[
            [-14, 8],
            [-5, 14],
            [4, 20],
          ].map(([bx, bh]) => (
            <Sh key={bx} d={rr(bx, 22 - bh * 1.4, 7, bh * 1.4, 1)} fill={c.accent ?? c.tone(0.3)} stroke="none" />
          ))}
        </>
      ) : (
        <>
          <Sh d={line(-16, -6, 16, -6)} w="hair" />
          <Sh d={line(-16, 3, 16, 3)} w="hair" />
          <Sh d={line(-16, 12, kind === 'contract' ? 16 : 6, 12)} w="hair" />
          {kind === 'contract' && <Sh d={`M -14 24 C -10 16 -8 28 -3 22 S 4 18 7 24 L 16 24`} stroke={c.accent ?? c.ink} w="hair" />}
        </>
      )}
    </>
  );
};

// ---------------- Briefcase ----------------
export type BriefcaseProps = PropBase & {/** 'bottom' (default) or 'handle': anchor at the top of the handle, for a figure's hand. */ anchor?: 'bottom' | 'handle'};
const CASE_H = 70;

export const Briefcase: React.FC<BriefcaseProps> = (p) => {
  const handle = oneOf('Briefcase', 'anchor', p.anchor, ['bottom', 'handle'] as const, 'bottom') === 'handle';
  return (
    <PropFrame name="Briefcase" p={p} nominal={CASE_H} shift={[0, handle ? 70 : 0]}>
      <BriefcaseBody />
    </PropFrame>
  );
};

const BriefcaseBody: React.FC = () => {
  const c = usePaint();
  return (
    <>
      <Sh d={`M -14 -55 V -63 Q -14 -70 -7 -70 H 7 Q 14 -70 14 -63 V -55`} w="base" />
      <Sh d={rr(-44, -56, 88, 56, 7)} fill={c.fill} />
      <Sh d={line(-44, -36, 44, -36)} w="thin" />
      <Sh d={rr(-28, -41, 9, 10, 2)} fill={c.accent ?? c.fill} w="thin" />
      <Sh d={rr(19, -41, 9, 10, 2)} fill={c.accent ?? c.fill} w="thin" />
    </>
  );
};

// ---------------- Box (parcel) ----------------
export type BoxProps = PropBase & {/** 'bottom' (default) or 'center' (for carrying between two hands). */ anchor?: 'bottom' | 'center'};
const BOX_H = 90;

export const Box: React.FC<BoxProps> = (p) => {
  const center = oneOf('Box', 'anchor', p.anchor, ['bottom', 'center'] as const, 'bottom') === 'center';
  return (
    <PropFrame name="Box" p={p} nominal={BOX_H} shift={[0, center ? 45 : 0]}>
      <BoxBody />
    </PropFrame>
  );
};

const BoxBody: React.FC = () => {
  const c = usePaint();
  return (
    <>
      <Sh d={roundPoly([[-56, -76], [-42, -90], [56, -90], [42, -76]], 3)} fill={c.tone(0.12)} />
      <Sh d={roundPoly([[42, -76], [56, -90], [56, -14], [42, 0]], 3)} fill={c.tone(0.05)} />
      <Sh d={rr(-56, -76, 98, 76, 3)} fill={c.fill} />
      <Sh d={line(-14, -76, -14, -50)} w="thin" />
      <Sh d={line(-14, -76, 0, -90)} w="thin" />
      <Sh d={rr(-46, -38, 26, 18, 2)} w="hair" />
    </>
  );
};

// ---------------- Easel ----------------
export type EaselProps = PropBase & {
  chart?: 'bars' | 'line' | 'none';
  /** Chart values in [0, 1], left to right (default a rising series). The last one takes `accent`. */
  values?: number[];
  /** 0→1 growth of the chart (bars grow, the line draws), for revealing it on a cue. */
  progress?: number;
};
const EASEL_H = 300;

export const Easel: React.FC<EaselProps> = (p) => {
  const chart = oneOf('Easel', 'chart', p.chart, ['bars', 'line', 'none'] as const, 'bars');
  const values = (p.values ?? [0.32, 0.5, 0.44, 0.82]).map((v) => {
    if (!(v >= 0 && v <= 1)) warnOnce('Easel', 'chart values must lie in [0, 1]; clamped', {value: v});
    return Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0));
  });
  if (!values.length && chart !== 'none') warnOnce('Easel', 'empty chart values; drawing an empty board', {});
  return (
    <PropFrame name="Easel" p={p} nominal={EASEL_H}>
      <EaselBody chart={chart} values={values} progress={Math.min(1, Math.max(0, p.progress ?? 1))} />
    </PropFrame>
  );
};

const EaselBody: React.FC<{chart: 'bars' | 'line' | 'none'; values: number[]; progress: number}> = ({chart, values, progress}) => {
  const c = usePaint();
  const bx0 = -78, bx1 = 78, by0 = -134, by1 = -258; // chart box inside the board (bottom, top)
  const n = values.length;
  const slot = (bx1 - bx0) / Math.max(1, n);
  const pts = values.map((v, i) => [bx0 + slot * (i + 0.5), by0 + (by1 - by0) * v * progress] as [number, number]);
  return (
    <>
      <Sh d={line(0, -232, 14, 0)} w="thin" />
      <Sh d={`M -72 0 L -10 -292`} w="base" />
      <Sh d={`M 72 0 L 10 -292`} w="base" />
      <Sh d={rr(-102, -286, 204, 168, 6)} fill={c.fill} />
      <Sh d={rr(-96, -118, 192, 10, 3)} fill={c.fill} w="thin" />
      <Sh d={rr(-14, -296, 28, 14, 3)} fill={c.fill} w="thin" />
      {chart !== 'none' && n > 0 && (
        <>
          <Sh d={line(bx0, by0, bx1, by0)} w="hair" />
          {chart === 'bars'
            ? values.map((v, i) => {
                const h = (by0 - by1) * v * progress;
                return h > 0.5 ? (
                  <Sh key={i} d={rr(bx0 + slot * i + slot * 0.18, by0 - h, slot * 0.64, h, [2.5, 2.5, 0, 0])} fill={i === n - 1 && c.accent ? c.accent : c.tone(0.3)} stroke="none" />
                ) : null;
              })
            : (
              <>
                <Sh d={pts.map(([px, py], i) => `${i ? 'L' : 'M'} ${px} ${py}`).join(' ')} stroke={c.accent ?? c.ink} w="thin" />
                {pts.map(([px, py], i) => (
                  <Sh key={i} d={circ(px, py, 4)} fill={i === n - 1 ? c.accent ?? c.ink : c.fill} stroke={c.accent ?? c.ink} w="hair" />
                ))}
              </>
            )}
        </>
      )}
    </>
  );
};

// ---------------- Lab bench ----------------
export type LabProps = PropBase;
const LAB_H = 250;

export const Lab: React.FC<LabProps> = (p) => (
  <PropFrame name="Lab" p={p} nominal={LAB_H}>
    <LabBody />
  </PropFrame>
);

const LabBody: React.FC = () => {
  const c = usePaint();
  const liquid = c.accent ?? c.tone(0.32);
  const glass = c.tone(0.04);
  const top = -165;
  // Erlenmeyer flask at x = -112
  const fx = -112;
  const flask = `M ${fx - 9} ${top - 108} H ${fx + 9} V ${top - 70} L ${fx + 36} ${top - 12} Q ${fx + 41} ${top} ${fx + 30} ${top} H ${fx - 30} Q ${fx - 41} ${top} ${fx - 36} ${top - 12} L ${fx - 9} ${top - 70} Z`;
  const flaskLiquid = `M ${fx - 19} ${top - 40} H ${fx + 19} L ${fx + 31} ${top - 14} Q ${fx + 34} ${top - 5} ${fx + 26} ${top - 5} H ${fx - 26} Q ${fx - 34} ${top - 5} ${fx - 31} ${top - 14} Z`;
  // beaker at x = -10
  const bx = -16;
  const beaker = `M ${bx - 34} ${top - 84} L ${bx - 28} ${top - 78} V ${top - 7} Q ${bx - 28} ${top} ${bx - 21} ${top} H ${bx + 21} Q ${bx + 28} ${top} ${bx + 28} ${top - 7} V ${top - 84}`;
  // test tubes in a rack at x = 100
  const tubes = [74, 100, 126];
  const levels = [34, 22, 44];
  return (
    <>
      {/* bench */}
      <Sh d={rr(-170, -151, 120, 151, [0, 0, 3, 3])} fill={c.fill} />
      <Sh d={line(-110, -151, -110, 0)} w="thin" />
      <Sh d={line(-124, -80, -124, -60)} w="thin" />
      <Sh d={line(-96, -80, -96, -60)} w="thin" />
      <Sh d={rr(150, -151, 12, 151, [0, 0, 3, 3])} fill={c.fill} />
      <Sh d={rr(-182, -165, 364, 14, 4)} fill={c.fill} />
      {/* flask */}
      <Sh d={flask} fill={glass} stroke="none" />
      <Sh d={flaskLiquid} fill={liquid} stroke="none" />
      <Sh d={flask} w="thin" />
      <Sh d={rr(fx - 13, top - 114, 26, 8, 3)} fill={c.fill} w="thin" />
      {/* beaker */}
      <Sh d={`${beaker} Z`} fill={glass} stroke="none" />
      <Sh d={rr(bx - 23, top - 46, 46, 41, [0, 0, 5, 5])} fill={liquid} stroke="none" />
      <Sh d={beaker} w="thin" />
      {[-60, -44, -28].map((dy) => (
        <Sh key={dy} d={line(bx + 16, top + dy, bx + 26, top + dy)} w="hair" />
      ))}
      {/* rack and tubes */}
      {tubes.map((tx, i) => (
        <React.Fragment key={tx}>
          <Sh d={rr(tx - 7, top - 84, 14, 74, [2, 2, 7, 7])} fill={glass} stroke="none" />
          <Sh d={rr(tx - 5, top - 12 - levels[i], 10, levels[i], [0, 0, 5, 5])} fill={i === 1 ? liquid : c.tone(0.22)} stroke="none" />
          <Sh d={rr(tx - 7, top - 84, 14, 74, [2, 2, 7, 7])} w="hair" />
        </React.Fragment>
      ))}
      <Sh d={rr(60, top - 58, 80, 9, 3)} fill={c.fill} w="thin" />
      <Sh d={line(64, top - 49, 64, top)} w="thin" />
      <Sh d={line(136, top - 49, 136, top)} w="thin" />
    </>
  );
};
