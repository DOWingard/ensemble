// Types shared by the server (server/), the browser client (client/) and the scene runtime
// (runtime/). Everything that crosses the HTTP/WebSocket boundary is defined here.

import type {AudioMix, MixStats} from './audioMix';
import type {EpisodeView} from './episodes';
import type {SceneFolders} from './folders';
import type {RevoiceView} from './revoice';
import {isSoundRef, soundRefSceneId, soundRefTag, type SoundProgress, type SoundRefs} from './sound';
import type {ChannelType, StackId, StoryLine} from './stacks';
import {isVerseRef, verseRefSceneId, verseRefTag, type KernelJobView, type ProjectAssetsView, type VerseOrigin, type VerseRefs, type VerseView} from './verse';

// The stack registry has one home; this re-export lets every consumer of the shared types reach it.
export * from './stacks';
// So does everything about the Channelverse.
export * from './verse';
export * from './episodes';

export type SceneId = string; // file basename in scenes/, matches SCENE_ID_RE
// Capitals after the first character: a Channelverse page is named after its entry, and a story
// entry's id is camelCase (m-oilLamp).
export const SCENE_ID_RE = /^[a-z0-9][a-zA-Z0-9-]{0,39}$/;
export const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

// ---------- voice timings (written by stack/scripts/voice-timings.mjs) ----------
/** The frame grid the timings are laid out on: the frame rate its integers were computed for and
 * the length of the whole video in frames. */
export type VoiceGrid = {fps: number; total: number};
/** `from`, `frames`: the beat's first frame and its length on the grid. */
export type Beat = {index: number; start: number; end: number; text: string; from?: number; frames?: number};
/** `frame`, `endFrame`: where the word starts and ends, in frames from the start of its beat. */
export type Word = {text: string; word: string; beat: number; start: number; end: number; matched: boolean; frame?: number; endFrame?: number};
export type VoiceTimings = {
  audio: {file: string; duration: number};
  /** The transcript the alignment was made from, and the model that produced it. */
  source?: {transcript: string; model: string};
  /** Present exactly when every beat has from/frames and every word has frame/endFrame. A beat
   * then keeps its frames when beats before it move; `start` and `end` (seconds) only say where
   * the words are in the audio. Absent, or for another frame rate: the frames follow from the seconds. */
  grid?: VoiceGrid;
  beats: Beat[];
  words: Word[];
};

// ---------- persisted project (projects/<id>/project.json, owned by the studio server) ----------
export type SceneMeta = {
  id: SceneId;
  /** Display name; mirrors the `// @scene title="…"` header of the scene file. */
  title: string;
  /** Narration beat the scene is timed to (index into timings.beats); mirrors the header. */
  beat: number;
  /** Project-relative path, always `scenes/<id>.tsx`. */
  file: string;
  /** The scene draws its own Frame(s); the runtime skips the default canvas Frame. */
  frameless?: boolean;
  /** Stack the scene is written against; mirrors the header. Stored only when it is not
   * DEFAULT_STACK, so absent means the default stack. */
  stack?: StackId;
  origin: 'build' | 'agent' | 'user';
  createdAt: string;
};

/** The scenes channel: one slot per narration beat, in beat order. */
export type TimelineSlot = {beat: number; sceneId: SceneId | null};

/** quantitative: charts, numbers and maths only, no review gate. auto: a director decides per scene
 * between the graphic and the mathematical register, designers develop every scene, and the build
 * waits for the creator to review the treatment and designs before any scene code is written. */
export type ProjectMode = 'quantitative' | 'auto';

/** How an auto project stages its graphic (storytelling) scenes: '2d' flat SVG, '3d' WebGL scenes
 * with depth, 'mixed' the director picks per scene. Mathematical scenes are unaffected: they use
 * whatever the maths needs, 3D included. Quantitative projects have none and are '2d'. */
