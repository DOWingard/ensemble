// Human-readable labels for comment references (comment overlay chip, chat chips). What each kind
// of reference shows is defined by its kind (refkinds/); these are the lookups the page uses.
import type {AssetKey, ProjectView, PromoView, Ref} from '../shared/types';
import {refKind} from './refkinds/registry';
import {useStudio} from './store';
import {fmtMinSec} from './time';

export const fmtTime = (seconds: number) => fmtMinSec(seconds, 2);

export const sceneTitle = (view: ProjectView | null, sceneId: string) => view?.project.scenes.find((s) => s.id === sceneId)?.title ?? sceneId;

/** "Short sh01 · <title>" for a promo asset. */
export const assetTitle = (promo: PromoView | null, a: AssetKey) => {
  const list = a.kind === 'short' ? promo?.shorts : promo?.thumbnails;
  const t = list?.find((x) => x.id === a.id)?.title;
  return `${a.kind === 'short' ? 'Short' : 'Thumbnail'} ${a.id}${t && t !== a.id ? ` · ${t}` : ''}`;
};

export const refLabel = (ref: Ref, view: ProjectView | null, promo: PromoView | null = null): string => refKind(ref.kind).label(ref, {view, promo, state: useStudio.getState()});

/** Which small drawn icon stands for a reference (the shapes are in the style sheet, `.ref-ic-*`). */
export const refIcon = (ref: Ref): string => refKind(ref.kind).icon(ref);

/** Hits of a point/region ref (none for whole-scene and whole-asset refs). */
export const refHits = (ref: Ref) => refKind(ref.kind).hits(ref);

/** Identity of what a reference points at (hits excluded: they can differ between identical clicks). */
export const refKey = (ref: Ref): string => refKind(ref.kind).key(ref);

/** Whether what a reference points at is still there (true while that cannot be known yet). */
export const refExists = (ref: Ref, view: ProjectView | null, promo: PromoView | null): boolean => refKind(ref.kind).exists(ref, {view, promo, state: useStudio.getState()});

/** The comment card's prompt for a reference. */
export const refPlaceholder = (ref: Ref): string => refKind(ref.kind).placeholder(ref);

/** Whether the comment card may send the reference without text. */
export const refCanSendEmpty = (ref: Ref): boolean => refKind(ref.kind).canSendEmpty?.(ref) ?? false;
