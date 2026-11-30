// The diorama: flat cards standing (or lying) in real 3D space under one sun, seen by one
// perspective camera. Art keeps its exact colours; the sun only decides where card-on-card
// shadows fall, and fog tints cards by distance. Sun, shadow tint, fog and the clear colour
// default to the style's look.
//
// Static cards are drawn lazily: `prepare` fixes each card's texture density from every camera
// the scene will use, and `ensure` draws a card on the CPU the first time a frame can see it (in
// the view, or in the sun's shadow frustum when it casts a shadow). Density never depends on
// which frames were drawn, so a frame is identical to one drawn after an eager bake.

import * as THREE from 'three';
import {bakeArt, bakeRig, DEFAULT_ANCHOR} from './bake';
import {log, warnOnce} from './log';
import {look} from './look';
import type {Asset, Cam, CardLike, CardOpts, Place, Tick, Vec3, WorldLike} from './types';

export type {Cam, CardOpts, Place, Vec3} from './types';

/** Texture densities, pixels per centimetre. Every card is drawn at one of these. */
const PPC_LADDER = [0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48];

/**
 * 'final' is what goes into a video. 'preview' is the live player's. 'draft' is a rendered picture
 * a scene is checked by: cards at three quarters of the density and without supersampling (a third
 * of the pixels to draw, which is where a stage's time goes), under the final shadow map, so
 * shadows fall and look as they will.
 */
type Quality = 'final' | 'preview' | 'draft';
/** Texture density factor over what the camera strictly needs. */
const SUPERSAMPLE: Record<Quality, number> = {final: 1.3, preview: 1, draft: 1};
/** Overall texture density scale; previews draw at half density. */
const DENSITY: Record<Quality, number> = {final: 1, preview: 0.5, draft: 0.75};
/** Scale of the largest side a card's texture may have, with its density. */
const MAX_PX_SCALE: Record<Quality, number> = {final: 1, preview: 0.5, draft: 0.75};
const SHADOW_MAP: Record<Quality, number> = {final: 4096, preview: 2048, draft: 4096};
/**
 * Bytes of static card textures one page may hold. Split evenly between the stages that can be
 * alive in a page at once (two at a fade), so the page stays inside it and a card's density does
 * not depend on which other scene happens to be mounted.
 */
const PAGE_BUDGET: Record<Quality, number> = {final: 1.5e9, preview: 0.4e9, draft: 0.7e9};
const MAX_LIVE_STAGES = 2;
/** Cards a set may stand before it is reported as over budget. */
const SET_CARD_LIMIT = 160;
/** Cards are flat and face +z; past this angle from -z the camera sees them edge on. */
const MAX_TURN_DEG = 30;

/** Worlds that are alive in this page, for the texture budget and leak reports. */
const live = new Set<World>();
let worldSeq = 0;

const webglMissing = (sceneId: string) => `Story scene ${sceneId}: WebGL is not available, so the story stage cannot be drawn.`;

type TintUniform = {value: THREE.Color};

/** Make a three material show a premultiplied canvas texture exactly, with tinted shadows instead of lighting. */
function patch(mat: THREE.Material, shadows: boolean, tint: TintUniform): void {
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uShadowTint = tint;
    let fs = sh.fragmentShader;
    const before = fs;
    // The canvas texture is premultiplied sRGB: undo both here so edges carry no dark fringe, and
    // boost alpha as the texture minifies so thin pieces survive the cutout threshold at a distance.
    fs = fs.replace(
      '#include <map_fragment>',
      `#include <map_fragment>
      #ifdef USE_MAP
        diffuseColor.rgb = sRGBTransferEOTF( vec4( diffuseColor.rgb / max( diffuseColor.a, 0.0001 ), 1.0 ) ).rgb;
        {
          vec2 ts = vec2( textureSize( map, 0 ) );
          vec2 ddx = dFdx( vMapUv * ts );
          vec2 ddy = dFdy( vMapUv * ts );
          float lod = max( 0.0, 0.5 * log2( max( dot( ddx, ddx ), dot( ddy, ddy ) ) ) );
          diffuseColor.a = min( 1.0, diffuseColor.a * ( 1.0 + lod * 0.3 ) );
        }
      #endif`,
    );
    if (shadows) {
      fs = fs.replace('#include <shadowmap_pars_fragment>', '#include <shadowmap_pars_fragment>\n#include <shadowmask_pars_fragment>\nuniform vec3 uShadowTint;');
      fs = fs.replace('#include <opaque_fragment>', 'outgoingLight = diffuseColor.rgb * mix( uShadowTint, vec3( 1.0 ), getShadowMask() );\n#include <opaque_fragment>');
    }
    if (fs === before) log('error', 'world', 'material patch did not apply; three shader chunks changed', {shadows});
    sh.fragmentShader = fs;
  };
  mat.customProgramCacheKey = () => `story-${shadows ? 'lit' : 'flat'}`;
}

