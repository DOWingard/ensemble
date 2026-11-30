// The Shorts and thumbnails made from the video, the last two sections of the Assets tab. Each
// section has its generate button (one Short per press; three thumbnail variants per press, for
// YouTube's three-way Test & Compare), an optional direction for the agent, the running jobs, and
// the assets. Left click shows an asset in the viewer; right click opens its menu.
import {useState, type KeyboardEvent, type MouseEvent} from 'react';
import type {AssetKind, AssetView, PromoJob} from '../../../shared/types';
import {clog} from '../../log';
import {useStudio} from '../../store';
import {Hourglass} from '../Hourglass';
import {ErrorBadge} from '../sceneBits';
import {openContextMenu} from '../../menu/state';
import {assetStatusText, isAssetBusy} from './assetUtils';

const SECTION: Record<AssetKind, {id: string; title: string; button: string; hint: string; empty: string}> = {
  short: {
    id: 'shorts',
    title: 'Shorts',
    button: 'Generate Short',
    hint: 'One vertical Short (15–45 s) cut live from the scenes, with a hook and captions.',
    empty: 'No Shorts yet.',
  },
  thumbnail: {
    id: 'thumbnails',
    title: 'Thumbnails',
    button: 'Generate 3 thumbnails',
    hint: 'Three distinct variants for YouTube Test & Compare.',
    empty: 'No thumbnails yet.',
  },
};

const ago = (iso: string) => {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
};

function JobRow({job}: {job: PromoJob}) {
  const stop = useStudio((s) => s.stopPromoJob);
  if (job.state === 'running') {
    const detail = job.stopping ? 'Stopping' : job.detail;
    return (
      <div className="asset-job" role="status">
        <Hourglass size={16} tone="agent" />
        <span className="asset-job-text" title={detail}>
          {job.kind === 'short' ? 'Writing' : 'Designing'} {job.assets.join(', ')}
          {detail ? <span className="asset-job-detail"> · {detail}</span> : null}
        </span>
        <button
          type="button"
          className="en-btn en-btn-sm en-btn-ghost"
          disabled={job.stopping}
          onClick={() => void stop(job.id)}
          title={job.stopping ? 'Stopping: the agent is winding down' : 'Stop this job (files written so far are kept)'}
        >
          {job.stopping ? 'Stopping…' : 'Stop'}
        </button>
      </div>
    );
  }
  return (
    <div className="asset-job asset-job-failed" role="alert" title={job.error}>
      <span className="asset-job-text">
        {job.state === 'stopped' ? 'Stopped' : 'Failed'}: {job.error ?? 'no detail'}
      </span>
    </div>
  );
}

function DeleteButton({asset}: {asset: AssetView}) {
  const [armed, setArmed] = useState(false);
  const del = useStudio((s) => s.deleteAsset);
  return (
    <button
      type="button"
      className={`asset-del${armed ? ' is-armed' : ''}`}
      disabled={isAssetBusy(asset)}
      title={isAssetBusy(asset) ? `${asset.id} is busy; delete it when it finishes` : armed ? `Click again to delete ${asset.id}` : `Delete ${asset.id}`}
      aria-label={armed ? `Confirm deleting ${asset.id}` : `Delete ${asset.id}`}
      onClick={(e) => {
        e.stopPropagation();
        if (!armed) {
          setArmed(true);
          return;
        }
        setArmed(false);
        void del(asset);
      }}
      onBlur={() => setArmed(false)}
    >
      {armed ? 'Delete?' : '×'}
    </button>
  );
}

