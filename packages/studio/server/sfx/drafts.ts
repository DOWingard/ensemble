// Rendered sounds not kept yet. A draft lives in memory only, owned by the agent launch that
// rendered it, and is gone when that launch closes; nothing of it is ever written to disk. Two
// limits keep memory bounded: each launch holds at most DRAFTS_PER_OWNER drafts (the least
// recently used goes first), and all launches together at most DRAFT_BYTES_TOTAL (the least
// recently used of all goes first).
import {randomBytes} from 'node:crypto';
import type {SfxClass, SfxLevel, SfxRecipe, SfxStats} from '../../shared/sound';
import type {SampleId} from '../../shared/projectAudio';
import {log as studioLog, type Level} from '../log';

export const DRAFTS_PER_OWNER = 8;
export const DRAFT_BYTES_TOTAL = 256 * 1024 * 1024;

/** What a draft knows of how it was made; the rest of the recipe is settled when it is kept. */
export type DraftRecipe = Omit<SfxRecipe, 'stats' | 'bakeDb' | 'level' | 'origin' | 'createdAt'>;

export type Draft = {
  /** "d-" + 6 hex, unique within its launch. */
  id: string;
  /** Interleaved engine output, unscaled. */
  pcm: Float32Array;
  frames: number;
  channels: 1 | 2;
  recipe: DraftRecipe;
  rawStats: SfxStats;
  nonFinite: number;
  /** What the render was told, used as the defaults when it is kept or placed. */
  name: string;
  cls: SfxClass;
  level: SfxLevel | null;
  flags: {overSpeech?: boolean; boom?: boolean; bright?: boolean};
  parent?: {id: SampleId; seed: number; renderSha256: string};
  bytes: number;
  usedAt: number;
};

export type NewDraft = Omit<Draft, 'id' | 'bytes' | 'usedAt'>;
export type DropReason = 'launch limit' | 'memory limit' | 'launch closed' | 'kept' | 'cancelled';
type Log = (level: Level, context: string, message: string, extra?: Record<string, unknown>, error?: unknown) => void;

export const createDraftStore = (o: {now?: () => number; log?: Log; perOwner?: number; totalBytes?: number} = {}) => {
  const now = o.now ?? (() => Date.now());
  const log = o.log ?? studioLog;
  const perOwner = o.perOwner ?? DRAFTS_PER_OWNER;
  const totalLimit = o.totalBytes ?? DRAFT_BYTES_TOTAL;
  const owners = new Map<object, Map<string, Draft>>();
  let total = 0;
  // Ties in the clock are broken by order of use, so "least recently used" is always one draft.
  let tick = 0;
  const stamp = () => now() * 1024 + (tick++ % 1024);

  const dropOne = (owner: object, id: string, reason: DropReason) => {
    const mine = owners.get(owner);
    const d = mine?.get(id);
    if (!mine || !d) return false;
    mine.delete(id);
    total -= d.bytes;
    if (!mine.size) owners.delete(owner);
    const limit = reason === 'launch limit' || reason === 'memory limit';
    log(limit ? 'warn' : 'debug', 'sfx', limit ? 'draft dropped by a limit' : 'draft dropped', {draft: id, reason, bytes: d.bytes, heldBytes: total});
    return true;
  };

  /** Stores a draft; returns it and the ids the limits dropped to make room. */
  const add = (owner: object, nd: NewDraft): {draft: Draft; dropped: string[]} => {
    let mine = owners.get(owner);
    if (!mine) owners.set(owner, (mine = new Map()));
    let id: string;
    do id = `d-${randomBytes(3).toString('hex')}`;
    while (mine.has(id));
    const draft: Draft = {...nd, id, bytes: nd.pcm.byteLength, usedAt: stamp()};
    const dropped: string[] = [];
    while (mine.size >= perOwner) {
      const oldest = [...mine.values()].reduce((a, b) => (b.usedAt < a.usedAt ? b : a));
      dropOne(owner, oldest.id, 'launch limit');
      dropped.push(oldest.id);
    }
    mine.set(id, draft);
    total += draft.bytes;
    while (total > totalLimit) {
      let victim: {owner: object; d: Draft} | null = null;
      for (const [w, ds] of owners) for (const d of ds.values()) if (d !== draft && (!victim || d.usedAt < victim.d.usedAt)) victim = {owner: w, d};
      if (!victim) break;
      dropOne(victim.owner, victim.d.id, 'memory limit');
      if (victim.owner === owner) dropped.push(victim.d.id);
    }
    log('debug', 'sfx', 'draft created', {draft: id, frames: draft.frames, channels: draft.channels, bytes: draft.bytes, heldBytes: total});
    return {draft, dropped};
  };

  /** The draft, marked as just used; undefined when unknown or dropped. */
  const get = (owner: object, id: string): Draft | undefined => {
    const d = owners.get(owner)?.get(id);
    if (d) d.usedAt = stamp();
    return d;
  };

  const remove = (owner: object, id: string, reason: DropReason = 'kept') => dropOne(owner, id, reason);

  /** Drops every draft of one owner (its launch closed). */
  const dropOwner = (owner: object, reason: DropReason = 'launch closed') => {
    const mine = owners.get(owner);
    if (!mine) return 0;
    const ids = [...mine.keys()];
    for (const id of ids) dropOne(owner, id, reason);
    return ids.length;
  };

  return {
    add,
    get,
    remove,
    dropOwner,
    held: (owner: object) => owners.get(owner)?.size ?? 0,
    totalBytes: () => total,
    count: () => [...owners.values()].reduce((n, m) => n + m.size, 0),
  };
};

export type DraftStore = ReturnType<typeof createDraftStore>;

/** The drafts of every launch of this process. */
export const drafts = createDraftStore();
