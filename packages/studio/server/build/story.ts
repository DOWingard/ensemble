// The story contracts of an auto build: treatment.json (the director's whole-video plan) and
// design/sNN.json (one complete animation per scene, by the designers). This module owns their
// structured-output schemas, their validation (shape, verbatim narration, cue phrases against the
// spoken words, register rules) and the files derived from the treatment: plan.json, SCRIPT.md and
// shared/palette.ts keep the alignment, palette, scene-writer and chat paths of the plain build
// working unchanged.
//
// Every scene is written against one stack, chosen by the director within the stacks the channel
// allows; the cast members and places a scene uses belong to the same stack. A scene may change
// stack inside an act (a chart cut into a story, and back): nothing can carry across such a seam,
// so it is always a plain cut.
//
// Scene numbers are 1-based in both contracts: scene 1 = scenes/s01.tsx = beat 0.
import {castCandidates, ENTRY_ID, placesOf, placesSchema, REUSE_NOTE, validateDesignPlaces, validatePlaces} from './places';
import fs from 'node:fs';
import path from 'node:path';
import {needsStackAttr} from '../../shared/sceneHeader';
import {DEFAULT_STACK, NARRATOR, PROJECT_VISUALS, STACKS, STACK_IDS, STACK_STAGING, isStackId, leadStack, visualsOf, type Camera3DKeyDesign, type ChannelBrief, type Dimension, type ProjectVisuals, type Register, type SceneDesign, type StackId, type StoryProblem, type Treatment, type TreatmentScene, type Vec3, type VoiceTimings} from '../../shared/types';
import type {StoryLine} from '../../shared/stacks';
import {briefOf, projectChannel} from '../channel';
import {log} from '../log';
import {resolveLines} from './storyLines';
import {castWithReuse, reuseVerseOf, type ReuseVerse} from './reuse';
import {pinnedVerse} from '../verse/pin';
import {PALETTE_COLORS, renderScriptMd, validatePlan, type Plan} from './plan';
import {cueTokens, findRun, type AlignStats, type WhisperJson} from './text';
import {beatSlots} from './timing';

export const TREATMENT_JSON = 'treatment.json';
export const DESIGN_DIR = 'design';
export const designRel = (scene: number) => `${DESIGN_DIR}/s${String(scene).padStart(2, '0')}.json`;
export const sceneIdOf = (scene: number) => `s${String(scene).padStart(2, '0')}`;

const REGISTERS = ['graphic', 'mathematical'] as const;
const TRANSITIONS = ['fade', 'cut', 'match', 'camera'] as const;
const DIMENSIONS = ['2d', '3d'] as const;
/** 3D camera field of view range in degrees (the channel's object default is 40). */
const FOV_MIN = 20;
const FOV_MAX = 70;
/** The range per stack: flat cards face the viewer, so a story camera keeps to longer lenses. */
const FOV_RANGE: Record<StackId, readonly [number, number]> = {math: [FOV_MIN, FOV_MAX], story: [18, 50]};
const CAST_KINDS = ['figure', 'crowd', 'prop', 'set', 'object3d'] as const;
const SHOT_SCALES = ['establishing', 'wide', 'medium', 'close', 'insert'] as const;
const DEPTHS = ['bg', 'mid', 'fg', 'overlay'] as const;
const EASES = ['standard', 'enter', 'exit', 'linear'] as const;
const CAST_ID_RE = ENTRY_ID.math.re;

/** The channel a treatment is validated for when the caller names none: only the default stack. */
const DEFAULT_CHANNEL: Pick<ChannelBrief, 'type' | 'stacks'> = {type: 'explainer', stacks: [DEFAULT_STACK]};
const stackList = (stacks: readonly StackId[]) => stacks.join(', ');

const ACT_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

// ---------- structured-output schemas ----------

const str = (description: string) => ({type: 'string', description}) as const;

/**
 * The director's structured output for a channel that allows `stacks`. With the default stack
 * alone it is the schema it always was plus the optional `stack` of a scene. With another stack,
 * scenes, cast members and places name their stack, `register`, `registerWhy` and `dimension` are
 * no longer required of every scene (a stack that stages scenes one way has nothing to choose),
 * and ids may take the form each stack asks for.
 */
export const treatmentSchema = (stacks: readonly StackId[]) => {
  const several = needsStackAttr(stacks);
  const many = stacks.length > 1;
  const idPattern = several ? '^[a-z][a-zA-Z0-9-]{0,31}$' : CAST_ID_RE.source;
  const idNote = stacks.map((id) => `${many ? `${id}: ` : ''}${ENTRY_ID[id].example}`).join('; ');
  const stackOf = (what: string) => ({type: 'string', enum: [...stacks], description: `The stack ${what}.`}) as const;
  return {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'thesis', 'world', 'cast', 'palette', 'acts', 'setPieces', 'scenes'],
  properties: {
    title: str('Video title, sentence case, at most 60 characters.'),
    thesis: str("The video's one-sentence point."),
    world: {
      type: 'object',
      additionalProperties: false,
      required: ['setting', 'metaphor', 'rules', 'places'],
      properties: {
        setting: str('The one visual world the video lives in.'),
        metaphor: str('The governing visual metaphor and what it stands for.'),
        rules: {type: 'array', items: str('A rule of the world: what a recurring visual element always means.')},
        places: placesSchema(stacks),
      },
    },
    cast: {
      type: 'array',
      description: 'Recurring figures, crowds, props, sets and 3D objects, built once and reused by every scene.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: many ? ['id', 'kind', 'description', 'meaning', 'stack'] : ['id', 'kind', 'description', 'meaning'],
        properties: {
          id: {type: 'string', pattern: idPattern, description: several ? `The id, in the form of its stack (${idNote}).` : 'kebab-case id, e.g. "founder", "shop".'},
          kind: {type: 'string', enum: [...CAST_KINDS]},
          description: str('How it looks: silhouette, proportions, distinguishing props or pose.'),
          meaning: str('What it stands for in the argument.'),
          ...(several ? {stack: stackOf('it is built for: the stack of the scenes that show it')} : {}),
          reuse: {type: 'boolean', enum: [true], description: REUSE_NOTE},
        },
      },
    },
    palette: {
      type: 'array',
      description: 'One colour per recurring entity or quantity for the whole video.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'meaning', 'color'],
        properties: {
          name: {type: 'string', pattern: '^[A-Z][A-Z0-9_]{0,23}$', description: 'UPPER_SNAKE identifier, e.g. FOUNDER, COST.'},
          meaning: str('The entity or quantity (with its unit for a quantity).'),
          color: {type: 'string', enum: [...PALETTE_COLORS]},
        },
      },
    },
    acts: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title', 'purpose', 'register', 'scenes'],
        properties: {
          id: {type: 'string', pattern: ACT_ID_RE.source, description: 'Short id, e.g. "a1".'},
          title: str('Act title.'),
          purpose: str('What this act does for the argument.'),
          register: {type: 'string', enum: [...REGISTERS, 'mixed']},
          scenes: {type: 'array', items: {type: 'integer', minimum: 1}, description: '1-based scene numbers, consecutive, in order.'},
        },
      },
    },
    setPieces: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['scene', 'idea', 'why'],
        properties: {scene: {type: 'integer', minimum: 1}, idea: str('The wow moment.'), why: str('Why the argument turns here.')},
      },
    },
    scenes: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: several ? ['title', 'narration', 'point', 'idea', 'transitionIn', ...(many ? ['stack'] : [])] : ['title', 'narration', 'point', 'register', 'registerWhy', 'idea', 'transitionIn', 'dimension'],
        properties: {
          title: str('Scene display name, sentence case, at most 40 characters, no double quotes.'),
          narration: str('The exact words spoken in this scene, in order; numbers and symbols written as spoken words.'),
          point: str('What the audio in this scene asserts.'),
          stack: stackOf('the scene is written against'),
          register: {type: 'string', enum: [...REGISTERS]},
          registerWhy: str('One sentence: storytelling or analytical, and why.'),
          idea: str('The visual idea in one sentence.'),
          transitionIn: {type: 'string', enum: [...TRANSITIONS], description: '"fade" exactly on the first scene of each act; cut/match/camera inside an act.'},
          dimension: {type: 'string', enum: [...DIMENSIONS], description: '"2d" flat SVG staging or "3d" a WebGL world with depth. Graphic scenes follow the project visuals; mathematical scenes are "3d" only when the maths is three-dimensional.'},
        },
      },
    },
  },
  } as const;
};

