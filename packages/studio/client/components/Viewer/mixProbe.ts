// A level probe of the page's mix, for checks that compare what the viewer plays with what the
// export renders: `window.__studioMixProbe({seconds})` renders the shown mix plan from the start
// of the timeline through the page's own graph (mixGraph.ts) in an OfflineAudioContext, with the
// voiceover fetched from the server instead of the video element, and measures the result.
// Nothing is played and the video element is not involved.
import {PCM_MAX_FRAMES} from '../../../shared/mixPlan';
import {currentPlan} from '../../audio';
import {audioApi} from '../../audioApi';
import {clog} from '../../log';
import {useStudio} from '../../store';
import {RATE, pageLatency, pcmLoader, toBuffer} from './clipPlayer';
import {MixGraph} from './mixGraph';
import duckWorkletUrl from './duck.worklet.ts?worker&url';

export type ProbeResult = {frames: number; rmsDb: number; peakDb: number; limitedDb: number};

/** The longest stretch one probe renders (s). */
export const PROBE_MAX_S = 120;

/** RMS and peak of both channels over `frames` frames from `from`, in dBFS (−Infinity for silence). */
export const levelsOf = (channels: Float32Array[], from: number, frames: number): {rmsDb: number; peakDb: number} => {
  let sum = 0;
  let peak = 0;
  let n = 0;
  for (const ch of channels) {
    const end = Math.min(ch.length, from + frames);
    for (let i = from; i < end; i++) {
      const v = ch[i];
      sum += v * v;
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
      n++;
    }
  }
  const rms = n ? Math.sqrt(sum / n) : 0;
  const db = (x: number) => (x > 0 ? 20 * Math.log10(x) : -Infinity);
  return {rmsDb: db(rms), peakDb: db(peak)};
};

const fetchVoice = async (ctx: BaseAudioContext, projectId: string, frames: number): Promise<AudioBuffer | null> => {
  const parts: {channels: number; data: Float32Array; frames: number}[] = [];
  for (let from = 0; from < frames; from += PCM_MAX_FRAMES) {
    const block = await audioApi.pcm(audioApi.pcmUrl(projectId, 'voice', null, from, Math.min(PCM_MAX_FRAMES, frames - from)));
    parts.push(block);
    if (block.frames < Math.min(PCM_MAX_FRAMES, frames - from)) break;
  }
  if (!parts.length) return null;
  const channels = parts[0].channels;
  const total = parts.reduce((n, p) => n + p.frames, 0);
  const data = new Float32Array(total * channels);
  let at = 0;
  for (const p of parts) {
    data.set(p.data.subarray(0, p.frames * channels), at);
    at += p.frames * channels;
  }
  return toBuffer(ctx, channels, total, data);
};

/** Renders the first `seconds` of the shown mix through the page's graph and measures it. */
export const probeMix = async ({seconds = 30}: {seconds?: number} = {}): Promise<ProbeResult> => {
  const t0 = performance.now();
  const view = useStudio.getState().view;
  const plan = currentPlan();
  if (!view || !plan) throw new Error('no project with a mix is open');
  const span = Math.max(1, Math.min(PROBE_MAX_S, seconds, plan.end / RATE || seconds));
  const frames = Math.round(span * RATE);
  // Room before timeline frame 0 for the strips that start early, and after the span for the
  // stages that make the output late.
  const lead = Math.max(0, ...plan.backgrounds.map((s) => s.latency));
  const pre = Math.ceil(lead / 128) * 128 + 128;
  const late = pageLatency(plan);
  const ctx = new OfflineAudioContext({numberOfChannels: 2, length: pre + late + frames, sampleRate: RATE});
  const voice = view.project.audio ? await fetchVoice(ctx, view.project.id, frames) : null;
  const src = ctx.createBufferSource();
  if (voice) src.buffer = voice;
  const graph = new MixGraph(ctx, src, {duckUrl: duckWorkletUrl, load: pcmLoader(ctx, view.project.id), live: false, destination: ctx.destination});
  try {
    graph.setPlan(plan);
    await graph.whenReady();
    const clock = {anchor: pre / RATE, offsetSec: 0};
    await graph.scheduleAll(clock, -lead, frames);
    src.start(pre / RATE);
    const out = await ctx.startRendering();
    const {rmsDb, peakDb} = levelsOf([out.getChannelData(0), out.getChannelData(1)], pre + late, frames);
    const result = {frames, rmsDb, peakDb, limitedDb: graph.limiterReductionDb()};
    clog('info', 'mixer', 'mix probe rendered', {projectId: view.project.id, ...result, ms: Math.round(performance.now() - t0)});
    return result;
  } finally {
    graph.destroy();
  }
};

declare global {
  interface Window {
    __studioMixProbe?: (opts?: {seconds?: number}) => Promise<ProbeResult>;
  }
}

/** Puts the probe on `window` for checks run against the page. */
export const installMixProbe = (): void => {
  if (typeof window === 'undefined' || window.__studioMixProbe) return;
  window.__studioMixProbe = (opts) =>
    probeMix(opts).catch((e) => {
      clog('error', 'mixer', 'mix probe failed', {opts}, e);
      throw e;
    });
};
