// One audio lane of the timeline. The voiceover lane draws the voiceover's waveform (scaled by its
// fader); a background lane draws each clip's waveform on its canvas (scaled by the clip's gain and
// fades, the channel's fader and broadband ducking) under a block per clip that takes the pointer:
// drag to move (also to another background lane), drag an edge to trim, drag a fade handle of the
// selected clip, right click for its menu. Samples dragged from the audio list, library items and
// files dropped on a background lane become clips at the drop time. Clicks on the empty part seek.
import {useEffect, useRef, useState, useSyncExternalStore, type DragEvent, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode} from 'react';
import {MIX_RATE, VOICE_CHANNEL, isVoice, toFrames, type AudioMix, type MixChannel, type MixClip} from '../../../shared/audioMix';
import {clipGainAt, stripGainAt, type MixPlan, type PlanClip, type PlanStrip} from '../../../shared/mixPlan';
import type {SampleView} from '../../../shared/projectAudio';
import {LIBRARY_DRAG_MIME, SAMPLE_DRAG_MIME, beatStartsOf, currentMix, duckGainAt, onPeaks, peaksOf, useAudio, type SampleDrag} from '../../audio';
import {clog} from '../../log';
import {openContextMenu} from '../../menu/state';
import {playback} from '../../playback';
import {fmtTime} from '../../refs';
import {useStudio} from '../../store';
import {fmtMinSec} from '../../time';
import {
  EDGE_PX,
  FADE_HANDLE_MIN_PX,
  dragFade,
  drawClipWave,
  drawWaveform,
  gripAt,
  moveClip,
  prepCanvas,
  readPalette,
  snapEdge,
  trimLeft,
  trimRight,
  type ClipGrip,
  type ClipSpan,
  type Palette,
  type SnapTargets,
} from './draw';
import type {TimelineGeometry, TimelineRowsProps} from './rows';

/** Pointer travel (px) before a press on a clip becomes a drag. */
const DRAG_START_PX = 3;

/** Ctrl+Z (or Cmd+Z) on the lanes takes back the last mix change. */
export const undoKey = (e: KeyboardEvent) => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    e.stopPropagation();
    void useAudio.getState().undoMix();
  }
};

/** Where an edge may snap: the playhead, 0 and the beat cuts, and the edges of every other clip. */
export const snapTargetsOf = (mix: AudioMix | null, except: string | null): SnapTargets => {
  const view = useStudio.getState().view;
  const edges: number[] = [];
  for (const ch of mix?.channels ?? []) for (const c of ch.clips) if (c.id !== except) edges.push(c.start, c.start + (c.out - c.in));
  return {playhead: view ? playback.frame / view.project.fps : null, beats: [0, ...(view ? (beatStartsOf(view) ?? []) : [])], edges};
};

const spanOf = (c: MixClip): ClipSpan => ({start: c.start, in: c.in, out: c.out, fadeIn: c.fadeIn, fadeOut: c.fadeOut});

/** The clip as the plan has it, or worked out the same way from the mix (a muted channel is not in
 * the plan but is still drawn). */
const planClipOf = (c: MixClip, strip: PlanStrip | null): Pick<PlanClip, 'start' | 'len' | 'gain' | 'fi' | 'fo'> =>
  strip?.clips.find((p) => p.id === c.id) ?? {start: toFrames(c.start), len: toFrames(c.out) - toFrames(c.in), gain: c.gain, fi: toFrames(c.fadeIn), fo: toFrames(c.fadeOut)};
const faderOf = (ch: MixChannel, strip: PlanStrip | null): Pick<PlanStrip, 'gain' | 'mute' | 'Fi' | 'Fo'> => strip ?? {gain: ch.gain, mute: ch.mute, Fi: toFrames(ch.fadeIn), Fo: toFrames(ch.fadeOut)};

export type AudioLaneProps = Pick<TimelineRowsProps, 'registerPainter' | 'requestRedraw' | 'scrub' | 'timeAtClientX'> & {
  channel: MixChannel;
  tag: string;
  geometry: TimelineGeometry;
  plan: MixPlan | null;
  samples: ReadonlyMap<string, SampleView>;
  /** The project's samples are loaded (before that a clip is not shown as missing). */
  samplesLoaded: boolean;
  duckCurve: {rate: number; gains: Float32Array} | null;
  selectedClip: string | null;
  readOnly: boolean;
  /** Drawn over the voiceover lane, and its texts. */
  children?: ReactNode;
};

