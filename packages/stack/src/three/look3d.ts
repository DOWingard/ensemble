// Colour and lighting tokens for 3D graphic-register scenes, derived from the active 2D look so a
// 3D shot sits next to a 2D one without a colour jump. Also holds the shared matte material cache,
// the tone-mapping compensation that lets fog and ground fades meet the canvas colour exactly, and
// the once-per-message logger every 3D primitive reports bad input through.
import * as THREE from 'three';
import {S, ramp} from '../style';
import {log} from '../lib/log';
import {lookTokens, type Look, type LookName} from '../primitives/look';

export type V3 = [number, number, number];

export type Palette3D = {
  look: LookName;
  /** What everything stands against: the canvas (or the lit look's backdrop). */
  bg: string;
  /** Figure fill. */
  figure: string;
  /** Crisp outline edges of props and sets. */
  ink: string;
  /** Matte fill of props. */
  prop: string;
  /** Matte fill of buildings and set pieces (one step further back than props). */
  set: string;
  /** Ground plane. */
  ground: string;
  /** Unlit window glass. */
  glass: string;
  /** The hero colour (orange): the one thing the shot is about. */
  accent: string;
  /** Warm light: lit windows, lamp heads. */
  warm: string;
};

export const palette3D = (look: Look | LookName = S.registers.graphic.look as LookName): Palette3D => {
  const l = typeof look === 'string' ? lookTokens(look) : look;
  return {
    look: l.name,
    bg: l.bg,
    figure: l.figure,
    ink: l.ink,
    prop: ramp([l.bg, l.figure], S.threeD.mix.prop),
    set: ramp([l.bg, l.figure], S.threeD.mix.set),
    ground: l.depth.bg,
    glass: ramp([l.bg, l.figure], S.threeD.mix.glass),
    accent: S.color.families.orange.primary,
    warm: S.color.families.orange.tint,
  };
};

// ------------------------------------------------------------------ lighting

/**
 * The light rig, from the style: a key from the upper left of the opening view and a hemisphere
 * ambient. A style calibrates the intensities so an upward-facing matte surface renders close to
 * its albedo after tone mapping, i.e. a token colour stays recognisable.
 */
export const LIGHT = {
  ...S.threeD.lighting.rig,
  /** Renderer exposure per tone mapping. */
  exposure: S.finish.exposure,
};

/** A number as a GLSL float literal (GLSL has no implicit conversion from 1 to 1.0). */
const glslFloat = (n: number) => (Number.isInteger(n) ? n.toFixed(1) : String(n));
const SOFT = S.finish.softTone;

// ------------------------------------------------------------------ tone mapping compensation

// three.js ACES filmic, applied before the sRGB transfer. Mirrors tonemapping_pars_fragment.
const ACES_IN = [
  [0.59719, 0.35458, 0.04823],
  [0.076, 0.90834, 0.01566],
  [0.0284, 0.13383, 0.83777],
];
const ACES_OUT = [
  [1.60475, -0.53108, -0.07367],
  [-0.10208, 1.10813, -0.00605],
  [-0.00327, -0.07276, 1.07602],
];
const mat = (m: number[][], v: V3): V3 => [0, 1, 2].map((r) => m[r][0] * v[0] + m[r][1] * v[1] + m[r][2] * v[2]) as V3;
const fit = (v: number) => (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.432951) + 0.238081);
export const acesForward = (c: V3, exposure: number): V3 => {
  const x = mat(ACES_IN, c.map((u) => (u * exposure) / 0.6) as V3).map(fit) as V3;
  return mat(ACES_OUT, x).map((u) => Math.min(1, Math.max(0, u))) as V3;
};

export type ToneMapping3D = 'soft' | 'aces' | 'none';

/**
 * GLSL of the 'soft' curve: identity below the style's `finish.softTone.start` (token colours,
 * dark tones included, render as themselves) with the Khronos PBR Neutral highlight shoulder above it, so lit near-white faces
 * roll off instead of clipping. ACES and PBR Neutral both darken near-blacks (ACES by its toe,
 * Neutral by subtracting the smallest channel below 0.08), which would sink the channel's ground and
 * fill tones into the canvas colour.
 */
export const SOFT_TONE_GLSL = /* glsl */ `
vec3 softToneMap( vec3 color ) {
  const float start = ${glslFloat(SOFT.start)};
  const float desat = ${glslFloat(SOFT.desaturation)};
  float peak = max( color.r, max( color.g, color.b ) );
  if ( peak < start ) return color;
  float d = 1.0 - start;
  float newPeak = 1.0 - d * d / ( peak + d - start );
  color *= newPeak / peak;
  float g = 1.0 - 1.0 / ( desat * ( peak - newPeak ) + 1.0 );
  return mix( color, vec3( newPeak ), g );
}
`;

