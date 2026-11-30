// The video viewer: a @remotion/player running the project's scene modules (hot-reloaded source,
// no render needed), custom transport controls, and the two ways to point the agent at something
// on screen — right click (a point) and the lasso tool (a drawn region). Both pause, resolve the
// scene + scene-local frame under the playhead, hit-test the live DOM for the scene components
// involved, and open the comment overlay with that reference. Playback runs through the media
// engine: rendered clips and the voiceover play in one <video> whose clock drives the playhead, and
// the paused Player is seeked under spans without a usable render (live code drawn over the video).
// The audio mix (every channel with its effects, the ducking and the master chain, as the export
// renders it) plays through the AudioMixer beside it; when the Player plays by itself it plays the
// rendered project mix instead. The V1 fade from/to black of the whole video is a black layer over
// the stage, driven by the playhead.
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {flushSync} from 'react-dom';
import {Player, type PlayerRef} from '@remotion/player';
import {S} from '@stack/style';
import type {ProjectView, Ref, ReviewView, SceneId, SceneRuntime} from '../../../shared/types';
import {sceneAtFrame, useStudio} from '../../store';
import {playback} from '../../playback';
import {clog} from '../../log';
import {sceneTitle} from '../../refs';
import {isPastGate} from '../../review';
import {onSceneHotUpdate, useSceneEntries} from '../../scenes';
import {setKeyActions, type KeyActions} from '../../keys';
import {registerFocusMode} from '../../store/tabs';
import {compositionGeometry, findCompositionElement, hitsAtPoint, hitsInPolygon, polygonBBox} from '../../hittest';
import {ViewerVideo, type ViewerVideoProps} from './ViewerVideo';
import {MediaEngine, engineSupported, type EngineSegment, type EngineTimeline} from './mediaEngine';
import {AudioMixer} from './mixer';
import {videoFadeBlack} from '../../../shared/audioMix';
import {useMix, usePlan, useProjectMixUrl} from '../../audio';
import {ViewerControls, type ControlActions} from './ViewerControls';
import {LassoLayer, type LassoHandle, type Marker} from './LassoLayer';
import {KernelSheets} from './KernelSheets';
import {menuOpen, openContextMenu, subscribeMenu} from '../../menu/state';
import {isKernelScene} from '../../../shared/kernel';
import {clipAt, computeMode, liveReason, playBounds, sceneAt, toGlobalFrame, toPlayerFrame, type ViewerMode} from './mode';
import './Viewer.css';

const PREF_LOOP = 'studio.viewer.loop';
const PREF_MUTED = 'studio.viewer.muted';

// Per-viewer conveniences only; storage may be unavailable (private mode, blocked site data).
const readPref = (key: string, fallback: boolean) => {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === '1';
  } catch {
    return fallback;
  }
};
const writePref = (key: string, value: boolean) => {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch (err) {
    clog('debug', 'viewer', 'preference not saved (storage unavailable)', {key}, err);
  }
};

/** Comment refs may be copied by the store; compare by value as a fallback. */
const sameRef = (a: Ref, b: Ref) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** Black over a rendered clip at a clip-local frame: the fade FadeShell draws around live scenes,
 * which clip renders do not contain. */
const fadeBlack = (local: number, frames: number, fps: number, fadeIn: boolean, fadeOut: boolean) => {
  const tin = Math.max(1, Math.round(S.transitions.scene.fadeIn * fps));
  const tout = Math.max(1, Math.round(S.transitions.scene.fadeOut * fps));
  if (frames <= tin + tout) return 0;
  if (local < tin) return fadeIn ? Math.max(0, 1 - local / tin) : 0;
  if (local > frames - tout) return fadeOut ? Math.min(1, (local - (frames - tout)) / tout) : 0;
  return 0;
};

const BUSY: SceneRuntime['status'][] = ['editing', 'queued', 'rendering'];
const statusText: Record<SceneRuntime['status'], string> = {idle: '', editing: 'Agent editing', queued: 'Render queued', rendering: 'Rendering', error: 'Error'};

/** Scene label above the stage; follows the playhead without re-rendering the Viewer. */
const SceneHeader: React.FC<{view: ProjectView; mode: Extract<ViewerMode, {kind: 'project' | 'single'}>}> = ({view, mode}) => {
  const [global, setGlobal] = useState(playback.frame);
  useEffect(() => playback.subscribe(setGlobal), []);
  const at = sceneAt(view, mode, toPlayerFrame(mode, global));
  if (!at) return <span className="vh-title vh-dim">No scene at the playhead</span>;
  const meta = view.project.scenes.find((s) => s.id === at.sceneId);
  const rt = view.runtime[at.sceneId];
  const status = rt?.status ?? 'idle';
  return (
    <>
      <span className="vh-id">{at.sceneId}</span>
      <span className="vh-title">{sceneTitle(view, at.sceneId)}</span>
      {meta ? <span className="vh-dim">Beat {meta.beat + 1}</span> : null}
      {mode.kind === 'single' ? <span className="en-tag">Library preview · not in the channel</span> : null}
      {BUSY.includes(status) ? (
        <span className="vh-status is-busy">
          {statusText[status]}
          {status === 'rendering' && typeof rt?.progress === 'number' ? ` ${Math.round(rt.progress * 100)}%` : ''}
        </span>
      ) : null}
      {status === 'error' || rt?.error ? (
        <span className="vh-status is-error" title={rt?.error ?? ''}>
          {rt?.error ? rt.error.split('\n')[0].slice(0, 80) : 'Error'}
        </span>
      ) : null}
    </>
  );
};

