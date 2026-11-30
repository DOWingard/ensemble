// Transport controls under the viewer: play/pause, scrub bar, time readout (scene-local and
// global), previous/next scene, Scene/Full focus, loop, mute, fullscreen. The playhead comes from
// the playback bus so only this bar re-renders at frame rate.
import React, {useEffect, useRef, useState} from 'react';
import type {ProjectView} from '../../../shared/types';
import {playback} from '../../playback';
import {fmtTime} from '../../refs';
import {clog} from '../../log';
import {sceneAt, toGlobalFrame, toPlayerFrame, type ViewerMode} from './mode';
import {IconExitFullscreen, IconFullscreen, IconLoop, IconMuted, IconNext, IconPause, IconPlay, IconPrev, IconVolume} from './icons';

export type ControlActions = {
  toggle(e?: React.SyntheticEvent): void;
  play(): void;
  pause(): void;
  isPlaying(): boolean;
  seekGlobal(frame: number, reason: string): void;
  prevScene(): void;
  nextScene(): void;
  setFocusMode(f: 'scene' | 'full'): void;
  toggleLoop(): void;
  toggleMute(): void;
  toggleFullscreen(): void;
};

type Props = {
  view: ProjectView;
  mode: Extract<ViewerMode, {kind: 'project' | 'single'}>;
  focus: 'scene' | 'full';
  playing: boolean;
  muted: boolean;
  loop: boolean;
  fullscreen: boolean;
  actions: ControlActions;
};

/** Keeps toolbar buttons from taking focus, so Space keeps meaning play/pause. */
const noFocus = (e: React.MouseEvent) => e.preventDefault();

const Btn: React.FC<{title: string; on?: boolean; disabled?: boolean; onClick(e: React.MouseEvent): void; children: React.ReactNode; className?: string}> = ({
  title,
  on,
  disabled,
  onClick,
  children,
  className,
}) => (
  <button
    type="button"
    className={`en-btn en-btn-ghost en-btn-icon vc-btn${className ? ` ${className}` : ''}`}
    title={title}
    aria-label={title}
    aria-pressed={on === undefined ? undefined : on}
    disabled={disabled}
    onMouseDown={noFocus}
    onClick={onClick}
  >
    {children}
  </button>
);