export type ProjectVisuals = '2d' | '3d' | 'mixed';
export const PROJECT_VISUALS: readonly ProjectVisuals[] = ['2d', '3d', 'mixed'];
export const visualsOf = (p: {mode: ProjectMode; visuals?: ProjectVisuals}): ProjectVisuals => (p.mode === 'auto' ? (p.visuals ?? '2d') : '2d');

export type BuildStage =
  | 'queued'
  | 'prepare'
  | 'transcribe'
  | 'plan'
  | 'direct'
  | 'align'
  | 'design'
  | 'review'
  | 'cast'
  | 'generate'
  | 'check'
  | 'audit'
  | 'critic'
  | 'finalize'
  /** Comparing a new voiceover with the previous one (a voiceover replacement only). */
  | 'diff';
/** Progress of one scene writer during `generate` (auto mode lists every scene of the treatment). */
export type SceneJob = {sceneId: SceneId; status: 'pending' | 'writing' | 'done' | 'failed'};
export type BuildState = {
  /** 'review': an auto build paused after `design`; it resumes at `cast` once approved. */
  state: 'none' | 'running' | 'review' | 'done' | 'failed';
  stage?: BuildStage;
  /** One human-readable line for the build overlay, e.g. "Writing scenes 2/6". */
  detail?: string;
  progress?: {done: number; total: number};
  error?: string;
  startedAt?: string;
  finishedAt?: string;
  /** When the creator approved the treatment and designs (auto mode). While set and the build is
   * running, the build is past the gate: the editor stays usable and scenes appear as they finish. */
  approvedAt?: string;
  /** Per-scene writer status while scenes are being written. */
  sceneJobs?: SceneJob[];
  /** 'revoice': a voiceover replacement is what runs, not a build (its stages are the ones in
   * shared/revoice.ts). Absent for a build. */
  kind?: 'revoice';
  /** The stage that fills the video with sounds, which runs beside the build's own stages. */
  sound?: SoundProgress;
  /** A project voiced from a stage play: what the build's first step did in the Channelverse. */
  stageplay?: StageplayCastState;
};

/**
 * What a build did with the characters of its stage play, kept across retries so nothing is made
 * twice. `created`: cast key → id of the Channelverse entry the build made for that character.
 * `failed`: cast keys whose entry could not be made (the normal cast flow covers them). `voiced`:
 * entry ids that now carry the play's voice. `writing`: the entry being written, and the last
 * step of the Channelverse's history before it (a run cut short leaves it set). `done`: the step
 * has run to its end; later runs only read what it did.
 */
export type StageplayCastState = {created: Record<string, string>; failed: string[]; voiced: string[]; writing?: {key: string; id: string; at: number}; done: boolean};

export type Project = {
  version: 1;
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  fps: number;
  width: number;
  height: number;
  /** file: normalised 48 kHz mono WAV used everywhere; original: the upload as received. */
  audio: {file: string; original: string; duration: number} | null;
  /** Free-text notes from the new-project overlay (may contain an outline or the full script). */
  brief: string;
  mode: ProjectMode;
  /** Auto projects only; see ProjectVisuals. */
  visuals?: ProjectVisuals;
  build: BuildState;
  /** Library: every scene in the project, placed or not (sidebar). */
  scenes: SceneMeta[];
  timeline: {slots: TimelineSlot[]};
  agent: {sessionId: string | null; sessionStartedAt: string | null};
  /** Set until the creator saves the project for the first time. A draft that is discarded is
   * deleted with everything in it. */
  draft?: true;
  /** When the creator last pressed Save (or Save As created this copy). */
  savedAt?: string;
  /** The newest history entry at the last save: what "discard unsaved changes" returns to. */
  savedEntry?: number;
  /** Latest export, as an absolute path. */
  exports: {mp4?: string};
  /** Set when the project was made from a Rekord export: the Rekord project's stable id, its name
   * when it was exported, and the exported file. */
  source?: {rekordId: string; rekordName: string; export: string};
  /** The mix (format 2): the voiceover and background channels with their clips, faders and
   * effect chains, the master chain and ducking; absent = defaults (see shared/audioMix.ts mixOf). */
  audioMix?: AudioMix;
  /** Where the project's style copy (style.json) came from: the profile, the content hash it had
   * when copied, and when. The file itself is what counts; this says how it got there. */
  style?: ProjectStyle;
  /** The build fills the video with sound effects. Set when the project is created and never
   * changed afterwards. */
  fillAudioFx?: true;
  /** How the creator sorted the scenes into folders in the sidebar (see shared/folders.ts);
   * absent = no folders. Saved with the project like the timeline and the mix. */
  sceneFolders?: SceneFolders;
};

