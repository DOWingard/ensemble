// Full-canvas 3D stage for graphic-register scenes: a <ThreeCanvas> sized to the composition, the
// canvas-coloured background, the channel lighting rig (soft key from the upper left of the
// opening view, low hemisphere ambient), optional distance fog fading into the canvas colour,
// an optional matte ground and opt-in contact shadows. The camera follows Camera3D keys and is
// set in a layout effect so the pose always lands in the frame being captured.
import React, {useEffect, useLayoutEffect, useMemo, useRef} from 'react';
import * as THREE from 'three';
import {ThreeCanvas} from '@remotion/three';
import {useThree} from '@react-three/fiber';
import {Bloom, EffectComposer, ToneMapping} from '@react-three/postprocessing';
import {BlendFunction, Effect, type EffectComposer as Composer, ToneMappingMode} from 'postprocessing';
import {AbsoluteFill, useCurrentFrame, useVideoConfig} from 'remotion';
import {useLook} from '../primitives/look';
import {S} from '../style';
import {PostReady} from './lib/PostReady';
import {type Camera3DKey, type Camera3DPose, DEFAULT_FOV, camera3DAt, checkCamera3DKeys} from './Camera3D';
import {DEG, LIGHT, SOFT_TONE_GLSL, type ToneMapping3D, type V3, installSoftToneMapping, logOnce, palette3D, preToneMapped} from './look3d';
import {Stage3DContext, rawSrgb, type Stage3DValue} from './lib/stage';
import {Ground3D} from './sets';

export {useStage3D, type Stage3DValue} from './lib/stage';


export type Stage3DProps = {
  /** Camera keys (see Camera3D). */
  camera: Camera3DKey[];
  /** Linear distance fog fading to the background colour between `near` and `far` metres from the camera. */
  fog?: {near: number; far: number};
  /** A matte ground plane at y = 0 in the look's depth tone: `true` or `{color, size}`. */
  ground?: boolean | {color?: string; size?: number};
  /** Contact shadows from the key light: `true` (a 16 m area around the camera target) or `{size}`. */
  shadows?: boolean | {size?: number};
  /** 'emphasis' adds a gentle bloom for transient glow moments (anything brighter than white). */
  post?: 'none' | 'emphasis';
  /** Background colour (default: the look's background, the canvas in the silhouette look). */
  background?: string;
  /**
   * Renderer tone mapping. 'soft' (default) is the identity below 0.8 with a gentle highlight
   * shoulder, so token colours, dark tones included, render as themselves; 'aces' is the filmic
   * curve (crushes near-blacks toward black); 'none' clips.
   */
  toneMapping?: ToneMapping3D;
  children?: React.ReactNode;
};

const BLOOM = S.finish.bloom;

const keyDirection = (keys: Camera3DKey[]): V3 => {
  // From the upper left of the opening view, slightly toward the camera.
  const k = keys.length ? [...keys].sort((a, b) => a.frame - b.frame)[0] : null;
  let toCam: V3 = k ? [k.pos[0] - k.target[0], 0, k.pos[2] - k.target[2]] : [0, 0, 1];
  const l = Math.hypot(toCam[0], toCam[2]);
  toCam = l > 1e-6 ? [toCam[0] / l, 0, toCam[2] / l] : [0, 0, 1];
  const left: V3 = [-toCam[2], 0, toCam[0]];
  const az = LIGHT.keyAzimuth * DEG;
  const el = LIGHT.keyElevation * DEG;
  const h: V3 = [toCam[0] * Math.cos(az) + left[0] * Math.sin(az), 0, toCam[2] * Math.cos(az) + left[2] * Math.sin(az)];
  return [h[0] * Math.cos(el), Math.sin(el), h[2] * Math.cos(el)];
};

const Rig: React.FC<{value: Stage3DValue; keyDir: V3; shadowSize: number; toneMapping: ToneMapping3D; post: boolean}> = ({value, keyDir, shadowSize, toneMapping, post}) => {
  const camera = useThree((s) => s.camera) as THREE.PerspectiveCamera;
  const gl = useThree((s) => s.gl);
  const scene = useThree((s) => s.scene);
  const light = useRef<THREE.DirectionalLight>(null);
  const target = useMemo(() => new THREE.Object3D(), []);
  const {pose, shadows, fog, fogColor, palette} = value;

  useLayoutEffect(() => {
    gl.toneMapping = post || toneMapping === 'none' ? THREE.NoToneMapping : toneMapping === 'soft' ? THREE.CustomToneMapping : THREE.ACESFilmicToneMapping;
    gl.toneMappingExposure = LIGHT.exposure[toneMapping];
    scene.background = new THREE.Color(palette.bg);
    scene.fog = fog ? new THREE.Fog(fogColor.clone(), fog.near, fog.far) : null;
  }, [gl, scene, toneMapping, post, fog?.near, fog?.far, fogColor, palette.bg]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    camera.position.set(...pose.pos);
    camera.up.set(0, 1, 0);
    camera.lookAt(...pose.target);
    camera.fov = pose.fov;
    camera.near = 0.1;
    camera.far = 3000;
    camera.aspect = value.width / value.height;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    // The key light keeps its direction; with shadows on, its shadow box follows the camera target.
    const L = light.current;
    if (L) {
      const c = new THREE.Vector3(pose.target[0], 0, pose.target[2]);
      target.position.copy(c);
      target.updateMatrixWorld();
      L.position.set(c.x + keyDir[0] * 60, keyDir[1] * 60, c.z + keyDir[2] * 60);
      L.updateMatrixWorld();
    }
  });

  return (
    <>
      <hemisphereLight args={['#ffffff', '#ffffff', 1]} intensity={LIGHT.ambientSky} groundColor={new THREE.Color('#ffffff').multiplyScalar(LIGHT.ambientGround / LIGHT.ambientSky)} />
      <primitive object={target} />
      <directionalLight
        ref={light}
        target={target}
        intensity={LIGHT.key}
        castShadow={shadows}
        shadow-mapSize={[2048, 2048]}
        shadow-bias={-0.0005}
        shadow-normalBias={0.03}
        shadow-radius={LIGHT.shadowRadius}
        shadow-camera-left={-shadowSize}
        shadow-camera-right={shadowSize}
        shadow-camera-top={shadowSize}
        shadow-camera-bottom={-shadowSize}
        shadow-camera-near={1}
        shadow-camera-far={160}
      />
    </>
  );
};

