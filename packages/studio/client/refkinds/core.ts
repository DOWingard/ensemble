// The reference kinds every part of the studio knows: a long-form scene, a point or a region of
// one of its frames, and a promo asset (Short or thumbnail) as a whole, at a point or in a region.
import type {AssetKey, ProjectView, PromoView} from '../../shared/types';
import {jumpToAssetRef, jumpToSceneRef} from '../components/Chat/refNav';
import {assetTitle, fmtTime, sceneTitle} from '../refs';
import {registerRefKind} from './registry';

declare module './registry' {
  interface RefKindOwners {
    scene: true;
    point: true;
    region: true;
    asset: true;
    'asset-point': true;
    'asset-region': true;
  }
}

const fpsOf = (view: ProjectView | null) => view?.project.fps ?? 60;
const sceneHead = (view: ProjectView | null, sceneId: string) => `${sceneId} · ${sceneTitle(view, sceneId)}`;
const sceneExists = (view: ProjectView | null, sceneId: string) => !view || view.project.scenes.some((s) => s.id === sceneId);
const assetExists = (promo: PromoView | null, a: AssetKey) => !promo || (a.kind === 'short' ? promo.shorts : promo.thumbnails).some((x) => x.id === a.id);
/** A Short has a moment; a thumbnail is one picture. */
const assetMoment = (a: AssetKey, frame: number, view: ProjectView | null) => (a.kind === 'short' ? ` @ ${fmtTime(frame / fpsOf(view))}` : '');

const SCENE = {where: 'Click to show it in the player', gone: 'This scene no longer exists'};
const ASSET = {where: 'Click to show it in the Assets tab', gone: 'This asset no longer exists'};
const SPOT = 'What about this spot?';
const AREA = 'What about this area?';

registerRefKind({
  kind: 'scene',
  name: 'Scene',
  chipClass: 'scene',
  icon: () => 'scene',
  key: (r) => `scene:${r.sceneId}:${r.source}:${r.slot ?? ''}:${r.want ?? ''}`,
  label: (r, {view}) => sceneHead(view, r.sceneId),
  hits: () => [],
  exists: (r, {view}) => sceneExists(view, r.sceneId),
  ...SCENE,
  // A request for the sound of a scene means "sounds that fit it" when nothing is typed.
  placeholder: (r) => (r.want === 'sound' ? 'What should this scene sound like? (leave empty for sounds that fit the scene)' : 'What should change in this scene?'),
  canSendEmpty: (r) => r.want === 'sound',
  jump: jumpToSceneRef,
});

registerRefKind({
  kind: 'point',
  name: 'Point',
  chipClass: 'point',
  icon: () => 'point',
  key: (r) => `point:${r.sceneId}:${r.frame}:${r.x},${r.y}`,
  label: (r, {view}) => `${sceneHead(view, r.sceneId)} @ ${fmtTime(r.frame / fpsOf(view))} · (${Math.round(r.x)}, ${Math.round(r.y)})`,
  hits: (r) => r.hits,
  exists: (r, {view}) => sceneExists(view, r.sceneId),
  ...SCENE,
  placeholder: () => SPOT,
  jump: jumpToSceneRef,
});

registerRefKind({
  kind: 'region',
  name: 'Region',
  chipClass: 'region',
  icon: () => 'region',
  key: (r) => `region:${r.sceneId}:${r.frame}:${r.bbox.x},${r.bbox.y},${r.bbox.w},${r.bbox.h}:${r.polygon.length}`,
  label: (r, {view}) => `${sceneHead(view, r.sceneId)} @ ${fmtTime(r.frame / fpsOf(view))} · region ${Math.round(r.bbox.w)}×${Math.round(r.bbox.h)}`,
  hits: (r) => r.hits,
  exists: (r, {view}) => sceneExists(view, r.sceneId),
  ...SCENE,
  placeholder: () => AREA,
  jump: jumpToSceneRef,
});

registerRefKind({
  kind: 'asset',
  name: 'Asset',
  chipClass: 'asset',
  icon: (r) => (r.asset.kind === 'short' ? 'short' : 'thumbnail'),
  key: (r) => `asset:${r.asset.id}`,
  label: (r, {promo}) => assetTitle(promo, r.asset),
  hits: () => [],
  exists: (r, {promo}) => assetExists(promo, r.asset),
  ...ASSET,
  placeholder: (r) => `What should change in this ${r.asset.kind}?`,
  jump: jumpToAssetRef,
});

registerRefKind({
  kind: 'asset-point',
  name: 'Asset point',
  chipClass: 'point',
  icon: () => 'point',
  key: (r) => `asset-point:${r.asset.id}:${r.frame}:${r.x},${r.y}`,
  label: (r, {view, promo}) => `${assetTitle(promo, r.asset)}${assetMoment(r.asset, r.frame, view)} · (${Math.round(r.x)}, ${Math.round(r.y)})`,
  hits: (r) => r.hits,
  exists: (r, {promo}) => assetExists(promo, r.asset),
  ...ASSET,
  placeholder: () => SPOT,
  jump: jumpToAssetRef,
});

registerRefKind({
  kind: 'asset-region',
  name: 'Asset region',
  chipClass: 'region',
  icon: () => 'region',
  key: (r) => `asset-region:${r.asset.id}:${r.frame}:${r.bbox.x},${r.bbox.y},${r.bbox.w},${r.bbox.h}:${r.polygon.length}`,
  label: (r, {view, promo}) => `${assetTitle(promo, r.asset)}${assetMoment(r.asset, r.frame, view)} · region ${Math.round(r.bbox.w)}×${Math.round(r.bbox.h)}`,
  hits: (r) => r.hits,
  exists: (r, {promo}) => assetExists(promo, r.asset),
  ...ASSET,
  placeholder: () => AREA,
  jump: jumpToAssetRef,
});
