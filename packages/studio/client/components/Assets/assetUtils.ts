// Small helpers shared by the Assets tab's sidebar and viewer.
import type {AssetKey, AssetView, PromoView} from '../../../shared/types';

export const findAsset = (promo: PromoView | null, key: AssetKey | null): AssetView | null => {
  if (!promo || !key) return null;
  return (key.kind === 'short' ? promo.shorts : promo.thumbnails).find((a) => a.id === key.id) ?? null;
};

/** Status line of an asset; empty when it is rendered and current. */
export const assetStatusText = (a: AssetView): string => {
  switch (a.status) {
    case 'generating':
      return 'Being written';
    case 'queued':
      return 'Render queued';
    case 'rendering':
      return 'Rendering';
    case 'error':
      return 'Error';
    default:
      if (!a.render) return 'Not rendered';
      return a.render.fresh ? '' : 'Render outdated';
  }
};

export const isAssetBusy = (a: AssetView) => a.status === 'generating' || a.status === 'queued' || a.status === 'rendering';
