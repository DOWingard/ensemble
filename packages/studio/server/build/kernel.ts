// The kernel sheet: the review pages that show what this video selects from the stack. Cast pages
// (scenes/cast.tsx, cast-2.tsx …) are written by the cast writer; the look page
// (scenes/kernel-look.tsx) is generated here from the palette and the stack, so no agent can drift
// from it. Every page is rendered to .studio/kernel/<id>.png for the creator's viewer, the critic
// and the scene writers. A page that fails to render is only a warning: the pages are references.
import fs from 'node:fs';
import path from 'node:path';
import {compareKernelIds, isKernelScene, KERNEL_LOOK_ID} from '../../shared/kernel';
import {formatSceneHeader} from '../../shared/sceneHeader';
import {DEFAULT_STACK, type SceneId, type StackId} from '../../shared/types';
import {log} from '../log';
import {parseSceneHeader} from '../render/sources';
import {renderStill} from '../render/stills';
import {allowedStackIds} from '../stacks';

export const KERNEL_DIR = '.studio/kernel';
/** The frame each page is rendered at: late enough for idle motion to have settled into a pose. */
export const KERNEL_STILL_FRAME = 30;
/** Header every kernel page carries: beat 0, never placed (the beat only gives it a length). */
export const KERNEL_HEADER_RE = /^\/\/ @scene beat=0 title="[^"]*"/;

export const kernelStill = (dir: string, id: SceneId) => path.join(dir, KERNEL_DIR, `${id}.png`);
export const kernelSceneFile = (dir: string, id: SceneId) => path.join(dir, 'scenes', `${id}.tsx`);
/** The page's scene file exists with its kernel header. */
export const kernelPageReady = (dir: string, id: SceneId): boolean => {
  try {
    return KERNEL_HEADER_RE.test(fs.readFileSync(kernelSceneFile(dir, id), 'utf8'));
  } catch {
    return false;
  }
};

/** Kernel page ids with a scene file, in display order. */
export const kernelSceneIds = (dir: string): SceneId[] => {
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(dir, 'scenes'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'build:kernel', 'cannot list scenes', {dir}, e);
  }
  return names
    .filter((n) => n.endsWith('.tsx'))
    .map((n) => n.slice(0, -4))
    .filter(isKernelScene)
    .sort(compareKernelIds);
};

export type KernelSheet = {id: SceneId; title: string; file: string; mtimeMs: number};

/** Rendered pages (PNG on disk), in display order. */
export const listKernelSheets = (dir: string): KernelSheet[] => {
  const out = new Map<SceneId, KernelSheet>();
  const titleOf = (id: SceneId) => {
    try {
      const h = parseSceneHeader(fs.readFileSync(kernelSceneFile(dir, id), 'utf8'));
      return h.ok ? h.header.title : id;
    } catch {
      return id;
    }
  };
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(dir, KERNEL_DIR));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'build:kernel', 'cannot list kernel stills', {dir}, e);
  }
  for (const n of names) {
    const id = n.endsWith('.png') ? n.slice(0, -4) : '';
    if (!isKernelScene(id)) continue;
    const file = path.join(dir, KERNEL_DIR, n);
    out.set(id, {id, title: titleOf(id), file, mtimeMs: fs.statSync(file).mtimeMs});
  }
  return [...out.values()].sort((a, b) => compareKernelIds(a.id, b.id));
};

/** Renders each page to .studio/kernel/<id>.png. Returns the rendered ids; failures only warn. */
export const renderKernelSheets = async (projectId: string, dir: string, ids: SceneId[]): Promise<SceneId[]> => {
  const done: SceneId[] = [];
  for (const id of ids) {
    const t0 = performance.now();
    try {
      const still = await renderStill(projectId, id, KERNEL_STILL_FRAME);
      const out = kernelStill(dir, id);
      fs.mkdirSync(path.dirname(out), {recursive: true});
      fs.copyFileSync(still, out);
      done.push(id);
      log('info', 'build:kernel', 'kernel page rendered', {projectId, page: id, ms: Math.round(performance.now() - t0)});
    } catch (e) {
      log('warn', 'build:kernel', 'kernel page render failed; continuing without it', {projectId, page: id, ms: Math.round(performance.now() - t0)}, e);
    }
  }
  return done;
};

// ---------- the look page ----------

export type PaletteEntry = {name: string; meaning: string};

/**
 * Exported colour constants of shared/palette.ts with their doc comments, in file order. Read from
 * the file rather than the plan so hand edits (a colour the creator added) appear too.
 */
export const paletteEntries = (src: string): PaletteEntry[] => {
  const out: PaletteEntry[] = [];
  const re = /\/\*\*([\s\S]*?)\*\/\s*export const ([A-Z][A-Z0-9_]*)\s*=/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    if (m[2] === 'SERIES' || m[2] === 'FAMILY') continue;
    const meaning = m[1]
      .split('\n')
      .map((l) => l.replace(/^\s*\*\s?/, '').trim())
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    out.push({name: m[2], meaning});
  }
  return out;
};

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/**
 * Source of scenes/kernel-look.tsx: the palette with its meanings (colours read live from
 * ../shared/palette, so a palette edit shows without regenerating), the line weights, the figure
 * height unit and, for videos with 3D scenes, the palette as matte fills under the stage's light
 * rig next to the role tones, ink edges and a 1.8 m figure.
 */
