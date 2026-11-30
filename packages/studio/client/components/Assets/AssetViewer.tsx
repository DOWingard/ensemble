// The Assets tab viewer: a @remotion/player running the selected Short or thumbnail from its source
// (promo/<kind>/<id>/*.tsx, hot-reloaded), with the real scenes playing inside it through
// @studio/promo. Pointing at things works as in the Studio tab: right click comments on a spot, the
// lasso tool on a drawn region, and both open the comment overlay with an asset ref (asset pixels,
// the asset's own frame) so the agent edits that asset's file.
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Player, type PlayerRef} from '@remotion/player';
import {AbsoluteFill} from 'remotion';
import {S} from '@stack/style';
import {ASSET_FORMAT, type AssetView, type Ref} from '../../../shared/types';
import {PromoProvider, type PromoProject} from '../../../runtime/promo';
import {useStudio} from '../../store';
import {useProjectMixUrl} from '../../audio';
import {freshUrl, sceneModuleUrl, useSceneEntries} from '../../scenes';
import {compositionGeometry, findCompositionElement, hitsAtPoint, hitsInPolygon, polygonBBox, registerChainRoot} from '../../hittest';
import {setKeyActions, type KeyActions} from '../../keys';
import {clog} from '../../log';
import {fmtTime} from '../../refs';
import {Hourglass} from '../Hourglass';
import {LassoLayer, type LassoHandle, type Marker} from '../Viewer/LassoLayer';
import {IconMuted, IconPause, IconPlay, IconVolume} from '../Viewer/icons';
import {assetStatusText, findAsset, isAssetBusy} from './assetUtils';
import './Assets.css';

type AssetCompProps = {Component: React.ComponentType; project: PromoProject};

/** The Player's composition: the asset inside the promo context. Registered as a hit-test root so
 * comments name the asset's own components (headline, captions…) as well as scene components. */
const AssetRoot: React.FC<AssetCompProps> = ({Component, project}) => (
  <AbsoluteFill style={{backgroundColor: S.surface.canvas}}>
    <PromoProvider value={project}>
      <Component />
    </PromoProvider>
  </AbsoluteFill>
);
registerChainRoot(AssetRoot);

type ModState = {url: string; Component?: React.ComponentType; error?: string};

/** Imports the asset module; a new `reloadKey` re-imports it under a fresh URL. */
const useAssetModule = (dir: string | null, file: string | null, reloadKey: string): ModState | null => {
  const [state, setState] = useState<ModState | null>(null);
  useEffect(() => {
    if (!dir || !file) {
      setState(null);
      return;
    }
    let live = true;
    const url = freshUrl(sceneModuleUrl(dir, file));
    const t0 = performance.now();
    setState({url});
    import(/* @vite-ignore */ url)
      .then((mod: {default?: unknown}) => {
        if (!live) return;
        const C = mod?.default;
        if (typeof C !== 'function') throw new Error(`${file} must default-export a function component (got ${C === undefined ? 'no default export' : typeof C})`);
        setState({url, Component: C as React.ComponentType});
        clog('info', 'assets', 'asset module loaded', {file, url, ms: Math.round(performance.now() - t0)});
      })
      .catch((err: unknown) => {
        if (!live) return;
        const message = err instanceof Error ? err.message : String(err);
        setState({url, error: message});
        clog('error', 'assets', 'asset module failed to load', {file, url}, err);
      });
    return () => {
      live = false;
    };
  }, [dir, file, reloadKey]);
  return state;
};

/** Changes whenever the asset's source was (re)written: a generation job finished, or the agent
 * edited it (the studio queues a render after every edit). */
const useSourceVersion = (a: AssetView | null) => {
  const prev = useRef<{id: string; status: string} | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!a) return;
    const p = prev.current;
    prev.current = {id: a.id, status: a.status};
    if (!p || p.id !== a.id) return;
    const written = (p.status === 'generating' && a.status !== 'generating') || (a.status === 'queued' && p.status !== 'queued');
    if (written) {
      clog('debug', 'assets', 'asset source changed; re-importing', {asset: a.id, from: p.status, to: a.status});
      setVersion((v) => v + 1);
    }
  }, [a?.id, a?.status]); // eslint-disable-line react-hooks/exhaustive-deps
  return version;
};