export function AudioLane(props: AudioLaneProps) {
  const {channel: ch, tag, geometry: g, plan, samples, samplesLoaded, duckCurve, selectedClip, readOnly, registerPainter, requestRedraw, scrub, timeAtClientX, children} = props;
  const voice = isVoice(ch.id);
  const view = useStudio((s) => s.view);
  const waveform = useStudio((s) => s.waveform);
  const waveformDuration = useStudio((s) => s.waveformDuration);
  const audioDur = waveformDuration ?? view?.project.audio?.duration ?? 0;
  const strip = plan ? (voice ? plan.voice : (plan.backgrounds.find((s) => s.id === ch.id) ?? null)) : null;
  const projectId = view?.project.id ?? null;

  const canvas = useRef<HTMLCanvasElement>(null);
  const palette = useRef<Palette | null>(null);
  const live = useRef({ch, strip, plan, samples, duckCurve, selectedClip, waveform, audioDur, projectId});
  live.current = {ch, strip, plan, samples, duckCurve, selectedClip, waveform, audioDur, projectId};
  const [drop, setDrop] = useState<{t: number; ok: boolean} | null>(null);

  useEffect(
    () =>
      registerPainter((geo, {x0, width}) => {
        const cv = canvas.current;
        if (!cv?.parentElement) return;
        const L = live.current;
        cv.style.transform = `translateX(${x0}px)`;
        const h = cv.parentElement.clientHeight;
        const ctx = prepCanvas(cv, width, h);
        if (!ctx) return;
        const pal = palette.current ?? (palette.current = readPalette(cv));
        const fader = faderOf(L.ch, L.strip);
        const end = L.plan?.end ?? toFrames(geo.videoDur > 0 ? geo.videoDur : L.audioDur);
        const faderAt = (t: number) => (L.plan ? stripGainAt(fader, toFrames(t), end) : 1);
        if (voice) {
          if (L.waveform && L.audioDur > 0) drawWaveform(ctx, {x0, width, height: h, pxPerSec: geo.pxPerSec, peaks: L.waveform, duration: L.audioDur, palette: pal, selected: geo.selectedRange, gain: faderAt});
          return;
        }
        const broadband = !!L.duckCurve && !!L.plan?.duck && !L.plan.duck.spectral;
        for (const c of L.ch.clips) {
          const sample = L.samples.get(c.sample);
          if (!sample || sample.missing) continue;
          const peaks = peaksOf(L.projectId, sample);
          if (!peaks) continue;
          const pc = planClipOf(c, L.strip);
          drawClipWave(ctx, {
            x0,
            width,
            pxPerSec: geo.pxPerSec,
            top: 14,
            bottom: h - 5,
            start: c.start,
            in: c.in,
            len: c.out - c.in,
            peaks: peaks.peaks,
            rate: peaks.rate,
            gain: (t) => clipGainAt(pc, toFrames(t) - pc.start) * faderAt(t) * (broadband ? duckGainAt(L.duckCurve, t) : 1),
            color: c.id === L.selectedClip ? pal.clipWaveSel : pal.clipWave,
          });
        }
      }),
    [registerPainter, voice],
  );
  useEffect(() => onPeaks(requestRedraw), [requestRedraw]);
  useEffect(() => requestRedraw(), [ch, strip, plan, samples, duckCurve, selectedClip, waveform, audioDur, requestRedraw]);

  // ---------------------------------------------------------------- drops

  const accepts = (e: DragEvent) => {
    const t = e.dataTransfer.types;
    return t.includes(SAMPLE_DRAG_MIME) || t.includes(LIBRARY_DRAG_MIME) || t.includes('Files');
  };
  const dropTime = (e: DragEvent) => snapEdge(timeAtClientX(e.clientX), snapTargetsOf(currentMix(), null), g.pxPerSec, e.altKey);
  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (readOnly || !accepts(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = voice ? 'none' : 'copy';
    const t = dropTime(e);
    if (drop?.t !== t || drop.ok === voice) setDrop({t, ok: !voice});
  };
  const onDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrop(null);
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    setDrop(null);
    if (readOnly || !accepts(e)) return;
    e.preventDefault();
    if (voice) {
      useStudio.getState().pushToast('info', 'The voiceover channel cannot hold clips.');
      clog('info', 'timeline', 'drop on the voiceover lane refused');
      return;
    }
    dropOnChannel(e, ch.id, dropTime(e));
  };

  // ---------------------------------------------------------------- the empty part

  const onContextMenu = (e: MouseEvent<HTMLDivElement>) => {
    if (readOnly) return;
    const time = timeAtClientX(e.clientX);
    if (voice) openContextMenu(e, 'audio-voice', {time});
    else openContextMenu(e, 'audio-lane', {channel: ch.id, time});
  };

  const px = g.pxPerSec;
  const videoEnd = g.videoDur > 0 ? g.videoDur : Infinity;
  return (
    <div
      className={`tl-track tl-audio tl-lane${voice ? ' tl-lane-voice' : ''}${drop ? (drop.ok ? ' is-drop' : ' is-drop-no') : ''}`}
      data-channel={ch.id}
      {...scrub}
      onContextMenu={onContextMenu}
      onKeyDown={undoKey}
      onDragEnter={onDragOver}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <canvas ref={canvas} className="tl-canvas" />
      {children}
      {!voice &&
        ch.clips.map((c) => (
          <ClipBlock
            key={c.id}
            clip={c}
            channel={ch.id}
            tag={tag}
            sample={samples.get(c.sample)}
            samplesLoaded={samplesLoaded}
            px={px}
            pad={g.pad}
            fps={g.fps}
            totalFrames={g.totalFrames}
            videoEnd={videoEnd}
            selected={c.id === selectedClip}
            readOnly={readOnly}
            timeAtClientX={timeAtClientX}
          />
        ))}
      {!voice && !ch.clips.length && <span className="tl-track-empty">Empty · drag a sample here from the Audio tab</span>}
      {drop?.ok && <span className="tl-lane-mark" style={{left: g.pad + drop.t * px}} aria-hidden />}
    </div>
  );
}