/** Pixel size `bake` gives a card at a density, so the budget can be computed before drawing. */
function bakedSize(source: Asset, ppc: number, maxPx: number): [number, number] {
  const k = Math.min(ppc, maxPx / source.w, maxPx / source.h);
  return [Math.max(2, Math.ceil(source.w * k)), Math.max(2, Math.ceil(source.h * k))];
}

export class Card implements CardLike {
  readonly mesh: THREE.Mesh;
  readonly texture: THREE.CanvasTexture;
  readonly canvas: HTMLCanvasElement;
  readonly source: Asset;
  readonly opts: CardOpts;
  /** For rigs: the parameters to draw with; replaced by the stage every frame. */
  params: Record<string, unknown> | null = null;
  flip = false;
  ppc = 0;
  /** Static cards: the density fixed by `World.prepare`, and whether the card is drawn at it. */
  density = PPC_LADDER[0];
  drawn = false;
  private lastKey = '';

  constructor(source: Asset, opts: CardOpts, tint: TintUniform) {
    this.source = source;
    this.opts = opts;
    this.flip = opts.flip ?? false;
    this.canvas = document.createElement('canvas');
    this.canvas.width = this.canvas.height = 2;
    const tex = new THREE.CanvasTexture(this.canvas);
    tex.colorSpace = THREE.NoColorSpace;
    tex.premultiplyAlpha = true;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    this.texture = tex;

    const [ax, ay] = source.anchor ?? DEFAULT_ANCHOR;
    const w = source.w / 100;
    const h = source.h / 100;
    const geo = new THREE.PlaneGeometry(w, h);
    // A mirrored card keeps its anchor on the same world point.
    geo.translate((0.5 - (this.flip ? 1 - ax : ax)) * w, (ay - 0.5) * h, 0);

    const role = opts.blend ? 'none' : (opts.shadow ?? 'both');
    const receives = role === 'both' || role === 'receive';
    const common = {map: tex, side: THREE.DoubleSide, fog: opts.fog ?? true, color: new THREE.Color(opts.tint ?? '#ffffff')};
    const mat = receives ? new THREE.MeshLambertMaterial(common) : new THREE.MeshBasicMaterial(common);
    if (opts.blend) {
      mat.transparent = true;
      mat.depthWrite = false;
      mat.opacity = opts.opacity ?? 1;
    } else {
      mat.alphaTest = 0.5;
      mat.alphaToCoverage = true;
    }
    patch(mat, receives, tint);
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.name = opts.name ?? source.id;
    this.mesh.receiveShadow = receives;
    this.mesh.castShadow = role === 'both' || role === 'cast';
    if (this.mesh.castShadow) {
      this.mesh.customDepthMaterial = new THREE.MeshDepthMaterial({map: tex, alphaTest: 0.5, side: THREE.DoubleSide});
    }
    if (opts.blend) this.mesh.renderOrder = 10;
    this.place(opts);
  }

  get name(): string {
    return this.mesh.name;
  }

  place(p: Place): void {
    const m = this.mesh;
    m.position.set(p.x, p.y ?? 0, p.z);
    m.rotation.set(((p.pitch ?? 0) * Math.PI) / 180, ((p.yaw ?? 0) * Math.PI) / 180, ((p.roll ?? 0) * Math.PI) / 180, 'YXZ');
    m.scale.setScalar(p.scale ?? 1);
  }

  get isRig(): boolean {
    return this.source.kind === 'rig';
  }

  get visible(): boolean {
    return this.mesh.visible;
  }

  set visible(v: boolean) {
    this.mesh.visible = v;
  }

  get opacity(): number {
    return (this.mesh.material as THREE.Material).opacity;
  }

  set opacity(v: number) {
    (this.mesh.material as THREE.Material).opacity = v;
  }

