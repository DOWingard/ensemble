// Style demo: a short explanation of how a referral loop compounds. Each scene exercises a
// group of style decisions (diagram, notation, data, 3D) while carrying only information.
import React from 'react';
import {useCurrentFrame} from 'remotion';
import {C, EASE, F, FONT, S, W, prog, ramp, useUnits} from '../style';
import {Scenes, type SceneDef} from '../style/Frame';
import {Text} from '../primitives/Text';
import {Annotation, annotationColor} from '../primitives/Annotation';
import {Tex} from '../primitives/Tex';
import {Scribble, useFocusDim, useGlowFlash} from '../primitives/emphasis';
import {Connector, Node} from '../primitives/diagram';
import {Axes, Band, EndLabel, Line, sx, sy, type Plot} from '../primitives/chart';
import {Surface3D, project3D} from '../primitives/Surface3D';

const M = S.canvas.safeMargin.landscapePx;
const HERO = F.orange.primary;
const fmt = (v: number, digits = 0) => v.toLocaleString('en-US', {minimumFractionDigits: digits, maximumFractionDigits: digits});
const UNIT_GAP = ' ';

const Title: React.FC<{children: string}> = ({children}) => (
  <Text role="display" step="title" start={30} style={{position: 'absolute', left: M.x, top: M.y + 20}}>
    {children}
  </Text>
);

const label = (px: (v: number) => number, color: string = C.textSecondary): React.CSSProperties => ({
  fontFamily: FONT.label,
  fontWeight: S.typography.roles.label.weight,
  fontSize: px(S.typography.scale.steps.label),
  color,
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
});

// ---------------- 1. Diagram ----------------
const LoopScene: React.FC = () => {
  const frame = useCurrentFrame();
  const {px, f, dur} = useUnits();
  const ann = annotationColor(['purple', 'orange']);
  const A = {x: 820, y: 600, r: 92};
  const B = {x: 1360, y: 360, w: 270, h: 112};
  const Cn = {x: 1360, y: 820, r: 76};
  const t = (s: number) => f(s);
  const fade = (s: number) => prog(frame, t(s), dur('short'), EASE.enter);
  return (
    <>
      <Title>How a referral loop compounds</Title>
      <svg width={1920} height={1080} style={{position: 'absolute', inset: 0}}>
        <Node x={A.x} y={A.y} r={A.r} start={t(1.1)} />
        <Connector d={`M${A.x + 70},${A.y - 70} C ${A.x + 170},${B.y - 30} ${B.x - 250},${B.y} ${B.x - B.w / 2 - 14},${B.y}`} end={[B.x - B.w / 2 - 14, B.y]} angle={0} start={t(1.7)} />
        <Node x={B.x} y={B.y} w={B.w} h={B.h} start={t(2.3)} />
        <Connector d={`M${B.x},${B.y + B.h / 2 + 10} L${B.x},${Cn.y - Cn.r - 14}`} end={[B.x, Cn.y - Cn.r - 14]} angle={Math.PI / 2} start={t(2.9)} />
        <Node x={Cn.x} y={Cn.y} r={Cn.r} start={t(3.4)} active activeFrom={t(5.9)} />
        <Connector d={`M${Cn.x - Cn.r - 10},${Cn.y + 6} C ${Cn.x - 260},${Cn.y + 40} ${A.x + 60},${A.y + 200} ${A.x + 22},${A.y + A.r + 14}`} end={[A.x + 22, A.y + A.r + 14]} angle={-Math.PI / 2 - 0.25} start={t(4.0)} />
        <Scribble cx={Cn.x} cy={Cn.y} rx={Cn.r + 34} ry={Cn.r + 28} color={ann} start={t(5.5)} seed="loop" />
      </svg>
      {/* labels sit beside their elements */}
      <div style={{...label(px, C.text), position: 'absolute', left: A.x - A.r - 250, top: A.y - 18, opacity: fade(1.4), textAlign: 'right', width: 230}}>Active users, N</div>
      <div style={{...label(px, C.text), position: 'absolute', left: B.x - 90, top: B.y - 18, opacity: fade(2.6)}}>Invites sent</div>
      <div style={{...label(px, C.text), position: 'absolute', left: Cn.x + Cn.r + 70, top: Cn.y - 18, opacity: fade(3.7)}}>
        New users, <span style={{color: HERO}}>k</span>N
      </div>
      <div style={{...label(px), position: 'absolute', left: 780, top: 248, opacity: fade(2.0)}}>i = 5 invites per user per week</div>
      <div style={{...label(px), position: 'absolute', left: B.x + 24, top: 560, opacity: fade(3.2)}}>c = 5% accept</div>
      <Annotation text="everyone keeps inviting" color={ann} start={t(6.1)} after={t(4.0) + dur('medium')} style={{position: 'absolute', left: 860, top: 880}} />
      <div style={{position: 'absolute', left: M.x, top: 300, width: 680}}>
        <Text start={t(4.4)} emphasis={{k: HERO}}>
          Each week, every user brings in k new users.
        </Text>
        <div style={{...label(px), marginTop: px(28), opacity: fade(4.9)}}>
          <span style={{color: HERO}}>k</span> = i × c = 5 × 5% = 0.25 new users per user per week
        </div>
      </div>
    </>
  );
};

