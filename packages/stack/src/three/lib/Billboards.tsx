// Camera-facing particle quads drawn in one instanced call. Two looks share the code:
//   'smoke' — normal blending, soft billowy discs (procedural noise), depth-sorted back to front
//   'glow'  — additive HDR light (sparks, flashes, halos), optionally stretched along velocity so
//             fast sparks read as streaks without motion blur
// Particles are evaluated from closed-form descriptions each frame (see `evalParticle`).
import React, {useLayoutEffect, useMemo} from 'react';
import * as THREE from 'three';
import {useThree} from '@react-three/fiber';
import {type V3} from './timeline';

export type Particle = {
  t0: number;
  life: number;
  p0: V3;
  v0: V3;
  /** Linear drag rate (1/s); 0 = none. */
  drag: number;
  /** Acceleration (m/s²), e.g. gravity for sparks or buoyancy for smoke. */
  acc: V3;
  s0: number;
  s1: number;
  color: V3;
  alpha: number;
  seed: number;
};

export type Instance = {p: V3; size: number; color: V3; alpha: number; v: V3; seed: number};

export const evalParticle = (q: Particle, t: number): Instance | null => {
  const tau = t - q.t0;
  if (tau < 0 || tau > q.life) return null;
  const k = q.drag;
  const f = k > 0 ? (1 - Math.exp(-k * tau)) / k : tau;
  const vScale = k > 0 ? Math.exp(-k * tau) : 1;
  const p: V3 = [0, 1, 2].map((c) => q.p0[c] + q.v0[c] * f + 0.5 * q.acc[c] * tau * tau) as V3;
  const v: V3 = [0, 1, 2].map((c) => q.v0[c] * vScale + q.acc[c] * tau) as V3;
  const u = tau / q.life;
  const size = q.s0 + (q.s1 - q.s0) * (1 - Math.exp(-4 * u));
  const alpha = q.alpha * Math.min(1, tau / 0.06) * Math.pow(1 - u, 1.6);
  return {p, size, color: q.color, alpha, v, seed: q.seed};
};

const VERT = /* glsl */ `
attribute vec3 iPos;
attribute float iSize;
attribute vec4 iColor;
attribute vec3 iVel;
attribute float iSeed;
uniform float uStretch;
varying vec2 vUv;
varying vec4 vColor;
varying float vDepth;
varying float vSeed;
void main() {
  vec4 mv = modelViewMatrix * vec4(iPos, 1.0);
  vec2 corner = position.xy * iSize;
  if (uStretch > 0.0) {
    vec2 sv = (modelViewMatrix * vec4(iVel, 0.0)).xy;
    float sl = length(sv);
    if (sl > 1e-3) {
      vec2 along = sv / sl;
      vec2 perp = vec2(-along.y, along.x);
      float stretch = 1.0 + sl * uStretch;
      corner = along * position.y * iSize * stretch + perp * position.x * iSize;
    }
  }
  mv.xy += corner;
  vDepth = -mv.z;
  gl_Position = projectionMatrix * mv;
  vUv = uv;
  vColor = iColor;
  vSeed = iSeed;
}
`;

const FRAG = /* glsl */ `
uniform float uSmoke;
uniform vec3 uFogColor;
uniform float uFogDensity;
varying vec2 vUv;
varying vec4 vColor;
varying float vDepth;
varying float vSeed;
float h21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vnoise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x), mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y);
}
void main() {
  vec2 c = vUv - 0.5;
  float d = length(c) * 2.0;
  float fog = 1.0 - exp(-uFogDensity * uFogDensity * vDepth * vDepth);
  if (uSmoke > 0.5) {
    vec2 q = c * 3.0 + vSeed * 17.0;
    float n = 0.55 * vnoise(q) + 0.3 * vnoise(q * 2.1) + 0.15 * vnoise(q * 4.3);
    float a = 1.0 - smoothstep(0.35, 1.0, d + (n - 0.5) * 0.7);
    vec3 col = vColor.rgb * (0.55 + 0.4 * vUv.y + 0.35 * (n - 0.5));
    col = mix(col, uFogColor, fog);
    gl_FragColor = vec4(col, a * vColor.a);
  } else {
    float a = exp(-d * d * 4.0) + 0.35 * exp(-d * d * 40.0);
    gl_FragColor = vec4(vColor.rgb * a * vColor.a * (1.0 - fog), 1.0);
  }
}
`;

