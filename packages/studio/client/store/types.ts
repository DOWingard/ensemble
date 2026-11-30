// Shapes of the client store: the state every slice sees, the slice pattern, and the state types
// several slices and components share.
import type {StateCreator} from 'zustand';
import type {AssetKey, ChatMessage, ProjectMode, ProjectVisuals, Ref, SceneId, StoryProblem} from '../../shared/types';
import type {ChannelSlice} from './channel';
import type {ChatSlice} from './chat';
import type {DialogSlice} from './dialogs';
import type {EditSlice} from './edits';
import type {EpisodesSlice} from './episodes';
import type {FoldersSlice} from './folders';
import type {MasteringSlice} from './mastering';
import type {ProjectSlice} from './project';
import type {ProjectAssetSlice} from './projectAssets';
import type {PromoSlice} from './promo';
import type {ReviewSlice} from './review';
import type {RevoiceSlice} from './revoice';
import type {SelectionSlice} from './selection';
import type {SoundSlice} from './sound';
import type {TabSlice} from './tabs';
import type {ToastSlice} from './toasts';
import type {VerseSlice} from './verse';

export type {Overlay} from './dialogs';

/**
 * One slice of the store: a file under client/store/ that holds a part of the state with the
 * actions that write it. A slice reads and calls the rest of the store through `get()`.
 */
export type Slice<T> = StateCreator<StudioState, [], [], T>;

/** The whole store: one term per slice, in the order the slices are composed. */
export type StudioState = ProjectSlice &
  DialogSlice &
  ReviewSlice &
  TabSlice &
  SelectionSlice &
  PromoSlice &
  ProjectAssetSlice &
  ChatSlice &
  EditSlice &
  ToastSlice &
  VerseSlice &
  EpisodesSlice &
  MasteringSlice &
  SoundSlice &
  RevoiceSlice &
  ChannelSlice &
  FoldersSlice;

/** The top-bar tabs: the long-form editor, what the project made, the audio channels with the
 * master bus, and what the channel's videos share. */
export type StudioTab = 'studio' | 'assets' | 'mastering' | 'verse';

export type Tool = 'pointer' | 'lasso';
export type Toast = {id: number; level: 'info' | 'warn' | 'error'; text: string; action?: {label: string; kind: 'reveal' | 'reveal-export'; path: string; projectId?: string}};

/** An open comment overlay: what it points at and where (viewport px) to anchor it. `design` marks
 * a comment on a scene's design during the treatment review (it goes to the director as text that
 * names the design file, since the scene has no code yet). */
export type CommentDraft = {ref: Ref; anchor: {x: number; y: number}; design?: {sceneId: SceneId; title: string}};

/** Outcome of a treatment/design edit: problems are the server's validation findings (422). */
export type PatchResult = {ok: true} | {ok: false; message: string; problems: StoryProblem[]};
export type StoryTarget = {kind: 'treatment'} | {kind: 'design'; sceneId: SceneId};
/** Edits to a design that the server refused only because of problems elsewhere in the file: kept
 * in the browser (`doc` is the whole edited file) until a later edit makes the design valid. */
export type DesignDraft = {doc: Record<string, unknown>; problems: StoryProblem[]; base: unknown};

/** The asset shown in the Assets tab. `frame` asks the viewer to seek there (a chat ref click);
 * `n` changes on every request so repeating the same jump still seeks. */
export type AssetSel = AssetKey & {frame?: number; n: number};

export type NewProjectForm = {
  name: string;
  brief: string;
  mode: ProjectMode;
  /** What the math stack's storytelling scenes draw; left out when the channel does not use
   * that stack or the project is quantitative, and the server then sets none. */
  visuals?: ProjectVisuals;
  audio: File;
  /** Have a sound designer add background sound effects during the build; off when left out. */
  fillAudioFx?: boolean;
};

export type ChatState = {sessionId: string | null; messages: ChatMessage[]; busy: boolean; queue: number; loaded: boolean};

export type ToastOpts = {
  /** Keep until dismissed (progress notices that the caller dismisses itself). */
  sticky?: boolean;
  /** Override the auto-dismiss delay in milliseconds. */
  ttlMs?: number;
};

/**
 * Why the open project is being left; the unsaved overlay words its question with it. Another
 * part of the application that can make the project be left adds its reason by declaration
 * merging and supplies the wording:
 *
 *     declare module './types' { interface LeaveReasons { export: true } }
 */
export interface LeaveReasons {
  new: true;
  open: true;
  close: true;
  quit: true;
  handoff: true;
}
export type LeaveReason = keyof LeaveReasons;
