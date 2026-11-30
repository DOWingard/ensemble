// Frame captures for comments on promo assets (Assets tab): the frame the user pointed at, with the
// point marked or the region outlined, from the fresh render when there is one (exact pixels, no
// browser) or else a still of the current source.
import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import {ASSET_FORMAT, type Ref} from '../../shared/types';
import {log, traceId} from '../log';
import {grabFrame} from '../media';
import {fileUrl, projectDir} from '../projects/store';
import {readFormat} from '../render/queue';
import {markerSvg, stamp, type Mark} from '../render/stills';
import {currentKey, latestRender, renderPromoStill} from './render';

const CAPTURES = '.studio/captures';

export const captureAssetRef = async (projectId: string, ref: Extract<Ref, {kind: 'asset-point' | 'asset-region'}>): Promise<{path: string; url: string}> => {
  const trace = traceId('asset-capture');
  const t0 = performance.now();
  const dir = projectDir(projectId);
  const a = ref.asset;
  const {width, height} = ASSET_FORMAT[a.kind];
  const frame = a.kind === 'thumbnail' ? 0 : Math.max(0, Math.round(ref.frame));
  fs.mkdirSync(path.join(dir, CAPTURES), {recursive: true});

  let source: string | null = null;
  let temp: string | null = null;
  let from: 'render' | 'still' = 'render';
  const latest = latestRender(dir, a);
  const key = latest ? await currentKey(projectId, a) : null;
  if (latest && key?.startsWith(latest.key8)) {
    try {
      if (a.kind === 'thumbnail' && latest.master) source = path.join(dir, latest.master);
      else if (a.kind === 'short') {
        temp = path.join(dir, CAPTURES, `.tmp-${process.pid}-${randomBytes(4).toString('hex')}-${a.id}-f${frame}.png`);
        await grabFrame(path.join(dir, latest.main), frame, readFormat(dir).fps, temp);
        source = temp;
      }
    } catch (e) {
      log('warn', 'promo.capture', 'frame from the render failed; rendering a still instead', {trace, projectId, asset: a.id, frame}, e);
      source = null;
    }
  }
  if (!source) {
    from = 'still';
    source = await renderPromoStill(projectId, a, frame);
  }
  try {
    const img = sharp(source);
    const meta = await img.metadata();
    const mark: Mark = ref.kind === 'asset-point' ? {kind: 'point', x: ref.x, y: ref.y} : {kind: 'region', polygon: ref.polygon};
    const svg = markerSvg(mark, width, height, meta.width ?? width, meta.height ?? height);
    const name = `${stamp()}-${a.id}-f${frame}-${randomBytes(3).toString('hex')}.png`;
    const out = path.join(dir, CAPTURES, name);
    await img.composite([{input: Buffer.from(svg), top: 0, left: 0}]).png().toFile(out);
    log('info', 'promo.capture', 'asset capture written', {trace, projectId, asset: a.id, kind: ref.kind, frame, from, ms: Math.round(performance.now() - t0)});
    return {path: out, url: fileUrl(projectId, `${CAPTURES}/${name}`)};
  } catch (e) {
    log('error', 'promo.capture', 'drawing the asset capture failed', {trace, projectId, asset: a.id, frame, from}, e);
    throw e;
  } finally {
    if (temp) fs.rmSync(temp, {force: true});
  }
};