// ---------------- 2. Notation ----------------
const EquationScene: React.FC = () => {
  const frame = useCurrentFrame();
  const {px, f, dur} = useUnits();
  const k = `\\color{${HERO}}{k}`;
  const steps = [
    {at: 0.9, terms: ['N_{t+1}', '=', 'N_t', '+', `${k}\\,N_t`]},
    {at: 3.0, terms: ['N_{t+1}', '=', `\\color{${C.textSecondary}}{\\underbrace{\\color{${C.text}}{(1+${k})}}_{\\text{growth per week}}}`, 'N_t']},
    {at: 5.6, terms: ['N_t', '=', 'N_0', `(1+${k})^{t}`]},
  ];
  const top = [300, 440, 640];
  return (
    <>
      <Title>The same loop, as an equation</Title>
      {steps.map((s, i) => {
        const next = steps[i + 1]?.at;
        const dimmed = next !== undefined && frame >= f(next);
        return (
          <Tex
            key={i}
            terms={s.terms}
            start={f(s.at)}
            color={dimmed ? C.textSecondary : C.text}
            style={{position: 'absolute', left: 0, right: 0, top: top[i], display: 'flex', justifyContent: 'center'}}
          />
        );
      })}
      <div style={{position: 'absolute', left: 0, right: 0, top: 790, display: 'flex', justifyContent: 'center', alignItems: 'center', gap: px(20)}}>
        <div style={{...label(px), opacity: prog(frame, f(6.9), dur('short'), EASE.enter)}}>
          With <span style={{color: HERO}}>k</span> = 0.25 and t = 12{UNIT_GAP}weeks:
        </div>
        <Tex terms={['N_{12}', '=', `1.25^{12}\\,N_0`, '\\approx', '14.6\\,N_0']} start={f(7.1)} size={S.math.size.inline} />
      </div>
    </>
  );
};

// ---------------- 3. Data ----------------
const N0 = 1000;
const growth = (k: number) => (t: number) => N0 * (1 + k) ** t;
const ChartScene: React.FC = () => {
  const frame = useCurrentFrame();
  const {px, f, dur} = useUnits();
  const [hero, analytic, baseline] = S.color.categorical;
  const ann = annotationColor(['orange', 'green', 'purple']);
  const p: Plot = {x0: 330, x1: 1440, y0: 880, y1: 250, xMax: 12, yMax: 25000};
  const heroEnd = growth(0.25)(12);
  const dimOthers = useFocusDim(f(7.0), f(10.6));
  const glow = useGlowFlash(f(7.2), HERO);
  const t = (s: number) => f(s);
  const lineDone = t(3.4) + dur('long');
  const count = prog(frame, lineDone, dur('medium'));
  const readOff = prog(frame, t(6.2), dur('medium'));
  return (
    <>
      <Title>Three loops over twelve weeks</Title>
      <svg width={1920} height={1080} style={{position: 'absolute', inset: 0}}>
        <Axes p={p} xTicks={[0, 4, 8, 12]} yTicks={[0, 10000, 20000]} fmtY={(v) => fmt(v / 1000)} xTitle="Time (weeks)" yTitle="Active users (thousands)" start={t(0.9)} />
        {/* read-off gridline: only where a value must be read */}
        <line x1={sx(p, 12)} x2={sx(p, 12) - (sx(p, 12) - p.x0) * readOff} y1={sy(p, heroEnd)} y2={sy(p, heroEnd)} stroke={S.color.neutrals.rule} strokeWidth={px(W.hair)} strokeDasharray={S.line.dashes.dotted.map(px).join(' ')} />
        <g opacity={dimOthers}>
          <Line p={p} fn={growth(0)} series={baseline} start={t(1.8)} />
          <Line p={p} fn={growth(0.1)} series={analytic} start={t(2.6)} />
          <EndLabel x={p.x1 + px(20)} y={sy(p, N0)} text="k = 0 (no referrals)" color={baseline.color} start={t(1.8) + dur('long')} />
          <EndLabel x={p.x1 + px(20)} y={sy(p, growth(0.1)(12))} text="k = 0.10" color={analytic.color} start={t(2.6) + dur('long')} />
        </g>
        <Band p={p} lo={growth(0.2)} hi={growth(0.3)} color={HERO} start={t(3.4)} />
        <Line p={p} fn={growth(0.25)} series={hero} start={t(3.4)} />
        <EndLabel x={p.x1 + px(20)} y={sy(p, heroEnd)} text="k = 0.25" color={hero.color} start={lineDone} />
        <EndLabel x={p.x1 + px(20)} y={sy(p, heroEnd) + px(40)} text="band: k = 0.20 to 0.30" color={C.textSecondary} start={lineDone} />
        <g style={{filter: glow}}>
          {frame >= lineDone && <circle cx={sx(p, 12)} cy={sy(p, heroEnd)} r={px(8)} fill={HERO} />}
        </g>
      </svg>
      <div style={{position: 'absolute', left: p.x0 + px(40), top: p.y1 + px(10), opacity: prog(frame, lineDone, dur('short'), EASE.enter)}}>
        <div style={{...label(px)}}>Active users at week 12, k = 0.25</div>
        <div style={{fontFamily: FONT.display, fontWeight: S.typography.roles.display.weight, fontSize: px(S.typography.scale.steps.display), color: HERO, fontVariantNumeric: 'tabular-nums lining-nums', lineHeight: 1.1}}>
          {fmt(Math.round(heroEnd * count))}
          <span style={{fontFamily: FONT.label, fontSize: px(S.typography.scale.steps.body), color: C.textSecondary}}>
            {UNIT_GAP}users
          </span>
        </div>
      </div>
      <Annotation text="×14.6 in 12 weeks" color={ann} start={t(7.7)} after={lineDone} style={{position: 'absolute', left: sx(p, 6), top: sy(p, heroEnd) - px(78)}} />
    </>
  );
};

