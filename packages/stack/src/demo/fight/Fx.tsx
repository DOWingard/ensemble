// Environment and energy effects: dusk sky dome, procedural streets, shock rings and the beam.
import React, {useLayoutEffect, useMemo} from 'react';
import * as THREE from 'three';
import {type V3, add, mul} from '../../three/lib/timeline';

export const SUN_DIR = new THREE.Vector3(-0.62, 0.2, -0.76).normalize();
export const FOG_COLOR = new THREE.Color('#4a3a52');

const SKY_VERT = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = normalize(position);
  vec4 p = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * p;
  gl_Position.z = gl_Position.w;
}
`;
const SKY_FRAG = /* glsl */ `
uniform vec3 uSun;
uniform vec3 uFog;
varying vec3 vDir;
void main() {
  vec3 d = normalize(vDir);
  float h = d.y;
  vec3 zenith = vec3(0.03, 0.045, 0.12);
  vec3 mid = vec3(0.2, 0.12, 0.25);
  vec3 horizon = vec3(0.85, 0.36, 0.18);
  float s = max(dot(d, uSun), 0.0);
  vec3 col = mix(mid, zenith, smoothstep(0.05, 0.6, h));
  vec3 hz = mix(uFog, horizon, pow(s, 3.0));
  col = mix(hz, col, smoothstep(-0.02, 0.22, h));
  col += vec3(1.0, 0.5, 0.22) * pow(s, 24.0) * 0.7 + vec3(1.0, 0.85, 0.6) * pow(s, 900.0) * 6.0;
  col = mix(col, uFog * 0.7, 1.0 - smoothstep(-0.15, 0.0, h));
  gl_FragColor = vec4(col, 1.0);
}
`;

export const Sky: React.FC = () => {
  const mat = useMemo(() => new THREE.ShaderMaterial({vertexShader: SKY_VERT, fragmentShader: SKY_FRAG, uniforms: {uSun: {value: SUN_DIR}, uFog: {value: FOG_COLOR}}, side: THREE.BackSide, depthWrite: false, fog: false}), []);
  return (
    <mesh material={mat} renderOrder={-10} frustumCulled={false}>
      <sphereGeometry args={[1500, 48, 24]} />
    </mesh>
  );
};

/** Ground plane with streets, lane dashes and street-lamp pools aligned to the city lot grid. */
export const Ground: React.FC<{lot: number}> = ({lot}) => {
  const mat = useMemo(() => {
    const m = new THREE.MeshStandardMaterial({color: '#1d1c22', roughness: 0.92});
    m.onBeforeCompile = (shader) => {
      shader.uniforms.uLot = {value: lot};
      shader.vertexShader = shader.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vGW;').replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvGW = (modelMatrix * vec4(transformed, 1.0)).xyz;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vGW;\nuniform float uLot;')
        .replace(
          '#include <emissivemap_fragment>',
          `{
  vec2 p = vGW.xz;
  vec2 dc = abs(fract(p / uLot) - 0.5) * uLot; // distance to nearest street centreline per axis
  float streetX = step(dc.x, 3.5), streetZ = step(dc.y, 3.5);
  float street = max(streetX, streetZ);
  diffuseColor.rgb = mix(vec3(0.16, 0.155, 0.17), vec3(0.075, 0.075, 0.085), street);
  float dash = step(dc.x, 0.1) * step(0.5, fract(p.y / 6.0)) * (1.0 - streetZ) + step(dc.y, 0.1) * step(0.5, fract(p.x / 6.0)) * (1.0 - streetX);
  totalEmissiveRadiance += vec3(0.9, 0.7, 0.3) * dash * 0.35;
  vec2 lampA = vec2(abs(dc.x - 3.9), abs(fract(p.y / 12.0) - 0.5) * 12.0);
  vec2 lampB = vec2(abs(dc.y - 3.9), abs(fract(p.x / 12.0) - 0.5) * 12.0);
  float lamp = exp(-dot(lampA, lampA) * 0.5) * (1.0 - streetZ) + exp(-dot(lampB, lampB) * 0.5) * (1.0 - streetX);
  totalEmissiveRadiance += vec3(1.0, 0.62, 0.3) * lamp * 1.4;
}
#include <emissivemap_fragment>`,
        );
    };
    m.customProgramCacheKey = () => 'ground-v1';
    return m;
  }, [lot]);
  return (
    <mesh material={mat} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
      <planeGeometry args={[3000, 3000]} />
    </mesh>
  );
};

