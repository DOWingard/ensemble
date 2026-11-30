// Hit testing against the live Remotion composition: which scene components are under a point or
// inside a drawn region. The answer goes into the comment reference so the agent can find the
// exact JSX (component chain innermost → scene component, text, bbox, props) without guessing.
//
// It reads React's internal fiber pointer on DOM nodes (`__reactFiber$…`). That is not public API,
// so every step is defensive: a missing fiber, an unexpected shape or a thrown getter yields fewer
// hits, never an exception.
import * as Remotion from 'remotion';
import {ProjectVideo, SceneCard, SceneClip, SceneErrorBoundary, SceneSlot} from '../runtime/composition';
import {SceneProvider} from '../runtime/scene';
import type {Hit, Rect} from '../shared/types';
import {clog} from './log';

/** Class name of the scaled composition element inside @remotion/player. */
export const PLAYER_COMPOSITION_CLASS = '__remotion-player';

const MAX_POINT_HITS = 6;
const MAX_REGION_HITS = 8;
const MAX_TEXT = 80;
const MAX_PROP_STRING = 60;
const MAX_PROPS = 8;
/** Elements fainter than this are not visible in the frame (not yet faded in, premounted…). */
const MIN_OPACITY = 0.05;

// ---------------------------------------------------------------- geometry

export type CompositionGeometry = {
  el: HTMLElement;
  /** Bounding rect of the scaled composition in client px. */
  rect: DOMRect;
  width: number;
  height: number;
  /** client px per composition px. */
  scale: number;
  toComp(clientX: number, clientY: number): {x: number; y: number};
  toClient(x: number, y: number): {x: number; y: number};
  rectToComp(r: DOMRect): Rect;
};

/** The composition element inside a Player container (PlayerRef.getContainerNode()). */
export const findCompositionElement = (container: HTMLElement | null | undefined): HTMLElement | null =>
  container?.querySelector<HTMLElement>(`.${PLAYER_COMPOSITION_CLASS}`) ?? null;

/** Coordinate mapping for the composition element; accounts for the Player's scale and letterbox. */
export const compositionGeometry = (el: HTMLElement): CompositionGeometry | null => {
  const rect = el.getBoundingClientRect();
  // offsetWidth/Height are the untransformed layout size, i.e. the composition size.
  const width = el.offsetWidth;
  const height = el.offsetHeight;
  if (!width || !height || !rect.width || !rect.height) return null;
  const scale = rect.width / width;
  return {
    el,
    rect,
    width,
    height,
    scale,
    toComp: (cx, cy) => ({x: (cx - rect.left) / scale, y: (cy - rect.top) / scale}),
    toClient: (x, y) => ({x: rect.left + x * scale, y: rect.top + y * scale}),
    rectToComp: (r) => ({
      x: Math.round((r.left - rect.left) / scale),
      y: Math.round((r.top - rect.top) / scale),
      w: Math.round(r.width / scale),
      h: Math.round(r.height / scale),
    }),
  };
};

/** Ray-casting point-in-polygon (composition px). */
export const pointInPolygon = (x: number, y: number, poly: [number, number][]) => {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};

/** Shoelace area (absolute) of a polygon. */
export const polygonArea = (poly: [number, number][]) => {
  let a = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) a += (poly[j][0] + poly[i][0]) * (poly[j][1] - poly[i][1]);
  return Math.abs(a / 2);
};

export const polygonBBox = (poly: [number, number][]): Rect => {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of poly) {
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
  }
  return {x: Math.round(x0), y: Math.round(y0), w: Math.round(x1 - x0), h: Math.round(y1 - y0)};
};

// ---------------------------------------------------------------- fibers

type Fiber = {
  tag: number;
  type: unknown;
  return: Fiber | null;
  stateNode: unknown;
  memoizedProps: unknown;
};

// React work tags (stable across React 16–19).
const FUNCTION = 0, CLASS = 1, HOST = 5, FORWARD_REF = 11, MEMO = 14, SIMPLE_MEMO = 15, HOST_HOISTABLE = 26, HOST_SINGLETON = 27;
const isHostTag = (tag: number) => tag === HOST || tag === HOST_HOISTABLE || tag === HOST_SINGLETON;