/** Places what a drag carries on `channel` (or a new one) at `time`. */
export const dropOnChannel = (e: DragEvent, channel: string, time: number): void => {
  const a = useAudio.getState();
  const raw = e.dataTransfer.getData(SAMPLE_DRAG_MIME);
  if (raw) {
    let drag: SampleDrag | null = null;
    try {
      drag = JSON.parse(raw) as SampleDrag;
    } catch (err) {
      clog('warn', 'timeline', 'a dropped sample carried data that is not JSON; ignored', {length: raw.length}, err);
      return;
    }
    clog('info', 'timeline', 'samples dropped on a lane', {channel, time, source: drag.source});
    if (drag.source === 'project') a.placeClips(channel, drag.ids, time);
    else void a.placeFromLibrary(channel, drag.id, time);
    return;
  }
  const lib = e.dataTransfer.getData(LIBRARY_DRAG_MIME);
  if (lib) {
    clog('info', 'timeline', 'library item dropped on a lane', {channel, time});
    void a.placeFromLibrary(channel, lib, time);
    return;
  }
  const files = Array.from(e.dataTransfer.files ?? []);
  if (files.length) {
    clog('info', 'timeline', 'files dropped on a lane', {channel, time, files: files.length});
    void a.placeFiles(channel, files, time);
    return;
  }
  clog('debug', 'timeline', 'drop on a lane with nothing usable in it', {types: [...e.dataTransfer.types]});
};

// ---------------------------------------------------------------- dragging a clip

// A drag outlives the block it started on: moved to another lane, the clip is drawn by that lane
// (a new block), so the drag listens on the window and is kept here.
type Drag = {
  clip: string;
  pointerId: number;
  grip: ClipGrip;
  startX: number;
  px: number;
  orig: ClipSpan & {channel: string};
  duration: number;
  targets: SnapTargets;
  moved: boolean;
  last: {span: ClipSpan; channel: string} | null;
  raf: number;
  stop(): void;
};

