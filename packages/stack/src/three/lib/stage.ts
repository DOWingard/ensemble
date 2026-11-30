// Shared state of the enclosing <Stage3D> (palette, camera pose, canvas size, fade colours), kept in
// its own module so set pieces and the stage can import each other's pieces without a cycle.
import {createContext, useContext} from 'react';
import * as THREE from 'three';
import {DEFAULT_FOV, type Camera3DPose} from '../Camera3D';
import {logOnce, palette3D, type Palette3D} from '../look3d';

export const rawSrgb = (hex: string) => {
  const c = new THREE.Color(hex);
  const o = {r: 0, g: 0, b: 0};
  c.getRGB(o, THREE.SRGBColorSpace);
  const raw = new THREE.Color();
  raw.r = o.r;
  raw.g = o.g;
  raw.b = o.b;
  return raw;
};

export type Stage3DValue = {
  palette: Palette3D;
  /** Camera pose of the current frame. */
  pose: Camera3DPose;
  frame: number;
  fps: number;
  width: number;
  height: number;
  shadows: boolean;
  /**
   * Raw shader colour that displays as the background at the fog stage of a material (after tone
   * mapping and sRGB encoding when drawing to the screen; linear pre-tone-mapping under post).
   * Custom fades (the ground's rim) mix gl_FragColor toward it.
   */
  fadeColor: THREE.Color;
  /** Colour to give a THREE.Fog so fogged objects land exactly on the background. */
  fogColor: THREE.Color;
  fog: {near: number; far: number} | null;
};

const fallback = (): Stage3DValue => ({
  palette: palette3D(),
  pose: {pos: [0, 1.6, 9], target: [0, 1, 0], fov: DEFAULT_FOV},
  frame: 0,
  fps: 60,
  width: 1920,
  height: 1080,
  shadows: false,
  fadeColor: rawSrgb(palette3D().bg),
  fogColor: new THREE.Color(palette3D().bg),
  fog: null,
});

export const Stage3DContext = createContext<Stage3DValue | null>(null);

/** Stage state (palette, camera pose, canvas size) for primitives inside a <Stage3D>. */
export const useStage3D = (): Stage3DValue => {
  const v = useContext(Stage3DContext);
  if (!v) {
    logOnce('warn', 'Stage3D', '3D primitive used outside <Stage3D>; using default palette and camera');
    return fallback();
  }
  return v;
};