const sameRef = (a: Ref, b: Ref) => a === b || JSON.stringify(a) === JSON.stringify(b);

export function AssetViewer() {
  const view = useStudio((s) => s.view);
  const timings = useStudio((s) => s.timings);
  const promo = useStudio((s) => s.promo);
  const sel = useStudio((s) => s.assetSel);
  const tool = useStudio((s) => s.tool);
  const comment = useStudio((s) => s.comment);
  const tab = useStudio((s) => s.tab);
  // A selected project asset is shown in this viewer's place; this one stays mounted behind it.
  const behind = useStudio((s) => s.projectAssetSel !== null);
  const entries = useSceneEntries(view);
  const asset = findAsset(promo, sel);

  const [retry, setRetry] = useState(0);
  const version = useSourceVersion(asset);
  const generating = asset?.status === 'generating';
  const mod = useAssetModule(view?.dir ?? null, asset && !generating ? asset.file : null, `${version}:${retry}`);

  const playerRef = useRef<PlayerRef>(null);
  const lassoRef = useRef<LassoHandle>(null);
  const [marker, setMarker] = useState<Marker | null>(null);
  const [playing, setPlaying] = useState(false);
  const [frame, setFrame] = useState(0);
  const [muted, setMuted] = useState(false);

  const fps = view?.project.fps ?? 60;
  const fmt = asset ? ASSET_FORMAT[asset.kind] : ASSET_FORMAT.short;
  const isShort = asset?.kind === 'short';
  const duration = isShort ? Math.max(1, Math.round((asset?.seconds ?? 15) * fps)) : 1;

  const mixUrl = useProjectMixUrl(view, tab === 'assets' && isShort);
  const audioSrc = mixUrl ?? view?.audioUrl ?? null;
  const project = useMemo<PromoProject | null>(
    () =>
      view && timings
        ? {clips: view.clips, scenes: entries, timings, audioSrc, width: view.project.width, height: view.project.height, catchErrors: true}
        : null,
    [view?.clips, audioSrc, view?.project.width, view?.project.height, entries, timings], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const inputProps = useMemo<AssetCompProps | null>(() => (mod?.Component && project ? {Component: mod.Component, project} : null), [mod?.Component, project]);
  const ready = !!inputProps && !!asset;

  // Player events drive the transport UI.
  useEffect(() => {
    const p = playerRef.current;
    if (!p || !ready) return;
    const onFrame = (e: {detail: {frame: number}}) => setFrame(e.detail.frame);
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    const onError = (e: {detail: {error: Error}}) => clog('error', 'assets', 'asset preview crashed', {asset: asset?.id}, e.detail.error);
    p.addEventListener('frameupdate', onFrame);
    p.addEventListener('play', onPlay);
    p.addEventListener('pause', onPause);
    p.addEventListener('error', onError);
    return () => {
      p.removeEventListener('frameupdate', onFrame);
      p.removeEventListener('play', onPlay);
      p.removeEventListener('pause', onPause);
      p.removeEventListener('error', onError);
    };
  }, [ready, mod?.url]); // eslint-disable-line react-hooks/exhaustive-deps

  // A new asset starts paused at its first frame, or at the frame a chat ref asked for.
  useEffect(() => {
    setPlaying(false);
    const p = playerRef.current;
    const target = Math.min(Math.max(0, sel?.frame ?? 0), duration - 1);
    setFrame(target);
    if (p && ready) {
      p.pause();
      p.seekTo(target);
    }
  }, [sel?.id, sel?.n, ready, mod?.url]); // eslint-disable-line react-hooks/exhaustive-deps

  // Leaving the tab stops playback (the Studio tab has its own player and voiceover).
  useEffect(() => {
    if (tab !== 'assets') playerRef.current?.pause();
  }, [tab]);

  useEffect(() => {
    if (behind) playerRef.current?.pause();
  }, [behind]);

  useEffect(() => {
    if (tool !== 'lasso') lassoRef.current?.cancel();
  }, [tool]);

  useEffect(() => {
    if (marker && !(comment && sameRef(comment.ref, marker.ref))) setMarker(null);
  }, [comment, marker]);

  const geometry = useCallback(() => {
    const el = findCompositionElement(playerRef.current?.getContainerNode());
    return el ? compositionGeometry(el) : null;
  }, []);

  /** Pauses and returns the asset frame being shown (thumbnails: 0). */
  const pauseAt = () => {
    const p = playerRef.current;
    if (!p) return 0;
    p.pause();
    return isShort ? p.getCurrentFrame() : 0;
  };

  // ---------------------------------------------------------------- keyboard
  const actionsRef = useRef<KeyActions | null>(null);
  actionsRef.current = {
    togglePlay: () => {
      if (!isShort) return;
      const p = playerRef.current;
      if (p?.isPlaying()) p.pause();
      else p?.play();
    },
    stepFrames: (n) => {
      const p = playerRef.current;
      if (!p || !isShort) return;
      p.pause();
      p.seekTo(Math.min(duration - 1, Math.max(0, p.getCurrentFrame() + n)));
    },
    stepSeconds: (n) => actionsRef.current?.stepFrames(Math.round(n * fps)),
    prevScene: () => stepAsset(-1),
    nextScene: () => stepAsset(1),
    cancel: () => {
      const s = useStudio.getState();
      if (lassoRef.current?.cancel()) return;
      if (s.comment) s.closeComment();
      else if (s.tool !== 'pointer') s.setTool('pointer');
    },
  };
  const stepAsset = (d: number) => {
    const s = useStudio.getState();
    if (!s.promo || !asset) return;
    const all = [...s.promo.shorts, ...s.promo.thumbnails];
    const i = all.findIndex((a) => a.id === asset.id);
    const next = all[i + d];
    if (next) s.selectAsset(next);
  };
  useEffect(() => {
    if (tab !== 'assets' || behind) return;
    setKeyActions('assets', {
      togglePlay: () => actionsRef.current?.togglePlay(),
      stepFrames: (n) => actionsRef.current?.stepFrames(n),
      stepSeconds: (n) => actionsRef.current?.stepSeconds(n),
      prevScene: () => actionsRef.current?.prevScene(),
      nextScene: () => actionsRef.current?.nextScene(),
      cancel: () => actionsRef.current?.cancel(),
    });
    return () => setKeyActions('assets', null);
  }, [tab, behind]);

  // ---------------------------------------------------------------- pointing at things
  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    if (!asset || lassoRef.current?.drawing()) return;
    const geo = geometry();
    if (!geo) {
      clog('warn', 'assets', 'right click ignored: composition element not found', {asset: asset.id});
      return;
    }
    const pt = geo.toComp(e.clientX, e.clientY);
    if (pt.x < 0 || pt.y < 0 || pt.x > geo.width || pt.y > geo.height) return;
    const f = pauseAt();
    const x = Math.round(pt.x);
    const y = Math.round(pt.y);
    const hits = hitsAtPoint(geo.el, pt.x, pt.y);
    const ref: Ref = {kind: 'asset-point', asset: {kind: asset.kind, id: asset.id}, frame: f, x, y, hits};
    setMarker({kind: 'point', ref, x, y});
    useStudio.getState().openComment(ref, {x: e.clientX, y: e.clientY});
    clog('info', 'assets', 'point comment opened', {asset: asset.id, frame: f, x, y, hits: hits.length});
  };

  const onLassoComplete = (polygon: [number, number][]) => {
    if (!asset) return;
    const geo = geometry();
    if (!geo) {
      clog('warn', 'assets', 'selection dropped: composition element not found', {asset: asset.id, points: polygon.length});
      return;
    }
    const f = pauseAt();
    const bbox = polygonBBox(polygon);
    const hits = hitsInPolygon(geo.el, polygon);
    const ref: Ref = {kind: 'asset-region', asset: {kind: asset.kind, id: asset.id}, frame: f, polygon, bbox, hits};
    setMarker({kind: 'region', ref, polygon});
    const anchor = geo.toClient(bbox.x + bbox.w, bbox.y);
    useStudio.getState().openComment(ref, {x: Math.round(anchor.x), y: Math.round(anchor.y)});
    clog('info', 'assets', 'region comment opened', {asset: asset.id, frame: f, bbox, points: polygon.length, hits: hits.length});
  };

  const commentWhole = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (!asset) return;
    const r = e.currentTarget.getBoundingClientRect();
    useStudio.getState().openComment({kind: 'asset', asset: {kind: asset.kind, id: asset.id}}, {x: Math.round(r.left), y: Math.round(r.bottom)});
  };

  const onStageClick = (e: React.MouseEvent) => {
    if (e.button !== 0 || tool !== 'pointer' || !isShort) return;
    actionsRef.current?.togglePlay();
  };

  // ---------------------------------------------------------------- render
  const viewerClass = `panel area-viewer viewer asset-viewer${behind ? ' is-behind' : ''}`;
  if (!view) return <div className={viewerClass} />;
  const visibleMarker = marker && comment && sameRef(comment.ref, marker.ref) ? marker : null;
  const aspect = fmt.width / fmt.height;

  let body: React.ReactNode;
  if (!asset) {
    body = (
      <div className="viewer-empty">
        <div className="ve-title">No Shorts or thumbnails yet</div>
        <div className="ve-detail">Generate a Short or three thumbnail variants from the panel on the left. The agent builds them from this video's scenes, cast and narration.</div>
      </div>
    );
  } else if (generating) {
    body = (
      <div className="viewer-empty">
        <Hourglass size={34} tone="agent" />
        <div className="ve-title">The agent is writing {asset.id}…</div>
        <div className="ve-detail">It appears here when the file is written and checked. You can keep working in the Studio tab meanwhile.</div>
      </div>
    );
  } else if (mod?.error) {
    body = (
      <div className="viewer-empty">
        <div className="ve-title">{asset.file} could not be loaded</div>
        <div className="ve-detail asset-error-text">{mod.error}</div>
        <button type="button" className="en-btn en-btn-sm" onClick={() => setRetry((n) => n + 1)}>
          Try again
        </button>
      </div>
    );
  } else if (!timings) {
    body = (
      <div className="viewer-empty">
        <div className="ve-title">Waiting for the voice timings…</div>
      </div>
    );
  } else if (!ready) {
    body = (
      <div className="viewer-empty">
        <div className="ve-title">Loading {asset.id}…</div>
      </div>
    );
  } else {
    body = (
      <div className="viewer-box asset-box" style={{aspectRatio: `${fmt.width} / ${fmt.height}`, width: `min(100cqw, calc(100cqh * ${aspect}))`}} onContextMenu={onContextMenu}>
        <Player
          key={mod?.url}
          ref={playerRef}
          component={AssetRoot}
          inputProps={inputProps!}
          durationInFrames={duration}
          compositionWidth={fmt.width}
          compositionHeight={fmt.height}
          fps={fps}
          controls={false}
          clickToPlay={false}
          doubleClickToFullscreen={false}
          spaceKeyToPlayOrPause={false}
          allowFullscreen={false}
          loop
          initiallyMuted={muted}
          acknowledgeRemotionLicense
          logLevel="warn"
          style={{width: '100%', height: '100%'}}
          errorFallback={({error}) => (
            <div className="viewer-crash">
              <strong>The preview crashed</strong>
              <span>{error.message}</span>
            </div>
          )}
        />
        <div className={`viewer-hit${tool === 'lasso' ? ' is-lasso' : ''}`} onClick={onStageClick} />
        <LassoLayer
          ref={lassoRef}
          active={tool === 'lasso'}
          width={fmt.width}
          height={fmt.height}
          getGeometry={geometry}
          onStroke={() => playerRef.current?.pause()}
          onComplete={onLassoComplete}
          marker={visibleMarker}
        />
      </div>
    );
  }

  const status = asset ? assetStatusText(asset) : '';
  return (
    <div className={viewerClass}>
      <div className="viewer-head">
        {asset ? (
          <>
            <span className="vh-id">{asset.id}</span>
            <span className="vh-title">{asset.title}</span>
            <span className="vh-dim">{asset.kind === 'short' ? `Short · ${asset.seconds ?? '?'} s · 1080×1920` : 'Thumbnail · 1280×720'}</span>
            {status ? <span className={`en-tag${asset.status === 'error' ? ' asset-chip-error' : isAssetBusy(asset) ? ' en-tag-accent en-agent' : ''}`} title={asset.error}>{status}</span> : null}
          </>
        ) : (
          <span className="vh-title vh-dim">Assets</span>
        )}
        <span className="vh-spacer" />
        {ready && tool === 'lasso' ? <span className="vh-hint">Draw a loop around something to comment · Esc cancels</span> : null}
        {ready && tool === 'pointer' ? <span className="vh-hint vh-dim">Right-click to comment on a spot</span> : null}
        {asset && !generating ? (
          <div className="asset-actions">
            <button type="button" className="en-btn en-btn-sm" onClick={commentWhole} title={`Comment on the whole ${asset.kind}`}>
              Comment
            </button>
            <button
              type="button"
              className="en-btn en-btn-sm"
              disabled={asset.status === 'queued' || asset.status === 'rendering'}
              onClick={() => void useStudio.getState().renderAsset(asset)}
              title={asset.render?.fresh ? 'Render again' : 'Render the current source'}
            >
              {asset.render?.fresh ? 'Re-render' : 'Render'}
            </button>
            {asset.render ? (
              <a className="en-btn en-btn-sm" href={asset.render.url} download={`${asset.id}.${asset.kind === 'short' ? 'mp4' : 'jpg'}`} title={asset.render.fresh ? 'Download the upload file' : 'Download the last render (older than the source)'}>
                Download{asset.render.fresh ? '' : ' (old)'}
              </a>
            ) : null}
            {asset.master ? (
              <a className="en-btn en-btn-sm en-btn-ghost" href={asset.master.url} target="_blank" rel="noreferrer" title="The 1920×1080 PNG master">
                PNG
              </a>
            ) : null}
          </div>
        ) : null}
      </div>
      {asset?.status === 'error' && asset.error ? <div className="asset-error-bar" role="alert">{asset.error}</div> : null}
      <div className="viewer-stage">
        {body}
        {asset?.kind === 'thumbnail' && asset.render?.url && ready ? (
          <figure className="asset-feed" title="Roughly how big it shows in a phone feed">
            <img src={asset.render.url} alt="" />
            <figcaption>feed size</figcaption>
          </figure>
        ) : null}
      </div>
      {ready && isShort ? (
        <div className="asset-controls">
          <button type="button" className="en-btn en-btn-ghost en-btn-icon" aria-label={playing ? 'Pause (Space)' : 'Play (Space)'} title={playing ? 'Pause (Space)' : 'Play (Space)'} onClick={() => actionsRef.current?.togglePlay()}>
            {playing ? <IconPause /> : <IconPlay />}
          </button>
          <input
            type="range"
            className="asset-scrub"
            min={0}
            max={duration - 1}
            value={frame}
            aria-label="Position in the Short"
            onChange={(e) => {
              const f = Number(e.target.value);
              playerRef.current?.pause();
              playerRef.current?.seekTo(f);
              setFrame(f);
            }}
          />
          <span className="asset-time">
            {fmtTime(frame / fps)} / {fmtTime(duration / fps)}
          </span>
          <button
            type="button"
            className="en-btn en-btn-ghost en-btn-icon"
            aria-pressed={muted}
            aria-label={muted ? 'Unmute' : 'Mute'}
            title={muted ? 'Unmute' : 'Mute'}
            onClick={() => {
              const p = playerRef.current;
              if (!p) return;
              if (muted) p.unmute();
              else p.mute();
              setMuted(!muted);
            }}
          >
            {muted ? <IconMuted /> : <IconVolume />}
          </button>
        </div>
      ) : null}
    </div>
  );
}