let drag: Drag | null = null;
const dragSubs = new Set<() => void>();
const notifyDrag = () => dragSubs.forEach((fn) => fn());
const subscribeDrag = (fn: () => void) => {
  dragSubs.add(fn);
  return () => void dragSubs.delete(fn);
};
/** The clip being dragged, if any. */
const useDraggedClip = () => useSyncExternalStore(subscribeDrag, () => (drag?.moved ? drag.clip : null));

/** The fields a drag of `grip` sends; the same keys on every step, so the steps replace each other. */
const patchOf = (grip: ClipGrip, s: ClipSpan, channel: string) => {
  switch (grip) {
    case 'move':
      return {channel, start: s.start};
    case 'trim-left':
      return {start: s.start, in: s.in, fadeIn: s.fadeIn, fadeOut: s.fadeOut};
    case 'trim-right':
      return {out: s.out, fadeIn: s.fadeIn, fadeOut: s.fadeOut};
    case 'fade-in':
      return {fadeIn: s.fadeIn};
    case 'fade-out':
      return {fadeOut: s.fadeOut};
  }
};

/** Where the clip goes for a pointer `dx` px from where the drag started. */
const stepOf = (d: Drag, dx: number, alt: boolean, overChannel: string | undefined): {span: ClipSpan; channel: string} => {
  const dt = dx / d.px;
  const snap = (t: number) => snapEdge(t, d.targets, d.px, alt);
  if (d.grip === 'move') {
    const channel = overChannel && overChannel !== VOICE_CHANNEL ? overChannel : (d.last?.channel ?? d.orig.channel);
    return {span: moveClip(d.orig, dt, snap), channel};
  }
  if (d.grip === 'trim-left') return {span: trimLeft(d.orig, dt, snap), channel: d.orig.channel};
  if (d.grip === 'trim-right') return {span: trimRight(d.orig, dt, d.duration, snap), channel: d.orig.channel};
  return {span: dragFade(d.orig, d.grip === 'fade-in' ? 'fadeIn' : 'fadeOut', Math.round(dt * MIX_RATE) / MIX_RATE), channel: d.orig.channel};
};

const startDrag = (init: Omit<Drag, 'moved' | 'last' | 'raf' | 'stop'>) => {
  drag?.stop();
  const a = () => useAudio.getState();
  const d: Drag = {...init, moved: false, last: null, raf: 0, stop: () => finish(true)};
  const send = () => {
    d.raf = 0;
    if (d.last) a().setClip(d.clip, patchOf(d.grip, d.last.span, d.last.channel));
  };
  const onMove = (e: globalThis.PointerEvent) => {
    if (e.pointerId !== d.pointerId) return;
    const dx = e.clientX - d.startX;
    if (!d.moved) {
      if (Math.abs(dx) < DRAG_START_PX) return;
      d.moved = true;
      a().setDragging(true);
      notifyDrag();
    }
    const lane = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('.tl-lane[data-channel]');
    d.last = stepOf(d, dx, e.altKey, lane?.dataset.channel);
    if (!d.raf) d.raf = requestAnimationFrame(send);
  };
  const onUp = (e: globalThis.PointerEvent) => {
    if (e.pointerId === d.pointerId) finish(e.type === 'pointercancel');
  };
  // Escape during a drag puts the clip back (and does nothing else).
  const onKey = (e: globalThis.KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    finish(true);
  };
  function finish(cancel: boolean) {
    if (drag !== d) return;
    drag = null;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    window.removeEventListener('keydown', onKey, true);
    if (d.raf) cancelAnimationFrame(d.raf);
    notifyDrag();
    if (!d.moved) return;
    a().setDragging(false);
    if (cancel) {
      a().setClip(d.clip, patchOf(d.grip, d.orig, d.orig.channel));
      clog('debug', 'timeline', 'clip drag cancelled', {clip: d.clip, grip: d.grip});
    } else {
      send();
      clog('debug', 'timeline', 'clip edited by dragging', {clip: d.clip, grip: d.grip, start: d.last?.span.start, channel: d.last?.channel});
    }
  }
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
  window.addEventListener('keydown', onKey, true);
  drag = d;
};

