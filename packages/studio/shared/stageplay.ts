// A stage play as Scribe hands it on: the timed play a voiceover was voiced from (Scribe's
// stageJson plus the voice each character was given). Rekord carries it with its export, and
// Studio keeps it beside a project as stageplay.json, so the build can stage what the play says
// and add its characters to the Channelverse. The script the play was written as travels with it
// and is kept as stageplay.md; no build reads it, the video's episode shows it.
import type {VerseVoice} from './verse';

/** The key two spellings of one name share: decomposed, without combining marks, lower case,
 * letters and digits only. A play's `@Name` and a Channelverse entry's id are the same character
 * when their keys are equal; Scribe matches with the same rule. */
export const nameKey = (name: string): string =>
  String(name ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');

export const STAGEPLAY_FORMAT = 'ensemble-stageplay';
export const STAGEPLAY_VERSION = 1;
/** A play larger than this (as JSON) is refused. */
export const STAGEPLAY_MAX_BYTES = 4 * 1024 * 1024;
/** The script a play was written as (its text, as UTF-8) is refused when larger than this. */
export const STAGEPLAY_TEXT_MAX_BYTES = 1024 * 1024;

/** A Fish Audio voice as Scribe links it to a character. */
export type StageVoice = VerseVoice;

export type StageCast = {name: string; key: string; description: string; lines: number};
/** What a direction is about; null for plain business. */
export type StageCueCategory = null | 'lights' | 'sound' | 'music' | 'projection' | 'set';
export type StageLine = {kind: 'line'; id: string; text: string; voice: string; cut: boolean; overlapAt: number | null; start: number; end: number};
export type StageDirection = {
  kind: 'direction';
  id: string;
  category: StageCueCategory;
  text: string;
  timing: string | null;
  duration: number | null;
  /** Character names as the play writes them. */
  enters: string[];
  exits: string[];
  refs: string[];
  start: number;
  end: number;
};
export type StageSpeech = {kind: 'speech'; id: string; character: string; key: string; wryly: string | null; refs: string[]; group: string | null; start: number; end: number; parts: (StageLine | StageDirection)[]};
export type StageTransition = {kind: 'transition'; id: string; name: string; duration: number; start: number; end: number};
export type StageEvent = StageSpeech | StageDirection | StageTransition;
export type StageScene = {
  id: string;
  act: string | null;
  label: string;
  title: string | null;
  setting: string | null;
  atRise: string | null;
  time: string | null;
  onStageAtRise: string[];
  start: number;
  end: number;
  events: StageEvent[];
};

/** Times are seconds on the timeline the voices were generated on. */
export type StagePlay = {
  format: typeof STAGEPLAY_FORMAT;
  version: typeof STAGEPLAY_VERSION;
  title: string | null;
  subtitle: string | null;
  by: string | null;
  place: string | null;
  time: string | null;
  cast: StageCast[];
  acts: {label: string; title: string | null}[];
  scenes: StageScene[];
  duration: number;
  /** By cast key. */
  voices?: Record<string, StageVoice>;
};
