// Jumping to what a chat ref points at. Each reference kind says where it leads; the long-form
// scene kinds select the scene, then seek to the referenced frame (scene refs → clip start;
// point/region refs → clip start + scene-local frame), and the promo asset kinds open the asset in
// the Assets tab.
import type {Ref, SceneId} from '../../../shared/types';
import {timelineFor} from '../../../runtime/scene';
import {clog} from '../../log';
import {playback} from '../../playback';
import {refKind} from '../../refkinds/registry';
import {useStudio, type StudioState} from '../../store';

/** Global frame where `sceneId` starts: its placed clip, or (for a library scene previewed on its
 * own) the start of its narration beat — the same offset the viewer plays it at. */
const sceneStartFrame = (sceneId: SceneId): number | null => {
  const {view, timings} = useStudio.getState();
  if (!view) return null;
  const placed = view.clips.find((c) => c.sceneId === sceneId);
  if (placed) return placed.from;
  const meta = view.project.scenes.find((s) => s.id === sceneId);
  if (!meta) return null;
  const slot = view.clips.find((c) => c.beat === meta.beat && c.frames > 0);
  if (slot) return slot.from;
  if (!timings) return null;
  try {
    const t = timelineFor(timings, view.project.fps).scenes[meta.beat];
    return t ? Math.round(t.start * view.project.fps) : null;
  } catch (err) {
    clog('warn', 'chat.ref', 'could not resolve beat start from voice timings', {sceneId, beat: meta.beat}, err);
    return null;
  }
};

// The viewer swaps its in/out range on selection during the next React commit; seeking before that
// commit can be clamped to the previous scene's range, so the seek waits two animation frames.
const afterCommit = (fn: () => void) => requestAnimationFrame(() => requestAnimationFrame(fn));

type AssetRef = Extract<Ref, {kind: 'asset' | 'asset-point' | 'asset-region'}>;
type LongFormRef = Extract<Ref, {kind: 'scene' | 'point' | 'region'}>;

/** Opens a promo asset (and the frame of a point or region) in the Assets tab. */
export const jumpToAssetRef = (ref: AssetRef, state: StudioState): void => {
  const list = ref.asset.kind === 'short' ? state.promo?.shorts : state.promo?.thumbnails;
  if (state.promo && !list?.some((a) => a.id === ref.asset.id)) {
    clog('warn', 'chat.ref', 'ref points at an asset that no longer exists', {kind: ref.kind, asset: ref.asset.id});
    state.pushToast('warn', `${ref.asset.id} no longer exists in this project.`);
    return;
  }
  state.setTab('assets');
  state.selectAsset(ref.asset, ref.kind === 'asset' ? undefined : ref.frame);
  clog('debug', 'chat.ref', 'jumped to asset', {kind: ref.kind, asset: ref.asset.id});
};

/** Selects a long-form scene and seeks to the moment of a point or region. */
export const jumpToSceneRef = (ref: LongFormRef, state: StudioState): void => {
  const view = state.view;
  if (!view) {
    clog('warn', 'chat.ref', 'ref clicked without an open project', {kind: ref.kind, sceneId: ref.sceneId});
    return;
  }
  if (!view.project.scenes.some((s) => s.id === ref.sceneId)) {
    clog('warn', 'chat.ref', 'ref points at a scene that no longer exists', {kind: ref.kind, sceneId: ref.sceneId});
    state.pushToast('warn', `Scene ${ref.sceneId} no longer exists in this project.`);
    return;
  }
  try {
    if (ref.kind === 'scene') {
      state.selectScene(ref.sceneId);
      clog('debug', 'chat.ref', 'jumped to scene', {sceneId: ref.sceneId});
      return;
    }
    const start = sceneStartFrame(ref.sceneId);
    const target = start === null ? ref.globalFrame : start + ref.frame;
    if (start === null) clog('warn', 'chat.ref', 'scene start unknown, falling back to the recorded global frame', {sceneId: ref.sceneId, globalFrame: ref.globalFrame});
    const alreadySelected = state.selectedSceneId === ref.sceneId;
    state.selectScene(ref.sceneId, {seek: false});
    playback.pause();
    if (alreadySelected) playback.seek(target);
    else afterCommit(() => playback.seek(target));
    clog('debug', 'chat.ref', 'jumped to ref moment', {kind: ref.kind, sceneId: ref.sceneId, frame: ref.frame, target});
  } catch (err) {
    clog('error', 'chat.ref', 'failed to jump to ref', {kind: ref.kind, sceneId: ref.sceneId}, err);
  }
};

export const jumpToRef = (ref: Ref): void => {
  try {
    refKind(ref.kind).jump(ref, useStudio.getState());
  } catch (err) {
    clog('error', 'chat.ref', 'failed to jump to ref', {kind: ref.kind}, err);
  }
};
