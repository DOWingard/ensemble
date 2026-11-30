// Places: where scenes happen and the camera stands inside, defined once in the treatment
// (world.places). The server renders one constants file per place (shared/world/<id>.anchors.ts)
// from the treatment, so parallel act designers, the cast stage and every scene writer share one
// geometry and no agent can drift from it. One file per place, not one for all: a clip's cache
// hash covers the files its scene reaches, so editing one place re-renders only the scenes in it.
import fs from 'node:fs';
import path from 'node:path';
import {needsStackAttr} from '../../shared/sceneHeader';
import {DEFAULT_STACK, STACK_IDS, STACK_STAGING, isStackId, leadStack, type ChannelBrief, type CityParams, type Dimension, type Place, type PlaceExtent2D, type PlaceRect3D, type SceneDesign, type StackId, type Treatment} from '../../shared/types';
import {STORY_ASSET_ID_RE} from '../lintStory';
import {log} from '../log';
import {anchorsFile, placeFile, WORLD_DIR} from './closure';
import {placeReuse, type ReuseVerse} from './reuse';

// The place files are named where every stack's closure rule is: one definition for both.
export {anchorsFile, placeFile, WORLD_DIR};

export const PLACE_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
/**
 * What the id of a cast member or a place looks like on each stack, in words for a message and
 * as an example for a schema, and where its cast files are. On the story stack the id is also the
 * name of the asset's file and of the constant that file exports, so it is one camelCase word.
 */
export const ENTRY_ID: Record<StackId, {re: RegExp; hint: string; example: string; castFiles: string}> = {
  math: {re: PLACE_ID_RE, hint: 'kebab-case (lowercase letters, digits, dashes; starts with a letter)', example: 'kebab-case, e.g. "founder", "high-street"', castFiles: 'shared/cast/<id>.tsx'},
  story: {
    re: STORY_ASSET_ID_RE,
    hint: 'one word in camelCase (letters and digits, no dash; starts with a lowercase letter): on the story stack the id is also the name of the asset\'s file',
    example: 'one camelCase word without dashes, e.g. "maker", "oldWorkshop"',
    castFiles: 'shared/story/cast/<id>.ts, shared/story/art/<id>.ts',
  },
};
const ANCHOR_RE = /^[a-z][a-z0-9-]{0,31}$/;
/** How the anchors of a place are named on each stack. A story place's anchors are the marks of
 * its set, which scenes name in code, so each is one camelCase word. */
const ANCHOR_NAME: Record<StackId, {re: RegExp; hint: string}> = {
  math: {re: ANCHOR_RE, hint: 'kebab-case'},
  story: {re: STORY_ASSET_ID_RE, hint: 'one-word camelCase (a mark of the set, e.g. "door", "benchLeft")'},
};
/** What the director's schema says `reuse` means, for cast members and places alike. */
export const REUSE_NOTE =
  'Set only to take this entry from the Channelverse as it is: the id must be one the Channelverse section lists, of the same stack and kind. The studio then uses the Channelverse\'s description and, for a place, its extent and anchors (give an empty extent and no anchors). Omit for anything made new for this video.';
const CITY_PARAMS = ['seed', 'heights', 'block', 'street', 'clear'] as const;

/** Layer ids normalised the way the continuity audit groups objects ("Shops" ≈ "shop"). */
export const normLayerId = (id: string) => id.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/s$/, '');

const pascal = (id: string) => id.replace(/(^|-)([a-z0-9])/g, (_, __, ch: string) => ch.toUpperCase());
/** Exported constant of a place's anchors file: downtown-east → DOWNTOWN_EAST. */
export const placeConst = (id: string) => id.toUpperCase().replace(/-/g, '_');
/** Component the cast stage builds for a place: Downtown3D (3D) or ShopStreet (2D). */
export const placeComponent = (p: Pick<Place, 'id' | 'dimension'>) => `${pascal(p.id)}${p.dimension === '3d' ? '3D' : ''}`;
/** Component file of a place, relative to the project. */

export const placesOf = (t: Treatment | null | undefined): Place[] => t?.world.places ?? [];

// ---------- structured-output schema (director) ----------