const RING_VERT = /* glsl */ `
uniform float uS;
varying vec2 vP;
void main() { vP = position.xy * uS; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
`;
const RING_FRAG = /* glsl */ `
uniform float uR;
uniform float uW;
uniform vec3 uColor;
uniform float uI;
varying vec2 vP;
void main() {
  float d = length(vP);
  float ring = exp(-pow((d - uR) / uW, 2.0));
  float inner = (1.0 - smoothstep(0.0, uR, d)) * 0.08;
  float edge = 1.0 - smoothstep(0.85, 1.0, length(vP) / (uR * 1.5 + 2.0));
  gl_FragColor = vec4(uColor * (ring + inner) * uI * edge, 1.0);
}
`;

/** An expanding additive shock ring in the plane perpendicular to `normal`. */
export const ShockRing: React.FC<{at: V3; normal: V3; t: number; t0: number; maxR: number; speed: number; color: V3; intensity: number; width?: number}> = ({at, normal, t, t0, maxR, speed, color, intensity, width = 0.12}) => {
  const mat = useMemo(
    () => new THREE.ShaderMaterial({vertexShader: RING_VERT, fragmentShader: RING_FRAG, uniforms: {uR: {value: 0}, uW: {value: 1}, uS: {value: 1}, uColor: {value: new THREE.Color()}, uI: {value: 0}}, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide}),
    [],
  );
  const quat = useMemo(() => new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), new THREE.Vector3(...normal)), [normal]);
  const tau = t - t0;
  const live = tau > 0 && tau < maxR / speed * 2.2;
  const R = maxR * (1 - Math.exp(-(tau * speed) / maxR));
  const s = R * 1.5 + 2;
  useLayoutEffect(() => {
    mat.uniforms.uR.value = R;
    mat.uniforms.uS.value = s;
    mat.uniforms.uW.value = Math.max(0.3, R * width);
    mat.uniforms.uColor.value.setRGB(...color);
    mat.uniforms.uI.value = live ? intensity * Math.exp(-tau * 1.6) : 0;
  });
  if (!live) return null;
  return (
    <mesh position={at} quaternion={quat} scale={[s, s, 1]} material={mat} renderOrder={5} frustumCulled={false}>
      <planeGeometry args={[2, 2]} />
    </mesh>
  );
};

const BEAM_VERT = /* glsl */ `
varying vec3 vN;
varying vec3 vV;
varying float vY;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vN = normalize(normalMatrix * normal);
  vV = normalize(-mv.xyz);
  vY = uv.y;
  gl_Position = projectionMatrix * mv;
}
`;
const BEAM_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uI;
uniform float uTime;
varying vec3 vN;
varying vec3 vV;
varying float vY;
void main() {
  float f = pow(abs(dot(vN, vV)), 2.5);
  float ripple = 0.85 + 0.15 * sin(vY * 160.0 - uTime * 90.0);
  gl_FragColor = vec4(uColor * f * uI * ripple, 1.0);
}
`;

/** Energy beam from `o` along unit `d` for `length` metres: hot core plus soft sheath. */
export const Beam: React.FC<{o: V3; d: V3; length: number; level: number; t: number}> = ({o, d, length, level, t}) => {
  const mats = useMemo(() => {
    const mk = () => new THREE.ShaderMaterial({vertexShader: BEAM_VERT, fragmentShader: BEAM_FRAG, uniforms: {uColor: {value: new THREE.Color()}, uI: {value: 0}, uTime: {value: 0}}, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending});
    return {core: mk(), sheath: mk()};
  }, []);
  useLayoutEffect(() => {
    mats.core.uniforms.uColor.value.setRGB(0.8, 0.97, 1.0);
    mats.core.uniforms.uI.value = 9 * level;
    mats.sheath.uniforms.uColor.value.setRGB(0.15, 0.7, 1.0);
    mats.sheath.uniforms.uI.value = 2.6 * level;
    mats.core.uniforms.uTime.value = mats.sheath.uniforms.uTime.value = t;
  });
  if (level <= 0.001 || length <= 0.01) return null;
  const mid = add(o, mul(d, length / 2));
  const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(...d));
  const flicker = 1 + 0.08 * Math.sin(t * 157) + 0.05 * Math.sin(t * 263);
  return (
    <group position={mid} quaternion={quat}>
      <mesh material={mats.core} scale={[0.22 * flicker, length, 0.22 * flicker]} renderOrder={6}>
        <cylinderGeometry args={[1, 1, 1, 16, 1, true]} />
      </mesh>
      <mesh material={mats.sheath} scale={[0.8 * flicker, length, 0.8 * flicker]} renderOrder={6}>
        <cylinderGeometry args={[1, 1, 1, 20, 1, true]} />
      </mesh>
    </group>
  );
};