const fiberKeyCache = new WeakMap<object, string | null>();
const fiberOf = (el: Element): Fiber | null => {
  try {
    // The key suffix is random per React root but identical for all nodes of a root.
    let key = fiberKeyCache.get(el.ownerDocument);
    if (!key || !(key in el)) {
      key = Object.keys(el).find((k) => k.startsWith('__reactFiber$')) ?? null;
      if (key) fiberKeyCache.set(el.ownerDocument, key);
    }
    if (!key) return null;
    const f = (el as unknown as Record<string, unknown>)[key];
    return f && typeof f === 'object' ? (f as Fiber) : null;
  } catch {
    return null;
  }
};

type Named = {displayName?: unknown; name?: unknown; render?: Named; type?: Named};
const nameOfType = (t: Named | undefined | null): string => {
  if (!t) return '';
  if (typeof t.displayName === 'string' && t.displayName) return t.displayName;
  const fn: unknown = t;
  if (typeof fn === 'function' && typeof fn.name === 'string') return fn.name;
  return '';
};
const componentName = (f: Fiber): string => {
  const t = f.type as Named | null;
  switch (f.tag) {
    case FUNCTION:
    case CLASS:
    case SIMPLE_MEMO:
      return nameOfType(t);
    case FORWARD_REF:
      return nameOfType(t) || nameOfType(t?.render);
    case MEMO:
      return nameOfType(t) || nameOfType(t?.type) || nameOfType(t?.type?.render);
    default:
      return '';
  }
};

// Components that are plumbing rather than content: Remotion primitives and their internal
// wrappers, the studio scene runtime, the channel canvas Frame, and the preview compositions.
const INTERNAL_NAMES = new Set<string>([
  // studio runtime + viewer compositions
  'SceneProvider', 'SceneSlot', 'SceneErrorBoundary', 'SceneCard', 'SceneClip', 'FadeShell', 'ProjectVideo', 'ViewerVideo', 'Frame', 'SceneShell', 'Scenes',
  // remotion public components
  'AbsoluteFill', 'Sequence', 'Series', 'Freeze', 'Loop', 'Img', 'IFrame', 'Audio', 'Video', 'OffthreadVideo', 'Html5Audio', 'Html5Video',
  'AnimatedImage', 'CanvasImage', 'HtmlInCanvas', 'Solid', 'Still', 'Composition', 'Folder', 'Artifact', 'Interactive', 'Experimental',
  // remotion internals observed in 4.0.x
  'AbsoluteFillElement', 'AbsoluteFillElementRefForwarding', 'AbsoluteFillInner', 'AbsoluteFillWithTiming',
  'AnimatedImageComponent', 'AnimatedImageContent', 'AnimatedImageInner', 'AnimatedImageWithIntrinsicDuration',
  'AudioForDevelopmentForwardRefFunction', 'AudioForPreview', 'AudioForPreviewContent', 'AudioForPreviewRefForwardingFunction',
  'AudioForRendering', 'AudioForRenderingRefForwardingFunction', 'AudioRefForwardingFunction', 'MemoAudioForRendering',
  'CanvasImageContent', 'CanvasImageInner', 'CanvasImageWithPrivateProps', 'CanvasRefForwardingFunction', 'Canvas',
  'ComponentWrappedInSequence', 'HtmlInCanvasContent', 'HtmlInCanvasContentForRendering', 'HtmlInCanvasFallback', 'HtmlInCanvasInner', 'HtmlInCanvasWrapped',
  'IFrameRefForwarding', 'ImgContent', 'ImgInner', 'ImgWithPreview', 'NativeImgInner', 'InnerOffthreadVideo', 'OffthreadVideoForRendering',
  'PremountedPostmountedSequence', 'PremountedPostmountedSequenceRefForwardingFunction', 'PremountedSequenceContent',
  'PremountedSequenceContentRefForwardingFunction', 'RegularSequence', 'RegularSequenceContent', 'RegularSequenceContentRefForwardingFunction',
  'RegularSequenceRefForwardingFunction', 'SequenceActivityBoundary', 'SequenceActivityContent', 'SequenceContent', 'SequenceFrameCommit',
  'SequenceInner', 'SequenceRefForwardingFunction', 'SequenceWithoutFrom', 'SequenceWithoutSchema', 'SequenceWithoutSchemaWithRef',
  'SuspendSequenceActivity', 'SeriesInner', 'SeriesSequence', 'SeriesSequenceInner', 'SolidInner', 'SolidOuter', 'Clipper', 'Loading',
  'LegacyWrapped', 'Wrapped', 'Track', 'TrackWithoutSchema', 'VideoForDevelopmentRefForwardingFunction', 'VideoForPreview', 'VideoForPreviewContent',
  'VideoForPreviewRefForwardingFunction', 'VideoForRendering', 'VideoForRenderingForwardFunction', 'VideoForwardingFunction',
]);
const INTERNAL_PATTERN = /(RefForwarding|ForwardRef|ForwardingFunction|ForwardFunction|Provider)$/;