export type ProjectStyle = {profile: string; hash: string; pinnedAt: string};
/** A project's style as the page needs it. `current`: the profile's style now, to offer an update. */
export type StyleResponse = {style: unknown; hash: string; profile: string; pinnedAt: string | null; current: {profile: string; hash: string}};

// ---------- audio library (Audio tab; files for the A2 background channel) ----------
/** One stored audio file. Global to the studio, not to a project, so music is reusable. */
export type AudioLibraryItem = {
  /** Content hash prefix; the same file uploaded twice is stored once. */
  id: string;
  /** The uploaded file name. */
  name: string;
  duration: number;
  bytes: number;
  addedAt: string;
  /** Streams the original file (preview listening). */
  url: string;
};
export const AUDIO_ITEM_ID_RE = /^[0-9a-f]{16}$/;
/** The project mix (every audio channel as the export carries it); null without a voiceover.
 * `missing`: clips left out because their sample is gone, as "name (A3)"; `stats`: what measuring
 * the mix gave, null for a mix made before measurements were kept. */
export type ProjectMixResponse = {mix: {url: string; key: string; missing: string[]; stats: MixStats | null} | null};
/** The voiceover's peak per block (`rate` blocks/s) as base64 bytes, each −0.5 dB below full scale
 * (255 = silence): what the client draws the ducking curve from. */
export type A1EnvelopeResponse = {rate: number; data: string};

// ---------- derived view (server → client) ----------
export type SceneStatus = 'idle' | 'editing' | 'queued' | 'rendering' | 'error';
export type SceneRuntime = {
  status: SceneStatus;
  /** 0..1 while rendering. */
  progress?: number;
  /** Last type-check / render failure for this scene, cleared on the next success. */
  error?: string;
  /** Latest clip render. fresh=false when the source changed since it was rendered. */
  render?: {file: string; url: string; hash: string; fresh: boolean};
  thumbUrl?: string;
};

/** A slot of the scenes channel resolved to frames (project fps) from the voice timings.
 * `fadeIn`/`fadeOut`: fade through black at the clip's start/end (absent = true). Auto projects fade
 * only at act boundaries; inside an act scenes cut into each other. */
export type ResolvedClip = {slot: number; beat: number; sceneId: SceneId | null; from: number; frames: number; fadeIn?: boolean; fadeOut?: boolean};

export type AgentState = {sessionId: string | null; busy: boolean; queue: number};

/** An MP4 export running on the server (at most one per project). */
export type ExportJob = {
  startedAt: string;
  /** What it is doing now, for the status chip ("rendering", "mixing the audio" …). */
  stage?: string;
  /** 0…1 while the MP4 renders its frames. */
  progress?: number;
};

export type ExportResult = {ok: true; path: string; warnings: string[]} | {ok: false; error: string};

