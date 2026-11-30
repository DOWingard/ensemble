// The host of a story scene: the one element a story scene returns. It mounts the scene's stage
// (a WebGL canvas the engine draws on) and shows frame f by asking the stage for it. The stage
// draws any frame as a pure function of its number, so the host keeps no animation state: a
// render, a still and the live player all go through the same call.
//
// While rendering, a frame is drawn synchronously in a layout effect, so its pixels are on the
// canvas before the renderer captures the page. In the live player the static cards a frame needs
// are drawn in slices over animation frames, and a line of text says so until the frame is whole.

import React, {useLayoutEffect, useRef, useState} from 'react';
import {AbsoluteFill, cancelRender, continueRender, delayRender, getInputProps, getRemotionEnvironment, useCurrentFrame, useVideoConfig} from 'remotion';
import {alpha} from '../engine/color';
import {log} from '../engine/log';
import {fontFor, look} from '../engine/look';
import type {SetDef} from '../engine/stage';
import {PLAYER_CAPACITY, RENDER_CAPACITY, acquire, mountKey, mountStage, type Direct, type Mounted, type MountOpts, type SceneClock} from './mount';

/** Card drawing done per animation frame in the live player, so the page stays responsive. */
const SLICE_MS = 24;

export type StorySceneProps = {
  /** The place the scene plays in. */
  set: SetDef;
  /** The direction: a module-level function, called once per mount. */
  direct: Direct;
  /** What the studio runtime hands the scene about its beat. */
  scene: SceneClock;
};

type State = {key: string; mounted?: Mounted; error?: Error};
type Progress = {done: number; total: number} | null;

const asError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));

/**
 * True when the render was asked for at draft quality (input prop `quality: 'draft'`): a picture
 * somebody checks a scene by, not one that goes into a video. Its stage draws a third of the card
 * pixels of a final one, so it is ready several times sooner and holds a fraction of the texture
 * memory. Positions, colours, shadows and timing are those of a final render; only the sharpness
 * of the cards differs.
 */
function draftRender(): boolean {
  try {
    return (getInputProps() as {quality?: unknown}).quality === 'draft';
  } catch (e) {
    log('warn', 'host', 'input props unreadable; rendering at final quality', {}, e);
    return false;
  }
}

/** Stop the render with this error. The renderer's own call throws after recording it. */
function cancel(error: Error): void {
  try {
    cancelRender(error);
  } catch {
    // Recorded; the caller decides what happens on the page.
  }
}

export const StoryScene: React.FC<StorySceneProps> = ({set, direct, scene}) => {
  const frame = useCurrentFrame();
  const {width, height, fps, durationInFrames} = useVideoConfig();
  const [state, setState] = useState<State>({key: ''});
  const [progress, setProgress] = useState<Progress>(null);
  const holder = useRef<HTMLDivElement>(null);
  const frameRef = useRef(frame);
  frameRef.current = frame;

  const rendering = getRemotionEnvironment().isRendering;
  // Reading the look first makes a style without a usable story group fail here, in render.
  const L = look();
  const opts: MountOpts = {set, direct, scene, width, height, fps, frames: durationInFrames, quality: !rendering ? 'preview' : draftRender() ? 'draft' : 'final'};
  const key = mountKey(opts);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  useLayoutEffect(() => {
    let stale = false;
    let settled = false;
    const sceneId = optsRef.current.scene.id;
    const el = holder.current;
    const handle = delayRender(`story stage ${sceneId}`);
    const settle = () => {
      if (settled) return;
      settled = true;
      continueRender(handle);
    };
    const fail = (e: unknown) => {
      if (stale) return;
      const error = asError(e);
      setState({key, error});
      // A render must not capture a frame of a scene that has no stage: the handle stays open and
      // the render is cancelled with the error. The player shows the error in place of the scene.
      if (rendering) cancel(error);
      else settle();
    };
    const lease = acquire(key, () => mountStage(optsRef.current), rendering ? RENDER_CAPACITY : PLAYER_CAPACITY);
    let canvas: HTMLCanvasElement | null = null;
    lease.promise.then((m) => {
      if (stale) return;
      try {
        canvas = m.canvas;
        Object.assign(canvas.style, {width: '100%', height: '100%', display: 'block'});
        if (el && canvas.parentNode !== el) el.replaceChildren(canvas);
        // The first frame goes onto the canvas before the renderer is let go.
        if (rendering) m.stage.renderFrame(frameRef.current, Infinity);
        setState({key, mounted: m});
        settle();
      } catch (e) {
        log('error', 'host', 'first frame of a mounted stage failed', {sceneId, frame: frameRef.current}, e);
        fail(e);
      }
    }, fail);
    return () => {
      stale = true;
      settle();
      // The canvas belongs to the stage, which may be shown again elsewhere; only take it off this element.
      if (canvas && el && canvas.parentNode === el) canvas.remove();
      lease.release();
    };
    // The key stands for everything a mount depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, rendering]);

  const mounted = state.key === key ? state.mounted : undefined;

  useLayoutEffect(() => {
    if (!mounted) return;
    const drawFailed = (e: unknown) => {
      const error = asError(e);
      log('error', 'host', 'frame could not be drawn', {sceneId: mounted.stage.id, frame}, error);
      setState({key, error});
      if (rendering) cancel(error);
    };
    if (rendering) {
      try {
        mounted.stage.renderFrame(frame, Infinity);
      } catch (e) {
        drawFailed(e);
      }
      return;
    }
    let raf = 0;
    let stopped = false;
    const step = () => {
      if (stopped) return;
      let whole: boolean;
      try {
        whole = mounted.stage.renderFrame(frame, SLICE_MS);
      } catch (e) {
        drawFailed(e);
        return;
      }
      if (whole) {
        setProgress(null);
        return;
      }
      const p = mounted.world.progress();
      setProgress((prev) => (prev && prev.done === p.done && prev.total === p.total ? prev : p));
      raf = requestAnimationFrame(step);
    };
    step();
    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
    };
  }, [mounted, frame, key, rendering]);

  // Thrown from render so the scene's own error path shows it (the error card in the player).
  if (state.error && state.key === key) throw state.error;

  const waiting = !rendering && (!mounted || progress !== null);
  const label = fontFor('label');
  return (
    <AbsoluteFill style={{backgroundColor: L.backdrop}}>
      <div ref={holder} style={{position: 'absolute', inset: 0}} />
      {waiting ? (
        <AbsoluteFill style={{alignItems: 'center', justifyContent: 'center', pointerEvents: 'none'}}>
          <div
            style={{
              fontFamily: label.family,
              fontWeight: label.weight,
              fontSize: Math.round(height * 0.03),
              color: L.ink,
              backgroundColor: alpha(L.swatches[0], 0.85),
              padding: `${Math.round(height * 0.012)}px ${Math.round(height * 0.024)}px`,
              borderRadius: Math.round(height * 0.008),
            }}
          >
            {mounted && progress ? `Drawing pieces: ${progress.done} of ${progress.total}` : 'Building the story stage…'}
          </div>
        </AbsoluteFill>
      ) : null}
    </AbsoluteFill>
  );
};
