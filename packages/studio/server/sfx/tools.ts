// The sound tools an agent calls over MCP: what engines there are, the context of a scene, render
// code to a draft with its measurements and checks, keep or place a draft, change or remove a
// placed sound, list what the project holds. A launch's drafts live in memory only and go when
// the launch closes; the tools' writes go through the audio ops.
import {SAMPLE_ID_RE, type SampleId} from '../../shared/projectAudio';
import {clipsOfSample} from '../../shared/audioMix';
import {SFX_CLASSES, SFX_ENGINES, SFX_SAMPLE_RATE, type SfxClass, type SfxEngineId, type SfxLevel} from '../../shared/sound';
import {log} from '../log';
import {onLaunchClose, type McpLaunch, type SoundLaunchContext} from '../mcp/launch';
import {ToolError, type McpTool} from '../mcp/registry';
import type {JsonSchema} from '../mcp/schema';
import {channelsView, recipeOf, sampleCache, sfxContext, soundProject, type ContextArgs} from './context';
import {sfxDeps} from './deps';
import {DRAFTS_PER_OWNER, drafts} from './drafts';
import {ENGINE_CONTRACTS, MAX_DURATION_SEC, listEngines, renderWithEngine} from './engines/index';
import {levelFor} from './levels';
import {anchorOf, change, judge, keep, place, remove, type ChangeArgs, type PlaceArgs} from './store';
import {measure, nonFiniteCount, pcmSha256, shiftStats} from './stats';

/** Longest code a render takes: a recipe read back with sfx_list must fit in one tool result. */
export const CODE_MAX = 30_000;
const LIST_SAMPLES = 80;

onLaunchClose((launch) => {
  drafts.dropOwner(launch, 'launch closed');
});

const LEVEL: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['relVoiceLu'],
  properties: {
    measure: {enum: ['integrated', 'momentary'], description: 'which loudness of the sound is compared; the class decides when absent'},
    relVoiceLu: {type: 'number', minimum: -60, maximum: 0, description: 'the sound sits this many LU below the voice'},
  },
};
const TRIM: JsonSchema = {type: 'object', additionalProperties: false, properties: {in: {type: 'number', minimum: 0}, out: {type: 'number', minimum: 0}}};
const FADE: JsonSchema = {type: 'number', minimum: 0, maximum: 30};

const rendersLeft = (l: McpLaunch) => Math.max(0, l.scope.limits.renders - l.rendersUsed);
const clipsLeft = (l: McpLaunch) => Math.max(0, l.scope.limits.clips - l.ledger.filter((o) => o.op === 'place').length);

type RenderArgs = {
  engine: SfxEngineId;
  code: string;
  durationSec: number;
  channels?: 1 | 2;
  seed: number;
  name: string;
  class: SfxClass;
  request?: string;
  transientMs?: number;
  level?: Partial<SfxLevel>;
  overSpeech?: boolean;
  boom?: boolean;
  bright?: boolean;
  parent?: string;
};

const render = async (launch: McpLaunch, args: RenderArgs, signal: AbortSignal) => {
  if (rendersLeft(launch) <= 0) throw new ToolError('render-budget', `this run may render at most ${launch.scope.limits.renders} sounds`);
  if (args.overSpeech && args.level?.relVoiceLu !== undefined && args.level.relVoiceLu > -15) throw new ToolError('invalid-input', 'a sound over speech must sit at relVoiceLu −15 or lower');
  let parent: {id: SampleId; seed: number; renderSha256: string} | undefined;
  if (args.parent !== undefined) {
    const e = SAMPLE_ID_RE.test(args.parent) ? await sfxDeps.audio.getSample(launch.projectId, args.parent) : null;
    const r = recipeOf(e?.recipe);
    if (!e || !r) throw new ToolError('not-found', `there is no generated sample ${args.parent} to remix`, {what: 'sample'});
    parent = {id: e.id, seed: r.seed, renderSha256: r.renderSha256};
  }
  const sp = await soundProject(launch.projectId);
  const channels = args.channels ?? 2;
  launch.rendersUsed++;
  const refund = (why: string) => {
    launch.rendersUsed--;
    log('info', 'sfx', 'render budget given back', {projectId: launch.projectId, trace: launch.trace, why});
  };
  let r;
  try {
    r = await renderWithEngine({engine: args.engine, code: args.code, durationSec: args.durationSec, channels, seed: args.seed, projectDir: sp.dir, fps: sp.fps, signal});
  } catch (e) {
    if (signal.aborted) refund('the caller left during the render');
    launch.ledger.push({op: 'render', draft: '', engine: args.engine, ms: 0, ok: false});
    throw e;
  }
  if (signal.aborted) {
    refund('the caller left before the result');
    throw new ToolError('cancelled', 'the render was cancelled');
  }
  const renderSha256 = pcmSha256(r.pcm);
  // Non-finite samples fail the finite check; they are zeroed so the rest can still be measured.
  const nonFinite = nonFiniteCount(r.pcm);
  if (nonFinite) for (let i = 0; i < r.pcm.length; i++) if (!Number.isFinite(r.pcm[i])) r.pcm[i] = 0;
  const raw = measure(r.pcm, r.channels);
  const level = levelFor(args.class, args.level);
  const {draft} = drafts.add(launch, {
    pcm: r.pcm,
    frames: r.frames,
    channels: r.channels,
    recipe: {
      v: 1,
      engine: args.engine,
      engineVersion: r.engineVersion,
      code: args.code,
      seed: args.seed,
      durationSec: r.frames / SFX_SAMPLE_RATE,
      channels: r.channels,
      class: args.class,
      request: (args.request ?? '').slice(0, 500),
      transientMs: args.transientMs ?? null,
      renderSha256,
      ...(parent ? {parent: parent.id} : {}),
    },
    rawStats: raw,
    nonFinite,
    name: args.name,
    cls: args.class,
    level: args.level ? level : null,
    flags: {overSpeech: args.overSpeech, boom: args.boom, bright: args.bright},
    parent,
  });
  const anchor = await anchorOf(launch.projectId);
  const {bake, checks, ok} = judge(draft, level, anchor);
  const baked = shiftStats(raw, bake.bakeDb);
  launch.ledger.push({op: 'render', draft: draft.id, engine: args.engine, ms: r.ms, ok});
  return {
    draft: draft.id,
    durationSec: draft.recipe.durationSec,
    channels: r.channels,
    sampleRate: SFX_SAMPLE_RATE,
    raw,
    level,
    bakeDb: bake.bakeDb,
    baked: {samplePeakDb: baked.samplePeakDb, truePeakDb: baked.truePeakDb, integratedLufs: baked.integratedLufs, momentaryMaxLufs: baked.momentaryMaxLufs, voiceBandDb: baked.voiceBandDb},
    voice: anchor.known ? {loudnessLufs: anchor.lufs} : null,
    checks,
    ok,
    engine: {id: args.engine, version: r.engineVersion, sandbox: r.sandbox, ms: r.ms},
    ...(r.log ? {log: r.log.slice(-2000)} : {}),
    limits: {rendersLeft: rendersLeft(launch), draftsHeld: drafts.held(launch)},
  };
};