export type ProjectView = {
  project: Project;
  /** Absolute project directory; the client imports scene modules from `/@fs${dir}/scenes/<id>.tsx`. */
  dir: string;
  clips: ResolvedClip[];
  totalFrames: number;
  runtime: Record<SceneId, SceneRuntime>;
  audioUrl: string | null;
  agent: AgentState;
  /** The export running now; null when none is. */
  exportJob: ExportJob | null;
  /** True for a draft, and for a saved project that differs from its last save. */
  unsaved: boolean;
  /** The channel the project's own style copy describes: which stacks its scenes may use. */
  channel: ChannelBrief;
  /** Counts the changes to the project's stored audio (its samples and folders): the page fetches
   * the audio list again when it moves. */
  audioRev: number;
  /** The voiceover replacement of this project, running or finished since the last save; null when
   * there is none. */
  revoice: RevoiceView | null;
};

export type ProjectSummary = {
  id: string;
  name: string;
  updatedAt: string;
  duration: number | null;
  sceneCount: number;
  buildState: BuildState['state'];
  /** Never saved (see Project.draft). */
  draft: boolean;
};

// ---------- channel type (from the style's channel group) ----------
export const CHANNEL_TYPES: readonly ChannelType[] = ['explainer', 'storytelling', 'hybrid'];
export const CHANNEL_TYPE_LABELS: Record<ChannelType, string> = {explainer: 'Explainer', storytelling: 'Storytelling', hybrid: 'Hybrid'};
/** What decides how a channel's scenes are built: its kind and the stacks that follow from it
 * (always `stacksOf(type)`, lead stack first; computed, never read from a style). */
export type ChannelBrief = {type: ChannelType; stacks: StackId[]};
/** The story bible of a channel: free text on its cast, places, props and world. */
export type ChannelBible = {cast: string; places: string; props: string; world: string};
/** A channel as its style describes it: the brief, free-text guidance for the director, and the
 * story bible (empty for an explainer channel). */
export type ChannelInfo = ChannelBrief & {guidance: string; bible: ChannelBible};

export type Health = {
  ok: boolean;
  stackDir: string;
  /** Package directory of every registered stack. */
  stacks: Record<StackId, string>;
  styleFile: string;
  projectsDir: string;
  tools: {claude: boolean; whisper: boolean; ffmpeg: boolean};
  /** False while the profile has no style of its own: projects open, drawn with the base style
   * or their own copy, but nothing is built. */
  styleConfirmed: boolean;
};

// ---------- comment references ----------
/** Composition pixels (1920×1080 for landscape), origin top-left. */
export type Rect = {x: number; y: number; w: number; h: number};

/** An element of the rendered scene under a click or inside a selection, from the live DOM. */
export type Hit = {
  /** React component names, innermost first, up to the scene component (e.g. ["Text","NodeLabel","Twist"]). */
  components: string[];
  tag: string;
  text?: string;
  bbox: Rect;
  /** Primitive props of the innermost named component, truncated. */
  props?: Record<string, string | number | boolean>;
};

/** The references every part of the studio knows: scenes and promo assets. */
export type CoreRef =
  /** `want: 'sound'`: the request is about the sound of the scene, not its picture. */
  | {kind: 'scene'; sceneId: SceneId; source: 'sidebar' | 'timeline'; slot?: number; want?: 'sound'}
  | {kind: 'point'; sceneId: SceneId; frame: number; globalFrame: number; x: number; y: number; hits: Hit[]}
  | {kind: 'region'; sceneId: SceneId; frame: number; globalFrame: number; polygon: [number, number][]; bbox: Rect; hits: Hit[]}
  /** Promo assets (Assets tab): the whole asset, or a point / region of one frame of it, in the
   * asset's own pixels (1080×1920 for a Short, 1920×1080 for a thumbnail). */
  | {kind: 'asset'; asset: AssetKey}
  | {kind: 'asset-point'; asset: AssetKey; frame: number; x: number; y: number; hits: Hit[]}
  | {kind: 'asset-region'; asset: AssetKey; frame: number; polygon: [number, number][]; bbox: Rect; hits: Hit[]};

/** What a comment can point at. The Channelverse and the sounds define their kinds in their own
 * modules (shared/verse.ts, shared/sound.ts), together with how such a reference is validated,
 * tagged and resolved to a scene; a kind is part of this union once the server acts on it. */