const INTERNAL_TYPES = new Set<unknown>([SceneProvider, SceneSlot, SceneErrorBoundary, SceneCard, SceneClip, ProjectVideo]);
for (const v of Object.values(Remotion)) if (typeof v === 'function' || (v && typeof v === 'object' && '$$typeof' in v)) INTERNAL_TYPES.add(v);

/** Register additional plumbing components (e.g. the Viewer's own composition wrapper). */
export const registerInternalComponent = (type: unknown, name?: string) => {
  INTERNAL_TYPES.add(type);
  if (name) INTERNAL_NAMES.add(name);
};

// Roots of hit-testable trees other than scenes (a promo asset's own component tree).
const CHAIN_ROOTS = new Set<unknown>();
/** Marks `type` as the top of a hit-testable tree; hits under it carry no scene id. */
export const registerChainRoot = (type: unknown) => {
  CHAIN_ROOTS.add(type);
  INTERNAL_TYPES.add(type);
};

const isContentName = (name: string) => /^[A-Z][\w$]*$/.test(name) && !INTERNAL_NAMES.has(name) && !INTERNAL_PATTERN.test(name);

type Chain = {
  sceneId: string | null;
  components: string[];
  /** The innermost named content component (props source). */
  inner: Fiber;
  /** Root DOM element of the innermost component on the path to the element. */
  innerRoot: Element;
};

/** Component chain from a DOM element up to the scene component, or null outside a scene. */
const chainFor = (el: Element): Chain | null => {
  const start = fiberOf(el);
  if (!start) return null;
  const components: string[] = [];
  let inner: Fiber | null = null;
  let innerRoot: Element = el;
  let lastHost: Element = el;
  let depth = 0;
  for (let f: Fiber | null = start; f && depth < 400; f = f.return, depth++) {
    if (isHostTag(f.tag)) {
      if (!inner && f.stateNode instanceof Element) lastHost = f.stateNode;
      continue;
    }
    if (f.type === SceneProvider || (f.tag === FUNCTION && nameOfType(f.type as Named) === 'SceneProvider')) {
      if (!components.length || !inner) return null;
      const props = f.memoizedProps as {id?: unknown} | null;
      return {sceneId: typeof props?.id === 'string' ? props.id : null, components, inner, innerRoot};
    }
    if (CHAIN_ROOTS.has(f.type)) {
      if (!components.length || !inner) return null;
      return {sceneId: null, components, inner, innerRoot};
    }
    const name = componentName(f);
    if (!name || INTERNAL_TYPES.has(f.type) || !isContentName(name)) continue;
    if (components[components.length - 1] === name) continue; // memo wrapper + inner function
    components.push(name);
    if (!inner) {
      inner = f;
      innerRoot = lastHost;
    }
  }
  return null; // never reached a SceneProvider: canvas, fade overlay, error card…
};

const primitiveProps = (f: Fiber): Hit['props'] | undefined => {
  const raw = f.memoizedProps;
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, string | number | boolean> = {};
  let n = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (n >= MAX_PROPS) break;
    if (k === 'key' || k === 'ref' || k.startsWith('_')) continue;
    let val: unknown = v;
    if (k === 'children') {
      if (Array.isArray(v) && v.every((c) => typeof c === 'string' || typeof c === 'number')) val = v.join('');
      else if (typeof v !== 'string' && typeof v !== 'number') continue;
    } else if (Array.isArray(v) && v.length && v.every((c) => typeof c === 'string' || typeof c === 'number')) {
      // e.g. Tex `terms`: the source of what is on screen, more useful than the rendered glyphs.
      val = v.join(' ');
    }
    if (typeof val === 'string') out[k] = val.length > MAX_PROP_STRING ? `${val.slice(0, MAX_PROP_STRING - 1)}…` : val;
    else if (typeof val === 'number' && Number.isFinite(val)) out[k] = Math.round(val * 1000) / 1000;
    else if (typeof val === 'boolean') out[k] = val;
    else continue;
    n++;
  }
  return n ? out : undefined;
};

