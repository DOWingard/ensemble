// What the sound tools reach outside their own modules, gathered in one object so a test can put
// stand-ins in its place: the project's audio (the audio ops, the only writer of the mix and the
// sample store), reading stored WAV files block by block, the project, its folder and voice timings,
// the clock, and the folder engine jobs are made in.
import os from 'node:os';
import * as audioOps from '../audio/ops';
import {readFrames, readWavInfo} from '../audio/wav';
import {loadProject, projectDir, readTimings} from '../projects/store';

export const sfxDeps = {
  audio: {
    readMix: audioOps.readMix,
    applyMixOps: audioOps.applyMixOps,
    addChannel: audioOps.addChannel,
    placeClip: audioOps.placeClip,
    updateClip: audioOps.updateClip,
    removeClip: audioOps.removeClip,
    listAudio: audioOps.listAudio,
    getSample: audioOps.getSample,
    sampleFile: audioOps.sampleFile,
    scratchFile: audioOps.scratchFile,
    dropScratch: audioOps.dropScratch,
    importSample: audioOps.importSample,
    updateSampleMeta: audioOps.updateSampleMeta,
    deleteSample: audioOps.deleteSample,
  },
  /** Stored-audio WAV reading: the header, then frames from any position (never the whole file). */
  wav: {info: readWavInfo, frames: readFrames},
  loadProject,
  projectDir,
  readTimings,
  now: () => Date.now(),
  /** Where engine job folders are made; a test points it at a private folder. */
  tmpRoot: () => os.tmpdir(),
};

export type SfxDeps = typeof sfxDeps;
export type SfxAudio = SfxDeps['audio'];
