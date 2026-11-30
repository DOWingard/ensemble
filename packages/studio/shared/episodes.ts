// The episodes of a Channelverse: every video the profile exported, kept beside the entries it
// was made with. One episode per video project, under <Channelverse>/episodes/<project id>/: the
// video, a poster frame, the stage play's script when the video was made from one, and a record
// that says what the episode is and which Channelverse entries the video uses.
//
// An episode is a copy: it does not depend on the export staying where it was written, nor on
// the project it came from still existing.
import type {StackId} from './stacks';
import type {CastKind} from './types';
import type {VerseForm, VerseStatus} from './verse';

/** The folder of the episodes inside a Channelverse folder. */
export const EPISODES_DIR = 'episodes';

/**
 * A Channelverse entry the exported video uses, as it was when the video was exported: enough to
 * show it when the entry has since left the Channelverse. `version`: the content hash of the
 * entry's files in the project at export. `origin`: taken from the Channelverse by the build, or
 * made by this video and given to it by a Save.
 */
export type EpisodeLink = {
  id: string;
  category: string;
  stack: StackId;
  form: VerseForm;
  kind?: CastKind;
  description: string;
  version: string;
  origin: 'taken' | 'given';
};

/** episode.json. File names are relative to the episode's folder. */
export type EpisodeRecord = {
  version: 1;
  projectId: string;
  title: string;
  exportedAt: string;
  /** Where the export itself was written (the user's copy; it may have moved since). */
  exportPath: string;
  video: {file: string; bytes: number; duration: number; width: number; height: number; fps: number};
  /** The poster frame; null when none could be taken. */
  poster: string | null;
  links: EpisodeLink[];
  /** The stage play the video was made from; null for a video made from an ordinary script.
   * `script`: the file that holds the play's text, null when the text did not come with it. */
  play: {title: string | null; script: string | null} | null;
};

/** A link as the tab shows it: whether the Channelverse still holds the entry, and its state. */
export type EpisodeLinkView = EpisodeLink & {present: boolean; status: VerseStatus | null};

/** An episode as the Episodes tab shows it. `file`: the video's absolute path. */
export type EpisodeView = {
  id: string;
  title: string;
  exportedAt: string;
  exportPath: string;
  file: string;
  bytes: number;
  duration: number;
  width: number;
  height: number;
  fps: number;
  videoUrl: string;
  posterUrl: string | null;
  links: EpisodeLinkView[];
  play: {title: string | null; script: boolean} | null;
  /** False once the project the episode was exported from has been deleted. */
  projectExists: boolean;
};

/** One episode opened: its view and the play's script, when it has one. */
export type EpisodeDetail = {episode: EpisodeView; script: string | null};