const num = {type: 'number'} as const;
const RECT3D = {type: 'object', additionalProperties: false, required: ['x', 'z', 'w', 'd'], properties: {x: num, z: num, w: num, d: num}} as const;
export const PLACES_SCHEMA = {
  type: 'array',
  description:
    'Where scenes happen and the camera stands inside (typically 1–4): defined once so every designer and writer uses the same geometry. A backdrop seen once is not a place.',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'dimension', 'description', 'meaning', 'extent', 'anchors'],
    properties: {
      id: {type: 'string', pattern: PLACE_ID_RE.source, description: 'kebab-case, different from every cast id, e.g. "high-street".'},
      dimension: {type: 'string', enum: ['2d', '3d'], description: 'The medium of the scenes set here: 2d (world px) or 3d (metres).'},
      description: {type: 'string', description: 'What it looks like: layout, landmarks, scale.'},
      meaning: {type: 'string', description: 'What it stands for in the metaphor.'},
      extent: {
        type: 'object',
        additionalProperties: false,
        description: '2D: {x0, x1, groundY} in world px (x may run beyond 0–1920 for places the camera travels along). 3D: {x, z, w, d} ground rectangle in metres (centre x, z; w along x, d along z).',
        properties: {x0: num, x1: num, groundY: num, x: num, z: num, w: num, d: num},
      },
      anchors: {
        type: 'array',
        description: 'Named points scenes place things at: 2D [x, y] px, 3D [x, y, z] m (y up, ground 0). Ground points lie inside the extent ("shop-door", "main-street", "plaza-centre"); 3D camera viewpoints above the ground may lie outside it ("camera-wide").',
        items: {type: 'object', additionalProperties: false, required: ['name', 'at'], properties: {name: {type: 'string', pattern: ANCHOR_RE.source}, at: {type: 'array', items: num}}},
      },
      generator: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'params'],
        description: '3D places only, when the place is a generated city (the stack City3D over the extent). Omit for hand-built places.',
        properties: {
          name: {type: 'string', enum: ['City3D']},
          params: {
            type: 'object',
            additionalProperties: false,
            required: ['seed', 'heights'],
            properties: {
              seed: {type: 'string'},
              heights: {type: 'array', items: num, description: '[min, max] building height in metres, e.g. [9, 46].'},
              block: {...num, description: 'Block size in metres (default 22).'},
              street: {...num, description: 'Street width in metres (default 10).'},
              clear: {type: 'array', items: RECT3D, description: 'Rectangles kept free of buildings: the street or plaza where the action happens.'},
            },
          },
        },
      },
      reuse: {type: 'boolean', enum: [true], description: REUSE_NOTE},
    },
  },
} as const;

/**
 * The places schema for a channel that allows `stacks`: the default stack's own as it always was;
 * with another stack every place names the stack it is built for and the texts say what a place
 * of each stack is.
 */
export const placesSchema = (stacks: readonly StackId[]) => {
  if (!needsStackAttr(stacks)) return PLACES_SCHEMA;
  const many = stacks.length > 1;
  const idNote = stacks.map((id) => `${many ? `${id}: ` : ''}${ENTRY_ID[id].example}`).join('; ');
  const story = stacks.includes('story');
  const math = stacks.includes('math');
  const {generator, ...p} = PLACES_SCHEMA.items.properties;
  const storyNote = ' A story place is a set, always "3d": its extent is the ground rectangle {x, z, w, d} in metres and its anchors are the marks characters and props stand on ([x, y, z] metres, y 0 on the ground), each named with one camelCase word ("door", "benchLeft").';
  const anchors = p.anchors;
  return {
    ...PLACES_SCHEMA,
    items: {
      ...PLACES_SCHEMA.items,
      required: many ? [...PLACES_SCHEMA.items.required, 'stack'] : PLACES_SCHEMA.items.required,
      properties: {
        ...p,
        id: {type: 'string', pattern: '^[a-z][a-zA-Z0-9-]{0,31}$', description: `Different from every cast id, in the form of its stack (${idNote}).`},
        stack: {type: 'string', enum: [...stacks], description: 'The stack the place is built for: the stack of the scenes set in it.'},
        dimension: {...p.dimension, description: `${math ? p.dimension.description : 'The medium of the scenes set here.'}${story ? ' A story place is always "3d".' : ''}`},
        extent: {...p.extent, description: `${p.extent.description}${story ? storyNote : ''}`},
        // A mark is one word, an anchor of the default stack may carry dashes: the validator applies each stack's own form.
        ...(story ? {anchors: {...anchors, items: {...anchors.items, properties: {...anchors.items.properties, name: {type: 'string', pattern: '^[a-z][a-zA-Z0-9-]{0,31}$'}}}}} : {}),
        // Generated places exist on the default stack only.
        ...(math ? {generator: {...generator, description: `${generator.description}${story ? ' Never on a story place.' : ''}`}} : {}),
      },
    },
  } as const;
};