/** The schema over every stack the studio has (a channel's own is `treatmentSchema(its stacks)`). */
export const TREATMENT_SCHEMA = treatmentSchema(STACK_IDS);

const VEC3 = {type: 'object', additionalProperties: false, required: ['x', 'y', 'z'], properties: {x: {type: 'number'}, y: {type: 'number'}, z: {type: 'number'}}} as const;

export const DESIGN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['scene', 'register', 'dimension', 'point', 'concept', 'shot', 'layers', 'timeline', 'payoff', 'handover', 'text', 'selfCheck'],
  properties: {
    scene: {type: 'integer', minimum: 1},
    stack: {type: 'string', enum: [...STACK_IDS], description: "Copied from the treatment: the stack the scene is written against."},
    register: {type: 'string', enum: [...REGISTERS]},
    dimension: {type: 'string', enum: [...DIMENSIONS], description: "Copied from the treatment: 2d (SVG world in px) or 3d (WebGL world in metres)."},
    places: {type: 'array', items: {type: 'string'}, description: "Ids of the treatment's places on screen in this scene (world.places), same dimension as the scene. Omit when the scene is in no place."},
    point: str('Copied from the treatment: the thing every choice must serve.'),
    concept: str('How the visual expresses the point, and why this beats the alternatives.'),
    shot: {
      type: 'object',
      additionalProperties: false,
      required: ['scale', 'composition', 'focal'],
      properties: {scale: {type: 'string', enum: [...SHOT_SCALES]}, composition: str('Where things sit in the 1920×1080 frame.'), focal: str('The one focal element.')},
    },
    layers: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'depth', 'element', 'at'],
        properties: {
          id: {type: 'string', description: 'Short id referenced by the timeline, e.g. "door".'},
          depth: {type: 'string', enum: [...DEPTHS]},
          element: str('What it is and which stack primitive or cast member draws it.'),
          castRef: str('Cast id from the treatment when this layer is a cast member.'),
          at: str('Inside a place, name its anchor first ("high-street.shop-door, x +40"). 2D: position and size in world px, e.g. "x 1180–1480, ground line y 760". 3D: world metres on the ground plane (y up, ground y 0), e.g. "x −2.5, z 0, 1.8 m tall, facing +x"; overlay layers (SVG over the 3D canvas) in screen px.'),
        },
      },
    },
    camera: {
      type: 'object',
      additionalProperties: false,
      required: ['keys'],
      description: '2D graphic scenes only. Omit in mathematical and 3D scenes.',
      properties: {
        keys: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['cue', 'x', 'y', 'zoom'],
            properties: {
              cue: str('Consecutive words of this beat at which the camera reaches this key.'),
              frame: {type: 'integer', description: 'Frames added to the cue frame (may be negative).'},
              x: {type: 'number', description: 'World x the camera centres on (canvas px at zoom 1).'},
              y: {type: 'number'},
              zoom: {type: 'number', description: '1 = the whole 1920×1080 world.'},
            },
          },
        },
      },
    },
    camera3d: {
      type: 'object',
      additionalProperties: false,
      required: ['keys'],
      description: '3D scenes only (omit in 2D scenes). Graphic: keys on cues. Mathematical: one fixed key (objects rotate, the camera does not move).',
      properties: {
        keys: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['cue', 'pos', 'target', 'fov'],
            properties: {
              cue: str('Consecutive words of this beat at which the camera reaches this key.'),
              frame: {type: 'integer', description: 'Frames added to the cue frame (may be negative).'},
              pos: {...VEC3, description: 'Camera position in world metres (y up, ground y 0).'},
              target: {...VEC3, description: 'The world point the camera looks at, in metres.'},
              fov: {type: 'number', description: `Vertical field of view in degrees (${FOV_MIN}–${FOV_MAX}; 40 is the default lens).`},
            },
          },
        },
      },
    },
    timeline: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['cue', 'element', 'action', 'durF', 'ease'],
        properties: {
          cue: str('1–5 consecutive words copied from this beat; the action starts where they are spoken.'),
          offsetF: {type: 'integer', description: 'Frames added to the cue frame.'},
          element: str('A layer id.'),
          action: str('What happens (enters how, moves where, transforms into what).'),
          durF: {type: 'integer', minimum: 1, description: 'Duration in frames (60 fps).'},
          ease: {type: 'string', enum: [...EASES]},
        },
      },
    },
    payoff: {type: 'object', additionalProperties: false, required: ['cue', 'what'], properties: {cue: str('Words of the beat where the point lands.'), what: str('What the viewer sees at that moment.')}},
    handover: {
      type: 'object',
      additionalProperties: false,
      required: ['firstFrame', 'lastFrame'],
      properties: {firstFrame: str('The picture at frame 0.'), lastFrame: str('The picture at the last frame.')},
    },
    text: {
      type: 'array',
      items: {type: 'object', additionalProperties: false, required: ['content', 'role', 'why'], properties: {content: str('Exact words.'), role: str('label, title, sign …'), why: str('Why words are needed here.')}},
    },
    selfCheck: {
      type: 'array',
      minItems: 1,
      items: {type: 'object', additionalProperties: false, required: ['criterion', 'pass', 'note'], properties: {criterion: str('A CRAFT.md selfCheck criterion.'), pass: {type: 'boolean'}, note: str('One line of evidence.')}},
    },
    lines: {
      type: 'array',
      description: `Story scenes only, and required there: the narration of the beat split into stretches, in order and without gaps. Omit in every other scene.`,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['who', 'text'],
        properties: {who: str(`The cast id of the character who says it, or "${NARRATOR}" when nobody on screen does.`), text: str('Those words of the narration, verbatim.')},
      },
    },
  },
} as const;

// ---------- helpers ----------

/** One validation problem; `path` is a JSON pointer into the file when the problem is about one
 * field, `scene` the 1-based scene it concerns. */
export type Issue = {message: string; path?: string; scene?: number};

