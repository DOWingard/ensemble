// Arrangement view: time ruler, V1 "Scenes" channel (one slot per narration beat) and the audio
// rows below it (AudioRows, behind the rows seam of rows.ts), with a playhead that follows the
// Player. The V1 header has fade in / fade out faders for the whole video (from black at the start
// of the first scene, to black at the end of the last). Click the ruler or an empty track to seek
// (drag the ruler to scrub), click a clip to view it, right click for the scene's menu, and drop a
// scene from the sidebar onto the slot of its beat. Fit-to-width by default; Ctrl+wheel zooms
// around the pointer and the wheel scrolls horizontally. Each redraw paints the ruler, then every
// row painter the audio rows registered.
import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent, type PointerEvent} from 'react';
import type {ProjectView, ResolvedClip} from '../../../shared/types';
import {clog} from '../../log';
import {playback} from '../../playback';
import {fmtTime} from '../../refs';
import {useStudio} from '../../store';
import {SceneBusy} from '../Hourglass';
import {ErrorBadge, SCENE_DRAG_MIME} from '../sceneBits';
import {openContextMenu} from '../../menu/state';
import {PAD, drawRuler, prepCanvas, readPalette, type Palette} from './draw';
import {Fader} from './Fader';
import {DEFAULT_VIDEO_FADE} from '../../../shared/audioMix';
import {useAudio, useMix} from '../../audio';
import {AudioRows} from './AudioRows';
import {ClipInspector} from './ClipInspector';
import {createPainterSet, fadePos, fadeSec, type RowPainter, type TimelineGeometry} from './rows';
import {ActBands, StoryBlocks, StoryLegend, showStoryTrack, useStorySpans} from './StoryTrack';
import {isReviewing} from '../../review';
import './Timeline.css';

const HEAD_W = 180;
const MAX_PX_PER_SEC = 800;
const SLIDER_STEPS = 1000;

type Range = {start: number; end: number};

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function Clip({clip, view, px, selected, dropState, onDragState}: {
  clip: ResolvedClip;
  view: ProjectView;
  px: number;
  selected: boolean;
  dropState: 'ok' | 'no' | null;
  onDragState: (slot: number | null) => void;
}) {
  const fps = view.project.fps;
  const left = PAD + (clip.from / fps) * px;
  const width = Math.max(2, (clip.frames / fps) * px);
  const scene = clip.sceneId ? view.project.scenes.find((s) => s.id === clip.sceneId) : undefined;
  const runtime = scene ? view.runtime[scene.id] : undefined;
  const seconds = clip.frames / fps;

  const onClick = () => {
    if (scene) useStudio.getState().selectScene(scene.id);
    else playback.seek(clip.from);
  };
  const onContextMenu = (e: MouseEvent<HTMLDivElement>) => {
    if (!scene) {
      e.preventDefault();
      return;
    }
    // The time under the pointer; a menu opened from the keyboard takes the clip's start.
    const keyboard = e.clientX === 0 && e.clientY === 0;
    const into = keyboard ? 0 : Math.max(0, (e.clientX - e.currentTarget.getBoundingClientRect().left) / px);
    openContextMenu(e, 'scene', {sceneId: scene.id, source: 'timeline', slot: clip.slot, kernel: false, time: clip.from / fps + into});
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      onClick();
    }
  };
  const isSceneDrag = (e: DragEvent) => e.dataTransfer.types.includes(SCENE_DRAG_MIME);
  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!isSceneDrag(e)) return;
    // Accept every scene drop so a wrong-beat drop can be explained instead of silently ignored.
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    onDragState(clip.slot);
  };
  const onDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onDragState(null);
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!isSceneDrag(e)) return;
    e.preventDefault();
    const st = useStudio.getState();
    const id = e.dataTransfer.getData(SCENE_DRAG_MIME) || st.dragSceneId;
    onDragState(null);
    st.setDragScene(null);
    if (!id) {
      clog('warn', 'timeline', 'drop without a scene id', {slot: clip.slot});
      return;
    }
    clog('info', 'timeline', 'scene dropped on slot', {sceneId: id, slot: clip.slot, beat: clip.beat});
    void st.placeScene(clip.slot, id);
  };

  const showText = width >= 44;
  const cls = [
    'tl-clip',
    scene ? '' : 'tl-clip-empty',
    selected ? 'selected' : '',
    runtime?.status === 'error' ? 'has-error' : '',
    dropState === 'ok' ? 'drop-ok' : dropState === 'no' ? 'drop-no' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={cls}
      style={{left, width}}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      aria-label={scene ? `Beat ${clip.beat + 1}: ${scene.title}, ${seconds.toFixed(1)} seconds` : `Beat ${clip.beat + 1}: empty slot`}
      title={
        scene
          ? `${scene.title} (${scene.file}) · beat ${clip.beat + 1} · ${seconds.toFixed(1)} s\nClick to view · right-click to comment`
          : `Empty slot for beat ${clip.beat + 1} · drop a beat ${clip.beat + 1} scene here`
      }
      onClick={onClick}
      onContextMenu={onContextMenu}
      onKeyDown={onKeyDown}
      onDragEnter={onDragOver}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {scene ? (
        <>
          {/* Filmstrip: the scene's thumbnail repeated along the clip, as in a video editor. */}
          {runtime?.thumbUrl && <span className="tl-clip-strip" style={{backgroundImage: `url(${JSON.stringify(runtime.thumbUrl)})`}} aria-hidden />}
          {showText && (
            <span className="tl-clip-label">
              <span className="tl-clip-title">{scene.title || scene.id}</span>
              <span className="tl-clip-sub">
                {clip.beat + 1} · {seconds.toFixed(1)}s
              </span>
            </span>
          )}
        </>
      ) : (
        showText && <span className="tl-clip-empty-label">Beat {clip.beat + 1} · empty</span>
      )}
      {dropState === 'no' && width >= 60 && <span className="tl-drop-hint">Beat {clip.beat + 1} only</span>}
      <SceneBusy runtime={runtime} compact={width < 130} />
      {runtime?.status === 'error' && <ErrorBadge error={runtime.error} />}
    </div>
  );
}