export type Ref = CoreRef | VerseRefs | SoundRefs;

/** A ref to a long-form scene (scene, point or region). */
export type SceneRef = Extract<Ref, {kind: 'scene' | 'point' | 'region'}>;
export const isAssetRef = (r: Ref): r is Extract<Ref, {kind: 'asset' | 'asset-point' | 'asset-region'}> => r.kind === 'asset' || r.kind === 'asset-point' || r.kind === 'asset-region';
/** Short log/commit tag of what a ref points at: "point:s03", "asset-region:sh01". */
export const refTag = (r: Ref): string => (isSoundRef(r) ? soundRefTag(r) : isVerseRef(r) ? verseRefTag(r) : `${r.kind}:${isAssetRef(r) ? r.asset.id : r.sceneId}`);
/** The scene a ref points at; null for promo asset refs and for refs that name no scene. */
export const refSceneId = (r: Ref): SceneId | null => (isSoundRef(r) ? soundRefSceneId(r) : isVerseRef(r) ? verseRefSceneId(r) : isAssetRef(r) ? null : r.sceneId);

// ---------- promo assets (Assets tab: Shorts and thumbnails) ----------
export type AssetKind = 'short' | 'thumbnail';
export const ASSET_KINDS: readonly AssetKind[] = ['short', 'thumbnail'];
export type AssetKey = {kind: AssetKind; id: string};
/** sh01, th07… (asset folder names under promo/shorts/ and promo/thumbnails/). */
export const ASSET_ID_RE = /^(sh|th)[0-9]{2,4}$/;
export const ASSET_FORMAT: Record<AssetKind, {width: number; height: number}> = {short: {width: 1080, height: 1920}, thumbnail: {width: 1920, height: 1080}};
/** Project-relative source file of an asset. */
export const assetFile = (a: AssetKey) => (a.kind === 'short' ? `promo/shorts/${a.id}/Short.tsx` : `promo/thumbnails/${a.id}/Thumbnail.tsx`);

export type AssetStatus = 'generating' | 'idle' | 'queued' | 'rendering' | 'error';
export type AssetView = {
  kind: AssetKind;
  id: string;
  /** Project-relative source path (assetFile). */
  file: string;
  title: string;
  /** Shorts: length in seconds from the header. */
  seconds?: number;
  status: AssetStatus;
  /** Header, check or render failure (cleared by the next success). */
  error?: string;
  /** Latest render; fresh=false once the source changed since. Shorts: mp4. Thumbnails: the 1280×720 JPG. */
  render?: {url: string; fresh: boolean; renderedAt: string; bytes: number};
  /** Thumbnails: the full-size 1920×1080 PNG of the latest render. */
  master?: {url: string};
  /** Poster image (thumbnail JPG, or a frame of the Short). */
  posterUrl?: string;
  createdAt: string;
};
/** One generation request: an agent writing 1 Short or 3 thumbnails. */
export type PromoJob = {
  id: string;
  kind: AssetKind;
  /** Asset ids reserved for this job. */
  assets: string[];
  state: 'running' | 'done' | 'failed' | 'stopped';
  /** A stop was requested and the agent process is winding down (state is still 'running'). */
  stopping?: boolean;
  detail?: string;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  costUsd?: number;
};
export type PromoView = {projectId: string; shorts: AssetView[]; thumbnails: AssetView[]; jobs: PromoJob[]};
export type PromoGenerateBody = {kind: AssetKind; notes?: string};

// ---------- chat ----------
export type ToolPart = {
  type: 'tool';
  id: string;
  name: string;
  input: unknown;
  /** One-line description for the collapsed row, e.g. "Edit scenes/s03.tsx". */
  summary: string;
  status: 'running' | 'done' | 'error';
  result?: string;
};
export type ChatPart = {type: 'text'; text: string} | {type: 'thinking'; text: string} | ToolPart;