function AssetItem({asset, selected}: {asset: AssetView; selected: boolean}) {
  const select = () => useStudio.getState().selectAsset(asset);
  const onContext = (e: MouseEvent<HTMLDivElement>) => {
    select();
    openContextMenu(e, 'promo-asset', {key: {kind: asset.kind, id: asset.id}});
    clog('info', 'assets', 'asset menu opened from the list', {asset: asset.id});
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      select();
    }
  };
  const status = assetStatusText(asset);
  const poster = asset.posterUrl ?? (asset.kind === 'thumbnail' ? asset.render?.url : undefined);
  return (
    <div
      className={`asset-item asset-item-${asset.kind}${selected ? ' is-selected' : ''}`}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      onClick={select}
      onContextMenu={onContext}
      onKeyDown={onKey}
      title={`${asset.id} · ${asset.title}\nClick to view · right-click to comment`}
    >
      <div className="asset-thumb">
        {poster ? <img src={poster} alt="" loading="lazy" /> : <span className="asset-thumb-none">{asset.id}</span>}
        {isAssetBusy(asset) ? (
          <span className="asset-thumb-busy">
            <Hourglass size={18} tone={asset.status === 'generating' ? 'agent' : 'accent'} label={status} />
          </span>
        ) : null}
      </div>
      <div className="asset-meta">
        <div className="asset-name">
          <span className="asset-id">{asset.id}</span>
          {asset.status === 'error' ? <ErrorBadge error={asset.error} /> : null}
        </div>
        <div className="asset-title">{asset.title}</div>
        <div className="asset-sub">
          {asset.kind === 'short' && asset.seconds ? `${asset.seconds} s · ` : ''}
          {status || (asset.render ? `rendered ${ago(asset.render.renderedAt)}` : '')}
        </div>
      </div>
      <DeleteButton asset={asset} />
    </div>
  );
}

function Section({kind}: {kind: AssetKind}) {
  const promo = useStudio((s) => s.promo);
  const sel = useStudio((s) => s.assetSel);
  const projectSel = useStudio((s) => s.projectAssetSel !== null);
  const generate = useStudio((s) => s.generateAssets);
  const blocked = useStudio((s): string | null => {
    const v = s.view;
    if (!v) return 'No project open';
    if (v.project.build.state === 'running') return 'Available when the build has finished';
    if (!v.clips.some((c) => c.sceneId)) return 'Place scenes in the timeline first';
    return null;
  });
  const [notes, setNotes] = useState('');
  const [starting, setStarting] = useState(false);
  const info = SECTION[kind];
  const items = [...((kind === 'short' ? promo?.shorts : promo?.thumbnails) ?? [])].reverse();
  const jobs = (promo?.jobs ?? []).filter((j) => j.kind === kind && (j.state === 'running' || ((j.state === 'failed' || j.state === 'stopped') && j.error)));
  const shownJobs = [...jobs.filter((j) => j.state === 'running'), ...jobs.filter((j) => j.state !== 'running').slice(-1)];

  const start = async () => {
    setStarting(true);
    try {
      await generate(kind, notes);
      setNotes('');
    } finally {
      setStarting(false);
    }
  };

  return (
    <section id={`assets-cat-${info.id}`} className="asset-section" aria-label={info.title}>
      <div className="asset-section-head">
        <h3>{info.title}</h3>
        {promo ? <span className="asset-count">({items.length})</span> : null}
      </div>
      <button type="button" className="en-btn en-btn-primary asset-gen" disabled={!!blocked || starting} title={blocked ?? info.hint} onClick={() => void start()}>
        {info.button}
      </button>
      <input
        className="en-input asset-notes"
        value={notes}
        placeholder="Direction for the agent (optional)"
        aria-label={`Direction for the ${kind} agent`}
        maxLength={600}
        onChange={(e) => setNotes(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !blocked && !starting) void start();
        }}
      />
      {shownJobs.map((j) => (
        <JobRow key={j.id} job={j} />
      ))}
      <div className="asset-list">
        {!promo ? (
          <div className="asset-empty">Loading…</div>
        ) : items.length ? (
          items.map((a) => <AssetItem key={a.id} asset={a} selected={!projectSel && sel?.kind === a.kind && sel.id === a.id} />)
        ) : (
          <div className="asset-empty">{info.empty}</div>
        )}
      </div>
    </section>
  );
}

/** Shorts, then thumbnails; until the promo list has loaded each says so. */
export function PromoSections() {
  return (
    <>
      <Section kind="short" />
      <Section kind="thumbnail" />
    </>
  );
}
