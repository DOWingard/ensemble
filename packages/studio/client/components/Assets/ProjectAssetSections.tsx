// The first sections of the Assets tab: the characters, props and sets this project made that the
// Channelverse does not hold yet, one section per category. The three default categories are
// always there (loading, failed or empty), so the tab keeps its shape before the list arrives.
// Left click shows an asset in the viewer area; right click opens its menu.
import {useMemo, useState, type KeyboardEvent, type MouseEvent} from 'react';
import type {AssetCategoryView, ProjectAsset} from '../../../shared/types';
import {clog} from '../../log';
import {useStudio} from '../../store';
import {openContextMenu} from '../../menu/state';
import {assetSections, assetStackName, assetStateMark, assetStateText, emptyCategoryText, type ProjectAssetsState} from '../../store/projectAssets';

/** A project asset's still, or a neutral tile with its id when there is none or it fails to load. */
export function ProjectAssetStill({asset, className}: {asset: ProjectAsset; className?: string}) {
  const [failed, setFailed] = useState<string | null>(null);
  const url = asset.stillUrl;
  if (!url || failed === url) return <span className={`asset-thumb-none${className ? ` ${className}` : ''}`}>{asset.id}</span>;
  return (
    <img
      className={className}
      src={url}
      alt=""
      loading="lazy"
      draggable={false}
      onError={() => {
        clog('warn', 'assets', 'project asset still failed to load; showing a tile', {asset: asset.id, url});
        setFailed(url);
      }}
    />
  );
}

function ProjectAssetRow({asset, selected}: {asset: ProjectAsset; selected: boolean}) {
  const select = () => useStudio.getState().selectProjectAsset({category: asset.category, id: asset.id});
  const onContext = (e: MouseEvent<HTMLDivElement>) => {
    select();
    openContextMenu(e, 'project-asset', {category: asset.category, id: asset.id});
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      select();
    }
  };
  const state = assetStateText(asset);
  return (
    <div
      className={`asset-item pa-item${selected ? ' is-selected' : ''}`}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      onClick={select}
      onContextMenu={onContext}
      onKeyDown={onKey}
      title={`${asset.id} · ${state}\nClick to view`}
    >
      <div className="asset-thumb pa-thumb">
        <ProjectAssetStill asset={asset} />
      </div>
      <div className="asset-meta">
        <div className="asset-title">{asset.id}</div>
        <div className="asset-sub">
          {assetStackName(asset.stack)}
          <span className={`pa-state is-${asset.state}`} title={state}>
            {assetStateMark(asset.state)}
          </span>
        </div>
      </div>
    </div>
  );
}

function CategorySection({cat, first, state}: {cat: AssetCategoryView; first: boolean; state: ProjectAssetsState}) {
  const sel = useStudio((s) => s.projectAssetSel);
  const ready = state === 'ready';
  let body;
  if (state === 'failed') {
    body = first ? (
      <div className="asset-job-failed pa-failed" role="alert">
        <span>Could not load this project's assets.</span>
        <button type="button" className="en-btn en-btn-sm" onClick={() => void useStudio.getState().loadProjectAssets()}>
          Retry
        </button>
      </div>
    ) : null;
  } else if (!ready) {
    body = <div className="asset-empty">Loading…</div>;
  } else if (cat.items.length) {
    body = cat.items.map((a) => <ProjectAssetRow key={a.id} asset={a} selected={sel?.category === cat.id && sel.id === a.id} />);
  } else {
    body = <div className="asset-empty">{emptyCategoryText(cat.label)}</div>;
  }
  return (
    <section id={`assets-cat-${cat.id}`} className="asset-section pa-section" aria-label={cat.label}>
      <div className="asset-section-head">
        <h3>{cat.label}</h3>
        {ready ? <span className="asset-count">({cat.count})</span> : null}
      </div>
      <div className="asset-list">{body}</div>
    </section>
  );
}

export function ProjectAssetSections() {
  const view = useStudio((s) => s.projectAssets);
  const state = useStudio((s) => s.projectAssetsState);
  const sections = useMemo(() => assetSections(view), [view]);
  return (
    <>
      {sections.map((c, i) => (
        <CategorySection key={c.id} cat={c} first={i === 0} state={state} />
      ))}
    </>
  );
}
