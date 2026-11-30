// Replacing the voiceover of a project that already has scenes: a new recording arrives, the studio
// compares what is said with what was said, keeps every scene whose narration did not change and
// rebuilds only the others. These are the shapes the job reports while it runs and the labels the
// page shows for them.

import type {Estimate} from './estimate';
import type {SceneId} from './types';

/** The stable id of a Rekord project: what links a Studio project to the recording it was made from. */
export const REKORD_ID_RE = /^rk-[0-9a-f]{16}$/;

export type RevoiceStage = 'prepare' | 'transcribe' | 'diff' | 'align' | 'plan' | 'design' | 'generate' | 'check' | 'audit' | 'finalize';

/** kept: same words at the same place. retimed: same words, the beat moved or changed length.
 * changed: the narration itself differs, so the scene is made again. */
export type BeatVerdict = 'kept' | 'retimed' | 'changed';

/**
 * One difference between the old and the new narration of a beat. `hard` differences count in
 * full, `function` and `variant` ones lightly; the other classes are what transcription varies by
 * itself and weigh nothing (`numeral`: the same number written another way; `vetoed`: the audio
 * around the difference did not change, so the words did not either). `unsure`: a counted
 * difference the transcription gave low odds, so it may be a mishearing.
 */
export type RevoiceEdit = {cls: 'hard' | 'function' | 'variant' | 'join' | 'numeral' | 'stutter' | 'edge' | 'vetoed'; old: string; new: string; weight: number; unsure: boolean};

export type RevoiceBeat = {
  beat: number;
  sceneId: SceneId;
  title: string;
  verdict: BeatVerdict;
  /** Summed weight of the hard and of the light differences. */
  hard: number;
  light: number;
  /** The beat moved as a whole; `shiftFrames` is by how much (null when it did not move rigidly). */
  rigid: boolean;
  shiftFrames: number | null;
  /** Narration before and after (equal unless the beat changed). */
  before: string;
  after: string;
  edits: RevoiceEdit[];
};

/**
 * The question a replacement stops at. `scene`: the 1-based scene it is about (a passage that was
 * inserted, or the place the structure broke). `reason` and `matchRate`: structure only.
 * `estimate`: null when rebuilding only the changed scenes is not possible.
 */
export type RevoiceAsk = {kind: 'confirm' | 'many' | 'inserted' | 'structure'; scene?: number; passage?: string; reason?: 'empty' | 'align'; matchRate?: number; estimate: Estimate | null};

/** analysing: nothing of the project has changed yet. asking: waiting for the creator's answer.
 * swapped: the new voiceover is in place. agents: the changed scenes are being made again. */
export type RevoicePhase = 'analysing' | 'asking' | 'swapped' | 'agents' | 'done' | 'failed';

export type RevoiceView = {
  /** Job id; also the trace id of its log lines. */
  id: string;
  phase: RevoicePhase;
  stage: RevoiceStage;
  outcome: 'same' | 'retimed' | 'changed' | null;
  /** Empty until the comparison is done. */
  beats: RevoiceBeat[];
  changed: number;
  retimed: number;
  total: number;
  ask: RevoiceAsk | null;
  /** Per changed scene: which agent steps are finished (a retry resumes after them). */
  progress: Record<SceneId, {design?: boolean; write?: boolean}>;
  error?: string;
  /** True once the new voiceover is in place: Save keeps it, Discard returns to the previous one. */
  snapshot: boolean;
};

/** The job as stored in the project; the view plus what only the server needs. `entries`: the
 * history entries the job recorded. */
export type RevoiceState = RevoiceView & {export: string; rekordId: string; rekordName: string; startedAt: string; updatedAt: string; costUsd: number; entries: number[]};

export const REVOICE_STAGES: readonly {id: RevoiceStage; label: string}[] = [
  {id: 'prepare', label: 'Preparing the audio'},
  {id: 'transcribe', label: 'Transcribing the new voiceover'},
  {id: 'diff', label: 'Comparing with the previous voiceover'},
  {id: 'align', label: 'Aligning the narration'},
  {id: 'plan', label: 'Planning the changed scenes'},
  {id: 'design', label: 'Designing the changed scenes'},
  {id: 'generate', label: 'Writing the changed scenes'},
  {id: 'check', label: 'Checking the scenes'},
  {id: 'audit', label: 'Checking the seams'},
  {id: 'finalize', label: 'Finishing'},
];

/** Stages during which the editor stays usable: the voiceover is in place and scenes appear as
 * they finish. */
export const REVOICE_OPEN: readonly RevoiceStage[] = ['plan', 'design', 'generate', 'check', 'audit', 'finalize'];

/**
 * A Studio project a recording could be sent to as its new voiceover: one that was made from the
 * same Rekord project. `available` false: it cannot take one now; `reason` says why in words and
 * `code` names the case.
 */
export type RevoiceTarget = {id: string; name: string; available: boolean; reason?: string; code?: string; scenes: number; duration: number | null; updatedAt: string};
