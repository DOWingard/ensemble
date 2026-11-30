// "Sky fight": a 10-second cinematic showing what the @remotion/three layer can do — a procedural
// city, two original fliers, deterministic destruction, particles, energy effects, a multi-shot
// edit with speed ramps, camera shake and filmic post-processing. Everything is code; no assets.
import React, {useLayoutEffect, useMemo, useRef} from 'react';
import * as THREE from 'three';
import {ThreeCanvas} from '@remotion/three';
import {useThree} from '@react-three/fiber';
import {Bloom, ChromaticAberration, EffectComposer, ToneMapping, Vignette} from '@react-three/postprocessing';
import {type EffectComposer as Composer, ToneMappingMode} from 'postprocessing';
import {PostReady} from '../../three/lib/PostReady';
import {AbsoluteFill, useCurrentFrame, useVideoConfig} from 'remotion';
import {Billboards, type Instance, evalParticle} from '../../three/lib/Billboards';
import {chunkAt} from '../../three/lib/debris';
import {makeFacadeGeometry, makeFacadeMaterial, makeFacadeUniforms} from '../../three/lib/facade';
import {type V3, add, mul, pulse, windowed} from '../../three/lib/timeline';
import {CLASH_AT, COLLIDE_AT, T_BEAM_OFF, T_BEAM_ON, T_CLASH, T_COLLIDE, T_ENTRY, T_EXIT, T_PUNCH, heroPos} from './choreo';
import {Beam, FOG_COLOR, Ground, ShockRing, SUN_DIR, Sky} from './Fx';
import {Hero, heroGlows} from './Hero';
import {rigAt} from './rig';
import {framingAt, shakeAt} from './shots';
import {LOT, beamState, buildFightWorld, collisionNormal} from './world';

export const FIGHT_SECONDS = 10;

const tmpM = new THREE.Matrix4();
const ONE = new THREE.Vector3(1, 1, 1);

const Director: React.FC<{s: number}> = ({s}) => {
  const camera = useThree((st) => st.camera) as THREE.PerspectiveCamera;
  const f = framingAt(s);
  useLayoutEffect(() => {
    const sh = shakeAt(f.T);
    camera.position.set(...f.pos);
    camera.up.set(0, 1, 0);
    camera.lookAt(...f.target);
    camera.rotateY(sh.yaw);
    camera.rotateX(sh.pitch);
    camera.fov = f.fov;
    camera.near = 0.1;
    camera.far = 4000;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
  });
  return null;
};

const IMPACTS: {t: number; at: () => V3; power: number; color: string}[] = [
  {t: T_COLLIDE, at: () => COLLIDE_AT, power: 9000, color: '#ffd9b0'},
  {t: T_PUNCH, at: () => heroPos('ember', T_PUNCH), power: 3000, color: '#ffb070'},
  {t: T_ENTRY, at: () => heroPos('tide', T_ENTRY), power: 5000, color: '#9fe6ff'},
  {t: T_EXIT, at: () => heroPos('tide', T_EXIT), power: 5000, color: '#9fe6ff'},
  {t: T_CLASH, at: () => CLASH_AT, power: 30000, color: '#fff0dd'},
];

