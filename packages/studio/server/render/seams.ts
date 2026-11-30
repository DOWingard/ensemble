// Seams: the last frame of one scene beside the first frame of the scene that cuts in from it,
// plus a map of every pixel that differs across the cut. Agents judging continuity from two
// side-by-side pictures miss small shifts (an object a few px off, a line ending elsewhere); the
// difference map makes them obvious and the changed share gives a number to rank seams by.
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import {SCENE_ID_RE, type SceneId} from '../../shared/types';
import {log, traceId} from '../log';
import {fileUrl, projectDir} from '../projects/store';
import {readFormat} from './queue';
import {renderShots, sceneBeatFrames} from './shots';

/** `fromFrame` defaults to the last frame of `from` (the frame the cut leaves). */
export type SeamPair = {from: SceneId; to: SceneId; fromFrame?: number};
export type SeamResult = {from: SceneId; to: SceneId; fromFrame: number; path: string; url: string; changedPct: number} | {from: SceneId; to: SceneId; error: string};

const HALF_W = 960;
/** A pixel counts as changed when one channel differs by more than this (0–255); anti-aliasing
 * and the faint idle motion of living things stay below it. */
const CHANGE_THRESHOLD = 40;
const stillsDir = (dir: string) => path.join(dir, '.studio/stills');

