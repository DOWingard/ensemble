// Generated sound effects' part of the store: the request that starts or stops the sound stage of
// the open project while it is on its way. The stage's own progress arrives with the build state
// (project.build.sound), so it is not kept here.
import type {Slice} from './types';

export type SoundRequest = 'start' | 'stop';

export type SoundSlice = {
  /** A request to start or stop the sound stage is on its way; null when none is. */
  soundRequest: SoundRequest | null;
  setSoundRequest(r: SoundRequest | null): void;
};

export const createSoundSlice: Slice<SoundSlice> = (set) => ({
  soundRequest: null,
  setSoundRequest: (soundRequest) => set({soundRequest}),
});