const list = async (launch: McpLaunch, args: {from?: number; to?: number; sample?: string}) => {
  const projectId = launch.projectId;
  const sample = sampleCache(projectId);
  const mix = await sfxDeps.audio.readMix(projectId);
  if (args.sample !== undefined) {
    const e = await sample(args.sample);
    if (!e) throw new ToolError('not-found', `the project has no sample ${args.sample}`, {what: 'sample'});
    return {sample: {id: e.id, name: e.name, durationSec: e.duration, usedBy: clipsOfSample(mix, e.id).map((h) => h.clip.id), recipe: recipeOf(e.recipe)}};
  }
  const range = args.from !== undefined || args.to !== undefined ? {from: args.from ?? 0, to: args.to ?? Number.POSITIVE_INFINITY} : null;
  const view = await channelsView(mix, sample, range);
  const all = (await sfxDeps.audio.listAudio(projectId)).samples.slice().sort((a, b) => (a.addedAt < b.addedAt ? 1 : a.addedAt > b.addedAt ? -1 : 0));
  const samples = [];
  for (const s of all.slice(0, LIST_SAMPLES)) {
    const r = s.origin === 'generated' && s.hasRecipe ? recipeOf((await sample(s.id))?.recipe) : null;
    samples.push({
      id: s.id,
      name: s.name,
      durationSec: s.duration,
      generated: s.origin === 'generated',
      ...(r ? {class: r.class, engine: r.engine, seed: r.seed, request: r.request, by: r.origin?.role, ...(r.origin?.sceneId ? {sceneId: r.origin.sceneId} : {})} : {}),
      usedBy: clipsOfSample(mix, s.id).map((h) => h.clip.id),
    });
  }
  const truncated = [...(view.truncated ? ['clips'] : []), ...(all.length > LIST_SAMPLES ? ['samples'] : [])];
  return {channels: view.channels, samples, ...(truncated.length ? {truncated} : {})};
};

