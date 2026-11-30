// World-space camera for graphic-register scenes: keyframed pan and zoom with the channel's camera
// easing. Content inside <Camera> is drawn in world px; the camera pose names the world point at
// the centre of the screen and the zoom. cameraAt() is pure, so the next scene can start from the
// exact pose this one ends on. Parallax layers move by a fraction of the camera motion.
import React, {createContext, useContext, useEffect, useId} from 'react';
import {Easing, useCurrentFrame, useVideoConfig} from 'remotion';
import {EASE, S} from '../style';
import {log} from '../lib/log';
import {useLook} from './look';

const CAM = S.registers.graphic.camera;
const [e1, e2, e3, e4] = CAM.easing;
const CAMERA_EASE = Easing.bezier(e1, e2, e3, e4);

export type CameraPose = {x: number; y: number; zoom: number};
export type CameraKey = CameraPose & {
  /** The camera is at this pose on this frame. */
  frame: number;
  /** Easing of the move arriving at this key (default: the channel camera easing). */
  ease?: 'camera' | 'standard' | 'linear';
};

const EASES = {camera: CAMERA_EASE, standard: EASE.standard, linear: (t: number) => t};

/** Screen centre of the 1920×1080 landscape canvas: the resting camera looks here at zoom 1. */
export const REST: CameraPose = {x: S.canvas.formats.landscape.width / 2, y: S.canvas.formats.landscape.height / 2, zoom: 1};

const clampZoom = (z: number) => Math.min(CAM.maxZoom, Math.max(CAM.minZoom, z));

/**
 * Camera pose at `frame`: holds before the first key and after the last, eases between keys.
 * Zoom interpolates geometrically so a push-in feels uniform.
 */
export const cameraAt = (keys: CameraKey[], frame: number): CameraPose => {
  if (!keys.length) return REST;
  const k = [...keys].sort((a, b) => a.frame - b.frame);
  const pose = (q: CameraKey): CameraPose => ({x: q.x, y: q.y, zoom: clampZoom(q.zoom)});
  if (frame <= k[0].frame) return pose(k[0]);
  const last = k[k.length - 1];
  if (frame >= last.frame) return pose(last);
  let i = 0;
  while (k[i + 1].frame <= frame) i++;
  const a = pose(k[i]);
  const b = pose(k[i + 1]);
  const span = k[i + 1].frame - k[i].frame;
  const t = span > 0 ? EASES[k[i + 1].ease ?? 'camera']((frame - k[i].frame) / span) : 1;
  return {x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, zoom: a.zoom * (b.zoom / a.zoom) ** t};
};

/** Pose of a parallax layer at `depth` (1 = moves with the camera, 0 = fixed to the screen). */
export const layerPose = (cam: CameraPose, depth: number, rest: CameraPose = REST): CameraPose => ({
  x: rest.x + (cam.x - rest.x) * depth,
  y: rest.y + (cam.y - rest.y) * depth,
  zoom: cam.zoom ** depth,
});

/** SVG transform mapping world px to screen px for a camera pose. */
export const cameraTransform = (p: CameraPose, rest: CameraPose = REST) =>
  `translate(${rest.x.toFixed(2)} ${rest.y.toFixed(2)}) scale(${p.zoom.toFixed(5)}) translate(${(-p.x).toFixed(2)} ${(-p.y).toFixed(2)})`;

/** World point → screen point for a pose (e.g. to place HTML labels over a moving world). */
export const worldToScreen = (p: CameraPose, wx: number, wy: number, rest: CameraPose = REST): [number, number] => [
  rest.x + p.zoom * (wx - p.x),
  rest.y + p.zoom * (wy - p.y),
];

type Ctx = {pose: CameraPose; rest: CameraPose};
const CameraCtx = createContext<Ctx>({pose: REST, rest: REST});
export const useCamera = () => useContext(CameraCtx);

export type Viewport = {x: number; y: number; w: number; h: number; r?: number};

/**
 * World container. Children are in world px. `viewport` (screen px) clips the world to a panel;
 * when the active look has a backdrop, that panel is filled with it (the lit-screen look).
 */
export const Camera: React.FC<{keys: CameraKey[]; viewport?: Viewport; children: React.ReactNode}> = ({keys, viewport, children}) => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const look = useLook();
  const pose = cameraAt(keys, frame);
  const clipId = `cam-vp-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;

  useEffect(() => {
    const k = [...keys].sort((a, b) => a.frame - b.frame);
    for (const q of k) {
      if (q.zoom > CAM.maxZoom || q.zoom < CAM.minZoom) log('warn', 'Camera', 'zoom outside the style range; clamped', {frame: q.frame, zoom: q.zoom, min: CAM.minZoom, max: CAM.maxZoom});
      if (![q.x, q.y, q.zoom].every(Number.isFinite)) log('error', 'Camera', 'camera key has a non-finite value', {key: q});
    }
    for (let i = 1; i < k.length; i++) {
      const moved = k[i].x !== k[i - 1].x || k[i].y !== k[i - 1].y || k[i].zoom !== k[i - 1].zoom;
      const secs = (k[i].frame - k[i - 1].frame) / fps;
      if (moved && secs < CAM.minMoveDuration) log('warn', 'Camera', 'camera move shorter than the style minimum; it will feel abrupt', {from: k[i - 1].frame, to: k[i].frame, seconds: secs, min: CAM.minMoveDuration});
    }
  }, [keys, fps]);

  const world = (
    <CameraCtx.Provider value={{pose, rest: REST}}>
      <g transform={cameraTransform(pose)}>{children}</g>
    </CameraCtx.Provider>
  );
  if (!viewport) return world;
  const r = viewport.r ?? S.canvas.framing.panelRadius;
  return (
    <>
      <defs>
        <clipPath id={clipId}>
          <rect x={viewport.x} y={viewport.y} width={viewport.w} height={viewport.h} rx={r} />
        </clipPath>
      </defs>
      {look.backdrop && <rect x={viewport.x} y={viewport.y} width={viewport.w} height={viewport.h} rx={r} fill={look.backdrop} />}
      <g clipPath={`url(#${clipId})`}>{world}</g>
    </>
  );
};

/**
 * A layer that moves with `depth` times the camera motion (0.3: far background, 1: the action,
 * > 1: foreground that sweeps past). Must sit inside <Camera>; its children are in world px.
 */
export const Parallax: React.FC<{depth: number; children: React.ReactNode}> = ({depth, children}) => {
  const {pose, rest} = useCamera();
  const lp = layerPose(pose, depth, rest);
  // Inside the camera group: u = c₁ + (z_p / z₁)(w − c_p) maps layer content onto the main transform.
  const k = lp.zoom / pose.zoom;
  return <g transform={`translate(${pose.x.toFixed(2)} ${pose.y.toFixed(2)}) scale(${k.toFixed(5)}) translate(${(-lp.x).toFixed(2)} ${(-lp.y).toFixed(2)})`}>{children}</g>;
};
