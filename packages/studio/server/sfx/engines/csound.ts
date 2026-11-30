// The Csound engine. Its WebAssembly build is meant to render offline in a page of the render
// browser, but that has not been shown to work from the pinned files, so this build registers the
// engine as unavailable with the reason, and every render is refused.
import type {SfxEngineInfo} from '../../../shared/sound';
import type {Engine, RawRender} from './index';
import {SfxError} from './sandbox';

export const CSOUND_UNAVAILABLE = 'Csound cannot render offline in this build';

export const createCsoundEngine = (): Engine => ({
  id: 'csound',
  info: async (): Promise<SfxEngineInfo> => ({id: 'csound', available: false, reason: CSOUND_UNAVAILABLE, installable: false}),
  render: async (): Promise<RawRender> => {
    throw new SfxError('engine-unavailable', CSOUND_UNAVAILABLE, {engine: 'csound', reason: CSOUND_UNAVAILABLE, installable: false});
  },
});
