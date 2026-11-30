// The Mastering tab's part of the store: the last measurement of the whole mix (rendered by the
// server as the export renders it, then measured: loudness, peak and how much the safety limiter
// reduced).
import type {MixStats} from '../../shared/audioMix';
import {audioApi} from '../audioApi';
import {clog} from '../log';
import {errMsg} from './helpers';
import type {Slice} from './types';

export type MixMeasure = {projectId: string; state: 'running' | 'done' | 'failed'; stats: MixStats | null; error: string | null};

export type MasteringSlice = {
  measure: MixMeasure | null;
  /** Sends the changes still on their way, then renders and measures the project's mix. */
  measureMix(): Promise<void>;
};

/** "−16.2 LUFS · peak −1.0 dB", with "Limited by 2.1 dB" when the limiter did more than 0.1 dB. */
export const measureText = (s: MixStats): string => {
  const db = (v: number) => v.toFixed(1).replace('-', '−');
  const parts = [s.lufs === null ? 'too quiet to measure' : `${db(s.lufs)} LUFS`, s.peakDb === null ? 'silent' : `peak ${db(s.peakDb)} dB`];
  if (s.limitedDb > 0.1) parts.push(`Limited by ${s.limitedDb.toFixed(1)} dB`);
  return parts.join(' · ');
};

export const createMasteringSlice: Slice<MasteringSlice> = (set, get) => {
  /** A measurement of a project that was closed meanwhile is not kept (nor left running). */
  const forget = (projectId: string) => {
    if (get().measure?.projectId !== projectId) return;
    set({measure: null});
    clog('info', 'mastering', 'measurement dropped: its project was closed', {projectId});
  };
  return {
    measure: null,
    measureMix: async () => {
      const view = get().view;
      if (!view) return;
      const projectId = view.project.id;
      if (get().measure?.projectId === projectId && get().measure?.state === 'running') return;
      set({measure: {projectId, state: 'running', stats: null, error: null}});
      const t0 = performance.now();
      clog('info', 'mastering', 'measuring the mix', {projectId});
      try {
        // Loaded here: the audio state reads this store when it starts.
        const {useAudio} = await import('../audio');
        await useAudio.getState().flush();
        const r = await audioApi.projectMix(projectId);
        if (get().view?.project.id !== projectId) return forget(projectId);
        const stats = r.mix?.stats ?? null;
        set({measure: {projectId, state: stats ? 'done' : 'failed', stats, error: stats ? null : 'the mix could not be measured'}});
        clog('info', 'mastering', 'mix measured', {projectId, stats, ms: Math.round(performance.now() - t0)});
      } catch (e) {
        clog('warn', 'mastering', 'measuring the mix failed', {projectId, ms: Math.round(performance.now() - t0)}, e);
        if (get().view?.project.id === projectId) set({measure: {projectId, state: 'failed', stats: null, error: errMsg(e)}});
        else forget(projectId);
      }
    },
  };
};