  /** Distance from a point to the nearest point of the card, metres. */
  distanceTo(p: THREE.Vector3): number {
    const [ax, ay] = this.source.anchor ?? DEFAULT_ANCHOR;
    const w = this.source.w / 100;
    const h = this.source.h / 100;
    const local = this.mesh.worldToLocal(p.clone());
    const cx = Math.max(-ax * w, Math.min((1 - ax) * w, local.x));
    const cy = Math.max(-(1 - ay) * h, Math.min(ay * h, local.y));
    return this.mesh.localToWorld(new THREE.Vector3(cx, cy, 0)).distanceTo(p);
  }

  maxPx(maxPxScale: number): number {
    return Math.round((this.opts.maxPx ?? (this.isRig ? 3072 : 4096)) * maxPxScale);
  }

  /** Bytes of this card's texture at a density, mipmaps included. */
  bytesAt(ppc: number, maxPxScale: number): number {
    const [w, h] = bakedSize(this.source, ppc, this.maxPx(maxPxScale));
    return w * h * 4 * (4 / 3);
  }

  /** Redraw the card at `ppc` pixels per centimetre. Rigs redraw whenever tick or params change. */
  draw(ppc: number, tick: Tick, maxPxScale = 1): boolean {
    const maxPx = this.maxPx(maxPxScale);
    if (this.source.kind === 'art') {
      const key = `${ppc}:${maxPx}`;
      if (key === this.lastKey) return false;
      this.lastKey = key;
      this.ppc = bakeArt(this.source, ppc, maxPx, this.canvas, this.flip).ppc;
    } else {
      if (!this.params) {
        warnOnce(`noparams:${this.mesh.name}`, 'world', 'rig card drawn without params; using rest params', {card: this.mesh.name});
        this.params = this.source.params;
      }
      // Within one exposure the params and tick repeat, so the previous drawing still stands.
      const key = `${ppc}:${maxPx}:${this.flip}:${tick.hold}:${tick.t}:${JSON.stringify(this.params)}`;
      if (key === this.lastKey) return false;
      this.lastKey = key;
      this.ppc = bakeRig(this.source, this.params as object, tick, ppc, {maxPx, canvas: this.canvas, flip: this.flip, seed: this.mesh.name}).ppc;
    }
    // A canvas resize needs a fresh GPU texture; dispose drops the old storage.
    if (this.texture.image !== this.canvas || this.texture.userData.w !== this.canvas.width || this.texture.userData.h !== this.canvas.height) {
      this.texture.dispose();
      this.texture.userData.w = this.canvas.width;
      this.texture.userData.h = this.canvas.height;
    }
    this.texture.needsUpdate = true;
    return true;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
    this.mesh.customDepthMaterial?.dispose();
    this.texture.dispose();
    // Release the pixel buffer now rather than when the canvas is collected.
    this.canvas.width = this.canvas.height = 0;
  }
}

export interface WorldOpts {
  width: number;
  height: number;
  /** The scene this world draws, for messages and logs. */
  sceneId: string;
  /** 'preview': half texture density, no supersampling, smaller shadow map. 'draft': three
   * quarters of the density, no supersampling, the final shadow map. */
  quality: Quality;
  /** Pixel ratio of the render (supersampling of the output image). */
  ssaa?: number;
  shadowMapSize?: number;
}

export class World implements WorldLike {
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly sun: THREE.DirectionalLight;
  readonly renderer: THREE.WebGLRenderer;
  readonly cards: Card[] = [];
  readonly width: number;
  readonly height: number;
  readonly quality: Quality;
  readonly sceneId: string;
  /** Static card uploads so far; a frame drawn after an upload cannot reuse the previous pixels. */
  generation = 0;
  private readonly seq = ++worldSeq;
  private readonly canvas: HTMLCanvasElement;
  private readonly sunDir: THREE.Vector3;
  /** Colour a shadowed card is multiplied by (linear); shared by every lit card material of this world. */
  private readonly shadowTint: TintUniform;
  private readonly maxPxScale: number;
  private prepared = false;
  private lost = false;
  private disposed = false;
  private needed: Card[] = [];
  private readonly onLost = () => {
    this.lost = true;
    log('error', 'world', 'WebGL context lost', {sceneId: this.sceneId});
  };

