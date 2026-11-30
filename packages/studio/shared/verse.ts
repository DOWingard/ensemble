// The Channelverse: the characters, props and sets a profile's videos share. It is a folder laid
// out like a project and reached by a reserved project id, but it is none: it is never listed,
// saved, built or exported. Every entry is code (a cast member, a place, a story asset) with the
// files it imports; one content hash over those files is the entry's version, so "the same
// character" means byte-identical files.

import type {StackId} from './stacks';
import type {CastKind, Hit, Place, Rect, SceneId} from './types';

/** The id the Channelverse is reached by wherever a project id is taken. Real project ids end in
 * a random suffix, so no project can have it. */
export const VERSE_ID = 'verse';
/** Frame of an entry's page its still is taken at: idle motion has settled into a typical pose. */
export const VERSE_PAGE_FRAME = 30;
/** What any entry id looks like: at most 32 characters, a lower-case letter first. Each stack
 * narrows it to its own convention (dashes for cast members and places, camel case for story
 * assets, whose id is also the name of an export). */
export const VERSE_ENTRY_ID_RE = /^[a-z][a-zA-Z0-9-]{0,31}$/;

/** What an entry is made of: a cast member or a place of the math stack; a rig, a piece of
 * art or a set of the story stack. */
export type VerseForm = 'member' | 'place' | 'rig' | 'art' | 'set';
/** Builds reuse active entries only; a retired one stays for the videos that already have it. */
export type VerseStatus = 'active' | 'retired';
export type VerseHistory = {version: string; at: string; cause: string};
/** The voice a character speaks with: a Fish Audio voice, linked in Scribe. */
export type VerseVoice = {provider: 'fish'; id: string; title: string};
/** What a Fish Audio voice id looks like, and how long its title may be. */
export const VOICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const VOICE_TITLE_MAX = 120;

export type VerseEntry = {
  /** Unique in the registry across stacks and forms. */
  id: string;
  /** An id of VERSE_CATEGORIES. */
  category: string;
  stack: StackId;
  form: VerseForm;
  /** A cast member of the math stack only. */
  kind?: CastKind;
  /** Math: a subset of ['2d', '3d'] in that order. Story: ['story']. */
  variants: string[];
  /** One line, at most 300 characters. */
  description: string;
  /** Content hash of the entry's files and every file they import: one exact look, shared by all
   * its variants. */
  version: string;
  /** The files the version covers, sorted. */
  files: string[];
  status: VerseStatus;
  /** Its own files are gone from the folder; the entry is kept so undo can bring them back. */
  missing?: true;
  /** 'kernel' (made when the style was adopted), 'verse' (made in the Channelverse tab) or the id
   * of the project it was first saved from. */
  createdIn: string;
  createdAt: string;
  updatedAt: string;
  /** Oldest first; at most 50, the oldest dropped. */
  history: VerseHistory[];
  /** A place of the math stack: its geometry and anchors, as the treatment that made it had them. */
  place?: Place;
  /** A story set: the names of its marks and of its cameras. */
  marks?: string[];
  cams?: string[];
  /** A character: the voice its lines are spoken with. Declared (by Scribe, or by a build from
   * the stage play it was voiced from); its files never say it. */
  voice?: VerseVoice;
};
/** A character as Scribe sees it: what it matches a play's `@Name` against, and the voice it
 * prefills. */
export type VerseCharacter = {id: string; stack: StackId; description: string; status: VerseStatus; voice: VerseVoice | null};
/** The index of a Channelverse folder, derived from its files. */
export type VerseRegistry = {version: 1; entries: VerseEntry[]};

/** `one`: the label of a single entry. `math` and `story`: which forms (and, for cast
 * members, kinds) of each stack belong to the category. */
export type VerseCategory = {id: string; label: string; one: string; math: {member: CastKind[]; place: boolean}; story: VerseForm[]};
/** What the Channelverse is sorted into. The list is data: a category is added by adding a row.
 * Recurring scenes, environments and settings are sets. */
