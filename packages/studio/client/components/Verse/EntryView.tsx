// One entry of the Channelverse, opened: its page running live from the Channelverse's files, its
// variants, what it is (which the creator edits here), the videos it appears in and the versions
// it has had. Pointing at it works as in the editor: right click offers a comment on the spot or
// on the whole entry, the lasso comments on a region, and both go to the Channelverse's agent
// with a reference that names the entry.
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Player, type PlayerRef} from '@remotion/player';
import {SceneClip, type SceneClipProps} from '../../../runtime/composition';
import {VERSE_ID, VERSE_PAGE_FRAME, type CastKind, type ProjectView, type Ref, type VerseCard, type VersePatchBody, type VoiceTimings} from '../../../shared/types';
import {api} from '../../api';
import {compositionGeometry, findCompositionElement, hitsAtPoint, hitsInPolygon, polygonBBox} from '../../hittest';
import {setKeyActions} from '../../keys';
import {clog} from '../../log';
import {openContextMenu} from '../../menu/state';
import {useSceneEntries} from '../../scenes';
import {useStudio} from '../../store';
import {jobActive} from '../../store/verse';
import {loadedStyleHash} from '../../styleState';
import {Hourglass} from '../Hourglass';
import {IconPause, IconPlay} from '../Viewer/icons';
import {LassoLayer, type LassoHandle, type Marker} from '../Viewer/LassoLayer';
import {CAST_KIND_LIST, DESCRIPTION_MAX, KIND_LABEL, categoryOne, fmtWhen, originLine, pageBusy, pointable, shortVersion, stackLabel, stillOf, usesText, variantLabel} from './verseUtils';

// The pages share one timing file (a single beat with no words), fetched once per page load.
let timingsJob: Promise<VoiceTimings | null> | null = null;
const usePageTimings = (): VoiceTimings | null => {
  const [timings, setTimings] = useState<VoiceTimings | null>(null);
  useEffect(() => {
    let live = true;
    timingsJob ??= api.getTimings(VERSE_ID).catch((e) => {
      clog('error', 'verse', 'the timings of the Channelverse pages could not be loaded; no live page until the entry is opened again', {}, e);
      timingsJob = null;
      return null;
    });
    void timingsJob.then((t) => {
      if (live) setTimings(t);
    });
    return () => {
      live = false;
    };
  }, []);
  return timings;
};

/** True when this page draws with another style than the profile's (an open project that keeps an
 * older style): the live page then differs from the stills, which use the profile's. */
const useOtherStyle = (): boolean => {
  const [other, setOther] = useState(false);
  useEffect(() => {
    let live = true;
    api.projectStyle(VERSE_ID).then(
      (s) => {
        if (live) setOther(s.hash !== loadedStyleHash());
      },
      (e) => clog('warn', 'verse', 'could not compare the Channelverse style with the loaded one', {}, e),
    );
    return () => {
      live = false;
    };
  }, []);
  return other;
};

/** The marker of the comment card that is open on this page, if any. */
const markerOf = (ref: Ref | undefined, id: string, variant: string | undefined): Marker | null => {
  if (!ref || !variant) return null;
  if (ref.kind === 'member-point' && ref.member === id && ref.variant === variant) return {kind: 'point', ref, x: ref.x, y: ref.y};
  if (ref.kind === 'member-region' && ref.member === id && ref.variant === variant) return {kind: 'region', ref, polygon: ref.polygon};
  return null;
};

/** One request in flight per entry: its fields stay disabled until the answer. */
const usePatch = (id: string) => {
  const [busy, setBusy] = useState(false);
  const patch = async (body: VersePatchBody): Promise<boolean> => {
    setBusy(true);
    try {
      return await useStudio.getState().patchVerse(id, body);
    } finally {
      setBusy(false);
    }
  };
  return {busy, patch};
};

/** What it is, in one line: sent when the field is left, if it changed. */
function DescriptionField({card, busy, patch}: {card: VerseCard; busy: boolean; patch: (b: VersePatchBody) => Promise<boolean>}) {
  const [text, setText] = useState(card.description);
  useEffect(() => setText(card.description), [card.description, card.id]);
  const commit = async () => {
    const next = text.replace(/\s+/g, ' ').trim();
    if (next === card.description) return setText(card.description);
    if (!(await patch({description: next}))) setText(card.description);
  };
  return (
    <label className="verse-field">
      <span className="en-label">What it is</span>
      <textarea className="en-input" rows={2} maxLength={DESCRIPTION_MAX} value={text} disabled={busy} onChange={(e) => setText(e.target.value)} onBlur={() => void commit()} />
    </label>
  );
}