  constructor(canvas: HTMLCanvasElement, o: WorldOpts) {
    this.width = o.width;
    this.height = o.height;
    this.quality = o.quality;
    this.sceneId = o.sceneId;
    this.canvas = canvas;
    this.maxPxScale = MAX_PX_SCALE[o.quality];
    const L = look();
    try {
      this.renderer = new THREE.WebGLRenderer({canvas, antialias: true, alpha: false, preserveDrawingBuffer: true, powerPreference: 'high-performance'});
    } catch (e) {
      log('error', 'world', 'WebGL renderer could not be created', {sceneId: o.sceneId, width: o.width, height: o.height}, e);
      throw new Error(webglMissing(o.sceneId));
    }
    canvas.addEventListener('webglcontextlost', this.onLost);
    const r = this.renderer;
    r.setPixelRatio(o.ssaa ?? 1);
    r.setSize(o.width, o.height, false);
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.toneMapping = THREE.NoToneMapping;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap;
    r.setClearColor(L.backdrop);
    const gl = r.getContext();
    log('info', 'world', 'renderer ready', {
      sceneId: o.sceneId,
      size: `${o.width}x${o.height}`,
      ssaa: o.ssaa ?? 1,
      quality: this.quality,
      samples: gl.getParameter(gl.SAMPLES),
      maxTexture: r.capabilities.maxTextureSize,
      gpu: (() => {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'unknown';
      })(),
    });

    this.camera = new THREE.PerspectiveCamera(35, o.width / o.height, 0.1, 800);
    this.sun = new THREE.DirectionalLight('#ffffff', 1);
    this.sun.castShadow = true;
    const size = o.shadowMapSize ?? SHADOW_MAP[o.quality];
    this.sun.shadow.mapSize.set(size, size);
    this.sun.shadow.radius = L.sun.radius;
    this.sun.shadow.bias = -0.0006;
    this.sun.shadow.normalBias = 0.012;
    this.sunDir = new THREE.Vector3(...L.sun.direction).normalize();
    this.shadowTint = {value: new THREE.Color(L.sun.tint)};
    this.scene.add(this.sun, this.sun.target);

    live.add(this);
    if (live.size > MAX_LIVE_STAGES) log('warn', 'world', 'more story stages alive than the texture budget is split for', {sceneId: o.sceneId, live: live.size, limit: MAX_LIVE_STAGES});
  }

  /** Stand a piece of art (or a rig) in the world. */
  add(source: Asset, opts: CardOpts): Card {
    const card = new Card(source, opts, this.shadowTint);
    card.texture.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    this.cards.push(card);
    this.scene.add(card.mesh);
    if (this.prepared && !card.isRig) warnOnce(`late-card:${this.seq}`, 'world', 'card added after the stage was prepared; it is drawn at the lowest density', {sceneId: this.sceneId, card: card.name});
    return card;
  }

  /** Distance fog: cards blend toward `color` between `near` and `far` metres from the camera. Defaults to the look's fog. */
  fog(color?: string, near?: number, far?: number): void {
    const f = look().fog;
    const c = color ?? f.color;
    this.scene.fog = new THREE.Fog(c, near ?? f.near, far ?? f.far);
    this.renderer.setClearColor(c);
  }

  background(color: string): void {
    this.renderer.setClearColor(color);
  }

  /** Change the sun for this set. `dir` is the direction light travels. Anything left out takes the look's sun. */
  light(o: {dir?: Vec3; shadowTint?: string; radius?: number} = {}): void {
    const s = look().sun;
    this.sunDir.set(...(o.dir ?? s.direction)).normalize();
    this.shadowTint.value.set(o.shadowTint ?? s.tint);
    this.sun.shadow.radius = o.radius ?? s.radius;
  }

  private applyCam(cam: Cam): void {
    const c = this.camera;
    c.fov = cam.fov;
    c.position.set(...cam.pos);
    c.up.set(0, 1, 0);
    c.lookAt(...cam.look);
    if (cam.roll) c.rotateZ((cam.roll * Math.PI) / 180);
    c.updateProjectionMatrix();
    c.updateMatrixWorld(true);
  }