const escapeXml = (s: string) => s.replace(/[<>&"']/g, (c) => ({'<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;'})[c]!);

/** Difference map over the incoming frame: the frame dimmed to grey, changed pixels in magenta. */
const diffMap = (a: Buffer, b: Buffer, w: number, h: number) => {
  const outBuf = Buffer.alloc(w * h * 3);
  let changed = 0;
  for (let i = 0, n = w * h; i < n; i++) {
    const o = i * 3;
    const d = Math.max(Math.abs(a[o] - b[o]), Math.abs(a[o + 1] - b[o + 1]), Math.abs(a[o + 2] - b[o + 2]));
    if (d > CHANGE_THRESHOLD) {
      changed++;
      outBuf[o] = 255;
      outBuf[o + 1] = 0;
      outBuf[o + 2] = 255;
    } else {
      const g = Math.round((0.299 * b[o] + 0.587 * b[o + 1] + 0.114 * b[o + 2]) * 0.35);
      outBuf[o] = outBuf[o + 1] = outBuf[o + 2] = g;
    }
  }
  return {map: outBuf, changedPct: Math.round((changed / (w * h)) * 1000) / 10};
};

/** Renders each pair from draft shots of the two frames it compares: both scenes of a seam are
 * drawn the same way, so what differs across the cut is what the code makes differ. The shots are
 * cached by scene content, so a seam whose scenes did not change costs only its picture. A pair
 * that cannot render is reported with an error (logged) instead of failing the others. */
export const renderSeams = async (projectId: string, pairs: SeamPair[], name = 'seam'): Promise<SeamResult[]> => {
  const trace = traceId('seam');
  const t0 = performance.now();
  const dir = projectDir(projectId);
  const exists = (id: string) => SCENE_ID_RE.test(id) && fs.existsSync(path.join(dir, 'scenes', `${id}.tsx`));
  const results = new Map<number, SeamResult>();
  const valid: {i: number; pair: SeamPair}[] = [];
  pairs.forEach((pair, i) => {
    if (exists(pair.from) && exists(pair.to)) valid.push({i, pair});
    else results.set(i, {from: pair.from, to: pair.to, error: `scene file missing (${[pair.from, pair.to].filter((x) => !exists(x)).join(', ')})`});
  });
  if (valid.length < pairs.length) log('warn', 'render.seam', 'some seams skipped (scene file missing)', {trace, projectId, skipped: pairs.length - valid.length});
  const ordered = () => [...results.entries()].sort((a, b) => a[0] - b[0]).map(([, r]) => r);
  if (!valid.length) return ordered();

  const fmt = readFormat(dir);
  const halfH = Math.round((HALF_W * fmt.height) / fmt.width);
  fs.mkdirSync(stillsDir(dir), {recursive: true});
  const stamp = Date.now().toString(36);

  // The frame a cut leaves is the last one of the outgoing scene's beat (its tail handle is not shown).
  const lengths = await sceneBeatFrames(projectId, valid.map((v) => v.pair.from));
  const planned: {i: number; pair: SeamPair; fromFrame: number}[] = [];
  for (const {i, pair} of valid) {
    const beat = lengths.get(pair.from);
    if (beat === undefined) {
      log('warn', 'render.seam', 'the outgoing scene has no length on the timeline; seam reported without an image', {trace, projectId, from: pair.from, to: pair.to});
      results.set(i, {from: pair.from, to: pair.to, error: `the length of ${pair.from} is unknown (its header names no beat of the recording)`});
      continue;
    }
    planned.push({i, pair, fromFrame: Math.min(Math.max(0, pair.fromFrame ?? beat - 1), beat - 1)});
  }
  const shots = await renderShots(
    projectId,
    planned.flatMap((p) => [
      {sceneId: p.pair.from, frame: p.fromFrame},
      {sceneId: p.pair.to, frame: 0},
    ]),
    {quality: 'draft'},
  );
  const raw = (file: string) => sharp(file).resize(fmt.width, fmt.height).removeAlpha().raw().toBuffer();
  for (const [k, {i, pair, fromFrame}] of planned.entries()) {
    const [out0, in0] = [shots[2 * k], shots[2 * k + 1]];
    const failed = [out0, in0].find((x) => 'error' in x);
    if (failed && 'error' in failed) {
      log('warn', 'render.seam', 'seam failed; reporting it without an image', {trace, projectId, from: pair.from, to: pair.to, scene: failed.sceneId, error: failed.error.slice(0, 500)});
      results.set(i, {from: pair.from, to: pair.to, error: failed.error});
      continue;
    }
    try {
      const [a, b] = await Promise.all([raw((out0 as {path: string}).path), raw((in0 as {path: string}).path)]);
      const {map, changedPct} = diffMap(a, b, fmt.width, fmt.height);
      const half = (buf: Buffer) => sharp(buf, {raw: {width: fmt.width, height: fmt.height, channels: 3}}).resize(HALF_W, halfH).png().toBuffer();
      const width = HALF_W * 2;
      const height = halfH + Math.round((width * fmt.height) / fmt.width);
      const label = (x: number, y: number, t: string, color = '#F3F4F6') =>
        `<rect x="${x}" y="${y}" width="${t.length * 12 + 16}" height="34" fill="#000" fill-opacity="0.6"/><text x="${x + 8}" y="${y + 24}" font-family="monospace" font-size="20" fill="${color}">${escapeXml(t)}</text>`;
      const overlay = Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
          label(8, 8, `${pair.from} f${fromFrame} (out)`) +
          label(HALF_W + 8, 8, `${pair.to} f0 (in)`) +
          label(8, halfH + 8, `changed across the cut: ${changedPct}% (magenta)`, '#FF66FF') +
          `</svg>`,
      );
      const out = path.join(stillsDir(dir), `${name}-${pair.from}-${pair.to}-${stamp}.png`);
      await sharp({create: {width, height, channels: 3, background: '#000'}})
        .composite([
          {input: await half(a), left: 0, top: 0},
          {input: await half(b), left: HALF_W, top: 0},
          {input: await sharp(map, {raw: {width: fmt.width, height: fmt.height, channels: 3}}).resize(width).png().toBuffer(), left: 0, top: halfH},
          {input: overlay, left: 0, top: 0},
        ])
        .png()
        .toFile(out);
      results.set(i, {from: pair.from, to: pair.to, fromFrame, path: out, url: fileUrl(projectId, path.relative(dir, out).split(path.sep).join('/')), changedPct});
      log('debug', 'render.seam', 'seam rendered', {trace, projectId, from: pair.from, to: pair.to, fromFrame, changedPct});
    } catch (e) {
      log('warn', 'render.seam', 'seam picture could not be made; reporting it without an image', {trace, projectId, from: pair.from, to: pair.to}, e);
      results.set(i, {from: pair.from, to: pair.to, error: (e as Error).message});
    }
  }
  const all = ordered();
  log('info', 'render.seam', 'seams rendered', {trace, projectId, pairs: pairs.length, failed: all.filter((r) => 'error' in r).length, ms: Math.round(performance.now() - t0)});
  return all;
};