export const kernelLookTsx = (i: {palette: PaletteEntry[] | null; threeD: boolean; stacks?: readonly StackId[]}): string => {
  const entries = (i.palette ?? []).map((e) => ({name: e.name, meaning: clip(e.meaning, i.palette && i.palette.length > 8 ? 30 : 58)}));
  const imports = [
    "import React from 'react';",
    "import {AbsoluteFill} from 'remotion';",
    "import {C, FONT, S, W} from '@stack/style';",
    "import {Figure} from '@stack/primitives/Figure';",
    ...(i.threeD
      ? [
          "import {Stage3D, useStage3D} from '@stack/three/Stage3D';",
          "import {camera3DAt, worldToScreen3D, type Camera3DKey} from '@stack/three/Camera3D';",
          "import {Figure3D} from '@stack/three/Figure3D';",
          "import {Box3D} from '@stack/three/sets';",
          "import {matte, unlit} from '@stack/three/look3d';",
        ]
      : []),
    ...(i.palette ? ["import * as P from '../shared/palette';"] : []),
  ];
  // The page is drawn with the default stack, and says so where the project has other stacks.
  return `${formatSceneHeader({beat: 0, title: 'Look', stack: DEFAULT_STACK}, i.stacks ?? [DEFAULT_STACK])}
// Generated by the studio from shared/palette.ts and the stack; regenerated when the cast is built.
// A review page, never placed on the timeline: what scale, line weight, level of detail and colour
// use look like in this video. Edits here are overwritten.
${imports.join('\n')}

const ENTRIES: {name: string; meaning: string}[] = ${JSON.stringify(entries, null, 2)};
const PALETTE: Record<string, unknown> = ${i.palette ? 'P as unknown as Record<string, unknown>' : '{}'};
const SWATCHES = ENTRIES.flatMap((e) => (typeof PALETTE[e.name] === 'string' ? [{...e, color: PALETTE[e.name] as string}] : []));
const NEUTRALS: [string, string][] = [['canvas', C.canvas], ['panel', C.panel], ['rule', C.rule], ['text', C.text], ['textSecondary', C.textSecondary]];
const WEIGHTS = Object.entries(W) as [string, number][];
const FIGURE_H = S.registers.graphic.figure.height;
const LABEL = S.typography.scale.steps.label;

const Head: React.FC<{x: number; y: number; children: string}> = ({x, y, children}) => (
  <text x={x} y={y} fill={C.text} fontFamily={FONT.label} fontSize={LABEL} fontWeight={600}>
    {children}
  </text>
);
const Note: React.FC<{x: number; y: number; anchor?: 'start' | 'middle' | 'end'; children: string}> = ({x, y, anchor = 'start', children}) => (
  <text x={x} y={y} fill={C.textSecondary} fontFamily={FONT.label} fontSize={LABEL} textAnchor={anchor}>
    {children}
  </text>
);
${
  i.threeD
    ? `
// The 3D panel renders the full frame and is cropped to BAND, centred on the frame centre.
const BAND = {x: 1000, y: 620, w: 824, h: 400};
const KEYS: Camera3DKey[] = [{frame: 0, pos: [0, 2.6, 12.5], target: [0, 0.9, 0], fov: 40}];
const SPHERE_X0 = -0.9;
const SPHERE_DX = Math.min(0.6, 3.4 / Math.max(1, SWATCHES.length - 1));
const toBand = (p: [number, number, number]): [number, number] => {
  const s = worldToScreen3D(camera3DAt(KEYS, 0), p, 1920, 1080) ?? [0, 0];
  return [s[0] + BAND.x + BAND.w / 2 - 960, s[1] + BAND.y + BAND.h / 2 - 540];
};

const World: React.FC = () => {
  const {palette} = useStage3D();
  return (
    <>
      <mesh position={[-2.75, 0.9, 0]} material={unlit(palette.ink)}>
        <boxGeometry args={[0.03, 1.8, 0.03]} />
      </mesh>
      {[0, 1.8].map((y) => (
        <mesh key={y} position={[-2.75, y, 0]} material={unlit(palette.ink)}>
          <boxGeometry args={[0.24, 0.03, 0.03]} />
        </mesh>
      ))}
      <Figure3D x={-2.05} z={0} facing={20} idle={false} />
      <Box3D x={-0.5} z={-2} w={1.4} h={2} d={1.2} color={palette.set} />
      <Box3D x={1.2} z={-1.6} w={0.8} h={0.8} d={0.8} color={palette.prop} />
      {SWATCHES.map((s, k) => (
        <mesh key={s.name} position={[SPHERE_X0 + k * SPHERE_DX, 0.24, 1.2]} material={matte(s.color)}>
          <sphereGeometry args={[0.24, 32, 16]} />
        </mesh>
      ))}
    </>
  );
};
`
    : ''
}
export default function KernelLook() {
  const two = SWATCHES.length > 8;
  const rows = two ? Math.ceil(SWATCHES.length / 2) : SWATCHES.length;
  const rowH = Math.min(84, 640 / Math.max(1, rows));
  return (
    <AbsoluteFill>
${
  i.threeD
    ? `      <div style={{position: 'absolute', left: BAND.x, top: BAND.y, width: BAND.w, height: BAND.h, overflow: 'hidden'}}>
        <div style={{position: 'absolute', left: BAND.w / 2 - 960, top: BAND.h / 2 - 540, width: 1920, height: 1080}}>
          <Stage3D camera={KEYS}>
            <World />
          </Stage3D>
        </div>
      </div>
`
    : ''
}      <svg width={1920} height={1080} viewBox="0 0 1920 1080" style={{position: 'absolute', left: 0, top: 0}}>
        <Head x={96} y={120}>Palette</Head>
        {SWATCHES.length === 0 ? <Note x={96} y={170}>no palette colours: text tones and the colour families only</Note> : null}
        {SWATCHES.map((s, k) => {
          const x = 96 + (two && k >= rows ? 420 : 0);
          const y = 150 + (two && k >= rows ? k - rows : k) * rowH;
          return (
            <g key={s.name}>
              <circle cx={x + 22} cy={y + 30} r={22} fill={s.color} />
              <text x={x + 62} y={y + 24} fill={C.text} fontFamily={FONT.label} fontSize={LABEL}>
                {s.name}
              </text>
              <Note x={x + 62} y={y + 56}>{s.meaning}</Note>
            </g>
          );
        })}
        <Head x={96} y={870}>Neutrals</Head>
        {NEUTRALS.map(([name, color], k) => (
          <g key={name}>
            <rect x={96 + k * 164} y={900} width={44} height={44} fill={color} stroke={C.rule} strokeWidth={W.hair} />
            <Note x={96 + k * 164} y={984}>{name}</Note>
          </g>
        ))}

        <Head x={1000} y={120}>Figure height unit</Head>
        <line x1={1040} y1={530 - FIGURE_H} x2={1040} y2={530} stroke={C.textSecondary} strokeWidth={W.thin} />
        <line x1={1028} y1={530 - FIGURE_H} x2={1052} y2={530 - FIGURE_H} stroke={C.textSecondary} strokeWidth={W.thin} />
        <line x1={1028} y1={530} x2={1180} y2={530} stroke={C.textSecondary} strokeWidth={W.thin} />
        <Figure x={1120} y={530} idle={false} />
        <Note x={1052} y={530 - FIGURE_H - 14}>{\`\${FIGURE_H} px\`}</Note>

        <Head x={1300} y={120}>Line weights</Head>
        {WEIGHTS.map(([name, w], k) => (
          <g key={name}>
            <line x1={1300} y1={170 + k * 62} x2={1600} y2={170 + k * 62} stroke={C.text} strokeWidth={w} strokeLinecap="round" />
            <Note x={1630} y={180 + k * 62}>{\`\${name} \${w}\`}</Note>
          </g>
        ))}
${
  i.threeD
    ? `
        <Head x={1000} y={600}>{SWATCHES.length ? 'Under the light rig: set, prop, palette in list order' : 'Under the light rig: set and prop'}</Head>
        <Note x={toBand([-2.75, 1.8, 0])[0]} y={toBand([-2.75, 1.8, 0])[1] - 16} anchor="middle">1.8 m</Note>
        <Note x={toBand([-0.5, 2, -2])[0]} y={toBand([-0.5, 2, -2])[1] - 16} anchor="middle">set</Note>
        <Note x={toBand([1.2, 0.8, -1.6])[0]} y={toBand([1.2, 0.8, -1.6])[1] - 16} anchor="middle">prop</Note>
`
    : ''
}      </svg>
    </AbsoluteFill>
  );
}
`;
};

/** Writes scenes/kernel-look.tsx from the project's palette; returns false when it was unchanged. */
export const writeKernelLook = (dir: string, threeD: boolean): boolean => {
  let palette: PaletteEntry[] | null = null;
  try {
    palette = paletteEntries(fs.readFileSync(path.join(dir, 'shared/palette.ts'), 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'build:kernel', 'shared/palette.ts unreadable; the look page shows no palette', {dir}, e);
  }
  const src = kernelLookTsx({palette, threeD, stacks: allowedStackIds(dir)});
  const file = kernelSceneFile(dir, KERNEL_LOOK_ID);
  let prev: string | null = null;
  try {
    prev = fs.readFileSync(file, 'utf8');
  } catch {
    prev = null;
  }
  if (prev === src) return false;
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, src);
  log('info', 'build:kernel', 'look page written', {dir, palette: palette?.length ?? 0, threeD});
  return true;
};