  private viewFrustum(): THREE.Frustum {
    return new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse));
  }

  /** Pixels per centimetre a card needs so it stays sharp from this camera. */
  private needPpc(card: Card, focalPx: number): number {
    const d = Math.max(0.25, card.distanceTo(this.camera.position));
    return (focalPx / d / 100) * SUPERSAMPLE[this.quality] * DENSITY[this.quality] * card.mesh.scale.x;
  }

  private focalPx(cam: Cam): number {
    return this.height / 2 / Math.tan((cam.fov * Math.PI) / 360);
  }

  private staticCards(): Card[] {
    return this.cards.filter((c) => !c.isRig);
  }

  /**
   * Fix every static card's density: the smallest ladder step that covers the largest scale the
   * card reaches on screen over `cams`, then lower steps until the textures fit the budget. The
   * caller may move cards between the cameras it yields (props that travel). Draws nothing.
   */
  prepare(cams: Iterable<Cam>): void {
    const t0 = performance.now();
    const need = new Map<Card, number>();
    const statics = this.staticCards();
    let samples = 0;
    for (const cam of cams) {
      samples++;
      this.applyCam(cam);
      this.scene.updateMatrixWorld(true);
      const focalPx = this.focalPx(cam);
      const frustum = this.viewFrustum();
      for (const card of statics) {
        // Visibility is ignored: a card hidden at every sample may still show between them.
        if (!frustum.intersectsObject(card.mesh)) continue;
        need.set(card, Math.max(need.get(card) ?? 0, this.needPpc(card, focalPx)));
      }
    }
    const top = PPC_LADDER.length - 1;
    const step = new Map<Card, number>();
    for (const card of statics) {
      const want = need.get(card);
      const i = want === undefined ? 0 : PPC_LADDER.findIndex((v) => v >= want);
      step.set(card, i < 0 ? top : i);
    }
    const bytesOf = () => statics.reduce((sum, c) => sum + c.bytesAt(PPC_LADDER[step.get(c) ?? 0], this.maxPxScale), 0);
    const budget = PAGE_BUDGET[this.quality] / MAX_LIVE_STAGES;
    const before = bytesOf();
    let bytes = before;
    let lowered = 0;
    while (bytes > budget && statics.some((c) => (step.get(c) ?? 0) > 0)) {
      for (const c of statics) step.set(c, Math.max(0, (step.get(c) ?? 0) - 1));
      lowered++;
      bytes = bytesOf();
    }
    if (lowered) log('warn', 'world', 'texture budget exceeded; density reduced', {sceneId: this.sceneId, bytesBefore: Math.round(before), bytesAfter: Math.round(bytes), steps: lowered, budget});
    for (const card of statics) {
      const density = PPC_LADDER[step.get(card) ?? 0];
      if (density !== card.density) card.drawn = false;
      card.density = density;
    }
    if (statics.length > SET_CARD_LIMIT) log('warn', 'world', 'set over budget', {sceneId: this.sceneId, cards: statics.length, limit: SET_CARD_LIMIT});
    this.prepared = true;
    log('info', 'world', 'static cards planned', {sceneId: this.sceneId, cards: statics.length, seen: need.size, samples, textureMB: Math.round(bytes / 1048576), ms: Math.round(performance.now() - t0)});
  }

  /** Fit the shadow map around what the camera is looking at, snapped to texels so edges do not crawl. */
  private fitSun(cam: Cam, span?: number): void {
    const target = new THREE.Vector3(...cam.look);
    const dist = target.distanceTo(new THREE.Vector3(...cam.pos));
    const viewW = 2 * dist * Math.tan((cam.fov * Math.PI) / 360) * (this.width / this.height);
    const half = span ?? Math.max(5, Math.min(45, viewW * 0.9));
    const s = this.sun.shadow;
    const texel = (2 * half) / s.mapSize.x;
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, -1), this.sunDir);
    const inv = q.clone().invert();
    const local = target.clone().applyQuaternion(inv);
    local.x = Math.round(local.x / texel) * texel;
    local.y = Math.round(local.y / texel) * texel;
    const snapped = local.applyQuaternion(q);
    this.sun.target.position.copy(snapped);
    this.sun.position.copy(snapped).addScaledVector(this.sunDir, -90);
    const oc = s.camera as THREE.OrthographicCamera;
    oc.left = -half;
    oc.right = half;
    oc.top = half;
    oc.bottom = -half;
    oc.near = 1;
    oc.far = 220;
    oc.updateProjectionMatrix();
    this.sun.target.updateMatrixWorld();
    this.sun.updateMatrixWorld();
  }

  /** The frustum of the sun's shadow camera as `fitSun` places it for this camera. */
  private sunFrustum(cam: Cam, span?: number): THREE.Frustum {
    this.fitSun(cam, span);
    this.sun.shadow.updateMatrices(this.sun);
    return this.sun.shadow.getFrustum();
  }

  private assertUsable(): void {
    if (this.disposed) throw new Error(`Story scene ${this.sceneId}: the story stage was disposed and cannot draw.`);
    if (this.lost) throw new Error(webglMissing(this.sceneId));
  }

  /**
   * Draw the static cards this frame can see and that are not drawn yet, stopping once `budgetMs`
   * of drawing is used (at least one card per call, so work always advances). Returns false while
   * cards this frame needs are still undrawn. Cards must already be placed for the frame.
   */
  ensure(cam: Cam, tick: Tick, budgetMs: number, o: {shadowSpan?: number} = {}): boolean {
    this.assertUsable();
    if (!this.prepared) {
      warnOnce(`unprepared:${this.seq}`, 'world', 'frame drawn before the stage was prepared; preparing from this camera only', {sceneId: this.sceneId});
      this.prepare([cam]);
    }
    const t0 = performance.now();
    this.applyCam(cam);
    this.scene.updateMatrixWorld(true);
    const view = this.viewFrustum();
    let sun: THREE.Frustum | null = null;
    const needed: Card[] = [];
    for (const card of this.cards) {
      if (card.isRig || !card.visible) continue;
      if (view.intersectsObject(card.mesh)) needed.push(card);
      else if (card.mesh.castShadow && (sun ??= this.sunFrustum(cam, o.shadowSpan)).intersectsObject(card.mesh)) needed.push(card);
    }
    this.needed = needed;
    let drew = 0;
    for (const card of needed) {
      if (card.drawn) continue;
      if (drew > 0 && performance.now() - t0 >= budgetMs) {
        log('debug', 'world', 'card drawing paused for this animation frame', {sceneId: this.sceneId, frame: tick.frame, drew, left: needed.filter((c) => !c.drawn).length});
        return false;
      }
      card.draw(card.density, tick, this.maxPxScale);
      card.drawn = true;
      this.generation++;
      drew++;
    }
    if (drew) log('info', 'world', 'cards drawn', {sceneId: this.sceneId, frame: tick.frame, cards: drew, ms: Math.round(performance.now() - t0)});
    return true;
  }

  progress(): {done: number; total: number} {
    return {done: this.needed.filter((c) => c.drawn).length, total: this.needed.length};
  }

  /**
   * Redraw the rig cards this frame shows, at the density this camera needs. A rig that neither
   * the camera nor the sun's shadow camera can see leaves no mark on the frame, so it keeps the
   * drawing it has until it is seen again. Returns the cards redrawn. The camera must be applied.
   */
  private drawRigs(cam: Cam, tick: Tick, o: {shadowSpan?: number} = {}): Card[] {
    const focalPx = this.focalPx(cam);
    const view = this.viewFrustum();
    let sun: THREE.Frustum | null = null;
    const redrawn: Card[] = [];
    for (const card of this.cards) {
      if (!card.isRig || !card.mesh.visible) continue;
      if (!view.intersectsObject(card.mesh) && !(card.mesh.castShadow && (sun ??= this.sunFrustum(cam, o.shadowSpan)).intersectsObject(card.mesh))) continue;
      const want = this.needPpc(card, focalPx);
      const ppc = PPC_LADDER.find((v) => v >= want) ?? PPC_LADDER[PPC_LADDER.length - 1];
      if (card.draw(ppc, tick, this.maxPxScale)) redrawn.push(card);
    }
    return redrawn;
  }

  /** Render one frame: missing static cards are drawn, rigs redrawn at the density this camera needs. */
  render(cam: Cam, tick: Tick, o: {shadowSpan?: number} = {}): void {
    this.ensure(cam, tick, Infinity, o);
    this.drawRigs(cam, tick, o);
    this.fitSun(cam, o.shadowSpan);
    const dx = cam.look[0] - cam.pos[0];
    const dy = cam.look[1] - cam.pos[1];
    const dz = cam.look[2] - cam.pos[2];
    const turn = (Math.acos(Math.max(-1, Math.min(1, -dz / (Math.hypot(dx, dy, dz) || 1)))) * 180) / Math.PI;
    if (turn > MAX_TURN_DEG) warnOnce(`turn:${this.seq}`, 'world', 'camera turned past 30 degrees', {sceneId: this.sceneId, t: tick.t, degrees: Math.round(turn)});
    try {
      this.renderer.render(this.scene, this.camera);
    } catch (e) {
      log('error', 'world', 'render failed', {sceneId: this.sceneId, frame: tick.frame}, e);
      throw e;
    }
  }

  /** Free every texture, geometry, material and the GL context. The world cannot draw afterwards. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    live.delete(this);
    this.canvas.removeEventListener('webglcontextlost', this.onLost);
    for (const card of this.cards) card.dispose();
    this.sun.shadow.dispose();
    this.scene.clear();
    this.renderer.renderLists.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    log('info', 'world', 'world disposed', {sceneId: this.sceneId, cards: this.cards.length, live: live.size});
  }
}