export const VERSE_CATEGORIES: readonly VerseCategory[] = [
  {id: 'characters', label: 'Characters', one: 'Character', math: {member: ['figure', 'crowd'], place: false}, story: ['rig']},
  {id: 'props', label: 'Props', one: 'Prop', math: {member: ['prop', 'object3d'], place: false}, story: ['art']},
  {id: 'sets', label: 'Sets', one: 'Set', math: {member: ['set'], place: true}, story: ['set']},
];

/** Scene id of an entry's page in the Channelverse folder: the entry alone, in one variant. */
export const memberPageId = (id: string, variant: string): SceneId => (variant === '3d' ? `m-${id}-3d` : `m-${id}`);
export const placePageId = (id: string): SceneId => `p-${id}`;

/** One page of an entry as the tab shows it: its scene and, once rendered, its newest still. */
export type VersePage = {sceneId: SceneId; variant: string; stillUrl: string | null};
/** A saved project an entry appears in. */
export type VerseUse = {projectId: string; name: string};
export type VerseCard = VerseEntry & {pages: VersePage[]; uses: VerseUse[]};
/** Everything the Channelverse tab shows. `stacks`: every registered stack, with whether the
 * profile's channel allows it. `build`: the job that populates the Channelverse, when there is one. */
export type VerseView = {
  dir: string;
  profile: string;
  categories: readonly VerseCategory[];
  stacks: {id: StackId; label: string; allowed: boolean; lead: boolean}[];
  cards: VerseCard[];
  build: KernelJobView | null;
};
export type VersePatchBody = {status?: VerseStatus; description?: string; category?: string; kind?: CastKind};

/** Where a reused cast member or place comes from: its id in the Channelverse and the version of
 * it the build copied. */
export type VerseOrigin = {id: string; version: string};
/** The entries a treatment's reuse marks are checked against, by id. */
export type VerseLookup = {byId: ReadonlyMap<string, VerseEntry>};

/**
 * What a Save did to the Channelverse: the entries it added, the ones it gave a new version, the
 * ones it replaced (`was`: the version before) and the ones that stay this video's own, with the
 * reason. `deferred`: it will be done once the project's agent is idle. `error`: it failed and the
 * Channelverse is as it was.
 */
export type VerseSaveResult =
  | {added: string[]; updated: string[]; replaced: {id: string; was: string}[]; skipped: {id: string; reason: string}[]}
  | {deferred: true}
  | {error: string};

// ---------- the job that populates the Channelverse from a style ----------
export type KernelEntryState = 'pending' | 'writing' | 'done' | 'failed';
export type KernelJobState = 'planning' | 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';
export type KernelEntryView = {id: string; category: string; stack: StackId; form: VerseForm; description: string; state: KernelEntryState; attempts: number; error: string | null};
export type KernelJobView = {
  id: string;
  state: KernelJobState;
  /** adopted: started because a style was adopted. manual: started by the creator. */
  reason: 'adopted' | 'manual';
  startedAt: string;
  updatedAt: string;
  entries: KernelEntryView[];
  total: number;
  done: number;
  failed: number;
  /** The entry being written now, and one line on what its agent is doing. */
  current: string | null;
  activity: string | null;
  error: string | null;
};

// ---------- a project's own assets (Assets tab) ----------
/** How something a project made stands to the Channelverse. pending: it gets there with the next
 * Save. added: it is there, unchanged. ahead: the project changed it since. blocked: it cannot get
 * there; `reason` says why. The Assets tab lists what is not `added`. */
export type AssetVerseState = 'pending' | 'added' | 'ahead' | 'blocked';
export type ProjectAsset = {
  id: string;
  category: string;
  stack: StackId;
  form: VerseForm;
  kind?: CastKind;
  variants: string[];
  description: string;
  files: string[];
  version: string;
  /** project: made for this video. verse: taken from the Channelverse (and changed since). */
  origin: 'project' | 'verse';
  state: AssetVerseState;
  /** The Channelverse has a newer version than the one this project took. */
  behind: boolean;
  reason: string | null;
  stillUrl: string | null;
  /** The scenes that use it. */
  scenes: SceneId[];
};
export type AssetCategoryView = {id: string; label: string; source: 'project'; count: number; items: ProjectAsset[]};
/** What a project made that the Channelverse does not hold, by category. Shorts and thumbnails
 * are not part of it. */
