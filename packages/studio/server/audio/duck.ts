// The voiceover's block-peak envelope: what the timeline draws the duck curve from. It is the
// ducker's detector input (shared/ducker.ts) at block resolution, taken from the voiceover as
// recorded, before its effects and its fader, which is also what keys the ducker in the mix.
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {A1EnvelopeResponse} from '../../shared/types';
import {log} from '../log';
import {atomically} from '../media';
import {projectDir} from '../projects/store';
import {PCM_RATE, PcmReader} from './pcm';

const BLOCK = 8192;
/** Envelope block: 5 ms. */
const ENV_RATE = 200;
const ENV_BLOCK = PCM_RATE / ENV_RATE;

type EnvCache = A1EnvelopeResponse & {mtimeMs: number; size: number};

/** Encodes a block peak as −0.5 dB steps below full scale (255 = silence). */
const toByte = (peak: number) => (peak > 0 ? Math.min(255, Math.max(0, Math.round(-40 * Math.log10(peak)))) : 255);

/**
 * The voiceover's peak per 5 ms block (mean of its channels, before its fader): the ducker's
 * detector input at block resolution, cached in the project's `.studio/`.
 */
export const a1Envelope = async (projectId: string, voiceAbs: string): Promise<A1EnvelopeResponse> => {
  const st = await fsp.stat(voiceAbs);
  const cacheFile = path.join(projectDir(projectId), '.studio', 'a1-envelope.json');
  try {
    const c = JSON.parse(await fsp.readFile(cacheFile, 'utf8')) as EnvCache;
    if (c.mtimeMs === st.mtimeMs && c.size === st.size && c.rate === ENV_RATE && typeof c.data === 'string') return {rate: c.rate, data: c.data};
    log('debug', 'audio.envelope', 'voiceover envelope cache stale', {projectId});
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'audio.envelope', 'unreadable voiceover envelope cache; recomputing', {projectId}, e);
  }
  const t0 = performance.now();
  const reader = new PcmReader(voiceAbs, null, 'audio.envelope');
  const bytes: number[] = [];
  let inBlock = 0;
  let peak = 0;
  try {
    for (;;) {
      const f = await reader.read(BLOCK);
      if (!f.length) break;
      for (let i = 0; i < f.length; i += 2) {
        const x = 0.5 * (f[i] + f[i + 1]);
        const a = x < 0 ? -x : x;
        if (a > peak) peak = a;
        if (++inBlock === ENV_BLOCK) {
          bytes.push(toByte(peak));
          inBlock = 0;
          peak = 0;
        }
      }
    }
    await reader.close();
  } catch (e) {
    reader.kill();
    log('error', 'audio.envelope', 'could not decode the voiceover for its envelope', {projectId, file: path.basename(voiceAbs)}, e);
    throw e;
  }
  if (inBlock > 0) bytes.push(toByte(peak));
  const res: A1EnvelopeResponse = {rate: ENV_RATE, data: Buffer.from(Uint8Array.from(bytes)).toString('base64')};
  try {
    await atomically(cacheFile, (tmp) => fsp.writeFile(tmp, JSON.stringify({...res, mtimeMs: st.mtimeMs, size: st.size} satisfies EnvCache)));
  } catch (e) {
    log('warn', 'audio.envelope', 'could not cache the voiceover envelope; serving uncached', {projectId}, e);
  }
  log('info', 'audio.envelope', 'voiceover envelope computed', {projectId, blocks: bytes.length, ms: Math.round(performance.now() - t0)});
  return res;
};