/** The soft curve as a post-processing effect, so 'emphasis' keeps the same colours as 'none'. */
class SoftToneEffect extends Effect {
  constructor() {
    super('SoftToneEffect', `${SOFT_TONE_GLSL}\nvoid mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) { outputColor = vec4(softToneMap(inputColor.rgb), inputColor.a); }`, {blendFunction: BlendFunction.SRC});
  }
}

const Post: React.FC<{mode: ToneMapping3D}> = ({mode}) => {
  const composer = useRef<Composer | null>(null);
  const soft = useMemo(() => new SoftToneEffect(), []);
  return (
    <>
      <EffectComposer ref={composer} multisampling={4}>
        <Bloom mipmapBlur intensity={BLOOM.intensity} luminanceThreshold={BLOOM.luminanceThreshold} luminanceSmoothing={BLOOM.luminanceSmoothing} radius={BLOOM.radius} />
        {mode === 'aces' ? <ToneMapping mode={ToneMappingMode.ACES_FILMIC} /> : mode === 'soft' ? <primitive object={soft} /> : null}
      </EffectComposer>
      <PostReady composer={composer} />
    </>
  );
};

/** The 3D world container: children are three/R3F objects in metres (y up, ground at y = 0). */
export const Stage3D: React.FC<Stage3DProps> = ({camera, fog, ground, shadows, post = 'none', background, toneMapping = 'soft', children}) => {
  installSoftToneMapping();
  const frame = useCurrentFrame();
  const {fps, width, height} = useVideoConfig();
  const look = useLook();
  const basePalette = useMemo(() => palette3D(look), [look]);
  const palette = useMemo(() => (background ? {...basePalette, bg: background} : basePalette), [basePalette, background]);
  const usePost = post === 'emphasis';
  // Fog is applied after tone mapping and sRGB encoding when drawing to the screen, so the plain
  // background colour matches; under post-processing it is applied before the final tone mapping.
  const fogColor = useMemo(() => (usePost ? preToneMapped(palette.bg, toneMapping) : new THREE.Color(palette.bg)), [palette.bg, usePost, toneMapping]);
  const fadeColor = useMemo(() => (usePost ? preToneMapped(palette.bg, toneMapping) : rawSrgb(palette.bg)), [palette.bg, usePost, toneMapping]);
  const keysSig = JSON.stringify(camera);
  const keyDir = useMemo(() => keyDirection(camera), [keysSig]); // eslint-disable-line react-hooks/exhaustive-deps
  const pose = camera3DAt(camera, frame);
  const fogV = useMemo(() => (fog ? {near: fog.near, far: fog.far} : null), [fog?.near, fog?.far]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    checkCamera3DKeys(camera, fps);
    if (fog && !(fog.near >= 0 && fog.far > fog.near)) logOnce('warn', 'Stage3D', 'fog needs 0 <= near < far (metres)', {fog});
    if (post !== 'none' && post !== 'emphasis') logOnce('warn', 'Stage3D', 'unknown post mode; using none', {post});
  }, [keysSig, fps, fog?.near, fog?.far, post]); // eslint-disable-line react-hooks/exhaustive-deps

  const shadowOn = !!shadows;
  const shadowSize = typeof shadows === 'object' && shadows.size ? shadows.size : 16;
  const value: Stage3DValue = {palette, pose, frame, fps, width, height, shadows: shadowOn, fadeColor, fogColor, fog: fogV};
  const groundProps = ground ? (typeof ground === 'object' ? ground : {}) : null;

  return (
    <AbsoluteFill style={{background: palette.bg}}>
      <ThreeCanvas
        width={width}
        height={height}
        dpr={1}
        shadows={shadowOn ? 'soft' : false}
        gl={{antialias: !usePost, powerPreference: 'high-performance', stencil: false}}
        camera={{fov: pose.fov, near: 0.1, far: 3000, position: pose.pos}}
      >
        <Stage3DContext.Provider value={value}>
          <Rig value={value} keyDir={keyDir} shadowSize={shadowSize} toneMapping={toneMapping} post={usePost} />
          {groundProps ? <Ground3D color={groundProps.color} size={groundProps.size} /> : null}
          {children}
          {usePost ? <Post mode={toneMapping} /> : null}
        </Stage3DContext.Provider>
      </ThreeCanvas>
    </AbsoluteFill>
  );
};