// ---------- validation ----------

type Report = (message: string, path: string) => void;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

const rect3d = (v: unknown): PlaceRect3D | null => (isObj(v) && fin(v.x) && fin(v.z) && fin(v.w) && fin(v.d) && v.w > 0 && v.d > 0 ? {x: v.x, z: v.z, w: v.w, d: v.d} : null);

const cityParams = (raw: unknown, base: string, error: Report): CityParams | null => {
  if (!isObj(raw)) {
    error('generator.params must be an object', `${base}/params`);
    return null;
  }
  const unknown = Object.keys(raw).filter((k) => !(CITY_PARAMS as readonly string[]).includes(k));
  if (unknown.length) error(`generator.params: unknown City3D parameter${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')} (allowed: ${CITY_PARAMS.join(', ')}; the area is the place's extent, lit/colour are state the scene passes)`, `${base}/params`);
  const h = raw.heights;
  const heights = Array.isArray(h) && h.length === 2 && fin(h[0]) && fin(h[1]) && h[0] > 0 && h[1] >= h[0] ? ([h[0], h[1]] as [number, number]) : null;
  if (!heights) error('generator.params.heights must be [min, max] metres with 0 < min ≤ max', `${base}/params/heights`);
  const seed = typeof raw.seed === 'number' ? String(raw.seed) : text(raw.seed);
  if (!seed) error('generator.params.seed must be a non-empty string', `${base}/params/seed`);
  const out: CityParams = {seed, heights: heights ?? [1, 1]};
  for (const k of ['block', 'street'] as const) {
    if (raw[k] === undefined) continue;
    if (fin(raw[k]) && (raw[k] as number) > 0) out[k] = raw[k] as number;
    else error(`generator.params.${k} must be a positive number of metres`, `${base}/params/${k}`);
  }
  if (raw.clear !== undefined) {
    const list = Array.isArray(raw.clear) ? raw.clear : [];
    const rects = list.map(rect3d);
    if (!Array.isArray(raw.clear) || rects.some((r) => !r)) error('generator.params.clear must be a list of {x, z, w, d} rectangles with positive w and d', `${base}/params/clear`);
    else out.clear = rects as PlaceRect3D[];
  }
  return unknown.length || !heights || !seed ? null : out;
};

/** Points higher than this above the ground are viewpoints (camera positions, rooftops seen from
 * outside) and may lie anywhere; ground points outside the extent are likely mistakes. */
const GROUND_MAX_Y = 0.5;

const insideExtent = (dim: Dimension, extent: PlaceExtent2D | PlaceRect3D, at: number[]): boolean => {
  if (dim === '2d') {
    const e = extent as PlaceExtent2D;
    return at[0] >= Math.min(e.x0, e.x1) && at[0] <= Math.max(e.x0, e.x1);
  }
  const e = extent as PlaceRect3D;
  return at[1] > GROUND_MAX_Y || (Math.abs(at[0] - e.x) <= e.w / 2 && Math.abs(at[2] - e.z) <= e.d / 2);
};

/**
 * Validates world.places (a list, empty when the video happens in no particular place). Errors:
 * not a list, ids (kebab-case, unique, disjoint from cast), non-finite extents and anchors, a
 * generator on a 2D place, unknown generator names or parameters. Warning: an anchor outside its
 * place's extent.
 */