class Issues {
  readonly items: Issue[] = [];
  push(message: string, path?: string, scene?: number) {
    const inferred = scene ?? (/^scene (\d+)\b/i.exec(message) ? Number(/^scene (\d+)\b/i.exec(message)![1]) : undefined);
    this.items.push({message, ...(path ? {path} : {}), ...(inferred ? {scene: inferred} : {})});
  }
  get length() {
    return this.items.length;
  }
  get messages() {
    return this.items.map((i) => i.message);
  }
}
const single = (message: string, path?: string): Issue[] => [{message, ...(path ? {path} : {})}];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
const oneOf = <T extends string>(v: unknown, values: readonly T[]): T | null => (typeof v === 'string' && (values as readonly string[]).includes(v) ? (v as T) : null);
const intOr = (v: unknown, dflt: number | null): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : dflt);

export const readJsonFile = (file: string): unknown => {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    log('warn', 'build:story', 'story file is not valid JSON', {file}, e);
    return undefined;
  }
};

export const writeJsonFile = (file: string, data: unknown) => {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
};

// ---------- treatment ----------

/** The stack a cast member (or place) is built for: the one it names, which must be one of the
 * channel's, else the channel's lead stack. */
const entryStack = (given: unknown, channel: Pick<ChannelBrief, 'type' | 'stacks'>, label: string, at: string, error: (message: string, path: string) => void): StackId => {
  if (given === undefined || given === null) return leadStack(channel.type);
  if (!isStackId(given)) error(`${label}: unknown stack "${text(given) || String(given)}" (known: ${stackList(STACK_IDS)}).`, at);
  else if (!channel.stacks.includes(given)) error(`${label}: stack "${given}" is not one of this channel's stacks (${stackList(channel.stacks)}).`, at);
  else return given;
  return leadStack(channel.type);
};

/** The stacks a treatment's scenes are written against, in registry order. */
export const usedStacks = (t: Pick<Treatment, 'scenes'>): StackId[] => STACK_IDS.filter((id) => t.scenes.some((s) => (s.stack ?? DEFAULT_STACK) === id));

/** The stack of a scene row, a cast member or a place of a validated treatment. */
export const stackOfRow = (row: {stack?: StackId} | undefined): StackId => row?.stack ?? DEFAULT_STACK;

export type TreatmentValidation = {
  treatment: Treatment | null;
  plan: Plan | null;
  fatal: string[];
  warnings: string[];
  issues: {errors: Issue[]; warnings: Issue[]};
  stats: AlignStats | null;
};

/**
 * Validates and normalises a director result. Fatal: shape, narration that does not reproduce the
 * recording (the same rules as the plain planner), acts that do not partition the scenes in order,
 * duplicate cast ids. Repaired with a warning: transitions (a fade exactly at each act start, a cut
 * where a fade sits inside an act), palette entries, set pieces out of range.
 *
 * `aligned` (after alignment): the narrations that were aligned to the recording; the scenes must
 * keep them word for word, because beats and word timings come from them.
 *
 * `visuals` (the project's): which dimension graphic scenes may take. Falls back to the value stored
 * in the treatment, then '2d'. A scene without a dimension takes the only one allowed; in a mixed
 * project a graphic scene must choose. A `camera` handover across a change of dimension cannot
 * carry the camera and becomes a cut.
 *
 * `opts.channel` (the project's): the stacks a scene, a cast member or a place may name and the one
 * taken when it names none; the default stack alone when absent. A stack that stages scenes one
 * way fixes their register and dimension, and the visuals then govern the other scenes only. A
 * change of stack inside an act is a plain cut: a `match` or `camera` handover across it cannot
 * carry anything and becomes a cut.
 *
 * `opts.verse`: the Channelverse the build pinned. A cast member or place marked `reuse` must be
 * one of its entries, of the same stack and kind, and is stamped with the version to copy; an
 * entry not marked must not take an id the Channelverse holds, unless this project already shares
 * it. Without a pin nothing can be reused.
 */
export type TreatmentOptions = {channel?: Pick<ChannelBrief, 'type' | 'stacks'>; verse?: ReuseVerse | null};