type Props = {
  kind: 'smoke' | 'glow';
  instances: Instance[];
  /** Upper bound on simultaneous instances (buffer size). */
  capacity: number;
  /** Velocity stretch for glow streaks (seconds of travel per unit length); 0 disables. */
  stretch?: number;
};

export const Billboards: React.FC<Props> = ({kind, instances, capacity, stretch = 0}) => {
  const camera = useThree((s) => s.camera);
  const scene = useThree((s) => s.scene);
  const {geometry, material, buffers} = useMemo(() => {
    const geometry = new THREE.InstancedBufferGeometry();
    const quad = new THREE.PlaneGeometry(1, 1);
    geometry.index = quad.index;
    geometry.setAttribute('position', quad.getAttribute('position'));
    geometry.setAttribute('uv', quad.getAttribute('uv'));
    const buffers = {
      pos: new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3),
      size: new THREE.InstancedBufferAttribute(new Float32Array(capacity), 1),
      color: new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4),
      vel: new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3),
      seed: new THREE.InstancedBufferAttribute(new Float32Array(capacity), 1),
    };
    Object.values(buffers).forEach((b) => b.setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('iPos', buffers.pos);
    geometry.setAttribute('iSize', buffers.size);
    geometry.setAttribute('iColor', buffers.color);
    geometry.setAttribute('iVel', buffers.vel);
    geometry.setAttribute('iSeed', buffers.seed);
    const material = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: {
        uSmoke: {value: kind === 'smoke' ? 1 : 0},
        uStretch: {value: stretch},
        uFogColor: {value: new THREE.Color()},
        uFogDensity: {value: 0},
      },
      transparent: true,
      depthWrite: false,
      blending: kind === 'glow' ? THREE.AdditiveBlending : THREE.NormalBlending,
      toneMapped: true,
    });
    return {geometry, material, buffers};
  }, [capacity, kind, stretch]);

  useLayoutEffect(() => () => {
    geometry.dispose();
    material.dispose();
  }, [geometry, material]);

  useLayoutEffect(() => {
    const fog = scene.fog as THREE.FogExp2 | null;
    if (fog) {
      material.uniforms.uFogColor.value.copy(fog.color);
      material.uniforms.uFogDensity.value = fog.density;
    }
    let list = instances;
    if (list.length > capacity) {
      console.warn(JSON.stringify({level: 'warn', context: 'billboards', message: 'particle capacity exceeded; dropping extras', kind, count: list.length, capacity}));
      list = list.slice(0, capacity);
    }
    if (kind === 'smoke') {
      const cp = camera.position;
      const dist = (i: Instance) => (i.p[0] - cp.x) ** 2 + (i.p[1] - cp.y) ** 2 + (i.p[2] - cp.z) ** 2;
      list = [...list].sort((a, b) => dist(b) - dist(a));
    }
    list.forEach((it, i) => {
      buffers.pos.setXYZ(i, it.p[0], it.p[1], it.p[2]);
      buffers.size.setX(i, it.size);
      buffers.color.setXYZW(i, it.color[0], it.color[1], it.color[2], it.alpha);
      buffers.vel.setXYZ(i, it.v[0], it.v[1], it.v[2]);
      buffers.seed.setX(i, it.seed);
    });
    Object.values(buffers).forEach((b) => (b.needsUpdate = true));
    geometry.instanceCount = list.length;
  });

  return <mesh geometry={geometry} material={material} frustumCulled={false} renderOrder={kind === 'glow' ? 3 : 2} />;
};