export const validatePlaces = (raw: unknown, castIds: Set<string>, error: Report, warn: Report, opts: {channel?: Pick<ChannelBrief, 'type' | 'stacks'>; verse?: ReuseVerse | null} = {}): Place[] => {
  if (!Array.isArray(raw)) {
    error('world.places must be a list', '/world/places');
    return [];
  }
  const out: Place[] = [];
  const seen = new Set<string>();
  raw.forEach((o, i) => {
    const base = `/world/places/${i}`;
    if (!isObj(o)) {
      error(`place ${i + 1} is not an object`, base);
      return;
    }
    const id = text(o.id);
    const label = `place "${id || i + 1}"`;
    // The stack a place is built for: the one it names within the channel's, else the lead one.
    // Without a channel (a place outside any treatment) it is a place of the default stack.
    let stack: StackId = opts.channel ? leadStack(opts.channel.type) : DEFAULT_STACK;
    if (opts.channel && o.stack !== undefined && o.stack !== null) {
      if (!isStackId(o.stack)) error(`${label}: unknown stack "${text(o.stack) || String(o.stack)}" (known: ${STACK_IDS.join(', ')})`, `${base}/stack`);
      else if (!opts.channel.stacks.includes(o.stack)) error(`${label}: stack "${o.stack}" is not one of this channel's stacks (${opts.channel.stacks.join(', ')})`, `${base}/stack`);
      else stack = o.stack;
    }
    let fresh = false;
    if (!ENTRY_ID[stack].re.test(id)) error(`${label}: id must be ${ENTRY_ID[stack].hint}`, `${base}/id`);
    else if (seen.has(id)) error(`${label}: duplicate place id`, `${base}/id`);
    else if (castIds.has(id)) error(`${label}: the id is also a cast id; places and cast members need different ids`, `${base}/id`);
    else fresh = true;
    seen.add(id);
    // A reused place is the Channelverse's: its geometry comes from there, whatever the entry says.
    if (fresh && (o.reuse !== undefined || opts.verse)) {
      const reused = placeReuse({id, meaning: text(o.meaning)}, o.reuse, stack, i, opts.verse, error);
      if (reused) {
        out.push(reused);
        return;
      }
      if (o.reuse === true) return;
    }
    // A stack that stages every scene in one medium has its places in that medium.
    const fixed = STACK_STAGING[stack].dimensions.length === 1 ? STACK_STAGING[stack].dimensions[0] : null;
    if (fixed && (o.dimension === '2d' || o.dimension === '3d') && o.dimension !== fixed) warn(`${label}: a ${stack} place is always "${fixed}"; "${o.dimension}" ignored`, `${base}/dimension`);
    const dimension: Dimension | null = fixed ?? (o.dimension === '2d' || o.dimension === '3d' ? o.dimension : null);
    if (!dimension) error(`${label}: dimension must be "2d" or "3d"`, `${base}/dimension`);
    const e = isObj(o.extent) ? o.extent : {};
    let extent: PlaceExtent2D | PlaceRect3D | null = null;
    if (dimension === '2d') {
      if (fin(e.x0) && fin(e.x1) && fin(e.groundY) && e.x1 > e.x0) extent = {x0: e.x0, x1: e.x1, groundY: e.groundY};
      else error(`${label}: a 2D extent is {x0, x1, groundY} in world px with x1 > x0`, `${base}/extent`);
    } else if (dimension === '3d') {
      extent = rect3d(e);
      if (!extent) error(`${label}: a 3D extent is {x, z, w, d} in metres with positive w and d`, `${base}/extent`);
    }
    const anchors: Place['anchors'] = [];
    const names = new Set<string>();
    (Array.isArray(o.anchors) ? o.anchors : []).forEach((a, k) => {
      const ap = `${base}/anchors/${k}`;
      const name = isObj(a) ? text(a.name) : '';
      const at = isObj(a) && Array.isArray(a.at) ? a.at : [];
      const want = dimension === '3d' ? 3 : 2;
      if (!ANCHOR_NAME[stack].re.test(name) || names.has(name)) {
        error(`${label}: anchor ${k + 1} needs a unique ${ANCHOR_NAME[stack].hint} name`, `${ap}/name`);
        return;
      }
      names.add(name);
      if (at.length !== want || !at.every(fin)) {
        error(`${label}: anchor "${name}" must be ${want === 3 ? '[x, y, z] metres' : '[x, y] world px'} with finite numbers`, `${ap}/at`);
        return;
      }
      if (extent && dimension && !insideExtent(dimension, extent, at as number[])) warn(`${label}: anchor "${name}" lies outside the place's extent`, `${ap}/at`);
      anchors.push({name, at: at as number[]});
    });
    if (!Array.isArray(o.anchors)) error(`${label}: anchors must be a list (it may be empty)`, `${base}/anchors`);
    let generator: Place['generator'];
    if (o.generator !== undefined && o.generator !== null) {
      const g = isObj(o.generator) ? o.generator : {};
      if (stack !== DEFAULT_STACK) error(`${label}: a ${stack} place is built by hand as a set; only places of the ${DEFAULT_STACK} stack can be generated`, `${base}/generator`);
      else if (dimension !== '3d') error(`${label}: only 3D places can be generated`, `${base}/generator`);
      else if (g.name !== 'City3D') error(`${label}: unknown generator "${String(g.name)}" (known: City3D)`, `${base}/generator/name`);
      else {
        const params = cityParams(g.params, `${base}/generator`, error);
        if (params) generator = {name: 'City3D', params};
      }
    }
    if (!text(o.description)) warn(`${label}: no description`, `${base}/description`);
    if (id && dimension && extent) out.push({id, dimension, description: text(o.description), meaning: text(o.meaning), extent, anchors, ...(generator ? {generator} : {}), ...(opts.channel ? {stack} : {})});
  });
  return out;
};