let softInstalled = false;
/** Routes three's CustomToneMapping (unused elsewhere in the stack) to the soft curve. Idempotent. */
export const installSoftToneMapping = () => {
  if (softInstalled) return;
  const chunk = THREE.ShaderChunk.tonemapping_pars_fragment;
  const stub = 'vec3 CustomToneMapping( vec3 color ) { return color; }';
  if (!chunk.includes(stub)) {
    log('error', 'look3d', 'three.js tone-mapping chunk changed; soft tone mapping falls back to none');
    softInstalled = true;
    return;
  }
  THREE.ShaderChunk.tonemapping_pars_fragment = chunk.replace(stub, `${SOFT_TONE_GLSL}\nvec3 CustomToneMapping( vec3 color ) { return softToneMap( color * toneMappingExposure ); }`);
  softInstalled = true;
};

/**
 * Linear colour that comes out of the renderer's tone mapping as `hex`. Fog and ground fades mix
 * toward this so a fogged object lands exactly on the (untone-mapped) background colour.
 */
export const preToneMapped = (hex: string, mode: ToneMapping3D = 'soft', exposure: number = LIGHT.exposure[mode]): THREE.Color => {
  const target = new THREE.Color(hex); // linear working space
  const t: V3 = [target.r, target.g, target.b];
  if (mode !== 'aces') {
    // 'soft' is the identity below its start (background colours are far below it); 'none' is the identity.
    return new THREE.Color(...(t.map((u) => u / exposure) as V3));
  }
  let x: V3 = [...t];
  for (let i = 0; i < 60; i++) {
    const y = acesForward(x, exposure);
    const h = 1e-4;
    x = x.map((u, c) => {
      const xp = [...x] as V3;
      xp[c] = u + h;
      const slope = (acesForward(xp, exposure)[c] - y[c]) / h || 1;
      return Math.max(0, u + (t[c] - y[c]) / slope);
    }) as V3;
  }
  return new THREE.Color(x[0], x[1], x[2]);
};

// ------------------------------------------------------------------ materials

// Scenes and cast files take every material from here (the studio lints raw material elements),
// so the look stays closed: one light response, one cache, one place to change it.
const MATS = new Map<string, THREE.Material>();

/**
 * Opacity quantised to 1/255, below what an 8-bit frame can show: an animated fade then reuses at
 * most 256 cached materials per colour instead of creating one per frame.
 */
const opacityOf = (o: number | undefined, context: string): number => {
  if (o === undefined) return 1;
  if (!Number.isFinite(o)) {
    logOnce('warn', 'look3d', 'non-finite opacity; drawing opaque', {material: context, opacity: String(o)});
    return 1;
  }
  return Math.round(Math.min(1, Math.max(0, o)) * 255) / 255;
};

/** Transparency settings for an opacity: below 1 the surface blends and stops writing depth, so
 * what is behind it still draws. */
const blend = (opacity: number) => ({transparent: opacity < 1, opacity, depthWrite: opacity >= 1});

/**
 * Shared matte (Lambert) material for a colour; props of the same colour share one program.
 * `opacity` below 1 makes it translucent (fading links, ghosted objects).
 */
export const matte = (color: string, opts: {side?: THREE.Side; emissive?: string; emissiveIntensity?: number; offset?: boolean; opacity?: number} = {}): THREE.MeshLambertMaterial => {
  const opacity = opacityOf(opts.opacity, 'matte');
  const key = `matte|${color}|${opts.side ?? 0}|${opts.emissive ?? ''}|${opts.emissiveIntensity ?? 0}|${opts.offset ? 1 : 0}|${opacity}`;
  let m = MATS.get(key) as THREE.MeshLambertMaterial | undefined;
  if (!m) {
    m = new THREE.MeshLambertMaterial({
      color,
      side: opts.side ?? THREE.FrontSide,
      emissive: opts.emissive ?? '#000000',
      emissiveIntensity: opts.emissiveIntensity ?? 0,
      // Pushes faces back a hair so outline edges drawn on them never z-fight.
      polygonOffset: !!opts.offset,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
      ...blend(opacity),
    });
    MATS.set(key, m);
  }
  return m;
};

/**
 * Shared unlit material for ink marks (rods, dots, ties, markers): the exact token colour from
 * every side, ignoring the light rig, like a line drawn over the scene. Use `matte` for anything
 * that is a solid object.
 */
export const unlit = (color: string, opts: {side?: THREE.Side; opacity?: number} = {}): THREE.MeshBasicMaterial => {
  const opacity = opacityOf(opts.opacity, 'unlit');
  const key = `unlit|${color}|${opts.side ?? 0}|${opacity}`;
  let m = MATS.get(key) as THREE.MeshBasicMaterial | undefined;
  if (!m) {
    m = new THREE.MeshBasicMaterial({color, side: opts.side ?? THREE.FrontSide, ...blend(opacity)});
    MATS.set(key, m);
  }
  return m;
};

// ------------------------------------------------------------------ logging

const SEEN = new Set<string>();

/** Logs a structured line the first time a given (context, message, key) occurs. */
export const logOnce = (level: 'debug' | 'info' | 'warn' | 'error', context: string, message: string, extra: Record<string, unknown> = {}) => {
  const k = `${context}|${message}|${JSON.stringify(extra)}`;
  if (SEEN.has(k)) return;
  SEEN.add(k);
  log(level, context, message, extra);
};

export const finite = (...xs: unknown[]) => xs.every((x) => typeof x === 'number' && Number.isFinite(x));

export const DEG = Math.PI / 180;