const NO_SHEETS: ReviewView['kernelSheets'] = [];

export const Viewer = () => {
  const view = useStudio((s) => s.view);
  const timings = useStudio((s) => s.timings);
  const selectedSceneId = useStudio((s) => s.selectedSceneId);
  const focus = useStudio((s) => s.focus);
  const tool = useStudio((s) => s.tool);
  const comment = useStudio((s) => s.comment);
  // Auto builds render the kernel pages (cast sheet, look) before any scene: shown while there is nothing to play yet.
  const kernelSheets = useStudio((s) => (s.view?.project.mode === 'auto' ? (s.review?.kernelSheets ?? NO_SHEETS) : NO_SHEETS));
  const entries = useSceneEntries(view);
  const mix = useMix();
  const plan = usePlan();
  /** The Player plays by itself (no media engine, or no live mix here): it then plays the rendered
   * project mix, fetched again a little after each change. */
  const [playerSound, setPlayerSound] = useState(() => !engineSupported());
  const mixSrc = useProjectMixUrl(view, playerSound);

  const mode = useMemo(() => computeMode(view, timings, selectedSceneId, focus), [view, timings, selectedSceneId, focus]);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const modeKey = mode.kind === 'empty' ? 'empty' : mode.key;
  const rangeKey = mode.kind === 'project' ? (mode.range ? `${mode.range.start}-${mode.range.end}` : 'all') : '-';
  const projectId = view?.project.id ?? null;
  const shownProject = useRef<string | null>(null);
  const shownKey = useRef<string | null>(null);
  // An auto build past the review gate with nothing placed or picked yet: the empty project video
  // would only be black, so the viewer shows the kernel pages (or what the build is doing) instead.
  const waiting = !!view && view.project.mode === 'auto' && !selectedSceneId && !view.clips.some((c) => c.sceneId) && (kernelSheets.length > 0 || isPastGate(view.project.build));
  const hasPlayer = mode.kind !== 'empty' && !!view && !!timings && !waiting;

  const rootRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<PlayerRef>(null);
  const lassoRef = useRef<LassoHandle>(null);
  /** Global frame to seek to once the Player shows the composition the seek was meant for. */
  const pendingSeek = useRef<number | null>(null);
  /** Set when a tab switch leaves a playing library preview: play once the new composition is up. */
  const resumeAfterSwitch = useRef(false);
  /** Scene under the playhead at the previous frame update (selection follows changes). */
  const lastAt = useRef<string | null | undefined>(undefined);

  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(() => readPref(PREF_MUTED, false));
  const [loop, setLoop] = useState(() => readPref(PREF_LOOP, false));
  const [fullscreen, setFullscreen] = useState(false);
  const [marker, setMarker] = useState<Marker | null>(null);

  const fps = view?.project.fps ?? 60;
  const width = view?.project.width ?? 1920;
  const height = view?.project.height ?? 1080;

  // ---------------------------------------------------------------- scene errors
  const errorLog = useRef(new Map<string, number>());
  const onSceneError = useCallback((sceneId: string, error: Error) => {
    // Error boundaries can re-catch on every hot update; log each distinct error at most every 10 s.
    const key = `${sceneId}:${error?.message}`;
    const now = Date.now();
    if ((errorLog.current.get(key) ?? 0) > now - 10_000) return;
    errorLog.current.set(key, now);
    clog('error', 'viewer', 'scene threw while rendering in the preview', {sceneId}, error);
  }, []);

  // ---------------------------------------------------------------- rendered clips
  // Scenes Vite hot-updated, with their runtime at that moment. Until the server sends a new
  // runtime for one (it marks the render stale or re-renders), that scene plays live.
  const [hotEdits, setHotEdits] = useState<{dir: string | null; at: Record<SceneId, SceneRuntime | null>}>({dir: null, at: {}});
  useEffect(
    () =>
      onSceneHotUpdate((dir, sceneId) => {
        const v = useStudio.getState().view;
        if (!v || v.dir !== dir) return;
        const rt = v.runtime[sceneId] ?? null;
        setHotEdits((h) => ({dir, at: {...(h.dir === dir ? h.at : {}), [sceneId]: rt}}));
      }),
    [],
  );

  /** Scene id → playback proxy URL for every scene whose render may play; same object while unchanged. */
  const rendersRef = useRef<{key: string; renders: Record<SceneId, string>}>({key: '', renders: {}});
  const previews = useMemo(() => {
    const next: Record<SceneId, string> = {};
    const live: Record<SceneId, string> = {};
    for (const s of view?.project.scenes ?? []) {
      const rt = view?.runtime[s.id];
      const edited = hotEdits.dir === view?.dir && s.id in hotEdits.at && hotEdits.at[s.id] === (rt ?? null);
      const why = liveReason(rt, edited);
      if (why) live[s.id] = why;
      else if (rt?.render && view) next[s.id] = `/api/projects/${encodeURIComponent(view.project.id)}/preview/clip/${encodeURIComponent(`${s.id}-${rt.render.hash}.mp4`)}`;
    }
    const key = JSON.stringify(next);
    if (key !== rendersRef.current.key) {
      const prev = rendersRef.current.renders;
      const changed = [...new Set([...Object.keys(prev), ...Object.keys(next)])].filter((id) => prev[id] !== next[id]);
      clog('debug', 'viewer', 'clip sources changed', {
        rendered: Object.keys(next).length,
        live: Object.keys(live).length,
        changes: Object.fromEntries(changed.map((id) => [id, next[id] ? 'render' : `live (${live[id] ?? 'not in library'})`])),
      });
      rendersRef.current = {key, renders: next};
    }
    return rendersRef.current.renders;
  }, [view?.project.scenes, view?.project.id, view?.runtime, view?.dir, hotEdits]);

  // ---------------------------------------------------------------- composition props
  const singleKey = mode.kind === 'single' ? `${mode.key}:${mode.beat}` : '';
  const inputProps = useMemo<ViewerVideoProps | null>(() => {
    const m = modeRef.current;
    if (!view || !timings) return null;
    if (m.kind === 'single') {
      return {
        clips: [{sceneId: m.sceneId, beat: m.beat, from: 0, frames: m.duration}],
        scenes: entries,
        timings,
        audioSrc: view.audioUrl,
        audioFrom: m.offset,
        fades: true,
        catchErrors: true,
        onSceneError,
        mixSrc,
      };
    }
    if (m.kind === 'project') {
      return {clips: view.clips, scenes: entries, timings, audioSrc: view.audioUrl, audioFrom: 0, fades: true, catchErrors: true, onSceneError, mixSrc};
    }
    return null;
    // singleKey/modeKey encode everything the single-scene composition depends on.
  }, [view?.clips, view?.audioUrl, entries, timings, modeKey, singleKey, onSceneError, mixSrc]); // eslint-disable-line react-hooks/exhaustive-deps

  /** What the media engine plays: the composition's clips as segments (rendered → proxy, otherwise
   * filler under the live scene), gaps filled, on the voiceover's timeline. */
  const engineTimeline = useMemo<EngineTimeline | null>(() => {
    const m = modeRef.current;
    if (!view || !timings || (m.kind !== 'project' && m.kind !== 'single')) return null;
    const fps = view.project.fps;
    const base = `/api/projects/${encodeURIComponent(view.project.id)}/preview`;
    const duration = Math.max(1, m.duration);
    const clips = m.kind === 'single' ? [{sceneId: m.sceneId as SceneId | null, from: 0, frames: m.duration}] : [...view.clips].sort((a, b) => a.from - b.from);
    const segments: EngineSegment[] = [];
    let at = 0;
    const gap = (to: number) => {
      if (to > at) segments.push({key: `${at}:${to - at}:gap`, start: at, frames: to - at, url: null});
      at = Math.max(at, to);
    };
    for (const c of clips) {
      const start = Math.max(at, c.from);
      const end = Math.min(duration, c.from + c.frames);
      if (end <= start) continue;
      gap(start);
      const url = c.sceneId ? (previews[c.sceneId] ?? null) : null;
      segments.push({key: `${start}:${end - start}:${url ?? 'live'}`, start, frames: end - start, url});
      at = end;
    }
    gap(duration);
    const audioOffset = m.kind === 'single' ? m.offset : 0;
    return {
      id: `${view.project.id}|${m.key}|${duration}|${audioOffset}|${fps}|${view.audioUrl ?? ''}|${view.project.audio?.duration ?? 0}`,
      fps,
      durationFrames: duration,
      audioOffsetFrames: audioOffset,
      audioManifestUrl: view.audioUrl ? `${base}/audio` : null,
      fillerUrl: `${base}/filler`,
      segments,
    };
    // singleKey/modeKey encode the composition; previews the rendered clips.
  }, [view?.project.id, view?.project.fps, view?.clips, view?.audioUrl, view?.project.audio?.duration, timings, modeKey, singleKey, mode.kind === 'empty' ? 0 : mode.duration, previews]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------- media engine
  const boxRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const fadeRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<MediaEngine | null>(null);
  const mixerRef = useRef<AudioMixer | null>(null);
  const videoFadeRef = useRef<HTMLDivElement>(null);
  /** Set when this page cannot use the engine (no MSE, or it failed): the Player plays live code. */
  const engineFailed = useRef(!engineSupported());
  /** Bumped when an engine is created, so the timeline effect loads into the new one. */
  const [engineEpoch, setEngineEpoch] = useState(0);
  const loopRef = useRef(loop);
  loopRef.current = loop;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const videoShown = useRef(false);
  const hideToken = useRef(0);
  const primeTimer = useRef(0);
  /** Last frame the engine reported, to resume live playback there if the engine fails. */
  const engineFrame = useRef(0);
  const engineIntent = useRef(false);

  /** The video layer covers the Player while it shows a rendered clip. Toggled outside React. */
  const showVideo = (on: boolean) => {
    if (videoShown.current === on) return;
    videoShown.current = on;
    videoRef.current?.classList.toggle('is-shown', on);
    fadeRef.current?.classList.toggle('is-shown', on);
  };

  const applyFade = (f: number) => {
    const el = fadeRef.current;
    const v = useStudio.getState().view;
    const m = modeRef.current;
    if (!el || !v) return;
    let from = 0;
    let frames = 0;
    let fadeIn = true;
    let fadeOut = true;
    if (m.kind === 'single') frames = m.duration;
    else if (m.kind === 'project') {
      const c = clipAt(v, f);
      if (!c) {
        el.style.opacity = '0';
        return;
      }
      ({from, frames} = c);
      fadeIn = c.fadeIn ?? true;
      fadeOut = c.fadeOut ?? true;
    }
    el.style.opacity = String(fadeBlack(f - from, frames, v.project.fps, fadeIn, fadeOut));
  };

  /** Stops engine playback and hands the frame to the Player (live scene, hit testing). `sync`
   * commits the Player's DOM before returning (pointing at things reads it right away). */
  const stopEngine = (sync: boolean) => {
    const e = engineRef.current;
    const p = playerRef.current;
    engineIntent.current = false;
    if (!e?.playing) return;
    const f = e.pause();
    if (p) {
      if (sync) flushSync(() => p.seekTo(f));
      else p.seekTo(f);
    }
    playback.publish(toGlobalFrame(modeRef.current, f));
    const token = ++hideToken.current;
    if (sync) showVideo(false);
    // Hide the video once the Player has drawn the frame, so the stage never flashes an old one.
    else requestAnimationFrame(() => requestAnimationFrame(() => hideToken.current === token && !engineRef.current?.playing && showVideo(false)));
    clog('debug', 'viewer', 'engine playback stopped', {frame: f});
  };

  /** Frame under the media clock while the engine plays. */
  const onEngineFrame = (f: number) => {
    const e = engineRef.current;
    const p = playerRef.current;
    const m = modeRef.current;
    if (!e || !p || m.kind === 'empty') return;
    engineFrame.current = f;
    const {lo, hi} = playBounds(m);
    if (f >= hi) {
      if (loopRef.current) {
        e.seek(lo);
        return;
      }
      stopEngine(false);
      p.seekTo(hi);
      playback.publish(toGlobalFrame(m, hi));
      return;
    }
    if (f < lo) {
      e.seek(lo);
      return;
    }
    const g = toGlobalFrame(m, f);
    if (e.showsVideo(f) && (videoRef.current?.readyState ?? 0) >= 2) {
      applyFade(f);
      showVideo(true);
    } else {
      // No usable render here: draw the live scene at the media clock's frame (it may skip frames
      // if the scene is heavy; the clock and the voiceover do not wait for it).
      flushSync(() => p.seekTo(f));
      showVideo(false);
    }
    playback.publish(g);
    // While playing the project video, the highlighted scene follows the playhead.
    if (m.kind !== 'project') return;
    const s = useStudio.getState();
    const at = sceneAtFrame(s.view, g);
    if (at === lastAt.current) return;
    lastAt.current = at;
    if (at !== s.selectedSceneId) s.selectScene(at, {seek: false});
  };
  const onEngineFrameRef = useRef(onEngineFrame);
  onEngineFrameRef.current = onEngineFrame;

  const onEngineFatal = (error: Error) => {
    const p = playerRef.current;
    const resume = engineIntent.current;
    engineFailed.current = true;
    setPlayerSound(true);
    engineIntent.current = false;
    showVideo(false);
    boxRef.current?.classList.remove('is-buffering');
    useStudio.getState().pushToast('warn', 'Rendered-clip playback stopped working; the viewer plays the live scene code for the rest of this session.');
    clog('error', 'viewer', 'media engine failed; falling back to live playback', {resume, frame: engineFrame.current}, error);
    if (resume && p) {
      p.seekTo(engineFrame.current);
      p.play();
    }
  };
  const onEngineFatalRef = useRef(onEngineFatal);
  onEngineFatalRef.current = onEngineFatal;

  /** Buffers around a paused playhead so the next play starts at once. */
  const primeSoon = (playerFrame: number) => {
    window.clearTimeout(primeTimer.current);
    primeTimer.current = window.setTimeout(() => {
      const e = engineRef.current;
      if (e && !e.playing && !engineFailed.current) e.prime(playerFrame);
    }, 250);
  };
  const primeSoonRef = useRef(primeSoon);
  primeSoonRef.current = primeSoon;

  /** Play/pause for every caller (controls, keys, timeline, comments): the engine when it can,
   * otherwise the Player. */
  const transport = useMemo(() => {
    const engineReady = () => !engineFailed.current && !!engineRef.current?.timelineId;
    const isPlaying = () => !!engineRef.current?.playing || !!playerRef.current?.isPlaying();
    const play = () => {
      const p = playerRef.current;
      const m = modeRef.current;
      const e = engineRef.current;
      if (!p || m.kind === 'empty') return;
      if (e && engineReady()) {
        if (e.playing) return;
        const {lo, hi} = playBounds(m);
        let f = p.getCurrentFrame();
        if (f >= hi || f < lo) f = lo;
        lastAt.current = undefined;
        hideToken.current++;
        engineIntent.current = true;
        engineFrame.current = f;
        // Inside the play gesture, so the browser lets the audio context run.
        mixerRef.current?.prepare();
        void e.play(f);
        clog('debug', 'viewer', 'playing through the media engine', {frame: f, timeline: e.timelineId});
        return;
      }
      p.play();
    };
    const pause = (sync = false) => {
      if (engineRef.current?.playing) stopEngine(sync);
      else playerRef.current?.pause();
    };
    const toggle = (ev?: React.SyntheticEvent) => {
      if (isPlaying()) pause();
      else if (engineReady()) play();
      else playerRef.current?.toggle(ev);
    };
    return {play, pause, toggle, isPlaying};
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // One engine per mounted stage (the <video> exists only while there is something to play).
  useEffect(() => {
    const video = videoRef.current;
    if (!hasPlayer || !video || engineFailed.current) return;
    const mixer = new AudioMixer(video, {
      // Later plays go through the Player, which plays the rendered mix.
      onUnsupported: () => {
        engineFailed.current = true;
        setPlayerSound(true);
      },
    });
    mixerRef.current = mixer;
    const e = new MediaEngine(video, {
      onFrame: (f) => onEngineFrameRef.current(f),
      onPlaying: (on) => {
        if (on) mixer.start();
        else mixer.stop();
        setPlaying(on || !!playerRef.current?.isPlaying());
      },
      onBuffering: (b) => boxRef.current?.classList.toggle('is-buffering', b),
      onFatal: (err) => onEngineFatalRef.current(err),
    });
    e.setMuted(mutedRef.current);
    engineRef.current = e;
    setEngineEpoch((n) => n + 1);
    clog('info', 'viewer', 'media engine created');
    return () => {
      engineRef.current = null;
      mixerRef.current = null;
      showVideo(false);
      e.destroy();
      mixer.destroy();
    };
  }, [hasPlayer]); // eslint-disable-line react-hooks/exhaustive-deps

  // V1 fade: black over the stage near the start and end of the video, at the playhead's timeline
  // time (also while paused, so the faders preview at once). Not drawn into the scenes' own fades.
  const vfade = mix?.v1;
  const totalFrames = view?.totalFrames ?? 0;
  const fpsNow = view?.project.fps ?? 60;
  useEffect(() => {
    const el = videoFadeRef.current;
    if (!el) return;
    const paint = (g: number) => {
      el.style.opacity = vfade && totalFrames > 0 ? String(videoFadeBlack(vfade, g / fpsNow, totalFrames / fpsNow)) : '0';
    };
    paint(playback.frame);
    return playback.subscribe(paint);
  }, [vfade, totalFrames, fpsNow, hasPlayer]);

  // The mix follows the plan (every change to the mix or the stored audio) and the composition's
  // place on the timeline.
  useEffect(() => {
    if (!view || !engineTimeline) return;
    mixerRef.current?.configure({
      projectId: view.project.id,
      plan,
      offsetSec: engineTimeline.audioOffsetFrames / engineTimeline.fps,
      muted,
    });
  }, [plan, muted, engineTimeline, engineEpoch, view?.project.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // New composition or new clips: load them (in place when only segments changed).
  useEffect(() => {
    const e = engineRef.current;
    if (!e || engineFailed.current || !engineTimeline) return;
    if (e.playing && e.timelineId !== engineTimeline.id) stopEngine(false);
    e.load(engineTimeline);
    const p = playerRef.current;
    if (!e.playing && p) e.prime(p.getCurrentFrame());
  }, [engineTimeline, engineEpoch]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    engineRef.current?.setMuted(muted);
  }, [muted]);

  useEffect(() => () => window.clearTimeout(primeTimer.current), []);

  // ---------------------------------------------------------------- seeking
  const flushPending = useCallback(() => {
    const g = pendingSeek.current;
    const p = playerRef.current;
    const m = modeRef.current;
    if (g === null || !p || m.kind === 'empty') return;
    pendingSeek.current = null;
    p.seekTo(toPlayerFrame(m, g));
    clog('debug', 'viewer', 'pending seek applied', {global: g, mode: m.kind});
  }, []);

  /**
   * Moves the playhead to a global (project timeline) frame. Selection follows the target: a frame
   * outside the selected scene's clip selects the scene there, and a frame outside a library
   * preview's beat returns to the project video. When that changes what the Player shows, the
   * seek waits until the new composition is mounted.
   */
  const seekGlobal = useCallback(
    (global: number, reason: string) => {
      const s = useStudio.getState();
      const v = s.view;
      if (!v) return;
      let target = computeMode(v, s.timings, s.selectedSceneId, s.focus);
      if (target.kind === 'empty') {
        clog('debug', 'viewer', 'seek ignored: nothing to play', {global, reason});
        return;
      }
      const g = Math.max(0, Math.round(global));
      const outside =
        target.kind === 'single'
          ? g < target.offset || g >= target.offset + target.duration
          : s.focus === 'full' || !target.clip || g < target.clip.from || g >= target.clip.from + target.clip.frames;
      if (outside && g < Math.max(v.totalFrames, 1)) {
        const at = sceneAtFrame(v, g);
        if (at !== s.selectedSceneId) {
          s.selectScene(at, {seek: false});
          target = computeMode(v, s.timings, at, s.focus);
        }
      }
      if (target.kind === 'empty') return;
      const rendered = modeRef.current;
      const p = playerRef.current;
      if (p && rendered.kind !== 'empty' && rendered.key === target.key) {
        pendingSeek.current = null;
        const e = engineRef.current;
        if (e?.playing) e.seek(toPlayerFrame(target, g));
        else p.seekTo(toPlayerFrame(target, g));
      } else {
        if (engineRef.current?.playing) stopEngine(false);
        pendingSeek.current = g;
        // Normally applied by the mode effect right after the re-render; this covers a store that
        // did not change the selection (the Player then stays on its current composition).
        window.setTimeout(flushPending, 150);
      }
      clog('debug', 'viewer', 'seek', {global: g, reason, mode: target.kind, deferred: pendingSeek.current !== null, engine: !!engineRef.current?.playing});
    },
    [flushPending], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // After the Player switches composition or playable range: apply a pending seek, start a library
  // preview at its first frame, or pull the playhead into the new scene range.
  useEffect(() => {
    const p = playerRef.current;
    const m = modeRef.current;
    if (!p || m.kind === 'empty') return;
    lastAt.current = undefined;
    // Another project: the Player instance survives the switch, but its frame belongs to the old one.
    const newProject = shownProject.current !== projectId;
    shownProject.current = projectId;
    const keyChanged = shownKey.current !== modeKey;
    shownKey.current = modeKey;
    const e = engineRef.current;
    if (e?.playing) {
      if (keyChanged || newProject || pendingSeek.current !== null) stopEngine(false);
      else {
        // Only the playable range changed: keep playing, inside it.
        const {lo, hi} = playBounds(m);
        const f = e.frame();
        if (f < lo || f > hi) e.seek(lo);
        clog('debug', 'viewer', 'playable range changed during playback', {range: rangeKey, frame: f});
        return;
      }
    }
    if (pendingSeek.current !== null) flushPending();
    else if (m.kind === 'single') p.seekTo(0);
    else if (newProject) {
      p.pause();
      p.seekTo(toPlayerFrame(m, m.range?.start ?? 0));
    } else {
      const f = p.getCurrentFrame();
      const t = toPlayerFrame(m, f);
      if (t !== f) p.seekTo(t);
    }
    playback.publish(toGlobalFrame(m, p.getCurrentFrame()));
    if (resumeAfterSwitch.current) {
      resumeAfterSwitch.current = false;
      transport.play();
      clog('debug', 'viewer', 'playback carried over to the new composition', {mode: modeKey});
    }
    clog('debug', 'viewer', 'composition changed', {mode: modeKey, range: rangeKey, newProject});
  }, [modeKey, rangeKey, hasPlayer, flushPending, projectId, transport]);

  // ---------------------------------------------------------------- player events
  useEffect(() => {
    const p = playerRef.current;
    if (!hasPlayer || !p) return;
    const onFrame = ({detail}: {detail: {frame: number}}) => {
      const m = modeRef.current;
      const g = toGlobalFrame(m, detail.frame);
      playback.publish(g);
      if (!engineRef.current?.playing && !p.isPlaying()) primeSoonRef.current(detail.frame);
      // While playing the project video, the highlighted scene follows the playhead. Paused seeks
      // update the selection explicitly in seekGlobal, so stale frames never override a click.
      if (m.kind !== 'project' || !p.isPlaying()) return;
      const s = useStudio.getState();
      const at = sceneAtFrame(s.view, g);
      if (at === lastAt.current) return;
      lastAt.current = at;
      if (at !== s.selectedSceneId) s.selectScene(at, {seek: false});
    };
    // The Player plays by itself only without the engine; its events must not override the engine's.
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(!!engineRef.current?.playing);
    const onEnded = () => setPlaying(p.isPlaying() || !!engineRef.current?.playing);
    const onMute = ({detail}: {detail: {isMuted: boolean}}) => {
      setMuted(detail.isMuted);
      writePref(PREF_MUTED, detail.isMuted);
    };
    const onError = ({detail}: {detail: {error: Error}}) => clog('error', 'viewer', 'player error', {mode: modeRef.current.kind}, detail.error);
    p.addEventListener('frameupdate', onFrame);
    p.addEventListener('play', onPlay);
    p.addEventListener('pause', onPause);
    p.addEventListener('ended', onEnded);
    p.addEventListener('mutechange', onMute);
    p.addEventListener('error', onError);
    setPlaying(p.isPlaying() || !!engineRef.current?.playing);
    clog('info', 'viewer', 'player mounted', {fps, width, height, engine: !engineFailed.current});
    return () => {
      p.removeEventListener('frameupdate', onFrame);
      p.removeEventListener('play', onPlay);
      p.removeEventListener('pause', onPause);
      p.removeEventListener('ended', onEnded);
      p.removeEventListener('mutechange', onMute);
      p.removeEventListener('error', onError);
    };
  }, [hasPlayer]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------- playback API for the app
  useEffect(
    () =>
      playback.register({
        seek: (f) => seekGlobal(f, 'playback.seek'),
        play: () => transport.play(),
        pause: () => transport.pause(),
        toggle: () => transport.toggle(),
        isPlaying: () => transport.isPlaying(),
      }),
    [seekGlobal, transport],
  );

  // ---------------------------------------------------------------- shared actions (controls + keys)
  const currentGlobal = () => {
    const e = engineRef.current;
    if (e?.playing) return toGlobalFrame(modeRef.current, e.frame());
    const p = playerRef.current;
    return p ? toGlobalFrame(modeRef.current, p.getCurrentFrame()) : playback.frame;
  };

  const actions = useMemo<ControlActions & KeyActions>(() => {
    const navScene = (dir: -1 | 1) => {
      const s = useStudio.getState();
      const v = s.view;
      const m = modeRef.current;
      if (!v || m.kind === 'empty') return;
      const placed = v.clips.filter((c) => c.sceneId);
      if (!placed.length) return;
      let target;
      if (m.kind === 'single') {
        target = dir > 0 ? placed.find((c) => c.beat > m.beat) : [...placed].reverse().find((c) => c.beat < m.beat);
      } else {
        const g = currentGlobal();
        const cur = clipAt(v, g);
        const idx = cur ? placed.findIndex((c) => c.slot === cur.slot) : -1;
        if (idx >= 0) target = placed[idx + dir];
        else target = dir > 0 ? placed.find((c) => c.from > g) : [...placed].reverse().find((c) => c.from + c.frames <= g);
      }
      if (!target?.sceneId) return;
      s.selectScene(target.sceneId, {seek: false});
      seekGlobal(target.from, dir > 0 ? 'next scene' : 'previous scene');
    };
    const step = (frames: number, reason: string) => {
      if (!playerRef.current) return;
      const from = currentGlobal();
      if (transport.isPlaying()) transport.pause();
      seekGlobal(from + frames, reason);
    };
    return {
      toggle: (e) => transport.toggle(e),
      togglePlay: () => transport.toggle(),
      play: () => transport.play(),
      pause: () => transport.pause(),
      isPlaying: () => transport.isPlaying(),
      seekGlobal,
      stepFrames: (n) => step(n, 'step frames'),
      stepSeconds: (n) => step(Math.round(n * (useStudio.getState().view?.project.fps ?? 60)), 'step seconds'),
      prevScene: () => navScene(-1),
      nextScene: () => navScene(1),
      setFocusMode: (f) => {
        const s = useStudio.getState();
        const m = modeRef.current;
        if (m.kind === 'single') {
          if (f === 'full') {
            // Leave the library preview for the project video at the same moment of the narration.
            const g = currentGlobal();
            const slotScene = s.view?.clips.find((c) => c.beat === m.beat)?.sceneId ?? null;
            s.selectScene(slotScene, {seek: false});
            s.setFocus('full');
            seekGlobal(g, 'focus full');
          }
          return;
        }
        if (f === 'scene' && m.kind === 'project' && !s.selectedSceneId) {
          const at = sceneAtFrame(s.view, currentGlobal());
          if (at) s.selectScene(at, {seek: false});
        }
        if (s.focus !== f) s.setFocus(f);
        clog('debug', 'viewer', 'focus', {focus: f});
      },
      toggleLoop: () =>
        setLoop((l) => {
          writePref(PREF_LOOP, !l);
          return !l;
        }),
      toggleMute: () => {
        const p = playerRef.current;
        if (!p) {
          setMuted((m) => {
            writePref(PREF_MUTED, !m);
            return !m;
          });
          return;
        }
        if (p.isMuted()) p.unmute();
        else p.mute();
      },
      toggleFullscreen: () => {
        const el = rootRef.current;
        if (document.fullscreenElement) {
          document.exitFullscreen().catch((err) => clog('warn', 'viewer', 'exit fullscreen failed', {}, err));
        } else if (el) {
          el.requestFullscreen().catch((err) => clog('warn', 'viewer', 'fullscreen request failed', {}, err));
        }
      },
      cancel: () => {
        if (lassoRef.current?.cancel()) return;
        const s = useStudio.getState();
        // An open comment overlay handles Escape itself (and keeps the unsent draft).
        if (s.comment) return;
        if (s.tool === 'lasso') s.setTool('pointer');
      },
    };
  }, [seekGlobal]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setKeyActions('studio', actions);
    return () => setKeyActions('studio', null);
  }, [actions]);

  // A tab switch (into Mastering and back) changes the focus through the player: a library
  // preview is left at the same moment of the narration, and playback carries over to the
  // project video the switch mounts.
  useEffect(
    () =>
      registerFocusMode((f) => {
        const leavingPreview = f === 'full' && modeRef.current.kind === 'single' && transport.isPlaying();
        actions.setFocusMode(f);
        if (leavingPreview) resumeAfterSwitch.current = true;
      }),
    [actions, transport],
  );

  useEffect(() => {
    const onChange = () => setFullscreen(!!rootRef.current && document.fullscreenElement === rootRef.current);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  // Switching tools mid-stroke abandons the stroke.
  useEffect(() => {
    if (tool !== 'lasso') lassoRef.current?.cancel();
  }, [tool]);

  // The pin / region outline stays only while its own comment overlay is open.
  useEffect(() => {
    if (marker && !(comment && sameRef(comment.ref, marker.ref))) setMarker(null);
  }, [comment, marker]);

  // ---------------------------------------------------------------- pointing at things
  const geometry = useCallback(() => {
    const el = findCompositionElement(playerRef.current?.getContainerNode());
    return el ? compositionGeometry(el) : null;
  }, []);

  /** Pauses and resolves the scene under the playhead; null when there is none. The live layer is
   * committed before returning (a playing clip may be showing its render), so the hit test that
   * follows reads the scene's components. */
  const pauseAtScene = () => {
    const p = playerRef.current;
    const v = useStudio.getState().view;
    if (!p || !v) return null;
    const wasPlaying = transport.isPlaying();
    transport.pause(true);
    if (wasPlaying) flushSync(() => setPlaying(false));
    return sceneAt(v, modeRef.current, p.getCurrentFrame());
  };

  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    if (lassoRef.current?.drawing()) return;
    const geo = geometry();
    if (!geo) {
      clog('warn', 'viewer', 'right click ignored: composition element not found');
      return;
    }
    const pt = geo.toComp(e.clientX, e.clientY);
    if (pt.x < 0 || pt.y < 0 || pt.x > geo.width || pt.y > geo.height) {
      clog('debug', 'viewer', 'right click outside the composition', {x: Math.round(pt.x), y: Math.round(pt.y)});
      return;
    }
    const at = pauseAtScene();
    if (!at) {
      clog('info', 'viewer', 'right click ignored: no scene under the playhead', {frame: playerRef.current?.getCurrentFrame()});
      return;
    }
    const x = Math.round(pt.x);
    const y = Math.round(pt.y);
    const hits = hitsAtPoint(geo.el, pt.x, pt.y, at.sceneId);
    const ref: Ref = {kind: 'point', sceneId: at.sceneId, frame: at.frame, globalFrame: at.globalFrame, x, y, hits};
    // The pin shows while the comment card on this point is open: at once when the menu skips
    // straight to the card, or once "Comment…" is chosen from it (the item runs after the menu closed).
    const pinIfCommented = () => {
      const c = useStudio.getState().comment;
      if (c && sameRef(c.ref, ref)) setMarker({kind: 'point', ref, x, y});
    };
    openContextMenu(e, 'scene', {sceneId: at.sceneId, source: 'viewer', point: ref, kernel: isKernelScene(at.sceneId), time: at.globalFrame / fps});
    pinIfCommented();
    if (menuOpen()) {
      const off = subscribeMenu(() => {
        if (menuOpen()) return;
        off();
        queueMicrotask(pinIfCommented);
      });
    }
    clog('info', 'viewer', 'point menu opened', {sceneId: at.sceneId, frame: at.frame, globalFrame: at.globalFrame, x, y, hits: hits.length, shown: menuOpen()});
  };

  const onLassoComplete = (polygon: [number, number][]) => {
    const geo = geometry();
    if (!geo) {
      clog('warn', 'viewer', 'selection dropped: composition element not found', {points: polygon.length});
      return;
    }
    const at = pauseAtScene();
    if (!at) {
      clog('info', 'viewer', 'selection dropped: no scene under the playhead', {points: polygon.length});
      useStudio.getState().pushToast('info', 'No scene under the playhead to comment on.');
      return;
    }
    const bbox = polygonBBox(polygon);
    const hits = hitsInPolygon(geo.el, polygon, at.sceneId);
    const ref: Ref = {kind: 'region', sceneId: at.sceneId, frame: at.frame, globalFrame: at.globalFrame, polygon, bbox, hits};
    setMarker({kind: 'region', ref, polygon});
    const anchor = geo.toClient(bbox.x + bbox.w, bbox.y);
    useStudio.getState().openComment(ref, {x: Math.round(anchor.x), y: Math.round(anchor.y)});
    clog('info', 'viewer', 'region comment opened', {sceneId: at.sceneId, frame: at.frame, globalFrame: at.globalFrame, bbox, points: polygon.length, hits: hits.length});
  };

  const onStageClick = (e: React.MouseEvent) => {
    if (e.button !== 0 || tool !== 'pointer') return;
    transport.toggle(e);
  };

  // ---------------------------------------------------------------- render
  if (!view) return <div className="panel area-viewer viewer longform-viewer" ref={rootRef} />;

  const visibleMarker = marker && comment && sameRef(comment.ref, marker.ref) ? marker : null;
  const playerMode = !waiting && (mode.kind === 'project' || mode.kind === 'single') ? mode : null;
  const aspect = width / height;

  return (
    <div className={`panel area-viewer viewer longform-viewer${fullscreen ? ' is-fullscreen' : ''}`} ref={rootRef}>
      <div className="viewer-head">
        {playerMode ? <SceneHeader view={view} mode={playerMode} /> : <span className="vh-title vh-dim">{view.project.name}</span>}
        <span className="vh-spacer" />
        {tool === 'lasso' && playerMode ? <span className="vh-hint">Draw a loop around something to comment · Esc cancels</span> : null}
        {tool === 'pointer' && playerMode ? <span className="vh-hint vh-dim">Right-click the video to comment on a spot</span> : null}
      </div>
      <div className="viewer-stage">
        {hasPlayer && playerMode && inputProps ? (
          <div ref={boxRef} className="viewer-box" style={{aspectRatio: `${width} / ${height}`, width: `min(100cqw, calc(100cqh * ${aspect}))`}} onContextMenu={onContextMenu}>
            <Player
              ref={playerRef}
              component={ViewerVideo}
              inputProps={inputProps}
              durationInFrames={Math.max(1, playerMode.duration)}
              compositionWidth={width}
              compositionHeight={height}
              fps={fps}
              controls={false}
              clickToPlay={false}
              doubleClickToFullscreen={false}
              spaceKeyToPlayOrPause={false}
              allowFullscreen={false}
              loop={loop}
              inFrame={playerMode.kind === 'project' ? (playerMode.range?.start ?? null) : null}
              outFrame={playerMode.kind === 'project' ? (playerMode.range?.end ?? null) : null}
              moveToBeginningWhenEnded={false}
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
            <video ref={videoRef} className="viewer-media" playsInline disablePictureInPicture preload="auto" />
            <div ref={fadeRef} className="viewer-fade" />
            <div ref={videoFadeRef} className="viewer-vfade" />
            <div className={`viewer-hit${tool === 'lasso' ? ' is-lasso' : ''}`} onClick={onStageClick} />
            <LassoLayer
              ref={lassoRef}
              active={tool === 'lasso'}
              width={width}
              height={height}
              getGeometry={geometry}
              onStroke={() => transport.pause()}
              onComplete={onLassoComplete}
              marker={visibleMarker}
            />
          </div>
        ) : (waiting || mode.kind === 'empty') && kernelSheets.length > 0 ? (
          <KernelSheets sheets={kernelSheets} building={view?.project.build.state === 'running'} />
        ) : waiting ? (
          <div className="viewer-empty">
            <div className="ve-title">{view.project.build.stage === 'cast' ? 'Building the cast…' : 'Writing the scenes…'}</div>
            <div className="ve-detail">{view.project.build.detail ?? 'The scenes appear in the scene list as they are written; pick one to preview it.'}</div>
          </div>
        ) : (
          <div className="viewer-empty">
            <div className="ve-title">{mode.kind === 'empty' ? mode.title : 'Loading…'}</div>
            {mode.kind === 'empty' && mode.detail ? <div className="ve-detail">{mode.detail}</div> : null}
          </div>
        )}
      </div>
      {hasPlayer && playerMode ? (
        <ViewerControls view={view} mode={playerMode} focus={focus} playing={playing} muted={muted} loop={loop} fullscreen={fullscreen} actions={actions} />
      ) : null}
    </div>
  );
};