/** Design-level checks: every listed place exists, is built for the scene's stack and shares the
 * scene's dimension. */
export const validateDesignPlaces = (raw: unknown, places: Place[], dimension: Dimension, error: Report, stack: StackId = DEFAULT_STACK): string[] | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    error('places must be a list of place ids', '/places');
    return undefined;
  }
  const byId = new Map(places.map((p) => [p.id, p]));
  const out: string[] = [];
  raw.forEach((v, i) => {
    const id = text(v);
    const p = byId.get(id);
    if (!p) error(`places: "${id}" is not a place of the treatment (${[...byId.keys()].join(', ') || 'none'})`, `/places/${i}`);
    else if ((p.stack ?? DEFAULT_STACK) !== stack) error(`places: "${id}" is built for the ${p.stack ?? DEFAULT_STACK} stack and this is a ${stack} scene; a scene is set in places of its own stack`, `/places/${i}`);
    else if (p.dimension !== dimension) error(`places: "${id}" is a ${p.dimension.toUpperCase()} place but this scene is ${dimension.toUpperCase()}`, `/places/${i}`);
    else if (!out.includes(id)) out.push(id);
  });
  return out;
};

/**
 * Non-cast objects the designs name in two or more scenes (layer ids normalised as the audit
 * groups them): candidates for the cast, listed at review so the creator decides before approval.
 */
export const castCandidates = (t: Treatment, designs: Map<number, SceneDesign>): {key: string; scenes: number[]}[] => {
  const castIds = new Set(t.cast.map((c) => c.id));
  const placeIds = new Set(placesOf(t).map((p) => normLayerId(p.id)));
  const seen = new Map<string, Set<number>>();
  for (const [scene, d] of designs) {
    for (const l of d.layers) {
      if (l.castRef || l.depth === 'overlay') continue;
      const key = normLayerId(l.id);
      if (!key || castIds.has(l.id) || placeIds.has(key)) continue;
      seen.set(key, (seen.get(key) ?? new Set()).add(scene));
    }
  }
  return [...seen].filter(([, s]) => s.size >= 2).map(([key, s]) => ({key, scenes: [...s].sort((a, b) => a - b)}));
};

// ---------- anchors files ----------