const Scene: React.FC<{s: number}> = ({s}) => {
  const {T} = framingAt(s);
  const world = useMemo(() => buildFightWorld(), []);
  const uniforms = useMemo(() => makeFacadeUniforms(), []);
  const facade = useMemo(() => makeFacadeMaterial(uniforms), [uniforms]);
  const cityMesh = useMemo(() => {
    const m = new THREE.InstancedMesh(makeFacadeGeometry(world.city), facade, world.city.length);
    world.city.forEach((b, i) => m.setMatrixAt(i, tmpM.compose(new THREE.Vector3(...b.rest), new THREE.Quaternion(), new THREE.Vector3(...b.size))));
    m.castShadow = true;
    m.receiveShadow = true;
    m.computeBoundingSphere();
    return m;
  }, [world, facade]);
  const chunkMesh = useMemo(() => {
    const m = new THREE.InstancedMesh(makeFacadeGeometry(world.chunkBoxes), facade, world.chunkBoxes.length);
    m.castShadow = true;
    m.receiveShadow = true;
    m.frustumCulled = false;
    return m;
  }, [world, facade]);
  const shardMesh = useMemo(() => {
    const m = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({color: '#a9d8ff', roughness: 0.08, metalness: 0.9, emissive: '#2c4a66', emissiveIntensity: 0.6}), world.shards.length);
    m.frustumCulled = false;
    return m;
  }, [world]);
  const sunTarget = useMemo(() => new THREE.Object3D(), []);
  const sunPos = add([10, 40, 10], mul([SUN_DIR.x, SUN_DIR.y, SUN_DIR.z], 400));

  useLayoutEffect(() => {
    world.chunks.forEach((c, i) => {
      const {pos, quat} = chunkAt(c, T);
      chunkMesh.setMatrixAt(i, tmpM.compose(pos, quat, new THREE.Vector3(...c.spec.size)));
    });
    chunkMesh.instanceMatrix.needsUpdate = true;
    world.shards.forEach((c, i) => {
      const live = T >= c.ballistic!.t0 && T < c.ballistic!.tLand + 2;
      const {pos, quat} = chunkAt(c, T);
      shardMesh.setMatrixAt(i, tmpM.compose(pos, quat, live ? new THREE.Vector3(...c.spec.size) : new THREE.Vector3(0, 0, 0)));
    });
    shardMesh.instanceMatrix.needsUpdate = true;
    const tw = T - T_CLASH;
    uniforms.uWaveCenter.value.set(...CLASH_AT);
    uniforms.uWaveRadius.value = tw > 0 ? 330 * (1 - Math.exp((-tw * 260) / 330)) : -1;
    sunTarget.position.set(10, 40, 10);
    sunTarget.updateMatrixWorld();
  });

  const ember = rigAt('ember', T);
  const tide = rigAt('tide', T);
  const beamLevel = windowed(T, T_BEAM_ON, T_BEAM_OFF, 0.04, 0.18);
  const beam = beamState(T);

  const sparks: Instance[] = [];
  for (const q of world.sparks) {
    const it = evalParticle(q, T);
    if (it) sparks.push(it);
  }
  sparks.push(...heroGlows('ember', ember, T), ...heroGlows('tide', tide, T));
  if (beamLevel > 0) {
    sparks.push({p: beam.o, size: 2.4, color: mul([0.3, 0.8, 1], 3 * beamLevel), alpha: 1, v: [0, 0, 0], seed: 0});
    if (beam.hit) sparks.push({p: beam.hit, size: 7 + Math.sin(T * 90), color: mul([0.4, 0.85, 1], 4 * beamLevel), alpha: 1, v: [0, 0, 0], seed: 0});
  }
  const smoke: Instance[] = [];
  for (const q of world.smoke) {
    const it = evalParticle(q, T);
    if (it) smoke.push(it);
  }

  // One roaming flash light follows whichever impact is currently brightest.
  let flash = {at: [0, -100, 0] as V3, i: 0, color: '#ffffff'};
  for (const e of IMPACTS) {
    const i = e.power * pulse(T, e.t, 0.16);
    if (i > flash.i) flash = {at: e.at(), i, color: e.color};
  }

  return (
    <>
      <Director s={s} />
      <fogExp2 attach="fog" args={[FOG_COLOR, 0.0034]} />
      <color attach="background" args={['#120f1c']} />
      <Sky />
      <hemisphereLight args={['#7d84c4', '#4a3430', 1.7]} />
      <primitive object={sunTarget} />
      <directionalLight
        position={sunPos}
        target={sunTarget}
        color="#ffb27a"
        intensity={2.6}
        castShadow
        shadow-mapSize={[4096, 4096]}
        shadow-bias={-0.0004}
        shadow-normalBias={0.04}
        shadow-camera-left={-130}
        shadow-camera-right={130}
        shadow-camera-top={130}
        shadow-camera-bottom={-130}
        shadow-camera-near={50}
        shadow-camera-far={900}
      />
      <Ground lot={LOT} />
      <primitive object={cityMesh} />
      <primitive object={chunkMesh} />
      <primitive object={shardMesh} />
      <Hero id="ember" rig={ember} t={T} />
      <Hero id="tide" rig={tide} t={T} />
      <Beam o={beam.o} d={beam.d} length={beam.length} level={beamLevel} t={T} />
      <pointLight position={beam.hit ?? beam.o} color="#7fdcff" intensity={beamLevel * (beam.hit ? 9000 : 1500)} distance={0} decay={2} />
      <pointLight position={flash.at} color={flash.color} intensity={flash.i} distance={0} decay={2} />
      <ShockRing at={COLLIDE_AT} normal={collisionNormal(heroPos('ember', T_COLLIDE - 0.05), heroPos('tide', T_COLLIDE - 0.05))} t={T} t0={T_COLLIDE} maxR={28} speed={140} color={[1, 0.7, 0.45]} intensity={3} />
      <ShockRing at={heroPos('ember', T_PUNCH)} normal={collisionNormal(heroPos('tide', T_PUNCH + 0.05), heroPos('ember', T_PUNCH))} t={T} t0={T_PUNCH} maxR={9} speed={70} color={[1, 0.6, 0.3]} intensity={3} />
      <ShockRing at={CLASH_AT} normal={collisionNormal(heroPos('ember', T_CLASH - 0.05), heroPos('tide', T_CLASH - 0.05))} t={T} t0={T_CLASH} maxR={70} speed={200} color={[1, 0.85, 0.7]} intensity={4} />
      <ShockRing at={CLASH_AT} normal={[0, 1, 0]} t={T} t0={T_CLASH} maxR={330} speed={260} color={[1, 0.75, 0.5]} intensity={2.2} width={0.035} />
      <Billboards kind="smoke" instances={smoke} capacity={1500} />
      <Billboards kind="glow" instances={sparks} capacity={3000} stretch={0.035} />
      <Post shake={shakeAt(T).amp} />
    </>
  );
};