export type ChatMessage = {
  id: string;
  role: 'user' | 'assistant' | 'system';
  createdAt: string;
  parts: ChatPart[];
  /** User messages: what the comment points at. */
  refs?: Ref[];
  /** User messages: URLs of the frame captures made for point/region refs. */
  captures?: string[];
  /** User messages: project-relative paths of the images the user attached (pasted or dropped). */
  images?: string[];
  status: 'queued' | 'sending' | 'streaming' | 'done' | 'error' | 'stopped';
  /** keywords: `/name` keywords of a user message that resolved (shown as chips). origin: who
   * posted a message the user did not ask for (e.g. 'critic'). */
  meta?: {durationMs?: number; costUsd?: number; error?: string; keywords?: string[]; origin?: string};
};

// ---------- keywords (`/name` in agent-bound inputs) ----------
export type KeywordScope = 'chat' | 'comment' | 'director' | 'notes';
export const KEYWORD_SCOPES: readonly KeywordScope[] = ['chat', 'comment', 'director', 'notes'];
/** `label`: the spelling shown in menus and chips, when it differs from the name. `stacks`: the
 * keyword is offered only where every listed stack is allowed; absent = everywhere. */
export type Keyword = {name: string; description: string; scope: KeywordScope[]; label?: string; stacks?: StackId[]};

// ---------- story contracts (auto mode): treatment.json and design/sNN.json ----------
// Scene numbers are 1-based everywhere in these contracts: scene 1 = scenes/s01.tsx = beat 0.
export type Register = 'graphic' | 'mathematical';
/** How a scene is staged: '2d' flat SVG under the 2D camera, '3d' a WebGL world under a 3D camera. */
export type Dimension = '2d' | '3d';
export type TransitionIn = 'fade' | 'cut' | 'match' | 'camera';
export type PaletteColorName = 'orange.primary' | 'orange.tint' | 'purple.primary' | 'purple.tint' | 'green.primary' | 'green.tint' | 'text';
export type TreatmentColor = {name: string; meaning: string; color: PaletteColorName};
export type CastKind = 'figure' | 'crowd' | 'prop' | 'set' | 'object3d';
export type TreatmentScene = {
  title: string;
  /** Verbatim narration of the beat (aligned to the recording; fixed after alignment). */
  narration: string;
  /** What the audio in this scene asserts. */
  point: string;
  register: Register;
  registerWhy: string;
  /** The visual idea in one sentence. */
  idea: string;
  /** 'fade' exactly at act starts (fade through black between acts); cut/match/camera inside an act. */
  transitionIn: TransitionIn;
  /** Graphic scenes follow the project's visuals (mixed: the director's choice); mathematical scenes
   * use 3D only when the maths is three-dimensional. */
  dimension: Dimension;
  /** The stack the scene is written against, one of the channel's; absent = the default stack. */
  stack?: StackId;
};
/** A ground rectangle in metres: centre x, z and extents w (along x), d (along z); the stack's Rect3D. */
export type PlaceRect3D = {x: number; z: number; w: number; d: number};
/** A 2D place: an x range in world px on one ground line. */
export type PlaceExtent2D = {x0: number; x1: number; groundY: number};
/** Parameters of a generated city (the stack's City3D, area = the place's extent). */
export type CityParams = {seed: string; heights: [number, number]; block?: number; street?: number; clear?: PlaceRect3D[]};
/**
 * Somewhere scenes happen and the camera stands inside, defined once at treatment level so parallel
 * act designers and scene writers share one geometry. A cast member is a thing in a place.
 */