export type ProjectAssetsView = {projectId: string; categories: AssetCategoryView[]};

// ---------- references ----------
/** An entry as a whole. */
export type MemberRef = {kind: 'member'; member: string};
/** A point of one frame of an entry's page, in composition pixels; `variant` says which page. */
export type MemberPointRef = {kind: 'member-point'; member: string; variant: string; frame: number; x: number; y: number; hits: Hit[]};
/** A region of one frame of an entry's page. */
export type MemberRegionRef = {kind: 'member-region'; member: string; variant: string; frame: number; polygon: [number, number][]; bbox: Rect; hits: Hit[]};
export type VerseRef = MemberRef | MemberPointRef | MemberRegionRef;

/**
 * The Channelverse's part of the reference union: the server formats these for the Channelverse
 * agent and captures the frame of a point or a region. The alias and VERSE_REFS_ACCEPTED change
 * together with the code that does.
 */
export type VerseRefs = VerseRef;
const VERSE_REFS_ACCEPTED: boolean = true;

export const isVerseRef = (r: {kind: string}): r is VerseRef => r.kind === 'member' || r.kind === 'member-point' || r.kind === 'member-region';
/** The entry a reference points at. */
export const verseRefId = (r: VerseRef): string => r.member;
/** Short log tag of what a reference points at: "member:founder", "member-point:founder". */
export const verseRefTag = (r: VerseRef): string => `${r.kind}:${r.member}`;
/** The scene a reference points at: the entry's page for a point or a region, none for a whole entry. */
export const verseRefSceneId = (r: VerseRef): SceneId | null => (r.kind === 'member' ? null : memberPageId(r.member, r.variant));

const HITS_MAX = 50;
const POLYGON_MAX = 5000;
const VARIANT_RE = /^[a-z0-9]{1,8}$/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const hitsOk = (v: unknown): v is Hit[] => Array.isArray(v) && v.length <= HITS_MAX && v.every(isRecord);
const rectOk = (v: unknown): v is Rect => isRecord(v) && num(v.x) && num(v.y) && num(v.w) && num(v.h);
const polygonOk = (v: unknown): v is [number, number][] =>
  Array.isArray(v) && v.length >= 3 && v.length <= POLYGON_MAX && v.every((p) => Array.isArray(p) && p.length === 2 && num(p[0]) && num(p[1]));

/** Reads an untrusted reference of one of the three kinds: the reference with only its known
 * fields, or null when it is malformed. Whether the entry exists is not checked here. */
export const parseVerseRef = (raw: unknown): VerseRef | null => {
  if (!isRecord(raw)) return null;
  const member = raw.member;
  if (typeof member !== 'string' || !VERSE_ENTRY_ID_RE.test(member)) return null;
  if (raw.kind === 'member') return {kind: 'member', member};
  const variant = raw.variant;
  if (typeof variant !== 'string' || !VARIANT_RE.test(variant) || !num(raw.frame) || !hitsOk(raw.hits)) return null;
  if (raw.kind === 'member-point') return num(raw.x) && num(raw.y) ? {kind: 'member-point', member, variant, frame: raw.frame, x: raw.x, y: raw.y, hits: raw.hits} : null;
  if (raw.kind === 'member-region') {
    return polygonOk(raw.polygon) && rectOk(raw.bbox) ? {kind: 'member-region', member, variant, frame: raw.frame, polygon: raw.polygon, bbox: raw.bbox, hits: raw.hits} : null;
  }
  return null;
};

/** The reference when it is well formed and references of its kind are accepted; null otherwise. */
export const validVerseRef = (raw: unknown): VerseRefs | null => (VERSE_REFS_ACCEPTED ? (parseVerseRef(raw) as VerseRefs | null) : null);