export const validateTreatment = (raw: unknown, whisper: WhisperJson | null, aligned?: string[], visualsArg?: ProjectVisuals, opts: TreatmentOptions = {}): TreatmentValidation => {
  const fatal = new Issues();
  const warnings = new Issues();
  const channel = opts.channel ?? DEFAULT_CHANNEL;
  if (!isObj(raw) || !Array.isArray(raw.scenes)) {
    const m = 'The treatment is not an object with a "scenes" array.';
    return {treatment: null, plan: null, fatal: [m], warnings: [], issues: {errors: single(m, '/scenes'), warnings: []}, stats: null};
  }

  // Narration, titles and palette go through the planner's validation (verbatim match to the recording).
  const planRaw = {
    title: raw.title,
    palette: raw.palette,
    scenes: raw.scenes.map((s) => (isObj(s) ? {title: s.title, narration: s.narration, intent: s.point, visual: s.idea, cues: []} : s)),
  };
  const pv = validatePlan(planRaw, whisper);
  // Planner messages name scenes 1-based ("Scene 3: …"); narration problems point at the narration.
  const planPath = (m: string) => {
    const k = /^scene (\d+)\b/i.exec(m);
    if (!k) return /title/i.test(m) && !/scene/i.test(m) ? '/title' : undefined;
    return `/scenes/${Number(k[1]) - 1}/${/title/i.test(m) ? 'title' : 'narration'}`;
  };
  pv.fatal.forEach((m) => fatal.push(m, planPath(m)));
  pv.warnings.forEach((m) => warnings.push(m, planPath(m)));
  const n = raw.scenes.length;
  const visuals: ProjectVisuals = visualsArg ?? oneOf(raw.visuals, PROJECT_VISUALS) ?? '2d';

  const scenes: TreatmentScene[] = raw.scenes.map((s, i) => {
    const o = isObj(s) ? s : {};
    // The stack first: it decides what else the row may choose.
    let stack: StackId = leadStack(channel.type);
    if (o.stack !== undefined && o.stack !== null) {
      if (!isStackId(o.stack)) fatal.push(`Scene ${i + 1}: unknown stack "${text(o.stack) || String(o.stack)}" (known: ${stackList(STACK_IDS)}).`, `/scenes/${i}/stack`);
      else if (!channel.stacks.includes(o.stack)) fatal.push(`Scene ${i + 1}: stack "${o.stack}" is not one of this channel's stacks (${stackList(channel.stacks)}).`, `/scenes/${i}/stack`);
      else stack = o.stack;
    }
    const staging = STACK_STAGING[stack];
    let register = oneOf(o.register, REGISTERS);
    if (staging.registers.length === 1) {
      const only = staging.registers[0];
      if (register && register !== only) fatal.push(`Scene ${i + 1}: a ${stack} scene is always "${only}" (got "${register}").${channel.stacks.includes(DEFAULT_STACK) && stack !== DEFAULT_STACK ? ` Use stack "${DEFAULT_STACK}" for a ${register} scene.` : ''}`, `/scenes/${i}/register`);
      register = only;
    } else if (!register) fatal.push(`Scene ${i + 1}: register must be "graphic" or "mathematical".`, `/scenes/${i}/register`);
    const point = text(o.point);
    if (!point) fatal.push(`Scene ${i + 1}: "point" (what its audio asserts) is empty.`, `/scenes/${i}/point`);
    const idea = text(o.idea);
    if (!idea) fatal.push(`Scene ${i + 1}: "idea" (the visual idea) is empty.`, `/scenes/${i}/idea`);
    const given = oneOf(o.dimension, DIMENSIONS);
    let dimension: Dimension = given ?? '2d';
    if (staging.dimensions.length === 1) {
      // Nothing to choose: the visuals of the project govern the other stacks' scenes only.
      dimension = staging.dimensions[0];
      if (given && given !== dimension) warnings.push(`Scene ${i + 1}: a ${stack} scene is always staged in "${dimension}"; "${given}" ignored.`, `/scenes/${i}/dimension`);
    } else if (!given) {
      fatal.push(
        register === 'graphic' && visuals === 'mixed' && o.dimension === undefined
          ? `Scene ${i + 1}: the project's visuals are mixed, so this graphic scene must choose its dimension ("2d" or "3d").`
          : `Scene ${i + 1}: dimension must be "2d" or "3d".`,
        `/scenes/${i}/dimension`,
      );
    } else if (register === 'graphic' && visuals !== 'mixed' && given !== visuals) {
      fatal.push(`Scene ${i + 1}: the project's visuals are ${visuals.toUpperCase()}, so graphic scenes are "${visuals}" (got "${given}").`, `/scenes/${i}/dimension`);
    }
    return {
      title: pv.plan?.scenes[i]?.title ?? text(o.title),
      narration: pv.plan?.scenes[i]?.narration ?? text(o.narration),
      point,
      stack,
      register: register ?? 'graphic',
      registerWhy: text(o.registerWhy),
      idea,
      transitionIn: oneOf(o.transitionIn, TRANSITIONS) ?? 'cut',
      dimension,
    };
  });

  if (aligned) {
    if (aligned.length !== n) fatal.push(`The video has ${aligned.length} aligned scenes (beats); the treatment has ${n}. Scenes cannot be added, removed or re-cut after alignment.`, '/scenes');
    else
      scenes.forEach((s, i) => {
        if (s.narration !== aligned[i]) fatal.push(`Scene ${i + 1}: narration differs from the aligned recording; it must stay exactly "${aligned[i].slice(0, 120)}${aligned[i].length > 120 ? '…' : ''}".`, `/scenes/${i}/narration`);
      });
  }

  const castSeen = new Set<string>();
  const cast: Treatment['cast'] = [];
  for (const [i, c] of (Array.isArray(raw.cast) ? raw.cast : []).entries()) {
    const o = isObj(c) ? c : {};
    const stack = entryStack(o.stack, channel, `cast ${i + 1}`, `/cast/${i}/stack`, (m, path) => fatal.push(m, path));
    // Each stack names its things its own way; only the default stack's ids are case-blind.
    const id = stack === DEFAULT_STACK ? text(o.id).toLowerCase() : text(o.id);
    if (!ENTRY_ID[stack].re.test(id)) {
      fatal.push(`cast ${i + 1}: id "${text(o.id)}" must be ${ENTRY_ID[stack].hint}.`, `/cast/${i}/id`);
      continue;
    }
    if (castSeen.has(id)) {
      fatal.push(`cast: id "${id}" is used twice.`, `/cast/${i}/id`);
      continue;
    }
    castSeen.add(id);
    cast.push(castWithReuse({id, kind: oneOf(o.kind, CAST_KINDS) ?? 'prop', description: text(o.description), meaning: text(o.meaning), stack}, o.reuse, i, opts.verse, (m, path) => fatal.push(m, path)));
  }

  const acts: Treatment['acts'] = [];
  const order: number[] = [];
  const actIds = new Set<string>();
  for (const [i, a] of (Array.isArray(raw.acts) ? raw.acts : []).entries()) {
    const o = isObj(a) ? a : {};
    let id = text(o.id).toLowerCase();
    if (!ACT_ID_RE.test(id) || actIds.has(id)) {
      warnings.push(`act ${i + 1}: id "${id}" invalid or duplicate; renamed a${i + 1}`, `/acts/${i}/id`);
      id = `a${i + 1}`;
    }
    actIds.add(id);
    const nums = (Array.isArray(o.scenes) ? o.scenes : []).filter((x): x is number => typeof x === 'number' && Number.isInteger(x));
    order.push(...nums);
    acts.push({id, title: text(o.title) || `Act ${i + 1}`, purpose: text(o.purpose), register: oneOf(o.register, [...REGISTERS, 'mixed'] as const) ?? 'mixed', scenes: nums});
  }
  if (!acts.length) fatal.push('The treatment has no acts.', '/acts');
  else if (order.length !== n || order.some((x, k) => x !== k + 1)) {
    fatal.push(`Acts must list every scene exactly once, consecutively and in order (1…${n}); they list ${JSON.stringify(acts.map((a) => a.scenes))}.`, '/acts');
  } else if (acts.some((a) => !a.scenes.length)) fatal.push('Every act needs at least one scene.', `/acts/${acts.findIndex((a) => !a.scenes.length)}/scenes`);

  // Transitions follow the acts: fade through black exactly where an act starts.
  if (!fatal.length) {
    const starts = new Set(acts.map((a) => a.scenes[0]));
    scenes.forEach((s, i) => {
      const num = i + 1;
      if (starts.has(num) && s.transitionIn !== 'fade') {
        warnings.push(`scene ${num} starts act; transitionIn "${s.transitionIn}" → "fade"`, `/scenes/${i}/transitionIn`);
        s.transitionIn = 'fade';
      } else if (!starts.has(num) && s.transitionIn === 'fade') {
        warnings.push(`scene ${num} is inside an act; transitionIn "fade" → "cut"`, `/scenes/${i}/transitionIn`);
        s.transitionIn = 'cut';
      }
      // Two stacks share no camera and no shape: only a cut joins their scenes.
      if (i > 0 && (s.transitionIn === 'camera' || s.transitionIn === 'match') && s.stack !== scenes[i - 1].stack) {
        warnings.push(`scene ${num} changes from the ${scenes[i - 1].stack} stack to the ${s.stack} stack; only a cut joins two stacks, transitionIn "${s.transitionIn}" → "cut"`, `/scenes/${i}/transitionIn`);
        s.transitionIn = 'cut';
      }
      if (i > 0 && s.transitionIn === 'camera' && s.dimension !== scenes[i - 1].dimension) {
        warnings.push(`scene ${num} changes from ${scenes[i - 1].dimension.toUpperCase()} to ${s.dimension.toUpperCase()}; a camera move cannot carry across that, transitionIn "camera" → "cut"`, `/scenes/${i}/transitionIn`);
        s.transitionIn = 'cut';
      }
    });
  }

  const setPieces: Treatment['setPieces'] = [];
  for (const [k, sp] of (Array.isArray(raw.setPieces) ? raw.setPieces : []).entries()) {
    const o = isObj(sp) ? sp : {};
    const scene = intOr(o.scene, null);
    if (scene === null || scene < 1 || scene > n) {
      warnings.push(`set piece for scene ${String(o.scene)} dropped: no such scene`, `/setPieces/${k}/scene`);
      continue;
    }
    setPieces.push({scene, idea: text(o.idea), why: text(o.why)});
  }
  if (setPieces.length < 2 || setPieces.length > 3) warnings.push(`${setPieces.length} set pieces (2–3 expected)`, '/setPieces');

  const world = isObj(raw.world) ? raw.world : {};
  const places = validatePlaces(
    world.places,
    new Set(cast.map((c) => c.id)),
    (m, path) => fatal.push(m, path),
    (m, path) => warnings.push(m, path),
    {channel, verse: opts.verse},
  );
  const treatment: Treatment = {
    title: pv.plan?.title ?? (text(raw.title) || 'Untitled video'),
    mode: 'auto',
    visuals,
    stacks: [...channel.stacks],
    thesis: text(raw.thesis),
    world: {setting: text(world.setting), metaphor: text(world.metaphor), rules: (Array.isArray(world.rules) ? world.rules : []).map(text).filter(Boolean), places},
    cast,
    palette: pv.plan?.palette ?? [],
    acts,
    setPieces,
    scenes,
  };
  if (!treatment.thesis) fatal.push('The thesis is empty.', '/thesis');
  if (!treatment.world.setting || !treatment.world.metaphor) fatal.push('world.setting and world.metaphor must both be filled.', !treatment.world.setting ? '/world/setting' : '/world/metaphor');
  const out = {fatal: fatal.messages, warnings: warnings.messages, issues: {errors: fatal.items, warnings: warnings.items}, stats: pv.stats};
  if (fatal.length) return {treatment: null, plan: null, ...out};
  return {treatment, plan: treatmentToPlan(treatment), ...out};
};