export function Timeline() {
  const view = useStudio((s) => s.view);
  const waveformDuration = useStudio((s) => s.waveformDuration);
  const selectedId = useStudio((s) => s.selectedSceneId);
  const dragSceneId = useStudio((s) => s.dragSceneId);
  const review = useStudio((s) => s.review);
  const timings = useStudio((s) => s.timings);
  const story = showStoryTrack(view, review);
  const reviewing = isReviewing(view?.project);
  const spans = useStorySpans(story ? view : null, story ? (review?.treatment ?? null) : null, timings);
  const mix = useMix();

  const scrollRef = useRef<HTMLDivElement>(null);
  const rulerCanvas = useRef<HTMLCanvasElement>(null);
  const playheadRef = useRef<HTMLDivElement>(null);
  const timecodeRef = useRef<HTMLSpanElement>(null);
  const paletteRef = useRef<Palette | null>(null);
  const anchorRef = useRef<{t: number; x: number} | null>(null);
  const scrubRef = useRef<{pointerId: number} | null>(null);
  const lastFrameRef = useRef(-1);

  const [viewportW, setViewportW] = useState(0);
  /** Pixels per second when zoomed manually; null = fit to width. */
  const [zoom, setZoom] = useState<number | null>(null);
  const [overSlot, setOverSlot] = useState<number | null>(null);

  const projectId = view?.project.id ?? null;
  const fps = view?.project.fps ?? 60;
  const totalFrames = view?.totalFrames ?? 0;
  const videoDur = totalFrames / fps;
  const audioDur = waveformDuration ?? view?.project.audio?.duration ?? 0;
  const duration = Math.max(videoDur, audioDur);
  const trackW = Math.max(0, viewportW - HEAD_W);
  const fitPx = duration > 0 && trackW > PAD * 2 ? (trackW - PAD * 2) / duration : 40;
  const maxPx = Math.max(fitPx * 2, MAX_PX_PER_SEC);
  const pxPerSec = zoom === null ? fitPx : clamp(zoom, fitPx, maxPx);
  const contentW = Math.max(trackW, Math.ceil(PAD * 2 + duration * pxPerSec));

  const selectedClip = useMemo(() => view?.clips.find((c) => c.sceneId && c.sceneId === selectedId) ?? null, [view, selectedId]);
  const selectedRange: Range | null = selectedClip ? {start: selectedClip.from / fps, end: (selectedClip.from + selectedClip.frames) / fps} : null;
  const cuts = useMemo(() => (view ? view.clips.filter((c) => c.from > 0).map((c) => c.from / fps) : []), [view, fps]);
  const dragBeat = useMemo(() => (dragSceneId && view ? (view.project.scenes.find((s) => s.id === dragSceneId)?.beat ?? null) : null), [dragSceneId, view]);

  // Latest values for imperative handlers (scroll, playhead, wheel) without re-binding them.
  const live = useRef({pxPerSec, duration, fps, totalFrames, selectedRange, cuts, fitPx, maxPx, reviewing, videoDur});
  live.current = {pxPerSec, duration, fps, totalFrames, selectedRange, cuts, fitPx, maxPx, reviewing, videoDur};
  const painters = useMemo(() => createPainterSet(), []);

  // A new project starts fitted to the width.
  useEffect(() => {
    setZoom(null);
    lastFrameRef.current = -1;
  }, [projectId]);

  const redraw = useCallback(() => {
    const sc = scrollRef.current;
    if (!sc) return;
    const L = live.current;
    const x0 = sc.scrollLeft;
    const w = sc.clientWidth - HEAD_W;
    if (w <= 0) return;
    const palette = paletteRef.current ?? (paletteRef.current = readPalette(sc));
    const rc = rulerCanvas.current;
    if (rc?.parentElement) {
      rc.style.transform = `translateX(${x0}px)`;
      const ctx = prepCanvas(rc, w, rc.parentElement.clientHeight);
      if (ctx) drawRuler(ctx, {x0, width: w, height: rc.parentElement.clientHeight, pxPerSec: L.pxPerSec, duration: L.duration, palette, selected: L.selectedRange, cuts: L.cuts});
    }
    const g: TimelineGeometry = {pxPerSec: L.pxPerSec, pad: PAD, headW: HEAD_W, fps: L.fps, totalFrames: L.totalFrames, duration: L.duration, videoDur: L.videoDur, selectedRange: L.selectedRange};
    painters.paint(g, {x0, width: w});
  }, [painters]);

  const placePlayhead = useCallback(() => {
    const L = live.current;
    const f = playback.frame;
    const x = PAD + (f / L.fps) * L.pxPerSec;
    if (playheadRef.current) {
      playheadRef.current.style.transform = `translateX(${HEAD_W + x}px)`;
      playheadRef.current.style.visibility = L.totalFrames > 0 && !L.reviewing ? 'visible' : 'hidden';
    }
    if (timecodeRef.current) timecodeRef.current.textContent = fmtTime(f / L.fps);
    // Keep the playhead in view when it moves (playback or a seek from elsewhere), not while scrubbing.
    const sc = scrollRef.current;
    if (sc && f !== lastFrameRef.current && !scrubRef.current && L.totalFrames > 0) {
      const w = sc.clientWidth - HEAD_W;
      if (x < sc.scrollLeft || x > sc.scrollLeft + w - 16) sc.scrollLeft = Math.max(0, x - Math.min(80, w * 0.1));
    }
    lastFrameRef.current = f;
  }, []);

  // Playhead follows the Player, at most once per animation frame.
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      raf = 0;
      placePlayhead();
    };
    const unsub = playback.subscribe(() => {
      if (!raf) raf = requestAnimationFrame(tick);
    });
    tick();
    return () => {
      unsub();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [placePlayhead]);

  // Viewport size (fit zoom and canvas sizes follow it).
  useEffect(() => {
    const sc = scrollRef.current;
    if (!sc) return;
    const measure = () => setViewportW(sc.clientWidth);
    const ro = new ResizeObserver(() => {
      measure();
      redraw();
    });
    ro.observe(sc);
    measure();
    const onScroll = () => redraw();
    sc.addEventListener('scroll', onScroll, {passive: true});
    return () => {
      ro.disconnect();
      sc.removeEventListener('scroll', onScroll);
    };
  }, [redraw]);

  // After a zoom, restore the anchored time under the pointer, then repaint.
  useLayoutEffect(() => {
    const sc = scrollRef.current;
    const a = anchorRef.current;
    if (sc && a) {
      sc.scrollLeft = Math.max(0, PAD + a.t * pxPerSec - a.x);
      anchorRef.current = null;
    }
    redraw();
    placePlayhead();
  }, [pxPerSec, contentW, selectedRange?.start, selectedRange?.end, cuts, redraw, placePlayhead]);

  // The rows seam: painters join the redraw; a row whose own data changed asks for one.
  const redrawFrame = useRef(0);
  const requestRedraw = useCallback(() => {
    if (redrawFrame.current) return;
    redrawFrame.current = requestAnimationFrame(() => {
      redrawFrame.current = 0;
      redraw();
    });
  }, [redraw]);
  useEffect(
    () => () => {
      if (redrawFrame.current) cancelAnimationFrame(redrawFrame.current);
      redrawFrame.current = 0;
    },
    [],
  );
  const registerPainter = useCallback(
    (paint: RowPainter) => {
      const off = painters.add(paint);
      requestRedraw();
      return off;
    },
    [painters, requestRedraw],
  );

  const zoomTo = useCallback((nextPx: number, anchor?: {t: number; x: number}) => {
    const L = live.current;
    const sc = scrollRef.current;
    if (!sc) return;
    const target = clamp(nextPx, L.fitPx, L.maxPx);
    const nextZoom = target <= L.fitPx * 1.001 ? null : target;
    // No change (already at a limit): leave no anchor behind for a later, unrelated re-layout.
    if (Math.abs((nextZoom ?? L.fitPx) - L.pxPerSec) < 1e-6) return;
    if (anchor) anchorRef.current = anchor;
    else {
      // Default anchor: the playhead if visible, else the centre of the view.
      const w = sc.clientWidth - HEAD_W;
      const phX = PAD + (playback.frame / L.fps) * L.pxPerSec - sc.scrollLeft;
      const x = phX >= 0 && phX <= w ? phX : w / 2;
      anchorRef.current = {t: (sc.scrollLeft + x - PAD) / L.pxPerSec, x};
    }
    setZoom(nextZoom);
  }, []);

  // Ctrl+wheel zooms around the pointer; a plain vertical wheel scrolls the timeline sideways.
  useEffect(() => {
    const sc = scrollRef.current;
    if (!sc) return;
    const onWheel = (e: WheelEvent) => {
      const L = live.current;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const r = sc.getBoundingClientRect();
        const x = clamp(e.clientX - r.left - HEAD_W, 0, sc.clientWidth - HEAD_W);
        const t = (sc.scrollLeft + x - PAD) / L.pxPerSec;
        const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1;
        zoomTo(L.pxPerSec * Math.exp(-e.deltaY * unit * 0.0018), {t, x});
      } else if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && sc.scrollWidth > sc.clientWidth) {
        e.preventDefault();
        const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? sc.clientWidth : 1;
        sc.scrollLeft += e.deltaY * unit;
      }
    };
    sc.addEventListener('wheel', onWheel, {passive: false});
    return () => sc.removeEventListener('wheel', onWheel);
  }, [zoomTo]);

  // Bring the slot a dragged scene belongs to into view.
  useEffect(() => {
    if (dragBeat === null || !view) return;
    const sc = scrollRef.current;
    const clip = view.clips.find((c) => c.beat === dragBeat);
    if (!sc || !clip) return;
    const L = live.current;
    const l = PAD + (clip.from / L.fps) * L.pxPerSec;
    const r = l + (clip.frames / L.fps) * L.pxPerSec;
    const w = sc.clientWidth - HEAD_W;
    if (l < sc.scrollLeft || r > sc.scrollLeft + w) sc.scrollTo({left: Math.max(0, l - 40), behavior: 'smooth'});
  }, [dragBeat, view]);

  useEffect(() => {
    if (!dragSceneId) setOverSlot(null);
  }, [dragSceneId]);

  /** Timeline seconds under a pointer position (may lie outside the video). */
  const timeAtClientX = useCallback((clientX: number) => {
    const sc = scrollRef.current;
    const L = live.current;
    if (!sc) return 0;
    const r = sc.getBoundingClientRect();
    const trackX = clientX - r.left - HEAD_W + sc.scrollLeft;
    return clamp((trackX - PAD) / L.pxPerSec, 0, L.duration);
  }, []);

  const seekAtClientX = (clientX: number) => {
    const L = live.current;
    if (!scrollRef.current || L.totalFrames <= 0) return;
    playback.seek(clamp(Math.round(timeAtClientX(clientX) * L.fps), 0, L.totalFrames - 1));
  };

  const scrubHandlers = {
    onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      if (e.target !== e.currentTarget && !(e.target as HTMLElement).classList.contains('tl-canvas')) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      scrubRef.current = {pointerId: e.pointerId};
      seekAtClientX(e.clientX);
    },
    onPointerMove: (e: PointerEvent<HTMLDivElement>) => {
      if (scrubRef.current?.pointerId === e.pointerId) seekAtClientX(e.clientX);
    },
    onPointerUp: (e: PointerEvent<HTMLDivElement>) => {
      if (scrubRef.current?.pointerId !== e.pointerId) return;
      scrubRef.current = null;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    },
    onPointerCancel: () => {
      scrubRef.current = null;
    },
  };

  const sliderValue = (() => {
    if (zoom === null || maxPx <= fitPx) return 0;
    return Math.round((Math.log(pxPerSec / fitPx) / Math.log(maxPx / fitPx)) * SLIDER_STEPS);
  })();
  const fromSlider = (v: number) => fitPx * Math.pow(maxPx / fitPx, v / SLIDER_STEPS);

  const selStart = selectedRange?.start;
  const selEnd = selectedRange?.end;
  const geometry = useMemo<TimelineGeometry>(
    () => ({pxPerSec, pad: PAD, headW: HEAD_W, fps, totalFrames, duration, videoDur, selectedRange: selStart !== undefined && selEnd !== undefined ? {start: selStart, end: selEnd} : null}),
    [pxPerSec, fps, totalFrames, duration, videoDur, selStart, selEnd],
  );

  const playable = !!view && (totalFrames > 0 || story);
  const placedCount = view?.clips.filter((c) => c.sceneId).length ?? 0;

  return (
    <section className="panel area-timeline timeline" aria-label="Arrangement">
      <div className="tl-bar">
        <span className="tl-bar-title">Arrangement</span>
        <span className="tl-time">
          <span className="tl-timecode" ref={timecodeRef}>
            0:00.00
          </span>
          <span className="muted"> / {fmtTime(videoDur)}</span>
        </span>
        {view && story && review?.treatment && (
          <span className="tl-bar-meta muted">
            {review.treatment.scenes.length} scenes · {review.treatment.acts.length} acts
            {view.project.build.sceneJobs?.length ? ` · ${view.project.build.sceneJobs.filter((j) => j.status === 'done').length} written` : ''}
          </span>
        )}
        {view && !story && (
          <span className="tl-bar-meta muted">
            {placedCount}/{view.clips.length} slots filled
          </span>
        )}
        {story && <StoryLegend />}
        {dragBeat !== null && <span className="tl-bar-hint">Drop on the beat {dragBeat + 1} slot</span>}
        <ClipInspector readOnly={!view || reviewing} />
        <div className="tl-zoom" role="group" aria-label="Zoom">
          <button type="button" className="en-btn en-btn-ghost en-btn-icon" aria-label="Zoom out" title="Zoom out (Ctrl+wheel)" disabled={!playable || zoom === null} onClick={() => zoomTo(pxPerSec / 1.5)}>
            −
          </button>
          <input
            type="range"
            className="tl-zoom-slider"
            min={0}
            max={SLIDER_STEPS}
            value={sliderValue}
            disabled={!playable}
            aria-label="Timeline zoom"
            onChange={(e) => zoomTo(fromSlider(Number(e.target.value)))}
          />
          <button type="button" className="en-btn en-btn-ghost en-btn-icon" aria-label="Zoom in" title="Zoom in (Ctrl+wheel)" disabled={!playable || pxPerSec >= maxPx} onClick={() => zoomTo(pxPerSec * 1.5)}>
            +
          </button>
          <button type="button" className="en-btn en-btn-sm en-btn-ghost" aria-pressed={zoom === null} disabled={!playable} onClick={() => setZoom(null)} title="Fit the whole video to the width">
            Fit
          </button>
        </div>
      </div>

      <div className="tl-scroll" ref={scrollRef}>
        <div className="tl-grid" style={{width: HEAD_W + contentW, gridTemplateColumns: `${HEAD_W}px ${contentW}px`}}>
          <div className="tl-head tl-head-ruler" />
          <div className="tl-ruler" {...scrubHandlers} aria-label="Time ruler: click or drag to seek">
            <canvas ref={rulerCanvas} className="tl-canvas" />
          </div>

          <div className="tl-head tl-head-audio">
            <span className="tl-head-id">
              <span className="en-tag tl-tag">V1</span>
              <span className="tl-head-name">{reviewing ? 'Designs' : 'Scenes'}</span>
            </span>
            <span className="tl-faders tl-faders-video" role="group" aria-label="V1 fades">
              <Fader label="Video fade in (from black at the start of the first scene)" short="In" value={fadePos(mix?.v1.fadeIn ?? 0)} valueText={`${(mix?.v1.fadeIn ?? 0).toFixed(1)} s`} reset={fadePos(DEFAULT_VIDEO_FADE.fadeIn)} disabled={!view} onChange={(p) => useAudio.getState().setVideoFade({fadeIn: fadeSec(p)})} />
              <Fader label="Video fade out (to black at the end of the last scene)" short="Out" value={fadePos(mix?.v1.fadeOut ?? 0)} valueText={`${(mix?.v1.fadeOut ?? 0).toFixed(1)} s`} reset={fadePos(DEFAULT_VIDEO_FADE.fadeOut)} disabled={!view} onChange={(p) => useAudio.getState().setVideoFade({fadeOut: fadeSec(p)})} />
            </span>
          </div>
          <div
            className="tl-track tl-scenes"
            onClick={(e) => {
              if (e.target === e.currentTarget) seekAtClientX(e.clientX);
            }}
          >
            {view && story && review && <StoryBlocks view={view} review={review} spans={spans} px={pxPerSec} />}
            {!story &&
              view?.clips
              .filter((c) => c.frames > 0)
              .map((c) => (
                <Clip
                  key={c.slot}
                  clip={c}
                  view={view}
                  px={pxPerSec}
                  selected={!!c.sceneId && c.sceneId === selectedId}
                  dropState={dragBeat === null ? null : overSlot === c.slot || c.beat === dragBeat ? (c.beat === dragBeat ? 'ok' : 'no') : null}
                  onDragState={setOverSlot}
                />
              ))}
            {view && !story && view.clips.length === 0 && (
              <span className="tl-track-empty">{view.project.build.state === 'running' ? 'The scenes channel fills in when the build finishes.' : 'No narration beats yet.'}</span>
            )}
            {!view && <span className="tl-track-empty">No project open</span>}
          </div>

          <AudioRows
            geometry={geometry}
            registerPainter={registerPainter}
            requestRedraw={requestRedraw}
            scrub={scrubHandlers}
            timeAtClientX={timeAtClientX}
            voiceOverlay={story && review?.treatment ? <ActBands treatment={review.treatment} spans={spans} px={pxPerSec} /> : null}
            disabled={!view}
          />

          <div className="tl-playhead" ref={playheadRef} aria-hidden>
            <span className="tl-playhead-cap" />
          </div>
        </div>
      </div>
    </section>
  );
}
