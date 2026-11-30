// The Mastering tab: the audio channels only, each as a lane with its strip (the lane header's
// controls plus a level meter and its effects as chips), the master strip and the effects rack of
// the selected strip at the bottom. It has a time axis of its own (ruler, zoom, playhead) over the
// same lanes, clip editing and playback as the Studio tab. Mounted inside #mastering-view the first
// time the tab is shown and kept mounted afterwards; `active` is false while another tab is shown,
// and then nothing here meters or redraws.
import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent, type PointerEvent} from 'react';
import {useAudio, useMix} from '../../audio';
import {registerTabToggleGuard} from '../../keys';
import {clog} from '../../log';
import {playback} from '../../playback';
import {fmtTime} from '../../refs';
import {isReviewing} from '../../review';
import {useStudio} from '../../store';
import {AudioLanes} from '../Timeline/AudioLanes';
import {undoKey} from '../Timeline/AudioLane';
import {ClipInspector} from '../Timeline/ClipInspector';
import {PAD, drawRuler, prepCanvas, readPalette, type Palette} from '../Timeline/draw';
import {createPainterSet, type RowPainter, type TimelineGeometry} from '../Timeline/rows';
import {activeMixer, onActiveMixer} from '../Viewer/mixer';
import {MasteringDock, StripExtra} from './MasteringDock';
import './Mastering.css';

/** Width of the strips: the lane header's controls plus a meter and the device chips. */
export const STRIP_W = 232;
const RULER_H = 24;
const LANE_MIN_H = 92;
const ADD_ROW_H = 28;
const MAX_PX_PER_SEC = 800;
const SLIDER_STEPS = 1000;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

// The Tab toggle (Studio ⇄ Mastering) waits while a clip is dragged on either tab.
registerTabToggleGuard(() => useAudio.getState().dragging);