/** The plain-build plan derived from a treatment (plan.json): alignment, palette and the chat read it. */
export const treatmentToPlan = (t: Treatment): Plan => ({
  title: t.title,
  palette: t.palette,
  scenes: t.scenes.map((s) => ({title: s.title, narration: s.narration, intent: s.point, visual: `${stackOfRow(s) !== DEFAULT_STACK ? STACKS[stackOfRow(s)].label : s.register === 'graphic' ? 'Graphic' : 'Mathematical'}: ${s.idea}`, cues: []})),
});

/** SCRIPT.md of an auto build: the treatment header (thesis, world, cast, acts, set pieces), then
 * the plain plan with its read-aloud version (aligned word by word to the recording). */
export const renderTreatmentScriptMd = (t: Treatment, meta: {durationSec: number}): string => {
  const head: string[] = [];
  head.push('## Treatment', '');
  head.push(`**Thesis:** ${t.thesis}`, '');
  head.push(`**World:** ${t.world.setting}`, '');
  head.push(`**Metaphor:** ${t.world.metaphor}`, '');
  if (t.world.rules.length) head.push('**Rules of the world:**', ...t.world.rules.map((r) => `- ${r}`), '');
  // Stacks are named only where the channel has more than the default one to choose from.
  const several = needsStackAttr(t.stacks ?? usedStacks(t));
  const castFiles = several ? STACK_IDS.filter((id) => t.cast.some((c) => stackOfRow(c) === id)).map((id) => `${id}: \`${ENTRY_ID[id].castFiles}\``).join('; ') : `\`${ENTRY_ID[DEFAULT_STACK].castFiles}\``;
  if (t.cast.length) head.push(`**Cast** (${castFiles}):`, ...t.cast.map((c) => `- \`${c.id}\` (${c.kind}${several ? `, ${stackOfRow(c)}` : ''}): ${c.description} — ${c.meaning}`), '');
  head.push('**Acts:**', ...t.acts.map((a) => `- ${a.id} "${a.title}" (${a.register}, scenes ${a.scenes[0]}–${a.scenes[a.scenes.length - 1]}): ${a.purpose}`), '');
  if (t.setPieces.length) head.push('**Set pieces:**', ...t.setPieces.map((s) => `- scene ${s.scene}: ${s.idea} (${s.why})`), '');
  head.push('**Scenes:**', ...t.scenes.map((s, i) => `- ${i + 1}. ${s.title} [${several ? `${stackOfRow(s)}, ` : ''}${s.register}, in: ${s.transitionIn}] — ${s.point} Idea: ${s.idea}`), '');
  const plain = renderScriptMd(treatmentToPlan(t), meta);
  // The header goes after the title line and the intro paragraph of the plain script.
  const cut = plain.indexOf('\n---\n');
  return cut >= 0 ? `${plain.slice(0, cut)}\n\n${head.join('\n')}${plain.slice(cut)}` : `${plain}\n\n${head.join('\n')}`;
};

// ---------- designs ----------

export type DesignContext = {
  scene: number;
  treatment: Treatment;
  /** Normalised words of the scene's beat (cue phrases are matched against them). */
  beatWords: string[];
  /** Scene length in frames, when known (timing sanity checks). */
  frames?: number;
};
export type DesignValidation = {design: SceneDesign | null; errors: string[]; warnings: string[]; issues: {errors: Issue[]; warnings: Issue[]}};

/** Validates a design against its treatment row and the beat's spoken words. Errors make it
 * unusable (a corrective resume is asked for); warnings are reported only. A design is made for the
 * stack of its row: one made for another stack (the row's stack was changed since) is an error
 * until the scene is redesigned, and it may only show cast members and places of that stack. A
 * story design also says who speaks which words of the beat. */
