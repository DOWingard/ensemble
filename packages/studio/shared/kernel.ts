// Kernel pages: review scenes that show what a video selects from the stack (its cast, its look,
// later its places) instead of a narration beat. They live in scenes/ like any scene so they can be
// checked, previewed and commented on, but are never placed on the timeline. Shared by the server
// (which names, checks and renders them) and the client (which lists them apart from the beats).
import type {SceneId} from './types';

/** cast, cast-2 … and kernel-places (written by the cast writer); kernel-look (written by the server). */
export const KERNEL_SCENE_RE = /^(cast|kernel)(-[a-z0-9]+)*$/;
export const isKernelScene = (id: SceneId): boolean => KERNEL_SCENE_RE.test(id);

/** The look page: palette meanings, matte fills under the light rig, line weights, figure unit. */
export const KERNEL_LOOK_ID = 'kernel-look';
/** The places page: each place from two views (full extent; eye level with a figure for scale). */
export const KERNEL_PLACES_ID = 'kernel-places';
/** Members per cast sheet page: more and the figures get too small to judge on one 1920×1080 still. */
export const CAST_PAGE_SIZE = 8;

/** Id of the 0-based cast sheet page `i`: cast, cast-2, cast-3 … */
export const castPageId = (i: number): SceneId => (i === 0 ? 'cast' : `cast-${i + 1}`);

/** Cast pages for the cast members in order, CAST_PAGE_SIZE to a page; none for an empty cast. */
export const castPages = <T>(members: T[]): {id: SceneId; members: T[]}[] => {
  const out: {id: SceneId; members: T[]}[] = [];
  for (let i = 0; i * CAST_PAGE_SIZE < members.length; i++) out.push({id: castPageId(i), members: members.slice(i * CAST_PAGE_SIZE, (i + 1) * CAST_PAGE_SIZE)});
  return out;
};

const castIndex = (id: SceneId): number => (id === 'cast' ? 1 : /^cast-(\d+)$/.test(id) ? Number(id.slice(5)) : Number.POSITIVE_INFINITY);

/** Display order: cast pages by number, then the other kernel pages by name. */
export const compareKernelIds = (a: SceneId, b: SceneId): number => castIndex(a) - castIndex(b) || (castIndex(a) === Number.POSITIVE_INFINITY ? a.localeCompare(b) : 0);
