// Procedural building facade: a MeshStandardMaterial whose windows are computed in the fragment
// shader from each box's rest position, so no texture is needed and a building cut into debris
// chunks keeps its window grid on every fragment. Instanced unit boxes (±0.5) supply, per instance:
//   aRest  rest centre of the box (world)      aSize   box dimensions
//   aSeed  per-building random seed            aExtP / aExtN  1 where the +x+y+z / -x-y-z face is
//                                                              outside the building (else broken
//                                                              concrete: no windows)
import * as THREE from 'three';

export type FacadeUniforms = {
  uWinSize: {value: THREE.Vector2};
  uLitFrac: {value: number};
  uWinGlow: {value: number};
  uGlass: {value: THREE.Color};
  uConcrete: {value: THREE.Color};
  uWaveCenter: {value: THREE.Vector3};
  uWaveRadius: {value: number};
  uWaveColor: {value: THREE.Color};
  /** Lit-window colour range (two warm ends) and the cool colour a share `uCoolFrac` of lit windows take. */
  uWarmA: {value: THREE.Color};
  uWarmB: {value: THREE.Color};
  uCool: {value: THREE.Color};
  uCoolFrac: {value: number};
};

export const makeFacadeUniforms = (): FacadeUniforms => ({
  uWinSize: {value: new THREE.Vector2(2.6, 3.4)},
  uLitFrac: {value: 0.26},
  uWinGlow: {value: 1.15},
  uGlass: {value: new THREE.Color('#1b2333')},
  uConcrete: {value: new THREE.Color('#57524f')},
  uWaveCenter: {value: new THREE.Vector3()},
  uWaveRadius: {value: -1},
  uWaveColor: {value: new THREE.Color('#ffe2b8')},
  uWarmA: {value: new THREE.Color(1.0, 0.55, 0.24)},
  uWarmB: {value: new THREE.Color(1.0, 0.82, 0.55)},
  uCool: {value: new THREE.Color(0.6, 0.75, 0.95)},
  uCoolFrac: {value: 0.07},
});

const VERT_HEAD = /* glsl */ `
attribute vec3 aRest;
attribute vec3 aSize;
attribute float aSeed;
attribute vec3 aExtP;
attribute vec3 aExtN;
varying vec3 vFacadePos;
varying vec3 vFacadeNormal;
varying float vFacadeSeed;
varying float vFacadeExt;
varying vec3 vFacadeWorld;
`;

const VERT_BODY = /* glsl */ `
vFacadePos = aRest + position * aSize;
vFacadeNormal = normal;
vFacadeSeed = aSeed;
vec3 extSel = normal.x + normal.y + normal.z > 0.0 ? aExtP : aExtN;
vFacadeExt = dot(extSel, abs(normal));
`;

const VERT_WORLD = /* glsl */ `
#include <worldpos_vertex>
#ifdef USE_INSTANCING
  vFacadeWorld = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;
#else
  vFacadeWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;
#endif
`;

const FRAG_HEAD = /* glsl */ `
uniform vec2 uWinSize;
uniform float uLitFrac;
uniform float uWinGlow;
uniform vec3 uGlass;
uniform vec3 uConcrete;
uniform vec3 uWaveCenter;
uniform float uWaveRadius;
uniform vec3 uWaveColor;
uniform vec3 uWarmA;
uniform vec3 uWarmB;
uniform vec3 uCool;
uniform float uCoolFrac;
varying vec3 vFacadePos;
varying vec3 vFacadeNormal;
varying float vFacadeSeed;
varying float vFacadeExt;
varying vec3 vFacadeWorld;
float facadeHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
`;

const FRAG_BODY = /* glsl */ `
{
  vec3 fn = vFacadeNormal;
  if (vFacadeExt < 0.5) {
    diffuseColor.rgb = uConcrete * (0.8 + 0.4 * facadeHash(floor(vFacadePos.xz * 1.3 + vFacadePos.y)));
  } else if (abs(fn.y) < 0.5) {
    float u = abs(fn.x) > 0.5 ? vFacadePos.z : vFacadePos.x;
    vec2 g = vec2(u, vFacadePos.y - 1.2) / uWinSize;
    vec2 cell = floor(g);
    vec2 f = fract(g);
    float win = step(0.16, f.x) * step(f.x, 0.84) * step(0.24, f.y) * step(f.y, 0.80) * step(0.0, g.y);
    float seed = vFacadeSeed * 91.7 + fn.x * 13.1 + fn.z * 7.3;
    float lit = step(1.0 - uLitFrac * (0.35 + 1.1 * fract(vFacadeSeed * 7.13)), facadeHash(cell + seed));
    vec3 warm = mix(uWarmA, uWarmB, facadeHash(cell.yx + seed));
    vec3 wc = mix(warm, uCool, step(1.0 - uCoolFrac, facadeHash(cell * 1.7 + seed)));
    float glow = uWinGlow * (0.45 + 0.9 * facadeHash(cell + seed + 3.1));
    if (uWaveRadius > 0.0) {
      float d = length(vFacadeWorld - uWaveCenter);
      float band = exp(-pow((d - uWaveRadius) / 9.0, 2.0));
      totalEmissiveRadiance += win * uWaveColor * band * 2.5;
      lit *= d < uWaveRadius - 6.0 ? 0.45 : 1.0;
    }
    totalEmissiveRadiance += win * lit * wc * glow;
    diffuseColor.rgb = mix(diffuseColor.rgb, uGlass, win);
  }
}
`;

/** A facade material bound to the given uniforms (share one uniforms object across materials). */
export const makeFacadeMaterial = (uniforms: FacadeUniforms, params: THREE.MeshStandardMaterialParameters = {}) => {
  const m = new THREE.MeshStandardMaterial({color: '#4a4658', roughness: 0.8, metalness: 0.1, ...params});
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VERT_HEAD}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${VERT_BODY}`)
      .replace('#include <worldpos_vertex>', VERT_WORLD);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAG_HEAD}`)
      .replace('#include <emissivemap_fragment>', `${FRAG_BODY}\n#include <emissivemap_fragment>`);
  };
  m.customProgramCacheKey = () => 'facade-v2';
  return m;
};

export type FacadeBox = {rest: [number, number, number]; size: [number, number, number]; seed: number; extP?: [number, number, number]; extN?: [number, number, number]};

/** Unit-box instanced geometry carrying the facade attributes for `boxes`. */
export const makeFacadeGeometry = (boxes: FacadeBox[]) => {
  const g = new THREE.BoxGeometry(1, 1, 1);
  const n = boxes.length;
  const rest = new Float32Array(n * 3);
  const size = new Float32Array(n * 3);
  const seed = new Float32Array(n);
  const extP = new Float32Array(n * 3).fill(1);
  const extN = new Float32Array(n * 3).fill(1);
  boxes.forEach((b, i) => {
    rest.set(b.rest, i * 3);
    size.set(b.size, i * 3);
    seed[i] = b.seed;
    if (b.extP) extP.set(b.extP, i * 3);
    if (b.extN) extN.set(b.extN, i * 3);
  });
  g.setAttribute('aRest', new THREE.InstancedBufferAttribute(rest, 3));
  g.setAttribute('aSize', new THREE.InstancedBufferAttribute(size, 3));
  g.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seed, 1));
  g.setAttribute('aExtP', new THREE.InstancedBufferAttribute(extP, 3));
  g.setAttribute('aExtN', new THREE.InstancedBufferAttribute(extN, 3));
  return g;
};