export const validateDesign = (raw: unknown, ctx: DesignContext): DesignValidation => {
  const errors = new Issues();
  const warnings = new Issues();
  const fail1 = (m: string): DesignValidation => ({design: null, errors: [m], warnings: [], issues: {errors: single(m), warnings: []}});
  if (!isObj(raw)) return fail1('The design is not a JSON object.');
  const row = ctx.treatment.scenes[ctx.scene - 1];
  if (!row) return fail1(`Scene ${ctx.scene} does not exist in the treatment.`);
  const castIds = new Set(ctx.treatment.cast.map((c) => c.id));
  const castStack = new Map(ctx.treatment.cast.map((c) => [c.id, stackOfRow(c)]));
  const stack = stackOfRow(row);
  if (raw.stack !== undefined && raw.stack !== null && raw.stack !== stack) {
    errors.push(`${designRel(ctx.scene)} is designed for stack "${text(raw.stack) || String(raw.stack)}" but the treatment says "${stack}": redesign the scene.`, '/stack');
  }
  const cueOk = (phrase: string) => !!phrase && findRun(ctx.beatWords, cueTokens(phrase)) >= 0;
  const cueErr = (where: string, phrase: string) =>
    `${where}: cue "${phrase}" is not spoken in this scene. Copy 1–5 consecutive words from the beat's words exactly.`;

  if (raw.scene !== ctx.scene) errors.push(`"scene" must be ${ctx.scene} (got ${JSON.stringify(raw.scene)}).`, '/scene');
  // A stack that stages scenes one way leaves a design nothing to state: it takes the row's values.
  const staging = STACK_STAGING[stack];
  const register = oneOf(raw.register, REGISTERS) ?? (staging.registers.length === 1 && raw.register === undefined ? row.register : null);
  if (!register) errors.push('"register" must be "graphic" or "mathematical".', '/register');
  else if (register !== row.register) errors.push(`"register" is "${register}" but treatment.json gives scene ${ctx.scene} the ${row.register} register (change both together).`, '/register');
  const givenDimension = oneOf(raw.dimension, DIMENSIONS) ?? (staging.dimensions.length === 1 && raw.dimension === undefined ? row.dimension : null);
  const dimension: Dimension = givenDimension ?? row.dimension;
  if (!givenDimension) errors.push('"dimension" must be "2d" or "3d".', '/dimension');
  else if (dimension !== row.dimension) errors.push(`"dimension" is "${dimension}" but treatment.json gives scene ${ctx.scene} "${row.dimension}" (change both together).`, '/dimension');
  const point = text(raw.point);
  const concept = text(raw.concept);
  if (!point) errors.push('"point" is empty (copy it from the treatment).', '/point');
  if (!concept) errors.push('"concept" is empty.', '/concept');

  const shotRaw = isObj(raw.shot) ? raw.shot : {};
  const scale = oneOf(shotRaw.scale, SHOT_SCALES);
  if (!scale) errors.push(`shot.scale must be one of ${SHOT_SCALES.join(', ')}.`, '/shot/scale');
  const shot = {scale: scale ?? 'medium', composition: text(shotRaw.composition), focal: text(shotRaw.focal)};
  if (!shot.focal) errors.push('shot.focal (the one focal element) is empty.', '/shot/focal');

  const layers: SceneDesign['layers'] = [];
  const layerIds = new Set<string>();
  for (const [i, l] of (Array.isArray(raw.layers) ? raw.layers : []).entries()) {
    const o = isObj(l) ? l : {};
    const id = text(o.id);
    if (!id) {
      errors.push(`layers[${i}]: id is empty.`, `/layers/${i}/id`);
      continue;
    }
    if (layerIds.has(id)) errors.push(`layers: id "${id}" is used twice.`, `/layers/${i}/id`);
    layerIds.add(id);
    const depth = oneOf(o.depth, DEPTHS);
    if (!depth) errors.push(`layers "${id}": depth must be one of ${DEPTHS.join(', ')}.`, `/layers/${i}/depth`);
    const castRef = text(o.castRef) || undefined;
    if (castRef && !castIds.has(castRef)) errors.push(`layers "${id}": castRef "${castRef}" is not in the treatment's cast (${[...castIds].join(', ') || 'none'}).`, `/layers/${i}/castRef`);
    else if (castRef && castStack.get(castRef) !== stack) {
      const own = [...castStack].filter(([, st]) => st === stack).map(([cid]) => cid);
      errors.push(`layers "${id}": castRef "${castRef}" is built for the ${castStack.get(castRef)} stack and this is a ${stack} scene; a scene shows cast members of its own stack (${own.join(', ') || 'none'}).`, `/layers/${i}/castRef`);
    }
    layers.push({id, depth: depth ?? 'mid', element: text(o.element), ...(castRef ? {castRef} : {}), at: text(o.at)});
  }
  if (!layers.length) errors.push('"layers" is empty.', '/layers');

  let camera: SceneDesign['camera'];
  if (raw.camera !== undefined && raw.camera !== null) {
    const keysRaw = isObj(raw.camera) && Array.isArray(raw.camera.keys) ? raw.camera.keys : [];
    if (register === 'mathematical' && keysRaw.length) errors.push('Mathematical scenes keep a locked camera: remove "camera".', '/camera');
    else if (dimension === '3d' && keysRaw.length) errors.push('This is a 3D scene: its camera goes in "camera3d" (pos, target, fov in metres); remove the 2D "camera".', '/camera');
    const keys: NonNullable<SceneDesign['camera']>['keys'] = [];
    for (const [i, k] of keysRaw.entries()) {
      const o = isObj(k) ? k : {};
      const cue = text(o.cue);
      if (!cueOk(cue)) errors.push(cueErr(`camera.keys[${i}]`, cue), `/camera/keys/${i}/cue`);
      const x = typeof o.x === 'number' ? o.x : NaN;
      const y = typeof o.y === 'number' ? o.y : NaN;
      const zoom = typeof o.zoom === 'number' ? o.zoom : NaN;
      if (![x, y, zoom].every(Number.isFinite)) errors.push(`camera.keys[${i}]: x, y and zoom are required numbers.`, `/camera/keys/${i}`);
      else if (zoom < 0.6 || zoom > 3) errors.push(`camera.keys[${i}]: zoom ${zoom} is outside the camera's range 0.6–3.`, `/camera/keys/${i}/zoom`);
      const frame = intOr(o.frame, null);
      keys.push({cue, ...(frame !== null ? {frame} : {}), x, y, zoom});
    }
    if (keys.length && register !== 'mathematical' && dimension === '2d') camera = {keys};
  }

  let camera3d: SceneDesign['camera3d'];
  const keys3Raw = isObj(raw.camera3d) && Array.isArray(raw.camera3d.keys) ? raw.camera3d.keys : [];
  if (dimension === '2d' && keys3Raw.length) errors.push('This is a 2D scene: remove "camera3d" (2D scenes use "camera" with x, y, zoom).', '/camera3d');
  else if (dimension === '3d') {
    const vec = (v: unknown): Vec3 | null => (isObj(v) && [v.x, v.y, v.z].every((c) => typeof c === 'number' && Number.isFinite(c)) ? {x: v.x as number, y: v.y as number, z: v.z as number} : null);
    const keys: Camera3DKeyDesign[] = [];
    for (const [i, k] of keys3Raw.entries()) {
      const o = isObj(k) ? k : {};
      const cue = text(o.cue);
      if (!cueOk(cue)) errors.push(cueErr(`camera3d.keys[${i}]`, cue), `/camera3d/keys/${i}/cue`);
      const pos = vec(o.pos);
      const target = vec(o.target);
      const fov = typeof o.fov === 'number' ? o.fov : NaN;
      if (!pos || !target) {
        errors.push(`camera3d.keys[${i}]: pos and target need numeric x, y and z (metres).`, `/camera3d/keys/${i}`);
        continue;
      }
      const [fovMin, fovMax] = FOV_RANGE[stack];
      if (!Number.isFinite(fov) || fov < fovMin || fov > fovMax) errors.push(`camera3d.keys[${i}]: fov ${o.fov} is outside ${fovMin}–${fovMax} degrees.`, `/camera3d/keys/${i}/fov`);
      if (Math.hypot(pos.x - target.x, pos.y - target.y, pos.z - target.z) < 0.5) errors.push(`camera3d.keys[${i}]: pos is within 0.5 m of target; the camera needs distance to look at something.`, `/camera3d/keys/${i}/pos`);
      if (pos.y < 0.1) warnings.push(`camera3d.keys[${i}]: camera height ${pos.y} m is at or below the ground (y 0)`, `/camera3d/keys/${i}/pos/y`);
      const frame = intOr(o.frame, null);
      keys.push({cue, ...(frame !== null ? {frame} : {}), pos, target, fov: Number.isFinite(fov) ? fov : 40});
    }
    if (!keys.length) errors.push('This is a 3D scene: "camera3d" needs at least one key (where the camera stands and what it looks at).', '/camera3d');
    else if (register === 'mathematical' && keys.length > 1) errors.push('Mathematical scenes keep a locked camera: give "camera3d" exactly one key and rotate the objects instead.', '/camera3d');
    if (keys.length) camera3d = {keys};
  }

  const timeline: SceneDesign['timeline'] = [];
  for (const [i, t] of (Array.isArray(raw.timeline) ? raw.timeline : []).entries()) {
    const o = isObj(t) ? t : {};
    const cue = text(o.cue);
    if (!cueOk(cue)) errors.push(cueErr(`timeline[${i}]`, cue), `/timeline/${i}/cue`);
    const element = text(o.element);
    if (element && !layerIds.has(element)) warnings.push(`timeline[${i}]: element "${element}" is not a layer id`, `/timeline/${i}/element`);
    const durF = intOr(o.durF, null);
    if (durF === null || durF < 1) errors.push(`timeline[${i}]: durF must be a positive whole number of frames.`, `/timeline/${i}/durF`);
    else if (ctx.frames && durF > ctx.frames) warnings.push(`timeline[${i}]: durF ${durF} is longer than the scene (${ctx.frames} frames)`, `/timeline/${i}/durF`);
    const offsetF = intOr(o.offsetF, null);
    if (o.offsetF !== undefined && offsetF === null) errors.push(`timeline[${i}]: offsetF must be a whole number of frames.`, `/timeline/${i}/offsetF`);
    const ease = oneOf(o.ease, EASES);
    if (!ease) errors.push(`timeline[${i}]: ease must be one of ${EASES.join(', ')}.`, `/timeline/${i}/ease`);
    if (!text(o.action)) errors.push(`timeline[${i}]: action is empty.`, `/timeline/${i}/action`);
    timeline.push({cue, ...(offsetF !== null ? {offsetF} : {}), element, action: text(o.action), durF: durF ?? 1, ease: ease ?? 'standard'});
  }
  if (!timeline.length) errors.push('"timeline" is empty: the animation needs beats on the spoken words.', '/timeline');

  const payoffRaw = isObj(raw.payoff) ? raw.payoff : {};
  const payoff = {cue: text(payoffRaw.cue), what: text(payoffRaw.what)};
  if (!cueOk(payoff.cue)) errors.push(cueErr('payoff', payoff.cue), '/payoff/cue');
  if (!payoff.what) errors.push('payoff.what is empty.', '/payoff/what');

  const hoRaw = isObj(raw.handover) ? raw.handover : {};
  const handover = {firstFrame: text(hoRaw.firstFrame), lastFrame: text(hoRaw.lastFrame)};
  if (!handover.firstFrame || !handover.lastFrame) errors.push('handover.firstFrame and handover.lastFrame must both describe the picture.', !handover.firstFrame ? '/handover/firstFrame' : '/handover/lastFrame');

  const textItems: SceneDesign['text'] = [];
  for (const t of Array.isArray(raw.text) ? raw.text : []) {
    const o = isObj(t) ? t : {};
    const content = text(o.content);
    if (!content) continue;
    textItems.push({content, role: text(o.role), why: text(o.why)});
  }
  if (STACKS[stack].frame === 'none' && textItems.length) warnings.push(`${textItems.length} on-screen text${textItems.length === 1 ? '' : 's'} in a ${stack} scene (it shows no typeset text; lettering is part of a prop or a set)`, '/text');
  else if (register === 'graphic' && textItems.length > 2) warnings.push(`${textItems.length} on-screen texts in a graphic scene (words are rare in the graphic register)`, '/text');

  const selfCheck: SceneDesign['selfCheck'] = [];
  for (const c of Array.isArray(raw.selfCheck) ? raw.selfCheck : []) {
    const o = isObj(c) ? c : {};
    const criterion = text(o.criterion);
    if (!criterion) continue;
    selfCheck.push({criterion, pass: o.pass === true, note: text(o.note)});
  }
  if (selfCheck.length < 3) errors.push('"selfCheck" must go through the CRAFT.md criteria (at least 3 entries).', '/selfCheck');
  const failing = selfCheck.filter((c) => !c.pass).map((c) => c.criterion);
  if (failing.length) warnings.push(`selfCheck fails: ${failing.join('; ')}`, '/selfCheck');

  const places = validateDesignPlaces(raw.places, placesOf(ctx.treatment), dimension, (m, path) => errors.push(m, path), stack);
  const lines = stack === 'story' ? storyDesignRules(raw, ctx, places, castStack, (m, path) => errors.push(m, path)) : undefined;
  const out = {errors: errors.messages, warnings: warnings.messages, issues: {errors: errors.items, warnings: warnings.items}};
  if (errors.length) return {design: null, ...out};
  return {
    design: {scene: ctx.scene, stack, register: register!, dimension, ...(places?.length ? {places} : {}), point, concept, shot, layers, ...(camera ? {camera} : {}), ...(camera3d ? {camera3d} : {}), timeline, payoff, handover, text: textItems, selfCheck, ...(lines ? {lines} : {})},
    ...out,
  };
};