// ---------------------------------------------------------------- one clip

type ClipBlockProps = {
  clip: MixClip;
  channel: string;
  tag: string;
  sample: SampleView | undefined;
  samplesLoaded: boolean;
  px: number;
  pad: number;
  fps: number;
  totalFrames: number;
  videoEnd: number;
  selected: boolean;
  readOnly: boolean;
  timeAtClientX(clientX: number): number;
};

function ClipBlock({clip: c, channel, tag, sample, samplesLoaded, px, pad, fps, totalFrames, videoEnd, selected, readOnly, timeAtClientX}: ClipBlockProps) {
  const dragged = useDraggedClip() === c.id;
  const [grip, setGrip] = useState<ClipGrip>('move');
  const missing = samplesLoaded && (!sample || sample.missing);
  const name = sample?.name ?? c.sample;
  const len = c.out - c.in;
  const left = pad + c.start * px;
  const width = Math.max(2, len * px);
  const cutAt = videoEnd - c.start;
  const a = () => useAudio.getState();

  const gripOf = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return gripAt(e.clientX - r.left, e.clientY - r.top, r.width, spanOf(c), px, selected);
  };
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // Not a scrub of the lane under it.
    e.stopPropagation();
    a().selectClip(c.id);
    if (readOnly || missing) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    startDrag({clip: c.id, pointerId: e.pointerId, grip: gripOf(e), startX: e.clientX, px, orig: {...spanOf(c), channel}, duration: sample?.duration ?? Infinity, targets: snapTargetsOf(currentMix(), c.id)});
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag && !readOnly && !missing) setGrip(gripOf(e));
  };
  const onDoubleClick = () => {
    if (totalFrames <= 0) return;
    playback.seek(Math.min(totalFrames - 1, Math.round(c.start * fps)));
  };
  const onContextMenu = (e: MouseEvent<HTMLDivElement>) => {
    if (readOnly) {
      e.preventDefault();
      return;
    }
    a().selectClip(c.id);
    openContextMenu(e, 'audio-clip', {channel, clipId: c.id, sampleId: c.sample, time: timeAtClientX(e.clientX)});
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.key === 'Delete' || e.key === 'Backspace') && !readOnly) {
      e.preventDefault();
      e.stopPropagation();
      a().removeClip(c.id);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      a().selectClip(c.id);
      return;
    }
    undoKey(e);
  };

  const title = missing
    ? `Missing: ${name}\nThe sample is no longer in the project; this clip is silent and left out of exports.`
    : `${name} · ${fmtMinSec(len, 1)} at ${fmtTime(c.start)} · ${tag}\nDrag to move · drag an edge to trim · right-click for more`;
  const cls = ['tl-aclip', selected ? 'selected' : '', missing ? 'missing' : '', dragged ? 'is-dragging' : '', grip === 'trim-left' || grip === 'trim-right' ? 'grip-trim' : ''].filter(Boolean).join(' ');
  const handles = selected && !missing && !readOnly && width >= FADE_HANDLE_MIN_PX;
  return (
    <div
      className={cls}
      style={{left, width}}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      aria-label={missing ? `Missing: ${name}` : `${name}, ${fmtMinSec(len, 1)} at ${fmtTime(c.start)} on ${tag}`}
      title={title}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
      onKeyDown={onKeyDown}
    >
      {width >= 24 && <span className="tl-aclip-label">{missing ? `Missing: ${name}` : name}</span>}
      {cutAt < len && <span className="tl-aclip-cut" style={{left: Math.max(0, cutAt * px)}} aria-hidden />}
      {handles && (
        <>
          <span className="tl-aclip-fadeline" style={{left: 0, width: c.fadeIn * px}} aria-hidden />
          <span className="tl-aclip-fadeline" style={{right: 0, width: c.fadeOut * px}} aria-hidden />
          <span className="tl-aclip-fade" style={{left: Math.max(EDGE_PX / 2, c.fadeIn * px)}} aria-hidden />
          <span className="tl-aclip-fade" style={{left: Math.min(width - EDGE_PX / 2, width - c.fadeOut * px)}} aria-hidden />
        </>
      )}
    </div>
  );
}
