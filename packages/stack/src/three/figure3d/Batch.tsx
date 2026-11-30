// Instanced renderer for any number of 3D figures: one draw call per body-part type (plus one for
// contact shadows), whatever the figure count. Each figure contributes per-instance matrices, a
// colour and an opacity, so a crowd of 60 costs about as much as a single figure in draw calls.
import React, {useLayoutEffect, useMemo} from 'react';
import * as THREE from 'three';
import {ShaderChunk} from 'three';
import {type FigureSolve, type PartId} from './rig';
import {PART_IDS, partGeometry, type Detail} from './geometry';

export type BatchFigure = {
  solve: FigureSolve;
  color: string;
  /** 0..1; below 1 the figure is drawn semi-transparent (entrances). */
  alpha: number;
  /** Ground point and height, for the contact shadow. */
  x: number;
  z: number;
  height: number;
};

const PER_FIGURE: Partial<Record<PartId, number>> = {upper: 2, fore: 2, thigh: 2, shin: 2, foot: 2, 'hand-relaxed': 2, 'hand-open': 2, 'hand-fist': 2, 'hand-point': 2};

const WRAP = 0.45;

const makeBodyMaterial = () => {
  const m = new THREE.MeshLambertMaterial({color: '#ffffff'});
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float iAlpha;\nvarying float vAlpha;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvAlpha = iAlpha;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vAlpha;')
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.a *= vAlpha;')
      // Wrapped diffuse: a softer terminator keeps the body reading as one light shape and hides
      // the creases where the rounded parts meet.
      .replace('#include <lights_lambert_pars_fragment>', ShaderChunk.lights_lambert_pars_fragment.replace('float dotNL = saturate( dot( geometryNormal, directLight.direction ) );', `float dotNL = saturate( ( dot( geometryNormal, directLight.direction ) + ${WRAP.toFixed(2)} ) / ${(1 + WRAP).toFixed(2)} );`));
  };
  m.customProgramCacheKey = () => 'figure3d-body-v2';
  return m;
};

const CONTACT_VERT = /* glsl */ `
attribute float iAlpha;
varying float vA;
varying vec2 vUv;
varying float vDepth;
void main() {
  vUv = uv;
  vA = iAlpha;
  vec4 mv = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
  vDepth = -mv.z;
  gl_Position = projectionMatrix * mv;
}
`;
const CONTACT_FRAG = /* glsl */ `
uniform float uFogNear;
uniform float uFogFar;
varying float vA;
varying vec2 vUv;
varying float vDepth;
void main() {
  float d = length(vUv - 0.5) * 2.0;
  float a = vA * (1.0 - smoothstep(0.15, 1.0, d));
  if (uFogFar > uFogNear) a *= 1.0 - smoothstep(uFogNear, uFogFar, vDepth);
  gl_FragColor = vec4(0.0, 0.0, 0.0, a);
}
`;

/** Contact-shadow darkness under a standing figure (fades with height above the ground). */
const CONTACT_ALPHA = 0.42;