/**
 * What only a story design must satisfy: it plays in exactly one place (its set), and its `lines`
 * are the narration of the beat split by speaker, word for word, each spoken by a story cast
 * member or by the narrator. Returns the lines when they are usable.
 */
const storyDesignRules = (raw: Record<string, unknown>, ctx: DesignContext, places: string[] | undefined, castStack: Map<string, StackId>, error: (message: string, path: string) => void): StoryLine[] | undefined => {
  if ((places?.length ?? 0) !== 1) {
    const sets = placesOf(ctx.treatment).filter((p) => stackOfRow(p) === 'story').map((p) => p.id);
    error(`A story scene plays in exactly one place, its set: "places" must name one of the treatment's story places (${sets.join(', ') || 'none'}); it names ${places?.length ?? 0}.`, '/places');
  }
  if (!Array.isArray(raw.lines) || !raw.lines.length) {
    error(`A story design needs "lines": the narration of the beat split into stretches, in order and without gaps, each {who, text} with who a cast id or "${NARRATOR}".`, '/lines');
    return undefined;
  }
  const lines: StoryLine[] = raw.lines.map((l) => (isObj(l) ? {who: typeof l.who === 'string' ? l.who.trim() : '', text: typeof l.text === 'string' ? l.text.replace(/\s+/g, ' ').trim() : ''} : {who: '', text: ''}));
  let ok = true;
  lines.forEach((l, i) => {
    if (!l.who || l.who === NARRATOR) return;
    if (castStack.get(l.who) === 'story') return;
    ok = false;
    const speakers = [...castStack].filter(([, st]) => st === 'story').map(([id]) => id);
    error(`lines[${i}]: "${l.who}" is not a story cast member of the treatment (${speakers.join(', ') || 'none'}) and not "${NARRATOR}".`, `/lines/${i}/who`);
  });
  const resolved = resolveLines(lines, ctx.beatWords, {sceneId: sceneIdOf(ctx.scene), beat: ctx.scene - 1});
  if (!resolved.ok) {
    error(`lines: ${resolved.error}.`, '/lines');
    return undefined;
  }
  return ok ? lines : undefined;
};

// ---------- files ----------

/** For a single-scene redesign: the scene's neighbours inside its act (no fade between them) and the
 * pictures its first and last frame must continue from and into, read from the stored files. */
