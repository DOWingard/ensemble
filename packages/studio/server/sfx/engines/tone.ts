// The Tone.js engine: the agent's code is the body of an async function run inside Tone.Offline in
// a page of the render browser, with Math.random seeded before Tone loads, so the same job renders
// the same samples on the same installation.
import type {SfxEngineInfo} from '../../../shared/sound';
import type {Engine, EngineJob, RawRender} from './index';
import {TONE_VERSION, browserTrouble, pageDeps, runInPage, stopPageHost} from './pageHost';

const WALL_MS = 60_000;

/** "chrome <version>" from the page's user agent, or "" when it does not say. */
const chromeOf = (userAgent: string) => {
  const m = /(?:HeadlessChrome|Chrome|Chromium)\/([\d.]+)/.exec(userAgent);
  return m ? `chrome ${m[1]}` : '';
};

export const createToneEngine = (o: {wallMs?: number} = {}): Engine => {
  const wallMs = o.wallMs ?? WALL_MS;
  let chrome = '';
  const version = () => [`tone ${TONE_VERSION ?? '?'}`, chrome].filter(Boolean).join(' ');
  return {
    id: 'tone',
    info: async (): Promise<SfxEngineInfo> => {
      if (!TONE_VERSION || !pageDeps.toneFile()) return {id: 'tone', available: false, reason: 'Tone.js is missing from this installation', installable: false};
      const trouble = browserTrouble();
      if (trouble) return {id: 'tone', available: false, reason: trouble, installable: false};
      return {id: 'tone', available: true, version: version(), sandbox: 'page'};
    },
    render: async (job: EngineJob): Promise<RawRender> => {
      const run = await runInPage({engine: 'tone', code: job.code, durationSec: job.durationSec, channels: job.channels, seed: job.seed}, {wallMs, signal: job.signal});
      chrome = chromeOf(run.userAgent) || chrome;
      return {pcm: run.pcm, frames: run.frames, channels: run.channels, engineVersion: version(), sandbox: 'page', log: ''};
    },
    stop: stopPageHost,
  };
};