const Post: React.FC<{shake: number}> = ({shake}) => {
  const offset = useMemo(() => new THREE.Vector2(), []);
  const composer = useRef<Composer | null>(null);
  offset.set(0.0003 + shake * 0.035, 0.0002 + shake * 0.025);
  return (
    <>
    <EffectComposer ref={composer} multisampling={4}>
      <Bloom mipmapBlur intensity={0.9} luminanceThreshold={1.0} luminanceSmoothing={0.25} radius={0.75} />
      <ChromaticAberration offset={offset} radialModulation={false} modulationOffset={0} />
      <ToneMapping mode={ToneMappingMode.ACES_FILMIC} />
      <Vignette offset={0.28} darkness={0.72} />
    </EffectComposer>
    <PostReady composer={composer} />
    </>
  );
};

const BAR = 138; // 2.39:1 letterbox inside 16:9

export const FightDemo: React.FC = () => {
  const frame = useCurrentFrame();
  const {fps, width, height} = useVideoConfig();
  const s = frame / fps;
  const flash = 0.9 * Math.max(0, Math.min(1, (s - 8.82) / 0.08)) * Math.exp(-Math.max(0, s - 8.9) / 0.07);
  const fadeOut = Math.min(1, Math.max(0, (s - 9.6) / 0.4));
  const fadeIn = 1 - Math.min(1, s / 0.35);
  return (
    <AbsoluteFill style={{background: '#000'}}>
      <ThreeCanvas width={width} height={height} shadows dpr={1} gl={{antialias: false, powerPreference: 'high-performance', stencil: false}} camera={{fov: 35, near: 0.1, far: 4000, position: [0, 50, 120]}}>
        <Scene s={s} />
      </ThreeCanvas>
      <AbsoluteFill style={{background: '#fff', opacity: flash}} />
      <AbsoluteFill style={{background: '#000', opacity: Math.max(fadeOut, fadeIn)}} />
      <div style={{position: 'absolute', left: 0, right: 0, top: 0, height: BAR, background: '#000'}} />
      <div style={{position: 'absolute', left: 0, right: 0, bottom: 0, height: BAR, background: '#000'}} />
    </AbsoluteFill>
  );
};
