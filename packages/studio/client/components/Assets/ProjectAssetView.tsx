// The viewer area of the Assets tab while a project asset is selected: its still fitted to the
// stage (or a live page, when one is registered), with its category, stack, what it is to the
// Channelverse, its description and the scenes that use it. The Shorts and thumbnails viewer
// stays mounted behind it, so its player and loaded modules survive the detour.
import {Component, useSyncExternalStore, type ComponentType, type ReactNode} from 'react';
import type {ProjectAsset} from '../../../shared/types';
import {clog} from '../../log';
import {useStudio} from '../../store';
import {assetStackName, assetStateMark, assetStateText, findProjectAsset} from '../../store/projectAssets';
import {ProjectAssetStill} from './ProjectAssetSections';

export type ProjectAssetStage = ComponentType<{asset: ProjectAsset}>;

let stage: ProjectAssetStage | null = null;
const listeners = new Set<() => void>();
const subscribeStage = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
const currentStage = () => stage;

/** Shows `Stage` in place of the still (a later registration replaces an earlier one). Returns
 * the unregister function. */
export function registerProjectAssetStage(Stage: ProjectAssetStage): () => void {
  if (stage && stage !== Stage) clog('debug', 'assets', 'project asset stage replaced');
  stage = Stage;
  listeners.forEach((fn) => fn());
  return () => {
    if (stage !== Stage) return;
    stage = null;
    listeners.forEach((fn) => fn());
  };
}

/** A live page that throws falls back to the still for that asset. */
class StageBoundary extends Component<{asset: ProjectAsset; children: ReactNode}, {error: Error | null}> {
  state = {error: null as Error | null};
  static getDerivedStateFromError(error: Error) {
    return {error};
  }
  componentDidCatch(error: Error) {
    clog('error', 'assets', 'project asset page crashed; showing its still', {asset: this.props.asset.id}, error);
  }
  render() {
    return this.state.error ? <ProjectAssetStill asset={this.props.asset} className="pav-still" /> : this.props.children;
  }
}

export function ProjectAssetView() {
  const sel = useStudio((s) => s.projectAssetSel);
  const view = useStudio((s) => s.projectAssets);
  const Stage = useSyncExternalStore(subscribeStage, currentStage);
  const asset = findProjectAsset(view, sel);
  if (!asset) return null;
  const category = view?.categories.find((c) => c.id === asset.category)?.label ?? asset.category;
  const state = assetStateText(asset);
  return (
    <section className="panel area-viewer viewer project-asset-view" aria-label={`${category}: ${asset.id}`}>
      <div className="viewer-head">
        <span className="vh-id">{asset.id}</span>
        <span className="vh-title">{category}</span>
        <span className="vh-dim">{assetStackName(asset.stack)}</span>
        <span className="vh-spacer" />
        <span className={`vh-status pa-state is-${asset.state}`} title={state}>
          {assetStateMark(asset.state)}
        </span>
        <button type="button" className="en-btn en-btn-sm en-btn-ghost" title="Back to the Shorts and thumbnails" onClick={() => useStudio.getState().selectProjectAsset(null)}>
          Close
        </button>
      </div>
      <div className="viewer-stage pav-stage">
        {Stage ? (
          <StageBoundary key={asset.id} asset={asset}>
            <Stage asset={asset} />
          </StageBoundary>
        ) : (
          <ProjectAssetStill asset={asset} className="pav-still" />
        )}
      </div>
      <div className="pav-info">
        <p className="pav-state">{state}</p>
        <p className={`pav-desc${asset.description ? '' : ' is-empty'}`}>{asset.description || 'No description yet.'}</p>
        {asset.scenes.length ? <p className="pav-scenes">Used in {asset.scenes.join(', ')}</p> : <p className="pav-scenes is-empty">No scene uses it yet.</p>}
      </div>
    </section>
  );
}
