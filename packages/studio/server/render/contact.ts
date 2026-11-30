// Contact sheets: several frames of several scenes tiled into PNGs (one row per scene, labelled),
// from draft shots of ONE bundle of all requested scenes, so a whole cut can be judged at a glance
// by an agent without one webpack run per scene.
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import {SCENE_ID_RE, type SceneId} from '../../shared/types';
import {log, traceId} from '../log';
import {fileUrl, projectDir} from '../projects/store';
import {readFormat} from './queue';
import {renderShots, sceneBeatFrames} from './shots';

export type ContactRow = {sceneId: SceneId; frames: number[]; label?: string};
export type ContactSheet = {path: string; url: string; scenes: SceneId[]};

const THUMB_W = 480;
const LABEL_W = 150;
const GAP = 8;
const ROWS_PER_SHEET = 6;
const sheetsDir = (dir: string) => path.join(dir, '.studio/stills');

const escapeXml = (s: string) => s.replace(/[<>&"']/g, (c) => ({'<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;'})[c]!);

/** Renders the rows' frames and tiles them, ROWS_PER_SHEET scenes per sheet. Frames outside a
 * scene are clamped. A frame that fails to render becomes a grey tile (logged), not a failure. */
export const renderContactSheets = async (projectId: string, rows: ContactRow[], name = 'contact'): Promise<ContactSheet[]> => {
  const trace = traceId('contact');
  const t0 = performance.now();
  const dir = projectDir(projectId);
  const valid = rows.filter((r) => SCENE_ID_RE.test(r.sceneId) && fs.existsSync(path.join(dir, 'scenes', `${r.sceneId}.tsx`)) && r.frames.length);
  if (valid.length !== rows.length) log('warn', 'render.contact', 'some contact rows skipped (unknown scene or no frames)', {trace, projectId, skipped: rows.filter((r) => !valid.includes(r)).map((r) => r.sceneId)});
  if (!valid.length) throw new Error('no scenes to put on a contact sheet');
  const fmt = readFormat(dir);
  const thumbH = Math.round((THUMB_W * fmt.height) / fmt.width);
  const tiles = new Map<string, Buffer>(); // `${sceneId}:${i}` → png
  fs.mkdirSync(sheetsDir(dir), {recursive: true});

  // Draft shots, cached by scene content: frames a seam or an agent's still already rendered are
  // not rendered again, and every scene is mounted once for all of its tiles.
  const lengths = await sceneBeatFrames(projectId, valid.map((r) => r.sceneId));
  const wanted: {key: string; sceneId: SceneId; frame: number}[] = [];
  for (const row of valid) {
    const beat = lengths.get(row.sceneId);
    if (beat === undefined) {
      log('warn', 'render.contact', 'scene has no length on the timeline; its row stays empty', {trace, projectId, sceneId: row.sceneId});
      continue;
    }
    for (const [i, f] of row.frames.entries()) wanted.push({key: `${row.sceneId}:${i}`, sceneId: row.sceneId, frame: Math.min(Math.max(0, Math.round(f)), beat - 1)});
  }
  const shots = await renderShots(projectId, wanted.map((w) => ({sceneId: w.sceneId, frame: w.frame})), {quality: 'draft'});
  for (const [k, w] of wanted.entries()) {
    const shot = shots[k];
    if ('error' in shot) {
      log('warn', 'render.contact', 'contact frame failed; leaving a blank tile', {trace, projectId, sceneId: w.sceneId, frame: w.frame, error: shot.error.slice(0, 500)});
      continue;
    }
    try {
      tiles.set(w.key, await sharp(shot.path).resize(THUMB_W, thumbH).png().toBuffer());
    } catch (e) {
      log('warn', 'render.contact', 'contact tile could not be read; leaving a blank tile', {trace, projectId, sceneId: w.sceneId, frame: w.frame}, e);
    }
  }

  const cols = Math.max(...valid.map((r) => r.frames.length));
  const width = LABEL_W + cols * (THUMB_W + GAP) + GAP;
  const sheets: ContactSheet[] = [];
  const stamp = Date.now().toString(36);
  for (let s = 0; s * ROWS_PER_SHEET < valid.length; s++) {
    const chunk = valid.slice(s * ROWS_PER_SHEET, (s + 1) * ROWS_PER_SHEET);
    const height = chunk.length * (thumbH + GAP) + GAP;
    const composites: sharp.OverlayOptions[] = [];
    const labels: string[] = [];
    chunk.forEach((row, r) => {
      const y = GAP + r * (thumbH + GAP);
      labels.push(`<text x="12" y="${y + 34}" font-family="sans-serif" font-size="26" font-weight="700" fill="#F3F4F6">${escapeXml(row.sceneId)}</text>`);
      if (row.label) labels.push(`<text x="12" y="${y + 64}" font-family="sans-serif" font-size="16" fill="#B4BAC4">${escapeXml(row.label.slice(0, 18))}</text>`);
      row.frames.forEach((f, i) => {
        const x = LABEL_W + GAP + i * (THUMB_W + GAP);
        labels.push(`<text x="${x + 6}" y="${y + thumbH - 8}" font-family="monospace" font-size="16" fill="#F09A4E">f${Math.round(f)}</text>`);
        const tile = tiles.get(`${row.sceneId}:${i}`);
        if (tile) composites.push({input: tile, left: x, top: y});
      });
    });
    const overlay = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${labels.join('')}</svg>`);
    const out = path.join(sheetsDir(dir), `${name}-${stamp}-${s + 1}.png`);
    await sharp({create: {width, height, channels: 3, background: '#26282f'}})
      .composite([...composites, {input: overlay, left: 0, top: 0}])
      .png()
      .toFile(out);
    sheets.push({path: out, url: fileUrl(projectId, path.relative(dir, out).split(path.sep).join('/')), scenes: chunk.map((r) => r.sceneId)});
  }
  log('info', 'render.contact', 'contact sheets rendered', {trace, projectId, scenes: valid.length, sheets: sheets.length, tiles: tiles.size, ms: Math.round(performance.now() - t0)});
  return sheets;
};