function Details({card}: {card: VerseCard}) {
  const view = useStudio((s) => s.verse);
  const {busy: asking, patch} = usePatch(card.id);
  // While the build job works the server takes no edits; the fields wait for it.
  const building = useStudio((s) => jobActive(s.verseBuild));
  const busy = asking || building;
  const history = [...card.history].reverse();
  const place = card.place;
  return (
    <aside className="verse-details" aria-label="About this entry" title={building ? 'The Channelverse is being built; its entries can be changed once the build stops or ends' : undefined}>
      <DescriptionField card={card} busy={busy} patch={patch} />
      <label className="verse-field">
        <span className="en-label">Category</span>
        <select className="en-input" value={card.category} disabled={busy} onChange={(e) => void patch({category: e.target.value})}>
          {(view?.categories ?? []).map((c) => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
        </select>
      </label>
      {card.form === 'member' && card.kind ? (
        <label className="verse-field">
          <span className="en-label">Kind</span>
          <select className="en-input" value={card.kind} disabled={busy} onChange={(e) => void patch({kind: e.target.value as CastKind})}>
            {CAST_KIND_LIST.map((k) => (
              <option key={k} value={k}>
                {KIND_LABEL[k]}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <div className="verse-field">
        <span className="en-label">Status</span>
        <div className="en-seg" role="group" aria-label="Status">
          {(['active', 'retired'] as const).map((st) => (
            <button
              key={st}
              type="button"
              className="en-seg-opt"
              aria-pressed={card.status === st}
              disabled={busy}
              onClick={() => card.status !== st && void patch({status: st})}
              title={st === 'retired' ? 'Later videos no longer use it; the ones that have it keep it' : 'Later videos may use it'}
            >
              {st}
            </button>
          ))}
        </div>
      </div>
      <div className="verse-field">
        <span className="verse-fact">Stack: {stackLabel(view, card.stack)}</span>
        {place ? (
          <span className="verse-fact">
            {place.dimension.toUpperCase()}
            {place.anchors.length ? ` · anchors: ${place.anchors.map((a) => a.name).join(', ')}` : ' · no named anchors'}
          </span>
        ) : null}
        {card.marks || card.cams ? (
          <span className="verse-fact">
            marks: {card.marks?.length ? card.marks.join(', ') : 'none'} · cams: {card.cams?.length ? card.cams.join(', ') : 'none'}
          </span>
        ) : null}
        <span className="verse-fact verse-files" title={card.files.join('\n')}>
          Files: {card.files.length ? card.files.join(', ') : 'none'}
        </span>
      </div>
      <div className="verse-field">
        <span className="en-label">Appears {usesText(card)}</span>
        {card.uses.length ? (
          <ul className="verse-list">
            {card.uses.map((u) => (
              <li key={u.projectId} title={u.projectId}>
                {u.name}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <div className="verse-field">
        <span className="en-label">Versions</span>
        <ul className="verse-list verse-versions">
          {history.map((h, i) => (
            <li key={`${h.version}:${h.at}`} className={i === 0 ? 'is-current' : undefined} title={h.version}>
              <span className="en-mono">{shortVersion(h.version)}</span>
              <span>{h.cause}</span>
              <span className="verse-when">{fmtWhen(h.at)}</span>
            </li>
          ))}
        </ul>
        <span className="verse-fact">{originLine(card)} Videos keep the version they were built with.</span>
      </div>
    </aside>
  );
}

const PageRoot: React.FC<SceneClipProps> = (p) => <SceneClip {...p} />;

export function EntryView({card, variant}: {card: VerseCard; variant: string}) {
  const project = useStudio((s) => s.verseProject);
  const view = useStudio((s) => s.verse);
  const tool = useStudio((s) => s.tool);
  const comment = useStudio((s) => s.comment);
  const timings = usePageTimings();
  const otherStyle = useOtherStyle();
  const page = card.pages.find((p) => p.variant === variant) ?? card.pages[0];
  const pageId = page?.sceneId ?? null;
  const spots = pointable(card, page);

  // Only the page shown is imported, however many entries the Channelverse has.
  const scenes = useMemo(() => (project?.project.scenes ?? []).filter((s) => s.id === pageId), [project?.project.scenes, pageId]);
  const only = useMemo<ProjectView | null>(() => (project ? {...project, project: {...project.project, scenes}} : null), [project, scenes]);
  const entries = useSceneEntries(only);
  const entry = pageId ? entries[pageId] : undefined;

  const playerRef = useRef<PlayerRef>(null);
  const lassoRef = useRef<LassoHandle>(null);
  const [playing, setPlaying] = useState(false);

  const fps = project?.project.fps ?? 30;
  const width = project?.project.width ?? 1920;
  const height = project?.project.height ?? 1080;
  const frames = Math.max(VERSE_PAGE_FRAME + 1, Math.round((timings?.audio.duration ?? 0) * fps));
  const inputProps = useMemo<SceneClipProps | null>(() => (entry && timings ? {entry, frames, timings} : null), [entry, frames, timings]);
  const ready = !!inputProps && !!entry?.Component;

  useEffect(() => {
    const p = playerRef.current;
    if (!p || !ready) return;
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    const onError = (e: {detail: {error: Error}}) => clog('error', 'verse', 'page preview crashed', {entry: card.id, page: pageId}, e.detail.error);
    p.addEventListener('play', onPlay);
    p.addEventListener('pause', onPause);
    p.addEventListener('error', onError);
    // A page opens paused on the frame its still shows.
    p.pause();
    p.seekTo(VERSE_PAGE_FRAME);
    setPlaying(false);
    return () => {
      p.removeEventListener('play', onPlay);
      p.removeEventListener('pause', onPause);
      p.removeEventListener('error', onError);
    };
  }, [ready, pageId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (tool !== 'lasso') lassoRef.current?.cancel();
  }, [tool]);

  const togglePlay = useCallback(() => {
    const p = playerRef.current;
    if (!p) return;
    if (p.isPlaying()) p.pause();
    else p.play();
  }, []);

  // Space plays the page; Esc cancels the innermost thing and at last goes back to the cards.
  useEffect(() => {
    const seekBy = (n: number) => {
      const p = playerRef.current;
      if (!p) return;
      p.pause();
      p.seekTo(Math.min(frames - 1, Math.max(0, p.getCurrentFrame() + n)));
    };
    setKeyActions('verse', {
      togglePlay,
      stepFrames: seekBy,
      stepSeconds: (n) => seekBy(Math.round(n * fps)),
      prevScene: () => undefined,
      nextScene: () => undefined,
      cancel: () => {
        const s = useStudio.getState();
        if (lassoRef.current?.cancel()) return;
        if (s.comment) s.closeComment();
        else if (s.tool !== 'pointer') s.setTool('pointer');
        else s.selectVerse(null);
      },
    });
    return () => setKeyActions('verse', null);
  }, [togglePlay, frames, fps]);

  const geometry = useCallback(() => {
    const el = findCompositionElement(playerRef.current?.getContainerNode());
    return el ? compositionGeometry(el) : null;
  }, []);
  const pauseAt = () => {
    const p = playerRef.current;
    if (!p) return VERSE_PAGE_FRAME;
    p.pause();
    return p.getCurrentFrame();
  };
  const whole: Ref = {kind: 'member', member: card.id};

  const onContextMenu = (e: React.MouseEvent) => {
    if (lassoRef.current?.drawing()) {
      e.preventDefault();
      return;
    }
    let point: Extract<Ref, {kind: 'member-point'}> | undefined;
    const geo = spots && page ? geometry() : null;
    if (geo && page) {
      const pt = geo.toComp(e.clientX, e.clientY);
      if (pt.x >= 0 && pt.y >= 0 && pt.x <= geo.width && pt.y <= geo.height) {
        const frame = pauseAt();
        point = {kind: 'member-point', member: card.id, variant: page.variant, frame, x: Math.round(pt.x), y: Math.round(pt.y), hits: hitsAtPoint(geo.el, pt.x, pt.y)};
        clog('debug', 'verse', 'spot under the right click', {entry: card.id, variant: page.variant, frame, x: point.x, y: point.y, hits: point.hits.length});
      }
    } else if (spots) clog('warn', 'verse', 'right click: composition element not found; offering the whole entry only', {entry: card.id});
    openContextMenu(e, 'verse-stage', {id: card.id, point});
  };

  const onLassoComplete = (polygon: [number, number][]) => {
    const geo = geometry();
    if (!geo || !page) {
      clog('warn', 'verse', 'selection dropped: composition element not found', {entry: card.id, points: polygon.length});
      return;
    }
    const frame = pauseAt();
    const bbox = polygonBBox(polygon);
    const anchor = geo.toClient(bbox.x + bbox.w, bbox.y);
    const at = {x: Math.round(anchor.x), y: Math.round(anchor.y)};
    if (!spots) return useStudio.getState().openComment(whole, at);
    const hits = hitsInPolygon(geo.el, polygon);
    const ref: Ref = {kind: 'member-region', member: card.id, variant: page.variant, frame, polygon, bbox, hits};
    useStudio.getState().openComment(ref, at);
    clog('info', 'verse', 'region comment opened', {entry: card.id, variant: page.variant, frame, bbox, hits: hits.length});
  };

  const commentWhole = (e: React.MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    useStudio.getState().openComment(whole, {x: Math.round(r.left), y: Math.round(r.bottom)});
  };

  const runtime = pageId ? project?.runtime[pageId] : undefined;
  const busy = page ? pageBusy(page, project) : false;
  const visibleMarker = markerOf(comment?.ref, card.id, page?.variant);
  const aspect = width / height;
  const still = page ? stillOf(page, project) : null;

  let body: React.ReactNode;
  if (!page) {
    body = (
      <div className="viewer-empty">
        <div className="ve-title">The files of {card.id} are gone</div>
        <div className="ve-detail">Undo brings them back. The entry stays in the Channelverse with the version it had.</div>
      </div>
    );
  } else if (entry?.error) {
    body = (
      <div className="viewer-empty">
        <div className="ve-title">The page of {card.id} could not be loaded</div>
        <div className="ve-detail verse-error-text">{entry.error}</div>
        {still ? <img className="verse-fallback-still" src={still} alt={`The last still of ${card.id}`} /> : null}
      </div>
    );
  } else if (!ready) {
    body = (
      <div className="viewer-empty">
        <Hourglass size={28} label="Loading" />
        <div className="ve-title">Loading {card.id}…</div>
      </div>
    );
  } else {
    body = (
      <div className="viewer-box" style={{aspectRatio: `${width} / ${height}`, width: `min(100cqw, calc(100cqh * ${aspect}))`}} onContextMenu={onContextMenu}>
        <Player
          key={pageId}
          ref={playerRef}
          component={PageRoot}
          inputProps={inputProps!}
          durationInFrames={frames}
          compositionWidth={width}
          compositionHeight={height}
          fps={fps}
          controls={false}
          clickToPlay={false}
          doubleClickToFullscreen={false}
          spaceKeyToPlayOrPause={false}
          allowFullscreen={false}
          loop
          initialFrame={VERSE_PAGE_FRAME}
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
        <div className={`viewer-hit${tool === 'lasso' ? ' is-lasso' : ''}`} onClick={(e) => e.button === 0 && tool === 'pointer' && togglePlay()} />
        <LassoLayer ref={lassoRef} active={tool === 'lasso'} width={width} height={height} getGeometry={geometry} onStroke={() => playerRef.current?.pause()} onComplete={onLassoComplete} marker={visibleMarker} />
      </div>
    );
  }

  return (
    <div className="verse verse-member" aria-label={`Channelverse: ${card.id}`} id="verse-member">
      <header className="viewer-head verse-head">
        <button type="button" className="en-btn en-btn-sm en-btn-ghost" onClick={() => useStudio.getState().selectVerse(null)} title="Back to the cards (Esc)">
          Back
        </button>
        <span className="vh-title">{card.id}</span>
        <span className="en-tag">{categoryOne(view, card.category)}</span>
        {card.status !== 'active' ? <span className="en-tag verse-tag-out">{card.status}</span> : null}
        {busy ? <span className="vh-status is-busy">{runtime?.status === 'editing' ? 'agent editing' : 'rendering'}</span> : null}
        <span className="vh-spacer" />
        {ready && tool === 'lasso' ? <span className="vh-hint">Draw a loop around a part to comment · Esc cancels</span> : null}
        {ready && tool === 'pointer' ? <span className="vh-hint vh-dim">Right-click to comment on a spot</span> : null}
        {card.pages.length > 1 ? (
          <div className="en-seg" role="group" aria-label="Variant">
            {card.pages.map((p) => (
              <button key={p.variant} type="button" className="en-seg-opt" aria-pressed={p.variant === page?.variant} onClick={() => useStudio.getState().selectVerse({id: card.id, variant: p.variant})}>
                {variantLabel(p.variant)}
              </button>
            ))}
          </div>
        ) : null}
        {page ? (
          <>
            <button type="button" className="en-btn en-btn-ghost en-btn-icon" aria-label={playing ? 'Pause (Space)' : 'Play (Space)'} title={playing ? 'Pause (Space)' : 'Play (Space)'} disabled={!ready} onClick={togglePlay}>
              {playing ? <IconPause /> : <IconPlay />}
            </button>
            <button type="button" className="en-btn en-btn-sm" onClick={commentWhole} title={`Comment on ${card.id} as a whole`}>
              Comment
            </button>
            <button type="button" className="en-btn en-btn-sm" disabled={busy} onClick={() => pageId && void useStudio.getState().renderVerseStill(pageId)} title="Render the still its card shows again">
              Render still
            </button>
          </>
        ) : null}
      </header>
      {runtime?.error ? (
        <div className="en-banner verse-banner" data-level="error" role="alert">
          {runtime.error}
        </div>
      ) : null}
      {otherStyle ? (
        <div className="en-banner verse-banner" data-level="warn" role="note">
          This preview uses the open project's style; the stills use the profile's.
        </div>
      ) : null}
      <div className="verse-member-body">
        <div className="viewer-stage verse-stage">{body}</div>
        <Details card={card} />
      </div>
    </div>
  );
}