/** The eight sound tools, registered on the MCP server by its mount. */
export const SFX_TOOL_LIST: McpTool<SoundLaunchContext>[] = [
  {
    name: 'sfx_engines',
    title: 'Sound engines',
    description: 'Lists the sound engines, which are available here, how code for each must look, and what this run may still do.',
    inputSchema: {type: 'object', additionalProperties: false, properties: {}},
    annotations: {readOnlyHint: true},
    handler: async (_args: Record<string, never>, {launch}) => {
      const engines = await listEngines();
      const contracts: Partial<Record<SfxEngineId, string>> = {};
      for (const e of engines) if (e.available) contracts[e.id] = ENGINE_CONTRACTS[e.id];
      return {engines, sampleRate: SFX_SAMPLE_RATE, contracts, limits: {maxDurationSec: MAX_DURATION_SEC, rendersLeft: rendersLeft(launch), clipsLeft: clipsLeft(launch), draftsHeld: drafts.held(launch), maxDrafts: DRAFTS_PER_OWNER}};
    },
  },
  {
    name: 'sfx_context',
    title: 'Sound context',
    description: 'What happens in a scene or a time range: scenes with their on-screen events, spoken words and the pauses between them, the channels and clips there, the voice level and the ducker. Without arguments: the scene this run works on.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scene: {type: 'string', maxLength: 8},
        from: {type: 'number', minimum: 0},
        to: {type: 'number', minimum: 0},
        include: {type: 'array', maxItems: 1, items: {enum: ['source']}},
      },
    },
    annotations: {readOnlyHint: true},
    handler: (args: ContextArgs, {launch}) => sfxContext(launch, args),
  },
  {
    name: 'sfx_render',
    title: 'Render a sound',
    description: 'Runs sound code in an engine and returns a draft with its measurements and checks. The draft is not stored; keep or place it. A draft is dropped when the run ends or more than 8 are held.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['engine', 'code', 'durationSec', 'seed', 'name', 'class'],
      properties: {
        engine: {enum: [...SFX_ENGINES]},
        code: {type: 'string', minLength: 1, maxLength: CODE_MAX},
        durationSec: {type: 'number', minimum: 0.02, maximum: MAX_DURATION_SEC},
        channels: {type: 'integer', enum: [1, 2]},
        seed: {type: 'integer', minimum: 0, maximum: 2147483647},
        name: {type: 'string', minLength: 1, maxLength: 60},
        class: {enum: [...SFX_CLASSES]},
        request: {type: 'string', maxLength: 500},
        transientMs: {type: 'number', minimum: 0, maximum: 180000},
        level: LEVEL,
        overSpeech: {type: 'boolean'},
        boom: {type: 'boolean'},
        bright: {type: 'boolean'},
        parent: {type: 'string', maxLength: 200},
      },
    },
    handler: (args: RenderArgs, {launch, signal}) => render(launch, args, signal),
  },
  {
    name: 'sfx_keep',
    title: 'Keep a sound',
    description: 'Stores a draft as a sample of the project, scaled to its level, without placing it.',
    inputSchema: {type: 'object', additionalProperties: false, required: ['draft'], properties: {draft: {type: 'string', maxLength: 16}, name: {type: 'string', minLength: 1, maxLength: 60}, level: LEVEL}},
    handler: (args: {draft: string; name?: string; level?: Partial<SfxLevel>}, {launch}) => keep(launch, args),
  },
  {
    name: 'sfx_place',
    title: 'Place a sound',
    description: 'Puts a draft (stored first) or a stored sample on a background channel: a channel id, "new" or "auto". Give the clip start (at) or the picture event the attack lines up with (alignTransientTo).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['channel'],
      properties: {
        draft: {type: 'string', maxLength: 16},
        sample: {type: 'string', maxLength: 200},
        channel: {type: 'string', minLength: 1, maxLength: 32},
        at: {type: 'number', minimum: 0},
        alignTransientTo: {type: 'number', minimum: 0},
        trim: TRIM,
        fadeIn: FADE,
        fadeOut: FADE,
        level: LEVEL,
        name: {type: 'string', minLength: 1, maxLength: 60},
        force: {type: 'boolean'},
      },
    },
    handler: (args: PlaceArgs, {launch}) => place(launch, args),
  },
  {
    name: 'sfx_change',
    title: 'Change a placed sound',
    description: 'Moves, trims, fades or re-levels a placed clip, or replaces its sound with a draft (the attack stays where it was). gainDb is relative.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['clip'],
      properties: {
        clip: {type: 'string', maxLength: 64},
        start: {type: 'number', minimum: 0},
        alignTransientTo: {type: 'number', minimum: 0},
        channel: {type: 'string', maxLength: 32},
        gainDb: {type: 'number', minimum: -60, maximum: 12},
        fadeIn: FADE,
        fadeOut: FADE,
        trim: TRIM,
        replaceWith: {type: 'object', additionalProperties: false, required: ['draft'], properties: {draft: {type: 'string', maxLength: 16}, level: LEVEL}},
      },
    },
    handler: (args: ChangeArgs, {launch}) => change(launch, args),
  },
  {
    name: 'sfx_remove',
    title: 'Remove a sound',
    description: 'Removes a placed clip (deleteSample also deletes its generated sample when nothing else plays it), or deletes an unused generated sample.',
    inputSchema: {type: 'object', additionalProperties: false, properties: {clip: {type: 'string', maxLength: 64}, sample: {type: 'string', maxLength: 200}, deleteSample: {type: 'boolean'}}},
    annotations: {destructiveHint: true},
    handler: (args: {clip?: string; sample?: string; deleteSample?: boolean}, {launch}) => remove(launch, args),
  },
  {
    name: 'sfx_list',
    title: 'List sounds',
    description: 'The channels with their clips (inside from–to, or all) and the newest samples; with sample, one sample and how it was made, its code included.',
    inputSchema: {type: 'object', additionalProperties: false, properties: {from: {type: 'number', minimum: 0}, to: {type: 'number', minimum: 0}, sample: {type: 'string', maxLength: 200}}},
    annotations: {readOnlyHint: true},
    handler: (args: {from?: number; to?: number; sample?: string}, {launch}) => list(launch, args),
  },
];