export const ViewerControls: React.FC<Props> = ({view, mode, focus, playing, muted, loop, fullscreen, actions}) => {
  const fps = view.project.fps;
  const [global, setGlobal] = useState(playback.frame);
  useEffect(() => playback.subscribe(setGlobal), []);

  // Playable window in Player frames, and the same window as global frames for labels.
  const lo = mode.kind === 'project' ? (mode.range?.start ?? 0) : 0;
  const hi = mode.kind === 'project' ? (mode.range?.end ?? mode.duration - 1) : mode.duration - 1;
  const span = Math.max(1, hi - lo);
  const playerFrame = toPlayerFrame(mode, global);
  const ratio = Math.min(1, Math.max(0, (playerFrame - lo) / span));
  const at = sceneAt(view, mode, playerFrame);

  // ----- scrubbing
  const barRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{pointerId: number; resume: boolean} | null>(null);
  const [hover, setHover] = useState<{x: number; frame: number} | null>(null);

  const frameAtX = (clientX: number) => {
    const r = barRef.current?.getBoundingClientRect();
    if (!r || r.width <= 0) return null;
    const t = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
    return {x: t * r.width, frame: Math.round(lo + t * (hi - lo))};
  };
  const seekToX = (clientX: number) => {
    const f = frameAtX(clientX);
    if (f) actions.seekGlobal(toGlobalFrame(mode, f.frame), 'scrub');
  };
  const onBarDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch (err) {
      clog('warn', 'viewer', 'scrub bar pointer capture failed', {}, err);
    }
    drag.current = {pointerId: e.pointerId, resume: actions.isPlaying()};
    if (drag.current.resume) actions.pause();
    seekToX(e.clientX);
  };
  const onBarMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const f = frameAtX(e.clientX);
    setHover(f);
    if (drag.current && e.pointerId === drag.current.pointerId) seekToX(e.clientX);
  };
  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointerId) return;
    drag.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* already released */
    }
    if (d.resume) actions.play();
  };

  // Clip boundaries for context on the full-video bar.
  const segments =
    mode.kind === 'project' && !mode.range
      ? view.clips.map((c) => ({
          key: `${c.slot}`,
          left: ((c.from - lo) / span) * 100,
          width: (c.frames / span) * 100,
          selected: !!mode.clip && c.slot === mode.clip.slot,
          empty: !c.sceneId,
        }))
      : [];

  const sceneLabel = at ? `${at.sceneId}` : '—';
  const localNow = at ? fmtTime(at.frame / fps) : '—';
  const localDur = at ? fmtTime(at.frames / fps) : '';
  const globalNow = fmtTime(toGlobalFrame(mode, playerFrame) / fps);
  const globalDur = fmtTime(Math.max(view.totalFrames, mode.kind === 'single' ? mode.offset + mode.duration : 0) / fps);
  const sceneFocus = mode.kind === 'single' || focus === 'scene';
  const hoverLabel = hover ? fmtTime(toGlobalFrame(mode, hover.frame) / fps) : null;

  return (
    <div className="viewer-controls">
      <div
        ref={barRef}
        className={`vc-scrub${mode.kind === 'project' && mode.range ? ' is-range' : ''}`}
        onPointerDown={onBarDown}
        onPointerMove={onBarMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={() => setHover(null)}
        role="slider"
        aria-label="Playhead"
        aria-valuemin={lo}
        aria-valuemax={hi}
        aria-valuenow={playerFrame}
      >
        <div className="vc-track">
          {segments.map((s) => (
            <div key={s.key} className={`vc-seg${s.selected ? ' is-selected' : ''}${s.empty ? ' is-empty' : ''}`} style={{left: `${s.left}%`, width: `${s.width}%`}} />
          ))}
          <div className="vc-fill" style={{width: `${ratio * 100}%`}} />
        </div>
        <div className="vc-thumb" style={{left: `${ratio * 100}%`}} />
        {hover && hoverLabel ? (
          <div className="vc-hover" style={{left: hover.x}}>
            {hoverLabel}
          </div>
        ) : null}
      </div>
      <div className="vc-row">
        <Btn title="Previous scene (↑)" onClick={() => actions.prevScene()}>
          <IconPrev />
        </Btn>
        <button type="button" className="en-btn en-btn-primary en-btn-icon vc-play" title={playing ? 'Pause (Space)' : 'Play (Space)'} aria-label={playing ? 'Pause' : 'Play'} onMouseDown={noFocus} onClick={(e) => actions.toggle(e)}>
          {playing ? <IconPause size={14} /> : <IconPlay size={14} />}
        </button>
        <Btn title="Next scene (↓)" onClick={() => actions.nextScene()}>
          <IconNext />
        </Btn>
        <div className="vc-time" title="Scene time / scene length · video time / video length">
          <span className="vc-scene">{sceneLabel}</span>
          <span>
            {localNow}
            {localDur ? <span className="vc-dim"> / {localDur}</span> : null}
          </span>
          <span className="vc-sep">·</span>
          <span className="vc-dim">
            {globalNow} / {globalDur}
          </span>
        </div>
        <div className="vc-spacer" />
        <div className="vc-segmented en-seg" role="group" aria-label="Playback focus">
          <button type="button" className={`en-seg-opt${sceneFocus ? ' is-on' : ''}`} onMouseDown={noFocus} onClick={() => actions.setFocusMode('scene')} title="Play only the selected scene">
            Scene
          </button>
          <button type="button" className={`en-seg-opt${!sceneFocus ? ' is-on' : ''}`} onMouseDown={noFocus} onClick={() => actions.setFocusMode('full')} title="Play the whole video">
            Full
          </button>
        </div>
        <Btn title={loop ? 'Loop on' : 'Loop off'} on={loop} onClick={() => actions.toggleLoop()}>
          <IconLoop />
        </Btn>
        <Btn title={muted ? 'Unmute' : 'Mute'} on={muted} onClick={() => actions.toggleMute()}>
          {muted ? <IconMuted /> : <IconVolume />}
        </Btn>
        <Btn title={fullscreen ? 'Exit fullscreen' : 'Fullscreen'} onClick={() => actions.toggleFullscreen()}>
          {fullscreen ? <IconExitFullscreen /> : <IconFullscreen />}
        </Btn>
      </div>
    </div>
  );
};