export function MasteringView({active}: {active: boolean}): JSX.Element {
  const view = useStudio((s) => s.view);
  const waveformDuration = useStudio((s) => s.waveformDuration);
  const selectedStrip = useAudio((s) => s.selectedStrip);
  const mix = useMix();
  const reviewing = isReviewing(view?.project);
  const disabled = !view || reviewing;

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
  const [playing, setPlaying] = useState(false);

  const projectId = view?.project.id ?? null;
  const fps = view?.project.fps ?? 60;
  const totalFrames = view?.totalFrames ?? 0;
  const timed = totalFrames > 0;
  const videoDur = totalFrames / fps;
  const audioDur = waveformDuration ?? view?.project.audio?.duration ?? 0;
  const duration = Math.max(videoDur, audioDur);
  const trackW = Math.max(0, viewportW - STRIP_W);
  const fitPx = duration > 0 && trackW > PAD * 2 ? (trackW - PAD * 2) / duration : 40;
  const maxPx = Math.max(fitPx * 2, MAX_PX_PER_SEC);
  const pxPerSec = zoom === null ? fitPx : clamp(zoom, fitPx, maxPx);
  const contentW = Math.max(trackW, Math.ceil(PAD * 2 + duration * pxPerSec));
  const cuts = useMemo(() => (view ? view.clips.filter((c) => c.from > 0).map((c) => c.from / fps) : []), [view, fps]);

  const live = useRef({pxPerSec, duration, fps, totalFrames, cuts, fitPx, maxPx, active, videoDur});
  live.current = {pxPerSec, duration, fps, totalFrames, cuts, fitPx, maxPx, active, videoDur};
  const painters = useMemo(() => createPainterSet(), []);

  // A new project starts fitted to the width.
  useEffect(() => {
    setZoom(null);
    lastFrameRef.current = -1;
  }, [projectId]);

  // Strip and device meters run only while the tab is shown.
  useEffect(() => {
    const apply = () => activeMixer()?.setMetering(active);
    apply();
    const off = active ? onActiveMixer(apply) : () => {};
    clog('debug', 'mastering', active ? 'mastering shown' : 'mastering hidden', {projectId});
    return () => {
      off();
      activeMixer()?.setMetering(false);
    };
  }, [active, projectId]);

  const redraw = useCallback(() => {
    const sc = scrollRef.current;
    const L = live.current;
    if (!sc || !L.active) return;
    const x0 = sc.scrollLeft;
    const w = sc.clientWidth - STRIP_W;
    if (w <= 0) return;
    const palette = paletteRef.current ?? (paletteRef.current = readPalette(sc));
    const rc = rulerCanvas.current;
    if (rc?.parentElement) {
      rc.style.transform = `translateX(${x0}px)`;
      const ctx = prepCanvas(rc, w, rc.parentElement.clientHeight);
      if (ctx) drawRuler(ctx, {x0, width: w, height: rc.parentElement.clientHeight, pxPerSec: L.pxPerSec, duration: L.duration, palette, selected: null, cuts: L.cuts});
    }
    const g: TimelineGeometry = {pxPerSec: L.pxPerSec, pad: PAD, headW: STRIP_W, fps: L.fps, totalFrames: L.totalFrames, duration: L.duration, videoDur: L.videoDur, selectedRange: null};
    painters.paint(g, {x0, width: w});
  }, [painters]);

  const placePlayhead = useCallback(() => {
    const L = live.current;
    const f = playback.frame;
    const x = PAD + (f / L.fps) * L.pxPerSec;
    if (playheadRef.current) {
      playheadRef.current.style.transform = `translateX(${STRIP_W + x}px)`;
      playheadRef.current.style.visibility = L.totalFrames > 0 ? 'visible' : 'hidden';
    }
    if (timecodeRef.current) timecodeRef.current.textContent = fmtTime(f / L.fps);
    // Keep the playhead in view when it moves, not while scrubbing.
    const sc = scrollRef.current;
    if (sc && L.active && f !== lastFrameRef.current && !scrubRef.current && L.totalFrames > 0) {
      const w = sc.clientWidth - STRIP_W;
      if (x < sc.scrollLeft || x > sc.scrollLeft + w - 16) sc.scrollLeft = Math.max(0, x - Math.min(80, w * 0.1));
    }
    lastFrameRef.current = f;
  }, []);

  // Playhead and play button follow the player while the tab is shown.
  useEffect(() => {
    if (!active) return;
    let raf = 0;
    const tick = () => {
      raf = 0;
      placePlayhead();
    };
    const unsub = playback.subscribe(() => {
      if (!raf) raf = requestAnimationFrame(tick);
    });
    const poll = window.setInterval(() => setPlaying(playback.isPlaying()), 200);
    setPlaying(playback.isPlaying());
    tick();
    return () => {
      unsub();
      window.clearInterval(poll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [active, placePlayhead]);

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

  // After a zoom, restore the anchored time under the pointer, then repaint (also when shown again).
  useLayoutEffect(() => {
    const sc = scrollRef.current;
    const a = anchorRef.current;
    if (sc && a) {
      sc.scrollLeft = Math.max(0, PAD + a.t * pxPerSec - a.x);
      anchorRef.current = null;
    }
    redraw();
    placePlayhead();
  }, [pxPerSec, contentW, cuts, active, redraw, placePlayhead]);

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
    if (Math.abs((nextZoom ?? L.fitPx) - L.pxPerSec) < 1e-6) return;
    if (anchor) anchorRef.current = anchor;
    else {
      const w = sc.clientWidth - STRIP_W;
      const phX = PAD + (playback.frame / L.fps) * L.pxPerSec - sc.scrollLeft;
      const x = phX >= 0 && phX <= w ? phX : w / 2;
      anchorRef.current = {t: (sc.scrollLeft + x - PAD) / L.pxPerSec, x};
    }
    setZoom(nextZoom);
  }, []);

  // Ctrl+wheel zooms around the pointer; a plain wheel scrolls the lanes, sideways with Shift.
  useEffect(() => {
    const sc = scrollRef.current;
    if (!sc) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const L = live.current;
      const r = sc.getBoundingClientRect();
      const x = clamp(e.clientX - r.left - STRIP_W, 0, sc.clientWidth - STRIP_W);
      const t = (sc.scrollLeft + x - PAD) / L.pxPerSec;
      const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1;
      zoomTo(L.pxPerSec * Math.exp(-e.deltaY * unit * 0.0018), {t, x});
    };
    sc.addEventListener('wheel', onWheel, {passive: false});
    return () => sc.removeEventListener('wheel', onWheel);
  }, [zoomTo]);

  const timeAtClientX = useCallback((clientX: number) => {
    const sc = scrollRef.current;
    const L = live.current;
    if (!sc) return 0;
    const r = sc.getBoundingClientRect();
    return clamp((clientX - r.left - STRIP_W + sc.scrollLeft - PAD) / L.pxPerSec, 0, L.duration);
  }, []);

  const seekAtClientX = (clientX: number) => {
    const L = live.current;
    if (!scrollRef.current || L.totalFrames <= 0) return;
    playback.seek(clamp(Math.round(timeAtClientX(clientX) * L.fps), 0, L.totalFrames - 1));
  };

  const scrub = {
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

  const geometry = useMemo<TimelineGeometry>(() => ({pxPerSec, pad: PAD, headW: STRIP_W, fps, totalFrames, duration, videoDur, selectedRange: null}), [pxPerSec, fps, totalFrames, duration, videoDur]);

  const sliderValue = zoom === null || maxPx <= fitPx ? 0 : Math.round((Math.log(pxPerSec / fitPx) / Math.log(maxPx / fitPx)) * SLIDER_STEPS);
  const fromSlider = (v: number) => fitPx * Math.pow(maxPx / fitPx, v / SLIDER_STEPS);
  const channels = mix?.channels.length ?? 0;
  // Ctrl+Z anywhere on the tab undoes the last mix change, except while typing in a field.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    undoKey(e);
  };
  const strip = selectedStrip === 'master' ? null : selectedStrip;

  return (
    <div className="timeline mst-view" data-active={active ? 'true' : 'false'} onKeyDown={onKeyDown}>
      <div className="tl-bar">
        <span className="tl-bar-title">Mastering</span>
        <button
          type="button"
          className="en-btn en-btn-ghost en-btn-icon mst-play"
          aria-label={playing ? 'Pause' : 'Play'}
          title={timed ? (playing ? 'Pause (Space)' : 'Play (Space)') : 'Nothing to play yet'}
          disabled={!timed}
          onClick={() => playback.toggle()}
        >
          {playing ? '❚❚' : '▶'}
        </button>
        <span className="tl-time">
          <span className="tl-timecode" ref={timecodeRef}>
            0:00.00
          </span>
          <span className="muted"> / {fmtTime(videoDur)}</span>
        </span>
        <ClipInspector readOnly={disabled} />
        <div className="tl-zoom" role="group" aria-label="Zoom">
          <button type="button" className="en-btn en-btn-ghost en-btn-icon" aria-label="Zoom out" title="Zoom out (Ctrl+wheel)" disabled={!timed || zoom === null} onClick={() => zoomTo(pxPerSec / 1.5)}>
            −
          </button>
          <input type="range" className="tl-zoom-slider" min={0} max={SLIDER_STEPS} value={sliderValue} disabled={!timed} aria-label="Mastering zoom" onChange={(e) => zoomTo(fromSlider(Number(e.target.value)))} />
          <button type="button" className="en-btn en-btn-ghost en-btn-icon" aria-label="Zoom in" title="Zoom in (Ctrl+wheel)" disabled={!timed || pxPerSec >= maxPx} onClick={() => zoomTo(pxPerSec * 1.5)}>
            +
          </button>
          <button type="button" className="en-btn en-btn-sm en-btn-ghost" aria-pressed={zoom === null} disabled={!timed} onClick={() => setZoom(null)} title="Fit the whole video to the width">
            Fit
          </button>
        </div>
      </div>

      <div className="tl-scroll mst-scroll" ref={scrollRef}>
        <div
          className="tl-grid mst-grid"
          style={{
            width: STRIP_W + contentW,
            gridTemplateColumns: `${STRIP_W}px ${contentW}px`,
            gridTemplateRows: `${RULER_H}px repeat(${channels}, minmax(${LANE_MIN_H}px, auto)) ${ADD_ROW_H}px`,
          }}
        >
          <div className="tl-head tl-head-ruler" />
          <div className="tl-ruler" {...scrub} aria-label="Time ruler: click or drag to seek">
            <canvas ref={rulerCanvas} className="tl-canvas" />
          </div>
          {view && (
            <AudioLanes
              geometry={geometry}
              registerPainter={registerPainter}
              requestRedraw={requestRedraw}
              scrub={scrub}
              timeAtClientX={timeAtClientX}
              voiceOverlay={null}
              disabled={!view}
              selectedStrip={strip}
              headExtra={(channel) => <StripExtra channel={channel} active={active} disabled={disabled} />}
            />
          )}
          {!timed && (
            <p className="mst-untimed" style={{left: STRIP_W, top: RULER_H}}>
              {view ? 'Nothing on the timeline yet: the lanes fill in when the voiceover has been timed.' : 'No project open'}
            </p>
          )}
          <div className="tl-playhead" ref={playheadRef} aria-hidden>
            <span className="tl-playhead-cap" />
          </div>
        </div>
      </div>

      <MasteringDock active={active} disabled={disabled} />
    </div>
  );
}