export const FigureBatch: React.FC<{figures: BatchFigure[]; capacity: number; detail?: Detail; contact?: boolean; castShadow?: boolean; fog?: {near: number; far: number} | null}> = ({figures, capacity, detail = 'high', contact = true, castShadow = false, fog = null}) => {
  const cap = Math.max(1, capacity);
  const {meshes, material, contactMesh} = useMemo(() => {
    const material = makeBodyMaterial();
    const meshes = new Map<PartId, THREE.InstancedMesh>();
    for (const part of PART_IDS) {
      const src = partGeometry(part, detail);
      // Own geometry object sharing the cached buffers, so this batch can carry its own alpha attribute.
      const g = new THREE.BufferGeometry();
      for (const [k, a] of Object.entries(src.attributes)) g.setAttribute(k, a);
      g.setIndex(src.index);
      const n = cap * (PER_FIGURE[part] ?? 1);
      g.setAttribute('iAlpha', new THREE.InstancedBufferAttribute(new Float32Array(n).fill(1), 1).setUsage(THREE.DynamicDrawUsage));
      const m = new THREE.InstancedMesh(g, material, n);
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.setColorAt(0, new THREE.Color('#ffffff'));
      m.frustumCulled = false;
      m.count = 0;
      meshes.set(part, m);
    }
    const cg = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    cg.setAttribute('iAlpha', new THREE.InstancedBufferAttribute(new Float32Array(cap), 1).setUsage(THREE.DynamicDrawUsage));
    const cm = new THREE.ShaderMaterial({vertexShader: CONTACT_VERT, fragmentShader: CONTACT_FRAG, uniforms: {uFogNear: {value: 0}, uFogFar: {value: 0}}, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2});
    const contactMesh = new THREE.InstancedMesh(cg, cm, cap);
    contactMesh.frustumCulled = false;
    contactMesh.count = 0;
    contactMesh.renderOrder = 1;
    return {meshes, material, contactMesh};
  }, [cap, detail]);

  // Release GPU resources only. React can run this cleanup and then the effects again on the same
  // memoized meshes (StrictMode replay, Activity hide/show, Suspense re-hiding shown content), so
  // nothing the draw effect reads may be removed here; three re-uploads disposed buffers on next use.
  useLayoutEffect(
    () => () => {
      for (const m of meshes.values()) m.dispose();
      material.dispose();
      contactMesh.geometry.dispose();
      (contactMesh.material as THREE.Material).dispose();
    },
    [meshes, material, contactMesh],
  );

  useLayoutEffect(() => {
    const counts = new Map<PartId, number>();
    const col = new THREE.Color();
    let anyFade = false;
    const list = figures.slice(0, cap);
    for (const f of list) {
      col.set(f.color);
      const a = Math.min(1, Math.max(0, f.alpha));
      if (a < 1) anyFade = true;
      for (const {part, m} of f.solve.parts) {
        const mesh = meshes.get(part);
        if (!mesh) continue;
        const i = counts.get(part) ?? 0;
        if (i >= mesh.instanceMatrix.count) continue;
        mesh.setMatrixAt(i, m);
        mesh.setColorAt(i, col);
        (mesh.geometry.getAttribute('iAlpha') as THREE.InstancedBufferAttribute).setX(i, a);
        counts.set(part, i + 1);
      }
    }
    for (const [part, mesh] of meshes) {
      mesh.count = counts.get(part) ?? 0;
      mesh.castShadow = castShadow;
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      (mesh.geometry.getAttribute('iAlpha') as THREE.InstancedBufferAttribute).needsUpdate = true;
    }
    if (material.transparent !== anyFade) {
      material.transparent = anyFade;
      material.needsUpdate = true;
    }
    // Contact shadows: soft dark ellipses under each figure, fading as it leaves the ground.
    const M = new THREE.Matrix4();
    const ca = contactMesh.geometry.getAttribute('iAlpha') as THREE.InstancedBufferAttribute;
    let n = 0;
    if (contact) {
      for (const f of list) {
        const lift = Math.max(0, f.solve.clearance) / f.height;
        const k = Math.max(0, 1 - lift * 2.2);
        if (k <= 0.01) continue;
        const s = f.height * (0.5 + 0.25 * lift);
        M.compose(new THREE.Vector3(f.solve.pelvis[0], 0.004, f.solve.pelvis[2]), new THREE.Quaternion(), new THREE.Vector3(s, 1, s * 0.75));
        contactMesh.setMatrixAt(n, M);
        ca.setX(n, CONTACT_ALPHA * k * Math.min(1, Math.max(0, f.alpha)));
        n++;
      }
    }
    contactMesh.count = n;
    contactMesh.instanceMatrix.needsUpdate = true;
    ca.needsUpdate = true;
    const u = (contactMesh.material as THREE.ShaderMaterial).uniforms;
    u.uFogNear.value = fog?.near ?? 0;
    u.uFogFar.value = fog?.far ?? 0;
    if (figures.length > cap) console.warn(JSON.stringify({timestamp: new Date().toISOString(), level: 'warn', context: 'FigureBatch', message: 'more figures than capacity; extras not drawn', count: figures.length, capacity: cap}));
  });

  return (
    <>
      {[...meshes.values()].map((m, i) => (
        <primitive key={i} object={m} />
      ))}
      <primitive object={contactMesh} />
    </>
  );
};