export type Place = {
  /** kebab-case, disjoint from cast ids. */
  id: string;
  /** A place lives in one medium: 2d (extent in world px) or 3d (extent in metres). */
  dimension: Dimension;
  description: string;
  meaning: string;
  extent: PlaceExtent2D | PlaceRect3D;
  /** Named points scenes position things from: [x, y] px in 2D, [x, y, z] metres in 3D. */
  anchors: {name: string; at: number[]}[];
  /** Absent: the place is hand-built (by the cast stage). */
  generator?: {name: 'City3D'; params: CityParams};
  /** The stack the place is made for; absent = the channel's primary stack. */
  stack?: StackId;
  /** Taken from the Channelverse instead of being built for this video. */
  reuse?: true;
  /** Set by the studio for a reused place: the Channelverse entry and the version the build copies. */
  from?: VerseOrigin;
};
/** A recurring thing of the video: a figure, a crowd, a prop, a set piece, a 3D object. `stack`,
 * `reuse` and `from` are as on a Place. */
export type TreatmentCast = {id: string; kind: CastKind; description: string; meaning: string; stack?: StackId; reuse?: true; from?: VerseOrigin};
export type Treatment = {
  title: string;
  mode: 'auto';
  /** The project's visuals when the treatment was made (project.json stays authoritative). */
  visuals?: ProjectVisuals;
  /** The stacks the channel allowed when the treatment was made (the project's style copy stays
   * authoritative). */
  stacks?: StackId[];
  thesis: string;
  world: {setting: string; metaphor: string; rules: string[]; places: Place[]};
  cast: TreatmentCast[];
  palette: TreatmentColor[];
  acts: {id: string; title: string; purpose: string; register: Register | 'mixed'; scenes: number[]}[];
  setPieces: {scene: number; idea: string; why: string}[];
  scenes: TreatmentScene[];
};
export type DesignEase = 'standard' | 'enter' | 'exit' | 'linear';
export type Vec3 = {x: number; y: number; z: number};
export type Camera3DKeyDesign = {cue: string; frame?: number; pos: Vec3; target: Vec3; fov: number};
export type SceneDesign = {
  scene: number;
  register: Register;
  point: string;
  concept: string;
  shot: {scale: 'establishing' | 'wide' | 'medium' | 'close' | 'insert'; composition: string; focal: string};
  layers: {id: string; depth: 'bg' | 'mid' | 'fg' | 'overlay'; element: string; castRef?: string; at: string}[];
  dimension: Dimension;
  /** Ids of the treatment's places on screen; layer `at` may name an anchor as <place>.<anchor>. */
  places?: string[];
  /** 2D graphic scenes only. `cue` is a phrase of the beat; `frame` (optional) a scene-local frame offset from it. */
  camera?: {keys: {cue: string; frame?: number; x: number; y: number; zoom: number}[]};
  /** 3D scenes only: world metres (y up, ground y 0, +z toward the default viewer), fov in degrees.
   * Graphic scenes move it on cues; mathematical 3D scenes have one fixed key (objects rotate). */
  camera3d?: {keys: Camera3DKeyDesign[]};
  timeline: {cue: string; offsetF?: number; element: string; action: string; durF: number; ease: DesignEase}[];
  payoff: {cue: string; what: string};
  handover: {firstFrame: string; lastFrame: string};
  text: {content: string; role: string; why: string}[];
  selfCheck: {criterion: string; pass: boolean; note: string}[];
  /** The stack the scene is written against; absent = the default stack. */
  stack?: StackId;
  /** Story scenes: who says which part of the beat. The texts, in order, are exactly the beat's
   * narration. */
  lines?: StoryLine[];
};

/** One validation finding about treatment.json or a design file. */
/** `path`: JSON pointer into `file` when the problem concerns one field (e.g. "/timeline/2/cue"). */
export type StoryProblem = {file: string; scene?: number; path?: string; severity: 'error' | 'warning'; message: string};