export const neighbourHandoverLines = (dir: string, scene: number): string[] => {
  const t = readJsonFile(path.join(dir, TREATMENT_JSON)) as {scenes?: {transitionIn?: unknown}[]} | null | undefined;
  const rows = t && Array.isArray(t.scenes) ? t.scenes : [];
  const handover = (n: number) => {
    const d = readJsonFile(path.join(dir, designRel(n))) as {handover?: {firstFrame?: unknown; lastFrame?: unknown}} | null | undefined;
    return d && typeof d === 'object' ? d.handover : undefined;
  };
  const lines: string[] = [];
  const into = rows[scene - 1]?.transitionIn;
  if (scene > 1 && typeof into === 'string' && into !== 'fade') {
    const last = handover(scene - 1)?.lastFrame;
    lines.push(`previous scene ${sceneIdOf(scene - 1)} (${into} into this one, no fade) ends on: ${typeof last === 'string' ? JSON.stringify(last) : '(no design yet)'}; this scene's first frame must continue that picture (read design/${sceneIdOf(scene - 1)}.json for positions and camera)`);
  }
  const out = rows[scene]?.transitionIn;
  if (typeof out === 'string' && out !== 'fade') {
    const first = handover(scene + 1)?.firstFrame;
    lines.push(`next scene ${sceneIdOf(scene + 1)} (${out}, no fade) opens on: ${typeof first === 'string' ? JSON.stringify(first) : '(no design yet)'}; this scene's last frame must lead into it, and a changed last frame means updating the opening of design/${sceneIdOf(scene + 1)}.json too`);
  }
  return lines;
};

/** The visuals of the project stored in `dir` (project.json), or undefined when unreadable. */
export const projectVisualsOf = (dir: string): ProjectVisuals | undefined => {
  const p = readJsonFile(path.join(dir, 'project.json'));
  if (!isObj(p)) {
    log('warn', 'build:story', 'project.json unreadable; treatment visuals fall back to treatment.json', {dir});
    return undefined;
  }
  return visualsOf(p as {mode: 'auto' | 'quantitative'; visuals?: ProjectVisuals});
};

export const readTreatmentFile = (dir: string, whisper: WhisperJson | null = null, aligned?: string[]): TreatmentValidation & {exists: boolean} => {
  const raw = readJsonFile(path.join(dir, TREATMENT_JSON));
  const none = (m: string, exists: boolean) => ({treatment: null, plan: null, fatal: [m], warnings: [], issues: {errors: single(m), warnings: []}, stats: null, exists});
  if (raw === null) return none('treatment.json is missing.', false);
  if (raw === undefined) return none('treatment.json is not valid JSON.', true);
  return {...validateTreatment(raw, whisper, aligned, projectVisualsOf(dir), treatmentOptionsOf(dir)), exists: true};
};

/** What a project's treatment is validated against: the channel of its own style copy and the
 * Channelverse its build pinned. Every reader of a stored treatment passes this, so a row on a
 * stack the channel allows, or an entry taken from the Channelverse, is never refused by a reader
 * that forgot one of them. */
export const treatmentOptionsOf = (dir: string): TreatmentOptions => ({channel: briefOf(projectChannel(dir)), verse: reuseVerseOf(dir, pinnedVerse(dir))});

/** Normalised words of a beat, as cue phrases are matched at render time. */
export const beatWordsOf = (timings: VoiceTimings, beat: number): string[] => timings.words.filter((w) => w.beat === beat).map((w) => w.word);

export const readDesignFile = (dir: string, treatment: Treatment, timings: VoiceTimings, fps: number, scene: number): DesignValidation & {exists: boolean} => {
  const raw = readJsonFile(path.join(dir, designRel(scene)));
  const none = (m: string, exists: boolean) => ({design: null, errors: [m], warnings: [], issues: {errors: single(m), warnings: []}, exists});
  if (raw === null) return none(`${designRel(scene)} is missing.`, false);
  if (raw === undefined) return none(`${designRel(scene)} is not valid JSON.`, true);
  const frames = beatSlots(timings, fps)[scene - 1]?.frames;
  return {...validateDesign(raw, {scene, treatment, beatWords: beatWordsOf(timings, scene - 1), frames}), exists: true};
};

/** Every problem of the treatment and the designs, for the review, `design-check` and the build's
 * conformance check. `aligned`: narrations aligned to the recording (from plan.json). */
export const storyProblems = (
  dir: string,
  timings: VoiceTimings | null,
  fps: number,
  aligned: string[] | undefined,
  scenes?: number[],
): {problems: StoryProblem[]; treatment: Treatment | null; designs: Map<number, SceneDesign>} => {
  const problems: StoryProblem[] = [];
  const designs = new Map<number, SceneDesign>();
  const tv = readTreatmentFile(dir, null, aligned);
  for (const i of tv.issues.errors) problems.push({file: TREATMENT_JSON, severity: 'error', ...i});
  for (const i of tv.issues.warnings) problems.push({file: TREATMENT_JSON, severity: 'warning', ...i});
  const t = tv.treatment;
  if (!t) return {problems, treatment: null, designs};
  if (!timings) {
    problems.push({file: 'voice/timings.json', severity: 'error', message: 'The narration is not aligned yet; designs cannot be checked.'});
    return {problems, treatment: t, designs};
  }
  const nums = scenes?.length ? scenes : t.scenes.map((_, i) => i + 1);
  for (const n of nums) {
    if (n < 1 || n > t.scenes.length) {
      problems.push({file: designRel(n), scene: n, severity: 'error', message: `scene ${n} does not exist (1–${t.scenes.length})`});
      continue;
    }
    const dv = readDesignFile(dir, t, timings, fps, n);
    for (const i of dv.issues.errors) problems.push({file: designRel(n), severity: 'error', ...i, scene: n});
    for (const i of dv.issues.warnings) problems.push({file: designRel(n), severity: 'warning', ...i, scene: n});
    if (dv.design) designs.set(n, dv.design);
  }
  // Promotion is the creator's call before approval; nothing is added to the cast mid-build.
  if (!scenes?.length) {
    for (const c of castCandidates(t, designs)) {
      problems.push({file: TREATMENT_JSON, path: '/cast', severity: 'warning', message: `"${c.key}" is drawn in scenes ${c.scenes.join(', ')} but is not in the cast: add it to the cast if it must look the same in every scene`});
    }
  }
  return {problems, treatment: t, designs};
};

/** Per-beat fades of an auto project from treatment.json: fade in where a scene starts an act, fade
 * out where the next one does (or at the end). null when the project has no usable treatment
 * (every scene fades, as in a quantitative project). */
const transitionCache = new Map<string, {mtimeMs: number; size: number; value: {fadeIn: boolean; fadeOut: boolean}[] | null}>();
export const clipTransitions = (dir: string, beats: number): {fadeIn: boolean; fadeOut: boolean}[] | null => {
  const file = path.join(dir, TREATMENT_JSON);
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return null;
  }
  const hit = transitionCache.get(file);
  let value: {fadeIn: boolean; fadeOut: boolean}[] | null;
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) value = hit.value;
  else {
    const raw = readJsonFile(file);
    const scenes = isObj(raw) && Array.isArray(raw.scenes) ? raw.scenes : null;
    value = scenes
      ? scenes.map((s, i) => {
          const fadeIn = i === 0 || (isObj(s) && s.transitionIn === 'fade');
          const next = scenes[i + 1];
          return {fadeIn, fadeOut: !next || (isObj(next) && next.transitionIn === 'fade')};
        })
      : null;
    if (!value) log('warn', 'build:story', 'treatment.json unusable for transitions; every scene fades', {file});
    transitionCache.set(file, {mtimeMs: st.mtimeMs, size: st.size, value});
  }
  if (!value || value.length !== beats) return null;
  return value;
};

export const registerOf = (t: Treatment, scene: number): Register | null => t.scenes[scene - 1]?.register ?? null;