// ---------------- 4. 3D ----------------
const SurfaceScene: React.FC = () => {
  const frame = useCurrentFrame();
  const {px, f, dur} = useUnits();
  const ann = annotationColor(['purple', 'orange']);
  const zMax = 1.3 ** 12;
  const fn = (u: number, v: number) => (1 + 0.3 * v) ** (12 * u);
  const scale: [number, number, number] = [760, 500, 380 / zMax];
  const yaw = -0.62 - 0.28 * prog(frame, 0, f(7), EASE.standard);
  const pitch = 0.42;
  const cx = 1040, cy = 760;
  const reveal = prog(frame, f(0.9), dur('long'));
  const P = (u: number, v: number, z: number) => project3D([(u - 0.5) * scale[0], (v - 0.5) * scale[1], z * scale[2]], yaw, pitch, cx, cy);
  const o = P(0, 0, 0);
  const axes = [
    {to: P(1.08, 0, 0), text: 'Time, 0 to 12 weeks', dx: -12, dy: -22, anchor: 'end'},
    {to: P(0, 1.1, 0), text: 'k, 0 to 0.30 new users per user per week', dx: 14, dy: 34, anchor: 'start'},
    {to: P(0, 0, 0.25 * zMax + 1.5), text: 'Growth multiple (×)', dx: -16, dy: -16, anchor: 'end'},
  ];
  const peak = P(1, 1, zMax);
  const axFade = prog(frame, f(1.4), dur('short'), EASE.enter);
  return (
    <>
      <Title>Growth multiple across k and time</Title>
      <svg width={1920} height={1080} style={{position: 'absolute', inset: 0}}>
        <g stroke={C.textSecondary} strokeWidth={px(W.thin)} opacity={axFade} strokeLinecap="round">
          {axes.map((a, i) => (
            <line key={i} x1={o.X} y1={o.Y} x2={a.to.X} y2={a.to.Y} />
          ))}
        </g>
        <Surface3D
          fn={fn}
          nu={24}
          nv={12}
          color={(z) => ramp(S.color.sequential, (z - 1) / (zMax - 1))}
          scale={scale}
          yaw={yaw}
          pitch={pitch}
          cx={cx}
          cy={cy}
          outline={S.surface.canvas}
          outlineWidth={px(W.hair)}
          reveal={reveal}
        />
        {axes.map((a, i) => (
          <text key={i} x={a.to.X + px(a.dx)} y={a.to.Y + px(a.dy)} textAnchor={a.anchor as 'start' | 'end'} opacity={axFade} fontFamily={FONT.label} fontSize={px(S.typography.scale.steps.label)} fill={C.textSecondary}>
            {a.text}
          </text>
        ))}
        {frame >= f(0.9) + dur('long') && <circle cx={peak.X} cy={peak.Y} r={px(7)} fill={C.text} />}
      </svg>
      <Annotation text="×23.3 at k = 0.30, week 12" color={ann} start={f(3.9)} after={f(0.9) + dur('long')} style={{position: 'absolute', right: 1920 - peak.X + px(24), top: peak.Y - px(40)}} />
      <div style={{...label(px), position: 'absolute', left: M.x, top: 300, width: 420, whiteSpace: 'normal', opacity: prog(frame, f(2.8), dur('short'), EASE.enter)}}>
        Colour and height both show the growth multiple over 12{UNIT_GAP}weeks, from ×1 to ×{fmt(zMax, 1)}.
      </div>
    </>
  );
};

export const DEMO_SCENES: SceneDef[] = [
  {seconds: 9, component: LoopScene},
  {seconds: 9, component: EquationScene},
  {seconds: 12, component: ChartScene},
  {seconds: 7.5, component: SurfaceScene},
];

export const StyleDemo: React.FC = () => <Scenes scenes={DEMO_SCENES} />;