/** Everything the review mode shows: GET /api/projects/:id/review and the 'review' socket event. */
export type ReviewView = {
  projectId: string;
  mode: ProjectMode;
  build: BuildState;
  treatment: Treatment | null;
  /** Keyed by scene id (s01…); the validated design, null when the file is missing or invalid. */
  designs: Record<SceneId, SceneDesign | null>;
  /** treatment.json as stored (parsed JSON, not validated), so an invalid treatment can be shown and
   * fixed; null when the file is missing or not JSON. */
  rawTreatment: unknown | null;
  /** design/sNN.json as stored, keyed by scene id (every file in design/ plus every treatment scene);
   * null when missing or not JSON. `designs[id]` is non-null exactly when this one is valid. */
  rawDesigns: Record<SceneId, unknown | null>;
  problems: StoryProblem[];
  /** True when there are no error-level problems (approve would be accepted). */
  approvable: boolean;
  /** Rendered kernel pages (cast sheet pages, then the look page …), in display order. */
  kernelSheets: {id: SceneId; title: string; url: string; updatedAt: string}[];
};
/** One field edit: `path` is a JSON pointer into the document ("/scenes/2/idea"; "" = the whole document). */
export type StoryEdit = {path: string; value: unknown};
export type StoryPatchBody = {edits: StoryEdit[]};

// ---------- WebSocket events (server → client, /ws?project=<id>) ----------
export type ServerEvent =
  | {type: 'hello'; projectId: string}
  | {type: 'project'; view: ProjectView}
  | {type: 'build'; build: BuildState}
  | {type: 'scene'; sceneId: SceneId; runtime: SceneRuntime}
  | {type: 'chat.message'; message: ChatMessage}
  | {type: 'chat.cleared'; sessionId: string | null}
  | {type: 'agent'; agent: AgentState}
  /** treatment.json / design files / review state changed (auto mode). */
  | {type: 'review'; review: ReviewView}
  /** Promo assets or generation jobs changed (Assets tab). */
  | {type: 'promo'; promo: PromoView}
  /** An export started, progressed or finished (`job` null + `result` when it finished). */
  | {type: 'export'; projectId: string; job: ExportJob | null; result?: ExportResult}
  /** The project's style copy changed (an update to the profile's style, or its undo). */
  | {type: 'style-changed'; hash: string}
  /** The Channelverse changed (sent to every socket). */
  | {type: 'verse'; verse: VerseView}
  /** The job that populates the Channelverse started, moved on or ended (`job` null: there is none). */
  | {type: 'verse-build'; job: KernelJobView | null}
  /** What the project made that the Channelverse does not hold changed (Assets tab). */
  | {type: 'assets'; assets: ProjectAssetsView}
  /** The episodes of the Channelverse changed: one was stored, replaced or deleted (sent to every socket). */
  | {type: 'episodes'; episodes: EpisodeView[]}
  /** The project's voiceover replacement moved on (null: it is over and nothing of it is left). */
  | {type: 'revoice'; revoice: RevoiceView | null}
  | {type: 'toast'; level: 'info' | 'warn' | 'error'; text: string; action?: {label: string; kind: 'reveal' | 'reveal-export'; path: string}};

// ---------- REST bodies ----------
export type ChatSendBody = {
  text: string;
  refs: Ref[];
  /** Which input sent it, for keyword scopes (default 'chat'). */
  source?: 'chat' | 'comment';
  /** Images attached to the message: the paths their uploads returned (POST …/chat/images). */
  images?: string[];
  /** What the user was looking at when sending, for the agent's <studio-state> block. */
  selectedSceneId?: SceneId | null;
  /** Global frame of the playhead when sending. */
  playheadFrame?: number;
};
/** `unknownKeywords`: `/name` tokens that are not keywords available for this input; they stay in
 * the text as written and the client warns about them. */
export type ChatSendResponse = {message: ChatMessage; unknownKeywords: string[]};
export type PlaceBody = {sceneId: SceneId | null};
export type RenderBody = {sceneIds?: SceneId[]; force?: boolean};
export type StillBody = {sceneId: SceneId; frame: number};
export type ClientLogBody = {level: 'debug' | 'info' | 'warn' | 'error'; context: string; message: string; extra?: Record<string, unknown>};
