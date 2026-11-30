// What the page knows about each kind of reference a comment can carry: its name, chip, label,
// the elements it targets, whether it still exists, the comment card's prompt, and where clicking
// it leads. One definition per kind, registered by the module that owns the kind, so adding a kind
// never means editing a switch in the chat, the comment card or the navigation.
import type {Hit, ProjectView, PromoView, Ref} from '../../shared/types';
import {clog} from '../log';
import type {StudioState} from '../store';

/**
 * The owner of every reference kind. A module that defines kinds claims them here:
 *
 *   declare module './registry' { interface RefKindOwners { scene: true } }
 *
 * A kind of the Ref union that no module claims fails the type check (see REF_KINDS_OWNED).
 */
export interface RefKindOwners {}

export type RefKind = Ref['kind'];
export type RefOf<K extends RefKind> = Extract<Ref, {kind: K}>;
export type RefCtx = {view: ProjectView | null; promo: PromoView | null; state: StudioState};

export type RefKindDef<K extends RefKind> = {
  kind: K;
  /** "Scene", "Asset point": the first words of the chip's tooltip. */
  name: string;
  /** Suffix of the chip classes (`chat-chip-<c>`, `co-<c>`). */
  chipClass: string;
  /** Which drawn icon stands for the reference (`.ref-ic-<icon>` in the style sheet). */
  icon(ref: RefOf<K>): string;
  /** Identity of what the reference points at, for drafts and keys (hits excluded: they can
   * differ between two clicks on the same spot). */
  key(ref: RefOf<K>): string;
  label(ref: RefOf<K>, ctx: RefCtx): string;
  /** The elements a point or region targets; none for a whole thing. */
  hits(ref: RefOf<K>): Hit[];
  exists(ref: RefOf<K>, ctx: RefCtx): boolean;
  /** Tooltip line of a chip whose target exists ("Click to show it in the player"). */
  where: string;
  /** Tooltip line of a chip whose target is gone ("This scene no longer exists"). */
  gone: string;
  /** The comment card's prompt for this reference. */
  placeholder(ref: RefOf<K>): string;
  /** The comment card may send the reference without text (the request has a default meaning). */
  canSendEmpty?(ref: RefOf<K>): boolean;
  /** Shows what the reference points at (selects, seeks, switches tab). */
  jump(ref: RefOf<K>, state: StudioState): void;
};

type Unowned = Exclude<RefKind, keyof RefKindOwners>;
/** Does not type-check, and names the kinds, while a reference kind has no owner module. */
export const REF_KINDS_OWNED: [Unowned] extends [never] ? true : {unownedReferenceKinds: Unowned} = true;

const defs = new Map<RefKind, RefKindDef<RefKind>>();

/** Registers the definition of a kind its module owns; registering a kind again replaces it. */
export function registerRefKind<K extends RefKind & keyof RefKindOwners>(def: RefKindDef<K>): () => void {
  if (defs.has(def.kind)) clog('debug', 'refkinds', 'reference kind replaced', {kind: def.kind});
  const stored = def as unknown as RefKindDef<RefKind>;
  defs.set(def.kind, stored);
  return () => {
    if (defs.get(def.kind) === stored) defs.delete(def.kind);
  };
}

/** The definition of a kind. A kind nobody registered is a programming error: logged, then thrown. */
export function refKind<K extends RefKind>(kind: K): RefKindDef<K> {
  const def = defs.get(kind);
  if (def) return def as unknown as RefKindDef<K>;
  const err = new Error(`No definition is registered for references of kind "${kind}"`);
  clog('error', 'refkinds', 'reference kind has no definition', {kind, registered: [...defs.keys()]}, err);
  throw err;
}

/** The kinds that have a definition, in registration order. */
export const registeredRefKinds = (): RefKind[] => [...defs.keys()];