/** Visible text under `el`; <style>/<script> contents (e.g. Tex's per-term fade CSS) are not text. */
const textOf = (el: Element) => {
  let raw = '';
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest('style,script') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let n = walker.nextNode(); n && raw.length < MAX_TEXT * 4; n = walker.nextNode()) raw += n.nodeValue ?? '';
  const t = raw.replace(/\s+/g, ' ').trim();
  if (!t) return undefined;
  return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT - 1)}…` : t;
};

/** Effective opacity/visibility up to the composition root, memoised per call. */
const makeVisibility = (root: Element) => {
  const cache = new Map<Element, number>();
  const opacity = (el: Element | null): number => {
    if (!el || el === root) return 1;
    const hit = cache.get(el);
    if (hit !== undefined) return hit;
    let own = 1;
    try {
      const cs = getComputedStyle(el);
      if (cs.display === 'none') own = 0;
      else own = parseFloat(cs.opacity || '1');
      if (Number.isNaN(own)) own = 1;
    } catch {
      own = 1;
    }
    const v = own === 0 ? 0 : own * opacity(el.parentElement);
    cache.set(el, v);
    return v;
  };
  return (el: Element) => {
    try {
      if (getComputedStyle(el).visibility === 'hidden') return false;
    } catch {
      /* treat as visible */
    }
    return opacity(el) >= MIN_OPACITY;
  };
};

const toHit = (el: Element, chain: Chain, geo: CompositionGeometry): Hit => {
  // For a component inside the scene, describe the component instance (its root element: whole
  // text block, whole node); for an element owned directly by the scene, the element itself.
  const describe = chain.components.length > 1 ? chain.innerRoot : el;
  const hit: Hit = {components: chain.components, tag: el.tagName.toLowerCase(), bbox: geo.rectToComp(describe.getBoundingClientRect())};
  const text = textOf(describe) ?? textOf(el);
  if (text) hit.text = text;
  const props = primitiveProps(chain.inner);
  if (props) hit.props = props;
  return hit;
};

// ---------------------------------------------------------------- queries

const transparent = (color: string) => color === 'transparent' || /rgba\([^)]*,\s*0\)$/.test(color);

/** True for a large pure layout box: a full-frame wrapper div, a full-canvas svg/g container.
 * elementsFromPoint returns such elements wherever their box reaches, so they would hide what is
 * actually drawn under the pointer (a headline below a transparent overlay wrapper). Small boxes
 * stay hits: a caption line or a label group is what the user pointed at. */
const paintsNothing = (el: Element, geo: CompositionGeometry) => {
  const r = el.getBoundingClientRect();
  if (r.width * r.height < 0.25 * geo.rect.width * geo.rect.height) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === 'svg' || tag === 'g') return true;
  if (!(el instanceof HTMLElement) || tag === 'img' || tag === 'canvas' || tag === 'video') return false;
  for (const n of el.childNodes) if (n.nodeType === Node.TEXT_NODE && n.nodeValue?.trim()) return false;
  try {
    const cs = getComputedStyle(el);
    if (!transparent(cs.backgroundColor) || cs.backgroundImage !== 'none' || cs.boxShadow !== 'none') return false;
    const border = ['Top', 'Right', 'Bottom', 'Left'].some((side) => {
      const w = parseFloat(cs.getPropertyValue(`border-${side.toLowerCase()}-width`) || '0');
      return w > 0 && cs.getPropertyValue(`border-${side.toLowerCase()}-style`) !== 'none' && !transparent(cs.getPropertyValue(`border-${side.toLowerCase()}-color`));
    });
    return !border;
  } catch {
    return false;
  }
};

/**
 * Scene components under a composition point (composition px), topmost first, deduped by
 * component chain. `sceneId` restricts hits to that scene (a premounted neighbour may be in the
 * DOM too).
 */
export const hitsAtPoint = (compEl: HTMLElement, x: number, y: number, sceneId?: string): Hit[] => {
  const t0 = performance.now();
  try {
    const geo = compositionGeometry(compEl);
    if (!geo) {
      clog('warn', 'hittest', 'composition element has no size; no hits', {x, y});
      return [];
    }
    const c = geo.toClient(x, y);
    const visible = makeVisibility(compEl);
    const out: Hit[] = [];
    const seen = new Set<string>();
    let fiberless = 0;
    for (const el of document.elementsFromPoint(c.x, c.y)) {
      if (out.length >= MAX_POINT_HITS) break;
      if (el === compEl || !compEl.contains(el)) continue;
      if (paintsNothing(el, geo) || !visible(el)) continue;
      const chain = chainFor(el);
      if (!chain) {
        if (!fiberOf(el)) fiberless++;
        continue;
      }
      if (sceneId && chain.sceneId && chain.sceneId !== sceneId) continue;
      const key = chain.components.join('>');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(toHit(el, chain, geo));
    }
    // Keep z-order, but a scene-wide element (full-canvas svg, backdrop) says little about what
    // was clicked: list it after the specific hits.
    const big = (h: Hit) => h.bbox.w * h.bbox.h >= 0.5 * geo.width * geo.height;
    out.sort((a, b) => Number(big(a)) - Number(big(b)));
    clog('debug', 'hittest', 'point hits', {x: Math.round(x), y: Math.round(y), sceneId, hits: out.map((h) => h.components.join('<')), fiberless, ms: Math.round(performance.now() - t0)});
    return out;
  } catch (err) {
    clog('error', 'hittest', 'point hit test failed; sending comment without hits', {x, y, sceneId}, err);
    return [];
  }
};

/** Fraction of a 5×5 sample grid over `r` that lies inside the polygon. */
const insideFraction = (r: Rect, poly: [number, number][]) => {
  let inside = 0;
  for (let i = 0; i < 5; i++) {
    for (let j = 0; j < 5; j++) {
      if (pointInPolygon(r.x + ((i + 0.5) / 5) * r.w, r.y + ((j + 0.5) / 5) * r.h, poly)) inside++;
    }
  }
  return inside / 25;
};

/**
 * Scene components inside a polygon (composition px): elements whose centre is inside it or that
 * overlap it substantially. Ordered most-contained, then smallest first; deduped by chain.
 */
export const hitsInPolygon = (compEl: HTMLElement, polygon: [number, number][], sceneId?: string): Hit[] => {
  const t0 = performance.now();
  try {
    if (polygon.length < 3) return [];
    const geo = compositionGeometry(compEl);
    if (!geo) {
      clog('warn', 'hittest', 'composition element has no size; no hits', {points: polygon.length});
      return [];
    }
    const pb = polygonBBox(polygon);
    const visible = makeVisibility(compEl);
    type Candidate = {el: Element; chain: Chain; frac: number; area: number};
    const candidates: Candidate[] = [];
    const all = compEl.querySelectorAll('*');
    for (const el of all) {
      const r = geo.rectToComp(el.getBoundingClientRect());
      if (r.w <= 0 && r.h <= 0) continue;
      // Quick reject: no overlap with the polygon's bounding box.
      if (r.x > pb.x + pb.w || r.y > pb.y + pb.h || r.x + r.w < pb.x || r.y + r.h < pb.y) continue;
      const centreIn = pointInPolygon(r.x + r.w / 2, r.y + r.h / 2, polygon);
      const frac = insideFraction({x: r.x, y: r.y, w: Math.max(r.w, 1), h: Math.max(r.h, 1)}, polygon);
      if (!centreIn && frac < 0.5) continue;
      if (!visible(el)) continue;
      const chain = chainFor(el);
      if (!chain) continue;
      if (sceneId && chain.sceneId && chain.sceneId !== sceneId) continue;
      candidates.push({el, chain, frac: centreIn ? Math.max(frac, 0.5) : frac, area: Math.max(1, r.w * r.h)});
    }
    candidates.sort((a, b) => b.frac - a.frac || a.area - b.area);
    const out: Hit[] = [];
    const seen = new Set<string>();
    for (const c of candidates) {
      if (out.length >= MAX_REGION_HITS) break;
      const key = c.chain.components.join('>');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(toHit(c.el, c.chain, geo));
    }
    clog('debug', 'hittest', 'region hits', {points: polygon.length, bbox: pb, sceneId, scanned: all.length, candidates: candidates.length, hits: out.map((h) => h.components.join('<')), ms: Math.round(performance.now() - t0)});
    return out;
  } catch (err) {
    clog('error', 'hittest', 'region hit test failed; sending comment without hits', {points: polygon.length, sceneId}, err);
    return [];
  }
};