const lit = (v: unknown) => JSON.stringify(v);
const doc = (s: string) => s.replace(/\*\//g, '* /').replace(/\s+/g, ' ').trim();

/** Source of shared/world/<id>.anchors.ts: the place's constants (and, generated, its buildings). */
export const renderAnchorsTs = (p: Place): string => {
  const C = placeConst(p.id);
  const three = p.dimension === '3d';
  const tuple = three ? '[number, number, number]' : '[number, number]';
  const anchors = p.anchors.map((a) => `  ${lit(a.name)}: ${lit(a.at)},`).join('\n');
  const lines = [
    `// Generated by the studio from treatment.json (world.places): the one definition of the place`,
    `// "${p.id}" that its component and every scene set in it read. Change the treatment, not this file.`,
  ];
  if (p.generator) lines.push("import {cityLayout, type City3DProps} from '@stack/three/sets';");
  lines.push('');
  lines.push(three ? '/** Ground rectangle in metres: centre x, z; w along x, d along z. */' : '/** x range in world px on the ground line groundY. */');
  lines.push(`const extent = ${lit(p.extent)};`);
  lines.push(`/** Named points: ${three ? '[x, y, z] metres (y up, ground 0)' : '[x, y] world px'}. */`);
  lines.push(`const anchors = {\n${anchors}\n} satisfies Record<string, ${tuple}>;`);
  if (p.generator) {
    const g = p.generator.params;
    lines.push('/** The City3D props of this place, passed whole: <City3D {...' + C + '.city} lit={…} />. */');
    lines.push(`const city: City3DProps = {area: extent, seed: ${lit(g.seed)}, heights: ${lit(g.heights)}${g.block !== undefined ? `, block: ${g.block}` : ''}${g.street !== undefined ? `, street: ${g.street}` : ''}${g.clear ? `, clear: ${lit(g.clear)}` : ''}};`);
  }
  lines.push('');
  lines.push(`/** ${doc(p.description) || p.id}${p.meaning ? ` Stands for: ${doc(p.meaning)}` : ''} */`);
  lines.push(`export const ${C} = {id: ${lit(p.id)}, dimension: ${lit(p.dimension)}, extent, anchors${p.generator ? ', city' : ''}} as const;`);
  if (p.generator) {
    lines.push('');
    lines.push(`/** The buildings of this place (cityLayout of ${C}.city): stand things on its streets, never on a lot. */`);
    lines.push(`export const ${C}_LAYOUT = cityLayout(city);`);
  }
  return lines.join('\n') + '\n';
};

/**
 * Writes one anchors file per place and removes anchors files of places that no longer exist.
 * Returns the files written or removed (project-relative). Idempotent.
 */
export const writePlaceAnchors = (dir: string, all: Place[]): string[] => {
  // Anchors files are how the default stack's scenes read a place; a place of another stack
  // carries its geometry in its own asset.
  const places = all.filter((p) => (p.stack ?? DEFAULT_STACK) === DEFAULT_STACK);
  const changed: string[] = [];
  // A reused place came with its anchors file: the copy is the Channelverse's, byte for byte.
  const written = places.filter((p) => !p.from);
  const worldDir = path.join(dir, WORLD_DIR);
  if (!places.length && !fs.existsSync(worldDir)) return changed;
  fs.mkdirSync(worldDir, {recursive: true});
  for (const p of written) {
    const rel = anchorsFile(p.id);
    const file = path.join(dir, rel);
    const src = renderAnchorsTs(p);
    let prev: string | null = null;
    try {
      prev = fs.readFileSync(file, 'utf8');
    } catch {
      prev = null;
    }
    if (prev === src) continue;
    fs.writeFileSync(file, src);
    changed.push(rel);
  }
  const keep = new Set(places.map((p) => `${p.id}.anchors.ts`));
  for (const n of fs.readdirSync(worldDir)) {
    if (!n.endsWith('.anchors.ts') || keep.has(n)) continue;
    fs.rmSync(path.join(worldDir, n), {force: true});
    changed.push(`${WORLD_DIR}/${n}`);
  }
  if (changed.length) log('info', 'build:places', 'place anchors written', {dir, places: written.map((p) => p.id), reused: places.filter((p) => p.from).map((p) => p.id), changed});
  return changed;
};
